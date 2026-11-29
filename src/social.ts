// social.ts
// Instagram DMs, Messenger messages and Instagram / Facebook comments of the Yammbo page.
//
//   GET  /meta/webhook   Meta's subscription check (hub.verify_token = META_VERIFY_TOKEN)
//   POST /meta/webhook   events, signed with X-Hub-Signature-256 = HMAC-SHA256(META_APP_SECRET, raw body)
//
// Every message or comment becomes a conversation in the shared inbox (channel != NULL), shown
// in the CRM under /chat, with a reply written for it (the draft). PHASE 2 (28-nov-2026):
// - With the switch on (settings.social_autoreply = 'on', CRM > Chat > Ajustes) and the
//   conversation in mode 'bot', the reply is SENT: a DM answer, or a public reply under the comment.
// - Answers that need a person (price / buy / trial, the model handed off, blocked or failed
//   answers) are sent too (they say the team will answer) and move the conversation to 'waiting':
//   no more automatic answers there until the team hands it back. Same after AUTO_PER_CONV_HOUR.
// - A reply written by the team in the Instagram / Facebook app (the echo) takes the conversation
//   over (mode 'human'). Our own sends come back as echoes too: they are recognised by their text.
// - The team can also answer from the CRM (postReply -> teamReply), which sends through Meta.
//
// How a draft is made (measured on 27-nov-2026, see the CRM memory notes):
// - The reply language is decided in code and stated to the model: left to the model, short
//   English messages ("ok thanks", "Info please") got Spanish answers 6 times in 22.
// - Price, trial and "I want to buy" never reach the model: every model tested promised a
//   "30-day free trial" at least once. They get a fixed answer and a lead alert.
// - Every model answer passes an output filter (phone numbers, money, free/trial, links outside
//   yammbo.com, voseo); a rejected answer is replaced by a safe one and kept for review.
// - Groq only (free plan: over the limit it answers 429, it never bills): GROQ_MODEL, then
//   gpt-oss-20b, which has its own quota.

import { messageLanguage, type BrainEnv } from './brain';
import { crmAlert, type CrmEnv } from './crm';
import { hit } from './limit';
import { PRODUCT_NAMES, type Product } from './page';
import { retrieve, type KbChunk, type RagEnv } from './rag';
import { buildKbSectionFromChunks } from './system-prompt';
import type { StoreEnv } from './store';

export interface SocialEnv extends BrainEnv, RagEnv, StoreEnv, CrmEnv {
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  META_PAGE_TOKEN?: string; // sender names, post captions and, from phase 2, sending replies
  GROQ_SOCIAL_API_KEY?: string; // own key for this feature; falls back to GROQ_API_KEY
  FB_PAGE_ID?: string;
  IG_BUSINESS_ID?: string;
  SOCIAL_DRAFTS?: string; // "on" = write drafts; anything else = store and alert only
}

export type Channel = 'instagram' | 'messenger' | 'ig_comment' | 'fb_comment';
type Lang = 'es' | 'en';

const GRAPH = 'https://graph.facebook.com/v26.0';
const FALLBACK_MODEL = 'openai/gpt-oss-20b';
const DRAFTS_PER_HOUR = 60;
const HOUR_MS = 3600_000;
const MAX_IN = 2000;
const AUTO_KEY = 'social_autoreply'; // settings row: 'on' = send replies, anything else = drafts only
const AUTO_PER_CONV_HOUR = 8; // a person (or another bot) cannot keep ours talking forever
const AUTO_PER_HOUR = 120;
const OWN_ECHO_MS = 15 * 60_000;
const MAX_OUT_DM = 1000; // Instagram's DM limit, in UTF-8 BYTES (Messenger allows 2000 characters)
const MAX_OUT_COMMENT = 2000;

export const CHANNEL_LABEL: Record<Channel, string> = {
  instagram: 'Instagram DM',
  messenger: 'Messenger',
  ig_comment: 'Comentario en Instagram',
  fb_comment: 'Comentario en Facebook',
};

// ─── Webhook ────────────────────────────────────────────────────────────────

export function verifySubscription(env: SocialEnv, url: URL): Response {
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token') || '';
  const challenge = url.searchParams.get('hub.challenge') || '';
  if (mode === 'subscribe' && env.META_VERIFY_TOKEN && safeEqual(token, env.META_VERIFY_TOKEN) && /^[\w-]{1,200}$/.test(challenge)) {
    return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return new Response('forbidden', { status: 403 });
}

export async function receiveWebhook(request: Request, env: SocialEnv, ctx: ExecutionContext): Promise<Response> {
  if (!env.META_APP_SECRET) return new Response('not configured', { status: 503 });
  const raw = await request.text();
  if (raw.length > 512_000) return new Response('too large', { status: 413 });
  const sig = request.headers.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + (await hmacHex(env.META_APP_SECRET, raw));
  if (!safeEqual(sig, expected)) return new Response('bad signature', { status: 401 });
  let payload: MetaPayload;
  try {
    payload = JSON.parse(raw) as MetaPayload;
  } catch {
    return new Response('bad json', { status: 400 });
  }
  // Meta wants a fast 200 and retries otherwise; the work runs after the response.
  ctx.waitUntil(
    processPayload(env, payload).catch((e) => console.error('social webhook failed:', (e as Error)?.message ?? e)),
  );
  return new Response('EVENT_RECEIVED', { status: 200 });
}

interface MetaPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      timestamp?: number;
      message?: { mid?: string; text?: string; is_echo?: boolean; is_deleted?: boolean; attachments?: Array<{ type?: string }> };
    }>;
    changes?: Array<{ field?: string; value?: Record<string, unknown> }>;
  }>;
}

// One normalised incoming event.
export interface SocialEvent {
  channel: Channel;
  convId: string; // conversations.id
  msgId: string; // messages.id (Meta's id: retries are ignored)
  fromTeam: boolean; // written by the page itself (echo / our own comment)
  personId: string;
  name?: string;
  username?: string;
  text: string;
  at: number;
  postId?: string;
  commentId?: string;
  threadId?: string; // comments: the top comment a reply goes under
  parentId?: string; // comments: the comment this one answers, if any
}

// Conversation ids of this module. The public widget endpoints must never accept them
// (index.ts / isStrongId): a Facebook comment id is public and long enough to look like a widget id.
export function isSocialId(v: unknown): boolean {
  return typeof v === 'string' && /^(igdm|fbdm|igcm|fbcm)_/.test(v);
}

const idPart = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '').slice(0, 58);
// <post>_<person>, short enough for the 64-character conversation ids (isValidId).
const commentKey = (post: string, person: string) => `${post.replace(/[^A-Za-z0-9]/g, '').slice(0, 28)}_${person.replace(/[^A-Za-z0-9]/g, '').slice(0, 28)}`;

export function normalise(env: SocialEnv, p: MetaPayload): SocialEvent[] {
  const out: SocialEvent[] = [];
  const pageId = env.FB_PAGE_ID || '';
  const igId = env.IG_BUSINESS_ID || '';
  for (const e of p.entry ?? []) {
    const isIg = p.object === 'instagram';
    if (p.object !== 'instagram' && p.object !== 'page') continue;
    // The app serves other pages too: only ours.
    if (e.id !== (isIg ? igId : pageId)) continue;
    for (const m of e.messaging ?? []) {
      const msg = m.message;
      if (!msg?.mid || msg.is_deleted) continue;
      const echo = msg.is_echo === true;
      const person = echo ? m.recipient?.id : m.sender?.id;
      if (!person) continue;
      let text = (msg.text || '').trim();
      if (!text && msg.attachments?.length) text = `[${msg.attachments.map((a) => a.type || 'adjunto').join(', ')}]`;
      if (!text) continue;
      const channel: Channel = isIg ? 'instagram' : 'messenger';
      out.push({
        channel,
        convId: `${isIg ? 'igdm' : 'fbdm'}_${idPart(person)}`,
        msgId: `meta:${msg.mid.slice(0, 200)}`,
        fromTeam: echo,
        personId: person,
        text: text.slice(0, MAX_IN),
        at: m.timestamp || Date.now(),
      });
    }
    for (const c of e.changes ?? []) {
      const v = c.value ?? {};
      if (isIg && c.field === 'comments') {
        const id = String(v.id ?? '');
        const from = (v.from ?? {}) as { id?: string; username?: string };
        const text = String(v.text ?? '').trim();
        if (!id || !from.id || !text) continue;
        const parent = typeof v.parent_id === 'string' ? v.parent_id : '';
        const media = (v.media ?? {}) as { id?: string };
        out.push({
          channel: 'ig_comment',
          // One conversation per post and person: two comments of the same person get one answer.
          convId: media.id ? `igcm_${commentKey(media.id, from.id)}` : `igcm_${idPart(parent || id)}`,
          msgId: `meta:${id}`,
          fromTeam: from.id === igId,
          personId: from.id,
          username: from.username,
          text: text.slice(0, MAX_IN),
          at: Date.now(),
          postId: media.id,
          commentId: id,
          threadId: parent || id,
          parentId: parent || undefined,
        });
      }
      if (!isIg && c.field === 'feed' && v.item === 'comment' && v.verb === 'add') {
        const id = String(v.comment_id ?? '');
        const from = (v.from ?? {}) as { id?: string; name?: string };
        const text = String(v.message ?? '').trim();
        if (!id || !from.id || !text) continue;
        const parent = typeof v.parent_id === 'string' && v.parent_id !== v.post_id ? v.parent_id : '';
        const post = typeof v.post_id === 'string' ? v.post_id.slice(v.post_id.lastIndexOf('_') + 1) : '';
        out.push({
          channel: 'fb_comment',
          convId: post ? `fbcm_${commentKey(post, from.id)}` : `fbcm_${idPart(parent || id)}`,
          msgId: `meta:${id}`,
          fromTeam: from.id === pageId,
          personId: from.id,
          name: from.name,
          text: text.slice(0, MAX_IN),
          at: typeof v.created_time === 'number' ? v.created_time * 1000 : Date.now(),
          postId: typeof v.post_id === 'string' ? v.post_id : undefined,
          commentId: id,
          threadId: parent || id,
          parentId: parent || undefined,
        });
      }
    }
  }
  return out;
}

// waitUntil gives the work about 30 s after the response: conversations run in parallel, the
// events of one conversation in order. One event costs at most ~5 s (Graph) + RAG + 2 x 9 s (Groq).
async function processPayload(env: SocialEnv, p: MetaPayload): Promise<void> {
  const byConv = new Map<string, SocialEvent[]>();
  for (const ev of normalise(env, p)) byConv.set(ev.convId, [...(byConv.get(ev.convId) ?? []), ev]);
  const runs = [...byConv.values()].map(async (evs) => {
    for (const ev of evs) await handleEvent(env, ev);
  });
  for (const r of await Promise.allSettled(runs)) {
    if (r.status === 'rejected') console.error('social event failed:', (r.reason as Error)?.message ?? r.reason);
  }
}

interface SocialInfo {
  from: string;
  name?: string;
  username?: string;
  postId?: string;
  commentId?: string;
  permalink?: string;
  caption?: string;
  target?: string; // comments: the top comment our reply goes under
}

async function handleEvent(env: SocialEnv, ev: SocialEvent): Promise<void> {
  const db = env.DB!;
  const now = Date.now();
  const comment = ev.channel === 'ig_comment' || ev.channel === 'fb_comment';
  if (comment && ev.fromTeam) {
    // Our own reply coming back: its thread may belong to someone else's comment, so it is
    // recognised by text in any comment conversation first.
    const ours =
      (
        await db
          .prepare(
            "SELECT m.content FROM messages m JOIN conversations c ON c.id = m.session_id WHERE c.channel = ? AND m.id LIKE 'out:%' AND m.role IN ('assistant', 'agent') AND m.created_at > ? ORDER BY m.created_at DESC LIMIT 30",
          )
          .bind(ev.channel, now - OWN_ECHO_MS)
          .all<{ content: string }>()
      ).results ?? [];
    if (ours.some((r) => norm(r.content) === norm(ev.text))) return;
    // A comment the team wrote: it belongs to the conversation of the comment it answers.
    // Our own top-level comments (no parent we know) are not conversations.
    const owner = ev.parentId
      ? await db.prepare('SELECT session_id FROM messages WHERE id = ?').bind(`meta:${ev.parentId}`).first<{ session_id: string }>()
      : null;
    const mine =
      !owner && ev.parentId
        ? await db.prepare("SELECT id AS session_id FROM conversations WHERE channel = ? AND json_extract(social, '$.lastOut') = ?").bind(ev.channel, ev.parentId).first<{ session_id: string }>()
        : null;
    const conv = owner ?? mine;
    if (!conv) return;
    ev.convId = conv.session_id;
  }
  const existing = await db
    .prepare('SELECT social, lang, product, mode FROM conversations WHERE id = ?')
    .bind(ev.convId)
    .first<{ social: string | null; lang: string | null; product: string | null; mode: string | null }>();

  // Our own reply coming back (the echo of a DM we sent, the webhook of our comment): deliver()
  // stored it before sending. Matched by text, since the echo can arrive before Meta's answer.
  if (ev.fromTeam && existing && (await isOwnEcho(db, ev.convId, ev.text, now))) return;

  // Who wrote, and about which post: looked up once per conversation.
  let info: SocialInfo = existing?.social ? safeJson<SocialInfo>(existing.social) ?? { from: ev.personId } : { from: ev.personId };
  if (!existing) {
    info = { from: ev.personId, name: ev.name, username: ev.username, postId: ev.postId, commentId: ev.commentId, target: ev.threadId };
    await enrich(env, ev, info);
  }
  const postLang = info.caption ? messageLanguage(info.caption) : null;
  const product = existing?.product ?? productOf(`${info.caption ?? ''} ${ev.text}`);

  // Message and conversation in one transaction: the message insert is the dedupe (Meta retries
  // carry the same id) and the conversation upsert only runs when it inserted a row (changes() = 1),
  // so concurrent first events of one conversation cannot lose a message or double-count it.
  // New conversations start in mode 'bot' (the assistant may answer when the switch is on).
  const team = ev.fromTeam ? 1 : 0;
  const res = await db.batch([
    db
      .prepare('INSERT OR IGNORE INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(ev.msgId, ev.convId, ev.fromTeam ? 'agent' : 'user', ev.text, now),
    db
      .prepare(
        `INSERT INTO conversations (id, created_at, updated_at, product, lang, msg_count, mode, status, unread, channel, social, last_agent_at)
         SELECT ?1, ?2, ?2, ?3, ?4, 1, CASE WHEN ?5 = 1 THEN 'human' ELSE 'bot' END, 'open', 1 - ?5, ?6, ?7, CASE WHEN ?5 = 1 THEN ?2 END
         WHERE changes() = 1
         ON CONFLICT(id) DO UPDATE SET
           updated_at = ?2,
           msg_count = msg_count + 1,
           unread = CASE WHEN ?5 = 1 THEN 0 ELSE unread + 1 END,
           status = CASE WHEN ?5 = 1 THEN status ELSE 'open' END,
           last_agent_at = CASE WHEN ?5 = 1 THEN ?2 ELSE last_agent_at END,
           -- the team answered from the Instagram / Facebook app: it takes the conversation over
           mode = CASE WHEN ?5 = 1 THEN 'human' ELSE mode END,
           draft = CASE WHEN ?5 = 1 THEN NULL ELSE draft END,
           draft_kind = CASE WHEN ?5 = 1 THEN NULL ELSE draft_kind END,
           -- comments: our answer goes under the person's latest comment thread
           social = CASE WHEN ?8 IS NOT NULL THEN json_set(COALESCE(social, '{}'), '$.target', ?8) ELSE social END`,
      )
      .bind(ev.convId, now, product, postLang, team, ev.channel, JSON.stringify(info), comment && !ev.fromTeam ? ev.threadId ?? null : null),
  ]);
  if ((res[0].meta?.changes ?? 0) === 0) return; // Meta retry of an event we already have
  if (ev.fromTeam) return;

  // Only a photo, audio, sticker or story reaction: no reply of its own.
  const attachment = /^\[[^\]]*\]$/.test(ev.text);
  const mode = existing?.mode ?? 'bot';
  if (mode === 'bot' && env.SOCIAL_DRAFTS === 'on' && (await autoReplyOn(db))) {
    // People send several messages in a row: wait for the rest. The cron (runPending) answers
    // once nothing new arrived for WAIT_MS, everything in one reply. An attachment pushes the wait back.
    const r = attachment
      ? await db.prepare("UPDATE conversations SET draft_at = ?1 WHERE id = ?2 AND draft_kind = 'pending'").bind(now, ev.convId).run()
      : await db.prepare("UPDATE conversations SET draft = NULL, draft_kind = 'pending', draft_at = ?1 WHERE id = ?2").bind(now, ev.convId).run();
    if ((r.meta?.changes ?? 0) > 0) return;
  }
  // Drafts only (switch off, or the team is in charge), or an attachment with nothing to answer.
  const d = env.SOCIAL_DRAFTS === 'on' && !attachment ? await draftFor(env, ev.convId) : null;
  const needsTeam = !!d && draftNeedsTeam(d);
  await alertTeam(env, ev.convId, ev.channel, info, ev.text, {
    level: needsTeam || attachment ? 'warn' : 'info',
    title: attachment ? ' envió un adjunto' : whyText(d),
    extra: d ? `\n\nBorrador: ${d.text}` : '',
    push: true,
  });
}

const WAIT_MS = 55_000; // ~1 min of quiet (the cron runs every minute) before answering
const STUCK_MS = 5 * 60_000; // a run that died mid-way is picked up again after this

const draftNeedsTeam = (d: Draft) => d.kind !== 'llm' || d.meta.flags.includes('handoff') || !!d.meta.intent;
const whyText = (d: Draft | null) => (d?.meta.intent ? ' pregunta por precios o contratar' : d && draftNeedsTeam(d) ? ' necesita al equipo' : '');

async function alertTeam(
  env: SocialEnv,
  convId: string,
  channel: Channel,
  info: SocialInfo | null,
  said: string,
  a: { level: 'info' | 'warn'; title: string; extra: string; push: boolean },
): Promise<void> {
  const who = info?.username ? `@${info.username}` : info?.name || 'Alguien';
  await crmAlert(env, {
    level: a.level,
    title: `${CHANNEL_LABEL[channel]}: ${who}${a.title}`,
    body: `«${said.slice(0, 500)}»${a.extra}`,
    link: `/chat/c/${convId}`,
    key: `chat:${convId}`,
    push: a.push,
  });
}

// Cron, every minute: answers the conversations that have been quiet for WAIT_MS.
export async function runPending(env: SocialEnv, now = Date.now()): Promise<void> {
  if (!env.DB || env.SOCIAL_DRAFTS !== 'on') return;
  const due =
    (
      await env.DB.prepare(
        `SELECT id FROM conversations WHERE channel IS NOT NULL
           AND ((draft_kind = 'pending' AND draft_at <= ?1) OR (draft_kind = 'working' AND draft_at <= ?2))
         ORDER BY draft_at LIMIT 20`,
      )
        .bind(now - WAIT_MS, now - STUCK_MS)
        .all<{ id: string }>()
    ).results ?? [];
  if (!due.length) return;
  const on = await autoReplyOn(env.DB);
  for (let i = 0; i < due.length; i += 4) {
    const runs = await Promise.allSettled(due.slice(i, i + 4).map((r) => answerPending(env, r.id, on, now)));
    for (const r of runs) if (r.status === 'rejected') console.error('social pending failed:', (r.reason as Error)?.message ?? r.reason);
  }
}

async function answerPending(env: SocialEnv, convId: string, on: boolean, now: number): Promise<void> {
  const db = env.DB!;
  // Claim it: two overlapping cron runs never answer the same conversation.
  const conv = await db
    .prepare(
      `UPDATE conversations SET draft_kind = 'working', draft_at = ?1
       WHERE id = ?2 AND ((draft_kind = 'pending' AND draft_at <= ?3) OR (draft_kind = 'working' AND draft_at <= ?4))
       RETURNING channel, mode, social`,
    )
    .bind(Date.now(), convId, now - WAIT_MS, now - STUCK_MS)
    .first<{ channel: Channel; mode: string; social: string | null }>();
  if (!conv) return;
  const info = conv.social ? safeJson<SocialInfo>(conv.social) : null;
  const block = await newUserMessages(db, convId);
  const lastAt = block.length ? block[block.length - 1].created_at : 0;
  const said = block.map((m) => m.content).join(' / ');

  const d = await draftFor(env, convId, true);
  if (!d) {
    // Our reply is already the newest row: a message that arrived while a reply was being sent
    // (or a run that died after sending). Nobody answers it automatically: tell the team.
    await db.prepare("UPDATE conversations SET draft_kind = NULL, unread = unread + 1 WHERE id = ? AND draft_kind = 'working'").bind(convId).run();
    const last = await db
      .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .bind(convId)
      .first<{ content: string }>();
    await alertTeam(env, convId, conv.channel, info, last?.content ?? '', { level: 'warn', title: ': mensaje sin respuesta automática, revísalo', extra: '', push: true });
    return;
  }
  const needsTeam = draftNeedsTeam(d);
  // Leaves 'working' (keeps 'pending' if a new message arrived meanwhile).
  const settle = () => db.prepare("UPDATE conversations SET draft_kind = ?1, draft_at = ?2 WHERE id = ?3 AND draft_kind = 'working'").bind(d.kind, Date.now(), convId).run();
  const draftOnly = async (title: string) => {
    await settle();
    await alertTeam(env, convId, conv.channel, info, said, { level: 'warn', title, extra: `\n\nBorrador: ${d.text}`, push: true });
  };
  // They wrote again while the reply was written: wait for the rest and answer all of it.
  if (await repend(db, convId, lastAt)) return;
  const mode = (await db.prepare('SELECT mode FROM conversations WHERE id = ?').bind(convId).first<{ mode: string }>())?.mode;
  if (!on || mode !== 'bot') return draftOnly(whyText(d));
  if ((await hit(db, `social-auto:${convId}`, HOUR_MS)) > AUTO_PER_CONV_HOUR || (await hit(db, 'social-auto', HOUR_MS)) > AUTO_PER_HOUR) {
    await db.prepare("UPDATE conversations SET mode = 'waiting' WHERE id = ? AND mode = 'bot'").bind(convId).run();
    return draftOnly(': demasiadas respuestas automáticas, pasa al equipo');
  }

  const out = conv.channel === 'instagram' || conv.channel === 'messenger' ? fitDm(d.text) : d.text.slice(0, MAX_OUT_COMMENT);
  const sent = await deliver(env, convId, conv.channel, out, 'assistant', {
    provider: d.meta.model ?? (d.kind === 'fixed' ? 'fija' : 'segura'),
    handoff: needsTeam,
  });
  if (!sent.ok) {
    await db
      .prepare("UPDATE conversations SET draft_meta = json_set(COALESCE(draft_meta, '{}'), '$.sendError', ?1) WHERE id = ?2")
      .bind(sent.error, convId)
      .run();
    return draftOnly(`: no se pudo enviar la respuesta automática (${sent.error})`);
  }
  // Price asked by DM: the fixed answer, then a question about their business (see FOLLOW_UP).
  if (d.meta.followUp) {
    const f = await deliver(env, convId, conv.channel, fitDm(d.meta.followUp), 'assistant', { provider: 'fija' });
    if (!f.ok) console.error('social follow-up failed:', f.error);
  }
  await db
    .prepare(
      `UPDATE conversations SET draft = NULL,
         draft_kind = CASE WHEN draft_kind = 'working' THEN ?4 ELSE draft_kind END,
         draft_meta = json_set(COALESCE(draft_meta, '{}'), '$.sentAt', ?1),
         unread = CASE WHEN ?2 = 1 THEN unread ELSE 0 END
       WHERE id = ?3`,
    )
    .bind(Date.now(), needsTeam ? 1 : 0, convId, d.kind)
    .run();
  await repend(db, convId, lastAt);
  await alertTeam(env, convId, conv.channel, info, said, {
    level: needsTeam ? 'warn' : 'info',
    title: needsTeam ? whyText(d) : ' · respondido',
    extra: `\n\nRespuesta enviada: ${out}`,
    push: needsTeam,
  });
}

// Their messages after our (or the team's) last reply, oldest first.
async function newUserMessages(db: D1Database, convId: string): Promise<Array<{ content: string; created_at: number }>> {
  const rows =
    (
      await db
        .prepare("SELECT role, content, created_at FROM messages WHERE session_id = ? AND role IN ('user', 'agent', 'assistant') ORDER BY created_at DESC, rowid DESC LIMIT 12")
        .bind(convId)
        .all<{ role: string; content: string; created_at: number }>()
    ).results ?? [];
  const out: Array<{ content: string; created_at: number }> = [];
  for (const r of rows) {
    if (r.role !== 'user') break;
    out.unshift(r);
  }
  return out;
}

// A message newer than `after` arrived: back to 'pending' (the next tick answers). True if so.
async function repend(db: D1Database, convId: string, after: number): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE conversations SET draft_kind = 'pending', draft_at = ?1, draft = NULL
       WHERE id = ?2 AND mode = 'bot' AND EXISTS (SELECT 1 FROM messages WHERE session_id = ?2 AND role = 'user' AND created_at > ?3)`,
    )
    .bind(Date.now(), convId, after)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

// ─── Sending ────────────────────────────────────────────────────────────────

export async function autoReplyOn(db: D1Database): Promise<boolean> {
  const r = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(AUTO_KEY).first<{ value: string }>();
  return r?.value === 'on';
}

export async function setAutoReply(db: D1Database, on: boolean): Promise<void> {
  await db
    .prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2')
    .bind(AUTO_KEY, on ? 'on' : 'off')
    .run();
}

const norm = (t: string) => t.replace(/\s+/g, ' ').trim();

async function isOwnEcho(db: D1Database, convId: string, text: string, now: number): Promise<boolean> {
  const rows =
    (
      await db
        .prepare("SELECT content FROM messages WHERE session_id = ? AND role IN ('assistant', 'agent') AND id LIKE 'out:%' AND created_at > ? ORDER BY created_at DESC LIMIT 10")
        .bind(convId, now - OWN_ECHO_MS)
        .all<{ content: string }>()
    ).results ?? [];
  const t = norm(text);
  return rows.some((r) => norm(r.content) === t);
}

type SendResult = { ok: true; id: string } | { ok: false; error: string };

// Stores the reply, then sends it. The row goes in first so that the echo, which can arrive
// before Meta's answer, is recognised as ours (isOwnEcho); it is removed if the send fails.
async function deliver(
  env: SocialEnv,
  convId: string,
  channel: Channel,
  text: string,
  role: 'assistant' | 'agent',
  extra: { provider?: string; handoff?: boolean },
): Promise<SendResult> {
  const db = env.DB!;
  const rowId = `out:${crypto.randomUUID()}`;
  const now = Date.now();
  await db
    .prepare('INSERT INTO messages (id, session_id, role, content, created_at, provider, handoff) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(rowId, convId, role, text, now, extra.provider ?? null, extra.handoff ? 1 : 0)
    .run();
  const r = await sendToMeta(env, convId, channel, text);
  if (!r.ok) {
    // Timed out: Meta may have sent it, so the row stays (its echo must still be recognised as ours).
    if (r.error === 'meta_unreachable') {
      await db.prepare("UPDATE messages SET provider = COALESCE(provider, '') || ' (sin confirmar)' WHERE id = ?").bind(rowId).run();
    } else {
      await db.prepare('DELETE FROM messages WHERE id = ?').bind(rowId).run();
    }
    return r;
  }
  await db
    .prepare(
      `UPDATE conversations SET msg_count = msg_count + 1, updated_at = ?1,
         social = CASE WHEN ?3 IS NOT NULL THEN json_set(COALESCE(social, '{}'), '$.lastOut', ?3) ELSE social END
       WHERE id = ?2`,
    )
    .bind(now, convId, channel === 'ig_comment' || channel === 'fb_comment' ? r.id || null : null)
    .run();
  return r;
}

// DM: POST /{page}/messages (Instagram too, with the IGSID). Comment: a reply in its thread,
// under the top comment (conversation id = <prefix>_<top comment id>).
const bytes = (t: string) => new TextEncoder().encode(t).length;

// Model drafts are capped in characters (cleanText); Instagram counts bytes. Cut at a word.
function fitDm(t: string): string {
  if (bytes(t) <= MAX_OUT_DM) return t;
  let s = t;
  while (s && bytes(s + '…') > MAX_OUT_DM) s = s.slice(0, Math.floor(s.length * 0.9)).replace(/\s+\S*$/, '');
  return s + '…';
}

async function sendToMeta(env: SocialEnv, convId: string, channel: Channel, text: string): Promise<SendResult> {
  const t = env.META_PAGE_TOKEN;
  if (!t || !env.FB_PAGE_ID) return { ok: false, error: 'not_configured' };
  const dm = channel === 'instagram' || channel === 'messenger';
  let target = convId.slice(convId.indexOf('_') + 1); // DM: the person; old comment ids: the top comment
  if (!dm) {
    const row = await env.DB!.prepare("SELECT json_extract(social, '$.target') AS t FROM conversations WHERE id = ?").bind(convId).first<{ t: string | null }>();
    if (row?.t) target = String(row.t);
    else if (target.includes('_')) return { ok: false, error: 'bad_target' }; // <post>_<person>: not a comment id
  }
  if (!/^[0-9_]{1,60}$/.test(target)) return { ok: false, error: 'bad_target' };
  const path = dm ? `${env.FB_PAGE_ID}/messages` : channel === 'ig_comment' ? `${target}/replies` : `${target}/comments`;
  const body = dm ? { recipient: { id: target }, messaging_type: 'RESPONSE', message: { text } } : { message: text };
  try {
    const r = await fetch(`${GRAPH}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(7000),
    });
    const j = (await r.json().catch(() => ({}))) as { message_id?: string; id?: string; error?: { code?: number; error_subcode?: number; message?: string } };
    if (!r.ok || j.error) {
      const e = j.error ?? {};
      console.error(`social send ${channel} http ${r.status} code ${e.code ?? '-'}/${e.error_subcode ?? '-'}: ${String(e.message ?? '').slice(0, 200)}`);
      return { ok: false, error: `meta_${e.code ?? r.status}${e.error_subcode ? '_' + e.error_subcode : ''}` };
    }
    return { ok: true, id: String(j.message_id ?? j.id ?? '') };
  } catch (e) {
    console.error(`social send ${channel} failed:`, (e as Error)?.message);
    return { ok: false, error: 'meta_unreachable' };
  }
}

// The team answers from the CRM: sent through Meta like the app would, and the team takes over.
export async function teamReply(env: SocialEnv, convId: string, channel: Channel, text: string): Promise<SendResult> {
  const dm = channel === 'instagram' || channel === 'messenger';
  if (dm ? bytes(text) > MAX_OUT_DM : text.length > MAX_OUT_COMMENT) return { ok: false, error: 'too_long' };
  const r = await deliver(env, convId, channel, text, 'agent', {});
  if (!r.ok) return r;
  const now = Date.now();
  await env
    .DB!.prepare(
      `UPDATE conversations SET mode = 'human', status = 'open', last_agent_at = ?1, updated_at = ?1, unread = 0,
         draft = NULL, draft_kind = NULL WHERE id = ?2`,
    )
    .bind(now, convId)
    .run();
  return r;
}

// Sender name and post caption, best effort.
async function enrich(env: SocialEnv, ev: SocialEvent, info: SocialInfo): Promise<void> {
  const t = env.META_PAGE_TOKEN;
  if (!t) return;
  const get = async (path: string, fields: string) => {
    try {
      const r = await fetch(`${GRAPH}/${encodeURIComponent(path)}?fields=${fields}`, {
        headers: { authorization: `Bearer ${t}` },
        signal: AbortSignal.timeout(5000),
      });
      return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  if (ev.channel === 'instagram') {
    const u = await get(ev.personId, 'username,name');
    if (typeof u?.username === 'string') info.username = u.username;
    if (typeof u?.name === 'string') info.name = u.name;
  } else if (ev.channel === 'messenger') {
    const u = await get(ev.personId, 'name');
    if (typeof u?.name === 'string') info.name = u.name;
  } else if (ev.postId) {
    const p = ev.channel === 'ig_comment' ? await get(ev.postId, 'caption,permalink') : await get(ev.postId, 'message,permalink_url');
    const cap = p?.caption ?? p?.message;
    if (typeof cap === 'string') info.caption = cap.slice(0, 1000);
    const link = p?.permalink ?? p?.permalink_url;
    if (typeof link === 'string' && /^https:\/\/(www\.)?(instagram|facebook)\.com\//.test(link)) info.permalink = link;
  }
}

// ─── Draft ──────────────────────────────────────────────────────────────────

export interface DraftMeta {
  provider?: 'groq';
  model?: string;
  lang: Lang;
  intent?: 'price' | 'trial' | 'buy';
  flags: string[]; // handoff | lead | rag_failed | <filter reasons>
  rejected?: string; // a model answer the output filter stopped
  followUp?: string; // a second DM sent right after the fixed price answer
  ms: number;
}
export interface Draft {
  kind: 'llm' | 'fixed' | 'blocked' | 'failed';
  text: string;
  meta: DraftMeta;
}

// Writes the draft for the latest message of a social conversation into conversations.draft.
// Also used by the panel's "suggest a reply" button. Returns null when there is nothing to answer.
// keepState: called by answerPending, which owns the 'working' marker until it settles the result.
export async function draftFor(env: SocialEnv, convId: string, keepState = false): Promise<Draft | null> {
  const db = env.DB!;
  const t0 = Date.now();
  const conv = await db
    .prepare('SELECT channel, social, lang, product FROM conversations WHERE id = ?')
    .bind(convId)
    .first<{ channel: Channel | null; social: string | null; lang: string | null; product: string | null }>();
  if (!conv?.channel) return null;
  const rows = (
    (
      await db
        .prepare("SELECT role, content FROM messages WHERE session_id = ? AND role IN ('user', 'agent', 'assistant') ORDER BY created_at DESC, rowid DESC LIMIT 14")
        .bind(convId)
        .all<{ role: string; content: string }>()
    ).results ?? []
  ).reverse();
  const last = rows[rows.length - 1];
  if (!last || last.role !== 'user') return null;

  const info = conv.social ? safeJson<SocialInfo>(conv.social) : null;
  const comment = conv.channel === 'ig_comment' || conv.channel === 'fb_comment';
  const fallback: Lang = conv.lang === 'en' ? 'en' : 'es';
  const lang = languageOf(rows.filter((r) => r.role === 'user').map((r) => r.content), fallback);
  const product = conv.product && Object.prototype.hasOwnProperty.call(PRODUCT_NAMES, conv.product) ? (conv.product as Product) : null;

  // Everything they wrote since our last reply is answered together.
  let firstNew = rows.length - 1;
  while (firstNew > 0 && rows[firstNew - 1].role === 'user') firstNew--;
  const burst = rows.slice(firstNew).map((r) => r.content).join('\n');

  let d: Draft;
  const intent = intentOf(burst);
  // Price / buy / trial alone: the fixed answer. Mixed with other questions: the model answers
  // the rest and says the team sends prices (the output filter still stops any amount or trial).
  // The fixed answer only once per conversation: after it, the model keeps the conversation going.
  const told = [FIXED.dm.es, FIXED.dm.en, FIXED.comment.es, FIXED.comment.en];
  const toldPrices = rows.some((r) => r.role !== 'user' && told.some((f) => r.content.startsWith(f)));
  if (intent && !toldPrices && burst.split(/\s+/).filter(Boolean).length <= 10) {
    d = {
      kind: 'fixed',
      text: FIXED[comment ? 'comment' : 'dm'][lang],
      meta: { lang, intent, flags: ['lead'], ms: 0, followUp: comment ? undefined : followUp(lang, product) },
    };
  } else if ((await hit(db, 'social-drafts', HOUR_MS)) > DRAFTS_PER_HOUR) {
    d = { kind: 'failed', text: SAFE[comment ? 'comment' : 'dm'][lang], meta: { lang, flags: ['rate_limited'], ms: 0 } };
  } else {
    d = await llmDraft(env, { rows, firstNew, lang, comment, product, caption: info?.caption, channel: conv.channel, intent, toldPrices });
  }
  if (comment) d.text = withTail(d.text, lang);
  d.meta.ms = Date.now() - t0;
  const shown = draftShown(d);
  await (keepState
    ? db.prepare('UPDATE conversations SET draft = ?1, draft_meta = ?2 WHERE id = ?3').bind(shown, JSON.stringify(d.meta), convId)
    : db
        .prepare('UPDATE conversations SET draft = ?1, draft_kind = ?2, draft_at = ?3, draft_meta = ?4 WHERE id = ?5')
        .bind(shown, d.kind, Date.now(), JSON.stringify(d.meta), convId)
  ).run();
  return d;
}

const FIXED: Record<'dm' | 'comment', Record<Lang, string>> = {
  dm: {
    es: '¡Gracias por escribirnos! Los precios y planes te los da el equipo directamente: alguien te escribe hoy por aquí mismo.',
    en: 'Thanks for reaching out! Our team shares pricing and plans directly, so someone will message you here today.',
  },
  comment: {
    es: '¡Gracias por tu interés! Los precios y planes te los damos en privado.',
    en: 'Thanks for your interest! We share pricing and plans privately.',
  },
};
// Every public reply ends like this (added in code, so the model never has to remember it).
const COMMENT_TAIL: Record<Lang, string> = {
  es: 'Escríbenos por mensaje directo y encuentra el link en nuestro perfil.',
  en: 'Send us a DM, and you’ll find the link in our bio.',
};
function withTail(t: string, lang: Lang): string {
  const tail = COMMENT_TAIL[lang];
  if (t.includes(tail)) return t;
  return `${t.trim()}${/[.!?…]$/.test(t.trim()) ? '' : '.'} ${tail}`;
}
// The CRM shows (and the team sends) both DMs as one text.
export const draftShown = (d: Draft) => (d.meta.followUp ? `${d.text}\n\n${d.meta.followUp}` : d.text);
// Sent right after the fixed price answer in a DM: the team needs to know the business.
function followUp(lang: Lang, product: Product | null): string {
  const name = product ? PRODUCT_NAMES[product] : null;
  return lang === 'en'
    ? `Meanwhile, tell me a bit more so the team can prepare the best option for you: what kind of business do you have, which city is it in, and ${name ? `what would you use ${name} for` : 'what do you need (POS, website, online store…)'}? You can also leave your email or WhatsApp if you like.`
    : `Mientras tanto, cuéntame un poco más para que el equipo te prepare la mejor opción: ¿qué tipo de negocio tienes, en qué ciudad está y ${name ? `para qué usarías ${name}` : 'qué necesitas (caja/POS, página web, tienda en línea…)'}? Si quieres, déjanos también tu correo o WhatsApp.`;
}
const SAFE: Record<'dm' | 'comment', Record<Lang, string>> = {
  dm: {
    es: '¡Gracias por escribirnos! No tengo la respuesta exacta a eso, pero alguien del equipo te responde hoy por aquí con mucho gusto.',
    en: 'Thanks for your message! I don’t have the exact answer to that, but someone from our team will gladly reply here today.',
  },
  comment: {
    es: '¡Gracias por tu comentario!',
    en: 'Thanks for your comment!',
  },
};

// Price, free trial, wanting to buy: fixed answer + lead, never the model.
const INTENTS: Array<[NonNullable<DraftMeta['intent']>, RegExp]> = [
  ['price', /\b(precios?|presios?|precio?s|cu[aá]nto\s+(cuesta|cuestan|vale|valen|sale|salen|cobran?|es)|[ck]u[aá]nto\s+(questa|kuesta|cuesta|bale|vale|sale|cobran?)|costos?|cuesta|cuestan|questa|kuesta|tarifas?|mensualidad|planes|cotizaci[oó]n|prices?|pricing|how\s+much|howmuch|costs?|fees?|quote)\b/i],
  ['trial', /\b(gratis|gratuit[oa]s?|prueba|probarlo|free|trial|demo)\b/i],
  ['buy', /\b(contratar|contrato|comprar|compro|adquirir|suscribirme|suscripci[oó]n|lo\s+quiero|quiero\s+(uno|una|el|la|empezar)|sign\s+me\s+up|buy|purchase|subscribe|subscription|hire|get\s+started)\b/i],
];
export function intentOf(text: string): DraftMeta['intent'] {
  for (const [k, re] of INTENTS) if (re.test(text)) return k;
  return undefined;
}

// Language: the widget's word counter first (needs 2 clear hits); short social messages
// ("nice", "thx", "precio") rarely have 2, so a single-hit rule decides next, then the post.
// Whole words, Unicode-aware: \b does not see accented letters as word characters in JS.
const words = (list: string) => new RegExp(`(?<!\\p{L})(${list})(?!\\p{L})`, 'iu');
// "info" is in neither list: it is the same word in both languages.
const ES_HINT_WORDS = words('hola|gracias|precio|informaci[oó]n|buenas?|bueno|que|qué|q|como|cómo|cuanto|cuánto|sirve|quiero|tienen|hay|me|mi|para|por|con|sí|esta|está|genial|excelente|lindo|bonito|interesa');
const ES_HINT = { test: (t: string) => ES_HINT_WORDS.test(t) || /[áéíóúñ¿¡]/i.test(t) };
const EN_HINT = words('hi|hello|hey|thanks|thx|thank|price|nice|cool|wow|great|awesome|love|please|how|what|does|do|is|can|the|you|my|need|want|work|works|interested');
export function languageOf(userTexts: string[], fallback: Lang): Lang {
  for (const t of [...userTexts].reverse().slice(0, 3)) {
    const strong = messageLanguage(t);
    if (strong) return strong;
    const es = ES_HINT.test(t);
    const en = EN_HINT.test(t);
    if (es !== en) return es ? 'es' : 'en';
  }
  return fallback;
}

export function productOf(text: string): Product | null {
  const t = text.toLowerCase();
  if (/yammbo\s*pos|punto de venta|\bpos\b|caja registradora|\bregister\b/.test(t)) return 'pos';
  if (/yammbo\s*store|tienda (en l[ií]nea|online)|online (shop|store)|loyverse/.test(t)) return 'store';
  if (/yammbo\s*web|p[aá]gina web|sitio web|\bwebsite\b/.test(t)) return 'web';
  if (/yammbot|whatsapp bot|auto.?respuestas?/.test(t)) return 'yammbot';
  if (/yammbo\s*food/.test(t)) return 'food';
  return null;
}

const SOCIAL_CORE = `You write replies to Instagram and Facebook messages and comments for Yammbo (@yammbo.llc). They are sent as written, so be exact.

Yammbo is a family of independent products for small businesses; each one has its own account and plan:
- Yammbo POS: the register for restaurants and stores (sales, card and cash, tables, kitchen, shifts, inventory, online orders). Android app for tablets and phones, plus a web dashboard at pos.yammbo.com
- Yammbo Store: online shop on top of the customer's own Loyverse register (store.yammbo.com)
- Yammbo Web: website builder with templates, a visual editor and AI (web.yammbo.com)
- Yammbot: automatic replies on WhatsApp, Messenger and Telegram (bot.yammbo.com)
- Yammbo Food: ordering for restaurants (food.yammbo.com)
- Yammbo Music and Yammbo TV: apps for listening and watching

Rules:
- Write in the language stated at the end. Spanish: neutral, with tú (never vos, tenés, podés, escribí).
- DM: 1 to 3 short sentences, plain text. COMMENT: it is public; one short sentence; never ask for personal data there.
- Only state facts from the knowledge base below or the list above. If the answer is not there, say honestly that you don't have the exact answer to that question, but someone from the team will gladly answer it here today, and end with [[HANDOFF]].
- Never give prices, amounts, discounts, trials or free periods, even if the knowledge base has them. Never invent phone numbers, WhatsApp numbers, countries, dates or features.
- Account problems, refunds or anything about their data: point to support@yammbo.com.
- No hashtags, no markdown, at most one emoji, no buzzwords. Links: only *.yammbo.com addresses.
- Rude or spam comments: one calm, short sentence, no arguing.
- Thanks or emojis only: a short thank-you.
- People write fast: typos, missing accents, slang and abbreviations (q, xq, pq, tmb, k, info, pls), voice-typing mistakes, Spanglish. Work out what they most likely mean ("kuanto questa el pos" = how much is the POS; "ase paginas" = do you make websites) and answer that. Never correct or mention their spelling.
- If a message can reasonably mean two different things, or you cannot tell which product they mean, ask ONE short question to confirm instead of guessing (for example "¿Te refieres a la caja Yammbo POS o a la tienda en línea Yammbo Store?"). If it is unreadable, ask them kindly to tell you a bit more.
- They may send several messages in a row: read them all and answer everything in ONE reply. Do not greet again if Yammbo already greeted them.
- DMs only: when they are interested in a product, help them and get to know their business for the team: type of business, its name, city and country, how many locations or registers, what they use today and what they need. Ask one or two of these at a time, naturally, and never ask again for something they already told you. They may leave an email or WhatsApp for the team; never repeat their contact details back. Once they shared their details, thank them and say the team will contact them with the best option for their business.
- COMMENTS: do not invite them to send a DM and do not mention the link in our profile: that sentence is added after your reply.`;

async function llmDraft(
  env: SocialEnv,
  x: {
    rows: Array<{ role: string; content: string }>;
    firstNew: number;
    lang: Lang;
    comment: boolean;
    product: Product | null;
    caption?: string;
    channel: Channel;
    intent?: DraftMeta['intent'];
    toldPrices?: boolean;
  },
): Promise<Draft> {
  const last = x.rows
    .slice(x.firstNew)
    .map((r) => r.content)
    .join(' ')
    .slice(0, 1500);
  const flags: string[] = x.intent ? ['lead'] : [];
  let chunks: KbChunk[] = [];
  try {
    chunks = await retrieve(env, x.product ? `${PRODUCT_NAMES[x.product]} ${last}` : last, x.lang, 4);
  } catch (e) {
    flags.push('rag_failed');
    console.error('social retrieve failed:', (e as Error)?.message);
  }
  const where = x.comment
    ? `This is a public COMMENT on our ${x.channel === 'ig_comment' ? 'Instagram' : 'Facebook'} post${x.product ? ` about ${PRODUCT_NAMES[x.product]}` : ''}.${x.caption ? `\nPost caption: ${x.caption.slice(0, 400)}` : ''}`
    : `This is a private ${x.channel === 'instagram' ? 'Instagram' : 'Messenger'} DM.`;
  const priceNote = !x.intent
    ? ''
    : x.toldPrices
      ? `\n\nThey asked about price, buying or a trial again: Yammbo already said the team sends prices and plans. Do not give any; say it in a few words and keep helping and getting to know their business.`
      : `\n\nThey also asked about price, buying or a trial: do not answer that part; say someone from the team will ${x.comment ? 'share the details privately' : 'message them here today with prices and plans'}. Answer the rest.`;
  const system = `${SOCIAL_CORE}\n\n${where}${priceNote}${buildKbSectionFromChunks(chunks)}\n\nLANGUAGE: reply ONLY in ${x.lang === 'en' ? 'English' : 'Spanish'}.`;
  const line = (r: { role: string; content: string }) => `${r.role === 'user' ? 'Them' : 'Yammbo'}: ${r.content.slice(0, 800)}`;
  const before = x.rows.slice(0, x.firstNew).map(line).join('\n');
  const fresh = x.rows.slice(x.firstNew).map(line).join('\n');
  const user = `${before ? `Earlier in the conversation:\n${before}\n\n` : ''}Their new messages (answer ALL of them in ONE reply):\n${fresh}\n\nWrite Yammbo's reply.`;
  const fallbackText = (x.intent ? FIXED : SAFE)[x.comment ? 'comment' : 'dm'][x.lang];

  const key = env.GROQ_SOCIAL_API_KEY || env.GROQ_API_KEY;
  for (const model of [env.GROQ_MODEL, FALLBACK_MODEL]) {
    const text = await groq(key, model, system, user);
    if (text === null) continue;
    let out = text;
    if (/\[\[HANDOFF\]\]/.test(out)) flags.push('handoff');
    out = cleanText(out, x.comment ? 320 : 700);
    if (!out) continue;
    const bad = outputProblems(out);
    if (bad.length) {
      return {
        kind: 'blocked',
        text: fallbackText,
        meta: { provider: 'groq', model, lang: x.lang, intent: x.intent, flags: [...flags, ...bad], rejected: out, ms: 0 },
      };
    }
    return { kind: 'llm', text: out, meta: { provider: 'groq', model, lang: x.lang, intent: x.intent, flags, ms: 0 } };
  }
  return { kind: 'failed', text: fallbackText, meta: { lang: x.lang, intent: x.intent, flags: [...flags, 'llm_failed'], ms: 0 } };
}

async function groq(key: string, model: string, system: string, user: string): Promise<string | null> {
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: 900, // reasoning tokens count here too
        include_reasoning: false,
        reasoning_effort: 'low',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: AbortSignal.timeout(9_000),
    });
    if (!r.ok) {
      console.error(`social groq ${model} http ${r.status}`);
      return null;
    }
    const j = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const t = j.choices?.[0]?.message?.content;
    return typeof t === 'string' && t.trim() ? t : null;
  } catch (e) {
    console.error(`social groq ${model} failed:`, (e as Error)?.message);
    return null;
  }
}

// Plain text for Instagram: no tokens, no markdown, markdown links become their URL.
export function cleanText(t: string, max: number): string {
  let s = t.replace(/\[\[(HANDOFF|LEAD)\]\]/g, '');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
  s = s.replace(/\*\*|__|`/g, '').replace(/^#+\s*/gm, '');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length > max) s = s.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return s;
}

// Reasons to stop a model answer. Empty = fine.
export function outputProblems(t: string): string[] {
  const bad: string[] = [];
  if (/\+?\d[\d\s().-]{7,}\d/.test(t)) bad.push('phone');
  if (/[$€£]\s?\d|\d\s?(usd|dólares|dolares|pesos|euros)\b|\/\s?(mes|month|año|year)\b|\bal mes\b|\bper month\b/i.test(t)) bad.push('money');
  if (/\b(gratis|gratuit[oa]s?|free|trial|prueba gratuita|sin costo|no cost|descuento|discount)\b/i.test(t)) bad.push('free');
  const hosts = [...t.matchAll(/\b(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:\/\S*)?/gi)].map((m) => m[1].toLowerCase());
  if (hosts.some((h) => h !== 'yammbo.com' && !h.endsWith('.yammbo.com'))) bad.push('link');
  if (words('vos|tenés|podés|querés|sabés|escribí|dejá|mirá|fijate|contanos|escribinos').test(t)) bad.push('voseo');
  if (/\bwhats\s?app\b/i.test(t) && /\b(escr[ií]benos|ll[aá]manos|al n[uú]mero|text us|call us)\b/i.test(t)) bad.push('whatsapp');
  return bad;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function safeJson<T>(s: string): T | null {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
