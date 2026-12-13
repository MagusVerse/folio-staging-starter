// The starter page's loader (FOLIO-17 section C, piece B, 2026-12-02; design/plans/hosting-google.md section 1). It
// starts nothing itself: it refuses to run inside another page, registers the offline worker (worker.js), asks it which
// release to open, and opens it from the worker's checked copy (/app/...) - or says plainly why none was started. It
// writes only text (no markup), and its one Trusted Types policy names the worker's script alone. It asks the browser to
// keep the starter's storage, so the record of the highest release run is not cleared under storage pressure.
'use strict';
(function () {
  // Its name from its own page: the starter's host serves no settings (MV Security, 2026-12-13), and the worker keeps them.
  const CFG = {title: document.title || 'MagusFolio'};
  const LIMIT_MS = 180000;            // a check that has not answered in three minutes is said, not waited on for ever
  const $ = id => document.getElementById(id);
  function say(line, detail) {
    $('st-line').textContent = line;
    $('st-why').textContent = detail || '';
  }
  function refuse(why) {
    document.title = (CFG.title || 'MagusFolio') + ' - not started';
    say('This copy of ' + (CFG.title || 'MagusFolio') + ' did not pass its check and was not started.', why);
    $('st').className = 'st refused';
  }
  // Never inside another page: the meta policy cannot forbid framing, so the page itself refuses.
  if (window.top !== window.self) { refuse('It may not be shown inside another page.'); return; }
  if (!('serviceWorker' in navigator) || !window.crypto || !crypto.subtle || typeof WebAssembly !== 'object') {
    refuse('This browser cannot check it: it needs service workers, WebCrypto and WebAssembly.');
    return;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const policy = window.trustedTypes
    ? trustedTypes.createPolicy('starter', {createScriptURL: u => { if (u !== 'worker.js') throw new TypeError('not the worker'); return u; }})
    : {createScriptURL: u => u};
  function ask(worker) {
    return new Promise((ok, no) => {
      const ch = new MessageChannel();
      const late = setTimeout(() => no(new Error('it took more than three minutes - check the connection and open it again')), LIMIT_MS);
      ch.port1.onmessage = e => { clearTimeout(late); ok(e.data); };
      worker.postMessage('prepare', [ch.port2]);
    });
  }
  // An account link (the email check's ?check=, a confirmation's ?verify=, a reset's ?reset=; 2026-12-11) is carried on
  // to the app, which takes it off the address at once; nothing else of the address is.
  const LINK_KEYS = ['check', 'verify', 'reset', 'enrol'];          // enrol: the admin site's set-up link (item 9)
  function linkPart() {
    let q;
    try { q = new URLSearchParams(location.search || ''); } catch (e) { return ''; }
    for (const k of LINK_KEYS) {
      const v = q.get(k);
      if (v && /^[A-Za-z0-9_-]{16,128}$/.test(v)) return '?' + k + '=' + v;
    }
    return '';
  }
  function open(r) {
    location.replace('/app/' + r.entry + linkPart());
  }
  say('Checking ' + (CFG.title || 'MagusFolio') + ' before it starts...');
  navigator.serviceWorker.register(policy.createScriptURL('worker.js'), {scope: '/'})
    .then(() => navigator.serviceWorker.ready)
    .then(reg => ask(reg.active))
    .then(r => {
      // The key it checks releases with, said - for the owner to compare with the one given by another route.
      if (r && /^[0-9A-F]{16}$/.test(r.keyId || '')) $('st-key').textContent = 'Signing key ' + r.keyId;
      if (!r || !r.ok) { refuse(r ? r.reason : 'The check did not answer.'); return; }
      if (!r.note) { open(r); return; }
      // The last good release, with something to say first: a new release that failed its check, or no check that
      // reached the code origin for a week. Opened when the person goes on.
      say('Release ' + r.release + ', the last good one, is ready - but first:', r.note);
      const b = $('st-go');
      b.hidden = false;
      b.addEventListener('click', () => open(r), {once: true});
    })
    .catch(e => refuse('The check could not run: ' + (e && e.message || e)));
})();
