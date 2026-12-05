/* Alliances game rules. Pure functions, no I/O, safe for the Workers runtime. */
export const LOGMAX = 400;

/* ---------- game settings: change the numbers here ----------
 * Every lobby stores the settings it was created with, so editing DEFAULT_CFG only affects lobbies created (or reset)
 * after you deploy. Lobbies created by an earlier version have no stored settings and keep LEGACY_CFG for their whole life,
 * which is what makes updating a live site safe: running games never change their rules mid-game.
 *   size    map is size x size squares
 *   apAt    minute of the day (game time zone) when every country gets +1 AP; 18 * 60 = 6:00 pm
 *   winEnd  minute of the day when the action window closes (it opens at apAt)
 *   loot    true: a collapsed country's AP pass to the country that delivered the final sanction; false: they are lost
 *   geo     Geography option: procedurally generated mountains and lakes (the host switches it on before the game starts)
 *   caves   Caves option: a second map underneath, reached through cave entrances (the host switches it on before the game starts)
 * The host can also change apAt and winEnd from the app, in the lobby or during a game. Lobbies created by older versions have
 * no geo or caves setting, which counts as off.
 */
export const DEFAULT_CFG = { size: 20, apAt: 18 * 60, winEnd: 22 * 60 + 15, loot: false, geo: false, caves: false };
export const MAP_SIZES = [10, 15, 20, 25, 30];
export const MIN_WINDOW = 15, MOUNTAIN_COST = 2, ENTRANCE_COST = 2, TEXTMAX = 300, GROUPMAX = 40;
export const LEGACY_CFG = { size: 25, apAt: 20 * 60, winEnd: 22 * 60 + 15, loot: true };
export const cfgOf = (L) => L.cfg || LEGACY_CFG;
export const START_STABILITY = 3, START_REACH = 2, EXTEND_COST = 2;
export const DEFAULT_TZ = 'America/Chicago';
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODES = 'AF AL DZ AD AO AG AR AM AU AT AZ BS BH BD BB BY BE BZ BJ BT BO BA BW BR BN BG BF BI CV KH CM CA CF TD CL CN CO KM CG CD CR CI HR CU CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HU IS IN ID IR IQ IE IL IT JM JP JO KZ KE KI KP KR KW KG LA LV LB LS LR LY LI LT LU MG MW MY MV ML MT MH MR MU MX FM MD MC MN ME MA MZ MM NA NR NP NL NZ NI NE NG MK NO OM PK PW PA PG PY PE PH PL PT QA RO RU RW KN LC VC WS SM ST SA SN RS SC SL SG SK SI SB SO ZA SS ES LK SD SR SE CH SY TJ TZ TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VE VN YE ZM ZW VA PS'.split(' ');

let dn = null; try { dn = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (e) { /* names fall back to codes */ }
export const cname = (cc) => { try { return (dn && dn.of(cc)) || cc; } catch (e) { return cc; } };
export const colL = (i) => (i < 26 ? String.fromCharCode(65 + i) : 'A' + String.fromCharCode(65 + i - 26));   // A to Z, then AA, AB ...
const coord = (x, y) => colL(x) + (y + 1);

/* ---------- randomness and codes (WebCrypto) ---------- */
export function randInt(n) {
  const limit = Math.floor(4294967296 / n) * n, a = new Uint32Array(1);
  do { crypto.getRandomValues(a); } while (a[0] >= limit);
  return a[0] % n;
}
export function randCode(n) { let s = ''; for (let i = 0; i < n; i++) s += ALPHA[randInt(ALPHA.length)]; return s; }
export const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const fmtCode = (s) => (s.match(/.{1,5}/g) || []).join('-');
export async function hashCode(kind, lobby, norm) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(kind + ':' + lobby + ':' + norm));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
}

/* ---------- time (all rules run in the game's time zone) ---------- */
const fmtCache = {};
function parts(ms, tz) {
  let f = fmtCache[tz];
  if (!f) f = fmtCache[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const o = {}; for (const p of f.formatToParts(ms)) if (p.type !== 'literal') o[p.type] = +p.value;
  if (o.hour === 24) o.hour = 0; return o;
}
export const dayIdx = (ms, tz) => { const p = parts(ms, tz); return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 864e5); };
export const minsOf = (ms, tz) => { const p = parts(ms, tz); return p.hour * 60 + p.minute + p.second / 60; };
export const grantDay = (ms, tz, apAt) => dayIdx(ms, tz) - (minsOf(ms, tz) < apAt ? 1 : 0);
export const windowOpen = (ms, tz, cfg) => { const m = minsOf(ms, tz); return m >= cfg.apAt && m < cfg.winEnd; };
export function wallToEpoch(day, mins, tz) {
  const base = day * 864e5 + mins * 6e4; let t = base;
  for (let i = 0; i < 3; i++) { const p = parts(t, tz); t += base - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second); }
  return t;
}
export const validTz = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return typeof tz === 'string' && tz.length < 60; } catch (e) { return false; } };

/* ---------- game state ---------- */
export function newLobby(code, mh, tz, t, keep) {
  const L = { code, mh, cfg: Object.assign({}, DEFAULT_CFG, keep || {}), phase: 'lobby', tz, players: {}, jury: {}, log: [], seq: 0, cseq: 0, groups: {}, gseq: 0, terrain: null, cave: null, seen: {}, lastGrant: 0, winner: null, version: 1, created: t, updated: t };
  push(L, t, { k: 'open' }); return L;
}
function push(L, t, e) { L.seq += 1; e.id = L.seq; e.t = t; L.log.push(e); if (L.log.length > LOGMAX) L.log.splice(0, L.log.length - LOGMAX); }
const alives = (L) => Object.keys(L.players).filter((c) => L.players[c].alive);
const dist = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const lay = (p) => p.layer || 0;                                   // 0 = surface, 1 = caves
const occupied = (L, x, y, layer) => alives(L).some((c) => { const q = L.players[c]; return q.x === x && q.y === y && lay(q) === layer; });
const terr = (L, x, y) => (L.terrain ? L.terrain[y * cfgOf(L).size + x] : '.');   // '.' plain, 'M' mountain, 'O' ocean, 'E' cave entrance
const cavePass = (L, x, y) => !!L.cave && L.cave[y * cfgOf(L).size + x] === '.';
/* ---------- map generation ---------- */
const D8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
/* True when every square that is not ocean can be reached from every other one by orthogonal steps, so there are no islands. */
export function landConnected(g, n) {
  let start = -1, total = 0;
  for (let i = 0; i < g.length; i++) if (g[i] !== 'O') { total++; if (start < 0) start = i; }
  if (total === 0) return false;
  const seen = new Uint8Array(g.length), stack = [start]; seen[start] = 1; let c = 0;
  while (stack.length) {
    const i = stack.pop(); c++; const x = i % n, y = (i / n) | 0;
    const nb = [x > 0 ? i - 1 : -1, x < n - 1 ? i + 1 : -1, y > 0 ? i - n : -1, y < n - 1 ? i + n : -1];
    for (const j of nb) if (j >= 0 && !seen[j] && g[j] !== 'O') { seen[j] = 1; stack.push(j); }
  }
  return c === total;
}
/* Surface: mountain ranges (winding ridges) and lakes. A lake square is only added if the land stays in one piece. */
export function genTerrain(n, geo) {
  const g = new Array(n * n).fill('.');
  if (!geo) return g;
  const inb = (x, y) => x >= 0 && y >= 0 && x < n && y < n;
  const range = () => {
    let x = randInt(n), y = randInt(n), d = randInt(8); const len = Math.max(4, Math.round((7 + randInt(6)) * n / 20));
    for (let s = 0; s < len; s++) {
      g[y * n + x] = 'M';
      if (randInt(100) < 40) { const q = D8[(d + (randInt(2) ? 2 : 6)) % 8], px = x + q[0], py = y + q[1]; if (inb(px, py)) g[py * n + px] = 'M'; }
      if (randInt(100) < 30) d = (d + (randInt(2) ? 1 : 7)) % 8;
      x += D8[d][0]; y += D8[d][1]; if (!inb(x, y)) break;
    }
  };
  for (let r = Math.max(2, Math.round(n / 7)); r > 0; r--) range();
  for (let extra = 0; extra < 4 && g.filter((c) => c === 'M').length < Math.round(n * n * 0.04); extra++) range();   // at least about 4% mountains
  const lakes = 2 + randInt(2);
  for (let l = 0; l < lakes; l++) {
    const target = Math.max(3, Math.round((5 + randInt(10)) * n * n / 400)), cells = [];
    for (let tries = 0; tries < 60 && !cells.length; tries++) {
      const i = randInt(n * n);
      if (g[i] === '.') { g[i] = 'O'; if (landConnected(g, n)) cells.push(i); else g[i] = '.'; }
    }
    for (let tries = 0; tries < 400 && cells.length && cells.length < target; tries++) {
      const from = cells[randInt(cells.length)], d = D8[randInt(4) * 2], x = (from % n) + d[0], y = ((from / n) | 0) + d[1];
      if (!inb(x, y) || g[y * n + x] !== '.') continue;
      g[y * n + x] = 'O';
      if (landConnected(g, n)) cells.push(y * n + x); else g[y * n + x] = '.';
    }
  }
  if (!landConnected(g, n)) return new Array(n * n).fill('.');      // cannot happen, kept as a safety net
  return g;
}
/* Caves: wandering tunnels carved from a single start, so every passage is connected to every other one. */
export function genCave(n) {
  const c = new Array(n * n).fill('#'), floor = [], target = Math.floor(n * n * 0.42), D4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const carve = (x, y) => { if (x >= 0 && y >= 0 && x < n && y < n && c[y * n + x] === '#') { c[y * n + x] = '.'; floor.push(y * n + x); } };
  let x = randInt(n), y = randInt(n); carve(x, y);
  for (let guard = 0; floor.length < target && guard < 40000; guard++) {
    if (randInt(30) === 0) { const i = floor[randInt(floor.length)]; x = i % n; y = (i / n) | 0; }
    const d = D4[randInt(4)], nx = x + d[0], ny = y + d[1];
    if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
    x = nx; y = ny; carve(x, y);
    if (randInt(100) < 25) { const e = D4[randInt(4)]; carve(x + e[0], y + e[1]); }
  }
  return c;
}
export function caveConnected(c, n) {
  const g = c.map((ch) => (ch === '.' ? '.' : 'O')); return landConnected(g, n);
}
/* Entrances sit on plain surface squares directly above a cave passage, spread apart from each other. */
function placeEntrances(g, cave, n) {
  const want = Math.max(3, Math.round(n / 7)), cand = [];
  for (let i = 0; i < n * n; i++) if (g[i] === '.' && cave[i] === '.') cand.push(i);
  for (let i = cand.length - 1; i > 0; i--) { const j = randInt(i + 1); [cand[i], cand[j]] = [cand[j], cand[i]]; }
  const cheb = (a, b) => Math.max(Math.abs((a % n) - (b % n)), Math.abs(((a / n) | 0) - ((b / n) | 0))), picks = [];
  for (const gap of [6, 4, 2, 0]) {
    for (const i of cand) if (picks.length < want && !picks.includes(i) && picks.every((j) => cheb(i, j) >= gap)) picks.push(i);
    if (picks.length >= want) break;
  }
  if (!picks.length) for (let i = 0; i < n * n; i++) if (cave[i] === '.' && g[i] !== 'O') { picks.push(i); break; }
  for (const i of picks) g[i] = 'E';
}
export function genMap(n, geo, caves) {
  const g = genTerrain(n, geo); let cave = null;
  if (caves) { cave = genCave(n); placeEntrances(g, cave, n); }
  return { terrain: g.join(''), cave: cave ? cave.join('') : null };
}
/* Squares a player has seen underground are remembered, but other countries are only visible within reach. */
function reveal(L, cc) {
  const p = L.players[cc], n = cfgOf(L).size; L.seen = L.seen || {};
  const s = (L.seen[cc] || '0'.repeat(n * n)).split('');
  for (let dy = -p.reach; dy <= p.reach; dy++) for (let dx = -p.reach; dx <= p.reach; dx++) {
    const x = p.x + dx, y = p.y + dy; if (x >= 0 && y >= 0 && x < n && y < n) s[y * n + x] = '1';
  }
  L.seen[cc] = s.join('');
}
/* Arrival square when going underground: the exit itself, or the nearest free passage if somebody is standing on it. */
function caveArrival(L, x, y) {
  const n = cfgOf(L).size, seen = new Set([y * n + x]), q = [[x, y]];
  for (let h = 0; h < q.length; h++) {
    const [cx, cy] = q[h]; if (!occupied(L, cx, cy, 1)) return [cx, cy];
    for (const d of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + d[0], ny = cy + d[1];
      if (nx >= 0 && ny >= 0 && nx < n && ny < n && !seen.has(ny * n + nx) && cavePass(L, nx, ny)) { seen.add(ny * n + nx); q.push([nx, ny]); }
    }
  }
  return [x, y];
}
const caveWitnesses = (L, a, b) => alives(L).filter((c) => { const q = L.players[c]; return lay(q) === 1 && (dist(q, { x: a[0], y: a[1] }) <= q.reach || dist(q, { x: b[0], y: b[1] }) <= q.reach); });
export const findMine = (L, h) => (h ? Object.keys(L.players).find((c) => L.players[c].h === h) : null);

/* Daily 8 pm grants are applied lazily whenever the lobby is touched. Returns true if anything changed. */
export function applyGrants(L, t) {
  if (L.phase !== 'running') return false;
  const cfg = cfgOf(L), cur = grantDay(t, L.tz, cfg.apAt); if (cur <= L.lastGrant) return false;
  for (let d = L.lastGrant + 1; d <= cur; d++) {
    const when = wallToEpoch(d, cfg.apAt, L.tz), tally = {}; let best = 0, winners = [];
    for (const v of Object.keys(L.jury)) { const tg = L.jury[v]; if (L.players[tg] && L.players[tg].alive) tally[tg] = (tally[tg] || 0) + 1; }
    for (const c of Object.keys(tally)) { if (tally[c] > best) { best = tally[c]; winners = [c]; } else if (tally[c] === best) winners.push(c); }
    for (const c of alives(L)) L.players[c].ap += 1;
    push(L, when, { k: 'grant' });
    if (winners.length === 1) { L.players[winners[0]].ap += 1; push(L, when, { k: 'council', to: winners[0] }); }
    L.jury = {};
  }
  L.lastGrant = cur; return true;
}
export function join(L, h, t) {
  if (L.phase !== 'lobby') return { err: 'The game has already started.' };
  const free = CODES.filter((c) => !L.players[c]);
  if (!free.length) return { err: 'The lobby is full.' };
  const cc = free[randInt(free.length)];
  L.players[cc] = { h, alive: true }; push(L, t, { k: 'join', a: cc });
  return { ok: 'You are ' + cname(cc) + '.', cc };
}
export function leave(L, cc) {
  if (L.phase !== 'lobby') return { err: 'The game has already started.' };
  if (!cc) return { err: 'You have not joined this lobby.' };
  delete L.players[cc];
  /* a new player can be given this country later, so nothing private may stay behind */
  (L.purge = L.purge || []).push({ d: cc });      // the API deletes these stored messages after saving
  for (const id of Object.keys(L.groups || {})) dropFromGroup(L, id, cc);
  return { ok: 'You left the lobby.' };
}

/* ---------- host settings ---------- */
export function setSettings(L, au, b, t) {
  if (!au.master) return { err: 'Only the host can change settings.' };
  if (L.phase === 'over') return { err: 'The game is over.' };
  const cfg = Object.assign({}, cfgOf(L)); let sched = false;
  if (b.apAt !== undefined || b.winEnd !== undefined) {
    const a = b.apAt === undefined ? cfg.apAt : b.apAt, w = b.winEnd === undefined ? cfg.winEnd : b.winEnd;
    if (!Number.isInteger(a) || !Number.isInteger(w)) return { err: 'Choose a time of day for both.' };
    if (a < 0 || w > 1439 || w - a < MIN_WINDOW) return { err: 'Orders must stay open for at least ' + MIN_WINDOW + ' minutes, and the window has to close before midnight.' };
    sched = a !== cfg.apAt || w !== cfg.winEnd; cfg.apAt = a; cfg.winEnd = w;
  }
  if (b.size !== undefined) {
    if (L.phase !== 'lobby') return { err: 'The map size can only be changed before the game starts.' };
    if (!MAP_SIZES.includes(b.size)) return { err: 'Choose a map size of ' + MAP_SIZES.map((n) => n + ' × ' + n).join(', ') + '.' };
    cfg.size = b.size;
  }
  if (b.geo !== undefined || b.caves !== undefined) {
    if (L.phase !== 'lobby') return { err: 'Geography and Caves can only be changed before the game starts.' };
    if (b.geo !== undefined) cfg.geo = !!b.geo;
    if (b.caves !== undefined) cfg.caves = !!b.caves;
  }
  L.cfg = cfg;
  if (sched && L.phase === 'running') push(L, t, { k: 'sched', a: cfg.apAt, e: cfg.winEnd });
  return { ok: 'Settings saved.' };
}

export function start(L, t, tz) {
  if (L.phase !== 'lobby') return { err: 'The game has already started.' };
  const ids = Object.keys(L.players);
  if (ids.length < 2) return { err: 'At least 2 countries must join before the game can start.' };
  if (tz) { if (!validTz(tz)) return { err: 'Unknown time zone.' }; L.tz = tz; }
  const cfg = cfgOf(L), n = cfg.size, map = cfg.geo || cfg.caves ? genMap(n, !!cfg.geo, !!cfg.caves) : null, cells = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const ch = map ? map.terrain[y * n + x] : '.'; if (ch !== 'O' && ch !== 'E') cells.push([x, y]); }
  if (cells.length < ids.length) return { err: 'The map has no room for ' + ids.length + ' countries. Choose a bigger map.' };
  for (let i = cells.length - 1; i > 0; i--) { const j = randInt(i + 1); [cells[i], cells[j]] = [cells[j], cells[i]]; }
  L.terrain = map ? map.terrain : null; L.cave = map ? map.cave : null; L.seen = {};
  ids.forEach((c, i) => { Object.assign(L.players[c], { x: cells[i][0], y: cells[i][1], layer: 0, lives: START_STABILITY, ap: 1, reach: START_REACH, alive: true }); });
  L.phase = 'running'; L.lastGrant = grantDay(t, L.tz, cfg.apAt); L.jury = {};
  push(L, t, { k: 'start', n: ids.length }); return { ok: 'The game has started.' };
}

const needAP = (p, cost) => (p.ap < cost ? { err: cost > 1 ? 'That costs ' + cost + ' AP and you have ' + p.ap + '.' : 'You have no action points.' } : null);
export function perform(L, cc, a, t) {
  const p = cc && L.players[cc], cfg = cfgOf(L);
  if (a.t === 'vote') {
    if (L.phase !== 'running') return { err: 'The game is not running.' };
    if (!p || p.alive) return { err: 'Only fallen countries sit on the council.' };
    const tg = L.players[a.cc]; if (!tg || !tg.alive) return { err: 'Pick a country that is still in play.' };
    L.jury[cc] = a.cc; return { ok: 'Vote recorded. You can change it until the next daily points arrive.' };
  }
  if (L.phase !== 'running') return { err: 'The game is not running.' };
  if (!p || !p.alive) return { err: 'You are not in play.' };
  if (!windowOpen(t, L.tz, cfg)) return { err: 'The action window is closed right now.' };
  const n = cfg.size, layer = lay(p);
  if (a.t === 'move') {
    const dx = +a.dx, dy = +a.dy;
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || !(dx || dy) || Math.abs(dx) > 1 || Math.abs(dy) > 1) return { err: 'A country moves one square at a time.' };
    const nx = p.x + dx, ny = p.y + dy;
    if (nx < 0 || ny < 0 || nx >= n || ny >= n) return { err: 'That is off the edge of the map.' };
    const fx = p.x, fy = p.y;
    if (layer === 0) {
      const tc = terr(L, nx, ny);
      if (tc === 'O') return { err: 'That square is ocean. Nothing can cross it.' };
      const cost = tc === 'M' ? MOUNTAIN_COST : tc === 'E' ? ENTRANCE_COST : 1, e = needAP(p, cost); if (e) return e;
      if (occupied(L, nx, ny, 0)) return { err: 'That square is occupied.' };
      p.ap -= cost;
      if (tc === 'E' && L.cave) {
        const [ax, ay] = caveArrival(L, nx, ny); p.x = ax; p.y = ay; p.layer = 1; reveal(L, cc);
        push(L, t, { k: 'enter', a: cc, fx, fy, x: nx, y: ny }); return { ok: 'You went down into the caves.' };
      }
      p.x = nx; p.y = ny; push(L, t, { k: 'move', a: cc, fx, fy, x: nx, y: ny });
      return { ok: 'Moved to ' + coord(nx, ny) + (tc === 'M' ? ' (mountain).' : '.') };
    }
    if (!cavePass(L, nx, ny)) return { err: 'That is solid rock.' };
    const e = needAP(p, 1); if (e) return e;
    if (occupied(L, nx, ny, 1)) return { err: 'That square is occupied.' };
    p.x = nx; p.y = ny; p.ap -= 1; reveal(L, cc);
    push(L, t, { k: 'cmove', a: cc, fx, fy, x: nx, y: ny, w: caveWitnesses(L, [fx, fy], [nx, ny]) });
    return { ok: 'Moved to ' + coord(nx, ny) + ' underground.' };
  }
  if (a.t === 'climb') {
    if (layer !== 1) return { err: 'You are not underground.' };
    if (terr(L, p.x, p.y) !== 'E') return { err: 'You can only climb out from a cave exit.' };
    const e = needAP(p, 1); if (e) return e;
    if (occupied(L, p.x, p.y, 0)) return { err: 'Someone is standing at the entrance above you.' };
    p.layer = 0; p.ap -= 1; push(L, t, { k: 'climb', a: cc, x: p.x, y: p.y }); return { ok: 'You climbed out at ' + coord(p.x, p.y) + '.' };
  }
  if (a.t === 'sanction' || a.t === 'aid') {
    const v = L.players[a.cc];
    if (!v || !v.alive || a.cc === cc || lay(v) !== layer) return { err: 'That is not a valid target.' };
    if (dist(p, v) > p.reach) return { err: 'That country is out of reach.' };
    const cost = a.t === 'sanction' && layer === 0 && terr(L, v.x, v.y) === 'M' ? 2 : 1, e = needAP(p, cost); if (e) return e;
    p.ap -= cost;
    if (a.t === 'aid') {
      v.ap += 1; push(L, t, { k: 'gave', to: cc, b: a.cc }); push(L, t, { k: 'got', to: a.cc, a: cc });
      return { ok: 'Sent 1 AP in aid to ' + cname(a.cc) + '.' };
    }
    v.lives -= 1;
    if (v.lives > 0) {
      push(L, t, { k: 'hit', to: a.cc, a: cc, left: v.lives }); push(L, t, { k: 'shot', to: cc, b: a.cc });
      return { ok: 'Your sanction reached ' + cname(a.cc) + '.' };
    }
    const loot = cfg.loot ? v.ap : 0; v.alive = false; v.lives = 0; v.ap = 0; p.ap += loot;
    push(L, t, layer === 1 ? { k: 'kill', a: cc, b: a.cc, cave: 1 } : { k: 'kill', a: cc, b: a.cc, x: v.x, y: v.y });
    if (loot > 0) push(L, t, { k: 'loot', to: cc, b: a.cc, n: loot });
    joinCouncil(L, a.cc, t);
    const left = alives(L);
    if (left.length <= 1) { L.phase = 'over'; L.winner = left[0] || cc; push(L, t, { k: 'win', a: L.winner }); }
    return { ok: 'Final sanction. ' + cname(a.cc) + ' has collapsed.' };
  }
  if (a.t === 'extend') {
    const e = needAP(p, EXTEND_COST); if (e) return { err: 'Extending your reach costs ' + EXTEND_COST + ' AP and you have ' + p.ap + '.' };
    p.reach += 1; p.ap -= EXTEND_COST; if (layer === 1) reveal(L, cc);
    push(L, t, { k: 'up', to: cc, r: p.reach }); return { ok: 'Your reach is now ' + p.reach + '.' };
  }
  return { err: 'Unknown order.' };
}

/* ---------- chat ----------
 * Conversations: 'g' General (every country), 'c' Council (fallen countries only), 'u<id>' a group, 'd' a direct message.
 * Visibility is decided here on the server, so a message never reaches a browser that is not part of its conversation. */
const cleanText = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
function cpush(L, t, m) {
  /* Messages are kept for good in their own database table. This only queues the new one (L.out); the API stores it after saving. */
  L.cseq = (L.cseq || 0) + 1; m.id = L.cseq; m.t = t; (L.out = L.out || []).push(m);
}
function joinCouncil(L, cc, t) {
  L.players[cc].fellMsg = L.cseq || 0;          // the Council shows only what is said after a country falls
  cpush(L, t, { s: 'c', sys: 'fall', f: cc });
}
export function chatVisible(L, cc, m) {
  const p = L.players[cc]; if (!p) return false;
  if (m.s === 'g') return true;
  if (m.s === 'c') return !p.alive && p.fellMsg != null && m.id > p.fellMsg;
  if (m.s === 'd') return m.f === cc || m.r === cc;
  const g = (L.groups || {})[m.s.slice(1)];
  return !!g && g.m[cc] != null && m.id > g.m[cc];
}
export function sendChat(L, cc, b, t) {
  const p = cc && L.players[cc]; if (!p) return { err: 'Join the lobby to chat.' };
  const x = cleanText(b.x, TEXTMAX); if (!x) return { err: 'Write a message first.' };
  const sc = String(b.s || ''), m = { f: cc, x };
  if (sc === 'g') m.s = 'g';
  else if (sc === 'c') { if (p.alive) return { err: 'Only fallen countries can write to the Council.' }; m.s = 'c'; }
  else if (sc.startsWith('d:')) {
    const r = sc.slice(2); if (!L.players[r] || r === cc) return { err: 'Pick another country to message.' };
    m.s = 'd'; m.r = r;
  } else if (/^u\d+$/.test(sc)) {
    const g = (L.groups || {})[sc.slice(1)]; if (!g || g.m[cc] == null) return { err: 'You are not in that group.' };
    m.s = sc;
  } else return { err: 'Unknown conversation.' };
  cpush(L, t, m); return { ok: 'Sent.', s: m.s === 'd' ? 'd:' + m.r : m.s };
}
export function createGroup(L, cc, b, t) {
  if (!cc || !L.players[cc]) return { err: 'Join the lobby to create a group.' };
  L.groups = L.groups || {};
  const name = cleanText(b.name, 24); if (!name) return { err: 'Give the group a name.' };
  const list = Array.isArray(b.members) ? b.members : [], members = [];
  for (const c of list) if (typeof c === 'string' && L.players[c] && c !== cc && !members.includes(c)) members.push(c);
  if (!members.length) return { err: 'Pick at least one other country.' };
  const gs = Object.values(L.groups);
  if (gs.length >= GROUPMAX) return { err: 'This lobby already has the maximum number of groups.' };
  if (gs.filter((g) => g.o === cc).length >= 5) return { err: 'You can own up to 5 groups. Leave one first.' };
  L.gseq = (L.gseq || 0) + 1; const id = String(L.gseq), seq = L.cseq || 0;
  L.groups[id] = { id, name, o: cc, m: { [cc]: seq } };
  for (const c of members) L.groups[id].m[c] = seq;
  cpush(L, t, { s: 'u' + id, sys: 'gnew', f: cc });
  for (const c of members) cpush(L, t, { s: 'u' + id, sys: 'gadd', f: cc, r: c });
  return { ok: 'Group "' + name + '" created.', s: 'u' + id };
}
export function addToGroup(L, cc, b, t) {
  const g = (L.groups || {})[String(b.id)]; if (!g || g.m[cc] == null) return { err: 'You are not in that group.' };
  if (g.o !== cc) return { err: 'Only the group owner can add countries.' };
  let n = 0;
  for (const c of Array.isArray(b.members) ? b.members : []) {
    if (typeof c !== 'string' || !L.players[c] || g.m[c] != null) continue;
    g.m[c] = L.cseq || 0; cpush(L, t, { s: 'u' + g.id, sys: 'gadd', f: cc, r: c }); n++;
  }
  return n ? { ok: 'Added ' + n + (n > 1 ? ' countries.' : ' country.') } : { err: 'Nobody new was selected.' };
}
function dropFromGroup(L, id, cc) {
  const g = L.groups[id]; if (!g || g.m[cc] == null) return false;
  delete g.m[cc]; const rest = Object.keys(g.m);
  if (!rest.length) { delete L.groups[id]; (L.purge = L.purge || []).push({ g: id }); }
  else if (g.o === cc) g.o = rest[0];
  return true;
}
export function leaveGroup(L, cc, b, t) {
  const id = String(b.id);
  if (!dropFromGroup(L, id, cc)) return { err: 'You are not in that group.' };
  if (L.groups[id]) cpush(L, t, { s: 'u' + id, sys: 'gleave', f: cc });
  return { ok: 'You left the group.' };
}

/* ---------- what each viewer may see (the fog of war) ---------- */
export function viewFor(L, au, wantHost, t, rows) {
  const cfg = cfgOf(L), n = cfg.size;
  const v = { code: L.code, cfg, phase: L.phase, tz: L.tz, version: L.version, now: t, winner: L.winner, players: {}, me: au.cc || null, isMaster: !!au.master, codes: { player: au.pState, master: au.mState }, log: [], mine: null, myVote: null, terrain: L.phase !== 'lobby' && L.terrain ? L.terrain : null, cave: null, chat: null };
  for (const c of Object.keys(L.players)) {
    const p = L.players[c]; v.players[c] = { alive: p.alive };
    if (p.x == null) continue;
    if (lay(p) === 0) { v.players[c].x = p.x; v.players[c].y = p.y; }
    else if (p.alive) v.players[c].u = true;          // underground: everyone can tell, nobody can see where
  }
  if (au.cc) {
    const p = L.players[au.cc];
    if (p.x != null) {
      v.mine = { lives: p.lives, ap: p.ap, reach: p.reach, alive: p.alive, x: p.x, y: p.y, layer: lay(p) };
      if (L.cave && p.alive && lay(p) === 1) {
        const seen = (L.seen && L.seen[au.cc]) || '', pl = {}; let ts = '';
        for (let i = 0; i < n * n; i++) ts += seen[i] !== '1' ? '?' : L.cave[i] === '.' ? (L.terrain && L.terrain[i] === 'E' ? 'X' : '.') : '#';
        for (const c of alives(L)) { const q = L.players[c]; if (c !== au.cc && lay(q) === 1 && dist(p, q) <= p.reach) pl[c] = { x: q.x, y: q.y }; }
        v.cave = { t: ts, p: pl };
      }
    }
    v.myVote = L.jury[au.cc] || null;
    const groups = L.groups || {};
    v.chat = {
      msgs: (rows || []).filter((m) => chatVisible(L, au.cc, m)).slice(-300), top: L.cseq || 0,
      groups: Object.values(groups).filter((g) => g.m[au.cc] != null).map((g) => ({ id: g.id, name: g.name, o: g.o, m: Object.keys(g.m) })),
    };
  }
  v.log = L.log.filter((e) => (!e.to || e.to === au.cc) && (!e.w || e.w.includes(au.cc))).map((e) => (e.w ? Object.assign({}, e, { w: undefined, cv: 1 }) : e));
  if (au.master && wantHost) {
    v.host = Object.keys(L.players).map((c) => { const p = L.players[c]; return { cc: c, x: p.x, y: p.y, l: lay(p), lives: p.lives, ap: p.ap, reach: p.reach, alive: p.alive }; });
  }
  return v;
}
