// Party Sheets on party.dysn.uk: serves the app (static assets) and a small API backed by D1.
// One shared party password, checked against a bcrypt hash held as a Worker secret (PASSWORD_HASH).
// A signed cookie (SESSION_KEY secret) keeps each phone signed in. Changing the password ends every session.
import bcrypt from 'bcryptjs';

const COOKIE = 'ps_session';
const SESSION_DAYS = 400;
const MAX_DOC = 256 * 1024;
const MAX_PORTRAIT = 2 * 1024 * 1024;
const FAIL_LIMIT = 10, FAIL_WINDOW = 15 * 60;
const enc = new TextEncoder();

const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const now = () => new Date().toISOString();

function b64url(buf){ return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
async function sign(env, msg){
  const k = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(msg + '|' + env.PASSWORD_HASH)));
}
function same(a, b){ if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
async function newToken(env){ const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400; return `${exp}.${await sign(env, String(exp))}`; }
async function signedIn(req, env){
  const m = (req.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || +exp < Date.now() / 1000) return false;
  return same(await sign(env, exp), sig);
}
const cookie = (v, maxAge) => `${COOKIE}=${v}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

async function login(req, env){
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const t = Math.floor(Date.now() / 1000);
  const f = await env.DB.prepare('SELECT n, since FROM login_fail WHERE ip = ?').bind(ip).first();
  if (f && t - f.since < FAIL_WINDOW && f.n >= FAIL_LIMIT) return json({ ok: false }, 429);
  let pw = '';
  try { pw = String((await req.json()).password || ''); } catch(e){}
  if (pw && pw.length < 200 && bcrypt.compareSync(pw, env.PASSWORD_HASH)) {
    await env.DB.prepare('DELETE FROM login_fail WHERE ip = ?').bind(ip).run();
    return json({ ok: true }, 200, { 'set-cookie': cookie(await newToken(env), SESSION_DAYS * 86400) });
  }
  if (f && t - f.since < FAIL_WINDOW) await env.DB.prepare('UPDATE login_fail SET n = n + 1 WHERE ip = ?').bind(ip).run();
  else await env.DB.prepare('INSERT INTO login_fail (ip, n, since) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET n = 1, since = excluded.since').bind(ip, t).run();
  return json({ ok: false }, 401);
}

const parseDoc = r => ({ path: r.path, data: r.data == null ? null : JSON.parse(r.data), deleted: !!r.deleted });
const NEXT_SEQ = '(SELECT COALESCE(MAX(seq), 0) + 1 FROM docs)';

async function api(req, env, url){
  const p = url.pathname.slice(5);
  const m = req.method;
  if (p === 'login' && m === 'POST') return login(req, env);
  if (p === 'logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  const ok = await signedIn(req, env);
  if (p === 'session') return json({ ok });
  if (!ok) return json({ error: 'signed out' }, 401);
  const DB = env.DB;

  if (p === 'state' && m === 'GET') {
    const [docs, rolls, seq] = await DB.batch([
      DB.prepare('SELECT path, data FROM docs WHERE deleted = 0'),
      DB.prepare('SELECT * FROM rolls ORDER BY id DESC LIMIT 40'),
      DB.prepare('SELECT COALESCE(MAX(seq), 0) AS s, (SELECT COALESCE(MAX(id), 0) FROM rolls) AS r FROM docs')
    ]);
    return json({ docs: docs.results.map(parseDoc), rolls: rolls.results, docSeq: seq.results[0].s, rollId: seq.results[0].r });
  }
  if (p === 'changes' && m === 'GET') {
    const s = +url.searchParams.get('s') || 0, r = +url.searchParams.get('r') || 0;
    const [docs, rolls] = await DB.batch([
      DB.prepare('SELECT path, data, deleted, seq FROM docs WHERE seq > ? ORDER BY seq').bind(s),
      DB.prepare('SELECT * FROM rolls WHERE id > ? ORDER BY id LIMIT 40').bind(r)
    ]);
    const d = docs.results, rl = rolls.results;
    return json({ docs: d.map(parseDoc), rolls: rl, docSeq: d.length ? d[d.length - 1].seq : s, rollId: rl.length ? rl[rl.length - 1].id : r });
  }
  if (p === 'doc' && m === 'PUT') {
    const text = await req.text();
    if (text.length > MAX_DOC) return json({ error: 'too large' }, 413);
    const b = JSON.parse(text);
    if (!b.path || typeof b.path !== 'string' || b.path.length > 200) return json({ error: 'bad path' }, 400);
    await DB.prepare(`INSERT INTO docs (path, data, deleted, updated_at, seq) VALUES (?, ?, 0, ?, ${NEXT_SEQ})
      ON CONFLICT(path) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at, seq = excluded.seq`)
      .bind(b.path, JSON.stringify(b.data ?? null), now()).run();
    return json({ ok: true });
  }
  if (p === 'doc' && m === 'DELETE') {
    await DB.prepare(`UPDATE docs SET data = NULL, deleted = 1, updated_at = ?, seq = ${NEXT_SEQ} WHERE path = ?`).bind(now(), url.searchParams.get('path') || '').run();
    return json({ ok: true });
  }
  if (p === 'roll' && m === 'POST') {
    const b = await req.json();
    const s = v => v == null ? null : String(v).slice(0, 500);
    await DB.prepare('INSERT INTO rolls (who, label, total, detail, nat, client, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(s(b.who), s(b.label), s(b.total), s(b.detail), Number.isInteger(b.nat) ? b.nat : null, s(b.client), now()).run();
    await DB.prepare('DELETE FROM rolls WHERE id <= (SELECT MAX(id) - 500 FROM rolls)').run();
    return json({ ok: true });
  }
  if (p === 'portrait') {
    const path = url.searchParams.get('path') || '';
    if (!/^[a-z0-9_-]+\/[0-9]+\.jpg$/i.test(path)) return json({ error: 'bad path' }, 400);
    if (m === 'GET') {
      const r = await DB.prepare('SELECT body, type FROM portraits WHERE path = ?').bind(path).first();
      if (!r) return json({ error: 'not found' }, 404);
      return new Response(new Uint8Array(r.body), { headers: { 'content-type': r.type, 'cache-control': 'private, max-age=31536000, immutable' } });
    }
    if (m === 'PUT') {
      const buf = await req.arrayBuffer();
      if (buf.byteLength > MAX_PORTRAIT) return json({ error: 'too large' }, 413);
      await DB.prepare('INSERT INTO portraits (path, body, type, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET body = excluded.body, type = excluded.type, updated_at = excluded.updated_at')
        .bind(path, buf, 'image/jpeg', now()).run();
      return json({ ok: true });
    }
    if (m === 'DELETE') { await DB.prepare('DELETE FROM portraits WHERE path = ?').bind(path).run(); return json({ ok: true }); }
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(req, env){
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(req, env, url); }
      catch(e){ return json({ error: 'server error' }, 500); }
    }
    const res = await env.ASSETS.fetch(req);
    const h = new Headers(res.headers);
    h.set('x-content-type-options', 'nosniff');
    h.set('referrer-policy', 'no-referrer');
    h.set('x-robots-tag', 'noindex, nofollow');
    if ((h.get('content-type') || '').includes('text/html')) h.set('cache-control', 'no-cache');
    return new Response(res.body, { status: res.status, headers: h });
  }
};
