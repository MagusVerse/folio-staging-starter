// The starter's offline worker (FOLIO-17 section C, piece B, 2026-12-02; design/plans/hosting-google.md section 1;
// arch/build-run-release.md, *The starter page*). It lives on the starter's own origin, and it alone serves the app: a
// release is fetched from the code origin, checked whole (check.js: the owner's signature, what it is for, its number,
// its expiry, every file's BLAKE2b) and only then kept, in this origin's Cache Storage; the app's pages, scripts,
// WebAssembly and workers are answered from what was kept and checked, and a path the release does not list is answered
// with nothing. What it serves is checked; the starter itself (this file, check.js, config.js) is trusted as GitHub Pages
// serves it - watched by the code alarm, not checked by a signature on the device.
//   - The highest release this device has run is kept (IndexedDB), never lowered, and never gone back on; a record that
//     cannot be read stops the start rather than counting as a device that never ran one.
//   - At every start the kept release is checked again - its signed manifest and every kept file - so a copy changed
//     after it was checked is never served.
//   - A new release that fails its check, or a code origin that cannot be reached, leaves the last good release running
//     while it has not expired; after 7 days without a check that reached the code origin the starter says so first
//     (the owner, 2026-12-02); with none good, nothing starts.
//   - Each opening of the app looks for a newer release in the background, for the next opening.
//   - It keeps no personal data: release files, the starter's own files and release numbers alone.
'use strict';
importScripts('check.js', 'config.js');

const CFG = self.MV_CONFIG;
const APP = '/app/';
const DB = 'mv-starter', STORE = 'state';
const SHELL = 'mv-starter-shell';
const SHELL_FILES = ['/', '/index.html', '/starter.js', '/starter.css', '/config.js', '/check.js', '/checker.wasm', '/worker.js'];
const QUIET_DAYS = 7;
const appURL = rel => new URL(APP + rel, self.location.origin).href;   // a kept file's one address
const TYPES = {html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png',
  jpg: 'image/jpeg', ico: 'image/x-icon', woff2: 'font/woff2', txt: 'text/plain; charset=utf-8', webmanifest: 'application/manifest+json',
  map: 'application/json'};
// The app's pages' policy where the release brings none of its own; a worker's script gets the app's workers' policy,
// and a file reader's worker the locked one (no network, nothing but itself: VC-02, Z4), as the local server gives them.
// The page's policy names the app's one Trusted Types policy, as the local server's does (FOLIO-17 item 1, part 7), and the
// picture reader's worker gets its own: its engine compiles, and it reads its language data from this origin alone
// (OCR_CSP; the owner's named exception to Z4's no network, 2026-12-10). A test holds these equal to the local server's.
const APP_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; " +
  "connect-src 'self' " + (CFG && CFG.api || '') + "; worker-src 'self'; object-src 'none'; base-uri 'none'; " +
  "form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types magusfolio";
const WORKER_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' " + (CFG && CFG.api || '') + "; object-src 'none'";
const READER_CSP = "default-src 'none'; script-src 'self'";
const OCR_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
const isReader = rel => rel.startsWith('workers/') || /pdf\.worker(\.min)?\.m?js$/.test(rel);
const isOcr = rel => /^vendor\/fetched\/tesseract\.js\/[^/]+\/worker\.min\.js$/.test(rel);

class Unreadable extends Error {}

function db() {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
// The device's record; a failure to read it is Unreadable, never "nothing yet".
async function stateGet() {
  try {
    const d = await db();
    return await new Promise((ok, no) => { const r = d.transaction(STORE).objectStore(STORE).get('now'); r.onsuccess = () => ok(r.result || null); r.onerror = () => no(r.error); });
  } catch (e) { throw new Unreadable(String(e && e.message || e)); }
}
// Written in one transaction that never lowers the highest release run.
async function statePut(v) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction(STORE, 'readwrite'), s = t.objectStore(STORE), r = s.get('now');
    r.onsuccess = () => { const was = r.result; s.put(Object.assign({}, v, {highest: Math.max(v.highest || 0, was && was.highest || 0)}), 'now'); };
    t.oncomplete = () => ok();
    t.onerror = () => no(t.error);
    t.onabort = () => no(t.error || new Error('the record was not written'));
  });
}

let checkerP = null;
function theChecker() {
  if (!checkerP) checkerP = fetch('checker.wasm', {cache: 'no-store'}).then(r => r.arrayBuffer()).then(b => MVCheck.checker(new Uint8Array(b)))
    .catch(e => { checkerP = null; throw e; });
  return checkerP;
}
const fromCode = path => fetch(CFG.code + path, {cache: 'no-store', credentials: 'omit', redirect: 'error', mode: 'cors', referrerPolicy: 'no-referrer'});
// Plan code (2.18, the owner's yes of 2026-12-11): the files the signed list marks `gated` are never on the code origin.
// Each is asked of the accounts API when the page asks for it, with the account's own cookie, checked against the signed
// list like every other file, and never kept on the device: a sign-out or a change of plan leaves none behind.
const fromApi = (n, rel) => fetch(CFG.api + '/api/account/plan-code/' + n + '/' + rel, {cache: 'no-store', credentials: 'include',
  redirect: 'error', mode: 'cors', referrerPolicy: 'no-referrer'});
const releaseInfo = new Map();          // release -> {files, gated, headers}: what its checked manifest says, this run
const bytesOf = async r => { if (!r.ok) throw new Error('the code origin answered ' + r.status); return new Uint8Array(await r.arrayBuffer()); };
const today = () => new Date().toISOString().slice(0, 10);
const expired = st => !st || !st.expires || st.expires < today();
const b64of = u8 => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };

// A release's own headers (starter-headers.json, checked as every file is): {csp, by_path}, each a policy no weaker than
// the floor - never 'unsafe-eval', 'unsafe-inline' or 'unsafe-hashes', never a bare *, and a page's never framed.
function headersOf(bytes) {
  let h;
  try { h = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { throw new MVCheck.Refused("the release's headers are not JSON"); }
  const weak = p => typeof p !== 'string' || !p || /'unsafe-(eval|inline|hashes)'|(^|\s)\*(\s|;|$)|[\r\n]/.test(p);
  if (!h || typeof h !== 'object' || Array.isArray(h) || Object.keys(h).some(k => k !== 'csp' && k !== 'by_path')) throw new MVCheck.Refused("the release's headers are not of their form");
  if ('csp' in h && (weak(h.csp) || !/frame-ancestors 'none'/.test(h.csp) || !/base-uri 'none'/.test(h.csp))) throw new MVCheck.Refused("the release's page policy is weaker than the starter allows");
  const by = h.by_path || {};
  if (typeof by !== 'object' || Array.isArray(by) || Object.entries(by).some(([k, v]) => !MVCheck.safe(k) || weak(v))) throw new MVCheck.Refused("the release's file policies are weaker than the starter allows");
  return {csp: h.csp || null, by_path: by};
}

// What a kept file is answered with: its bytes, its type, and its policy.
function answer(rel, bytes, headers) {
  const ext = (rel.split('.').pop() || '').toLowerCase();
  const h = {'Content-Type': TYPES[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cache-Control': 'no-store'};
  const own = headers && headers.by_path[rel];
  if (ext === 'html') h['Content-Security-Policy'] = own || (headers && headers.csp) || APP_CSP;
  else if (ext === 'js' || ext === 'mjs') h['Content-Security-Policy'] = own || (isReader(rel) ? READER_CSP : isOcr(rel) ? OCR_CSP : WORKER_CSP);
  return new Response(bytes, {status: 200, headers: h});
}

// The kept release checked again: its signed manifest (kept with it), then every kept file. The state, or null.
async function checkKept(C, st) {
  if (!st || !st.manifest || !st.sig || expired(st)) return null;
  const body = Uint8Array.from(atob(st.manifest), c => c.charCodeAt(0));
  const man = MVCheck.manifest(C, {body, sigText: st.sig, keyText: CFG.public_key, keyId: CFG.key_id, target: CFG.target,
    seen: {highest: st.highest, digest: st.release === st.highest ? st.digest : null}});
  if (man.release !== st.release || man.digest !== st.digest) return null;
  const cache = await caches.open('mv-release-' + man.release), gated = new Set(man.gated);
  let headers = null;
  for (const [rel, f] of Object.entries(man.files)) {
    if (gated.has(rel)) continue;                                // plan code: asked of the API, never kept
    const hit = await cache.match(new Request(appURL(rel)));
    if (!hit) return null;
    const b = new Uint8Array(await hit.arrayBuffer());
    MVCheck.file(C, rel, f, b);
    if (rel === 'starter-headers.json') headers = headersOf(b);
  }
  releaseInfo.set(man.release, {files: man.files, gated, headers});
  return Object.assign({}, st, {expires: man.expires});
}

// A newer release from the code origin, checked whole and kept; the new state, or the kept one if it is the same.
async function fetchRelease(C, st, kept) {
  const body = await bytesOf(await fromCode('/release.json'));
  const sigText = new TextDecoder().decode(await bytesOf(await fromCode('/release.json.minisig')));
  const man = MVCheck.manifest(C, {body, sigText, keyText: CFG.public_key, keyId: CFG.key_id, target: CFG.target,
    seen: st ? {highest: st.highest, digest: st.release === st.highest ? st.digest : null} : null});
  if (kept && man.release === kept.release && man.digest === kept.digest) return kept;
  const name = 'mv-release-' + man.release, base = '/r/' + man.release + '/';
  await caches.delete(name);
  const cache = await caches.open(name), gated = new Set(man.gated), rels = Object.keys(man.files).filter(r => !gated.has(r));
  let headers = null;
  try {
    if (rels.includes('starter-headers.json')) {
      const b = await bytesOf(await fromCode(base + 'starter-headers.json'));
      MVCheck.file(C, 'starter-headers.json', man.files['starter-headers.json'], b);
      headers = headersOf(b);
    }
    for (const rel of rels) {
      const b = await bytesOf(await fromCode(base + rel));
      MVCheck.file(C, rel, man.files[rel], b);
      await cache.put(new Request(appURL(rel)), answer(rel, b, headers));
    }
  } catch (e) { await caches.delete(name); throw e; }
  releaseInfo.set(man.release, {files: man.files, gated, headers});
  return {highest: man.release, digest: man.digest, release: man.release, expires: man.expires, entry: CFG.entry,
    manifest: b64of(body), sig: sigText, previous: kept ? kept.release : null};
}

// The starter's one question: which release to open - {ok, release, entry, note} or {ok: false, reason}.
async function doPrepare() {
  let st;
  try { st = await stateGet(); } catch (e) { return {ok: false, reason: "this device's record of its releases could not be read, so nothing is started"}; }
  let C;
  try { C = await theChecker(); } catch (e) { return {ok: false, reason: (e instanceof MVCheck.Refused ? e.message : 'the checker could not be loaded')}; }
  let kept = null;
  try { kept = await checkKept(C, st); } catch (e) { kept = null; }
  // A kept release that does not pass again is never served again.
  if (!kept && st && st.release) await caches.delete('mv-release-' + st.release);
  try {
    const now = await fetchRelease(C, st, kept);
    await statePut(Object.assign({}, now, {lastOk: Date.now()}));
    const keep = new Set(['mv-release-' + now.release].concat(now.previous ? ['mv-release-' + now.previous] : []));
    for (const k of await caches.keys()) if (k.startsWith('mv-release-') && !keep.has(k)) await caches.delete(k);
    return {ok: true, release: now.release, entry: now.entry, note: ''};
  } catch (e) {
    const checked = e instanceof MVCheck.Refused;
    const reason = checked ? e.message : 'the code origin could not be reached (' + String(e && e.message || e).slice(0, 120) + ')';
    if (!kept) return {ok: false, reason: st && expired(st) ? 'the last good release expired on ' + st.expires + ', and ' + reason
      : st && st.release ? 'the last good release did not pass its check again, and ' + reason : reason};
    if (checked) return {ok: true, release: kept.release, entry: kept.entry, note: reason};
    const quiet = kept.lastOk && Date.now() - kept.lastOk > QUIET_DAYS * 86400000;
    return {ok: true, release: kept.release, entry: kept.entry,
      note: quiet ? 'not checked for updates since ' + new Date(kept.lastOk).toISOString().slice(0, 10) + ': ' + reason : ''};
  }
}
// Each open page keeps to the release it was opened with, while this worker runs: a release kept in the background never
// mixes its files into a page already open.
const pageRelease = new Map();
let inFlight = null;
const prepare = () => inFlight || (inFlight = doPrepare().finally(() => { inFlight = null; }));

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('message', e => {
  if (e.data === 'prepare' && e.ports && e.ports[0]) e.waitUntil(prepare().then(r => e.ports[0].postMessage(r)));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;                                   // the API, the code origin
  if (!url.pathname.startsWith(APP)) {
    // The starter's own files: from GitHub Pages, else - offline - the copy kept at install.
    if (e.request.method === 'GET' && SHELL_FILES.includes(url.pathname)) {
      e.respondWith(fetch(e.request).catch(() => caches.open(SHELL).then(c => c.match(url.pathname === '/' ? '/index.html' : url.pathname))
        .then(r => r || new Response('', {status: 503}))));
    }
    return;
  }
  e.respondWith((async () => {
    let st = null;
    try { st = await stateGet(); } catch (err) { st = null; }
    const rel = url.pathname.slice(APP.length);
    // Opened straight from its address (a reload, a bookmark) with nothing good: the starter, which says why.
    if (!st || expired(st)) return e.request.mode === 'navigate' ? Response.redirect(new URL('/', self.location.origin).href, 302) : new Response('', {status: 404});
    if (!MVCheck.safe(rel)) return new Response('', {status: 404});
    let n = st.release;
    if (e.request.mode === 'navigate') {
      if (e.resultingClientId) pageRelease.set(e.resultingClientId, n);
      e.waitUntil(prepare().catch(() => {}));                    // each opening looks for a newer release, for the next one
    } else if (pageRelease.has(e.clientId) && await caches.has('mv-release-' + pageRelease.get(e.clientId))) {
      n = pageRelease.get(e.clientId);
    }
    if (!releaseInfo.has(n) && st.release === n) {
      try { await checkKept(await theChecker(), st); } catch (err) { /* not checked again: nothing gated is served */ }
    }
    const info = releaseInfo.get(n);
    if (info && info.gated.has(rel)) return planFile(n, rel, info);
    const hit = await (await caches.open('mv-release-' + n)).match(new Request(appURL(rel)));
    return hit || new Response('', {status: 404});
  })());
});

// One file of plan code: from the API for the account signed in, checked against the signed list, never kept. Not the
// account's plan (or signed out): the API's "not found", as the plan gate answers. A file that is not the one signed:
// never run.
async function planFile(n, rel, info) {
  let r;
  try { r = await fromApi(n, rel); } catch (err) { return new Response('', {status: 503}); }
  if (!r.ok) return new Response('', {status: r.status === 401 || r.status === 404 ? r.status : 503});
  const b = new Uint8Array(await r.arrayBuffer());
  try { MVCheck.file(await theChecker(), rel, info.files[rel], b); }
  catch (err) { return new Response('', {status: 502}); }
  return answer(rel, b, info.headers);
}

// Security alerts by push (2.8, the owner 2026-12-10; signin/push.py): a wake-up carries nothing, so the notice is fixed
// and says only that something changed - never what, where or from which device; the app's 30-day banner says the rest.
const SECURITY_NOTICE = 'A security change on your MagusFolio account. Open MagusFolio to see it.';
self.addEventListener('push', e => {
  e.waitUntil(self.registration.showNotification('MagusFolio', {body: SECURITY_NOTICE, tag: 'mf-security', renotify: true}));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true})
    .then(ws => (ws.length ? ws[0].focus() : self.clients.openWindow('/'))));
});
