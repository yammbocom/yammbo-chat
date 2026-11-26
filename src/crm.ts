// crm.ts
// Team alerts go to the owner's CRM (crm.yammbo.com): its inbox (/avisos) plus a web push
// to every device where the CRM has notifications on. Contract: yammbo-crm docs/hub.md,
// POST /api/hub/alert signed with HMAC-SHA256(CRM_HUB_SECRET, `${ts}.${body}`).
// The call goes through the CRM service binding (no public hop). When the binding or the
// secret is missing, crmConfigured() is false and callers keep the old Telegram path.

export interface CrmEnv {
  CRM?: Fetcher;
  CRM_HUB_SECRET?: string;
}

export interface CrmAlert {
  level: 'info' | 'warn' | 'crit';
  title: string;
  body?: string;
  link?: string; // CRM path, e.g. /chat/c/<id>
  key?: string; // dedupe key: repeats bump one open alert instead of pushing again
  push?: boolean;
}

export interface CrmResult {
  // True when the owner was reached: pushed to a device, sent by the CRM's own Telegram
  // fallback, or folded into an alert that is still open (deduped, already notified).
  delivered: boolean;
  info: string;
}

export function crmConfigured(env: CrmEnv): boolean {
  return !!(env.CRM && env.CRM_HUB_SECRET);
}

async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Never throws. */
export async function crmAlert(env: CrmEnv, a: CrmAlert): Promise<CrmResult> {
  if (!crmConfigured(env)) return { delivered: false, info: 'crm_not_configured' };
  try {
    const payload: Record<string, unknown> = { source: 'chat', level: a.level, title: a.title.slice(0, 140), push: a.push === true };
    if (a.body) payload.body = a.body.slice(0, 4000);
    if (a.link) payload.link = a.link;
    if (a.key) payload.key = a.key.slice(0, 120);
    const raw = JSON.stringify(payload);
    const ts = String(Date.now());
    const res = await env.CRM!.fetch('https://crm.yammbo.com/api/hub/alert', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-crm-timestamp': ts, 'x-crm-signature': await hmacHex(env.CRM_HUB_SECRET!, `${ts}.${raw}`) },
      body: raw,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { delivered: false, info: `crm_http_${res.status}` };
    const r = (await res.json().catch(() => ({}))) as { deduped?: boolean; pushed?: number; telegram?: boolean };
    const wantsPush = a.push === true || a.level !== 'info';
    if (!wantsPush || r.deduped || (r.pushed ?? 0) > 0) return { delivered: true, info: r.deduped ? 'deduped' : `pushed_${r.pushed ?? 0}` };
    if (r.telegram === true) return { delivered: true, info: 'crm_telegram' };
    return { delivered: false, info: 'crm_no_device' };
  } catch (e) {
    return { delivered: false, info: `crm_error:${String((e as Error)?.message ?? e).slice(0, 80)}` };
  }
}
