// social.ts
// Instagram DMs, Messenger messages and Instagram / Facebook comments of the Yammbo page.
//
//   GET  /meta/webhook   Meta's subscription check (hub.verify_token = META_VERIFY_TOKEN)
//   POST /meta/webhook   events, signed with X-Hub-Signature-256 = HMAC-SHA256(META_APP_SECRET, raw body)
//
// Every message or comment becomes a conversation in the shared inbox (channel != NULL), shown
// in the CRM under /chat. PHASE 1: the Worker only writes a DRAFT reply for the team and alerts
// the CRM; nothing is ever sent to Meta from here (postReply refuses social conversations).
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
  META_PAGE_TOKEN?: string; // read-only use in phase 1: sender names and post captions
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
}

// Conversation ids of this module. The public widget endpoints must never accept them
// (index.ts / isStrongId): a Facebook comment id is public and long enough to look like a widget id.
export function isSocialId(v: unknown): boolean {
  return typeof v === 'string' && /^(igdm|fbdm|igcm|fbcm)_/.test(v);
}

const idPart = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '').slice(0, 58);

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
          convId: `igcm_${idPart(parent || id)}`, // a reply joins the thread of its top comment
          msgId: `meta:${id}`,
          fromTeam: from.id === igId,
          personId: from.id,
          username: from.username,
          text: text.slice(0, MAX_IN),
          at: Date.now(),
          postId: media.id,
          commentId: id,
        });
      }
      if (!isIg && c.field === 'feed' && v.item === 'comment' && v.verb === 'add') {
        const id = String(v.comment_id ?? '');
        const from = (v.from ?? {}) as { id?: string; name?: string };
        const text = String(v.message ?? '').trim();
        if (!id || !from.id || !text) continue;
        const parent = typeof v.parent_id === 'string' && v.parent_id !== v.post_id ? v.parent_id : '';
        out.push({
          channel: 'fb_comment',
          convId: `fbcm_${idPart(parent || id)}`,
          msgId: `meta:${id}`,
          fromTeam: from.id === pageId,
          personId: from.id,
          name: from.name,
          text: text.slice(0, MAX_IN),
          at: typeof v.created_time === 'number' ? v.created_time * 1000 : Date.now(),
          postId: typeof v.post_id === 'string' ? v.post_id : undefined,
          commentId: id,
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
}

async function handleEvent(env: SocialEnv, ev: SocialEvent): Promise<void> {
  const db = env.DB!;
  const now = Date.now();
  const existing = await db
    .prepare('SELECT social, lang, product FROM conversations WHERE id = ?')
    .bind(ev.convId)
    .first<{ social: string | null; lang: string | null; product: string | null }>();

  // Who wrote, and about which post: looked up once per conversation.
  let info: SocialInfo = existing?.social ? safeJson<SocialInfo>(existing.social) ?? { from: ev.personId } : { from: ev.personId };
  if (!existing) {
    info = { from: ev.personId, name: ev.name, username: ev.username, postId: ev.postId, commentId: ev.commentId };
    await enrich(env, ev, info);
  }
  const postLang = info.caption ? messageLanguage(info.caption) : null;
  const product = existing?.product ?? productOf(`${info.caption ?? ''} ${ev.text}`);

  // Message and conversation in one transaction: the message insert is the dedupe (Meta retries
  // carry the same id) and the conversation upsert only runs when it inserted a row (changes() = 1),
  // so concurrent first events of one conversation cannot lose a message or double-count it.
  const team = ev.fromTeam ? 1 : 0;
  const res = await db.batch([
    db
      .prepare('INSERT OR IGNORE INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(ev.msgId, ev.convId, ev.fromTeam ? 'agent' : 'user', ev.text, now),
    db
      .prepare(
        `INSERT INTO conversations (id, created_at, updated_at, product, lang, msg_count, mode, status, unread, channel, social, last_agent_at)
         SELECT ?1, ?2, ?2, ?3, ?4, 1, 'human', 'open', 1 - ?5, ?6, ?7, CASE WHEN ?5 = 1 THEN ?2 END
         WHERE changes() = 1
         ON CONFLICT(id) DO UPDATE SET
           updated_at = ?2,
           msg_count = msg_count + 1,
           unread = CASE WHEN ?5 = 1 THEN 0 ELSE unread + 1 END,
           status = CASE WHEN ?5 = 1 THEN status ELSE 'open' END,
           last_agent_at = CASE WHEN ?5 = 1 THEN ?2 ELSE last_agent_at END,
           -- the team answered from the Instagram / Facebook app: the draft is no longer needed
           draft = CASE WHEN ?5 = 1 THEN NULL ELSE draft END,
           draft_kind = CASE WHEN ?5 = 1 THEN NULL ELSE draft_kind END`,
      )
      .bind(ev.convId, now, product, postLang, team, ev.channel, JSON.stringify(info)),
  ]);
  if ((res[0].meta?.changes ?? 0) === 0) return; // Meta retry of an event we already have
  if (ev.fromTeam) return;

  const d = env.SOCIAL_DRAFTS === 'on' ? await draftFor(env, ev.convId) : null;
  const who = info.username ? `@${info.username}` : info.name || 'Alguien';
  const urgent = d?.meta.intent !== undefined || d?.meta.flags.includes('handoff');
  await crmAlert(env, {
    level: urgent ? 'warn' : 'info',
    title: `${CHANNEL_LABEL[ev.channel]}: ${who}${d?.meta.intent ? ' pregunta por precios o contratar' : ''}`,
    body: `«${ev.text.slice(0, 500)}»${d ? `\n\nBorrador: ${d.text}` : ''}`,
    link: `/chat/c/${ev.convId}`,
    key: `chat:${ev.convId}`,
    push: true,
  });
}

// Sender name and post caption, best effort (phase 1 only reads from Meta).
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
  ms: number;
}
export interface Draft {
  kind: 'llm' | 'fixed' | 'blocked' | 'failed';
  text: string;
  meta: DraftMeta;
}

// Writes the draft for the latest message of a social conversation into conversations.draft.
// Also used by the panel's "suggest a reply" button. Returns null when there is nothing to answer.
export async function draftFor(env: SocialEnv, convId: string): Promise<Draft | null> {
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
        .prepare("SELECT role, content FROM messages WHERE session_id = ? AND role IN ('user', 'agent') ORDER BY created_at DESC LIMIT 10")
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

  let d: Draft;
  const intent = intentOf(last.content);
  if (intent) {
    d = { kind: 'fixed', text: FIXED[comment ? 'comment' : 'dm'][lang], meta: { lang, intent, flags: ['lead'], ms: 0 } };
  } else if ((await hit(db, 'social-drafts', HOUR_MS)) > DRAFTS_PER_HOUR) {
    d = { kind: 'failed', text: SAFE[comment ? 'comment' : 'dm'][lang], meta: { lang, flags: ['rate_limited'], ms: 0 } };
  } else {
    d = await llmDraft(env, { rows, lang, comment, product, caption: info?.caption, channel: conv.channel });
  }
  d.meta.ms = Date.now() - t0;
  await db
    .prepare('UPDATE conversations SET draft = ?1, draft_kind = ?2, draft_at = ?3, draft_meta = ?4 WHERE id = ?5')
    .bind(d.text, d.kind, Date.now(), JSON.stringify(d.meta), convId)
    .run();
  return d;
}

const FIXED: Record<'dm' | 'comment', Record<Lang, string>> = {
  dm: {
    es: '¡Gracias por escribirnos! Los precios y planes te los da el equipo directamente: alguien te escribe hoy por aquí mismo.',
    en: 'Thanks for reaching out! Our team shares pricing and plans directly, so someone will message you here today.',
  },
  comment: {
    es: '¡Gracias! Escríbenos por mensaje directo y hoy mismo te damos todos los detalles.',
    en: 'Thanks! Send us a DM and we’ll share all the details today.',
  },
};
const SAFE: Record<'dm' | 'comment', Record<Lang, string>> = {
  dm: {
    es: '¡Gracias por escribirnos! Alguien del equipo te responde hoy por aquí.',
    en: 'Thanks for your message! Someone from our team will reply here today.',
  },
  comment: {
    es: '¡Gracias por tu comentario! Si quieres más información, escríbenos por mensaje directo.',
    en: 'Thanks for your comment! Send us a DM if you’d like more details.',
  },
};

// Price, free trial, wanting to buy: fixed answer + lead, never the model.
const INTENTS: Array<[NonNullable<DraftMeta['intent']>, RegExp]> = [
  ['price', /\b(precios?|cu[aá]nto\s+(cuesta|cuestan|vale|valen|sale|salen|cobran?|es)|costos?|cuesta|cuestan|tarifas?|mensualidad|planes|cotizaci[oó]n|prices?|pricing|how\s+much|costs?|fees?|quote)\b/i],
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

const SOCIAL_CORE = `You write replies to Instagram and Facebook messages and comments for Yammbo (@yammbo.llc). A person on the team reviews them.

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
- Only state facts from the knowledge base below or the list above. If the answer is not there, say the team will answer here today and end with [[HANDOFF]].
- Never give prices, amounts, discounts, trials or free periods, even if the knowledge base has them. Never invent phone numbers, WhatsApp numbers, countries, dates or features.
- Account problems, refunds or anything about their data: point to support@yammbo.com.
- No hashtags, no markdown, at most one emoji, no buzzwords. Links: only *.yammbo.com addresses.
- Rude or spam comments: one calm, short sentence, no arguing.
- Thanks or emojis only: a short thank-you.`;

async function llmDraft(
  env: SocialEnv,
  x: { rows: Array<{ role: string; content: string }>; lang: Lang; comment: boolean; product: Product | null; caption?: string; channel: Channel },
): Promise<Draft> {
  const last = x.rows[x.rows.length - 1].content;
  const flags: string[] = [];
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
  const system = `${SOCIAL_CORE}\n\n${where}${buildKbSectionFromChunks(chunks)}\n\nLANGUAGE: reply ONLY in ${x.lang === 'en' ? 'English' : 'Spanish'}.`;
  const transcript = x.rows.map((r) => `${r.role === 'user' ? 'Them' : 'Yammbo'}: ${r.content.slice(0, 800)}`).join('\n');
  const user = `${transcript}\n\nWrite Yammbo's reply to their latest message.`;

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
        text: SAFE[x.comment ? 'comment' : 'dm'][x.lang],
        meta: { provider: 'groq', model, lang: x.lang, flags: [...flags, ...bad], rejected: out, ms: 0 },
      };
    }
    return { kind: 'llm', text: out, meta: { provider: 'groq', model, lang: x.lang, flags, ms: 0 } };
  }
  return { kind: 'failed', text: SAFE[x.comment ? 'comment' : 'dm'][x.lang], meta: { lang: x.lang, flags: [...flags, 'llm_failed'], ms: 0 } };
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
