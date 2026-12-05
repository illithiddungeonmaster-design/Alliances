/* HTTP API for Alliances on Cloudflare Pages Functions, backed by D1.
 * Every request is stateless. Game state lives in one D1 row per lobby and is updated with
 * optimistic concurrency (compare-and-swap on the version), so simultaneous orders never overwrite each other. */
import * as E from './engine.js';

const MAX_BODY = 8192;
const CHAT_DDL = 'CREATE TABLE IF NOT EXISTS chat (lobby TEXT NOT NULL, id INTEGER NOT NULL, t INTEGER NOT NULL, f TEXT, s TEXT NOT NULL, r TEXT, x TEXT, sys TEXT, PRIMARY KEY (lobby, id))';
const chatReady = new WeakSet();
/* Older databases do not have the chat table yet: it is created on first use, so updating needs no manual migration. */
async function ensureChat(env) { if (chatReady.has(env.DB)) return; await env.DB.prepare(CHAT_DDL).bind().run(); chatReady.add(env.DB); }
const COLS = 'id, t, f, s, r, x, sys';
const tidy = (r) => { const m = {}; for (const k of Object.keys(r)) if (r[k] !== null && r[k] !== undefined) m[k] = r[k]; return m; };
const PAGE = 300;
/* Candidate messages for one viewer: the latest page on first load, then only what is newer than the last id the browser has. */
async function loadChat(env, L, au, after) {
  if (!au.cc) return { rows: [], more: false };
  await ensureChat(env);
  if (after > 0) return { rows: (await env.DB.prepare('SELECT ' + COLS + ' FROM chat WHERE lobby = ? AND id > ? ORDER BY id LIMIT 500').bind(L.code, after).all()).results.map(tidy), more: false };
  const rs = (await env.DB.prepare('SELECT ' + COLS + ' FROM chat WHERE lobby = ? ORDER BY id DESC LIMIT ?').bind(L.code, PAGE).all()).results.map(tidy).reverse();
  return { rows: rs, more: rs.length === PAGE };
}
/* Stored messages are written after the lobby row is saved, so a lost race can never leave a message behind. */
async function flushChat(env, L) {
  const out = L.out || [], purge = L.purge || [];
  if (!out.length && !purge.length) return;
  await ensureChat(env);
  for (const m of out) await env.DB.prepare('INSERT OR IGNORE INTO chat (lobby, id, t, f, s, r, x, sys) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(L.code, m.id, m.t, m.f || null, m.s, m.r || null, m.x || null, m.sys || null).run();
  for (const p of purge) {
    if (p.d) await env.DB.prepare("DELETE FROM chat WHERE lobby = ? AND s = 'd' AND (f = ? OR r = ?)").bind(L.code, p.d, p.d).run();
    if (p.g) await env.DB.prepare('DELETE FROM chat WHERE lobby = ? AND s = ?').bind(L.code, 'u' + p.g).run();
    if (p.all) await env.DB.prepare('DELETE FROM chat WHERE lobby = ?').bind(L.code).run();
  }
  L.out = []; L.purge = [];
}

export async function handle(request, env, now = Date.now) {
  const send = (status, body, headers) => new Response(status === 304 || body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body)), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Server-Time': String(now()) }, headers || {}),
  });
  try { return await route(request, env, now, send); }
  catch (e) { console.error('alliances error', e && e.stack || e); return send(500, { error: 'Something went wrong on the server.' }); }
}

const getRow = (env, code) => env.DB.prepare('SELECT version, data FROM lobbies WHERE code = ?').bind(code).first();
async function cas(env, L, oldVersion) {
  const r = await env.DB.prepare('UPDATE lobbies SET data = ?, version = ?, updated = ? WHERE code = ? AND version = ?')
    .bind(JSON.stringify(L, (k, v) => (k === 'out' || k === 'purge' || k === 'chat' ? undefined : v)), L.version, L.updated, L.code, oldVersion).run();
  return r.meta.changes === 1;
}
async function bump(env, key, windowMs, t) {
  const exp = t + windowMs;
  const r = await env.DB.prepare('INSERT INTO limits (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN exp < ? THEN 1 ELSE n + 1 END, exp = CASE WHEN exp < ? THEN ? ELSE exp END RETURNING n')
    .bind(key, exp, t, t, exp).first();
  return r.n;
}
async function readBody(request) {
  if (request.method !== 'POST') return {};
  const len = +request.headers.get('content-length') || 0;
  if (len > MAX_BODY) throw Object.assign(new Error('Request too large'), { status: 413 });
  const text = await request.text();
  if (text.length > MAX_BODY) throw Object.assign(new Error('Request too large'), { status: 413 });
  if (!text) return {};
  try { const j = JSON.parse(text); return j && typeof j === 'object' ? j : {}; } catch (e) { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
async function authOf(L, request) {
  const au = { cc: null, master: false, pState: 'none', mState: 'none' };
  const p = E.normCode(request.headers.get('x-player-code')), m = E.normCode(request.headers.get('x-master-code'));
  if (p) {
    const cc = p.length === 15 && p.startsWith(L.code) ? E.findMine(L, await E.hashCode('p', L.code, p)) : null;
    if (cc) { au.cc = cc; au.pState = 'ok'; } else au.pState = 'invalid';
  }
  if (m) {
    if (m.length === 20 && m.startsWith(L.code) && (await E.hashCode('m', L.code, m)) === L.mh) { au.master = true; au.mState = 'ok'; } else au.mState = 'invalid';
  }
  return au;
}

async function route(request, env, now, send) {
  const url = new URL(request.url), segs = url.pathname.split('/').filter(Boolean);
  if (segs[0] === 'api' && segs[1] === 'config' && segs.length === 2 && request.method === 'GET') return send(200, { cfg: E.DEFAULT_CFG }, { 'Cache-Control': 'public, max-age=300' });
  if (segs[0] !== 'api' || segs[1] !== 'lobbies' || segs.length > 4) return send(404, { error: 'Not found' });
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  let t = now();
  let body;
  try { body = await readBody(request); } catch (e) { return send(e.status || 400, { error: e.message }); }

  /* create a lobby */
  if (segs.length === 2) {
    if (request.method !== 'POST') return send(405, { error: 'Method not allowed' });
    if ((await bump(env, 'c:' + ip, 3600e3, t)) > 30) return send(429, { error: 'Too many lobbies created from this address. Try again later.' });
    const tz = body.tz || E.DEFAULT_TZ;
    if (!E.validTz(tz)) return send(400, { error: 'Unknown time zone.' });
    await env.DB.prepare('DELETE FROM lobbies WHERE updated < ?').bind(t - 60 * 864e5).run();
    await env.DB.prepare('DELETE FROM limits WHERE exp < ?').bind(t).run();
    await ensureChat(env); await env.DB.prepare('DELETE FROM chat WHERE lobby NOT IN (SELECT code FROM lobbies)').bind().run();
    for (let i = 0; i < 6; i++) {
      const code = E.randCode(5), master = code + E.randCode(15);
      const L = E.newLobby(code, await E.hashCode('m', code, master), tz, t);
      try {
        await env.DB.prepare('INSERT INTO lobbies (code, version, updated, data) VALUES (?, ?, ?, ?)').bind(code, L.version, L.updated, JSON.stringify(L)).run();
        return send(201, { lobby: code, master: E.fmtCode(master) });
      } catch (e) { if (!/unique|constraint/i.test(String(e && e.message))) throw e; }
    }
    return send(503, { error: 'Could not create a lobby. Try again.' });
  }

  const code = E.normCode(segs[2]), verb = segs[3] || null;
  if (code.length !== 5) return send(404, { error: 'No lobby has that code.' });
  const isGet = request.method === 'GET';
  if (!isGet && request.method !== 'POST') return send(405, { error: 'Method not allowed' });
  if (isGet && verb && verb !== 'export' && verb !== 'chat') return send(404, { error: 'Not found' });
  if (!isGet && !verb) return send(405, { error: 'Method not allowed' });

  const attempts = isGet ? 4 : 8;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, Math.random() * 40));
    t = now();
    const row = await getRow(env, code);
    if (!row) return send(404, { error: 'No lobby has that code.' });
    const L = JSON.parse(row.data); L.version = row.version;
    let grantsChanged = E.applyGrants(L, t);
    if (Array.isArray(L.chat)) { if (L.chat.length) { L.out = (L.out || []).concat(L.chat); grantsChanged = true; } delete L.chat; }   // chat used to live inside the lobby row
    const au = await authOf(L, request);
    if (au.pState === 'invalid' || au.mState === 'invalid') {
      if ((await bump(env, 'f:' + ip, 600e3, t)) > 60) return send(429, { error: 'Too many wrong codes. Wait a few minutes.' });
    }
    const commit = async () => { L.version = row.version + 1; L.updated = t; return cas(env, L, row.version); };

    if (isGet) {
      if (verb === 'export') {
        if (!au.master) return send(403, { error: 'The master code is required.' });
        const ex = JSON.parse(JSON.stringify(L)); delete ex.mh; for (const c of Object.keys(ex.players)) delete ex.players[c].h;
        /* direct, group and Council messages are private to their members, so the host download leaves them out */
        await ensureChat(env);
        ex.chat = (await env.DB.prepare('SELECT ' + COLS + " FROM chat WHERE lobby = ? AND s = 'g' ORDER BY id").bind(code).all()).results.map(tidy); delete ex.groups; delete ex.seen; delete ex.out; delete ex.purge;
        ex.exportedAt = new Date(t).toISOString();
        return send(200, JSON.stringify(ex, null, 2), { 'Content-Disposition': 'attachment; filename="alliances-' + code + '.json"' });
      }
      if (grantsChanged) { if (!(await commit())) { if (attempt < attempts - 1) continue; } else await flushChat(env, L); }
      if (verb === 'chat') {
        /* older history, page by page: only messages this viewer may read */
        if (!au.cc) return send(403, { error: 'Join the game to read the chat.' });
        await ensureChat(env);
        const before = Math.max(0, +url.searchParams.get('before') || 0) || Number.MAX_SAFE_INTEGER, got = []; let cur = before, more = false;
        for (let i = 0; i < 5 && got.length <= 100; i++) {
          const rs = (await env.DB.prepare('SELECT ' + COLS + ' FROM chat WHERE lobby = ? AND id < ? ORDER BY id DESC LIMIT ?').bind(code, cur, PAGE).all()).results.map(tidy);
          for (const m of rs) if (E.chatVisible(L, au.cc, m)) got.push(m);
          more = rs.length === PAGE; if (!rs.length) break; cur = rs[rs.length - 1].id;
        }
        const out = got.slice(0, 100); return send(200, { msgs: out.reverse(), more: more || got.length > 100 });
      }
      const host = url.searchParams.get('host') === '1';
      if (!host && url.searchParams.get('since') === String(L.version)) return send(304);
      const ch = await loadChat(env, L, au, +url.searchParams.get('ca') || 0), vw = E.viewFor(L, au, host, t, ch.rows);
      if (vw.chat) vw.chat.more = ch.more;
      return send(200, vw);
    }

    let r, extra = {};
    switch (verb) {
      case 'join': {
        const pc = code + E.randCode(10); r = E.join(L, await E.hashCode('p', code, pc), t);
        if (!r.err) { au.cc = r.cc; au.pState = 'ok'; extra.player = E.fmtCode(pc); }
        break;
      }
      case 'leave': r = E.leave(L, au.cc); if (!r.err) au.cc = null; break;
      case 'start': r = au.master ? E.start(L, t, body.tz) : { err: 'Only the host can start the game.' }; break;
      case 'reset':
        if (!au.master) { r = { err: 'Only the host can reset the game.' }; break; }
      {
        /* a reset keeps the host's schedule and options, but adopts the current defaults for everything else */
        const keep = L.cfg ? { size: L.cfg.size, apAt: L.cfg.apAt, winEnd: L.cfg.winEnd, geo: !!L.cfg.geo, caves: !!L.cfg.caves } : null;
        const fresh = E.newLobby(code, L.mh, L.tz, t, keep);
        for (const k of Object.keys(L)) if (!(k in fresh)) delete L[k];
        Object.assign(L, fresh); L.purge = [{ all: 1 }]; au.cc = null; r = { ok: 'The lobby was reset.' };
      }
        break;
      case 'newcode': {
        if (!au.master) { r = { err: 'Only the host can issue codes.' }; break; }
        const c = String(body.cc || '');
        if (!L.players[c]) { r = { err: 'That country is not in this game.' }; break; }
        const pc = code + E.randCode(10); L.players[c].h = await E.hashCode('p', code, pc); extra.player = E.fmtCode(pc); extra.cc = c; r = { ok: 'New code issued for ' + E.cname(c) + '.' };
        break;
      }
      case 'settings': r = E.setSettings(L, au, { apAt: body.apAt, winEnd: body.winEnd, geo: body.geo, caves: body.caves, size: body.size }, t); break;
      case 'chat':
        if (au.cc && (await bump(env, 'm:' + code + ':' + au.cc, 60e3, t)) > 30) { r = { err: 'You are sending messages too quickly. Wait a moment.' }; break; }
        r = E.sendChat(L, au.cc, body, t); if (!r.err) extra.s = r.s; break;
      case 'group': r = E.createGroup(L, au.cc, body, t); if (!r.err) extra.s = r.s; break;
      case 'groupadd': r = E.addToGroup(L, au.cc, body, t); break;
      case 'groupleave': r = E.leaveGroup(L, au.cc, body, t); break;
      case 'move': case 'sanction': case 'aid': case 'extend': case 'vote': case 'climb':
        r = E.perform(L, au.cc, { t: verb, dx: body.dx, dy: body.dy, cc: body.cc }, t); break;
      default: return send(404, { error: 'Unknown action' });
    }
    if (r.err) return send(400, { error: r.err });
    if (await commit()) {
      await flushChat(env, L);
      const ch = await loadChat(env, L, au, +body.ca || 0), vw = E.viewFor(L, au, !!body.host, t, ch.rows);
      if (vw.chat) vw.chat.more = ch.more;
      return send(200, Object.assign({ ok: r.ok, view: vw }, extra));
    }
  }
  return send(409, { error: 'Lots of orders arrived at once. Please try again.' });
}
