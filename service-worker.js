// service-worker.js
// Place this at the repo root, next to index.html and manifest.json.
//
// Three jobs:
//  1. Cache the app shell (index.html, data files, icons) so the homepage
//     itself — fully working, not just a blank shell — loads offline, and
//     makes the site installable (required for beforeinstallprompt to fire).
//  2. Proactively cache every "public" book's cover + content at install
//     time, since public books are meant to be available to every student
//     unconditionally, any time — including the very first offline launch,
//     before the student has tapped anything.
//  3. Let the homepage explicitly cache any other single book's content when
//     the student taps "تحميل للعمل بدون إنترنت", and serve any already-
//     cached book content when the network is unavailable.

// The content repo (manifest.json + every book) is hosted on a separate
// origin from this app. Must match the LIBRARY_BASE in index.html.
const LIBRARY_BASE = "https://qou-cdl.github.io/Library/";
const LIBRARY_ORIGIN = new URL(LIBRARY_BASE).origin;

const SHELL_CACHE = "library-shell-v1";
const SHELL_FILES = [
  "./",
  "./index.html",
  "./upload.html",          // write-access-gated add-book page; harmless to precache for read-only tokens, it just stays hidden behind the link
  "./manifest.webmanifest",
  "./sections.json",          // this app's own file — manifest.json is now on LIBRARY_BASE, not here
  "./university-logo.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-192-maskable.png",
  "./icon-512-maskable.png",
];

async function precachePublicBooks(cache) {
  try {
    const res = await fetch(LIBRARY_BASE + "manifest.json");
    if (!res.ok) return;
    await cache.put(LIBRARY_BASE + "manifest.json", res.clone()); // homepage needs this on every offline reload too
    const manifest = await res.json();
    const publicBooks = manifest.books.filter((b) => b.section_path[0] === "public");
    const urls = publicBooks.flatMap((b) => [
      LIBRARY_BASE + b.path + b.cover_image,
      LIBRARY_BASE + b.path + "index.html",
    ]);
    await Promise.all(
      urls.map((url) => fetch(url).then((r) => { if (r.ok) cache.put(url, r); }).catch(() => {}))
    );
  } catch (e) {
    // offline during install, or manifest missing — app shell still works, just not the covers yet
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      await cache.addAll(SHELL_FILES);
      await precachePublicBooks(cache);
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names
          .filter((n) => n !== SHELL_CACHE && n.startsWith("library-"))
          .filter((n) => !n.startsWith("book-")) // book caches are cleaned up explicitly, not on every activate
          .map((n) => caches.delete(n))
      )
    )
  );
  self.clients.claim();
});

// ---- Per-book offline download ----
// The page sends: navigator.serviceWorker.controller.postMessage({
//   type: "CACHE_BOOK", bookId: "public/0101", path: "https://qou-cdl.github.io/Library/public/0101/"
// })
// `path` is already the full absolute Library URL by the time it gets here —
// index.html builds it that way, this file never needs to know the student's
// specific book, only how to fetch whatever absolute URL it's given.
// We fetch the book's entry page now so it's available offline immediately,
// even before the student opens it. If the book later references its own
// images/CSS/JS, those get cached automatically too (see fetch handler below)
// the first time the student actually opens the book while online.
self.addEventListener("message", (event) => {
  const msg = event.data || {};
  if (msg.type === "CACHE_BOOK" && msg.path) {
    event.waitUntil(cacheBook(msg.bookId, msg.path));
  }
  if (msg.type === "REMOVE_BOOK" && msg.bookId) {
    event.waitUntil(caches.delete(bookCacheName(msg.bookId)));
  }
});

function bookCacheName(bookId) {
  return "book-" + bookId.replace(/\//g, "_");
}

async function cacheBook(bookId, path) {
  const cache = await caches.open(bookCacheName(bookId));
  try {
    const res = await fetch(path + "index.html");
    if (res.ok) await cache.put(path + "index.html", res.clone());
  } catch (e) {
    // offline already, or path wrong — nothing more we can do right now
  }
}

// ---- Runtime caching for book content ----
// Cache-first for anything under a book's own path once it's been fetched
// once; this opportunistically picks up a book's images/CSS/JS as the
// student actually reads it, without needing a hand-maintained file list.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const isOurs = url.origin === self.location.origin;
  const isLibrary = url.origin === LIBRARY_ORIGIN;
  if (!isOurs && !isLibrary) return; // not our app shell and not the Library repo — ignore

  const isBookAsset = /\/[^/]+\/[0-9]{4}\//.test(url.pathname); // .../<section>/<course_number>/...

  if (isBookAsset) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const networkFetch = fetch(event.request)
          .then((res) => {
            if (res.ok) {
              const sectionMatch = url.pathname.match(/\/([^/]+\/[0-9]{4})\//);
              const bookId = sectionMatch ? sectionMatch[1] : "misc";
              caches.open(bookCacheName(bookId)).then((cache) => cache.put(event.request, res.clone()));
            }
            return res;
          })
          .catch(() => cached); // offline -> fall back to cache
        return cached || networkFetch;
      })
    );
    return;
  }

  // App shell / everything else: cache-first, falling back to network
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
