// Kairos service worker — offline app shell + notification clicks.
const VERSION = '202612030423';
const SHELL = `kairos-shell-${VERSION}`;
const RUNTIME = 'kairos-runtime';
const ASSETS = ['./', 'index.html', `app.js?v=${VERSION}`, `app.css?v=${VERSION}`, `config.js?v=${VERSION}`, 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'badge-96.png', 'metron/', 'metron/index.html', 'metron/manifest.webmanifest', 'metron/icon-192.png', 'metron/apple-touch-icon.png', 'metron/icon.svg', 'icon.svg', 'App-VOBB5YGZ.js', 'BrowserPerformanceMeasurement-XFJ3UU76.js', 'MoneyLink-XUHWNTRJ.js', 'ProjectPM-I5XX4IOU.js', 'activity-WY6Z7JYP.js', 'ai-AKSFXP7R.js', 'ai-ORMAUH43.js', 'apps-BRRBTKUM.js', 'banner-T4UW6D4R.js', 'cattrans-SRFMLQOP.js', 'chunk-3I7K64I3.js', 'chunk-3JPLASRB.js', 'chunk-3LWEPODK.js', 'chunk-3MLUGV47.js', 'chunk-5AVEBTHJ.js', 'chunk-5UGTBPB6.js', 'chunk-A7G4LMFB.js', 'chunk-AX3M2URN.js', 'chunk-BV56PBUF.js', 'chunk-DLD3NKNV.js', 'chunk-ECSC66G4.js', 'chunk-G72UO6OH.js', 'chunk-GMXVWRRB.js', 'chunk-GXBZIKGL.js', 'chunk-IMPERYVT.js', 'chunk-JFFS4AXB.js', 'chunk-JQSISYTF.js', 'chunk-JXPTPYMK.js', 'chunk-KGUKZLJC.js', 'chunk-KWSAU47J.js', 'chunk-PWA24N53.js', 'chunk-Q6PA7LKU.js', 'chunk-QJUMC5XX.js', 'chunk-QNK7A2GV.js', 'chunk-RCMI2FCN.js', 'chunk-RKP2SO2L.js', 'chunk-S2EC6WBV.js', 'chunk-SBRENOLF.js', 'chunk-TERFSYWU.js', 'chunk-URCKNHQO.js', 'chunk-WAMTUPMT.js', 'chunk-WOT6VMZA.js', 'chunk-WTXIYJYG.js', 'chunk-X6YHEMIY.js', 'chunk-YURFXDX2.js', 'chunk-ZHTAG5D2.js', 'clock-WZRF36UL.js', 'cloud-W6CCPZPV.js', 'cloudctl-TUNKKZVS.js', 'date-EI64EUN7.js', 'dist-PDHG62Z6.js', 'egg-BAO55PKA.js', 'hub-2CEY5YA5.js', 'index.esm-B43YSHPE.js', 'index.esm-RTEO4NVN.js', 'index.esm-SKEIU7C5.js', 'money-JS7G3WYR.js', 'ms-A6K2RNP6.js', 'naming-GQAG56D6.js', 'notifs-BX3OOWYU.js', 'parse-FQCLWFZE.js', 'review-MNJPANPJ.js', 'selectors-UD7I5T4F.js', 'server-2IYXJ4O7.js', 'srv-M7RFM3YK.js', 'state-APDFBNCV.js', 'state-UZS33BA2.js', 'stickers-FX7SZSWF.js', 'store-YGWEY6NI.js'];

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
  // v5.4: ./metron/ is the same app opened on its money face (its own page + manifest)
  // v6.4: sign-in pop-ups (Microsoft) are plain pages — never answer them with the app shell
  if (req.mode === 'navigate' && /ms-auth\.html$/.test(url.pathname)) return;
  if (req.mode === 'navigate') {
    const page = /\/metron\/?(index\.html)?$/.test(url.pathname) ? 'metron/index.html' : 'index.html';
    e.respondWith(fetch(req).then((res) => { if (res.ok) caches.open(SHELL).then((c) => c.put(page, res.clone())); return res; })
      .catch(async () => (await caches.match(page)) || (await caches.match(page === 'index.html' ? './' : 'metron/'))));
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
    const client = all[0];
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
