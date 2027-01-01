/* ============================================================
   sw.js - the card pictures kept on this device, and the app itself

   A service worker for the art the table shows: Scryfall's card images,
   the card back and the mana symbols. The first time a picture is wanted
   it is fetched (with CORS, so what is kept is a real, readable picture
   and not an opaque blob the browser counts at many times its size) and
   kept in Cache Storage; after that it comes from the device.

   And the app's page, so a home-screen app opens with no connection:
   always asked of the network first, so an update arrives as it always
   has, and the copy kept here only when the network cannot answer or
   takes too long. The files the page loads from assets/ are named for
   what is in them, so one kept here is never out of date: it is used as
   it is, and only a file new to this build is downloaded. Those the kept
   page (and the one before it) no longer name go. The table's few recorded
   sounds (frames/snd-*.mp3, asked for by a hash of what is in them) are
   kept the same way, so a game opened with no connection still has them;
   so are the playmats' pictures (frames/mat-*.webp), each from the first
   time it is seen.
   Nothing else passes through here: not Scryfall's card data, not
   anything sent.

   One address is made up here and kept nowhere: gallery-video/<a number>, a
   video of the owner's personal gallery (src/17e-gallery/40-reading.js). The
   page that shows it has the video unscrambled a part at a time; the worker
   asks that page for the part the browser wants and hands it on. It learns no
   key and no file, and never keeps such a byte.

   Pictures are kept in "generations" of about 24 MB, at most eight of
   them and never more than a fifth of what the browser allows. When the
   newest is full a new one is started; when there are too many, the
   oldest goes, whole. A picture found in an old generation is moved to
   the newest, so the ones still in use stay. The card back and the
   symbols are kept apart and never go.

   A bad answer is never kept and never made up: anything but a whole,
   readable picture is passed through as it came, so the page's own
   fallbacks (the card drawn in text) still happen.

   Loaded in Node by tools/swtest.js for its rules; the listeners only go
   on inside a service worker. Bump VERSION on any change of behaviour,
   and NS (v1 -> v2) to throw away everything kept so far.
   ============================================================ */
'use strict';

const VERSION = 9;
const PREFIX = 'mtg-table-art-';                 // every cache this app has ever owned
const NS = PREFIX + 'v1-';
const PINNED = NS + 'pinned';
const META = NS + 'meta';
const GEN = NS + 'g';
const APP = NS + 'app';                          // the app's page, kept for opening offline
/* "Turned off on this device": made by the page, and outside PREFIX so
   neither the page's sweep nor the worker's own removes it. A worker the
   browser starts again for a page it still controls finds it and keeps
   nothing more. */
const OFF = 'mtg-table-sw-off';
const GEN_BYTES = 24e6, GEN_MAX_N = 600, MAX_GENS = 8, QUOTA_SHARE = 0.2, LOOKUP_MS = 1500;
// a failure slower than this was the connection, not a cached copy without its CORS headers
const SLOW_MS = 3000;
// how long the app's page waits on the network before opening the copy kept here
const PAGE_MS = 4000;
const HOSTS = new Set(['cards.scryfall.io', 'backs.scryfall.io', 'svgs.scryfall.io']);
/* These two send CORS headers only to a request that carries an Origin,
   so a picture the page loaded first (no Origin) can sit in the HTTP
   cache without them for a year: ask them past that cache. */
const RELOAD_HOSTS = new Set(['backs.scryfall.io', 'svgs.scryfall.io']);
// the sizes the table uses; never the large PNGs
const CARD_PATH = /^\/(small|normal|large|art_crop|border_crop)\//;
// kept from the start and never trimmed: the back of every card, and every symbol symbols.css or a pip (MANA.realSymbol) draws
const CARD_BACK = 'https://backs.scryfall.io/large/0/a/0aeebaf5-8c7d-4636-9e82-8c27447861f7.jpg';
const SYMBOLS = ['T', 'Q', 'C'].concat(Array.from({ length: 21 }, (_, i) => String(i)), ['X', 'Y', 'Z'],
  ['WU', 'WB', 'UB', 'UR', 'BR', 'BG', 'RG', 'RW', 'GW', 'GU'], ['2W', '2U', '2B', '2R', '2G'], ['WP', 'UP', 'BP', 'RP', 'GP'], ['E', 'S', 'CHAOS']);
const PINNED_URLS = [CARD_BACK].concat(SYMBOLS.map(s => 'https://svgs.scryfall.io/card-symbols/' + s + '.svg'));

/** Whether a request is a card picture this worker keeps: a plain GET of one of the three image hosts. */
function shouldHandle(url, method, mode, hasRange) {
  if (method !== 'GET' || mode === 'navigate' || hasRange) return false;
  let u;
  try { u = new URL(url); } catch (e) { return false; }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) return false;
  if (u.hostname === 'cards.scryfall.io' && !CARD_PATH.test(u.pathname)) return false;
  return true;
}

/** Whether a request is the app's page itself: a page load of the worker's own folder, or of index.html in it. */
function isAppPage(url, method, mode, scope) {
  if (method !== 'GET' || mode !== 'navigate') return false;
  let u, s;
  try { u = new URL(url); s = new URL(scope); } catch (e) { return false; }
  return u.origin === s.origin && (u.pathname === s.pathname || u.pathname === s.pathname + 'index.html');
}

/** Whether a request is for the privacy policy beside the page (privacy.html): kept, so it opens without a connection too. */
function isPrivacyPage(url, method, scope) {
  if (method !== 'GET') return false;
  let u, s;
  try { u = new URL(url); s = new URL(scope); } catch (e) { return false; }
  return u.origin === s.origin && u.pathname === s.pathname + 'privacy.html';
}

// a file of the app, named for what is in it: assets/06-rules.1a2b3c4d.js
const ASSET_NAME = /^[\w.-]+\.[0-9a-f]{8}\.(js|css)$/;

/** Whether a request is one of the app's own files in assets/ beside the page. */
function isAppAsset(url, method, scope) {
  if (method !== 'GET') return false;
  let u, s;
  try { u = new URL(url); s = new URL(scope); } catch (e) { return false; }
  if (u.origin !== s.origin || !u.pathname.startsWith(s.pathname + 'assets/')) return false;
  return ASSET_NAME.test(u.pathname.slice(s.pathname.length + 'assets/'.length));
}

// a recorded sound of the table's, asked for by a hash of the file: frames/snd-slide-1.mp3?v=1a2b3c4d (src/01-audio.js)
const SOUND_NAME = /^snd-[\w-]+\.mp3$/;

/** Whether a request is one of the table's recorded sounds beside the page, named with its version (so a copy kept is never out of date). */
function isAppSound(url, method, scope) {
  if (method !== 'GET') return false;
  let u, s;
  try { u = new URL(url); s = new URL(scope); } catch (e) { return false; }
  if (u.origin !== s.origin || !u.pathname.startsWith(s.pathname + 'frames/')) return false;
  return SOUND_NAME.test(u.pathname.slice(s.pathname.length + 'frames/'.length)) && /^\?v=[0-9a-f]{8}$/.test(u.search);
}

// a playmat's picture, or the moving part of one, asked for the same way: frames/mat-tide.webp?v=1a2b3c4d (src/10b4-playmats.js)
const MAT_NAME = /^mat-[\w-]+\.webp$/;

/** Whether a request is one of the playmats' pictures beside the page, named with its version as a sound is. */
function isAppMat(url, method, scope) {
  if (method !== 'GET') return false;
  let u, s;
  try { u = new URL(url); s = new URL(scope); } catch (e) { return false; }
  if (u.origin !== s.origin || !u.pathname.startsWith(s.pathname + 'frames/')) return false;
  return MAT_NAME.test(u.pathname.slice(s.pathname.length + 'frames/'.length)) && /^\?v=[0-9a-f]{8}$/.test(u.search);
}

/** Whether a request is a video of the personal gallery's, wanted by a <video> of a page of ours; never a page to be opened. */
function isGalleryVideo(url, method, mode, scope) {
  if (method !== 'GET' || mode === 'navigate') return false;
  let u, s;
  try { u = new URL(url); s = new URL(scope); } catch (e) { return false; }
  return u.origin === s.origin && !u.search && u.pathname.startsWith(s.pathname) && /^gallery-video\/[0-9a-f]{32}$/.test(u.pathname.slice(s.pathname.length));
}

/** The addresses of the files a page loads from assets/, read from its HTML. */
function assetsIn(html, base) {
  const out = [];
  for (const m of String(html || '').matchAll(/\b(?:src|href)="(assets\/[^"?#]+)"/g)) {
    try { out.push(new URL(m[1], base).href); } catch (e) { /* not an address */ }
  }
  return out;
}

/** Of the app's open windows, the one a tapped notification brings forward: one already in view, else the last one
    used, else any of the worker's own pages; null when none is open (the app is opened anew). */
function pickClient(list, scope) {
  const mine = (list || []).filter(c => c && typeof c.url === 'string' && (!scope || c.url.startsWith(scope)));
  return mine.find(c => c.visibilityState === 'visible') || mine.find(c => c.focused) || mine[mine.length - 1] || null;
}

if (typeof module === 'object' && module.exports) module.exports = { pickClient, shouldHandle, isAppPage, isPrivacyPage, isAppAsset, isAppSound, isAppMat, isGalleryVideo, assetsIn, PINNED_URLS, CARD_BACK, NS, PREFIX, OFF, APP, VERSION };

if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  let st = null;                    // { gens: [names, oldest first], meta: { name: { n, bytes, approx } }, maxGens }
  let loading = null;
  let epoch = 0;                    // bumped by Clear and retire: writes for requests begun before it are dropped
  let chain = Promise.resolve();    // every write, one at a time
  let dirty = false;
  let retired = false;              // told to stand down, or found OFF: the page has turned it off
  let offP = null;
  /** Whether the page has turned it off, read once per start of the worker. */
  const isOff = () => (retired ? Promise.resolve(true)
    : offP || (offP = caches.has(OFF).then((v) => { if (v) retired = true; return v; }, () => false)));
  const inflight = new Map();       // url -> the one fetch of it under way, until what it brought is kept

  const mk = (blob, type) => new Response(blob, { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(blob.size) } });
  const metaKey = () => self.registration.scope + '__art-meta';
  const within = (p, ms) => Promise.race([p.catch(() => null), new Promise(r => setTimeout(() => r(null), ms))]);
  /** A write, after the ones before it; the event is kept alive until it is done. */
  const queue = (event, fn) => {
    const p = chain = chain.then(fn).catch(() => {});
    try { if (event && event.waitUntil) event.waitUntil(p); } catch (e) { /* the event is over: it runs anyway */ }
    return p;
  };
  /** A generation's name: its time of birth, so names sort oldest first and never repeat after a Clear. */
  let lastBorn = 0;
  const newGenName = () => {
    lastBorn = Math.max(Date.now(), lastBorn + 1);
    return GEN + lastBorn.toString(36).padStart(10, '0');
  };

  async function init() {
    if (st) return st;
    if (!loading) {
      const p = loading = (async () => {
        const names = (await caches.keys()).filter(n => n.startsWith(GEN)).sort();
        let saved = {};
        try {
          const r = await caches.match(metaKey(), { cacheName: META });
          if (r) saved = await r.json();
        } catch (e) { saved = {}; }
        const meta = {};
        for (const n of names) {
          if (saved && saved[n]) { meta[n] = saved[n]; continue; }
          // a generation the record does not know: counted, its size guessed
          let k = 0;
          try { if (await caches.has(n)) k = (await (await caches.open(n)).keys()).length; } catch (e) { k = 0; }
          meta[n] = { n: k, bytes: k * 100e3, approx: true };
        }
        let maxGens = MAX_GENS;
        try {
          if (self.navigator && navigator.storage && navigator.storage.estimate) {
            const q = (await navigator.storage.estimate()).quota;
            if (q) maxGens = Math.max(2, Math.min(MAX_GENS, Math.floor(q * QUOTA_SHARE / GEN_BYTES)));
          }
        } catch (e) { maxGens = MAX_GENS; }
        // a Clear or retire reset everything while this was reading: what it read is gone
        if (loading !== p) return st || init();
        st = { gens: names, meta, maxGens };
        return st;
      })();
      p.catch(() => { if (loading === p) loading = null; });
    }
    return loading;
  }

  async function lookup(url) {
    const s = await init();
    const names = [PINNED].concat(s.gens.slice().reverse());
    // the first cache to have it answers; every one saying no is a miss
    return new Promise((resolve) => {
      let left = names.length;
      for (const n of names) {
        caches.match(url, { cacheName: n, ignoreVary: true }).then(r => r, () => null).then((r) => {
          if (r) resolve({ res: r, name: n });
          else if (--left === 0) resolve(null);
        });
      }
    });
  }

  /**
   * A picture from Scryfall, asked for with CORS. A whole, readable image
   * comes back as { blob, type }; anything else that came back is handed
   * on as { res }, to answer the page with as it is; a body cut short is
   * null. A failure to connect is thrown, marked slow when the connection
   * hung or there is none, so nobody tries again.
   */
  async function fetchArt(url) {
    const host = new URL(url).hostname;
    const opts = (cache) => ({ mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache });
    const t0 = Date.now();
    const slow = (e) => {
      const yes = Date.now() - t0 > SLOW_MS || (self.navigator && navigator.onLine === false);
      if (yes && e && typeof e === 'object') { try { e.slow = true; } catch (x) { /* frozen */ } }
      return yes;
    };
    let res;
    try { res = await fetch(url, opts(RELOAD_HOSTS.has(host) ? 'reload' : 'default')); }
    catch (e) {
      if (RELOAD_HOSTS.has(host) || slow(e)) throw e;
      // an HTTP-cache copy without its CORS headers fails the check at once: once more, from the server
      try { res = await fetch(url, opts('reload')); } catch (e2) { slow(e2); throw e2; }
    }
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (res.status !== 200 || res.redirected || res.type !== 'cors' || !/^image\//.test(type)) return { res };
    const blob = await res.blob();
    const len = parseInt(res.headers.get('content-length') || '', 10);
    // empty, or shorter than it said (a compressed SVG may be longer than its header, never shorter)
    if (!blob.size || (Number.isFinite(len) && blob.size < len)) return null;
    return { blob, type };
  }

  async function dropOldest(s) {
    const name = s.gens.shift();
    if (!name) return;
    delete s.meta[name];
    dirty = true;
    await caches.delete(name).catch(() => {});
  }

  /** Keep a picture in the newest generation, starting one when it is full and letting the oldest go. */
  async function store(url, blob, type, ep) {
    const s = await init();
    if (retired || ep !== epoch) return false;
    let cur = s.gens[s.gens.length - 1];
    const m = cur && s.meta[cur];
    if (!cur || !m || m.bytes >= GEN_BYTES || m.n >= GEN_MAX_N) {
      cur = newGenName();
      s.gens.push(cur);
      s.meta[cur] = { n: 0, bytes: 0 };
    }
    let prev = null;
    try {
      const c = await caches.open(cur);
      prev = await c.match(url, { ignoreVary: true }).catch(() => null);
      await c.put(url, mk(blob, type));
    } catch (e) {
      // full up: the oldest goes, and this one is simply not kept
      if (e && e.name === 'QuotaExceededError') await dropOldest(s);
      return false;
    }
    // written over a copy already there: counted once
    const prevSize = prev ? (parseInt(prev.headers.get('content-length') || '', 10) || 0) : 0;
    const mm = s.meta[cur];
    if (mm) { if (!prev) mm.n++; mm.bytes = Math.max(0, mm.bytes + blob.size - prevSize); }
    dirty = true;
    while (s.gens.length > s.maxGens) await dropOldest(s);
    return true;
  }

  /** The card back or a symbol, kept apart for good (one that failed at install, as soon as it is seen). */
  async function pin(url, blob, type, ep) {
    if (retired || ep !== epoch) return false;
    await (await caches.open(PINNED)).put(url, mk(blob, type));
    return true;
  }

  /** A picture still in use, found in an old generation: moved to the newest. */
  async function promote(url, res, from, ep) {
    const s = await init();
    if (retired || ep !== epoch || !s.gens.includes(from)) return;
    let old;
    try {
      old = await caches.open(from);
      if (!(await old.match(url, { ignoreVary: true }))) return;   // an earlier promote moved it
    } catch (e) { return; }
    let blob;
    try { blob = await res.blob(); } catch (e) { return; }
    const type = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!(await store(url, blob, type, ep))) return;   // not written: it stays where it was
    // the old generation may have gone to make room for it
    if (!s.gens.includes(from)) return;
    try {
      if (await old.delete(url, { ignoreVary: true })) {
        const m = s.meta[from];
        if (m) { m.n = Math.max(0, m.n - 1); m.bytes = Math.max(0, m.bytes - blob.size); }
        dirty = true;
      }
    } catch (e) { /* stays where it was */ }
  }

  /** The record of what each generation holds, written when it has changed. */
  async function flushMeta() {
    if (retired || !dirty || !st) return;
    dirty = false;
    try {
      await (await caches.open(META)).put(metaKey(), new Response(JSON.stringify(st.meta), { headers: { 'Content-Type': 'application/json' } }));
    } catch (e) { dirty = true; }
  }

  async function forget(url) {
    const s = await init();
    for (const n of [PINNED].concat(s.gens)) {
      try {
        if (!(await caches.has(n))) continue;
        if (await (await caches.open(n)).delete(url, { ignoreVary: true })) {
          const m = s.meta[n];
          if (m) { m.n = Math.max(0, m.n - 1); m.bytes = Math.max(0, m.bytes - 100e3); m.approx = true; }
          dirty = true;
        }
      } catch (e) { /* nothing to forget there */ }
    }
  }

  async function clearAll() {
    const names = (await caches.keys()).filter(n => n.startsWith(GEN) || n === META);
    await Promise.all(names.map(n => caches.delete(n).catch(() => {})));
    st = { gens: [], meta: {}, maxGens: st ? st.maxGens : MAX_GENS };
    loading = null;
    dirty = false;
  }

  async function serve(event) {
    const req = event.request, url = req.url;
    const ep = epoch;                                  // a Clear or retire from here on drops this one's write
    // a slow lookup is not given up on: when the network cannot answer, a copy found late still can
    const look = lookup(url).catch(() => null);
    const hit = await within(look, LOOKUP_MS);
    if (hit) {
      const i = st ? st.gens.indexOf(hit.name) : -1;
      if (hit.name !== PINNED && i >= 0 && i < st.gens.length - 2) {
        const copy = hit.res.clone();
        queue(event, () => promote(url, copy, hit.name, ep));
        queue(event, flushMeta);
      }
      return hit.res;
    }
    let p = inflight.get(url), leader = false;
    if (!p) { leader = true; p = fetchArt(url); inflight.set(url, p); }
    const done = () => { if (inflight.get(url) === p) inflight.delete(url); };
    let got;
    try { got = await p; } catch (e) {
      if (leader) done();
      const late = await look;
      if (late) return late.res;
      throw e;
    }
    if (got && got.blob) {
      // the fetch stays in hand until it is kept, so a request in between does not fetch it again
      if (leader) {
        if (PINNED_URLS.includes(url)) queue(event, () => pin(url, got.blob, got.type, ep)).then(done);
        else { queue(event, () => store(url, got.blob, got.type, ep)).then(done); queue(event, flushMeta); }
      }
      return mk(got.blob, got.type);
    }
    if (leader) done();
    // cut short, or Scryfall said no: a copy found late is better
    const late = await look;
    if (late) return late.res;
    // what Scryfall said, as it said it, to the one that asked; anyone else asks again
    if (leader && got && got.res) return got.res;
    return fetch(req);
  }

  /* ---- the app's page ---- */
  // one copy, by the folder's address: "/" and "/index.html", with or without ?sw, are the same page
  const pageKey = () => self.registration.scope;
  const goodPage = (res) => !!res && res.ok && res.type === 'basic' && !res.redirected && /text\/html/i.test(res.headers.get('content-type') || '');
  /**
   * Keep a page, and of the files kept from assets/ only those it or the
   * page it replaces names: a page the network was too slow to bring may
   * still be opened from the older copy. Resolves to the files it names.
   */
  async function keepPage(res) {
    if (retired || !goodPage(res)) return [];
    const c = await caches.open(APP);
    let html = '', before = '';
    try { html = await res.clone().text(); } catch (e) { html = ''; }
    try { const old = await c.match(pageKey()); if (old) before = await old.text(); } catch (e) { before = ''; }
    await c.put(pageKey(), res);
    const wanted = assetsIn(html, pageKey());
    // a page that names none (cut short, or something else at that address) prunes nothing
    if (!wanted.length) return wanted;
    const keep = new Set(wanted.concat(assetsIn(before, pageKey())));
    for (const req of await c.keys()) {
      if (isAppAsset(req.url, 'GET', self.registration.scope) && !keep.has(req.url)) await c.delete(req).catch(() => {});
    }
    return wanted;
  }
  const goodAsset = (res) => !!res && res.ok && res.type === 'basic' && !res.redirected;
  /** One of the app's files: the copy kept here, which is never out of date; otherwise the network's, kept. */
  async function serveAsset(event) {
    const req = event.request;
    const key = req.url.split(/[?#]/)[0];
    const kept = await caches.match(key, { cacheName: APP }).catch(() => null);
    if (kept) return kept;
    const res = await fetch(req);
    if (goodAsset(res) && !retired) {
      const copy = res.clone();
      queue(event, async () => { if (!retired) await (await caches.open(APP)).put(key, copy); });
    }
    return res;
  }
  /** One of the table's recorded sounds, or a playmat's picture: the copy kept here under this version; otherwise the network's, kept in place of any older version of it. */
  async function serveVersioned(event) {
    const req = event.request;
    const key = req.url.split('#')[0];
    const kept = await caches.match(key, { cacheName: APP }).catch(() => null);
    if (kept) return kept;
    const res = await fetch(req);
    if (goodAsset(res) && !retired) {
      const copy = res.clone();
      queue(event, async () => {
        if (retired) return;
        const c = await caches.open(APP);
        const path = key.split('?')[0];
        for (const old of await c.keys()) if (old.url.split('?')[0] === path && old.url !== key) await c.delete(old).catch(() => {});
        await c.put(key, copy);
      });
    }
    return res;
  }
  /**
   * The network first, so an update is never held back; the copy kept here
   * when there is no connection or it has not answered in PAGE_MS (the
   * network still finishes behind it, and its page is kept for next time);
   * with nothing kept, the network however long it takes.
   */
  async function servePage(event) {
    const req = event.request;
    const net = fetch(req, { cache: 'no-cache' }).then((res) => {
      if (goodPage(res)) { const copy = res.clone(); queue(event, () => keepPage(copy)); }
      return res;
    });
    const first = await Promise.race([
      net.then((r) => ({ r }), () => ({ failed: true })),
      new Promise((r) => setTimeout(() => r({ slow: true }), PAGE_MS)),
    ]);
    if (first.r) return first.r;
    const kept = await caches.match(pageKey(), { cacheName: APP }).catch(() => null);
    if (kept) return kept;
    return net;
  }
  /** The page as installed, and the files it loads, so the first launch without a connection already has them. */
  async function precachePage() {
    try {
      const files = await keepPage(await fetch(pageKey(), { credentials: 'same-origin' }));
      const c = await caches.open(APP);
      // the page has just loaded these, so they mostly come from the browser's own cache
      await Promise.allSettled(files.map(async (u) => {
        if (await c.match(u)) return;
        const res = await fetch(u, { credentials: 'same-origin' });
        if (goodAsset(res) && !retired) await c.put(u, res);
      }));
    } catch (e) { /* the next page load keeps it */ }
  }

  /* ---- the privacy policy ---- */
  const privacyKey = () => self.registration.scope + 'privacy.html';
  /** The network's copy when it answers (and kept), else the copy kept. */
  async function servePrivacy(event) {
    try {
      const res = await fetch(privacyKey(), { cache: 'no-cache', credentials: 'same-origin' });
      if (goodPage(res)) { const copy = res.clone(); queue(event, async () => { if (!retired) await (await caches.open(APP)).put(privacyKey(), copy); }); return res; }
      const kept = await caches.match(privacyKey(), { cacheName: APP }).catch(() => null);
      return kept || res;
    } catch (e) {
      const kept = await caches.match(privacyKey(), { cacheName: APP }).catch(() => null);
      if (kept) return kept;
      throw e;
    }
  }
  async function precachePrivacy() {
    try { const res = await fetch(privacyKey(), { credentials: 'same-origin' }); if (goodPage(res) && !retired) await (await caches.open(APP)).put(privacyKey(), res); } catch (e) { /* the first visit keeps it */ }
  }

  /* ---- a video of the personal gallery's ---- */
  const ASK_MS = 30000;
  /** Ask one page for it: its first answer { status, headers } and the line to it, or null: it isn't that page's, or it doesn't answer. */
  const askPage = (client, name, range) => new Promise((res) => {
    const ch = new MessageChannel(), t = setTimeout(() => { ch.port1.close(); res(null); }, ASK_MS);
    ch.port1.onmessage = (e) => { clearTimeout(t); const d = e.data || {}; if (d.status) res({ d, port: ch.port1 }); else { ch.port1.close(); res(null); } };
    client.postMessage({ type: 'gallery-video', name, range }, [ch.port2]);
  });
  async function serveGalleryVideo(event) {
    const req = event.request, name = new URL(req.url).pathname.split('/').pop(), none = () => new Response('', { status: 404, headers: { 'cache-control': 'no-store' } });
    // (the page that asks is the page that has it: no other is told of it, but where the browser doesn't say which asked)
    const one = event.clientId ? await self.clients.get(event.clientId) : null, list = one ? [one] : event.clientId ? [] : await self.clients.matchAll({ type: 'window' });
    // (the first that has it: a page without the gallery never answers, and must not be waited for)
    const got = await new Promise((res) => {
      let left = list.length, had = false;
      if (!left) res(null);
      for (const c of list) askPage(c, name, req.headers.get('range') || '').then((v) => { left--; if (v && had) { v.port.postMessage('stop'); v.port.close(); } else if (v) { had = true; res(v); } else if (!left && !had) res(null); });
    });
    if (!got) return none();
    const { d, port } = got, type = /^video\/(mp4|webm)$/.test((d.headers || {})['content-type']) ? d.headers['content-type'] : 'application/octet-stream';
    const headers = new Headers({ 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'" });
    for (const k of ['content-length', 'content-range', 'accept-ranges']) if (d.headers[k]) headers.set(k, d.headers[k]);
    if (![200, 206].includes(d.status)) { port.close(); return new Response('', { status: d.status === 416 ? 416 : 404, headers }); }
    // (a piece asked for when there is room for it: a video held still fetches nothing more)
    let next = null;
    port.onmessage = (e) => { const n = next; next = null; if (n) n(e.data || {}); };
    const body = new ReadableStream({
      async pull(c) {
        const v = await new Promise((r) => { next = r; port.postMessage('more'); });
        if (v.b) c.enqueue(v.b); else { port.close(); if (v.end) c.close(); else c.error(new Error('gallery')); }
      },
      cancel() { port.postMessage('stop'); port.close(); if (next) next({ end: true }); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: d.status, headers });
  }

  async function precachePinned() {
    const c = await caches.open(PINNED);
    await Promise.allSettled(PINNED_URLS.map(async (u) => {
      if (await c.match(u, { ignoreVary: true })) return;
      const got = await fetchArt(u);
      if (got && got.blob) await c.put(u, mk(got.blob, got.type));
    }));
  }

  self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(Promise.all([precachePinned().catch(() => {}), precachePage(), precachePrivacy()]));
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(Promise.all([
      self.clients.claim(),
      // caches of an older layout (NS bumped): gone; anything not ours: left alone
      caches.keys().then(names => Promise.all(names.filter(n => n.startsWith(PREFIX) && !n.startsWith(NS))
        .map(n => caches.delete(n).catch(() => {})))),
    ]));
  });

  self.addEventListener('fetch', (event) => {
    const r = event.request;
    if (retired) return;
    if (isAppPage(r.url, r.method, r.mode, self.registration.scope)) {
      event.respondWith(isOff().then(off => (off ? fetch(r) : servePage(event))).catch(() => fetch(r)));
      return;
    }
    if (isPrivacyPage(r.url, r.method, self.registration.scope)) {
      event.respondWith(isOff().then(off => (off ? fetch(r) : servePrivacy(event))).catch(() => fetch(r)));
      return;
    }
    if (isAppAsset(r.url, r.method, self.registration.scope)) {
      event.respondWith(isOff().then(off => (off ? fetch(r) : serveAsset(event))).catch(() => fetch(r)));
      return;
    }
    if (!r.headers.has('range') && (isAppSound(r.url, r.method, self.registration.scope) || isAppMat(r.url, r.method, self.registration.scope))) {
      event.respondWith(isOff().then(off => (off ? fetch(r) : serveVersioned(event))).catch(() => fetch(r)));
      return;
    }
    if (isGalleryVideo(r.url, r.method, r.mode, self.registration.scope)) {
      event.respondWith(isOff().then(off => (off ? Response.error() : serveGalleryVideo(event))).catch(() => Response.error()));
      return;
    }
    if (!shouldHandle(r.url, r.method, r.mode, r.headers.has('range'))) return;
    // anything going wrong in here: the plain network, exactly as without the worker; but a
    // connection that hung, or none at all, has had its one try, so the page's fallback comes at once
    event.respondWith(isOff().then(off => (off ? fetch(r) : serve(event)))
      .catch((e) => ((e && e.slow) ? Response.error() : fetch(r))));
  });

  /* A notification the page raised through this worker (src/10m-alerts.js: an online game waiting on you, a friend's
     message): tapped, it brings the app's window forward, or opens the app if it was closed. */
  self.addEventListener('notificationclick', (event) => {
    try { event.notification.close(); } catch (e) { /* gone already */ }
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const c = pickClient(list, self.registration.scope);
      if (c && c.focus) return c.focus().catch(() => null);
      return self.clients.openWindow ? self.clients.openWindow(self.registration.scope) : null;
    }).catch(() => null));
  });

  self.addEventListener('message', (event) => {
    const d = event.data || {};
    const port = event.ports && event.ports[0];
    const reply = (v) => { try { if (port) port.postMessage(v); } catch (e) { /* nobody listening */ } };
    const work = (async () => {
      if (d.type === 'stats') {
        const s = await init();
        let n = 0, bytes = 0, approx = false;
        for (const g of s.gens) { const m = s.meta[g] || {}; n += m.n || 0; bytes += m.bytes || 0; approx = approx || !!m.approx; }
        reply({ v: VERSION, n, bytes, approx, maxBytes: s.maxGens * GEN_BYTES });
      } else if (d.type === 'retire') {
        /* Turned off: unregistering leaves a worker in charge of the pages
           already open, and it would go on keeping pictures. It stops, and
           everything it kept goes, after any write already under way. */
        retired = true;
        epoch++;
        inflight.clear();
        await (chain = chain.then(async () => {
          const names = (await caches.keys()).filter(n => n.startsWith(PREFIX));
          await Promise.all(names.map(n => caches.delete(n).catch(() => {})));
          st = null; loading = null; dirty = false;
        }).catch(() => {}));
        reply({ ok: true });
      } else if (d.type === 'clear') {
        epoch++;
        inflight.clear();
        await (chain = chain.then(clearAll).catch(() => {}));
        reply({ ok: true });
      } else if (d.type === 'forget' && typeof d.url === 'string' && shouldHandle(d.url, 'GET', 'no-cors', false)) {
        /* A picture that would not show. That may have been the network's
           doing and not the kept copy's, so the copy goes only for a whole
           new one, or when Scryfall says the picture is gone; offline, or
           with Scryfall having trouble, it stays. */
        const ep = epoch;
        if (!retired && await lookup(d.url).catch(() => null)) {
          let got = null;
          try { got = await fetchArt(d.url); } catch (e) { got = null; }
          const gone = !!(got && got.res && (got.res.status === 404 || got.res.status === 410));
          if ((got && got.blob) || gone) {
            await (chain = chain.then(async () => {
              if (retired || ep !== epoch) return;
              await forget(d.url);
              if (got && got.blob) {
                if (PINNED_URLS.includes(d.url)) await pin(d.url, got.blob, got.type, ep);
                else await store(d.url, got.blob, got.type, ep);
              }
            }).then(flushMeta).catch(() => {}));
          }
        }
        reply({ ok: true });
      } else reply(null);
    })().catch(() => reply(null));
    try { event.waitUntil(work); } catch (e) { /* replied anyway */ }
  });
}
