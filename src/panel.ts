// panel.ts
// Team panel at /panel (same Worker, same origin). No new secrets and no
// Cloudflare Access: login is a one-time 8-character code sent to the team's
// Telegram chat; a successful login sets an HttpOnly session cookie backed by KV.
// The login state itself (pending codes, attempt counters) lives in D1, never in
// KV: KV is not atomic, D1 serialises writes (see migrations/0002_panel.sql).
//
//   GET  /panel, /panel/        SPA shell (assets: app.js, app.css, sw.js, manifest, icons)
//   POST /panel/api/login/start    sends the code to Telegram
//   POST /panel/api/login/verify   {code} -> session cookie
//   POST /panel/api/logout
//   GET  /panel/api/stats | conversations | conversations/:id | leads | unanswered
//   GET  /panel/api/push/key       POST /panel/api/push/subscribe | unsubscribe
//   Shared inbox (see panel-inbox.ts):
//   POST /panel/api/conversations/:id/reply | mode | status | draft
//   POST|DELETE /panel/api/conversations/:id/tags[/:tag]   GET|POST|DELETE .../notes[/:noteId]
//   GET /panel/api/tags   GET|POST /panel/api/canned   POST|DELETE /panel/api/canned/:id
//   Live visitors and proactive rules (see presence.ts, triggers.ts, gaps.ts):
//   GET  /panel/api/presence   POST /panel/api/presence/:id/message
//   GET|POST /panel/api/triggers   POST|DELETE /panel/api/triggers/:id
//   GET  /panel/api/gaps   POST /panel/api/gaps/draft
//   GET|POST /panel/api/social   {autoreply}: Instagram / Facebook automatic replies on or off
//
// Every query uses bound parameters. Every /panel/api route except login needs a
// valid session (401) and every POST/DELETE needs the x-requested-with: panel header
// (anti-CSRF on top of SameSite=Strict). There is no CORS here on purpose.

import { escapeHtml, sendTelegram, type NotifyEnv } from './notify';
import { PRODUCT_NAMES } from './page';
import { isStrongId } from './inbox';
import { autoReplyOn, setAutoReply } from './social';
import { isValidId, type StoreEnv } from './store';
import { hit, isRateLimited } from './limit';
import { b64urlDecode, b64urlEncode, getVapidKeys, type PushEnv } from './push';
import { PANEL_CSS, PANEL_HTML, PANEL_ICON_SVG, PANEL_MANIFEST, PANEL_SW_JS } from './panel-ui';
import { PANEL_APP_JS } from './panel-app';
import type { BrainEnv } from './brain';
import type { RagEnv } from './rag';
import * as inbox from './panel-inbox';
import * as presence from './presence';
import * as triggers from './triggers';
import * as gaps from './gaps';
import icon192 from './panel-icons/icon-192.png';
import icon512 from './panel-icons/icon-512.png';

export interface PanelEnv extends NotifyEnv, StoreEnv, PushEnv, BrainEnv, RagEnv {
  CHAT_LIMITER?: RateLimit;
  // Local development only (.dev.vars, never in wrangler.toml): a fixed login
  // code so the flow can be tested without Telegram. Ignored unless the request
  // is addressed to localhost/127.0.0.1, so a stray production value is inert.
  PANEL_DEV_CODE?: string;
  // Shared secret the CRM (crm.yammbo.com) sends in x-panel-service-key through its
  // service binding: it stands in for the panel login, the CRM does its own.
  PANEL_SERVICE_KEY?: string;
  // When set (the CRM URL), the panel UI here is off: its pages redirect there, its
  // service worker removes itself, and /panel/api/* only answers the CRM.
  PANEL_MOVED_TO?: string;
}

const DAY_MS = 24 * 3600_000;
const COOKIE = '__Host-yc_panel';
const SESSION_TTL_SECONDS = 30 * 24 * 3600;
// No 0/O/1/I/L: the code is read off a phone screen and typed by hand.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;
const CODE_TTL_MS = 10 * 60_000;
const HOUR_MS = 3600_000;
// Global caps (not per IP): they bound how many guesses exist per hour no matter
// how many addresses the attacker has.
const START_MAX_PER_HOUR = 6;
const VERIFY_MAX_PER_HOUR = 30;
// Per IP, on top of the native CHAT_LIMITER.
const START_IP_MAX = 3;
const START_IP_WINDOW_MS = 10 * 60_000;
const RATE_LIMITED_MSG = 'Demasiadas solicitudes, prueba más tarde';
const PAGE_SIZE = 30;
const MAX_PUSH_SUBS = 20;

const SESSION_PREFIX = '__panel_sess:';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': CSP,
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
};

interface StaticAsset {
  body: string | ArrayBuffer;
  type: string;
}

const ASSETS: Record<string, StaticAsset> = {
  '/panel': { body: PANEL_HTML, type: 'text/html; charset=utf-8' },
  '/panel/': { body: PANEL_HTML, type: 'text/html; charset=utf-8' },
  '/panel/app.js': { body: PANEL_APP_JS, type: 'application/javascript; charset=utf-8' },
  '/panel/app.css': { body: PANEL_CSS, type: 'text/css; charset=utf-8' },
  '/panel/sw.js': { body: PANEL_SW_JS, type: 'application/javascript; charset=utf-8' },
  '/panel/manifest.webmanifest': { body: PANEL_MANIFEST, type: 'application/manifest+json; charset=utf-8' },
  '/panel/icon.svg': { body: PANEL_ICON_SVG, type: 'image/svg+xml' },
  '/panel/icon-192.png': { body: icon192, type: 'image/png' },
  '/panel/icon-512.png': { body: icon512, type: 'image/png' },
};

function jsonResponse(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra },
  });
}

// Crypto helpers -------------------------------------------------------------

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time comparison. Callers compare fixed-length digests, so the early
// length return reveals nothing.
function ctEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Uniform code over CODE_ALPHABET. Bytes at or above `limit` are rejected so
// every symbol is equally likely (no modulo bias).
function randomCode(): string {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  const buf = new Uint8Array(16);
  let out = '';
  while (out.length < CODE_LENGTH) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < limit && out.length < CODE_LENGTH) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return out;
}

// What the user typed -> canonical code, or null when it cannot be a code.
// Case-insensitive; spaces and hyphens are ignored (so "abcd-2345" works).
function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 40 || /[^A-Za-z0-9\s-]/.test(raw)) return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, '');
  return new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`).test(code) ? code : null;
}

function rateLimited(): Response {
  return jsonResponse({ error: 'rate_limited', message: RATE_LIMITED_MSG }, 429);
}

// The IP never goes into D1 as-is: a salted hash is enough to count attempts.
async function ipKey(request: Request, salt: string | undefined): Promise<string> {
  return (await sha256Hex(`panel|${request.headers.get('cf-connecting-ip') || 'unknown'}|${salt || ''}`)).slice(0, 32);
}

function devCode(env: PanelEnv, url: URL): string | null {
  const c = env.PANEL_DEV_CODE;
  const code = c ? normalizeCode(c) : null;
  if (!code) return null;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' ? code : null;
}

// Sessions -------------------------------------------------------------------------

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function hasSession(request: Request, env: PanelEnv): Promise<boolean> {
  const token = readCookie(request, COOKIE);
  if (!token || !env.CHAT_SESSIONS || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return false;
  return (await env.CHAT_SESSIONS.get(SESSION_PREFIX + (await sha256Hex(token)))) !== null;
}

function sessionCookie(value: string, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

async function createSession(kv: KVNamespace): Promise<Response> {
  const token = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  await kv.put(SESSION_PREFIX + (await sha256Hex(token)), JSON.stringify({ at: Date.now() }), { expirationTtl: SESSION_TTL_SECONDS });
  return jsonResponse({ ok: true }, 200, { 'set-cookie': sessionCookie(token, SESSION_TTL_SECONDS) });
}

// Login ------------------------------------------------------------------------------

async function loginStart(request: Request, env: PanelEnv, url: URL): Promise<Response> {
  const db = env.DB;
  if (!db) return jsonResponse({ error: 'unavailable' }, 503);
  if (await isRateLimited(env.CHAT_LIMITER, request)) return rateLimited();
  // Per-IP first, so an address that is over its own cap does not burn the global one.
  if ((await hit(db, `start_ip:${await ipKey(request, env.IP_SALT)}`, START_IP_WINDOW_MS)) > START_IP_MAX) return rateLimited();
  if ((await hit(db, 'start', HOUR_MS)) > START_MAX_PER_HOUR) return rateLimited();

  // Housekeeping on every start: expired codes, and counters whose window (at most
  // one hour) is over. Pending codes of other requests are left alone.
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM panel_codes WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM panel_throttle WHERE window_start <= ?').bind(now - HOUR_MS),
  ]);
  if (devCode(env, url)) return jsonResponse({ ok: true });

  const code = randomCode();
  const codeHash = await sha256Hex(code);
  await db.prepare('INSERT INTO panel_codes (code_hash, expires_at, created_at) VALUES (?, ?, ?)').bind(codeHash, now + CODE_TTL_MS, now).run();
  let sent = false;
  try {
    sent = (
      await sendTelegram(
        env,
        `<b>🔐 Código de acceso al panel</b>\n<code>${escapeHtml(code)}</code>\nCaduca en 10 minutos. Si no has sido tú, ignora este mensaje.`,
      )
    ).ok;
  } catch (e) {
    console.error('panel login code send failed:', (e as Error)?.message);
  }
  if (!sent) {
    await db.prepare('DELETE FROM panel_codes WHERE code_hash = ?').bind(codeHash).run();
    return jsonResponse({ error: 'send_failed' }, 502);
  }
  return jsonResponse({ ok: true });
}

async function loginVerify(request: Request, env: PanelEnv, url: URL): Promise<Response> {
  const db = env.DB;
  const kv = env.CHAT_SESSIONS;
  if (!db || !kv) return jsonResponse({ error: 'unavailable' }, 503);
  if (await isRateLimited(env.CHAT_LIMITER, request)) return rateLimited();
  let body: { code?: unknown };
  try {
    body = (await request.json()) as { code?: unknown };
  } catch {
    return jsonResponse({ error: 'invalid_code' }, 400);
  }
  const code = normalizeCode(body.code);
  if (!code) return jsonResponse({ error: 'invalid_code' }, 400);

  // The global attempt is counted BEFORE the code is looked at, so once the hour's
  // budget is spent even the right code is refused. Parallel guesses cannot slip
  // past the cap: every call gets its own count from the atomic UPSERT.
  if ((await hit(db, 'verify', HOUR_MS)) > VERIFY_MAX_PER_HOUR) return rateLimited();

  const codeHash = await sha256Hex(code);
  const dev = devCode(env, url);
  let ok = dev !== null && ctEqual(codeHash, await sha256Hex(dev));
  if (!ok) {
    // Spending the code and checking it are one statement: only the request whose
    // DELETE returns the row gets a session (no double use, no expired code).
    const spent = await db
      .prepare('DELETE FROM panel_codes WHERE code_hash = ? AND expires_at > ? RETURNING code_hash')
      .bind(codeHash, Date.now())
      .first<{ code_hash: string }>();
    ok = spent !== null;
  }
  if (!ok) return jsonResponse({ error: 'invalid_code' }, 400);

  // Only failed attempts count against the cap: give this one back.
  await db.prepare('UPDATE panel_throttle SET count = MAX(count - 1, 0) WHERE bucket = ?').bind('verify').run();
  return createSession(kv);
}

async function logout(request: Request, env: PanelEnv): Promise<Response> {
  const token = readCookie(request, COOKIE);
  if (token && env.CHAT_SESSIONS && /^[A-Za-z0-9_-]{20,100}$/.test(token)) {
    await env.CHAT_SESSIONS.delete(SESSION_PREFIX + (await sha256Hex(token)));
  }
  return jsonResponse({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
}

// Data API ------------------------------------------------------------------------------

function intParam(v: string | null, min: number, max: number, fallback: number): number {
  const n = v === null ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function beforeParam(url: URL): number | null {
  const v = url.searchParams.get('before');
  const n = v === null ? NaN : parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

interface CountRow {
  n: number;
}
interface KeyCount {
  key: string | null;
  n: number;
}

// A malformed escape in a path segment is "not found", not a server error.
function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return '';
  }
}

async function stats(env: PanelEnv, url: URL): Promise<Response> {
  const db = env.DB!;
  const requested = parseInt(url.searchParams.get('days') || '', 10);
  const days = [7, 30, 90].includes(requested) ? requested : 30;
  const tz = intParam(url.searchParams.get('tz'), -840, 840, 0);
  const tzMs = tz * 60_000;
  const now = Date.now();
  const since = now - days * DAY_MS;

  // `col` is one of three constants from this file, never request input.
  const top = (col: 'country' | 'device' | 'page_url', limit: number) =>
    db
      .prepare(`SELECT ${col} AS key, COUNT(*) AS n FROM conversations WHERE created_at >= ? AND ${col} IS NOT NULL GROUP BY ${col} ORDER BY n DESC LIMIT ${limit}`)
      .bind(since);

  const res = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE created_at >= ?').bind(since), // 0
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role != 'system' AND created_at >= ?").bind(since), // 1
    db.prepare('SELECT COUNT(*) AS n FROM leads WHERE created_at >= ?').bind(since), // 2
    db.prepare('SELECT COALESCE(SUM(rating = 1), 0) AS up, COALESCE(SUM(rating = -1), 0) AS down FROM feedback WHERE created_at >= ?').bind(since), // 3
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND handoff = 1 AND created_at >= ?").bind(since), // 4
    db
      .prepare("SELECT strftime('%Y-%m-%d', (created_at + ?) / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM conversations WHERE created_at >= ? GROUP BY day")
      .bind(tzMs, since), // 5
    db
      .prepare('SELECT product AS key, COUNT(*) AS n FROM conversations WHERE created_at >= ? GROUP BY product ORDER BY n DESC LIMIT 8')
      .bind(since), // 6
    top('country', 10), // 7
    top('device', 5), // 8
    top('page_url', 8), // 9
    db
      .prepare("SELECT CAST(strftime('%H', (created_at + ?) / 1000, 'unixepoch') AS INTEGER) AS hour, COUNT(*) AS n FROM conversations WHERE created_at >= ? GROUP BY hour")
      .bind(tzMs, since), // 10
    db.prepare('SELECT COUNT(csat) AS n, AVG(csat) AS avg FROM conversations WHERE csat_at >= ?').bind(since), // 11
    db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE mode = 'waiting'"), // 12
    db.prepare('SELECT COUNT(*) AS n FROM presence WHERE last_seen >= ?').bind(now - presence.ONLINE_MS), // 13
  ]);
  const rows = <T>(i: number) => (res[i].results ?? []) as T[];

  const byDay = new Map(rows<{ day: string; n: number }>(5).map((r) => [r.day, r.n]));
  const series: Array<{ day: string; conversations: number }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(now + tzMs - i * DAY_MS).toISOString().slice(0, 10);
    series.push({ day, conversations: byDay.get(day) ?? 0 });
  }
  const hours = new Array<number>(24).fill(0);
  for (const r of rows<{ hour: number; n: number }>(10)) if (r.hour >= 0 && r.hour < 24) hours[r.hour] = r.n;
  const fb = rows<{ up: number; down: number }>(3)[0] ?? { up: 0, down: 0 };
  const cs = rows<{ n: number; avg: number | null }>(11)[0] ?? { n: 0, avg: null };

  return jsonResponse({
    days,
    totals: {
      conversations: rows<CountRow>(0)[0]?.n ?? 0,
      messages: rows<CountRow>(1)[0]?.n ?? 0,
      leads: rows<CountRow>(2)[0]?.n ?? 0,
      thumbsUp: fb.up,
      thumbsDown: fb.down,
      handoffs: rows<CountRow>(4)[0]?.n ?? 0,
      csatCount: cs.n,
      csatAvg: cs.avg === null ? null : Math.round(cs.avg * 10) / 10,
    },
    waiting: rows<CountRow>(12)[0]?.n ?? 0,
    online: rows<CountRow>(13)[0]?.n ?? 0,
    series,
    products: rows<KeyCount>(6),
    countries: rows<KeyCount>(7),
    devices: rows<KeyCount>(8),
    pages: rows<KeyCount>(9),
    hours,
  });
}

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, '\\$&')}%`;
}

async function listConversations(env: PanelEnv, url: URL): Promise<Response> {
  const db = env.DB!;
  const before = beforeParam(url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const productParam = url.searchParams.get('product') || '';
  const product = Object.prototype.hasOwnProperty.call(PRODUCT_NAMES, productParam) ? productParam : null;
  const countryParam = (url.searchParams.get('country') || '').toUpperCase();
  const country = /^[A-Z]{2}$/.test(countryParam) ? countryParam : null;
  const statusParam = url.searchParams.get('status') || '';
  const status = statusParam === 'open' || statusParam === 'resolved' ? statusParam : null;
  const modeParam = url.searchParams.get('mode') || '';
  const mode = modeParam === 'bot' || modeParam === 'waiting' || modeParam === 'human' ? modeParam : null;
  const tag = inbox.normalizeTag(url.searchParams.get('tag') || '');
  const channelParam = url.searchParams.get('channel') || '';
  const channel = channelParam === 'web' || channelParam === 'social' ? channelParam : null;

  const stmts = [
    db
      .prepare(
        `SELECT c.id, c.created_at, c.updated_at, c.product, c.country, c.city, c.device, c.os, c.browser, c.lang, c.msg_count,
                c.mode, c.status, c.unread, c.csat, c.channel, c.social, c.draft_kind,
                (SELECT m.content FROM messages m WHERE m.session_id = c.id AND m.role = 'user' ORDER BY m.created_at ASC LIMIT 1) AS first_question,
                EXISTS (SELECT 1 FROM leads l WHERE l.session_id = c.id) AS has_lead,
                (SELECT COUNT(*) FROM feedback f WHERE f.session_id = c.id AND f.rating = 1) AS up,
                (SELECT COUNT(*) FROM feedback f WHERE f.session_id = c.id AND f.rating = -1) AS down,
                (SELECT group_concat(t.tag, ',') FROM conversation_tags t WHERE t.session_id = c.id) AS tags
         FROM conversations c
         WHERE (?1 IS NULL OR c.updated_at < ?1)
           AND (?2 IS NULL OR c.product = ?2)
           AND (?3 IS NULL OR c.country = ?3)
           AND (?4 IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = c.id AND m.content LIKE ?4 ESCAPE '\\'))
           AND (?5 IS NULL OR c.status = ?5)
           AND (?6 IS NULL OR c.mode = ?6)
           AND (?7 IS NULL OR EXISTS (SELECT 1 FROM conversation_tags t WHERE t.session_id = c.id AND t.tag = ?7))
           AND (?8 IS NULL OR (?8 = 'web' AND c.channel IS NULL) OR (?8 = 'social' AND c.channel IS NOT NULL))
         ORDER BY c.updated_at DESC
         LIMIT ${PAGE_SIZE + 1}`,
      )
      .bind(before, product, country, q ? likePattern(q) : null, status, mode, tag, channel),
  ];
  // Filter options (countries, tags in use): only needed once, with the first page.
  if (before === null) {
    stmts.push(db.prepare('SELECT country AS key, COUNT(*) AS n FROM conversations WHERE country IS NOT NULL GROUP BY country ORDER BY n DESC LIMIT 40'));
    stmts.push(db.prepare('SELECT tag AS key, COUNT(*) AS n FROM conversation_tags GROUP BY tag ORDER BY n DESC, tag ASC LIMIT 50'));
  }
  const res = await db.batch(stmts);
  const rows = (res[0].results ?? []) as Array<Record<string, unknown>>;
  const page = rows.slice(0, PAGE_SIZE);
  return jsonResponse({
    items: page.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      product: r.product,
      country: r.country,
      city: r.city,
      device: r.device,
      os: r.os,
      browser: r.browser,
      lang: r.lang,
      msgCount: r.msg_count,
      mode: r.mode,
      status: r.status,
      unread: r.unread,
      csat: r.csat ?? null,
      tags: typeof r.tags === 'string' && r.tags ? r.tags.split(',') : [],
      firstQuestion: typeof r.first_question === 'string' ? r.first_question.slice(0, 300) : null,
      hasLead: r.has_lead === 1,
      channel: r.channel ?? null,
      social: socialSummary(r.social),
      draftKind: r.draft_kind ?? null,
      up: r.up,
      down: r.down,
    })),
    next: rows.length > PAGE_SIZE ? page[page.length - 1].updated_at : null,
    ...(before === null ? { countries: res[1]?.results ?? [], tags: res[2]?.results ?? [] } : {}),
  });
}

// The panel polls this every few seconds with ?after=<ms>: only the messages newer
// than that come back (the client merges them by id); everything else is small.
// Opening it counts as reading, so the unread counter is reset here.
async function conversationDetail(env: PanelEnv, id: string, url: URL): Promise<Response> {
  const db = env.DB!;
  if (!isValidId(id)) return jsonResponse({ error: 'not_found' }, 404);
  const after = Math.max(0, parseInt(url.searchParams.get('after') || '', 10) || 0);
  const res = await db.batch([
    db
      .prepare(
        `SELECT id, created_at, updated_at, page_url, product, lang, msg_count, country, city, device, os, browser,
                mode, status, unread, last_agent_at, csat_requested, csat, csat_comment, csat_at,
                channel, social, draft, draft_kind, draft_at, draft_meta
         FROM conversations WHERE id = ?`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT m.id, m.role, m.content, m.created_at, m.provider, m.rag_hits, m.handoff, m.page_url, f.rating
         FROM messages m LEFT JOIN feedback f ON f.message_id = m.id
         WHERE m.session_id = ?1 AND m.created_at > ?2 ORDER BY m.created_at ASC LIMIT 500`,
      )
      .bind(id, after),
    db.prepare('SELECT url, title, created_at FROM page_views WHERE session_id = ? ORDER BY created_at ASC LIMIT 200').bind(id),
    db
      .prepare('SELECT id, created_at, name, email, phone, channel, message, page_url FROM leads WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(id),
    db.prepare('SELECT COALESCE(SUM(rating = 1), 0) AS up, COALESCE(SUM(rating = -1), 0) AS down FROM feedback WHERE session_id = ?').bind(id),
    db.prepare('SELECT tag FROM conversation_tags WHERE session_id = ? ORDER BY created_at ASC, tag ASC').bind(id),
    db.prepare('SELECT id, body, created_at FROM notes WHERE session_id = ? ORDER BY created_at ASC LIMIT 200').bind(id),
    db.prepare('UPDATE conversations SET unread = 0 WHERE id = ? AND unread != 0').bind(id),
  ]);
  const conv = (res[0].results ?? [])[0] as Record<string, unknown> | undefined;
  if (!conv) return jsonResponse({ error: 'not_found' }, 404);
  const messages = (res[1].results ?? []) as Array<Record<string, unknown>>;
  const lead = (res[3].results ?? [])[0] as Record<string, unknown> | undefined;
  const votes = ((res[4].results ?? [])[0] as { up: number; down: number } | undefined) ?? { up: 0, down: 0 };
  return jsonResponse({
    conversation: {
      id: conv.id,
      createdAt: conv.created_at,
      updatedAt: conv.updated_at,
      pageUrl: conv.page_url,
      product: conv.product,
      lang: conv.lang,
      msgCount: conv.msg_count,
      country: conv.country,
      city: conv.city,
      device: conv.device,
      os: conv.os,
      browser: conv.browser,
      mode: conv.mode,
      status: conv.status,
      // Short ids cannot be answered live (the widget only polls strong ids).
      legacy: !isStrongId(id) && !conv.channel,
      unread: conv.unread,
      lastAgentAt: conv.last_agent_at ?? null,
      csat: { requested: conv.csat_requested === 1, score: conv.csat ?? null, comment: conv.csat_comment ?? null, at: conv.csat_at ?? null },
      // Instagram / Facebook (social.ts). draft.meta.sentAt = the assistant already sent it.
      channel: conv.channel ?? null,
      social: socialSummary(conv.social),
      draft: conv.channel
        ? { text: conv.draft ?? null, kind: conv.draft_kind ?? null, at: conv.draft_at ?? null, meta: parseJson(conv.draft_meta) }
        : null,
    },
    messages: messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.created_at,
      provider: m.provider,
      ragHits: m.rag_hits,
      handoff: m.handoff === 1,
      pageUrl: m.page_url,
      rating: m.rating ?? null,
    })),
    votes,
    tags: ((res[5].results ?? []) as Array<{ tag: string }>).map((t) => t.tag),
    notes: ((res[6].results ?? []) as Array<{ id: string; body: string; created_at: number }>).map((n) => ({ id: n.id, body: n.body, createdAt: n.created_at })),
    pageViews: ((res[2].results ?? []) as Array<Record<string, unknown>>).map((v) => ({ url: v.url, title: v.title, createdAt: v.created_at })),
    lead: lead
      ? { id: lead.id, createdAt: lead.created_at, name: lead.name, email: lead.email, phone: lead.phone, channel: lead.channel, message: lead.message, pageUrl: lead.page_url }
      : null,
  });
}

// conversations.social (JSON written by social.ts) -> the fields the panel shows.
function socialSummary(raw: unknown): { name: string | null; username: string | null; permalink: string | null; caption: string | null } | null {
  const j = parseJson(raw) as Record<string, unknown> | null;
  if (!j) return null;
  const s = (v: unknown, n: number) => (typeof v === 'string' && v ? v.slice(0, n) : null);
  return { name: s(j.name, 120), username: s(j.username, 60), permalink: s(j.permalink, 300), caption: s(j.caption, 300) };
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// notify column: JSON of { channel: { ok, info } }. Only the ok flags leave the server.
function notifyFlags(raw: unknown): Record<string, boolean> | null {
  if (typeof raw !== 'string') return null;
  try {
    const j = JSON.parse(raw) as Record<string, { ok?: boolean }>;
    const out: Record<string, boolean> = {};
    for (const k of ['telegram', 'whatsapp', 'email']) if (j[k]) out[k] = !!j[k].ok;
    return out;
  } catch {
    return null;
  }
}

async function listLeads(env: PanelEnv, url: URL): Promise<Response> {
  const before = beforeParam(url);
  const res = await env
    .DB!.prepare(
      `SELECT id, created_at, session_id, name, email, phone, channel, message, page_url, notify
       FROM leads WHERE (?1 IS NULL OR created_at < ?1) ORDER BY created_at DESC LIMIT ${PAGE_SIZE + 1}`,
    )
    .bind(before)
    .all();
  const rows = (res.results ?? []) as Array<Record<string, unknown>>;
  const page = rows.slice(0, PAGE_SIZE);
  return jsonResponse({
    items: page.map((l) => ({
      id: l.id,
      createdAt: l.created_at,
      sessionId: l.session_id,
      name: l.name,
      email: l.email,
      phone: l.phone,
      channel: l.channel,
      message: l.message,
      pageUrl: l.page_url,
      notified: notifyFlags(l.notify),
    })),
    next: rows.length > PAGE_SIZE ? page[page.length - 1].created_at : null,
  });
}

// Assistant answers worth a human look: thumbs down, handoff, or no KB hit.
async function listUnanswered(env: PanelEnv, url: URL): Promise<Response> {
  const before = beforeParam(url);
  const res = await env
    .DB!.prepare(
      `SELECT m.id, m.session_id, m.created_at, m.content AS answer, m.handoff, m.rag_hits, f.rating,
              (SELECT u.content FROM messages u WHERE u.session_id = m.session_id AND u.role = 'user' AND u.created_at < m.created_at
               ORDER BY u.created_at DESC LIMIT 1) AS question
       FROM messages m LEFT JOIN feedback f ON f.message_id = m.id
       WHERE m.role = 'assistant' AND (f.rating = -1 OR m.handoff = 1 OR m.rag_hits = 0)
         AND (?1 IS NULL OR m.created_at < ?1)
       ORDER BY m.created_at DESC LIMIT ${PAGE_SIZE + 1}`,
    )
    .bind(before)
    .all();
  const rows = (res.results ?? []) as Array<Record<string, unknown>>;
  const page = rows.slice(0, PAGE_SIZE);
  return jsonResponse({
    items: page.map((m) => ({
      id: m.id,
      sessionId: m.session_id,
      createdAt: m.created_at,
      question: typeof m.question === 'string' ? m.question.slice(0, 300) : null,
      answer: typeof m.answer === 'string' ? m.answer.slice(0, 400) : '',
      handoff: m.handoff === 1,
      noKb: m.rag_hits === 0,
      thumbsDown: m.rating === -1,
    })),
    next: rows.length > PAGE_SIZE ? page[page.length - 1].created_at : null,
  });
}

// Push subscriptions ---------------------------------------------------------------------

interface SubscribeBody {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown };
}

// Hosts of the real push services. The Worker POSTs to whatever endpoint is stored,
// so anything else would be a server-side request forgery primitive.
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const PUSH_HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];

function validEndpoint(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 1000) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname;
  if (!PUSH_HOSTS.has(host) && !PUSH_HOST_SUFFIXES.some((x) => host.endsWith(x))) return null;
  return u.href;
}

function validKey(v: unknown, bytes: number, firstByte?: number): string | null {
  if (typeof v !== 'string' || v.length > 200 || !/^[A-Za-z0-9_-]+$/.test(v)) return null;
  try {
    const raw = b64urlDecode(v);
    if (raw.length !== bytes || (firstByte !== undefined && raw[0] !== firstByte)) return null;
  } catch {
    return null;
  }
  return v;
}

async function pushSubscribe(request: Request, env: PanelEnv): Promise<Response> {
  let body: SubscribeBody;
  try {
    body = (await request.json()) as SubscribeBody;
  } catch {
    return jsonResponse({ error: 'invalid_body' }, 400);
  }
  const endpoint = validEndpoint(body.endpoint);
  const p256dh = validKey(body.keys?.p256dh, 65, 4);
  const auth = validKey(body.keys?.auth, 16);
  if (!endpoint || !p256dh || !auth) return jsonResponse({ error: 'invalid_subscription' }, 400);
  const db = env.DB!;
  const known = await db.prepare('SELECT 1 AS ok FROM push_subs WHERE endpoint = ?').bind(endpoint).first();
  if (!known) {
    const total = await db.prepare('SELECT COUNT(*) AS n FROM push_subs').first<CountRow>();
    if ((total?.n ?? 0) >= MAX_PUSH_SUBS) return jsonResponse({ error: 'too_many_subscriptions' }, 409);
  }
  await db
    .prepare(
      `INSERT INTO push_subs (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
    )
    .bind(endpoint, p256dh, auth, Date.now())
    .run();
  return jsonResponse({ ok: true });
}

async function pushUnsubscribe(request: Request, env: PanelEnv): Promise<Response> {
  let body: { endpoint?: unknown };
  try {
    body = (await request.json()) as { endpoint?: unknown };
  } catch {
    return jsonResponse({ error: 'invalid_body' }, 400);
  }
  const endpoint = validEndpoint(body.endpoint);
  if (!endpoint) return jsonResponse({ error: 'invalid_subscription' }, 400);
  await env.DB!.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
  return jsonResponse({ ok: true });
}

// A missing or malformed JSON body is treated as {}: each handler validates its fields.
async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const j = await request.json();
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// Router -----------------------------------------------------------------------------------

// Installed copies of the old panel PWA fetch this on their next update check: it
// drops its push subscription and caches, unregisters itself and sends any open
// window to the CRM.
const RETIRED_SW_JS = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  try { const s = await self.registration.pushManager.getSubscription(); if (s) await s.unsubscribe(); } catch (_) {}
  try { for (const k of await caches.keys()) await caches.delete(k); } catch (_) {}
  await self.registration.unregister();
  for (const c of await self.clients.matchAll({ type: 'window' })) { try { c.navigate(MOVED_TO); } catch (_) {} }
})()));
`;

async function isTrustedService(request: Request, env: PanelEnv): Promise<boolean> {
  const got = request.headers.get('x-panel-service-key');
  if (!env.PANEL_SERVICE_KEY || !got) return false;
  // Compare digests so the comparison is constant-time and length-independent.
  return ctEqual(await sha256Hex(got), await sha256Hex(env.PANEL_SERVICE_KEY));
}

export async function handlePanel(request: Request, env: PanelEnv, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  const moved = env.PANEL_MOVED_TO && /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9/_-]*)?$/.test(env.PANEL_MOVED_TO) ? env.PANEL_MOVED_TO : null;

  if (moved && !path.startsWith('/panel/api/')) {
    if (path === '/panel/sw.js') {
      return new Response(`const MOVED_TO = ${JSON.stringify(moved)};\n${RETIRED_SW_JS}`, {
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', ...SECURITY_HEADERS },
      });
    }
    return new Response(null, { status: 302, headers: { location: moved, 'cache-control': 'no-store', ...SECURITY_HEADERS } });
  }

  if (!path.startsWith('/panel/api/')) {
    const asset = ASSETS[path];
    if (!asset || (method !== 'GET' && method !== 'HEAD')) {
      return new Response('Not found', { status: asset ? 405 : 404, headers: { ...SECURITY_HEADERS, 'cache-control': 'no-store' } });
    }
    return new Response(method === 'HEAD' ? null : asset.body, {
      headers: { 'content-type': asset.type, 'cache-control': 'no-cache', ...SECURITY_HEADERS },
    });
  }

  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') return jsonResponse({ error: 'method_not_allowed' }, 405);
  const trusted = await isTrustedService(request, env);
  if (moved && !trusted) return jsonResponse({ error: 'moved', location: moved }, 410);
  if (!trusted && (method === 'POST' || method === 'DELETE')) {
    // Same-origin requests made by the panel itself, nothing else.
    const origin = request.headers.get('origin');
    if (request.headers.get('x-requested-with') !== 'panel' || (origin !== null && origin !== url.origin)) {
      return jsonResponse({ error: 'forbidden' }, 403);
    }
  }

  try {
    if (method === 'POST' && path === '/panel/api/login/start') return await loginStart(request, env, url);
    if (method === 'POST' && path === '/panel/api/login/verify') return await loginVerify(request, env, url);

    if (!trusted && !(await hasSession(request, env))) return jsonResponse({ error: 'unauthorized' }, 401);
    if (method === 'POST' && path === '/panel/api/logout') return await logout(request, env);
    if (method === 'GET' && path === '/panel/api/push/key') {
      const keys = await getVapidKeys(env.DB);
      return keys ? jsonResponse({ key: keys.publicKey }) : jsonResponse({ error: 'unavailable' }, 503);
    }
    if (!env.DB) return jsonResponse({ error: 'unavailable' }, 503);

    if (method === 'GET' && path === '/panel/api/stats') return await stats(env, url);
    if (method === 'GET' && path === '/panel/api/conversations') return await listConversations(env, url);
    // Instagram / Facebook automatic replies: the global switch.
    if (path === '/panel/api/social' && (method === 'GET' || method === 'POST')) {
      if (method === 'POST') {
        const b = await readJson(request);
        if (typeof b.autoreply !== 'boolean') return jsonResponse({ error: 'invalid_autoreply' }, 400);
        await setAutoReply(env.DB, b.autoreply);
      }
      return jsonResponse({ autoreply: await autoReplyOn(env.DB) });
    }
    if (path.startsWith('/panel/api/conversations/')) {
      // /conversations/:id[/:sub[/:arg]]
      const parts = path.slice('/panel/api/conversations/'.length).split('/');
      let id = '';
      let arg = '';
      try {
        id = decodeURIComponent(parts[0]);
        arg = parts[2] === undefined ? '' : decodeURIComponent(parts[2]);
      } catch {
        // malformed escape: falls through to the not-found answer below
      }
      const sub = parts[1];
      if (!isValidId(id)) return jsonResponse({ error: 'not_found' }, 404);
      if (method === 'GET' && sub === undefined) return await conversationDetail(env, id, url);
      if (parts.length <= 3) {
        const run = async (fn: () => Promise<inbox.Out>) => {
          const out = await fn();
          return jsonResponse(out.data, out.status);
        };
        const json = () => readJson(request);
        if (method === 'POST' && parts.length === 2) {
          if (sub === 'reply') return await run(async () => inbox.postReply(env, ctx, id, await json()));
          if (sub === 'mode') return await run(async () => inbox.setMode(env, id, await json()));
          if (sub === 'status') return await run(async () => inbox.setStatus(env, id, await json()));
          if (sub === 'draft') return await run(() => inbox.makeDraft(env, id));
          if (sub === 'ask-contact') return await run(() => inbox.askContact(env, id));
          if (sub === 'tags') return await run(async () => inbox.addTag(env, id, await json()));
          if (sub === 'notes') return await run(async () => inbox.addNote(env, id, await json()));
        }
        if (method === 'GET' && sub === 'notes' && parts.length === 2) return await run(() => inbox.listNotes(env, id));
        if (method === 'DELETE' && sub === 'tags' && parts.length === 3) return await run(() => inbox.removeTag(env, id, arg));
        if (method === 'DELETE' && sub === 'notes' && parts.length === 3) return await run(() => inbox.deleteNote(env, id, arg));
      }
      return jsonResponse({ error: 'not_found' }, 404);
    }
    if (method === 'GET' && path === '/panel/api/tags') {
      const out = await inbox.listTagSuggestions(env);
      return jsonResponse(out.data, out.status);
    }
    if (path === '/panel/api/canned' || path.startsWith('/panel/api/canned/')) {
      const cid = path === '/panel/api/canned' ? '' : path.slice('/panel/api/canned/'.length);
      let out: inbox.Out | null = null;
      const bodyJson = () => readJson(request);
      if (method === 'GET' && cid === '') out = await inbox.listCanned(env);
      else if (method === 'POST' && cid === '') out = await inbox.saveCanned(env, null, await bodyJson());
      else if (isValidId(cid) && method === 'POST') out = await inbox.saveCanned(env, cid, await bodyJson());
      else if (isValidId(cid) && method === 'DELETE') out = await inbox.deleteCanned(env, cid);
      if (out) return jsonResponse(out.data, out.status);
    }
    // Live visitors, proactive rules, Help Center gaps.
    if (method === 'GET' && path === '/panel/api/presence') {
      const out = await presence.listOnline(env);
      return jsonResponse(out.data, out.status);
    }
    const presenceMsg = /^\/panel\/api\/presence\/([^/]+)\/message$/.exec(path);
    if (method === 'POST' && presenceMsg) {
      const out = await presence.sendProactive(env, safeDecode(presenceMsg[1]), await readJson(request));
      return jsonResponse(out.data, out.status);
    }
    if (path === '/panel/api/triggers' || path.startsWith('/panel/api/triggers/')) {
      const tid = path === '/panel/api/triggers' ? '' : safeDecode(path.slice('/panel/api/triggers/'.length));
      let out: inbox.Out | null = null;
      if (method === 'GET' && tid === '') out = await triggers.listTriggers(env);
      else if (method === 'POST' && tid === '') out = await triggers.saveTrigger(env, null, await readJson(request));
      else if (isValidId(tid) && method === 'POST') out = await triggers.saveTrigger(env, tid, await readJson(request));
      else if (isValidId(tid) && method === 'DELETE') out = await triggers.deleteTrigger(env, tid);
      if (out) return jsonResponse(out.data, out.status);
    }
    if (method === 'GET' && path === '/panel/api/gaps') {
      const out = await gaps.listGaps(env, url);
      return jsonResponse(out.data, out.status);
    }
    if (method === 'POST' && path === '/panel/api/gaps/draft') {
      const out = await gaps.draftArticle(env, await readJson(request));
      return jsonResponse(out.data, out.status);
    }
    if (method === 'GET' && path === '/panel/api/leads') return await listLeads(env, url);
    if (method === 'GET' && path === '/panel/api/unanswered') return await listUnanswered(env, url);
    if (method === 'POST' && path === '/panel/api/push/subscribe') return await pushSubscribe(request, env);
    if (method === 'POST' && path === '/panel/api/push/unsubscribe') return await pushUnsubscribe(request, env);
  } catch (e) {
    console.error('panel error:', path, (e as Error)?.message);
    return jsonResponse({ error: 'server_error' }, 500);
  }
  return jsonResponse({ error: 'not_found' }, 404);
}
