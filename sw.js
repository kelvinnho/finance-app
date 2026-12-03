// Wealth PWA Service Worker · Stage 6 r11
const CACHE_NAME = 'wealth-pwa-v2.2-stage6-r11';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json?v=2.2-stage6-r11',
  './apple-touch-icon.png?v=2.2-stage6-r11',
  './icon-192.png?v=2.2-stage6-r11',
  './icon-512.png?v=2.2-stage6-r11',
  './js/store.js?v=2.2-stage6-r11',
  './js/cloud.js?v=2.2-stage6-r11',
  './js/ui.js?v=2.2-stage6-r11',
  './js/mod1_wallet.js?v=2.2-stage6-r11',
  './js/mod2_cards.js?v=2.2-stage6-r11',
  './js/mod3_ledger.js?v=2.2-stage6-r11',
  './js/mod4_wealth.js?v=2.2-stage6-r11',
  './js/mod5_reports.js?v=2.2-stage6-r11',
  './js/app.js?v=2.2-stage6-r11'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Network-First: 確保推上 GitHub 後立即取得最新版本，離線時自動回退快取
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
