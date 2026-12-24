const CACHE = 'mediceen-v1.1.2';
const NET_TIMEOUT_MS = 4000;   // v1.0.1: حداکثر انتظار برای شبکه پیش از نشان دادن نسخهٔ کش‌شده
const FILES = [
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './apple-touch-icon.png',
  './fonts/vazirmatn.woff2'
];

self.addEventListener('install', e => {
  e.waitUntil(
    // v1.1.1: صفحه اجباری است؛ اگر نرسد نصب ناموفق می‌شود و نسخه‌ی قبلی با کش سالمش می‌ماند.
    // بقیه‌ی فایل‌ها اختیاری‌اند. cache:'reload' تا فایل کهنه از کش HTTP (۱۰ دقیقه در GitHub Pages) وارد نشود.
    fetch(new Request('./index.html', { cache: 'reload' })).then(res => {
      if (!res.ok) throw new Error('index.html ' + res.status);
      return caches.open(CACHE).then(cache => Promise.all([cache.put('./', res.clone()), cache.put('./index.html', res)])
        .then(() => Promise.all(FILES.map(f => cache.add(new Request(f, { cache: 'reload' })).catch(() => null)))));
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('mediceen-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  // فقط فایل‌های خود اپ؛ درخواست‌های Worker همگام‌سازی و version.json هرگز کش نمی‌شوند
  if (url.origin !== self.location.origin || url.pathname.endsWith('/version.json')) return;
  if (url.search.startsWith('?u=')) return;   // دریافت نسخه‌ی تازه (fetchNewVersion): همیشه مستقیم از شبکه، نه از کش و نه در کش

  // Network-first برای HTML تا آپدیت فوراً دیده شود؛ آفلاین از کش
  // v1.0.1 — اینترنت مختل (درس PFM v1.38.2): اگر اینترنت وصل باشد ولی سایت جواب ندهد، قبلاً صفحه تا ابد سفید
  // می‌ماند. حالا حداکثر NET_TIMEOUT_MS منتظر شبکه می‌مانیم و بعد نسخهٔ کش‌شده؛ شبکه در پس‌زمینه کش را به‌روز می‌کند.
  if (e.request.mode === 'navigate' || e.request.destination === 'document') {
    const net = fetch(e.request).then(res => {
      if (res && res.status === 200) { const copy = res.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); }
      return res;
    });
    const fromCache = () => caches.match('./index.html').then(r => r || caches.match('./'));
    e.respondWith(new Promise(resolve => {
      let settled = false;
      net.then(r => {
                 if (settled) return;
                 if (r.status < 400) { settled = true; resolve(r); return; }
                 // v1.1.2: خطای سرور (مثل 503) هم مثل قطع شبکه است؛ اگر کش سالم هست همان باز شود
                 fromCache().then(c => { if (!settled) { settled = true; resolve(c || r); } });
               },
               () => fromCache().then(c => { if (!settled) { settled = true; resolve(c || Response.error()); } }));
      setTimeout(() => {
        if (settled) return;
        fromCache().then(c => { if (c && !settled) { settled = true; resolve(c); } });
      }, NET_TIMEOUT_MS);
    }));
    e.waitUntil(net.catch(() => {}));
    return;
  }

  // Cache-first برای بقیه (آیکون، فونت، manifest)
  e.respondWith(
    caches.match(e.request).then(cached => cached || fetch(e.request).then(res => {
      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return res;
    }))
  );
});

/* ── یادآوری‌ها: Web Push از Cloudflare Worker ── */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: 'mediceen', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'mediceen', {
    body: d.body || '',
    tag: d.tag || undefined,
    icon: './icon-192.png',
    badge: './icon-192.png',
    lang: 'fa', dir: 'rtl',
    data: { url: d.url || './', occ: (d.url || '').indexOf('occ=') >= 0 ? decodeURIComponent(d.url.split('occ=')[1]) : null }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  const target = new URL(data.url || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (c.url.startsWith(self.registration.scope)) {
        await c.focus();
        if (data.occ) c.postMessage({ type: 'occ', occ: data.occ });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
