// Kairos service worker — offline app shell + notification clicks.
const VERSION = '202612011325';
const SHELL = `kairos-shell-${VERSION}`;
const RUNTIME = 'kairos-runtime';
const ASSETS = ['./', 'index.html', `app.js?v=${VERSION}`, `app.css?v=${VERSION}`, `config.js?v=${VERSION}`, 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'badge-96.png', 'metron/', 'metron/index.html', 'metron/manifest.webmanifest', 'metron/icon-192.png', 'metron/apple-touch-icon.png', 'metron/icon.svg', 'icon.svg', 'App-H775THJF.js', 'BrowserPerformanceMeasurement-XFJ3UU76.js', 'MoneyLink-PX6MXZW5.js', 'ProjectPM-4SXSYZHE.js', 'activity-6Q5X3XKN.js', 'ai-4AJL7A4V.js', 'ai-Z4SDISWR.js', 'apps-A3HHT3HA.js', 'banner-HYLD3FCX.js', 'cattrans-ZKX7XXT7.js', 'chunk-2BGEKRGO.js', 'chunk-3JPLASRB.js', 'chunk-4DXLNQN2.js', 'chunk-5GROTJVT.js', 'chunk-5UGTBPB6.js', 'chunk-7RPPJVE3.js', 'chunk-AD3YYRBN.js', 'chunk-CFXDNPUQ.js', 'chunk-ECSC66G4.js', 'chunk-EIWSMBBR.js', 'chunk-EUXDJK4G.js', 'chunk-G5XYYTAN.js', 'chunk-GTH6YDQ3.js', 'chunk-I67C7JMD.js', 'chunk-KGUKZLJC.js', 'chunk-LQICS5OG.js', 'chunk-MCQGCHOF.js', 'chunk-OALL46TE.js', 'chunk-OQTHMSG6.js', 'chunk-QEXTMZT5.js', 'chunk-QJUMC5XX.js', 'chunk-RCMI2FCN.js', 'chunk-RJLICYVB.js', 'chunk-SGBN7ORZ.js', 'chunk-U3EMJKCK.js', 'chunk-VCMFZQF7.js', 'chunk-VDXIZ2LT.js', 'chunk-WDASLK3E.js', 'chunk-WFC4YNMX.js', 'chunk-WOT6VMZA.js', 'chunk-WTXIYJYG.js', 'chunk-X6YHEMIY.js', 'chunk-YVHE3OH2.js', 'clock-RT7ZESL4.js', 'cloud-QFK56FLD.js', 'cloudctl-C24NQC7H.js', 'date-LVB7UNQN.js', 'dist-PDHG62Z6.js', 'egg-BAO55PKA.js', 'index.esm-B43YSHPE.js', 'index.esm-RTEO4NVN.js', 'index.esm-SKEIU7C5.js', 'money-S74TS4R3.js', 'naming-TC7QIGS4.js', 'notifs-BCA4PGEI.js', 'parse-JN7CNE3K.js', 'review-HK6JUBYD.js', 'server-KG7ZYAPF.js', 'state-NH6YZ7DZ.js', 'state-TVBDBBJZ.js', 'stickers-J7GLQIMI.js', 'store-K5HP63P4.js'];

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
