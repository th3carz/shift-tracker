/* =========================================================
   Punchcard server (Cloudflare Worker, free plan)

   - Serves the app (files in /public).
   - POST /api/send: texts your hours to a boss through Twilio.
   - POST /api/twilio/inbound: Twilio calls this when a boss replies.
     Replies are saved to your inbox, and your phone gets a notification.
   - Hours stay on your phone. The server only keeps boss names and
     numbers (to know who replied) and replies you haven't seen yet.

   Secrets (set with `npx wrangler secret put NAME`):
     APP_PASSWORD, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM,
     VAPID_PRIVATE_JWK
   ========================================================= */

const enc = new TextEncoder();
const MAX_INBOX = 50;
const MAX_SUBS = 10;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, ctx, url);
    } catch (e) {
      return json({ error: 'Server error: ' + (e && e.message) }, 500);
    }
  },
};

async function api(request, env, ctx, url) {
  const path = url.pathname;
  const method = request.method;

  // ---- Public routes ----
  if (path === '/api/twilio/inbound' && method === 'POST') return twilioInbound(request, env, ctx, url);

  if (path === '/api/login' && method === 'POST') {
    if (!env.APP_PASSWORD) return json({ error: 'The server password has not been set yet.' }, 500);
    const { password } = await readJson(request);
    if (!safeEqual(String(password || ''), env.APP_PASSWORD)) {
      await new Promise((r) => setTimeout(r, 800)); // slow down guessing
      return json({ error: 'Wrong password' }, 401);
    }
    return json({ token: await sessionToken(env) });
  }

  // ---- Everything below needs you to be signed in ----
  if (!(await isAuthed(request, env))) return json({ error: 'Not signed in' }, 401);

  if (path === '/api/status' && method === 'GET') {
    return json({
      texting: twilioReady(env),
      push: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK),
      from: env.TWILIO_FROM || null,
    });
  }

  if (path === '/api/send' && method === 'POST') return sendText(request, env);

  if (path === '/api/bosses' && method === 'POST') {
    const { bosses } = await readJson(request);
    const list = (Array.isArray(bosses) ? bosses : []).slice(0, 10).map((b) => ({
      id: String(b.id || '').slice(0, 40),
      name: String(b.name || '').slice(0, 60),
      phone: normPhone(b.phone),
    }));
    await env.DATA.put('bosses', JSON.stringify(list));
    return json({ ok: true });
  }

  if (path === '/api/inbox' && method === 'GET') {
    return json({ inbox: await getJson(env, 'inbox', []) });
  }

  if (path === '/api/inbox/ack' && method === 'POST') {
    const { ids } = await readJson(request);
    const drop = new Set(Array.isArray(ids) ? ids : []);
    const inbox = await getJson(env, 'inbox', []);
    const left = inbox.filter((m) => !drop.has(m.id));
    if (left.length !== inbox.length) await env.DATA.put('inbox', JSON.stringify(left));
    return json({ ok: true });
  }

  if (path === '/api/push/key' && method === 'GET') {
    return json({ key: env.VAPID_PUBLIC_KEY || null });
  }

  if (path === '/api/push/subscribe' && method === 'POST') {
    const sub = await readJson(request);
    if (!sub || typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://')) {
      return json({ error: 'Bad subscription' }, 400);
    }
    const subs = (await getJson(env, 'subs', [])).filter((s) => s.endpoint !== sub.endpoint);
    subs.push({ endpoint: sub.endpoint, keys: sub.keys || null, at: Date.now() });
    await env.DATA.put('subs', JSON.stringify(subs.slice(-MAX_SUBS)));
    return json({ ok: true });
  }

  if (path === '/api/push/test' && method === 'POST') {
    const result = await pushAll(env, url.origin);
    return json({ ok: true, ...result });
  }

  return json({ error: 'Not found' }, 404);
}

/* ---------- Sending texts ---------- */
function twilioReady(env) {
  return !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM);
}

async function sendText(request, env) {
  if (!twilioReady(env)) return json({ error: "Texting isn't set up on the server yet (Twilio keys missing)." }, 503);
  const { id, to, body } = await readJson(request);
  const phone = normPhone(to);
  const text = String(body || '').slice(0, 1500);
  if (!/^\+\d{8,15}$/.test(phone)) return json({ error: 'That phone number looks wrong.' }, 400);
  if (!text.trim()) return json({ error: 'The message is empty.' }, 400);

  // If the app retries the same message (e.g. lost signal), don't text twice.
  const dedupeKey = id ? 'sent:' + String(id).slice(0, 40) : null;
  if (dedupeKey && (await env.DATA.get(dedupeKey))) return json({ ok: true, duplicate: true });

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: phone, From: env.TWILIO_FROM, Body: text }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return json({ error: data.message || `Twilio error ${res.status}` }, 502);

  if (dedupeKey) await env.DATA.put(dedupeKey, '1', { expirationTtl: 7 * 24 * 3600 });
  return json({ ok: true, sid: data.sid });
}

/* ---------- Replies from bosses ---------- */
async function twilioInbound(request, env, ctx, url) {
  const form = await request.formData();
  const params = {};
  for (const [k, v] of form.entries()) params[k] = String(v);
  if (!(await validTwilioSignature(request, env, url, params))) return new Response('Forbidden', { status: 403 });

  const from = normPhone(params.From);
  const body = String(params.Body || '').trim().slice(0, 500);
  if (body) {
    const bosses = await getJson(env, 'bosses', []);
    const boss = bosses.find((b) => b.phone && b.phone === from);
    const inbox = await getJson(env, 'inbox', []);
    inbox.push({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      bossId: boss ? boss.id : null,
      name: boss ? boss.name : from,
      from,
      body,
      paid: /\bpaid\b/i.test(body),
      at: Date.now(),
    });
    await env.DATA.put('inbox', JSON.stringify(inbox.slice(-MAX_INBOX)));
    ctx.waitUntil(pushAll(env, url.origin));
  }
  return new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', {
    headers: { 'Content-Type': 'text/xml' },
  });
}

// Proves the request really came from Twilio (not someone faking a "PAID").
async function validTwilioSignature(request, env, url, params) {
  const sig = request.headers.get('X-Twilio-Signature');
  if (!sig || !env.TWILIO_AUTH_TOKEN) return false;
  let data = url.toString();
  for (const k of Object.keys(params).sort()) data += k + params[k];
  const key = await crypto.subtle.importKey('raw', enc.encode(env.TWILIO_AUTH_TOKEN), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return safeEqual(bytesToB64(mac), sig);
}

/* ---------- Phone notifications (Web Push) ---------- */
// Sends an empty "wake up" push. The app's service worker then loads the
// inbox and shows the notification, so no message content passes through
// Apple's or Google's push servers.
async function pushAll(env, origin) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return { sent: 0, reason: 'push keys missing' };
  const subs = await getJson(env, 'subs', []);
  const keep = [];
  let sent = 0;
  for (const s of subs) {
    try {
      const jwt = await vapidJwt(env, new URL(s.endpoint).origin, origin);
      const res = await fetch(s.endpoint, {
        method: 'POST',
        headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}` },
      });
      if (res.status === 404 || res.status === 410) continue; // phone unsubscribed
      if (res.ok) sent++;
      keep.push(s);
    } catch (e) {
      keep.push(s);
    }
  }
  if (keep.length !== subs.length) await env.DATA.put('subs', JSON.stringify(keep));
  return { sent, devices: keep.length };
}

async function vapidJwt(env, audience, origin) {
  const head = strToB64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = strToB64u(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin }));
  const { kty, crv, d, x, y } = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', { kty, crv, d, x, y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${claims}`));
  return `${head}.${claims}.${bytesToB64u(sig)}`;
}

/* ---------- Sign-in ---------- */
async function sessionToken(env) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.APP_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bytesToB64u(await crypto.subtle.sign('HMAC', key, enc.encode('punchcard-session-v1')));
}

async function isAuthed(request, env) {
  if (!env.APP_PASSWORD) return false;
  const h = request.headers.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  return !!token && safeEqual(token, await sessionToken(env));
}

/* ---------- Helpers ---------- */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function readJson(request) {
  try { return await request.json(); } catch (e) { return {}; }
}

async function getJson(env, key, fallback) {
  const v = await env.DATA.get(key);
  if (!v) return fallback;
  try { return JSON.parse(v); } catch (e) { return fallback; }
}

// US numbers by default: "(555) 123-4567" -> "+15551234567"
function normPhone(p) {
  const raw = String(p || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (raw.startsWith('+')) return '+' + digits;
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return '+' + digits;
}

function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function bytesToB64(buf) {
  let s = '';
  for (const byte of new Uint8Array(buf)) s += String.fromCharCode(byte);
  return btoa(s);
}
const bytesToB64u = (buf) => bytesToB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const strToB64u = (s) => bytesToB64u(enc.encode(s));
