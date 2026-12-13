const CACHE_NAME = 'nearshare-shell-v1';
const APP_SHELL = [
  '/',
  '/index.html',
  '/favicon.svg',
  '/favicon.ico',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/manifest.webmanifest',
];
const DB_NAME = 'nearshare-local-state';
const DB_VERSION = 1;
const STORE_NAME = 'app-state';
const SHARED_PAYLOAD_KEY = 'pending-share-payload';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('nearshare-shell-') && key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open NearShare storage'));
  });
}

async function storeSharedPayload(request) {
  const formData = await request.formData();
  const files = formData.getAll('files').filter((value) => value instanceof File && value.name);
  const title = String(formData.get('title') || '').trim();
  const text = String(formData.get('text') || '').trim();
  const url = String(formData.get('url') || '').trim();
  const sharedText = [title, text, url].filter(Boolean).join('\n');
  const payload = { files, text: sharedText, receivedAt: Date.now() };

  const db = await openDatabase();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put(payload, SHARED_PAYLOAD_KEY);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('Could not save shared content'));
      transaction.onabort = () => reject(transaction.error || new Error('Saving shared content was aborted'));
    });
  } finally {
    db.close();
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.method === 'POST' && url.pathname === '/share-target/') {
    event.respondWith((async () => {
      try {
        await storeSharedPayload(request);
        return Response.redirect('/?shared=1', 303);
      } catch (error) {
        console.error('NearShare could not process shared content:', error);
        return Response.redirect('/?share-error=1', 303);
      }
    })());
    return;
  }

  if (request.method !== 'GET') return;
  if (url.pathname === '/ws') return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          cache.put('/index.html', response.clone());
        }
        return response;
      } catch {
        return (await caches.match('/index.html')) || (await caches.match('/')) || Response.error();
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/assets/') || APP_SHELL.includes(url.pathname)) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) {
        const cache = await caches.open(CACHE_NAME);
        cache.put(request, response.clone());
      }
      return response;
    })());
  }
});
