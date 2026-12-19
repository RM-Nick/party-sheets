// Backend for the self-hosted version on party.dysn.uk (Cloudflare Worker + D1).
// The Worker keeps the party password check and a signed session cookie, so nothing secret is in this page.
// Live updates come from a short poll every few seconds while the page is open, and stop when it is hidden.
(function(){
'use strict';
const CLIENT = Math.random().toString(36).slice(2, 10);
const POLL_MS = 2500;
const urlCache = {};
let docSeq = 0, rollId = 0, timer = null, handlers = null, failures = 0;

async function api(method, path, body, raw){
  const opt = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    if (raw) { opt.body = body; opt.headers['content-type'] = body.type || 'application/octet-stream'; }
    else { opt.body = JSON.stringify(body); opt.headers['content-type'] = 'application/json'; }
  }
  const r = await fetch('/api/' + path, opt);
  if (r.status === 401) { const e = new Error('signed out'); e.status = 401; throw e; }
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return r;
}

async function poll(){
  timer = null;
  if (!handlers || document.hidden) return;
  try {
    const d = await (await api('GET', `changes?s=${docSeq}&r=${rollId}`)).json();
    d.docs.forEach(x => { if (x.deleted) handlers.onDel(x.path); else handlers.onDoc(x.path, x.data); });
    d.rolls.forEach(x => { if (x.client !== CLIENT) handlers.onRoll(x); });
    docSeq = d.docSeq; rollId = d.rollId;
    if (failures) handlers.status('ok');
    failures = 0;
  } catch(e){
    if (e.status === 401) { location.reload(); return; }
    failures++; if (failures > 1) handlers.status('local');
  }
  schedule();
}
function schedule(){ if (!timer && handlers && !document.hidden) timer = setTimeout(poll, POLL_MS); }
document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearTimeout(timer); timer = null; poll(); } });

const BE = window.BACKEND = {
  online: false,
  client: CLIENT,
  async start(h){
    const d = await (await api('GET', 'state')).json();
    this.online = true;
    d.docs.forEach(r => h.onDoc(r.path, r.data));
    h.loaded(new Set(d.docs.map(r => r.path)));
    h.onRolls(d.rolls);
    docSeq = d.docSeq; rollId = d.rollId;
    handlers = h;
    h.status('ok');
    schedule();
  },
  async set(path, data){ await api('PUT', 'doc', { path, data }); },
  async del(path){ await api('DELETE', 'doc?path=' + encodeURIComponent(path)); },
  async addRoll(r){ await api('POST', 'roll', { who: r.who, label: r.label, total: String(r.total), detail: r.detail, nat: r.nat || null, client: CLIENT }); },
  async upload(path, blob){ await api('PUT', 'portrait?path=' + encodeURIComponent(path), blob, true); return path; },
  async remove(path){ await api('DELETE', 'portrait?path=' + encodeURIComponent(path)); },
  async url(path){
    if (urlCache[path]) return urlCache[path];
    const r = await api('GET', 'portrait?path=' + encodeURIComponent(path));
    return (urlCache[path] = URL.createObjectURL(await r.blob()));
  },
  async signOut(){ try { await api('POST', 'logout'); } catch(e){} location.reload(); }
};

function loginScreen(msg){
  document.getElementById('tabs').hidden = true;
  document.getElementById('app').innerHTML = `<div class="login">
    <h1>Party Sheets</h1><p class="note">Amber, Mäusfänger, Mamuk and the Mule.</p>
    <form id="loginform"><input type="text" name="username" value="party" autocomplete="username" hidden>
    <div class="field"><label for="pw">Party password</label><input id="pw" type="password" autocomplete="current-password" required></div>
    <button class="btn pri" type="submit" style="width:100%">Enter</button>
    <p class="note" id="loginmsg" role="alert">${msg || ''}</p></form></div>`;
  document.getElementById('loginform').addEventListener('submit', async e => {
    e.preventDefault();
    const m = document.getElementById('loginmsg'); m.textContent = 'Checking…';
    try {
      const r = await fetch('/api/login', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('pw').value }) });
      if (r.status === 429) { m.textContent = 'Too many tries. Wait a few minutes and try again.'; return; }
      if (!r.ok) { m.textContent = 'That password did not work. Check it and try again.'; return; }
    } catch(err){ m.textContent = 'Could not reach the server. Check your connection.'; return; }
    window.startApp();
  });
  setTimeout(() => { const p = document.getElementById('pw'); if (p) p.focus(); }, 50);
}
BE.boot = async function(){
  let ok = false;
  try { ok = (await (await fetch('/api/session', { credentials: 'same-origin' })).json()).ok; } catch(e){}
  if (ok) window.startApp(); else loginScreen();
};
})();
