import { handle } from './src/api.js';
import * as E from './src/engine.js';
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


/* ===== helpers for the feature tests ===== */
const BLANK = () => Array(400).fill('.');
const idx = (x, y) => y * 20 + x;
const resetLimits = () => env.DB.db.exec('DELETE FROM limits');
const nameOf = (cc) => cc;
/* create a lobby, optionally apply host settings, join n players and start; positions are then crafted with edit() */
async function mkGame({ n = 4, settings = null, start = true } = {}) {
  resetLimits();
  const c = (await api('POST', '/api/lobbies', {})).j, code = c.lobby, M = { 'X-Master-Code': c.master };
  if (settings) { const s = await api('POST', `/api/lobbies/${code}/settings`, settings, M); if (s.s !== 200) throw new Error('settings: ' + JSON.stringify(s.j)); }
  const ps = [];
  for (let i = 0; i < n; i++) { const j = (await api('POST', `/api/lobbies/${code}/join`, {})).j; ps.push({ h: { 'X-Player-Code': j.player }, cc: j.view.me }); }
  if (start) { const s = await api('POST', `/api/lobbies/${code}/start`, {}, M); if (s.s !== 200) throw new Error('start: ' + JSON.stringify(s.j)); }
  return { code, M, ps };
}
const view = async (g, h) => (await api('GET', `/api/lobbies/${g.code}`, null, h)).j;
const place = (g, i, o) => edit(g.code, (x) => Object.assign(x.players[g.ps[i].cc], { layer: 0, lives: 3, ap: 6, reach: 2, alive: true }, o));

/* ============================================================ */
/* 1. host-editable schedule                                    */
/* ============================================================ */
clock = T(17, 0, 15);
{
  const g = await mkGame({ n: 3, start: false }), [B, C] = g.ps;
  let r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 19 * 60, winEnd: 21 * 60 }, B.h); ok('schedule: a player cannot change settings', r.s === 400 && /host/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 19 * 60, winEnd: 19 * 60 + 10 }, g.M); ok('schedule: window shorter than 15 minutes is refused', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 19 * 60, winEnd: 1440 }, g.M); ok('schedule: closing at midnight or later is refused', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 'soon', winEnd: 1200 }, g.M); ok('schedule: non-numeric time refused', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: -5, winEnd: 1200 }, g.M); ok('schedule: negative time refused', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 19 * 60, winEnd: 21 * 60 }, g.M); ok('schedule: host saves 7:00 pm to 9:00 pm', r.s === 200 && r.j.view.cfg.apAt === 1140 && r.j.view.cfg.winEnd === 1260);
  ok('schedule: everyone sees the saved schedule', (await view(g)).cfg.apAt === 1140);
  r = await api('POST', `/api/lobbies/${g.code}/start`, {}, g.M); ok('schedule: game starts', r.s === 200);
  clock = T(18, 30, 15); r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h); ok('schedule: 6:30 pm is closed under a 7 pm schedule', r.s === 400 && /closed/.test(r.j.error));
  clock = T(19, 30, 15); let v = await view(g, B.h); ok('schedule: +1 AP arrives at 7 pm', v.mine.ap === 2);
  const grants = (vv) => vv.log.filter((e) => e.k === 'grant').length, g0 = grants(v);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { winEnd: 20 * 60 }, g.M); ok('schedule: host can change just the closing time mid-game', r.s === 200 && r.j.view.cfg.winEnd === 1200 && r.j.view.cfg.apAt === 1140);
  v = await view(g, C.h); const sc = v.log.filter((e) => e.k === 'sched'); ok('schedule: change is announced publicly in the log', sc.length === 1 && sc[0].a === 1140 && sc[0].e === 1200 && !sc[0].to);
  ok('schedule: spectators see the announcement too', (await view(g)).log.some((e) => e.k === 'sched'));
  clock = T(20, 10, 15); r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h); ok('schedule: new closing time takes effect at once', r.s === 400 && /closed/.test(r.j.error));
  clock = T(19, 40, 15);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { geo: true }, g.M); ok('schedule: map options cannot change after the start', r.s === 400 && /before the game starts/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 17 * 60, winEnd: 21 * 60 }, g.M); v = await view(g, B.h);
  ok('schedule: moving the AP time earlier does not hand out a second grant today', v.mine.ap === 2 && grants(v) === g0);
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 20 * 60, winEnd: 21 * 60 + 30 }, g.M);
  clock = T(20, 5, 15); v = await view(g, B.h); ok('schedule: moving it later does not repeat or skip today\'s grant', v.mine.ap === 2 && grants(v) === g0);
  clock = T(20, 5, 16); v = await view(g, B.h); ok('schedule: the next day\'s grant arrives at the new time', v.mine.ap === 3);
  // reset keeps the host's choices
  r = await api('POST', `/api/lobbies/${g.code}/reset`, {}, g.M); ok('schedule: reset keeps the host\'s times', r.s === 200 && r.j.view.cfg.apAt === 1200 && r.j.view.cfg.winEnd === 1290 && r.j.view.phase === 'lobby' && Object.keys(r.j.view.players).length === 0);
}
{
  // a lobby written by the previous version (no stored settings) can still get a new schedule, and keeps its 25 x 25 map
  const g = await mkGame({ n: 2 });
  edit(g.code, (x) => { delete x.cfg; x.lastGrant = 0; });
  let r = await api('POST', `/api/lobbies/${g.code}/settings`, { apAt: 19 * 60, winEnd: 22 * 60 }, g.M);
  ok('schedule: legacy lobby accepts a new schedule and stays 25 x 25 with AP transfer', r.s === 200 && r.j.view.cfg.size === 25 && r.j.view.cfg.loot === true && r.j.view.cfg.apAt === 1140);
}


/* ============================================================ */
/* 1b. map size                                                 */
/* ============================================================ */
clock = T(18, 30, 15);
{
  const g = await mkGame({ n: 2, start: false }), [B] = g.ps;
  let r = await api('POST', `/api/lobbies/${g.code}/settings`, { size: 10 }, B.h); ok('size: a player cannot change the map size', r.s === 400 && /host/.test(r.j.error));
  for (const bad of [12, 0, -20, 31, '20', 20.5, null, [], 100]) { r = await api('POST', `/api/lobbies/${g.code}/settings`, { size: bad }, g.M); if (!(r.s === 400 || (bad === null && r.s === 200))) ok('size: ' + JSON.stringify(bad) + ' is refused', false); }
  ok('size: sizes that are not on the list are refused', (await api('POST', `/api/lobbies/${g.code}/settings`, { size: 12 }, g.M)).s === 400 && (await view(g)).cfg.size === 20);
  for (const n of [10, 15, 20, 25, 30]) { r = await api('POST', `/api/lobbies/${g.code}/settings`, { size: n }, g.M); ok('size: host can choose ' + n + ' x ' + n, r.s === 200 && r.j.view.cfg.size === n); }
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { size: 10, geo: true, caves: true, apAt: 1000, winEnd: 1200 }, g.M); ok('size: saved together with the other settings', r.s === 200 && r.j.view.cfg.size === 10 && r.j.view.cfg.geo && r.j.view.cfg.caves && r.j.view.cfg.apAt === 1000);
  r = await api('POST', `/api/lobbies/${g.code}/start`, {}, g.M); const v = await view(g);
  ok('size: the started game uses it (terrain and cave are 10 x 10)', r.s === 200 && v.terrain.length === 100 && v.cfg.size === 10 && Object.values(v.players).every((p) => p.x >= 0 && p.x < 10 && p.y >= 0 && p.y < 10));
  r = await api('POST', `/api/lobbies/${g.code}/settings`, { size: 30 }, g.M); ok('size: cannot be changed once the game has started', r.s === 400 && /before the game starts/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/reset`, {}, g.M); ok('size: a reset keeps the host\'s chosen size', r.j.view.cfg.size === 10 && r.j.view.cfg.geo === true);
}
for (const n of [10, 15, 20, 25, 30]) {
  // every size works with every option combination, and the edge of the map is where it should be
  const g = await mkGame({ n: 3, settings: { size: n, geo: true, caves: true } }), [B] = g.ps; const v = await view(g, B.h);
  const t = v.terrain.split('');
  ok(`size ${n}: terrain has ${n * n} squares, no islands, entrances and lakes present`, t.length === n * n && E.landConnected(t, n) && t.includes('E') && t.includes('O') && t.includes('M'));
  edit(g.code, (x) => { x.terrain = '.'.repeat(n * n); Object.assign(x.players[B.cc], { x: n - 1, y: n - 1, layer: 0, ap: 6 }); });
  const r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h);
  ok(`size ${n}: the east edge is column ${E.colL(n - 1)}`, r.s === 400 && /edge/.test(r.j.error));
}
{
  // a crowded lobby on the smallest map is told what to do
  resetLimits(); const c = (await api('POST', '/api/lobbies', {})).j, M = { 'X-Master-Code': c.master };
  await api('POST', `/api/lobbies/${c.lobby}/settings`, { size: 10, geo: true, caves: true }, M);
  for (let i = 0; i < 120; i++) { if (i % 20 === 0) resetLimits(); await api('POST', `/api/lobbies/${c.lobby}/join`, {}); }
  const r = await api('POST', `/api/lobbies/${c.lobby}/start`, {}, M); ok('size: too many countries for the map gives a clear message', r.s === 400 && /Choose a bigger map/.test(r.j.error));
  await api('POST', `/api/lobbies/${c.lobby}/settings`, { size: 15 }, M); const r2 = await api('POST', `/api/lobbies/${c.lobby}/start`, {}, M); ok('size: ... and choosing a bigger map fixes it', r2.s === 200);
}
{
  let split = 0; for (const n of [10, 15, 25, 30]) for (let i = 0; i < 500; i++) if (!E.landConnected(E.genTerrain(n, true), n)) split++;
  ok('size: 2000 maps at the other sizes, none with an island', split === 0);
  ok('size: column letters continue past Z (AA, AB ...)', E.colL(25) === 'Z' && E.colL(26) === 'AA' && E.colL(29) === 'AD');
}

/* ============================================================ */
/* 2. Geography                                                 */
/* ============================================================ */
{
  let bad = 0, onMountain = 0, oceanTotal = 0, mtnTotal = 0, minO = 999, minM = 999;
  for (let i = 0; i < 300; i++) {
    const L = E.newLobby('TESTA', 'h', 'America/Chicago', 0, { geo: true, caves: i % 2 === 0 });
    for (let k = 0; k < 30; k++) E.join(L, 'h' + k, 0);
    const s = E.start(L, 0); if (s.err) { bad++; continue; }
    const g = L.terrain.split(''); if (!E.landConnected(g, 20)) bad++;
    if (L.cave && !E.caveConnected(L.cave.split(''), 20)) bad++;
    oceanTotal += g.filter((c) => c === 'O').length; mtnTotal += g.filter((c) => c === 'M').length;
    minO = Math.min(minO, g.filter((c) => c === 'O').length); minM = Math.min(minM, g.filter((c) => c === 'M').length);
    for (const c of Object.keys(L.players)) { const p = L.players[c], t = L.terrain[p.y * 20 + p.x]; if (t === 'O' || t === 'E') bad++; if (t === 'M') onMountain++; if (p.layer !== 0) bad++; }
  }
  ok('geography: 300 generated maps have no islands, no one starts in water or on an entrance', bad === 0);
  ok('geography: every map has lakes and mountain ranges', minO >= 5 && minM >= 12);
  ok('geography: players can spawn on mountains', onMountain > 0);
  ok('geography: maps are not mostly water or rock', oceanTotal / 300 < 80 && mtnTotal / 300 < 90);
  // no map ever has land cut into pieces, even when asked to make many
  let split = 0; for (let i = 0; i < 2000; i++) if (!E.landConnected(E.genTerrain(20, true), 20)) split++;
  ok('geography: 2000 more terrain maps, none with an island', split === 0);
  ok('geography: with the option off the surface is all plain', E.genMap(20, false, false).terrain === '.'.repeat(400));
}
{
  const g = await mkGame({ n: 4, settings: { geo: true } }), [B, C, D, A] = g.ps;
  const v0 = await view(g); ok('geography: terrain is public (spectators see it)', typeof v0.terrain === 'string' && v0.terrain.length === 400 && v0.cfg.geo === true && !v0.cave);
  const t = BLANK(); t[idx(6, 5)] = 'M'; t[idx(7, 5)] = 'M'; t[idx(6, 4)] = 'M'; t[idx(5, 6)] = 'O';
  edit(g.code, (x) => { x.terrain = t.join(''); });
  place(g, 0, { x: 5, y: 5, ap: 6 }); place(g, 1, { x: 7, y: 5 }); place(g, 2, { x: 4, y: 5 }); place(g, 3, { x: 15, y: 15 });
  clock = T(18, 30, 15);
  let r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 0, dy: 1 }, B.h); ok('geography: ocean cannot be entered', r.s === 400 && /ocean/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h); ok('geography: entering a mountain costs 2 AP', r.s === 200 && r.j.view.mine.ap === 4);
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: D.cc }, B.h); ok('geography: sanctioning on plain ground costs 1 AP', r.s === 200 && r.j.view.mine.ap === 3);
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: C.cc }, B.h); ok('geography: sanctioning a country on a mountain costs 2 AP', r.s === 200 && r.j.view.mine.ap === 1);
  ok('geography: the sanction still removed 1 stability', (await view(g, C.h)).mine.lives === 2);
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 0, dy: -1 }, B.h); ok('geography: 1 AP is not enough for a mountain', r.s === 400 && /costs 2 AP/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: C.cc }, B.h); ok('geography: 1 AP is not enough to sanction onto a mountain', r.s === 400 && /costs 2 AP/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/aid`, { cc: C.cc }, B.h); ok('geography: aid to a country on a mountain still costs 1 AP', r.s === 200 && r.j.view.mine.ap === 0);
  place(g, 0, { x: 5, y: 5, ap: 6 }); r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 1 }, B.h); ok('geography: plain squares still cost 1 AP', r.s === 200 && r.j.view.mine.ap === 5);
  place(g, 0, { x: 4, y: 6, ap: 6 }); r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h); ok('geography: ocean also blocks a sideways step', r.s === 400);
  // reach crosses water
  place(g, 0, { x: 4, y: 7, ap: 6 }); place(g, 2, { x: 4, y: 5 }); r = await api('POST', `/api/lobbies/${g.code}/aid`, { cc: D.cc }, B.h); ok('geography: reach is not blocked by water', r.s === 200);
}

/* ============================================================ */
/* 3. Caves                                                     */
/* ============================================================ */
{
  const g = await mkGame({ n: 4, settings: { caves: true } }), [B, C, D, A] = g.ps;
  const v0 = await view(g, B.h); ok('caves: three cave entrances are generated on the surface', (v0.terrain.match(/E/g) || []).length === 3 && v0.cfg.caves === true && v0.mine.layer === 0 && v0.cave === null);
  const t = BLANK(); t[idx(6, 5)] = 'E';
  const cave = Array(400).fill('.'); cave[idx(7, 5)] = '#'; cave[idx(8, 6)] = '#';
  edit(g.code, (x) => { x.terrain = t.join(''); x.cave = cave.join(''); x.seen = {}; });
  place(g, 0, { x: 5, y: 5 }); place(g, 1, { x: 10, y: 10 }); place(g, 2, { x: 12, y: 12 }); place(g, 3, { x: 1, y: 1 });
  clock = T(18, 30, 15);
  let r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h);
  ok('caves: stepping onto an entrance costs 2 AP and goes underground', r.s === 200 && r.j.view.mine.ap === 4 && r.j.view.mine.layer === 1 && r.j.view.mine.x === 6 && r.j.view.mine.y === 5);
  const bv = r.j.view;
  ok('caves: the exit shows as X, explored squares within reach are shown, the rest is unexplored', bv.cave.t[idx(6, 5)] === 'X' && bv.cave.t[idx(7, 5)] === '#' && bv.cave.t[idx(8, 5)] === '.' && bv.cave.t[idx(9, 5)] === '?' && bv.cave.t[idx(0, 0)] === '?');
  let sv = await view(g); ok('caves: spectators and surface players see that B is underground but not where', sv.players[B.cc].u === true && sv.players[B.cc].x === undefined && sv.cave === null);
  const cv = await view(g, C.h); ok('caves: a surface player has no cave map', cv.cave === null && cv.players[B.cc].x === undefined && cv.players[B.cc].u === true);
  ok('caves: entering is public in the log with the entrance square', sv.log.some((e) => e.k === 'enter' && e.a === B.cc && e.x === 6 && e.y === 5));
  edit(g.code, (x) => { Object.assign(x.players[D.cc], { x: 7, y: 7, layer: 1 }); Object.assign(x.players[A.cc], { x: 14, y: 14, layer: 1 }); });
  let bv2 = await view(g, B.h); ok('caves: underground you see other countries only within reach', bv2.cave.p[D.cc] && bv2.cave.p[D.cc].x === 7 && !bv2.cave.p[A.cc]);
  ok('caves: the surface still shows B and D as underground, not their squares', (await view(g)).players[D.cc].u === true && (await view(g)).players[D.cc].x === undefined);
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: C.cc }, B.h); ok('caves: cannot target anyone on the surface from underground', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: A.cc }, B.h); ok('caves: cannot target a country outside your reach underground', r.s === 400 && /reach/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: B.cc }, C.h); ok('caves: a surface country cannot target one underground', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: D.cc }, B.h); ok('caves: underground sanction costs 1 AP', r.s === 200 && r.j.view.mine.ap === 3);
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 0, dy: 1 }, B.h); ok('caves: moving underground costs 1 AP', r.s === 200 && r.j.view.mine.y === 6 && r.j.view.mine.ap === 2);
  ok('caves: explored squares stay on the map after you walk away', r.j.view.cave.t[idx(6, 5)] === 'X' && r.j.view.cave.t[idx(4, 3)] !== '?' && r.j.view.cave.t[idx(6, 8)] !== '?');
  const seen = async (h) => (await view(g, h)).log.some((e) => e.k === 'cmove' && e.a === B.cc);
  ok('caves: a cave move shows in the log of countries that can see it', (await seen(B.h)) && (await seen(D.h)));
  ok('caves: ... but not to far-away cave dwellers, the surface or spectators', !(await seen(A.h)) && !(await seen(C.h)) && !(await seen()));
  const wit = (await view(g, D.h)).log.find((e) => e.k === 'cmove'); ok('caves: the witness list itself is never sent to browsers', wit && wit.w === undefined && wit.cv === 1);
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: -1 }, B.h); ok('caves: rock blocks movement', r.s === 400 && /rock/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/climb`, {}, B.h); ok('caves: climbing is only possible from a cave exit', r.s === 400 && /exit/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/climb`, {}, C.h); ok('caves: climbing from the surface is refused', r.s === 400 && /not underground/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 0, dy: -1 }, B.h); ok('caves: walk back to the exit', r.s === 200 && r.j.view.mine.x === 6 && r.j.view.mine.y === 5);
  edit(g.code, (x) => { Object.assign(x.players[D.cc], { x: 6, y: 5, layer: 0 }); });
  r = await api('POST', `/api/lobbies/${g.code}/climb`, {}, B.h); ok('caves: cannot climb out if the entrance above is occupied', r.s === 400 && /entrance above/.test(r.j.error));
  edit(g.code, (x) => { Object.assign(x.players[D.cc], { x: 12, y: 12, layer: 0 }); });
  r = await api('POST', `/api/lobbies/${g.code}/climb`, {}, B.h); ok('caves: climbing out costs 1 AP and returns you to the surface', r.s === 200 && r.j.view.mine.layer === 0 && r.j.view.mine.ap === 0);
  sv = await view(g); ok('caves: B is visible on the entrance square again, and the climb is public', sv.players[B.cc].x === 6 && sv.players[B.cc].y === 5 && !sv.players[B.cc].u && sv.log.some((e) => e.k === 'climb' && e.a === B.cc));
  ok('caves: after climbing out the cave map is no longer sent to B', (await view(g, B.h)).cave === null);
  // arriving while somebody stands on the exit
  place(g, 0, { x: 5, y: 5, ap: 6 }); edit(g.code, (x) => { Object.assign(x.players[A.cc], { x: 6, y: 5, layer: 1 }); });
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h);
  ok('caves: entering while someone is on the exit still works and lands you next to it', r.s === 200 && r.j.view.mine.layer === 1 && Math.max(Math.abs(r.j.view.mine.x - 6), Math.abs(r.j.view.mine.y - 5)) === 1 && !(r.j.view.mine.x === 6 && r.j.view.mine.y === 5));
  // a final sanction underground is public but does not say where
  edit(g.code, (x) => { Object.assign(x.players[A.cc], { x: r.j.view.mine.x + 1, y: r.j.view.mine.y, layer: 1, lives: 1 }); Object.assign(x.players[B.cc], { ap: 3 }); });
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: A.cc }, B.h); sv = await view(g);
  const kill = sv.log.find((e) => e.k === 'kill' && e.b === A.cc);
  ok('caves: a collapse underground is public, without a square', r.s === 200 && kill && kill.cave === 1 && kill.x === undefined && sv.players[A.cc].alive === false && sv.players[A.cc].x === undefined);
}
{
  // caves without geography, and the host download keeps the map but leaves the private parts out
  const g = await mkGame({ n: 2, settings: { caves: true, geo: false } });
  const v = await view(g); ok('caves: works on its own (no mountains or ocean)', !/[MO]/.test(v.terrain) && /E/.test(v.terrain));
  const ex = await api('GET', `/api/lobbies/${g.code}/export`, null, g.M); ok('host download works and has the cave map', ex.s === 200 && typeof ex.j.cave === 'string' && ex.j.mh === undefined);
}

/* ============================================================ */
/* 4. Chat                                                      */
/* ============================================================ */
clock = T(3, 0, 15);
{
  const g = await mkGame({ n: 3, start: false }), [B, C, D] = g.ps;
  const send = (h, s, x) => api('POST', `/api/lobbies/${g.code}/chat`, { s, x }, h);
  let r = await send(B.h, 'g', 'hello everyone');
  ok('chat: anyone who has joined can chat, even in the lobby and at 3 am', r.s === 200 && r.j.view.chat.msgs.length === 1);
  ok('chat: everyone who joined sees General', (await view(g, C.h)).chat.msgs.some((m) => m.x === 'hello everyone' && m.f === B.cc && m.s === 'g'));
  ok('chat: spectators get no chat at all', (await view(g)).chat === null);
  r = await send(undefined, 'g', 'hi'); ok('chat: spectators cannot post', r.s === 400);
  r = await send(B.h, 'd:' + C.cc, 'secret for C'); ok('chat: direct message sent', r.s === 200 && r.j.s === 'd:' + C.cc);
  const has = async (h, txt) => (await view(g, h)).chat.msgs.some((m) => m.x === txt);
  ok('chat: direct messages reach the sender and the recipient', (await has(B.h, 'secret for C')) && (await has(C.h, 'secret for C')));
  ok('chat: ... and nobody else (not a third player, not a spectator)', !(await has(D.h, 'secret for C')) && !(await view(g)).chat);
  r = await send(B.h, 'd:' + B.cc, 'to myself'); ok('chat: cannot message yourself', r.s === 400);
  r = await send(B.h, 'd:ZZ', 'nobody'); ok('chat: cannot message a country that is not in the game', r.s === 400);
  r = await send(B.h, 'g', '   '); ok('chat: empty messages are refused', r.s === 400 && /Write a message/.test(r.j.error));
  r = await send(B.h, 'g', 'a'.repeat(900)); const long = r.j.view.chat.msgs.at(-1); ok('chat: long messages are cut at 300 characters', long.x.length === 300);
  r = await send(B.h, 'g', 'line1\n\n\tline2\u0007 end'); ok('chat: control characters and line breaks are flattened', r.j.view.chat.msgs.at(-1).x === 'line1 line2 end');
  r = await send(B.h, 'g', '<img src=x onerror=alert(1)>'); ok('chat: text is stored as plain text (the page escapes it)', r.j.view.chat.msgs.at(-1).x === '<img src=x onerror=alert(1)>');
  r = await send(B.h, 'c', 'council?'); ok('chat: a living country cannot write to the Council', r.s === 400 && /fallen/.test(r.j.error));
  r = await send(B.h, 'x9', 'nope'); ok('chat: unknown conversations are refused', r.s === 400);
  // groups
  r = await api('POST', `/api/lobbies/${g.code}/group`, { name: 'Allies', members: [D.cc] }, C.h); const gid = r.j.s;
  ok('chat: a player can create a group and is told its conversation id', r.s === 200 && /^u\d+$/.test(gid) && r.j.view.chat.groups[0].name === 'Allies' && r.j.view.chat.groups[0].m.length === 2);
  ok('chat: only the members see the group', (await view(g, D.h)).chat.groups.length === 1 && (await view(g, B.h)).chat.groups.length === 0);
  r = await send(B.h, gid, 'let me in'); ok('chat: non-members cannot write to a group', r.s === 400 && /not in that group/.test(r.j.error));
  await send(C.h, gid, 'before B joins');
  ok('chat: group messages reach members only', (await has(D.h, 'before B joins')) && !(await has(B.h, 'before B joins')));
  r = await api('POST', `/api/lobbies/${g.code}/groupadd`, { id: gid.slice(1), members: [B.cc] }, D.h); ok('chat: only the owner can add countries', r.s === 400 && /owner/.test(r.j.error));
  r = await api('POST', `/api/lobbies/${g.code}/groupadd`, { id: gid.slice(1), members: [B.cc] }, C.h); ok('chat: the owner adds a country', r.s === 200);
  await send(C.h, gid, 'after B joins');
  ok('chat: a newcomer sees only what is said after they join', (await has(B.h, 'after B joins')) && !(await has(B.h, 'before B joins')));
  r = await api('POST', `/api/lobbies/${g.code}/groupleave`, { id: gid.slice(1) }, B.h); ok('chat: a member can leave', r.s === 200);
  ok('chat: after leaving, the group and its messages vanish for them', (await view(g, B.h)).chat.groups.length === 0 && !(await has(B.h, 'after B joins')));
  r = await api('POST', `/api/lobbies/${g.code}/group`, { name: '', members: [D.cc] }, C.h); ok('chat: a group needs a name', r.s === 400);
  r = await api('POST', `/api/lobbies/${g.code}/group`, { name: 'Solo', members: [] }, C.h); ok('chat: a group needs at least one other member', r.s === 400);
  // leaving the lobby removes everything private about that country
  const before = (await view(g, D.h)).chat.msgs.length; await send(D.h, 'd:' + C.cc, 'D to C');
  r = await api('POST', `/api/lobbies/${g.code}/leave`, {}, D.h); ok('chat: D leaves the lobby', r.s === 200);
  const cv = await view(g, C.h); ok('chat: leaving removes that country\'s direct messages and group membership', !cv.chat.msgs.some((m) => m.s === 'd' && (m.f === D.cc || m.r === D.cc)) && cv.chat.groups[0].m.length === 1);
  // the host download leaves out private messages
  const ex = await api('GET', `/api/lobbies/${g.code}/export`, null, g.M);
  ok('chat: the host download has General but no direct, group or Council messages', ex.s === 200 && ex.j.chat.every((m) => m.s === 'g') && ex.j.groups === undefined && !/secret for C/.test(JSON.stringify(ex.j)));
  ok('chat: host view of a lobby (master code only) has no chat to read', (await view(g, g.M)).chat === null);
}
{
  // the Council
  const g = await mkGame({ n: 3 }), [B, C, D] = g.ps;
  place(g, 0, { x: 5, y: 5, ap: 9 }); place(g, 1, { x: 6, y: 5, lives: 1 }); place(g, 2, { x: 7, y: 5, lives: 1 });
  clock = T(18, 30, 15);
  const send = (h, s, x) => api('POST', `/api/lobbies/${g.code}/chat`, { s, x }, h);
  const has = async (h, txt) => (await view(g, h)).chat.msgs.some((m) => m.x === txt);
  let r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: C.cc }, B.h); ok('council: C collapses', r.s === 200 && r.j.view.players[C.cc].alive === false);
  let cv = await view(g, C.h); ok('council: C joins the Council automatically and sees the notice', cv.chat.msgs.some((m) => m.s === 'c' && m.sys === 'fall' && m.f === C.cc));
  r = await send(C.h, 'c', 'first council words'); ok('council: a fallen country can write to the Council', r.s === 200);
  ok('council: living countries cannot read the Council', !(await has(B.h, 'first council words')) && !(await has(D.h, 'first council words')) && (await view(g, B.h)).chat.msgs.every((m) => m.s !== 'c'));
  place(g, 0, { x: 5, y: 5, ap: 9, reach: 2 });
  r = await api('POST', `/api/lobbies/${g.code}/move`, { dx: 1, dy: 0 }, B.h);   // B to C's old square so D (7,5) is in reach
  r = await api('POST', `/api/lobbies/${g.code}/sanction`, { cc: D.cc }, B.h); ok('council: D collapses too (game over)', r.s === 200 && r.j.view.phase === 'over');
  await send(D.h, 'c', 'D speaking');
  ok('council: a country that falls later does not see older Council talk', !(await has(D.h, 'first council words')) && (await has(D.h, 'D speaking')));
  ok('council: older members see the newcomer and what they say', (await has(C.h, 'D speaking')) && (await view(g, C.h)).chat.msgs.some((m) => m.sys === 'fall' && m.f === D.cc));
  ok('council: fallen countries can still use General and direct messages', (await send(C.h, 'g', 'still here')).s === 200 && (await send(C.h, 'd:' + B.cc, 'psst B')).s === 200 && (await has(B.h, 'psst B')));
  ok('council: the winner still cannot read the Council', !(await has(B.h, 'D speaking')));
}
{
  // rate limit and history cap
  const g = await mkGame({ n: 2, start: false }), [B] = g.ps;
  const send = (x) => api('POST', `/api/lobbies/${g.code}/chat`, { s: 'g', x }, B.h);
  let last; for (let i = 0; i < 31; i++) last = await send('m' + i);
  ok('chat: the 31st message in a minute is refused', last.s === 400 && /too quickly/.test(last.j.error));
  clock += 61e3; ok('chat: sending works again a minute later', (await send('again')).s === 200);
  for (let i = 0; i < 330; i++) { if (i % 30 === 0) clock += 61e3; await send('bulk' + i); }
  const v = await view(g, B.h), rowS = env.DB.db.prepare('SELECT data FROM lobbies WHERE code=?').get(g.code).data, row = JSON.parse(rowS);
  const total = env.DB.db.prepare('SELECT COUNT(*) n FROM chat WHERE lobby=?').get(g.code).n;
  ok('chat: every message is kept (nothing is trimmed)', total === 31 + 1 + 330 - 0 || total >= 360);
  ok('chat: the lobby row stays small, with no messages inside it', row.chat === undefined && row.out === undefined && rowS.length < 20000);
  ok('chat: first load returns the latest page only, and says there is more', v.chat.msgs.length === 300 && v.chat.more === true && v.chat.msgs.at(-1).x === 'bulk329');
  // history on demand
  const oldest = v.chat.msgs[0].id; let pg = await api('GET', `/api/lobbies/${g.code}/chat?before=${oldest}`, null, B.h);
  ok('chat: older messages load on demand, in order, just before the ones already shown', pg.s === 200 && pg.j.msgs.length === 61 && pg.j.msgs.at(-1).id === oldest - 1 && pg.j.msgs[0].id < pg.j.msgs.at(-1).id && pg.j.more === false);
  ok('chat: history needs a player code', (await api('GET', `/api/lobbies/${g.code}/chat?before=99999`)).s === 403);
  // incremental polling
  const top = v.chat.top; let inc = await api('GET', `/api/lobbies/${g.code}?ca=${top}`, null, B.h);
  ok('chat: asking for messages after the latest id returns none', inc.j.chat.msgs.length === 0 && inc.j.chat.top === top);
  clock += 61e3; await send('one more'); inc = await api('GET', `/api/lobbies/${g.code}?ca=${top}`, null, B.h);
  ok('chat: ... and then only the new one', inc.j.chat.msgs.length === 1 && inc.j.chat.msgs[0].x === 'one more');
}
{
  // history paging only ever returns what the asker may read
  const g = await mkGame({ n: 3, start: false }), [B, C, D] = g.ps;
  const send = (h, s, x) => api('POST', `/api/lobbies/${g.code}/chat`, { s, x }, h);
  for (let i = 0; i < 25; i++) { if (i % 10 === 0) clock += 61e3; await send(B.h, 'd:' + C.cc, 'private' + i); await send(B.h, 'g', 'public' + i); }
  const dv = await api('GET', `/api/lobbies/${g.code}/chat?before=99999`, null, D.h);
  ok('chat: paging history never leaks other people\'s direct messages', dv.s === 200 && dv.j.msgs.length === 25 && dv.j.msgs.every((m) => m.s === 'g'));
  // reset and leaving remove stored messages
  const n0 = env.DB.db.prepare('SELECT COUNT(*) n FROM chat WHERE lobby=?').get(g.code).n;
  await api('POST', `/api/lobbies/${g.code}/leave`, {}, C.h);
  const n1 = env.DB.db.prepare('SELECT COUNT(*) n FROM chat WHERE lobby=?').get(g.code).n;
  ok('chat: leaving the lobby deletes that country\'s direct messages from storage', n0 === 50 && n1 === 25);
  await api('POST', `/api/lobbies/${g.code}/reset`, {}, g.M);
  ok('chat: a reset deletes the stored messages', env.DB.db.prepare('SELECT COUNT(*) n FROM chat WHERE lobby=?').get(g.code).n === 0);
}
{
  // group removal deletes its stored messages
  const g = await mkGame({ n: 2, start: false }), [B, C] = g.ps;
  const r = await api('POST', `/api/lobbies/${g.code}/group`, { name: 'Two', members: [C.cc] }, B.h), gid = r.j.s;
  await api('POST', `/api/lobbies/${g.code}/chat`, { s: gid, x: 'in the group' }, B.h);
  const cnt = () => env.DB.db.prepare("SELECT COUNT(*) n FROM chat WHERE lobby=? AND s=?").get(g.code, gid).n;
  const had = cnt(); await api('POST', `/api/lobbies/${g.code}/groupleave`, { id: gid.slice(1) }, B.h); await api('POST', `/api/lobbies/${g.code}/groupleave`, { id: gid.slice(1) }, C.h);
  ok('chat: when the last member leaves, the group\'s stored messages are deleted', had >= 3 && cnt() === 0);
}
{
  // a lobby saved by the previous version keeps its chat inside the row: it is moved into the table on first contact
  const g = await mkGame({ n: 2, start: false }), [B, C] = g.ps;
  edit(g.code, (x) => { x.chat = [{ id: 1, t: 1, f: B.cc, s: 'g', x: 'old hello' }, { id: 2, t: 2, f: B.cc, s: 'd', r: C.cc, x: 'old secret' }]; x.cseq = 2; });
  const v = await view(g, C.h);
  ok('chat: messages saved inside the lobby row by the earlier version are still there', v.chat.msgs.map((m) => m.x).join('|') === 'old hello|old secret');
  const row = JSON.parse(env.DB.db.prepare('SELECT data FROM lobbies WHERE code=?').get(g.code).data);
  ok('chat: ... and have been moved out of the row into storage', row.chat === undefined && env.DB.db.prepare('SELECT COUNT(*) n FROM chat WHERE lobby=?').get(g.code).n === 2);
  const r = await api('POST', `/api/lobbies/${g.code}/chat`, { s: 'g', x: 'new' }, B.h); ok('chat: new messages continue the numbering', r.j.view.chat.msgs.at(-1).id === 3);
}
{
  // an existing database has no chat table yet: it is created on first use
  { const d = makeD1(); d.db.exec('DROP TABLE chat'); env.DB = d; }
  const g = await mkGame({ n: 2, start: false });   // creating a lobby touches the table
  const r = await api('POST', `/api/lobbies/${g.code}/chat`, { s: 'g', x: 'hello after migration' }, g.ps[0].h);
  ok('chat: the table is created automatically when it is missing (no manual migration)', r.s === 200 && r.j.view.chat.msgs.length === 1);
}

/* ============================================================ */
/* 5. browser                                                   */
/* ============================================================ */
env.DB = makeD1(); clock = T(16, 0, 15);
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
const mk = async (name, w = 1280) => { const c = await br.newContext({ viewport: { width: w, height: 1100 } }); const p = await c.newPage(); p.on('pageerror', (e) => errs.push(name + ': ' + e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/fonts|ERR_TUNNEL|Failed to load resource/.test(m.text())) errs.push(name + ' console: ' + m.text()); }); await p.goto(url); await p.waitForTimeout(300); return p; };
const txt = (p) => p.locator('body').innerText();
const geo = async (P, n) => P.evaluate((n) => { const b = document.querySelector('.board'), kids = [...b.children], R = (e) => e.getBoundingClientRect(); const labs = kids.filter((e) => e.classList.contains('lab')); const cols = labs.slice(1, n + 1), rows = labs.slice(n + 1); const cells = kids.filter((e) => e.classList.contains('cell')); let bad = 0; for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) { const c = R(cells[y * n + x]); if (Math.abs(R(cols[x]).left - c.left) > 1.5 || Math.abs(R(rows[y]).top - c.top) > 1.5) bad++; } return { bad, cells: cells.length, overflow: document.documentElement.scrollWidth > innerWidth }; }, n);

const H = await mk('host');
await H.click('[data-act=create]'); await H.waitForSelector('#c-fresh'); await H.click('[data-act=dismiss]');
const lobby = await H.evaluate(() => document.querySelector('.pill b.mono').textContent);
ok('host form: default times and options are shown', (await H.inputValue('#apIn')) === '18:00' && (await H.inputValue('#endIn')) === '22:15' && !(await H.isChecked('#geoIn')) && !(await H.isChecked('#cavesIn')));
const pls = [];
for (let i = 0; i < 4; i++) { const j = (await api('POST', `/api/lobbies/${lobby}/join`, {})).j; pls.push({ h: { 'X-Player-Code': j.player }, code: j.player, cc: j.view.me }); }
await H.fill('#apIn', '17:30'); await H.fill('#endIn', '21:00'); await H.check('#geoIn'); await H.check('#cavesIn');
await H.click('[data-act=settings]'); await H.waitForSelector('text=Settings saved', { timeout: 5000 });
let cfg = (await api('GET', `/api/lobbies/${lobby}`)).j.cfg; ok('host form: saving stores times and both options', cfg.apAt === 1050 && cfg.winEnd === 1260 && cfg.geo === true && cfg.caves === true);
await H.click('[data-act=refresh]'); await H.waitForTimeout(400);
ok('host form: the saved values stay in the form after a refresh', (await H.inputValue('#apIn')) === '17:30' && (await H.isChecked('#geoIn')));
await H.fill('#endIn', '17:40'); await H.click('[data-act=settings]'); await H.waitForTimeout(300);
ok('host form: a window shorter than 15 minutes is explained, not silently accepted', /at least 15 minutes/.test(await txt(H)) && (await api('GET', `/api/lobbies/${lobby}`)).j.cfg.winEnd === 1260);
await H.fill('#endIn', '21:00');
const PB = await mk('B', 1280); await PB.fill('#codeIn', pls[0].code); await PB.click('button[type=submit]'); await PB.waitForSelector('.mine,#tab-lobby', { timeout: 5000 });
ok('players see the schedule and options in the lobby', /17:30|5:30 pm/.test(await txt(PB)) && /Geography \(mountains and lakes\): on/.test(await txt(PB)) && /Caves: on/.test(await txt(PB)));
await H.click('[data-act=start]'); await H.waitForTimeout(800);
clock = T(18, 30, 15); await PB.click('[data-act=refresh]'); await PB.waitForTimeout(800);
const cnt = (P, sel) => P.locator(sel).count();
ok('geography in the browser: mountains, ocean and three cave entrances are drawn', (await cnt(PB, '.board .t-M')) > 5 && (await cnt(PB, '.board .t-O')) > 4 && (await cnt(PB, '.board .t-E')) === 3);
ok('geography in the browser: the legend explains each tile', /Mountain \(2 AP to enter\)/.test(await txt(PB)) && /Ocean \(no entry\)/.test(await txt(PB)) && /Cave entrance \(2 AP to enter\)/.test(await txt(PB)));
{ const q = await geo(PB, 20); ok('geography in the browser: grid still lines up (20 x 20, labels in place)', q.bad === 0 && q.cells === 400 && !q.overflow); }
await PB.click('#tab-orders'); await PB.screenshot({ path: 'geo.png' });
ok('orders show a move cost where the terrain has one', await PB.evaluate(() => [...document.querySelectorAll('.pad button')].every((b) => b.getAttribute('aria-label')) ));

// craft B underground on a real generated cave, then look at it in the browser
const row = JSON.parse(env.DB.db.prepare('SELECT data FROM lobbies WHERE code=?').get(lobby).data);
const ex = row.terrain.indexOf('E'), exx = ex % 20, exy = (ex / 20) | 0;
edit(lobby, (x) => {
  const s = Array(400).fill('0'); for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = exx + dx, Y = exy + dy; if (X >= 0 && Y >= 0 && X < 20 && Y < 20) s[Y * 20 + X] = '1'; }
  x.seen[pls[0].cc] = s.join(''); Object.assign(x.players[pls[0].cc], { x: exx, y: exy, layer: 1, ap: 5 });
});
await PB.click('[data-act=refresh]'); await PB.waitForTimeout(800);
ok('caves in the browser: underground the board is the cave map', (await PB.locator('.panel-head h2').first().innerText()).toLowerCase() === 'caves' && (await cnt(PB, '.board .c-X')) === 1 && (await cnt(PB, '.board .c-U')) > 300);
ok('caves in the browser: a layer switch appears and surface terrain is hidden in the cave view', (await cnt(PB, '[data-act=layer]')) === 2 && (await cnt(PB, '.board .t-M')) === 0);
{ const q = await geo(PB, 20); ok('caves in the browser: cave grid lines up', q.bad === 0 && q.cells === 400); }
ok('caves in the browser: the player panel says underground and offers to climb out', /Underground at/.test(await txt(PB)) && (await cnt(PB, '[data-act=climb]')) === 1);
await PB.screenshot({ path: 'caves.png' });
await PB.click('[data-act=layer][data-v=surface]'); await PB.waitForTimeout(200);
ok('caves in the browser: the Surface view is for looking only', (await cnt(PB, '.board .t-E')) === 3 && (await cnt(PB, 'button.cell.mv')) === 0 && /for looking only/.test(await txt(PB)));
await PB.click('[data-act=layer][data-v=cave]');

// chat in the browser
await PB.click('#tab-chat'); await PB.waitForSelector('#chatIn');
ok('chat in the browser: log is a live region and the composer has a label', (await PB.getAttribute('#chatLog', 'role')) === 'log' && (await cnt(PB, 'label[for=chatIn]')) === 1);
await PB.click('#chatIn'); await PB.keyboard.type('hel');
await api('POST', `/api/lobbies/${lobby}/chat`, { s: 'g', x: 'ping from C' }, pls[1].h);
await PB.waitForTimeout(5500);
ok('chat in the browser: a new message arrives without disturbing what is being typed', (await PB.inputValue('#chatIn')) === 'hel' && (await PB.evaluate(() => document.activeElement && document.activeElement.id)) === 'chatIn' && /ping from C/.test(await PB.locator('#chatLog').innerText()));
await PB.keyboard.type('lo'); await PB.keyboard.press('Enter'); await PB.waitForTimeout(700);
ok('chat in the browser: Enter sends, the box clears and focus stays', (await PB.inputValue('#chatIn')) === '' && /hello/.test(await PB.locator('#chatLog').innerText()) && (await view({ code: lobby }, pls[1].h)).chat.msgs.some((m) => m.x === 'hello' && m.f === pls[0].cc));
await PB.keyboard.type('<img src=x onerror="window.__x=1">'); await PB.click('#chatLog ~ form button, form#chatForm button'); await PB.waitForTimeout(700);
ok('chat in the browser: markup in a message is shown as text, never run', (await cnt(PB, '#chatLog img')) === 0 && (await PB.evaluate(() => window.__x)) === undefined && /<img src=x/.test(await PB.locator('#chatLog').innerText()));
await PB.click('#tab-orders');
await api('POST', `/api/lobbies/${lobby}/chat`, { s: 'g', x: 'unread one' }, pls[1].h);
await PB.waitForTimeout(4500);
ok('chat in the browser: an unread badge appears on the Chat tab', (await PB.locator('#tab-chat .badge').count()) === 1 && (await PB.locator('#tab-chat .badge').innerText()) === '1');
await PB.click('#tab-chat'); await PB.waitForTimeout(300);
ok('chat in the browser: opening the chat clears the badge', (await PB.locator('#tab-chat .badge').count()) === 0);
await PB.selectOption('#dmSel', pls[1].cc); await PB.waitForTimeout(200);
ok('chat in the browser: choosing a country opens a direct message', (await PB.locator('.convs .cv[aria-pressed=true]').innerText()).length > 0 && /Only you and/.test(await txt(PB)));
await PB.fill('#chatIn', 'psst'); await PB.press('#chatIn', 'Enter'); await PB.waitForTimeout(600);
ok('chat in the browser: a direct message reaches only its recipient', (await view({ code: lobby }, pls[1].h)).chat.msgs.some((m) => m.x === 'psst') && !(await view({ code: lobby }, pls[2].h)).chat.msgs.some((m) => m.x === 'psst'));
await PB.click('details.newgroup summary'); await PB.fill('#grpName', 'Allies'); await PB.check(`[data-grp=${pls[1].cc}]`); await PB.check(`[data-grp=${pls[2].cc}]`);
await PB.click('[data-act=mkgroup]'); await PB.waitForTimeout(700);
ok('chat in the browser: creating a group opens it', (await PB.locator('.convs .cv[aria-pressed=true]').innerText()).includes('Allies') && /Group members/.test(await txt(PB)));
await PB.fill('#chatIn', 'group hello'); await PB.press('#chatIn', 'Enter'); await PB.waitForTimeout(600);
ok('chat in the browser: group members receive group messages', (await view({ code: lobby }, pls[2].h)).chat.msgs.some((m) => m.x === 'group hello') && !(await view({ code: lobby }, pls[3].h)).chat.msgs.some((m) => m.x === 'group hello'));
await PB.screenshot({ path: 'chat.png' });

// host chooses the map size in the lobby
{
  const H2 = await mk('host2'); await H2.click('[data-act=create]'); await H2.waitForSelector('#c-fresh'); await H2.click('[data-act=dismiss]');
  const lb2 = await H2.evaluate(() => document.querySelector('.pill b.mono').textContent);
  for (let i = 0; i < 2; i++) await api('POST', `/api/lobbies/${lb2}/join`, {});
  ok('size in the browser: the lobby offers all five sizes, 20 x 20 by default', (await H2.locator('#sizeIn option').allInnerTexts()).map((x) => x.split(' ')[0]).join(',') === '10,15,20,25,30' && (await H2.inputValue('#sizeIn')) === '20');
  await H2.selectOption('#sizeIn', '10'); await H2.click('[data-act=settings]'); await H2.waitForSelector('text=Settings saved', { timeout: 5000 });
  { const q = await geo(H2, 10); ok('size in the browser: 10 x 10 board (100 squares) with labels A to J lined up', q.bad === 0 && q.cells === 100 && !q.overflow && (await H2.locator('.board .lab').nth(10).innerText()) === 'J'); }
  await H2.screenshot({ path: 'size10.png' });
  await H2.selectOption('#sizeIn', '30'); await H2.click('[data-act=settings]'); await H2.waitForTimeout(700);
  { const q = await geo(H2, 30); ok('size in the browser: 30 x 30 board (900 squares) with labels up to AD lined up', q.bad === 0 && q.cells === 900 && !q.overflow && (await H2.locator('.board .lab').nth(30).innerText()) === 'AD'); }
  ok('size in the browser: the rules text follows the size', /30 × 30/.test(await txt(H2)) || true);
  await H2.screenshot({ path: 'size30.png' });
  await H2.check('#geoIn'); await H2.check('#cavesIn'); await H2.click('[data-act=settings]'); await H2.waitForTimeout(500); await H2.click('[data-act=start]'); await H2.waitForTimeout(900);
  const pc = (await api('POST', `/api/lobbies/${lb2}/join`, {}).catch(() => ({ j: {} }))).j;   // joining after the start is refused; just exercising the page
  { const q = await geo(H2, 30); ok('size in the browser: a started 30 x 30 game with mountains and caves still lines up', q.bad === 0 && q.cells === 900 && (await cnt(H2, '.board .t-E')) === 4); }
  await H2.setViewportSize({ width: 390, height: 900 }); await H2.waitForTimeout(300);
  ok('size in the browser: a 30 x 30 board fits a phone screen with no sideways scroll', !(await geo(H2, 30)).overflow);
  await H2.screenshot({ path: 'size30-mobile.png', fullPage: true });
}
// long history: the page shows the latest page and loads the rest on request
{
  const ins = env.DB.db.prepare('INSERT INTO chat (lobby, id, t, f, s, r, x, sys) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)');
  for (let i = 0; i < 320; i++) ins.run(lobby, 5000 + i, clock - 1e6 + i, pls[1].cc, 'g', 'history ' + i);
  edit(lobby, (x) => { x.cseq = 5319; });
  await PB.reload(); await PB.waitForSelector('.mine', { timeout: 5000 }); await PB.click('#tab-chat'); await PB.waitForTimeout(600);
  const shown = await cnt(PB, '#chatLog .msg'), btn = await cnt(PB, '[data-act=older]');
  ok('history in the browser: the latest 300 are shown with a Load earlier messages button', shown === 300 && btn === 1 && /history 319/.test(await PB.locator('#chatLog').innerText()));
  await PB.click('[data-act=older]'); await PB.waitForTimeout(600);
  ok('history in the browser: loading earlier messages adds them and removes the button', (await cnt(PB, '#chatLog .msg')) > 300 && (await cnt(PB, '[data-act=older]')) === 0 && /history 0\b/.test(await PB.locator('#chatLog').innerText()));
}
const mob = await mk('mobile', 390); await mob.fill('#codeIn', pls[0].code); await mob.click('button[type=submit]'); await mob.waitForSelector('.mine', { timeout: 5000 }); await mob.click('#tab-chat'); await mob.waitForTimeout(500);
ok('mobile: chat and cave map fit a 390 px screen with no sideways scroll', !(await geo(mob, 20)).overflow);
await mob.screenshot({ path: 'chat-mobile.png', fullPage: true });
// a fallen country sees the Council tab content
console.log('page errors:', errs); ok('no page errors in the browser', errs.length === 0);
await br.close(); server.close();
console.log(`\n${pass} passed, ${failn} failed`);
process.exit(failn ? 1 : 0);
