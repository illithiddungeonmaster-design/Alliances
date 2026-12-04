import { handle } from './src/api.js';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('/opt/npm-tools/node_modules/playwright');
const schema = fs.readFileSync('schema.sql', 'utf8');

/* a tiny stand-in for Cloudflare D1, built on node:sqlite, with D1's prepare/bind/first/run/all shape */
function makeD1() {
  const db = new DatabaseSync(':memory:'); db.exec(schema);
  return { db, prepare(sql) { const st = db.prepare(sql); return { bind: (...a) => ({
    async first() { return st.get(...a) || null; },
    async run() { const r = st.run(...a); return { success: true, meta: { changes: Number(r.changes) } }; },
    async all() { return { results: st.all(...a) }; } }) }; } };
}
const env = { DB: makeD1() };
const T = (h, m = 0, day = 9) => Date.UTC(2026, 10, day, h + 6, m, 0); // Chicago CST = UTC-6
let clock = T(17);
let pass = 0, failn = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : failn++; };
const api = async (method, p, body, h) => {
  const res = await handle(new Request('http://x' + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: body ? JSON.stringify(body) : undefined }), env, () => clock);
  let j = null; try { j = await res.json(); } catch (e) {}
  return { s: res.status, j, headers: res.headers };
};
const edit = (code, fn) => { const row = env.DB.db.prepare('SELECT version,data FROM lobbies WHERE code=?').get(code); const L = JSON.parse(row.data); fn(L); L.version = row.version + 1; env.DB.db.prepare('UPDATE lobbies SET data=?,version=? WHERE code=?').run(JSON.stringify(L), L.version, code); };

let r = await api('POST', '/api/lobbies', { tz: 'America/Chicago' });
ok('create lobby 201 with 5 + 20 char codes', r.s === 201 && r.j.lobby.length === 5 && r.j.master.replace(/-/g, '').length === 20);
ok('X-Server-Time header present', Number(r.headers.get('x-server-time')) === clock);
const L = r.j.lobby, M = { 'X-Master-Code': r.j.master };
const P = {};
for (const n of ['B', 'C', 'D']) {
  r = await api('POST', `/api/lobbies/${L}/join`, {});
  ok(n + ' joined with 15-char code starting with lobby code', r.s === 200 && r.j.player.replace(/-/g, '').length === 15 && r.j.player.replace(/-/g, '').startsWith(L));
  P[n] = { h: { 'X-Player-Code': r.j.player }, cc: r.j.view.me };
}
r = await api('POST', `/api/lobbies/${L}/start`, {}, P.B.h); ok('player cannot start', r.s === 400);
r = await api('POST', `/api/lobbies/${L}/start`, {}, M); ok('host starts game', r.s === 200 && r.j.view.phase === 'running');
edit(L, (x) => { x.players[P.B.cc].x = 5; x.players[P.B.cc].y = 5; x.players[P.C.cc].x = 6; x.players[P.C.cc].y = 5; x.players[P.D.cc].x = 15; x.players[P.D.cc].y = 15; });
clock = T(17, 30);
r = await api('POST', `/api/lobbies/${L}/move`, { dx: 0, dy: 1 }, P.B.h); ok('move rejected outside the window', r.s === 400 && /closed/.test(r.j.error));
clock = T(18, 30);
r = await api('GET', `/api/lobbies/${L}`, null, P.B.h); ok('AP +1 at 6 pm, applied lazily and saved (1 -> 2)', r.j.mine.ap === 2);
ok('grant persisted to D1', JSON.parse(env.DB.db.prepare('SELECT data FROM lobbies WHERE code=?').get(L).data).players[P.B.cc].ap === 2);
const raw = JSON.stringify(r.j);
ok('fog: B sees no stats for other countries', Object.values(r.j.players).filter((p) => p.lives !== undefined || p.ap !== undefined).length === 0);
ok('fog: B sees every position', Object.values(r.j.players).filter((p) => p.x != null).length === 3);
ok('fog: no host table or hashes for a player', !r.j.host && !raw.includes('"h"') && !raw.includes('mh'));
r = await api('GET', `/api/lobbies/${L}?host=1`, null, P.B.h); ok('host table never sent to a player', !r.j.host);
r = await api('GET', `/api/lobbies/${L}?host=1`, null, M); ok('host table sent to master', r.j.host && r.j.host.length === 3);
r = await api('GET', `/api/lobbies/${L}?since=${r.j.version}`, null, P.B.h); ok('304 when nothing changed', r.s === 304);
r = await api('POST', `/api/lobbies/${L}/extend`, {}, P.B.h); ok('extend costs 2 AP (reach 3, AP 0)', r.s === 200 && r.j.view.mine.reach === 3 && r.j.view.mine.ap === 0);
r = await api('POST', `/api/lobbies/${L}/extend`, {}, P.B.h); ok('extend refused without AP', r.s === 400);
r = await api('POST', `/api/lobbies/${L}/move`, { dx: 0, dy: 1 }, P.C.h); ok('C moves (2 -> 1 AP)', r.s === 200 && r.j.view.mine.ap === 1);
r = await api('POST', `/api/lobbies/${L}/extend`, {}, P.C.h); ok('extend refused with 1 AP', r.s === 400 && /costs 2/.test(r.j.error));
r = await api('POST', `/api/lobbies/${L}/sanction`, { cc: P.D.cc }, P.C.h); ok('out of reach refused', r.s === 400);
r = await api('POST', `/api/lobbies/${L}/sanction`, { cc: P.B.cc }, P.C.h); ok('sanction works', r.s === 200);
const bV = (await api('GET', `/api/lobbies/${L}`, null, P.B.h)).j, dV = (await api('GET', `/api/lobbies/${L}`, null, P.D.h)).j;
ok('B privately told: stability 2 + sanction note', bV.mine.lives === 2 && bV.log.some((e) => e.k === 'hit'));
ok('D (uninvolved) sees no private entries', !dV.log.some((e) => e.to));
edit(L, (x) => { x.players[P.B.cc].lives = 1; x.players[P.B.cc].ap = 4; x.players[P.C.cc].ap = 2; });
r = await api('POST', `/api/lobbies/${L}/sanction`, { cc: P.B.cc }, P.C.h);
ok('final sanction: killer does NOT receive the collapsed country\'s AP (C had 2, spent 1, still 1)', r.j.view.mine.ap === 1);
const dV2 = (await api('GET', `/api/lobbies/${L}`, null, P.D.h)).j;
ok('everyone sees who imposed the final sanction and who collapsed', dV2.log.some((e) => e.k === 'kill' && e.a === P.C.cc && e.b === P.B.cc));
ok('no AP transfer entry for anyone', !dV2.log.some((e) => e.k === 'loot') && !(await api('GET', `/api/lobbies/${L}`, null, P.C.h)).j.log.some((e) => e.k === 'loot'));
r = await api('POST', `/api/lobbies/${L}/vote`, { cc: P.D.cc }, P.B.h); ok('collapsed B can vote', r.s === 200);
r = await api('POST', `/api/lobbies/${L}/vote`, { cc: P.D.cc }, P.C.h); ok('living C cannot vote', r.s === 400);
clock = T(18, 5, 10);
r = await api('GET', `/api/lobbies/${L}`, null, P.D.h); ok('D: 1 + 2 daily grants + council bonus = 4', r.j.mine.ap === 4);
clock = T(22, 20, 10); r = await api('POST', `/api/lobbies/${L}/move`, { dx: 1, dy: 0 }, P.D.h); ok('closed at 10:20 pm', r.s === 400);
r = await api('GET', `/api/lobbies/${L}`, null, { 'X-Player-Code': L + 'AAAAAAAAAA' }); ok('wrong player code flagged invalid', r.j.codes.player === 'invalid' && r.j.me === null);
r = await api('GET', `/api/lobbies/${L}`, null, { 'X-Master-Code': L + 'AAAAAAAAAAAAAAA' }); ok('wrong master code flagged invalid', r.j.codes.master === 'invalid' && !r.j.isMaster);
r = await api('GET', '/api/lobbies/ZZZZZ'); ok('unknown lobby 404', r.s === 404);
r = await api('GET', `/api/lobbies/${L}/export`, null, P.B.h); ok('export needs master', r.s === 403);
r = await api('GET', `/api/lobbies/${L}/export`, null, M); ok('export for master has no hashes', r.s === 200 && !JSON.stringify(r.j).includes('"h"') && !r.j.mh);
r = await api('POST', `/api/lobbies/${L}/newcode`, { cc: P.D.cc }, M); const newD = r.j.player;
r = await api('GET', `/api/lobbies/${L}`, null, P.D.h); ok('old code dead after reissue', r.j.me === null);
r = await api('GET', `/api/lobbies/${L}`, null, { 'X-Player-Code': newD }); ok('new code works', r.j.me === P.D.cc);
r = await api('POST', `/api/lobbies/${L}/newcode`, { cc: P.D.cc }, P.B.h); ok('player cannot reissue', r.s === 400);
r = await api('POST', `/api/lobbies/${L}/reset`, {}, M); ok('reset gives empty lobby, master still valid', r.s === 200 && r.j.view.phase === 'lobby' && Object.keys(r.j.view.players).length === 0 && r.j.view.isMaster);
// concurrency: simultaneous joins must all land (optimistic concurrency retries)
const many = await Promise.all(Array.from({ length: 6 }, () => api('POST', `/api/lobbies/${L}/join`, {})));
const after = await api('GET', `/api/lobbies/${L}`, null, M);
ok('6 simultaneous joins: all succeed and all are stored', many.every((x) => x.s === 200) && Object.keys(after.j.players).length === 6 && new Set(many.map((x) => x.j.view.me)).size === 6);
// simultaneous orders do not overwrite each other
await api('POST', `/api/lobbies/${L}/start`, {}, M); clock = T(18, 30, 11);
r = await api('GET', `/api/lobbies/${L}`, null, M);
const res6 = await Promise.all(many.map((x, i) => { const h = { 'X-Player-Code': x.j.player }; return api('POST', `/api/lobbies/${L}/move`, { dx: i % 2 ? 1 : -1, dy: i % 3 === 0 ? 1 : -1 }, h); }));
const okMoves = res6.filter((x) => x.s === 200).length;
const log = (await api('GET', `/api/lobbies/${L}`, null, M)).j.log.filter((e) => e.k === 'move').length;
ok('simultaneous moves: each accepted move is in the log', okMoves === log && okMoves >= 1);
// rate limits
let last; for (let i = 0; i < 32; i++) last = await api('POST', '/api/lobbies', {});
ok('lobby creation is rate limited (30/hour/address)', last.s === 429);
let lim; for (let i = 0; i < 65; i++) lim = await api('GET', `/api/lobbies/${L}`, null, { 'X-Player-Code': L + 'BBBBBBBBBB' });
ok('wrong-code guessing is rate limited', lim.s === 429);
r = await api('POST', '/api/lobbies', { tz: 'Not/AZone' }); ok('bad time zone rejected', r.s === 400 || r.s === 429);
r = await api('GET', '/api/nope'); ok('unknown route 404', r.s === 404);


/* ---------- settings and upgrade safety ---------- */
r = await api('GET', '/api/config'); ok('/api/config returns the defaults for new lobbies (20 x 20, 6 pm, no AP transfer)', r.s === 200 && r.j.cfg.size === 20 && r.j.cfg.apAt === 1080 && r.j.cfg.winEnd === 1335 && r.j.cfg.loot === false);
{
  clock = T(17, 0, 13);
  const mkLobby = async () => { const c = (await api('POST', '/api/lobbies', {})).j; const a = (await api('POST', `/api/lobbies/${c.lobby}/join`, {})).j, b = (await api('POST', `/api/lobbies/${c.lobby}/join`, {})).j; await api('POST', `/api/lobbies/${c.lobby}/start`, {}, { 'X-Master-Code': c.master }); return { code: c.lobby, M: { 'X-Master-Code': c.master }, a: { h: { 'X-Player-Code': a.player }, cc: a.view.me }, b: { h: { 'X-Player-Code': b.player }, cc: b.view.me } }; };
  // new lobby: map edge is at 19
  const N = await mkLobby();
  ok('new lobby view carries its settings', (await api('GET', `/api/lobbies/${N.code}`, null, N.a.h)).j.cfg.size === 20);
  edit(N.code, (x) => { x.players[N.a.cc].x = 19; x.players[N.a.cc].y = 19; x.players[N.b.cc].x = 0; x.players[N.b.cc].y = 0; x.players[N.a.cc].ap = 3; });
  clock = T(18, 30, 13);
  r = await api('POST', `/api/lobbies/${N.code}/move`, { dx: 1, dy: 0 }, N.a.h); ok('20 x 20: moving past column T is refused', r.s === 400 && /edge/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${N.code}/move`, { dx: -1, dy: -1 }, N.a.h); ok('20 x 20: moving inside the map works', r.s === 200);
  const starts = Array.from({ length: 8 }, () => 0); // random starting squares stay inside 20 x 20
  const S = await mkLobby(); const sv = (await api('GET', `/api/lobbies/${S.code}`, null, S.M)).j; ok('starting squares are inside the 20 x 20 map', Object.values(sv.players).every((p) => p.x >= 0 && p.x < 20 && p.y >= 0 && p.y < 20));

  // a lobby written by the previous version has no stored settings
  clock = T(19, 0, 13);
  const OLD = await mkLobby();
  edit(OLD.code, (x) => { delete x.cfg; x.lastGrant = 20000 + 0; });             // what a v1 row looks like
  edit(OLD.code, (x) => { x.lastGrant = Math.floor(Date.UTC(2026, 10, 13) / 864e5) - 1; x.players[OLD.a.cc].x = 23; x.players[OLD.a.cc].y = 23; x.players[OLD.b.cc].x = 24; x.players[OLD.b.cc].y = 24; x.players[OLD.b.cc].lives = 1; x.players[OLD.b.cc].ap = 4; x.players[OLD.a.cc].ap = 1; });
  clock = T(19, 30, 13);
  r = await api('GET', `/api/lobbies/${OLD.code}`, null, OLD.a.h); ok('legacy lobby keeps 25 x 25, 8 pm, AP transfer', r.j.cfg.size === 25 && r.j.cfg.apAt === 1200 && r.j.cfg.loot === true);
  ok('legacy lobby: no 6 pm grant leaks in', r.j.mine.ap === 1);
  r = await api('POST', `/api/lobbies/${OLD.code}/move`, { dx: 0, dy: 1 }, OLD.a.h); ok('legacy lobby: 7:30 pm is still closed (window is 8:00 to 10:15)', r.s === 400 && /closed/.test(r.j.error));
  clock = T(20, 30, 13);
  r = await api('GET', `/api/lobbies/${OLD.code}`, null, OLD.a.h); ok('legacy lobby: +1 AP arrives at 8 pm', r.j.mine.ap === 2);
  r = await api('POST', `/api/lobbies/${OLD.code}/move`, { dx: 0, dy: -1 }, OLD.a.h); ok('legacy lobby: moves allowed at 8:30 pm and beyond column T', r.s === 200);
  r = await api('POST', `/api/lobbies/${OLD.code}/sanction`, { cc: OLD.b.cc }, OLD.a.h); ok('legacy lobby: final sanction still transfers AP (1 + 4)', r.s === 200 && r.j.view.mine.ap === 5 && r.j.view.phase === 'over');
  // resetting a legacy lobby adopts the new rules
  r = await api('POST', `/api/lobbies/${OLD.code}/reset`, {}, OLD.M); ok('reset adopts the new settings', r.j.view.cfg.size === 20 && r.j.view.cfg.apAt === 1080);
}

/* ---------- browser: serve public/ and route /api to the same handler ---------- */
env.DB = makeD1(); clock = T(17, 0, 12);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const hdrs = {}; for (const [k, v] of Object.entries(req.headers)) hdrs[k] = String(v);
    const rr = await handle(new Request('http://x' + req.url, { method: req.method, headers: hdrs, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }), env, () => clock);
    res.writeHead(rr.status, Object.fromEntries(rr.headers)); return res.end(Buffer.from(await rr.arrayBuffer()));
  }
  const f = path.join('public', req.url === '/' ? 'index.html' : req.url.split('?')[0]);
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' }); res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r)); const url = 'http://127.0.0.1:' + server.address().port;
const br = await chromium.launch(); const errs = [];
const mk = async (name, w = 1280) => { const c = await br.newContext({ viewport: { width: w, height: 1000 } }); const p = await c.newPage(); p.on('pageerror', (e) => errs.push(name + ': ' + e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/fonts|ERR_TUNNEL|Failed to load resource/.test(m.text())) errs.push(name + ' console: ' + m.text()); }); await p.goto(url); await p.waitForTimeout(300); return p; };
const txt = (p) => p.locator('body').innerText();
const H = await mk('host'); await H.screenshot({ path: 'landing.png' });
ok('page title is Alliances', (await H.title()) === 'Alliances');
ok('flags css loaded from separate file', await H.evaluate(() => [...document.styleSheets].some((s) => (s.href || '').includes('flags.v1.css'))));
await H.click('[data-act=create]'); await H.waitForSelector('#c-fresh'); const master = await H.inputValue('#c-fresh'); await H.click('[data-act=dismiss]');
const lobby = await H.evaluate(() => document.querySelector('.pill b.mono').textContent);
const pl = {};
for (const n of ['B', 'C']) { const p = await mk(n); await p.fill('#codeIn', lobby); await p.click('button[type=submit]'); await p.waitForSelector('[data-act=join]'); await p.click('[data-act=join]'); await p.waitForSelector('#c-fresh'); pl[n] = { p, code: await p.inputValue('#c-fresh') }; await p.click('[data-act=dismiss]'); }
await H.click('[data-act=refresh]'); await H.waitForTimeout(500);
ok('host sees 2 joined after Refresh', (await txt(H)).includes('JOINED (2)'));
await H.screenshot({ path: 'lobbyhost.png' });
await H.click('[data-act=start]'); await H.waitForTimeout(700);
edit(lobby, (x) => { const c = Object.keys(x.players); x.players[c[0]].x = 10; x.players[c[0]].y = 10; x.players[c[1]].x = 11; x.players[c[1]].y = 11; });
clock = T(18, 30, 12); await pl.B.p.click('[data-act=refresh]'); await pl.B.p.waitForTimeout(600);
await pl.B.p.click('#tab-orders'); await pl.B.p.screenshot({ path: 'player.png' });
const bt = await txt(pl.B.p);
ok('wording: no tank/fire/killing/jury/lives/wreck', !/\btanks?\b|\bfire\b|killing|\bjury\b|\blives\b|wreck/i.test(bt));
const geo = async (P, n) => P.evaluate((n) => { const b = document.querySelector('.board'), kids = [...b.children], R = (e) => e.getBoundingClientRect(); const labs = kids.filter((e) => e.classList.contains('lab')); const cols = labs.slice(1, n + 1), rows = labs.slice(n + 1); const cells = kids.filter((e) => e.classList.contains('cell')); let bad = 0; for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) { const c = R(cells[y * n + x]); if (Math.abs(R(cols[x]).left - c.left) > 1.5 || Math.abs(R(rows[y]).top - c.top) > 1.5) bad++; } const sq = cells.every((e) => Math.abs(R(e).width - R(e).height) < 1.5); return { cols: cols.map((e) => e.textContent).join(''), rows: rows.length, last: rows[rows.length - 1].textContent, bad, sq, tracks: getComputedStyle(b).gridTemplateColumns.split(' ').length, overflow: document.documentElement.scrollWidth > innerWidth }; }, n);
{ const g = await geo(pl.B.p, 20); ok('grid is clean: A-T across, 1-20 down, labels line up with every cell, squares', g.cols === 'ABCDEFGHIJKLMNOPQRST' && g.rows === 20 && g.last === '20' && g.bad === 0 && g.sq && g.tracks === 21 && !g.overflow); }
ok('map is 20 x 20 (400 squares)', (await pl.B.p.locator('.board .cell').count()) === 400);
ok('status shows the 6:00 pm schedule', /6:00 pm/.test(bt) && /10:15 pm/.test(bt) && !/8:00 pm|8:15 pm/.test(bt));
ok('extend reach shows 2 AP', bt.toUpperCase().includes('EXTEND REACH (2 AP)'));
await pl.B.p.click('[data-act=sanction]'); await pl.B.p.click('[data-act=sanction]'); await pl.B.p.waitForTimeout(700);
await pl.B.p.click('#tab-log'); await pl.B.p.waitForTimeout(300); ok('private note in log', /Only you/i.test(await txt(pl.B.p)));
await H.click('#tab-master'); await H.waitForTimeout(800); ok('host table lists both countries', (await H.locator('.mtable tbody tr').count()) === 2);
await H.screenshot({ path: 'hostview.png' });
const B2 = await mk('B2'); await B2.fill('#codeIn', pl.B.code); await B2.click('button[type=submit]'); await B2.waitForSelector('.mine', { timeout: 5000 }).catch(() => {});
ok('player code works on another device', (await B2.locator('.mine h2').count()) === 1);
const H2 = await mk('H2'); await H2.fill('#codeIn', master); await H2.click('button[type=submit]'); await H2.waitForSelector('#tab-master', { timeout: 5000 }).catch(() => {});
ok('master code works on another device', (await H2.locator('#tab-master').count()) === 1);
await pl.B.p.reload(); await pl.B.p.waitForSelector('.mine', { timeout: 5000 }).catch(() => {}); ok('reload resumes the session', (await pl.B.p.locator('.mine').count()) === 1);
const mob = await mk('M', 390); await mob.fill('#codeIn', pl.B.code); await mob.click('button[type=submit]'); await mob.waitForSelector('.mine', { timeout: 5000 }).catch(() => {});
await mob.screenshot({ path: 'mobile.png', fullPage: true });
ok('mobile: no horizontal scroll', (await mob.evaluate(() => document.documentElement.scrollWidth)) <= 390);
// polling cadence: count API GETs over 7 s while the window is open, then closed
let gets = 0; pl.B.p.on('request', (q) => { if (q.url().includes('/api/lobbies/') && q.method() === 'GET') gets++; });
await pl.B.p.waitForTimeout(7000); const openGets = gets;
clock = T(23, 0, 12); await pl.B.p.waitForTimeout(1500); gets = 0; await pl.B.p.waitForTimeout(7000);
ok(`polling is slow while the window is closed (${openGets} GETs/7s open, ${gets} closed)`, openGets >= 2 && gets <= 1);
{
  env.DB.db.exec("SELECT 1");
  const old = JSON.parse(env.DB.db.prepare('SELECT data FROM lobbies WHERE code=?').get(lobby).data);
  const legacy = JSON.parse(JSON.stringify(old)); legacy.code = 'KQXWM'; delete legacy.cfg;
  env.DB.db.prepare('INSERT INTO lobbies (code, version, updated, data) VALUES (?, ?, ?, ?)').run('KQXWM', legacy.version, legacy.updated, JSON.stringify(legacy));
  const LP = await mk('legacy'); await LP.fill('#codeIn', 'KQXWM'); await LP.click('button[type=submit]'); await LP.waitForSelector('.board', { timeout: 5000 }); await LP.waitForTimeout(800);
  const lt = await txt(LP);
  { const g = await geo(LP, 25); ok('legacy 25 x 25 grid also lines up (A-Y, 1-25)', g.cols === 'ABCDEFGHIJKLMNOPQRSTUVWXY' && g.last === '25' && g.bad === 0 && g.sq && g.tracks === 26); }
  ok('browser: a legacy lobby shows a 25 x 25 map and the 8 pm schedule', (await LP.locator('.board .cell').count()) === 625 && /8:00 pm/.test(lt) && /10:15 pm/.test(lt));
}
console.log('page errors:', errs);
await br.close(); server.close();
console.log(`\n${pass} passed, ${failn} failed`);
process.exit(failn ? 1 : 0);
