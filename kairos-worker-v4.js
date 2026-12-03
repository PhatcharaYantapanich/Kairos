// Kairos server — one small Cloudflare Worker (the free plan is plenty) that does:
//   1. Google token server: keeps the OAuth "client secret" off the phone/computer
//        POST /exchange { code }           -> { access_token, expires_in, refresh_token }
//        POST /refresh  { refresh_token }  -> { access_token, expires_in }
//   2. Lock-screen notifications (Web Push) even when Kairos is closed
//        GET  /push/vapid                  -> { key }   public key for subscribing
//        POST /push/subscribe { sub, device } · POST /push/unsubscribe { endpoint } · POST /push/test
//        POST /sync { sched, feed }        -> upcoming reminders + widget data from the app
//        cron (every minute)               -> sends reminders that are due
//   3. Widgets (Scriptable) and quick add from Siri / Shortcuts, by private key
//        POST /widget/key                  -> { key }   (signed-in app only)
//        GET  /widget?k=KEY                -> today's data for the widget
//        GET|POST /add?k=KEY&text=…        -> puts a task in the Kairos inbox
//        POST /inbox                       -> the app collects (and clears) the inbox (+ Health numbers)
//        GET|POST /hk?k=KEY&d=…&steps=…    -> Apple Health numbers from the iOS Shortcut
//   4. (v4) Calendar hub — Apple iCloud, any CalDAV server and .ics / webcal links
//        POST /hub/add {type, url, username, password}  -> checks the password, keeps it here (encrypted)
//        POST /hub/list · POST /hub/remove {id}
//        POST /hub/dav {id, method, url, depth, body}   -> relays PROPFIND / REPORT with the stored password
//        POST /hub/ics {url}                            -> fetches a subscription link (browsers can't: no CORS)
//   5. (v4) Microsoft 365 / Teams without signing in again every day
//        POST /ms/begin -> sign-in URL · GET /ms/callback (Microsoft returns here) · POST /ms/poll {state}
//        POST /ms/token {email} -> access token from the stored refresh token · POST /ms/forget {email}
//   GET /health -> setup check
//
// Settings › Variables and Secrets of the Worker:
//   ALLOWED_ORIGINS       = https://phatcharayantapanich.github.io
//   FIREBASE_PROJECT_ID   = kairos-f21ca        (only your signed-in Kairos account can use it)
//   ALLOWED_EMAILS        = you@gmail.com       (optional, comma separated)
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (Secret) — only for "permanent Google connection"
//   MS_CLIENT_ID / MS_CLIENT_SECRET (Secret) / MS_TENANT (common) — only for "permanent Microsoft connection"
//   HUB_SECRET (Secret, any long random text) — encrypts calendar passwords (recommended)
// Notifications + widgets also need:
//   Settings › Bindings › KV namespace, variable name KAIROS
//   Settings › Triggers › Cron Triggers › every minute ( * * * * * )

const enc = new TextEncoder();
const b64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(s).length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const u64 = (buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };

// ------------------------------------------------------------------ Firebase sign-in check
let jwks = null, jwksAt = 0;
async function firebaseKeys() {
  if (jwks && Date.now() - jwksAt < 3600_000) return jwks;
  const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  jwks = (await r.json()).keys || [];
  jwksAt = Date.now();
  return jwks;
}
// Verifies the Firebase ID token sent by the app (Authorization: Bearer …)
export async function verifyFirebase(req, env) {
  if (!env.FIREBASE_PROJECT_ID) return { ok: true, uid: 'me' };
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const parts = tok.split('.');
  if (parts.length !== 3) return { ok: false, why: 'sign_in_required' };
  try {
    const head = JSON.parse(new TextDecoder().decode(b64u(parts[0])));
    const body = JSON.parse(new TextDecoder().decode(b64u(parts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (head.alg !== 'RS256') return { ok: false, why: 'bad_alg' };
    if (body.aud !== env.FIREBASE_PROJECT_ID || body.iss !== 'https://securetoken.google.com/' + env.FIREBASE_PROJECT_ID) return { ok: false, why: 'wrong_project' };
    if (!body.sub || body.exp < now || body.iat > now + 300) return { ok: false, why: 'expired' };
    const allowed = String(env.ALLOWED_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(String(body.email || '').toLowerCase())) return { ok: false, why: 'email_not_allowed' };
    const jwk = (await firebaseKeys()).find((k) => k.kid === head.kid);
    if (!jwk) return { ok: false, why: 'unknown_key' };
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), enc.encode(parts[0] + '.' + parts[1]));
    return good ? { ok: true, uid: body.sub } : { ok: false, why: 'bad_signature' };
  } catch { return { ok: false, why: 'bad_token' }; }
}

// ------------------------------------------------------------------ storage (KV)
const kvGet = async (env, k, d = null) => { try { const v = await env.KAIROS.get(k, 'json'); return v ?? d; } catch { return d; } };
const kvPut = (env, k, v, opts) => env.KAIROS.put(k, JSON.stringify(v), opts);

// ------------------------------------------------------------------ Web Push (RFC 8291 + VAPID RFC 8292)
export async function vapidKeys(env) {
  let v = await kvGet(env, 'vapid');
  if (v?.jwk && v?.pub) return v;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  v = { jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: u64(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  await kvPut(env, 'vapid', v);
  return v;
}
async function vapidHeader(endpoint, v, subject) {
  const aud = new URL(endpoint).origin;
  const head = u64(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = u64(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${u64(sig)}, k=${v.pub}`;
}
const hkdf = async (salt, ikm, info, len) => {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
};
// encrypt one message for one subscription (aes128gcm content coding)
export async function encryptPush(sub, payload) {
  const uaPub = b64u(sub.keys.p256dh), auth = b64u(sub.keys.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const peer = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, local.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
export async function sendPush(env, sub, message, fetchImpl = fetch) {
  const v = await vapidKeys(env);
  const subject = String(env.ALLOWED_ORIGINS || '').split(',')[0].trim() || 'mailto:kairos@example.com';
  const body = await encryptPush(sub, JSON.stringify(message));
  const r = await fetchImpl(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidHeader(sub.endpoint, v, subject), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'high', ...(message.notification?.tag ? { Topic: String(message.notification.tag).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}) },
    body,
  });
  return r.status;
}
// Declarative Web Push (Safari 18.4+) — also read by the app's service worker everywhere else
export const pushMessage = (n, origin) => ({
  web_push: 8030,
  notification: { title: String(n.title || 'Kairos').slice(0, 120), body: String(n.body || '').slice(0, 300), navigate: new URL(n.url || './', /\/$/.test(origin) ? origin : origin + '/').href, lang: n.lang || 'th', tag: n.tag || n.id, silent: false, ...(Number.isFinite(n.badge) ? { app_badge: String(n.badge) } : {}), data: { taskId: n.taskId || null, kind: n.kind || 'reminder' } },
});

async function sendToUser(env, uid, n, fetchImpl) {
  const subs = await kvGet(env, 'subs:' + uid, []);
  const origin = String(env.ALLOWED_ORIGINS || '').split(',')[0].trim().replace(/\/+$/, '');
  const base = n.app || origin;
  let sent = 0;
  const keep = [];
  for (const s of subs) {
    let st = 0;
    try { st = await sendPush(env, s, pushMessage(n, base), fetchImpl); } catch (e) { st = -1; }
    if (st === 404 || st === 410) continue; // the device unsubscribed
    keep.push(s);
    if (st >= 200 && st < 300) sent++;
  }
  if (keep.length !== subs.length) await kvPut(env, 'subs:' + uid, keep);
  return sent;
}

// every minute: send what is due (and was not sent yet)
export async function runCron(env, now = Date.now(), fetchImpl = fetch) {
  if (!env.KAIROS) return { users: 0, sent: 0 };
  const users = await kvGet(env, 'users', []);
  let total = 0;
  for (const uid of users) {
    const data = await kvGet(env, 'data:' + uid);
    if (!data?.sched?.length) continue;
    const due = data.sched.filter((n) => n.at <= now + 20_000 && n.at > now - 15 * 60_000);
    if (!due.length) continue;
    const sent = await kvGet(env, 'sent:' + uid, {});
    let changed = false;
    for (const n of due) {
      if (sent[n.id]) continue;
      sent[n.id] = now; changed = true;
      total += await sendToUser(env, uid, n, fetchImpl);
    }
    if (changed) {
      for (const k of Object.keys(sent)) if (now - sent[k] > 3 * 86400_000) delete sent[k];
      await kvPut(env, 'sent:' + uid, sent);
    }
  }
  if (total || new Date(now).getUTCMinutes() === 0) await kvPut(env, 'cron', { at: now });
  return { users: users.length, sent: total };
}

const newKey = () => u64(crypto.getRandomValues(new Uint8Array(18)));

// ------------------------------------------------------------------ v4: calendar hub (iCloud · CalDAV · .ics)
// Calendar passwords (Apple "app-specific passwords") live only here, sealed with AES-GCM.
let hubKeyP = null;
async function hubKey(env) {
  if (hubKeyP) return hubKeyP;
  let raw = env.HUB_SECRET;
  if (!raw) { raw = await env.KAIROS.get('hubkey'); if (!raw) { raw = u64(crypto.getRandomValues(new Uint8Array(32))); await env.KAIROS.put('hubkey', raw); } }
  hubKeyP = crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(raw)), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return hubKeyP;
}
export async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return u64(iv) + '.' + u64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await hubKey(env), enc.encode(text)));
}
export async function unseal(env, box) {
  const [iv, ct] = String(box || '').split('.');
  try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64u(iv) }, await hubKey(env), b64u(ct))); } catch { return null; }
}
// only public https hosts — never the Worker's own network, IP literals or local names
export function publicHost(u) {
  let url;
  try { url = new URL(String(u).replace(/^webcals?:\/\//i, 'https://')); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const h = url.hostname.toLowerCase();
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[') || /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(h)) return null;
  return url;
}
const ICLOUD = /^(caldav\.icloud\.com|p\d+-caldav\.icloud\.com)(\.cn)?$/;
const site = (h) => h.split('.').slice(-2).join('.');
const hostAllowed = (src, h) => (src.type === 'icloud' ? ICLOUD.test(h) : site(h) === site(new URL(src.url).hostname));
const basic = (user, pass) => 'Basic ' + btoa(unescape(encodeURIComponent(user + ':' + pass)));
// CalDAV request that keeps the password across redirects only while the host stays allowed
export async function davFetch(src, pass, { method = 'PROPFIND', url, depth = '0', body = '' }, fetchImpl = fetch) {
  let u = publicHost(url);
  for (let hop = 0; hop < 5; hop++) {
    if (!u || !hostAllowed(src, u.hostname)) return { status: 400, url: String(url), text: '', error: 'host_not_allowed' };
    const r = await fetchImpl(u.href, { method, redirect: 'manual', headers: { Authorization: basic(src.user, pass), Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8', Prefer: 'return-minimal', 'User-Agent': 'Kairos/6.5' }, body: body || undefined });
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get('Location')) { u = publicHost(new URL(r.headers.get('Location'), u).href); continue; }
    const t = await r.text();
    return { status: r.status, url: u.href, text: t.length > 8_000_000 ? t.slice(0, 8_000_000) : t };
  }
  return { status: 508, url: String(url), text: '', error: 'too_many_redirects' };
}
const PRINCIPAL = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>';
async function hubRoute(path, body, env, uid, fetchImpl = fetch) {
  const key = 'hub:' + uid;
  const list = await kvGet(env, key, []);
  if (path === '/hub/list') return [200, { ok: true, sources: list.map(({ pass, ...x }) => x) }];
  if (path === '/hub/remove') { await kvPut(env, key, list.filter((x) => x.id !== body.id)); return [200, { ok: true }]; }
  if (path === '/hub/add') {
    const type = body.type === 'icloud' ? 'icloud' : 'caldav';
    const start = type === 'icloud' ? 'https://caldav.icloud.com/' : publicHost(body.url)?.href;
    if (!start) return [400, { error: 'bad_url', error_description: 'ต้องเป็นลิงก์ https ของเซิร์ฟเวอร์ปฏิทิน' }];
    const user = String(body.username || '').trim(), pass = String(body.password || '').trim();
    if (!user || !pass) return [400, { error: 'missing', error_description: 'ใส่ชื่อผู้ใช้และรหัสผ่าน' }];
    const src = { id: body.id || 'cal_' + newKey().slice(0, 10), type, url: start, user, name: String(body.name || '').slice(0, 60), at: Date.now() };
    let r = await davFetch(src, pass, { url: start, depth: '0', body: PRINCIPAL }, fetchImpl);
    if (r.status === 404 && type === 'caldav') { const wk = new URL('/.well-known/caldav', start).href; r = await davFetch(src, pass, { url: wk, depth: '0', body: PRINCIPAL }, fetchImpl); }
    if (r.status === 401 || r.status === 403) return [401, { error: 'bad_password', error_description: type === 'icloud' ? 'Apple ID หรือรหัสผ่านสำหรับแอพไม่ถูกต้อง' : 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }];
    if (r.status !== 207) return [502, { error: 'not_caldav', error_description: `เซิร์ฟเวอร์ตอบ ${r.status} — ลิงก์นี้อาจไม่ใช่ CalDAV`, status: r.status }];
    src.pass = await seal(env, pass);
    await kvPut(env, key, [...list.filter((x) => x.id !== src.id), src].slice(-30));
    const { pass: _, ...pub } = src;
    return [200, { ok: true, source: pub, url: r.url, text: r.text }];
  }
  if (path === '/hub/dav') {
    const src = list.find((x) => x.id === body.id);
    if (!src) return [404, { error: 'unknown_source' }];
    if (!['PROPFIND', 'REPORT'].includes(body.method)) return [400, { error: 'bad_method' }];
    const pass = await unseal(env, src.pass);
    if (pass == null) return [401, { error: 'reauth', error_description: 'ใส่รหัสผ่านอีกครั้ง (กุญแจเข้ารหัสเปลี่ยน)' }];
    const r = await davFetch(src, pass, { method: body.method, url: body.url, depth: body.depth ?? '0', body: String(body.body || '').slice(0, 20000) }, fetchImpl);
    if (r.status === 401) return [401, { error: 'bad_password', error_description: 'รหัสผ่านใช้ไม่ได้แล้ว — สร้างรหัสใหม่แล้วเชื่อมอีกครั้ง' }];
    return [200, { ok: r.status === 207 || r.status === 200, ...r }];
  }
  if (path === '/hub/ics') {
    let u = publicHost(body.url);
    if (!u) return [400, { error: 'bad_url', error_description: 'ลิงก์ต้องขึ้นต้นด้วย https:// หรือ webcal://' }];
    for (let hop = 0; hop < 5; hop++) {
      const r = await fetchImpl(u.href, { redirect: 'manual', headers: { Accept: 'text/calendar, */*', 'User-Agent': 'Kairos/6.5' } });
      if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get('Location')) { u = publicHost(new URL(r.headers.get('Location'), u).href); if (!u) return [400, { error: 'bad_redirect' }]; continue; }
      const t = await r.text();
      if (!r.ok) return [200, { ok: false, status: r.status, text: '' }];
      if (!/BEGIN:VCALENDAR/i.test(t.slice(0, 4000))) return [200, { ok: false, status: 415, error: 'not_ics', error_description: 'ลิงก์นี้ไม่ใช่ไฟล์ปฏิทิน (.ics)', text: '' }];
      return [200, { ok: true, status: r.status, url: u.href, text: t.length > 8_000_000 ? t.slice(0, 8_000_000) : t }];
    }
    return [508, { error: 'too_many_redirects' }];
  }
  return [404, { error: 'not_found' }];
}

// ------------------------------------------------------------------ v4: Microsoft sign-in kept on the server
const MS_SCOPE = 'offline_access openid profile email User.Read Calendars.ReadWrite';
const msTenant = (env) => String(env.MS_TENANT || 'common').trim() || 'common';
async function msTokenCall(env, params, fetchImpl = fetch) {
  const r = await fetchImpl(`https://login.microsoftonline.com/${msTenant(env)}/oauth2/v2.0/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET, scope: MS_SCOPE, ...params }) });
  return { status: r.status, data: await r.json().catch(() => ({ error: 'bad_response' })) };
}
const idClaims = (jwt) => { try { return JSON.parse(new TextDecoder().decode(b64u(String(jwt).split('.')[1]))); } catch { return {}; } };
export async function msCallback(url, env, fetchImpl = fetch) {
  const state = url.searchParams.get('state') || '';
  const st = state ? await kvGet(env, 'msstate:' + state) : null;
  let result;
  if (!st) result = { ok: false, error: 'expired', message: 'หมดเวลา — กดเชื่อมบัญชีใหม่อีกครั้ง' };
  else if (url.searchParams.get('error')) result = { ok: false, error: url.searchParams.get('error'), message: url.searchParams.get('error_description') || 'Microsoft ไม่อนุญาต' };
  else {
    const { status, data } = await msTokenCall(env, { grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: url.origin + '/ms/callback' }, fetchImpl);
    if (status !== 200 || !data.refresh_token) result = { ok: false, error: data.error || 'token', message: data.error_description || 'แลกรหัสไม่สำเร็จ' };
    else {
      const c = idClaims(data.id_token);
      const email = String(c.preferred_username || c.email || c.upn || '').toLowerCase();
      const all = await kvGet(env, 'msrt:' + st.uid, {});
      all[email] = { rt: await seal(env, data.refresh_token), name: c.name || email, tid: c.tid || '', at: Date.now() };
      await kvPut(env, 'msrt:' + st.uid, all);
      result = { ok: true, email, name: c.name || email, tenant: c.tid || '' };
    }
  }
  if (st) { await kvPut(env, 'msdone:' + state, result, { expirationTtl: 600 }); try { await env.KAIROS.delete('msstate:' + state); } catch {} }
  const origin = st?.origin || String(env.ALLOWED_ORIGINS || '').split(',')[0].trim();
  const msg = JSON.stringify({ source: 'kairos-ms', state, ...result }).replace(/</g, '\\u003c');
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Kairos</title><body style="font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#1F3049;text-align:center"><p>${result.ok ? 'เชื่อมบัญชี Microsoft แล้ว — ปิดหน้าต่างนี้ได้' : 'เชื่อมไม่สำเร็จ: ' + String(result.message || '').replace(/[<>&]/g, '')}</p><script>try{window.opener&&window.opener.postMessage(${msg},${JSON.stringify(origin)})}catch(e){}setTimeout(function(){window.close()},${result.ok ? 600 : 4000})</script>`;
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
async function msRoute(path, body, env, uid, reqUrl, origin, fetchImpl = fetch) {
  if (!env.MS_CLIENT_ID || !env.MS_CLIENT_SECRET) return [501, { error: 'ms_not_configured', error_description: 'ตั้ง MS_CLIENT_ID และ MS_CLIENT_SECRET ใน Worker' }];
  if (path === '/ms/begin') {
    const state = newKey();
    await kvPut(env, 'msstate:' + state, { uid, origin, at: Date.now() }, { expirationTtl: 600 });
    const q = new URLSearchParams({ client_id: env.MS_CLIENT_ID, response_type: 'code', response_mode: 'query', redirect_uri: new URL(reqUrl).origin + '/ms/callback', scope: MS_SCOPE, state, prompt: 'select_account' });
    if (body.loginHint) q.set('login_hint', String(body.loginHint).slice(0, 120));
    return [200, { ok: true, state, url: `https://login.microsoftonline.com/${msTenant(env)}/oauth2/v2.0/authorize?${q}` }];
  }
  if (path === '/ms/poll') { const r = await kvGet(env, 'msdone:' + String(body.state || '')); return [200, r ? { done: true, ...r } : { done: false }]; }
  const all = await kvGet(env, 'msrt:' + uid, {});
  if (path === '/ms/accounts') return [200, { ok: true, accounts: Object.entries(all).map(([email, a]) => ({ email, name: a.name, tenant: a.tid })) }];
  const email = String(body.email || '').toLowerCase();
  if (path === '/ms/forget') { delete all[email]; await kvPut(env, 'msrt:' + uid, all); return [200, { ok: true }]; }
  if (path === '/ms/token') {
    const a = all[email];
    if (!a) return [401, { error: 'reauth', error_description: 'ยังไม่ได้เชื่อมบัญชีนี้บนเซิร์ฟเวอร์' }];
    const rt = await unseal(env, a.rt);
    if (!rt) return [401, { error: 'reauth' }];
    const { status, data } = await msTokenCall(env, { grant_type: 'refresh_token', refresh_token: rt }, fetchImpl);
    if (status !== 200) {
      if (data.error === 'invalid_grant') { delete all[email]; await kvPut(env, 'msrt:' + uid, all); }
      return [401, { error: data.error === 'invalid_grant' ? 'reauth' : data.error || 'error', error_description: data.error_description || '' }];
    }
    if (data.refresh_token) { all[email] = { ...a, rt: await seal(env, data.refresh_token), at: Date.now() }; await kvPut(env, 'msrt:' + uid, all); }
    return [200, { ok: true, access_token: data.access_token, expires_in: data.expires_in }];
  }
  return [404, { error: 'not_found' }];
}

async function addUser(env, uid) {
  const users = await kvGet(env, 'users', []);
  if (!users.includes(uid)) { users.push(uid); await kvPut(env, 'users', users); }
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const ok = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': ok ? origin : (allowed[0] || ''),
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/health' || path === '/') {
      const cron = env.KAIROS ? await kvGet(env, 'cron') : null;
      return json({ ok: true, app: 'kairos-token', v: 4, clientId: !!env.GOOGLE_CLIENT_ID, secret: !!env.GOOGLE_CLIENT_SECRET, originAllowed: ok, signInCheck: !!env.FIREBASE_PROJECT_ID, kv: !!env.KAIROS, cronAt: cron?.at || null, hub: !!env.KAIROS, hubSecret: !!env.HUB_SECRET, ms: !!(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET) });
    }
    if (path === '/push/vapid') {
      if (!env.KAIROS) return json({ error: 'kv_missing' }, 501);
      return json({ key: (await vapidKeys(env)).pub });
    }

    // ---- Microsoft sends the browser back here after sign-in (no app origin on this request)
    if (path === '/ms/callback') {
      if (!env.KAIROS) return json({ error: 'kv_missing' }, 501);
      return msCallback(url, env);
    }

    // ---- private-key routes (Scriptable widget, Siri / Shortcuts): no browser origin
    if (path === '/widget' || path === '/add' || path === '/hk') {
      if (!env.KAIROS) return json({ error: 'kv_missing' }, 501);
      const k = url.searchParams.get('k') || '';
      const uid = k.length >= 16 ? await kvGet(env, 'wkey:' + k) : null;
      if (!uid) return json({ error: 'bad_key' }, 403);
      if (path === '/widget') {
        const data = await kvGet(env, 'data:' + uid);
        return json({ ok: true, feed: data?.feed || null, at: data?.at || null });
      }
      if (path === '/hk') {
        let src = Object.fromEntries(url.searchParams);
        if (req.method === 'POST') { try { const j = JSON.parse(await req.text()); if (j && typeof j === 'object') src = { ...src, ...j }; } catch {} }
        const day = /^\d{4}-\d{2}-\d{2}$/.test(src.d || src.date || '') ? (src.d || src.date) : new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
        const m = {};
        for (const [k, alias] of [['steps'], ['sleep'], ['exercise', 'ex'], ['mindful', 'mind'], ['water']]) {
          const raw = src[k] ?? (alias ? src[alias] : undefined);
          if (raw == null || raw === '') continue;
          const n = parseFloat(String(raw).replace(/,/g, '').replace(/[^0-9.\-]/g, ''));
          if (Number.isFinite(n) && n >= 0 && n < 1e7) m[k] = n;
        }
        if (!Object.keys(m).length) return json({ error: 'empty', message: 'ไม่มีตัวเลขสุขภาพในคำขอ' }, 400);
        const hk = await kvGet(env, 'hk:' + uid, { days: {} });
        hk.days[day] = { ...(hk.days[day] || {}), ...m };
        const keep = Object.keys(hk.days).sort().slice(-21);
        hk.days = Object.fromEntries(keep.map((k) => [k, hk.days[k]]));
        hk.at = Date.now();
        await kvPut(env, 'hk:' + uid, hk);
        return json({ ok: true, day, saved: m, message: 'ส่งข้อมูลสุขภาพเข้า Kairos แล้ว' });
      }
      let text = url.searchParams.get('text') || '';
      if (!text && req.method === 'POST') {
        const raw = await req.text().catch(() => '');
        try { const j = JSON.parse(raw); text = j.text || j.title || ''; } catch { text = raw; }
      }
      text = String(text).trim().slice(0, 500);
      if (!text) return json({ error: 'empty' }, 400);
      const box = await kvGet(env, 'inbox:' + uid, []);
      box.push({ text, at: Date.now() });
      await kvPut(env, 'inbox:' + uid, box.slice(-200));
      return json({ ok: true, queued: box.length, message: 'เพิ่มใน Kairos แล้ว: ' + text });
    }

    if (!ok) return json({ error: 'origin_not_allowed', error_description: 'Add ' + origin + ' to ALLOWED_ORIGINS' }, 403);
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const who = await verifyFirebase(req, env);
    if (!who.ok) return json({ error: 'unauthorized', error_description: who.why }, 401);
    let body = {};
    try { body = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const uid = who.uid || 'me';

    // ---- v4 calendar hub + Microsoft
    if (path.startsWith('/hub/') || path.startsWith('/ms/')) {
      if (!env.KAIROS) return json({ error: 'kv_missing', error_description: 'Add a KV namespace binding named KAIROS' }, 501);
      const [st, out] = path.startsWith('/hub/') ? await hubRoute(path, body, env, uid) : await msRoute(path, body, env, uid, req.url, origin);
      return json(out, st);
    }

    // ---- signed-in app routes that need storage
    if (path.startsWith('/push/') || path === '/sync' || path === '/widget/key' || path === '/inbox') {
      if (!env.KAIROS) return json({ error: 'kv_missing', error_description: 'Add a KV namespace binding named KAIROS' }, 501);
      if (path === '/push/subscribe') {
        const s = body.sub;
        if (!s?.endpoint || !/^https:\/\//.test(s.endpoint) || !s.keys?.p256dh || !s.keys?.auth) return json({ error: 'bad_subscription' }, 400);
        const subs = (await kvGet(env, 'subs:' + uid, [])).filter((x) => x.endpoint !== s.endpoint);
        subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, device: String(body.device || '').slice(0, 40), at: Date.now() });
        await kvPut(env, 'subs:' + uid, subs.slice(-10));
        await addUser(env, uid);
        return json({ ok: true, devices: subs.length });
      }
      if (path === '/push/unsubscribe') {
        const subs = (await kvGet(env, 'subs:' + uid, [])).filter((x) => x.endpoint !== body.endpoint);
        await kvPut(env, 'subs:' + uid, subs);
        return json({ ok: true, devices: subs.length });
      }
      if (path === '/push/test') {
        const n = await sendToUser(env, uid, { id: 'test-' + Date.now(), title: body.title || 'Kairos', body: body.body || 'การแจ้งเตือนบนหน้าล็อกพร้อมใช้งานแล้ว', url: body.url || './', app: body.app, tag: 'kairos-test', kind: 'test' });
        return json({ ok: true, sent: n });
      }
      if (path === '/sync') {
        const sched = (Array.isArray(body.sched) ? body.sched : []).filter((n) => n && n.id && Number.isFinite(n.at)).slice(0, 300)
          .map((n) => ({ id: String(n.id).slice(0, 80), at: n.at, title: String(n.title || '').slice(0, 120), body: String(n.body || '').slice(0, 300), url: String(n.url || './').slice(0, 300), app: String(n.app || '').slice(0, 200), tag: n.tag ? String(n.tag).slice(0, 80) : undefined, taskId: n.taskId || null, kind: n.kind || 'reminder', badge: Number.isFinite(n.badge) ? n.badge : undefined }));
        const feed = body.feed && JSON.stringify(body.feed).length < 400_000 ? body.feed : null;
        const prev = await kvGet(env, 'data:' + uid, {});
        await kvPut(env, 'data:' + uid, { sched, feed: feed || prev.feed || null, at: Date.now() });
        await addUser(env, uid);
        return json({ ok: true, sched: sched.length });
      }
      if (path === '/widget/key') {
        let k = await kvGet(env, 'ukey:' + uid);
        if (!k || body.rotate) {
          if (k) await env.KAIROS.delete('wkey:' + k);
          k = newKey();
          await kvPut(env, 'ukey:' + uid, k);
          await kvPut(env, 'wkey:' + k, uid);
        }
        return json({ ok: true, key: k });
      }
      if (path === '/inbox') {
        const box = await kvGet(env, 'inbox:' + uid, []);
        if (box.length) await kvPut(env, 'inbox:' + uid, []);
        const hk = await kvGet(env, 'hk:' + uid, null);
        return json({ ok: true, items: box, health: hk?.days || null, healthAt: hk?.at || null });
      }
      return json({ error: 'not_found' }, 404);
    }

    // ---- Google token exchange
    const params = { client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET };
    if (path === '/exchange' && body.code) Object.assign(params, { code: body.code, grant_type: 'authorization_code', redirect_uri: 'postmessage' });
    else if (path === '/refresh' && body.refresh_token) Object.assign(params, { refresh_token: body.refresh_token, grant_type: 'refresh_token' });
    else return json({ error: 'bad_request' }, 400);
    if (!params.client_id || !params.client_secret) return json({ error: 'server_not_configured', error_description: 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET' }, 500);
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
    const data = await r.json().catch(() => ({ error: 'bad_google_response' }));
    // only what the app needs
    const out = data.access_token
      ? { access_token: data.access_token, expires_in: data.expires_in, scope: data.scope, ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}) }
      : { error: data.error || 'error', error_description: data.error_description || '' };
    return json(out, r.ok ? 200 : r.status);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};
