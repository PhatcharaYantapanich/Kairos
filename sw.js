// Kairos service worker — offline app shell + notification clicks.
const VERSION = '202612150428';
const SHELL = `kairos-shell-${VERSION}`;
const RUNTIME = 'kairos-runtime';
const ASSETS = ['./', 'index.html', `app.js?v=${VERSION}`, `app.css?v=${VERSION}`, `config.js?v=${VERSION}`, 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'badge-96.png', 'icon.svg', 'BrowserPerformanceMeasurement-YXLYF7WZ.js', 'ProjectPM-HOEE7CTI.js', 'activity-YEYUMDGK.js', 'ai-SDPEKFTC.js', 'banner-B4WBPLDW.js', 'cattrans-TYHH5IFF.js', 'chunk-2UOYPCUC.js', 'chunk-3JPLASRB.js', 'chunk-3TIRZXI2.js', 'chunk-6HGTA4FD.js', 'chunk-A6XHLVKB.js', 'chunk-BYDA6BGW.js', 'chunk-C5544MP5.js', 'chunk-DL5BSDMG.js', 'chunk-ECLAIU6T.js', 'chunk-ECSC66G4.js', 'chunk-EFBVXUBP.js', 'chunk-EZEJR4NC.js', 'chunk-H65DYZOX.js', 'chunk-HVAX6JMZ.js', 'chunk-IC5J5EAC.js', 'chunk-JF5IN4ZM.js', 'chunk-JGHTHW3L.js', 'chunk-JXKRGX52.js', 'chunk-KHRKSCCW.js', 'chunk-MEMXJX34.js', 'chunk-NWSRGWBK.js', 'chunk-OZHCM4OA.js', 'chunk-TWNR74AC.js', 'chunk-U6K4VRBW.js', 'chunk-WOT6VMZA.js', 'chunk-ZEPHWOXK.js', 'chunk-ZFYEQXJV.js', 'clock-F3TRTZEB.js', 'cloud-NNMAOVV6.js', 'cloudctl-PGRNP2AL.js', 'date-6ZGVJBXR.js', 'dist-BCRKHU4Z.js', 'egg-BAO55PKA.js', 'hub-57AXYEDY.js', 'index.esm-LDREX42H.js', 'index.esm-TI5LQOE5.js', 'index.esm-YNXKZZ3P.js', 'ms-47WPWSBN.js', 'naming-PVULZFXE.js', 'notifs-COQXBQR4.js', 'review-7R74JLWG.js', 'selectors-S423GBOQ.js', 'server-VQI4AJKT.js', 'srv-YJ6JQP2R.js', 'state-WMBVVFX7.js', 'stickers-M2PX3FRA.js', 'store-7Z7GD3Y6.js'];

self.addEventListener('install', (e) => {
  // v6.3: one missing file no longer leaves the whole offline copy empty (addAll is all-or-nothing)
  e.waitUntil(caches.open(SHELL).then((c) => Promise.allSettled(ASSETS.map((a) => c.add(new Request(a, { cache: 'reload' }))))).catch(() => {}));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('kairos-shell-') && k !== SHELL).map((k) => caches.delete(k)));
    // v6.3: drop old build chunks from the runtime cache (they used to pile up with every update)
    try {
      const rt = await caches.open(RUNTIME);
      const keep = new Set(ASSETS.map((a) => new URL(a, self.registration.scope).pathname));
      for (const req of await rt.keys()) { const u = new URL(req.url); if (u.origin === self.location.origin && /\/(App|chunk|cloud|index\.esm|[a-z]+)-[A-Z0-9]{8}\.js$/.test(u.pathname) && !keep.has(u.pathname)) await rt.delete(req); }
    } catch {}
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => { if (e.data?.type === 'skip-waiting') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // never cache API / auth traffic
  if (/googleapis\.com$|google\.com$|firebaseio|firestore|identitytoolkit|securetoken|gstatic\.com$/.test(url.hostname) && !/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return;
  if (url.pathname.includes('/__/auth/')) return;
  // fonts: cache-first
  if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    e.respondWith(caches.open(RUNTIME).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }));
    return;
  }
  if (url.origin !== self.location.origin) return;
  // navigations: network-first, fall back to cached shell (offline)
  // v7.0: ./metron/ only forwards to Metron's own address now — never answer it with the Kairos shell
  if (req.mode === 'navigate' && /\/metron\/?(index\.html)?$/.test(url.pathname)) return;
  // v6.4: sign-in pop-ups (Microsoft) are plain pages — never answer them with the app shell
  if (req.mode === 'navigate' && /ms-auth\.html$/.test(url.pathname)) return;
  if (req.mode === 'navigate') {
    const page = 'index.html';
    e.respondWith(fetch(req).then((res) => { if (res.ok) caches.open(SHELL).then((c) => c.put(page, res.clone())); return res; })
      .catch(async () => (await caches.match(page)) || (await caches.match('./'))));
    return;
  }
  // app assets: cache-first (versioned), then network
  e.respondWith(caches.match(req, { ignoreSearch: false }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok && url.pathname.match(/\.(png|webp|svg|js|css|webmanifest)$/)) caches.open(RUNTIME).then((c) => c.put(req, res.clone()));
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }))));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  const taskId = d.taskId;
  const url = d.url || (taskId ? `./?task=${taskId}` : './');
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // v7.0: Metron (…/Metron/) is on the same site — only a Kairos window takes the tap
    const client = all.find((c) => new URL(c.url).pathname.startsWith(new URL(self.registration.scope).pathname) && !/\/metron\//.test(new URL(c.url).pathname)) || null;
    if (client) {
      await client.focus();
      client.postMessage(taskId ? { type: 'open-task', taskId } : { type: 'open-url', url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});

// Lock-screen / Notification Center alerts sent by the Kairos Worker (Web Push).
// The message is in the Declarative Web Push shape, so Safari can show it even
// without this handler; here we add the icon, badge count and tap target.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data?.json() || {}; } catch { d = { title: e.data?.text() }; }
  const n = d.notification || d;
  const data = { ...(n.data || {}), url: n.navigate || n.url || './' };
  e.waitUntil((async () => {
    if (n.app_badge != null && self.navigator.setAppBadge) { try { +n.app_badge ? await self.navigator.setAppBadge(+n.app_badge) : await self.navigator.clearAppBadge(); } catch {} }
    await self.registration.showNotification(n.title || 'Kairos', { body: n.body || '', data, icon: 'icon-192.png', badge: 'badge-96.png', tag: n.tag, lang: n.lang || 'th', silent: !!n.silent });
    // v6.3: keep it for the app's notification list (การแจ้งเตือน) — read and cleared when the app opens
    const entry = { title: n.title || 'Kairos', body: n.body || '', url: data.taskId ? `./?task=${data.taskId}` : data.url || '', tag: n.tag || '', at: Date.now(), app: /metron/i.test(data.url || '') ? 'metron' : 'kairos' };
    try {
      const c = await caches.open('kairos-notifs');
      const old = await c.match('./__notifs');
      const arr = old ? await old.json().catch(() => []) : [];
      arr.push(entry);
      await c.put('./__notifs', new Response(JSON.stringify(arr.slice(-100)), { headers: { 'content-type': 'application/json' } }));
    } catch {}
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) w.postMessage({ type: 'notif-logged' });
  })());
});
