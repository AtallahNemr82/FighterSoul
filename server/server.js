// FighterSoul online battle server
// Plain Node.js + WebSocket. Server owns health, damage, kills and the gas (called storm in the code),
// and validates every shot so players can't simply send "I killed everyone".
'use strict';

const VERSION = '3.99'; // shown on /health, so you can see which version is really running

//#core-begin  (everything up to #core-end also runs INSIDE the game, for playing without internet: tools/make-core.mjs copies it)
// ------------------------------------------------------------------ small updates
// Where everybody is goes out 15 times a second. As text that was 95 % of all data and most of the work. A game that says `z: 1` gets
// it packed into numbers instead, and only what changed since it last heard about somebody. The writer (in the match) and the reader
// (in the game) stand next to each other here, so they always fit together. Older games still get text.
//  one packet: parcels first (each: its length, then 2 a shot or 3 zombies), a 0, then where everybody is (nothing, if nobody moved).
const PHASES = ['wait', 'hold', 'shrink', 'final', 'arena'], ZMODES = ['roam', 'chase', 'swipe', 'grab', 'stun', 'dead'], TAU = Math.PI * 2, QN = 24;
const i16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v))), turn16 = (a) => Math.round(((a % TAU) + TAU) % TAU / TAU * 65536) & 65535, unturn = (v) => { const a = v / 65536 * TAU; return a > Math.PI ? a - TAU : a; };
class Writer {
  constructor(n = 1 << 16) { this.b = new Uint8Array(n); this.n = 0; }
  u8(v) { this.b[this.n++] = v; } u16(v) { this.b[this.n++] = v & 255; this.b[this.n++] = (v >> 8) & 255; }
  /** any whole number from 0, small ones in one byte */
  uv(v) { v = Math.max(0, Math.round(v)); while (v > 127) { this.b[this.n++] = (v & 127) | 128; v = Math.floor(v / 128); } this.b[this.n++] = v; }
  sv(v) { v = Math.round(v); this.uv(v < 0 ? -v * 2 - 1 : v * 2); }
  put(q) { this.b.set(q, this.n); this.n += q.length; }
  cut() { const q = this.b.slice(0, this.n); this.n = 0; return q; }
}
class Reader {
  constructor(d) { this.b = d instanceof ArrayBuffer ? new Uint8Array(d) : d; this.n = 0; }
  get more() { return this.n < this.b.length; }
  u8() { if (this.n >= this.b.length) throw new Error('message too short'); return this.b[this.n++]; } u16() { const a = this.u8(); return a | (this.u8() << 8); } i16() { const v = this.u16(); return v > 32767 ? v - 65536 : v; } i8() { const v = this.u8(); return v > 127 ? v - 256 : v; }
  uv() { let v = 0, k = 1; for (let i = 0; i < 6; i++) { const q = this.u8(); v += (q & 127) * k; if (q < 128) break; k *= 128; } return v; }
  sv() { const v = this.uv(); return v % 2 ? -(v + 1) / 2 : v / 2; }
}
// one player as whole numbers: 0-2 place, 3-4 where they look, 5-6 weapon and yes/no, 7-8 health and shield, 9-17 car, 18-23 passenger, glider, jet pack, gas mask
const PARTS = [[0, 3], [3, 5], [5, 7], [7, 9], [9, 18], [18, 24]];
function writePlayer(w, ix, q, em, mask, small) {
  // mask: 1 place moved a little, 2 place, 4 look, 8 weapon, 16 health, 32 car, 64 the rest, 128 emote
  w.u8(ix); w.u8(mask);
  if (mask & 1) { w.u8(small[0] & 255); w.u8(small[1] & 255); w.u8(small[2] & 255); } if (mask & 2) { w.u16(q[0]); w.u16(q[1]); w.u16(q[2]); }
  if (mask & 4) { w.u16(q[3]); w.u8(q[4] & 255); } if (mask & 8) { w.u8(q[5]); w.u8(q[6]); } if (mask & 16) { w.uv(q[7]); w.uv(q[8]); }
  if (mask & 32) { w.uv(q[9]); if (q[9]) { w.u16(q[10]); w.u16(q[11]); w.u8(q[12]); w.u8(q[17] | (q[16] ? 4 : 0)); if (q[16]) { w.u16(q[13]); w.u16(q[14]); w.u16(q[15]); } } }
  if (mask & 64) { w.uv(q[18]); w.u8(q[19] | (q[21] << 2) | (q[22] << 4)); w.u8(q[20]); if (q[22]) w.uv(q[23]); }
  if (mask & 128) { w.u8(em.length); for (let i = 0; i < em.length; i++) w.u8(em.charCodeAt(i)); }
}
/** The game's side: turns the small messages back into the ones it knows. */
class Decoder {
  constructor() { this.guns = []; this.ids = []; this.me = null; this.reset(); }
  reset() { this.t = new Map(); this.near = new Set(); this.storm = null; this.stormT = 0; this.stormAt = 0; }
  /** every message in plain text comes by here first: who is who, and the list of weapons */
  take(m) { if (m.t === 'welcome') { if (m.guns) this.guns = m.guns; if (m.id) this.me = m.id; } if (m.t === 'start') { this.ids = m.players.map((p) => p.id); this.reset(); } }
  /** One packet: the messages in it, in order. */
  read(data, at = Date.now()) {
    const r = new Reader(data), l = []; for (let n = r.uv(); n > 0; n = r.uv()) { if (r.n + n > r.b.length) throw new Error('message too short'); l.push(this.parcel(new Reader(r.b.subarray(r.n, r.n + n)))); r.n += n; }
    if (r.more) l.push(this.places(r, at)); return l;
  }
  parcel(r) {
    const kind = r.u8();
    if (kind === 2) { const id = this.id(r.u8()), w = this.gun(r.u8()); return { t: 'shot', id, w, o: [r.i16() / 32, r.i16() / 100, r.i16() / 32], d: [r.i16() / 32767, r.i16() / 32767, r.i16() / 32767] }; }
    if (kind === 3) { const id = this.id(r.u8()), l = []; while (r.more) { const n = r.uv(); l.push([id + '~' + n, r.i16() / 32, r.i16() / 100, r.i16() / 32, unturn(r.u8() * 256), ZMODES[r.u8()], 0]); } return { t: 'zs', id, l }; }
    throw new Error('unknown message ' + kind);
  }
  places(r, at) {
    const f = r.u8(); if (f & 2) this.reset();
    if (f & 1) { const c = r.u8(); this.storm = [r.sv() / 100, r.sv() / 100, r.uv() / 100, c >> 3, PHASES[c & 7]]; this.stormT = r.uv() / 10; this.stormAt = at; }
    for (let k = r.u8(); k > 0; k--) { const ix = r.u8(); if (!this.near.delete(ix)) this.near.add(ix); }
    const out = new Set();
    for (let full = r.u8(); r.more; full--) this.player(r, full > 0, out);
    const l = []; for (const ix of this.near) { const s = this.t.get(ix); if (s) l.push(s); } for (const ix of out) if (!this.near.has(ix)) l.push(this.t.get(ix));
    return { t: 'snap', players: l, storm: this.storm || undefined, stormT: Math.max(0, +(this.stormT - (at - this.stormAt) / 1000).toFixed(1)) };
  }
  id(ix) { const q = this.ids[ix]; if (q === undefined) throw new Error('nobody has number ' + ix); return q; }
  gun(k) { const q = this.guns[k]; if (q === undefined) throw new Error('no weapon ' + k); return q; }
  player(r, full, out) {
    const ix = r.u8(), mask = r.u8(); let s = this.t.get(ix); if (!s) { if (!full) throw new Error('a change for somebody unknown'); this.t.set(ix, (s = { id: this.id(ix), q: [0, 0, 0] })); } out.add(ix);
    if (full) { s.v = -1; s.vy = s.vs = 0; s.vf = s.vq = s.vb = s.sv = s.ss = s.em = s.gl = s.jt = s.mk = undefined; }
    if (mask & 1) { s.q[0] += r.i8(); s.q[1] += r.i8(); s.q[2] += r.i8(); } if (mask & 2) s.q = [r.i16(), r.i16(), r.i16()]; if (mask & 3) s.p = [s.q[0] / 32, s.q[1] / 100, s.q[2] / 32];
    if (mask & 4) { s.yaw = unturn(r.u16()); s.pitch = r.i8() / 100; } if (mask & 8) { s.w = this.gun(r.u8()); const b = r.u8(); s.c = b & 1; s.alive = !!(b & 2); s.r = b & 4 ? 1 : 0; } if (mask & 16) { s.hp = r.uv(); s.sh = r.uv(); }
    if (mask & 32) { s.v = r.uv() - 1; s.vy = s.vs = 0; s.vf = s.vq = s.vb = undefined; if (s.v >= 0) { s.vy = unturn(r.u16()); s.vs = r.i16() / 10; const g = r.u8(), b = r.u8(); s.vf = g === 255 ? undefined : g / 250; s.vb = b & 3 || undefined; if (b & 4) s.vq = [r.i16() / 1000, r.i16() / 1000, r.i16() / 1000]; } }
    if (mask & 64) { const v = r.uv(), b = r.u8(), g = r.u8(), k = b >> 4; s.sv = v ? v - 1 : undefined; s.ss = v ? b & 3 : undefined; s.jt = (b >> 2) & 3 || undefined; s.gl = g || undefined; s.mk = k ? [k, r.uv() / 10] : undefined; }
    if (mask & 128) { let e = ''; for (let n = r.u8(); n > 0; n--) e += String.fromCharCode(r.u8()); s.em = e || undefined; }
  }
}
function createGame(WEAPONS, CHARS, cfg) {
WEAPONS = Object.assign(Object.create(null), WEAPONS); CHARS = Object.assign(Object.create(null), CHARS); // (so that '__proto__' and the like are nobody's name)
const FILL = cfg.FILL ?? 20; // battle royale: empty places are filled with bots up to this many fighters (0 = no bots)
const MIN_PLAYERS = cfg.MIN_PLAYERS ?? (FILL ? 1 : 2);
const MAX_PLAYERS = cfg.MAX_PLAYERS ?? 100;
const COUNTDOWN = cfg.COUNTDOWN ?? 15; // seconds after MIN_PLAYERS join
const MODE_BOTS = cfg.MODE_BOTS ?? true;
const log = cfg.log || (() => {});
const BIOMES = ['meadow', 'autumn', 'desert', 'jungle', 'snow', 'dusk', 'rain', 'volcano', 'night', 'neon', 'west', 'city', 'island', 'river'];
const SKINS = Object.keys(CHARS); // every character (incl. Season 2 battle pass ones)
const HEX = /^#[0-9a-fA-F]{6}$/;
const cleanLook = (l) => (l && HEX.test(l.outfit) && HEX.test(l.glow) && ['core', 'tactical', 'none', 'katana', 'jetpack', 'holo', 'wings', 'drone', 'treasure', 'barrel', 'anchor', 'wheel', 'parrot', 'flag'].includes(l.pack) ? { outfit: l.outfit, glow: l.glow, pack: l.pack, me: typeof l.me === 'string' && /^[a-z0-9_]{2,20}\.[a-z0-9_]{2,20}(\.\d{1,2}){8}$|^[fm](\.[a-z0-9]{1,14}){9}(\.\d{1,2}){10}$/.test(l.me) ? l.me : undefined } : undefined);

let nextId = 1;
const clients = new Map(); // id -> client
const matches = new Map();

// ------------------------------------------------------------------ helpers
const now = () => Date.now();
// what somebody has to hear even if their line was gone for a moment is numbered and kept for a while; the rest is forgotten
const FLEETING = new Set(['shot', 'proj', 'horn', 'vc', 'bs', 'sea', 'caim', 'queue', 'zgrab', 'welcome']), HOLD = (cfg.hold || 0) * 1000;
const send = (c, msg) => { if (c && c.ws) put(c, JSON.stringify(msg), !FLEETING.has(msg.t)); };
const put = (c, j, keep) => {
  if (keep && c.log && c.state === 'match') {
    const t = now(); c.log.push({ n: ++c.said, t, j }); j = j.slice(0, -1) + ',"q":' + c.said + '}'; // (the text itself is kept once for the whole match)
    if (c.log.length > 6000 || t - c.log[0].t > HOLD + 45000) c.log.splice(0, Math.max(1, c.log.findIndex((l) => t - l.t < HOLD + 40000)));
  }
  if (c.ws.readyState === 1) c.ws.send(j);
};
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isVec = (v) => Array.isArray(v) && v.length === 3 && v.every(isNum);
const clean = (s, n) => String(s || '').replace(/[^\w \-.]/g, '').slice(0, n) || 'Player';

function pointRayDist(p, o, d) {
  const v = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
  const t = Math.max(0, v[0] * d[0] + v[1] * d[1] + v[2] * d[2]);
  const q = [v[0] - d[0] * t, v[1] - d[1] * t, v[2] - d[2] * t];
  return { dist: Math.hypot(q[0], q[1], q[2]), along: t };
}

// ------------------------------------------------------------------ matchmaking
// One waiting line per team size (1 = everyone for themselves). A line holds GROUPS: one player looking for
// teammates, or friends who made a team together. Groups are never split up; free places are filled with others.
/**
 * The quick modes and Zombie Survival. teams: two sides; total: fighters in all (bots fill up); goal: eliminations to win;
 * time: seconds; back: seconds until you're back in; lives: how often.
 */
const MODES = {
  __proto__: null,
  tdm: { teams: 2, total: 12, goal: 50, time: 300, back: 3 },
  gun: { total: 10, time: 420, back: 2.5 },
  oitc: { total: 8, time: 420, back: 3.5, lives: 5 },
  surv: { total: 4, coop: true },
  trust: { total: 8, time: 360, r: 140 }, // Trust Nobody: 6 loyal fighters, 2 secret traitors, one life
  heist: { teams: 2, total: 10, time: 150, back: 5, r: 210, party: 5 }, // Getaway: one side gets the gold out, the other stops them; then they swap. time: one round
  hide: { total: 10, time: 215, back: 3, party: 6, hide: true }, // Hide as an Object: 7 hide, 3 seek; whoever is found helps seeking
  crazy: { teams: 2, total: 12, goal: 40, time: 300, back: 3, party: 6, as: 'tdm' }, // Crazy Day: a team match with the rule of the day
  // party games: nobody gets hurt, a swing only pushes
  lava: { total: 8, time: 150, party: 6, as: 'party', game: 'lava' }, // The Floor Is Lava: it rises, the last one standing wins
  blocks: { total: 8, time: 240, party: 6, as: 'party', game: 'blocks' }, // Colour Blocks: stand on the colour that is called, the others fall
  race: { total: 8, half: 122, r: 400, time: 480, party: 6, as: 'party', game: 'race' }, // Obstacle Race
  tag: { total: 8, time: 200, party: 6, as: 'party', game: 'tag' }, // Hot Potato: pass the bomb on before it goes off
  soccer: { teams: 2, total: 6, goal: 5, time: 180, party: 3, as: 'party', game: 'soccer' }, // Car Soccer, three against three
  hunt: { total: 4, coop: true, half: 240, r: 400, time: 720, party: 4, as: 'party', game: 'hunt' }, // Sea Monster Hunt: four on one boat against three monsters
  park: { total: 12, half: 84, r: 400, time: 300, party: 8, as: 'party', game: 'park' }, // Trampoline Park, Star Rush: most points after five minutes
  parkfree: { total: 12, half: 84, r: 400, time: 3600, party: 8, as: 'party', game: 'park', free: true }, // the same hall without a clock
  season: { teams: 2, total: 12, goal: 30, time: 240, back: 2, party: 6, as: 'tdm', only: 'blaster' }, // snowballs, eggs, water balloons, pumpkins: whatever the time of year brings
};
/** Gun Game: every elimination gives you the next one. An elimination with the last one wins. */
const LADDER = ['rifle', 'hornet', 'tactical', 'falcon', 'lmg', 'revolver', 'double', 'pulsar', 'silenced', 'scout', 'arc', 'popper', 'sniper', 'pistol', 'pickaxe'];
/** One crazy rule a day, the same for everybody (days change at midnight UTC). The game has the same list in src/game/crazy.ts. */
const CRAZY = ['moon', 'chicken', 'heads', 'road', 'bounce', 'golden', 'jets', 'coffee'];
const ruleOf = (at) => CRAZY[Math.floor(at / 86400e3) % CRAZY.length];
// <water> (made from app/src/game/water.ts by app/tools/make-water.mjs: change it there)
const { Waters, waterOf } = (() => {
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const waterOf = (biome) => (biome === 'island' ? 'sea' : biome === 'river' ? 'river' : null);
const WATER = -1.4;
const FLOAT = WATER - 1.15;
const DECK = WATER + 1.95;
const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
const smax = (a, b, k) => { const h = Math.max(0, k - Math.abs(a - b)) / k; return Math.max(a, b) + h * h * k * 0.25; };
const smin = (a, b, k) => -smax(-a, -b, k);
class Waters {
    constructor(kind, seed, S) {
        this.kind = kind;
        this.S = S;
        this.falls = [];
        this.pools = [];
        this.isles = [];
        this.streams = [];
        this.tab = new Float32Array(1024);
        this.turned = false;
        this.bend = { o: 0, a1: 0, l1: 1, p1: 0, a2: 0, l2: 1, p2: 0 };
        const rnd = mulberry32((Math.imul(seed ^ 0x3c6ef372, 0x9e3779b1) >>> 0) + 17);
        for (let i = 0; i < 1024; i++)
            this.tab[i] = rnd() * 2 - 1;
        const spin = rnd() * Math.PI * 2, big = S >= 600;
        if (kind === 'sea') {
            this.isles.push({ x: Math.cos(spin) * S * 0.05, z: Math.sin(spin) * S * 0.05, r: S * 0.6 });
            const n = 5 + Math.floor(rnd() * 2);
            for (let i = 0; i < n; i++) {
                const a = spin + ((i + rnd() * 0.4) / n) * Math.PI * 2, k = 1 / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a))), d = S * (0.72 + rnd() * 0.08) * (0.82 + 0.18 * k);
                this.isles.push({ x: Math.cos(a) * d, z: Math.sin(a) * d, r: S * (0.2 + rnd() * 0.07) });
            }
            for (let i = 0; i < (big ? 9 : 5); i++) {
                const a = rnd() * Math.PI * 2, d = S * (0.55 + rnd() * 0.35);
                this.isles.push({ x: Math.cos(a) * d, z: Math.sin(a) * d, r: 16 + rnd() * 22 });
            }
            for (let i = 0; i < (big ? 4 : 2); i++) {
                const a = spin + 0.6 + (i / (big ? 4 : 2)) * Math.PI * 2 + rnd();
                this.pools.push({ x: Math.cos(a) * S * 0.6, z: Math.sin(a) * S * 0.6, r: S * (0.1 + rnd() * 0.05) });
            }
            for (let i = 0; i < (big ? 2 : 1); i++) {
                const a = spin + 2.4 + i * 2.9 + rnd() * 0.8, d = S * (0.2 + rnd() * 0.12), r = 26 + rnd() * 10, L = { x: Math.cos(a) * d, z: Math.sin(a) * d, r };
                this.pools.push(L);
                this.addFall(L, a);
            }
        }
        else {
            this.turned = rnd() < 0.5;
            const B = this.bend;
            B.o = (rnd() - 0.5) * S * 0.3;
            B.a1 = S * (0.13 + rnd() * 0.05);
            B.l1 = S * (0.26 + rnd() * 0.08);
            B.p1 = rnd() * 6.28;
            B.a2 = 16 + rnd() * 12;
            B.l2 = 58 + rnd() * 22;
            B.p2 = rnd() * 6.28;
            const u = (rnd() - 0.5) * S * 0.7;
            this.pools.push({ ...this.at(u, this.mid(u)), r: 40 + rnd() * 16 });
            if (big) {
                const q = u > 0 ? u - S * 0.75 : u + S * 0.75;
                this.pools.push({ ...this.at(q, this.mid(q)), r: 46 + rnd() * 20 });
            }
            let side = rnd() < 0.5 ? 1 : -1;
            for (let i = 0; i < (big ? 5 : 2); i++, side = -side) {
                const u0 = S * (big ? [-0.72, -0.36, 0.02, 0.4, 0.74][i] : [-0.42, 0.45][i]) + (rnd() - 0.5) * S * 0.12, u1 = u0 + (rnd() - 0.5) * S * 0.14, v0 = this.mid(u0), v1 = Math.max(-S * 0.72, Math.min(S * 0.72, v0 + side * S * (0.4 + rnd() * 0.12)));
                const pts = [], w1 = 10 + rnd() * 12, p = rnd() * 6.28;
                for (let k = 0; k <= 12; k++) {
                    const t = k / 12, q = Math.sin(t * 7 + p) * w1 * Math.sin(t * Math.PI), P = this.at(u0 + (u1 - u0) * t + q, v0 + (v1 - v0) * t);
                    pts.push([P.x, P.z]);
                }
                this.streams.push({ pts, w: 6.5 + rnd() * 2 });
                const end = pts[12], a = Math.atan2(end[1] - pts[10][1], end[0] - pts[10][0]), L = { x: end[0], z: end[1], r: 20 + rnd() * 7 };
                this.pools.push(L);
                this.addFall(L, a);
            }
        }
    }
    addFall(L, a) { const cx = Math.cos(a), cz = Math.sin(a); this.falls.push({ x: L.x + cx * (L.r - 1.5), z: L.z + cz * (L.r - 1.5), dx: -cx, dz: -cz, h: 11 + (Math.abs(this.tab[7]) * 4), w: 13 }); }
    at(u, v) { return this.turned ? { x: u, z: v } : { x: v, z: u }; }
    mid(u) { const B = this.bend; return B.o + B.a1 * Math.sin(u / B.l1 + B.p1) + B.a2 * Math.sin(u / B.l2 + B.p2); }
    n(x, z) {
        const i = Math.floor(x), j = Math.floor(z), f = x - i, g = z - j, u = f * f * (3 - 2 * f), v = g * g * (3 - 2 * g), T = this.tab, h = (p, q) => T[(Math.imul(p, 73) + Math.imul(q, 179)) & 1023];
        const a = h(i, j), b = h(i + 1, j), c = h(i, j + 1), d = h(i + 1, j + 1);
        return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    }
    shore(x, z) {
        if (this.kind === 'sea') {
            const wx = x + 24 * this.n(x / 105 + 3.1, z / 105) + 8 * this.n(x / 34, z / 34 + 9.7), wz = z + 24 * this.n(x / 105 - 7.7, z / 105 + 21.3) + 8 * this.n(x / 34 + 5.3, z / 34 - 4.1);
            let s = -1e3;
            for (const I of this.isles) {
                const q = I.r - Math.hypot(wx - I.x, wz - I.z);
                s = s < -900 ? q : smax(s, q, 26);
            }
            const calm = this.calm(x, z), ax = x + (wx - x) * calm, az = z + (wz - z) * calm;
            for (const P of this.pools)
                s = smin(s, Math.hypot(ax - P.x, az - P.z) - P.r, 14);
            return smin(s, this.S - Math.max(Math.abs(x), Math.abs(z)) - 34 + 9 * this.n(x / 41, z / 41 + 60), 20);
        }
        const calm = this.calm(x, z), ax = x + 5 * calm * this.n(x / 23, z / 23), az = z + 5 * calm * this.n(x / 23 + 40, z / 23 - 13);
        const u = this.turned ? ax : az, v = this.turned ? az : ax, B = this.bend, c = this.mid(u), k = (B.a1 / B.l1) * Math.cos(u / B.l1 + B.p1) + (B.a2 / B.l2) * Math.cos(u / B.l2 + B.p2);
        let s = Math.abs(v - c) / Math.sqrt(1 + k * k) - ((this.S >= 600 ? 20 : 15) + 4 * Math.sin(u / 71 + B.p2));
        for (const T of this.streams)
            s = smin(s, this.along(T, ax, az) - T.w, 9);
        for (const P of this.pools)
            s = smin(s, Math.hypot(ax - P.x, az - P.z) - P.r, 12);
        return s;
    }
    calm(x, z) { let k = 1; for (const f of this.falls)
        k = Math.min(k, smooth(16, 60, Math.hypot(x - f.x, z - f.z))); return k; }
    along(T, x, z) {
        let d = 1e9;
        for (let i = 1; i < T.pts.length; i++) {
            const [ax, az] = T.pts[i - 1], [bx, bz] = T.pts[i], ux = bx - ax, uz = bz - az, t = Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / (ux * ux + uz * uz)));
            d = Math.min(d, Math.hypot(x - ax - ux * t, z - az - uz * t));
        }
        return d;
    }
    lift(x, z) {
        let h = 0;
        for (const f of this.falls) {
            const px = x - f.x, pz = z - f.z, back = -(px * f.dx + pz * f.dz), side = Math.abs(px * f.dz - pz * f.dx);
            if (back < 0 || back > 95 || side > 48)
                continue;
            h = Math.max(h, f.h * smooth(0.5, 5.5, back) * (1 - smooth(17, 46, side)) * (1 - smooth(32, 92, back)));
        }
        return h;
    }
    margin(x, z) { let s = this.shore(x, z); for (const f of this.falls)
        s = Math.min(s, Math.hypot(x - f.x, z - f.z) - 62); return s; }
    flow(x, z) {
        if (this.kind === 'sea')
            return [0, 0];
        let bx = 0, bz = 0, bd = 1e9;
        for (const T of this.streams)
            for (let i = 1; i < T.pts.length; i++) {
                const [ax, az] = T.pts[i - 1], [cx, cz] = T.pts[i], ux = cx - ax, uz = cz - az, L = Math.hypot(ux, uz), t = Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / (L * L))), d = Math.hypot(x - ax - ux * t, z - az - uz * t) - T.w;
                if (d < bd) {
                    bd = d;
                    bx = -ux / L;
                    bz = -uz / L;
                }
            }
        const u = this.turned ? x : z, v = this.turned ? z : x, B = this.bend, k = (B.a1 / B.l1) * Math.cos(u / B.l1 + B.p1) + (B.a2 / B.l2) * Math.cos(u / B.l2 + B.p2), q = Math.sqrt(1 + k * k), d = Math.abs(v - this.mid(u)) / q - 15;
        const m = smooth(-8, 8, bd - d), P = this.at(1 / q, k / q);
        let fx = bx * (1 - m) + P.x * m, fz = bz * (1 - m) + P.z * m, sp = 1;
        for (const L of this.pools)
            sp = Math.min(sp, 0.25 + 0.75 * smooth(L.r * 0.6, L.r + 14, Math.hypot(x - L.x, z - L.z)));
        const l = Math.hypot(fx, fz) || 1;
        return [(fx / l) * sp, (fz / l) * sp];
    }
    dry(x, z, pad = 5) {
        const M = this.S - 6;
        if (this.shore(x, z) >= pad)
            return [x, z];
        for (let r = 4; r < this.S * 2; r += r < 60 ? 4 : 12) {
            let b = null, bs = pad;
            for (let k = 0, n = Math.max(12, Math.round(r / 3)); k < n; k++) {
                const a = (k / n) * 6.2832, X = x + Math.cos(a) * r, Z = z + Math.sin(a) * r;
                if (Math.abs(X) > M || Math.abs(Z) > M)
                    continue;
                const s = this.shore(X, Z);
                if (s >= bs) {
                    bs = s;
                    b = [X, Z];
                }
            }
            if (b)
                return b;
        }
        return [x, z];
    }
    ground(x, z, land) {
        const s = this.shore(x, z);
        if (this.kind === 'sea') {
            if (s <= 0)
                return WATER + Math.max(-6.2, s * 0.1 - Math.max(0, -s - 14) * 0.05);
            const k = smooth(9, 74, s);
            return (WATER + Math.min(2.6, s * 0.1)) * (1 - k) + (land * 0.92 + 1.1) * k + this.lift(x, z);
        }
        if (s <= 0)
            return WATER + Math.max(-3.4, s * 0.45);
        const k = smooth(4, 36, s);
        return (WATER + Math.min(2.0, s * 0.24)) * (1 - k) + Math.max(0.35, land) * k + this.lift(x, z);
    }
}
return { Waters, waterOf };
})();
// </water>
/** A dry spot at or close to p (maps without water: p itself). */
const dryAt = (m, p, pad = 5) => { if (!m.water) return p; const [x, z] = m.water.dry(p[0], p[2], pad); return [x, p[1], z]; };
/** The middle of the gas circle, drawn towards the land: a fight ends on a beach, not at sea. */
const towardsLand = (m, s) => { if (!m.water) return; const [x, z] = m.water.dry(s.cx, s.cz, Math.min(24, s.r * 0.4)), d = Math.hypot(x - s.cx, z - s.cz), k = d > 0.1 ? Math.min(1, (s.r * 0.22) / d) : 0; s.cx += (x - s.cx) * k; s.cz += (z - s.cz) * k; };
/** Towns where the small modes are played: [seed, biome, x, z] (made with sim/arenas.ts, so the server knows where they are). */
const ARENAS = [[1000,"west",-250,-250],[1131,"west",-250,-250],[1262,"west",-250,-250],[3931,"city",-250,-250],[4062,"city",-250,-250],[6862,"desert",-150,-250],[6993,"desert",250,-250],[8816,"snow",-150,50],[8947,"snow",-250,-250],[10770,"meadow",250,-50],[12724,"autumn",-150,50],[13701,"jungle",50,150],[14678,"neon",250,-150],[14809,"neon",-150,-150],[16632,"volcano",-250,-250],[17609,"night",-250,-250],[17740,"night",-250,50],[19563,"dusk",-250,-50],[20540,"rain",-250,150],[21517,"island",-150,50],[21648,"island",50,-150],[21779,"island",-50,150],[24579,"river",50,150],[24710,"river",50,-150],[24972,"river",-150,-50]];
const ARENA_SIZE = 400, ARENA_R = 72;

const lines = { 1: null, 2: null, 3: null, 4: null, tdm: null, gun: null, oitc: null, surv: null, trust: null, heist: null, hide: null, crazy: null, blocks: null, lava: null, race: null, tag: null, soccer: null, season: null, hunt: null, park: null, parkfree: null };
for (const k of Object.keys(lines)) lines[k] = MODES[k] ? { key: k, mode: k, size: k === 'surv' ? 4 : 1, groups: [], at: null } : { key: k, mode: 'br', size: Number(k), groups: [], at: null };
const heads = (L) => L.groups.reduce((n, g) => n + g.ids.length, 0);
const TEAM_WAIT = cfg.TEAM_WAIT ?? 40; // seconds: after this, two groups play each other even if teams aren't full
const botsFor = (L) => (L.mode === 'br' ? FILL > 0 : L.mode === 'surv' || MODE_BOTS);
const neededFor = (L) => (botsFor(L) ? 1 : L.size === 1 ? MIN_PLAYERS : Math.max(MIN_PLAYERS, L.size + 1));
const maxFor = (L) => (L.mode === 'br' ? MAX_PLAYERS : MODES[L.mode].total);

function lineReady(L) {
  const n = heads(L);
  if (botsFor(L)) return n >= Math.max(1, L.mode === 'br' ? MIN_PLAYERS : 1);
  if (n >= neededFor(L) && L.groups.length >= 2) return true;
  if (L.size > 1 && L.groups.length >= 2 && n >= MIN_PLAYERS) return now() - Math.min(...L.groups.map((g) => g.since)) >= TEAM_WAIT * 1000;
  return false;
}
function broadcastQueue() {
  told = now();
  for (const L of Object.values(lines)) {
    if (!L.groups.length) continue;
    const n = heads(L), countdown = L.at ? Math.max(0, Math.ceil((L.at - now()) / 1000)) : undefined;
    const soon = !L.at && L.size > 1 && L.groups.length >= 2 ? Math.max(0, Math.ceil(TEAM_WAIT - (now() - Math.min(...L.groups.map((g) => g.since))) / 1000)) : undefined;
    for (const g of L.groups) for (const id of g.ids) send(clients.get(id), { t: 'queue', mode: L.mode, size: L.size, count: n, needed: neededFor(L), countdown, soon, bots: botsFor(L) && L.mode !== 'surv' ? 1 : undefined });
  }
}

/** Somebody came or went: looked at once per tick, however many they are. */
let stir = false, told = 0; const queueNews = () => { stir = true; };
function updateQueue() {
  for (const L of Object.values(lines)) for (let more = 12; more > 0; more--) { // (a great crowd: several matches at once)
    for (const g of L.groups) g.ids = g.ids.filter((id) => clients.has(id) && clients.get(id).state === 'queue');
    L.groups = L.groups.filter((g) => g.ids.length);
    if (more === 12 && L.mode === 'surv') for (const g of [...L.groups]) if (g.party) { L.groups.splice(L.groups.indexOf(g), 1); startMatch([g.ids], 4, 'surv'); } // friends who made a team play together, nobody else joins
    if (!lineReady(L)) { L.at = null; break; }
    if (!L.at) L.at = now() + COUNTDOWN * 1000;
    if (heads(L) < maxFor(L) && now() < L.at) break;
    L.at = null;
    const go = [], stay = [];
    let n = 0;
    for (const g of L.groups) if (n + g.ids.length <= maxFor(L)) { go.push(g); n += g.ids.length; } else stay.push(g);
    L.groups = stay;
    if (L.mode === 'surv') startMatch([go.flatMap((g) => g.ids)], 4, 'surv');
    else if (L.mode !== 'br' && MODES[L.mode].party) startMatch(go.map((g) => g.ids), 1, L.mode); // (friends stay together)
    else startMatch(makeTeams(L.size, go), L.size, L.mode);
  }
}

/** Put groups together into teams of at most `size`: as even as possible, never splitting a group, always two teams or more. */
function makeTeams(size, groups) {
  const list = groups.map((g) => [...g.ids]).sort((a, b) => b.length - a.length);
  if (size === 1) return list.flat().map((id) => [id]);
  const n = list.reduce((k, g) => k + g.length, 0);
  const teams = Array.from({ length: Math.min(list.length, Math.max(2, Math.ceil(n / size))) }, () => []);
  for (const g of list) {
    const fit = teams.filter((t) => t.length + g.length <= size).sort((a, b) => a.length - b.length)[0];
    if (fit) fit.push(...g); else teams.push(g);
  }
  return teams.filter((t) => t.length);
}
function leaveLines(id) { for (const L of Object.values(lines)) for (const g of L.groups) g.ids = g.ids.filter((x) => x !== id); }

// ---- teams made by friends: one makes a team and gets a 4-letter code, the others type it in
const parties = new Map(); // code -> { code, size, ids (the first one is the leader) }
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const tellParty = (P) => { for (const id of P.ids) send(clients.get(id), { t: 'party', code: P.code, size: P.size, mode: P.mode, leader: P.ids[0], members: P.ids.map((x) => ({ id: x, name: clients.get(x)?.name || 'Player', skin: clients.get(x)?.skin })) }); };
function leaveParty(c) {
  const P = parties.get(c.party);
  c.party = null;
  if (!P) return;
  P.ids = P.ids.filter((id) => id !== c.id);
  if (P.ids.length) tellParty(P); else parties.delete(P.code);
}
function onParty(c, msg) {
  if (!c.name || c.state === 'match') return;
  const mode = ['surv', 'trust', 'heist', 'hide', 'crazy', 'blocks', 'lava', 'race', 'tag', 'soccer', 'season', 'hunt', 'park', 'parkfree'].includes(msg.mode) ? msg.mode : 'br', size = mode === 'surv' ? 4 : mode === 'trust' ? 8 : mode !== 'br' ? MODES[mode].party : [2, 3, 4].includes(msg.size) ? msg.size : 2;
  if (msg.a === 'leave') { leaveLines(c.id); if (c.state === 'queue') c.state = 'lobby'; leaveParty(c); return; }
  if (msg.a === 'create' || msg.a === 'join') {
    let code = String(msg.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    let P = msg.a === 'join' ? parties.get(code) : null;
    if (msg.a === 'join' && !P && !(msg.again && code.length === 4 && here(code))) return elsewhere(c, code, { t: 'partyerr', why: 'none' });
    if (P && !P.ids.includes(c.id) && P.ids.length >= P.size) return send(c, { t: 'partyerr', why: 'full' });
    if (P && P.ids.includes(c.id)) return tellParty(P);
    leaveLines(c.id); c.state = 'lobby'; leaveParty(c);
    if (!P) {
      if (msg.a === 'create') code = newCode(4, (q) => parties.has(q));
      parties.set(code, (P = { code, size, mode, ids: [] })); // ("again": the first one back from a match opens the same team again)
    }
    P.ids.push(c.id); c.party = P.code;
    // someone joining a team that is already looking for a match goes along with it
    const g = lines[P.mode === 'br' ? P.size : P.mode].groups.find((q) => q.party === P.code);
    if (g && g.ids.length) { g.ids.push(c.id); c.state = 'queue'; }
    tellParty(P);
    queueNews();
    return;
  }
  if (msg.a === 'start') {
    const P = parties.get(c.party);
    if (!P || P.ids[0] !== c.id) return;
    const ids = P.ids.filter((id) => clients.has(id) && clients.get(id).state === 'lobby');
    if (!ids.length) return;
    for (const id of ids) clients.get(id).state = 'queue';
    lines[P.mode === 'br' ? P.size : P.mode].groups.push({ ids, since: now(), party: P.code });
    queueNews();
  }
}

// ---- bots: the server keeps their health like anybody's; the game of the player nearest to each one moves it and aims for it
const BOT_NAMES = ['Rook', 'Mika', 'Dusty', 'Ziggy', 'Nova Lee', 'Tank', 'Pepper', 'Echo', 'Juno', 'Flint', 'Kiki', 'Moss', 'Raze', 'Biscuit', 'Onyx', 'Sable', 'Tiko', 'Wren', 'Cobalt', 'Domino', 'Fable', 'Gizmo', 'Hazel', 'Indie', 'Jax', 'Koda', 'Lark', 'Maple', 'Nix', 'Otis', 'Pixel P', 'Quill', 'Rusty', 'Sprocket', 'Tango', 'Umbra', 'Vex', 'Waffles', 'Yara', 'Zeph'];
const BOT_SKINS = SKINS.filter((k) => !k.startsWith('win_') && k !== 'custom' && k !== 'pal');
const BOT_GUNS = ['rifle', 'smg', 'tactical', 'shotgun', 'burst', 'dmr', 'lmg', 'revolver', 'silenced', 'hornet', 'falcon', 'lever', 'double', 'scout'].filter((w) => WEAPONS[w]);
const pickOf = (l) => l[Math.floor(Math.random() * l.length)];
/** Guns you may bring along: not what blows up, and nothing that is only found in matches. */
const START = (w) => !!WEAPONS[w] && !['minigun', 'shrink', 'clucker', 'blaster'].includes(w) && ['hitscan', 'laser', 'bolt', 'melee'].includes(WEAPONS[w].type);
const EVERY = { has: (w) => w !== 'minigun', add() {} }; // (a bot's game knows what it carries)
const humans = (m) => [...m.players.values()].filter((p) => !p.bot && !p.gone && clients.has(p.id));
/** The connected player closest to a spot; `cur` keeps it unless somebody is clearly closer (so it doesn't flip to and fro). */
function hostFor(m, at, cur) {
  let best = null, bd = Infinity; const t = now();
  for (const p of humans(m)) {
    // (whoever is still loading, or has put the game away for a moment, can't run a bot: it would stand still for everybody)
    const d = Math.hypot(p.p[0] - at[0], p.p[2] - at[2]) * (p.id === cur ? 0.65 : 1) + (p.alive ? 0 : 40) + (t - (p.seen || 0) > 3000 ? 1e4 : 0);
    if (d < bd) { bd = d; best = p.id; }
  }
  return best;
}
function shareBots(m) {
  const l = [];
  for (const p of m.players.values()) if (p.bot) { const h = hostFor(m, p.p, p.host); if (h && h !== p.host) { p.host = h; l.push([p.id, h]); } }
  if (m.boss) { const h = hostFor(m, m.boss.p, m.boss.host); if (h && h !== m.boss.host) { m.boss.host = h; bcast(m, { t: 'boss', a: 'host', host: h }); } }
  if (l.length) { bcast(m, { t: 'host', l }); if (m.trust) tellRoles(m); }
}

function startMatch(teams, size = 1, mode = 'br', room = null) {
  teams = teams.map((t) => [...t]);
  const M = MODES[mode], rule = room ? room.rule || undefined : mode === 'crazy' ? cfg.RULE || ruleOf(Date.now()) : undefined; const season = mode === 'season' ? cfg.SEASON || seasonOf(new Date()) : undefined, game = M && M.game; const map = game ? 'FS1' + PG_LOOK[game][Math.floor(Math.random() * PG_LOOK[game].length)] + '576A' : room && M && room.map ? room.map : null;
  const FILL_ = room ? (room.bots ? FILL || 20 : 0) : FILL, BOTS_ = room ? room.bots : MODE_BOTS; if (M && M.as) mode = M.as;
  const real = teams.flat(), info = new Map(real.map((id) => [id, clients.get(id)]));
  const id = 'm' + nextId++;
  // bots take the empty places
  let bn = 0;
  const names = [...BOT_NAMES].sort(() => Math.random() - 0.5), used = new Set(real.map((q) => info.get(q).name));
  const bot = () => {
    const bid = id + 'b' + bn, skin = pickOf(BOT_SKINS); let name = names[bn++ % names.length]; while (used.has(name)) name += '2'; used.add(name);
    info.set(bid, { bot: true, name, skin, weapon: pickOf(BOT_GUNS), skill: +(room ? [0.08, 0.3, 0.66][room.skill] + Math.random() * 0.25 : 0.28 + Math.random() * 0.45).toFixed(2) });
    return bid;
  };
  if (M && M.hide) {
    // who seeks is drawn by lot; one in three, and always somebody who hides
    const l = teams.flat(); if (BOTS_) while (l.length < M.total) l.push(bot());
    for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; }
    const k = Math.max(1, Math.min(l.length - 1, Math.round(l.length * 0.3)));
    teams = [l.slice(k), l.slice(0, k)].filter((q) => q.length); size = 99;
  } else if (M && M.teams) {
    // two even sides; people who came together stay together when it fits
    const side = [[], []];
    for (const t of teams.sort((x, y) => y.length - x.length)) {
      const cap = Math.max(M.total, real.length + (real.length % 2)) / 2, s = side[0].length < side[1].length || (side[0].length === side[1].length && Math.random() < 0.5) ? 0 : 1;
      if (side[s].length + t.length <= cap) side[s].push(...t); else for (const q of t) side[side[s].length < cap ? s : 1 - s].push(q);
    }
    if (BOTS_) for (const q of side) while (q.length < M.total / 2) q.push(bot());
    teams = side.filter((q) => q.length); size = Math.max(M.total / 2, 2);
  } else if (game === 'hunt') { const l = teams.flat(); if (BOTS_) while (l.length < M.total) l.push(bot()); teams = [l]; size = M.total; } // all on the same boat
  else if (M && !M.coop) { teams = teams.flat().map((q) => [q]); if (BOTS_) while (teams.length < M.total) teams.push([bot()]); size = 1; }
  else if (!M && FILL_) {
    for (const t of teams) while (t.length < size) t.push(bot());
    while (teams.length * size < FILL_ || teams.length < 2) teams.push(Array.from({ length: size }, bot));
  }
  const ids = teams.flat(), teamOf = new Map(teams.flatMap((t, k) => t.map((q, i) => [q, { k, i, n: t.length }])));
  const n = ids.length;
  const arena = map ? [hashOf(map) % 1e9, BIOMES[map.charCodeAt(3) - 97] || 'meadow', 0, 0] : M ? pickOf((cfg.ARENAS || ARENAS).filter((q, i, l) => !season || q[1] === SEASON_LOOK[season] || !l.some((x) => x[1] === SEASON_LOOK[season]))) : null;
  // half-width in metres, in whole 100 m map blocks: 2 players = 800 m across, 24+ players = 1.8 km (20 x the old area).
  // With bots a match is smaller, so there is always somebody to fight.
  const mapSize = map ? (M && M.half) || MAP_HALF : M ? ARENA_SIZE : FILL_ && real.length < 30 ? 400 : Math.min(900, 50 * Math.round((4.47 * (80 + n * 5)) / 50));
  const seed = arena ? arena[0] : Math.floor(Math.random() * 1e9), biome = arena ? arena[1] : cfg.BIOME || BIOMES[Math.floor(Math.random() * BIOMES.length)];
  const water = !map && waterOf(biome) ? new Waters(waterOf(biome), seed, mapSize) : null, sea = !!water && water.kind === 'sea';
  // where people start: a ring that grows with the lobby, so two friends can find each other on a map this big
  const ring = M ? (M.coop ? 5 : mode === 'trust' ? 7 : map ? 32 : ARENA_R * 0.72) : Math.min(mapSize * (sea ? 0.5 : 0.7), 42 + 10 * n);
  const space = Math.max(0, mapSize - ring - 40) * (sea ? 0.35 : 1);
  const mk = mode === 'heist' ? ARENA_SIZE - M.r - 10 : ARENA_SIZE, crew = Math.random() < 0.5 ? 0 : 1; // (Getaway needs room for the chase)
  let mid = arena ? [Math.max(-mk, Math.min(mk, arena[2])), Math.max(-mk, Math.min(mk, arena[3]))] : [(Math.random() * 2 - 1) * space, (Math.random() * 2 - 1) * space];
  if (water && !arena) { // (somewhere with as much land as possible all round)
    let best = -1; for (let i = 0; i < 14; i++) { const c = [(Math.random() * 2 - 1) * space, (Math.random() * 2 - 1) * space]; let q = Math.random() * 0.5; for (let k = 0; k < 24; k++) { const r = ring * (k % 3 + 1) / 3, a = k * 0.2618 * 2.4; if (water.shore(c[0] + Math.sin(a) * r, c[1] + Math.cos(a) * r) > 8) q++; } if (q > best) { best = q; mid = c; } }
  }
  const players = new Map(), taken = [];
  const startAngle = Math.random() * Math.PI * 2;
  ids.forEach((cid) => {
    const c = info.get(cid);
    // teams stand round the ring; teammates start side by side
    const T = teamOf.get(cid), a = startAngle + (T.k / teams.length) * Math.PI * 2;
    const r = mode === 'heist' ? (T.k === crew ? 9 : 62) : mode === 'hide' ? (T.k ? 4 : 16) : n > 12 && !M ? ring * Math.sqrt(0.08 + 0.92 * ((T.k * 0.618034) % 1)) : ring; // big lobbies fill the circle, small ones stand round it
    const off = (T.i - (T.n - 1) / 2) * 3;
    let p = [mid[0] + Math.sin(a) * r + Math.cos(a) * off, 0, mid[1] + Math.cos(a) * r - Math.sin(a) * off];
    if (water) for (let i = 0; i < 12; i++) { // nobody starts in the water, or on top of somebody from another team
      const b = a + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.13, q = r * (1 - i * 0.03), w = water.dry(mid[0] + Math.sin(b) * q + Math.cos(b) * off, mid[1] + Math.cos(b) * q - Math.sin(b) * off, 5); p = [w[0], 0, w[1]];
      if (!taken.some((o) => Math.hypot(o[0] - w[0], o[1] - w[1]) < (o[2] === T.k ? 1.6 : M ? 4 : 14))) break;
    }
    taken.push([p[0], p[2], T.k]);
    if (!c.bot) { c.state = 'match'; c.matchId = id; c.box = c.zs = null; }
    const C = CHARS[c.skin] || CHARS.kade;
    players.set(cid, {
      id: cid, bot: !!c.bot, skill: c.skill, host: null, mul: c.bot ? 0.36 + c.skill * 0.36 : 1, team: T.k, name: c.name, skin: c.skin, look: c.look, nameFx: c.nameFx, banner: c.banner, crown: c.crown, pet: c.pet, petLv: c.petLv, pick: c.pick, p, yaw: a + Math.PI, pitch: 0, w: c.weapon,
      hp: C.hp, sh: C.perk === 'shield' ? 100 : 50, alive: true, perk: C.perk, lastHurt: 0, kills: 0, deaths: 0, place: 0, lv: 0, lives: M && M.lives ? M.lives : 0,
      allowed: c.bot ? EVERY : new Set([c.weapon, C.weapon, 'shotgun', 'rifle', 'pistol', 'pickaxe'].filter(START).concat(C.perk === 'grenadier' ? ['frag'] : [])), // the minigun comes only with the Juggernaut suit
      maxHp: C.hp, maxSh: 100, jugg: null, v: -1, sv: -1, ss: 0, vy: 0, vs: 0, carHits: new Map(), lastHeal: 0, lastBlast: 0, lastPhit: 0,
      armor: C.armor,
      shots: [], lastBuild: 0, hist: [{ t: now(), p }],
      cx: c.bot ? { id: cid, matchId: id, state: 'match', bot: true } : null,
    });
  });
  const m = {
    room: room ? room.code : null, only: (M && M.only) || (room && mode === 'tdm' && room.only) || null, pg: null, season, map, dis: room ? (room.dis ? { t: 35, n: 0 } : null) : mode === 'br' && cfg.DISASTERS !== false ? { t: cfg.DIS_T ?? 80 + Math.random() * 70, n: 0 } : null, bounty: null, hide: null,
    id, seed, mapSize, mode, M, arena: arena ? { x: mid[0], z: mid[1], r: M.r || ARENA_R } : null, biome: arena ? arena[1] : biome, water,
    size, players, started: now(), over: false, left: M && M.time ? M.time : 0, score: [0, 0], shareT: 0, secT: 0,
    taken: new Set(), chests: new Set(), vaults: new Set(), racks: new Set(), masks: new Map(), supers: 0, wrecks: new Set(), // loot is shared: each item / chest / suit once
    boss: null, bossT: mode === 'br' && cfg.BOSS !== false && !room ? (cfg.BOSS_T ?? 75 + Math.random() * 45) : 0,
    wave: 0, rest: 14, left0: new Map(), kicks: [], trust: null, heist: null, rule, birds: null,
    storm: arena
      ? { cx: mid[0], cz: mid[1], r: mode === 'heist' ? 700 : M.r || ARENA_R, fromR: M.r || ARENA_R, toR: mode === 'heist' ? 700 : M.r || ARENA_R, state: 'arena', t: 9999, dur: 20, phase: 4, tick: 1 }
      : { cx: mid[0] + (Math.random() - 0.5) * ring * 0.8, cz: mid[1] + (Math.random() - 0.5) * ring * 0.8, r: mapSize * 1.5, fromR: 0, toR: 0, state: 'wait', t: 45 + Math.round(mapSize * 0.05), dur: 20, phase: 0, tick: 1 },
  };
  if (water && !arena) { const [x, z] = water.dry(m.storm.cx, m.storm.cz, 24); m.storm.cx = x; m.storm.cz = z; }
  matches.set(id, m); m.no = nextId; m.at = now(); { let k = 0; for (const p of players.values()) p.ix = k++; }
  for (const p of players.values()) if (p.bot) p.host = hostFor(m, p.p, null);
  if (mode === 'gun' || mode === 'oitc') for (const p of players.values()) if (!p.bot) p.allowed = new Set([mode === 'gun' ? LADDER[0] : 'pistol', 'pickaxe']);
  if (m.only) for (const p of players.values()) { p.w = m.only; if (!p.bot) p.allowed = new Set([m.only, 'pickaxe']); }
  if (game) startParty(m, game, ids);
  if (mode === 'hide') { m.hide = { prep: cfg.PREP ?? 20, spots: null, callT: 24, as: new Map() }; for (const p of players.values()) { p.seek = p.team === 1; p.sh = p.maxSh = 0; p.armor = 0; p.perk = null; p.hp = p.maxHp = 100; p.w = p.seek ? 'rifle' : 'pickaxe'; if (!p.bot) p.allowed = new Set(p.seek ? ['rifle', 'shotgun', 'pistol', 'pickaxe'] : ['pickaxe']); } }
  const startMsg = {
    room: m.room || undefined, map: map || undefined, only: m.only || undefined, free: (M && M.free) || undefined, prep: m.hide ? m.hide.prep : m.pg ? m.pg.prep : undefined, game, season,
    t: 'start', matchId: id, seed, biome: m.biome, mapSize, structures: 0, size, mode, rule, crew: mode === 'heist' ? crew : undefined, arena: m.arena || undefined, goal: M ? (mode === 'gun' ? LADDER.length : M.goal) : undefined, ladder: mode === 'gun' ? LADDER : undefined, lives: M ? M.lives : undefined, bots: bn,
    players: [...players.values()].map((p) => ({ id: p.id, team: p.team, name: p.name, skin: p.skin, look: p.look, nameFx: p.nameFx, banner: p.banner, crown: p.crown, pet: p.pet, petLv: p.petLv, pick: p.pick, pid: p.bot ? undefined : (info.get(p.id) || {}).pid, bot: p.bot || undefined, skill: p.skill, host: p.host || undefined, spawn: p.p, w: p.bot ? p.w : undefined })),
  };
  if (mode === 'trust') m.trust = makeTrust(m);
  if (mode === 'heist') m.heist = { round: 1, crew, bank: null, exit: null, spots: [], gold: null, k: 0, nextIn: 0, age: 0 };
  if (rule === 'chicken') m.birds = { spots: null, l: [], k: 0 };
  for (const cid of real) send(clients.get(cid), startMsg);
  if (m.trust) tellRoles(m);
  tellVoices(m);
  log(`[match ${id}] ${mode} started with ${real.length} players and ${bn} bots${size > 1 ? ` in ${teams.length} teams of up to ${size}` : ''}`);
}

// ------------------------------------------------------------------ match logic
function bcast(m, msg, exceptId) {
  const not = exceptId ? (m.players.get(exceptId) || {}).host || exceptId : null; // (what a bot does comes from its host's game, which has already shown it)
  let j = null; const keep = !FLEETING.has(msg.t);
  for (const p of m.players.values()) if (!p.bot && p.id !== not) { const c = clients.get(p.id); if (c && c.ws) put(c, j || (j = JSON.stringify(msg)), keep); }
}

// ---- small updates: the match's side (see Writer)
const GUNS = Object.keys(WEAPONS), GUN_NO = new Map(GUNS.map((w, i) => [w, i])), W = new Writer(), tmp = new Int32Array(QN); let few = [0, 0, 0];
const wide = (m) => m.players.size <= 250;
/** What this player looks like in numbers, and what of it is new since the last time. Once per tick, for everybody together. */
function look(m, p) {
  const q = tmp; q[0] = i16(p.p[0] * 32); q[1] = i16(p.p[1] * 100); q[2] = i16(p.p[2] * 32); q[3] = turn16(p.yaw); q[4] = Math.max(-127, Math.min(127, Math.round(p.pitch * 100)));
  q[5] = GUN_NO.get(p.w) ?? 0; q[6] = (p.c ? 1 : 0) | (p.alive ? 2 : 0) | (p.r ? 4 : 0); q[7] = Math.max(0, Math.round(p.hp)); q[8] = Math.max(0, Math.round(p.sh)); for (let i = 9; i < QN; i++) q[i] = 0;
  if (p.v >= 0) { q[9] = p.v + 1; q[10] = turn16(p.vy || 0); q[11] = i16((p.vs || 0) * 10); q[12] = p.vf === undefined ? 255 : Math.round(p.vf * 250); if (p.vq) { q[13] = i16(p.vq[0] * 1000); q[14] = i16(p.vq[1] * 1000); q[15] = i16(p.vq[2] * 1000); q[16] = 1; } q[17] = p.vb & 3; }
  if (p.sv >= 0) { q[18] = p.sv + 1; q[19] = p.ss; } q[20] = p.gl || 0; q[21] = p.jt || 0; const k = maskOf(p); if (k) { q[22] = k[0]; q[23] = Math.max(0, Math.round(k[1] * 10)); }
  const em = p.em || '', o = p.q; if (!o) { p.q = Int32Array.from(q); p.qem = em; p.chg = m.tick; p.was = -1; p.hot = m.tick; p.full = p.bit = null; return; }
  let mask = 0; for (let g = 0; g < 6; g++) { const [a, b] = PARTS[g]; for (let i = a; i < b; i++) if (q[i] !== o[i]) { mask |= g ? 2 << g : 2; break; } } if (em !== p.qem) mask |= 128;
  if (!mask) return;
  if (mask & 2) { few = [q[0] - o[0], q[1] - o[1], q[2] - o[2]]; if (few.every((v) => v >= -127 && v <= 127)) mask = (mask & ~2) | 1; }
  p.was = p.chg; p.chg = m.tick; if (mask & 88) p.hot = m.tick; o.set(q); p.qem = em; p.full = null; const n = W.n; writePlayer(W, p.ix, o, em, mask, few); p.bit = W.b.slice(n, W.n); W.n = n;
}
const whole = (p) => { if (!p.full) { const q = p.q, n = W.n; writePlayer(W, p.ix, q, p.qem, 2 | 4 | 8 | 16 | (q[9] ? 32 : 0) | (q[18] || q[20] || q[21] || q[22] ? 64 : 0) | (p.qem ? 128 : 0), few); p.full = W.b.slice(n, W.n); W.n = n; } return p.full; };
/** Everything `me` should hear this tick, as small as it gets. all: everybody, wherever they are. */
function update(m, me, c, l, all, ghost) {
  if (cfg.stuck && cfg.stuck(c.ws)) { c.zs = c.box = null; return; } // (a line that can't keep up: nothing piles up, and once it moves again they hear everything afresh)
  let S = c.zs, fresh = false; if (!S || S.m !== m.id) { S = c.zs = { m: m.id, at: new Int32Array(l.length).fill(-1), near: new Uint8Array(l.length), idle: 99, storm: '' }; fresh = true; }
  const s = m.storm, code = `${s.cx.toFixed(2)},${s.cz.toFixed(2)},${s.r.toFixed(2)},${s.phase},${s.state}`, tell = code !== S.storm || m.tick % 15 === 0, x = me.p[0], z = me.p[2]; let swaps = 0; const F = [], B = [], T = [];
  for (let i = 0; i < l.length; i++) {
    const o = l[i], dx = o.p[0] - x, dz = o.p[2] - z, near = ghost || o === me || dx * dx + dz * dz < 115600 ? 1 : 0;
    if (near !== S.near[i]) { S.near[i] = near; T.push(i); swaps++; }
    if (o === me) { if (S.at[i] < o.hot) { F.push(whole(o)); S.at[i] = m.tick; } continue; } // (where you are yourself, your own game knows best: only your health and the like)
    if ((near || all) && S.at[i] < o.chg) { if (o.chg === m.tick && S.at[i] >= o.was && S.at[i] >= 0) B.push(o.bit); else F.push(whole(o)); }
    if (near || all) S.at[i] = m.tick;
  }
  const box = c.box, news = tell || swaps || F.length || B.length || S.idle > 2; if (!news && !box) { S.idle++; return; }
  W.n = 0; if (box) { c.box = null; for (const q of box) { W.uv(q.length); W.put(q); } } W.u8(0); if (!news) { S.idle++; wire(c.ws, W); return; } S.idle = 0;
  W.u8((tell ? 1 : 0) | (fresh ? 2 : 0)); if (tell) { S.storm = code; W.u8((Math.min(31, s.phase) << 3) | Math.max(0, PHASES.indexOf(s.state))); W.sv(s.cx * 100); W.sv(s.cz * 100); W.uv(s.r * 100); W.uv(s.t * 10); }
  W.u8(swaps); for (const i of T) W.u8(i); W.u8(F.length); for (const q of F) W.put(q); for (const q of B) W.put(q);
  wire(c.ws, W);
}
const wire = cfg.wire || ((ws, w) => ws.send(w.cut()));
/** Somebody shot: for whoever is near enough to see or hear it, and whoever is only watching. */
function tellShot(m, me, w, o, d) {
  let text = null, small = null; const not = (m.players.get(me.id) || {}).host || me.id;
  for (const p of m.players.values()) {
    if (p.bot || p.gone || p.id === not || (p.alive && Math.hypot(p.p[0] - me.p[0], p.p[2] - me.p[2]) > 340)) continue; const c = clients.get(p.id); if (!c || !c.ws || c.ws.readyState !== 1) continue;
    if (!c.z || !wide(m)) { c.ws.send(text || (text = JSON.stringify({ t: 'shot', id: me.id, w, o, d }))); continue; }
    if (!small) { W.n = 0; W.u8(2); W.u8(me.ix); W.u8(GUN_NO.get(w) ?? 0); W.u16(i16(o[0] * 32)); W.u16(i16(o[1] * 100)); W.u16(i16(o[2] * 32)); for (const v of d) W.u16(i16(v * 32767)); small = W.cut(); } pop(c, small);
  }
}
/** Into the next packet: a few hundredths of a second later, but one packet instead of two. */
const pop = (c, q) => { const l = c.box || (c.box = []); if (l.length < 200) l.push(q); };
/** The zombies one player's game runs, for everybody near them. */
function tellZombies(m, me, l) {
  let text = null, small = null;
  for (const p of m.players.values()) {
    if (p === me || p.bot || Math.hypot(p.p[0] - me.p[0], p.p[2] - me.p[2]) > 260) continue; const c = clients.get(p.id); if (!c || !c.ws || c.ws.readyState !== 1) continue;
    if (!c.z || !wide(m)) { c.ws.send(text || (text = JSON.stringify({ t: 'zs', id: me.id, l }))); continue; }
    if (!small) { W.n = 0; W.u8(3); W.u8(me.ix); for (const q of l) { W.uv(parseInt(q[0].slice(me.id.length + 1), 10) || 0); W.u16(i16(q[1] * 32)); W.u16(i16(q[2] * 100)); W.u16(i16(q[3] * 32)); W.u8(turn16(q[4]) >> 8); W.u8(ZMODES.indexOf(q[5])); } small = W.cut(); } pop(c, small);
  }
}

function aliveCount(m) {
  let n = 0;
  for (const p of m.players.values()) if (p.alive) n++;
  return n;
}

const aliveTeams = (m) => new Set([...m.players.values()].filter((p) => p.alive).map((p) => p.team));
/** Teammates can't hurt each other. */
const friends = (m, a, b) => !!a && !!b && a !== b && (m.trust ? m.trust.roles.get(a.id) === 'traitor' && m.trust.roles.get(b.id) === 'traitor' : m.size > 1 && a.team === b.team);
const cabOf = (p) => (p.v >= 0 ? p.v : p.sv >= 0 ? p.sv : -1); // which car or bike somebody sits in

function killPlayer(m, victim, killer, why) {
  if (!victim.alive) return;
  victim.alive = false;
  victim.turn = 0;
  victim.diedAt = now();
  victim.hp = 0;
  victim.v = -1; victim.sv = -1; untie(m, victim); // out of the car they were in, off anybody's shoulders
  victim.deaths++; victim.run = 0; if (killer && killer !== victim) { if (killer.perk === 'comeback' && killer.alive && !m.surv) killer.hp = Math.min(killer.maxHp, killer.hp + 30); killer.run = (killer.run || 0) + 1; payBounty(m, victim, killer); }
  if (m.M) return killedInMode(m, victim, killer, why);
  if (m.size === 1) victim.place = aliveCount(m) + 1;
  else { const left = aliveTeams(m); if (!left.has(victim.team)) for (const p of m.players.values()) if (p.team === victim.team) p.place = left.size + 1; } // (a team's place is settled when its last player is out)
  if (killer && killer !== victim) killer.kills++;
  bcast(m, { t: 'kill', victim: victim.id, killer: killer ? killer.id : null, kills: killer ? killer.kills : 0, why });
  checkEnd(m);
}

/** Quick modes and survival: points, the next gun, lives, and coming back. */
function killedInMode(m, victim, killer, why) {
  const by = killer && killer !== victim ? killer : null;
  if (m.trust) return killedInTrust(m, victim, by, why);
  if (m.hide) return found(m, victim, by, why);
  if (m.pg) return outOfParty(m, victim, why);
  if (by) by.kills++;
  bcast(m, { t: 'kill', victim: victim.id, killer: killer ? killer.id : null, kills: killer ? killer.kills : 0, why });
  if (m.heist && dropGold(m, victim)) tellGold(m);
  if (m.mode === 'surv') {
    if (!humans(m).some((p) => p.alive)) finish(m, null);
    return;
  }
  if (by && m.mode === 'tdm') { m.score[by.team]++; if (m.score[by.team] >= m.M.goal) { tellScore(m); return finish(m, by.team); } }
  if (by && m.mode === 'gun') {
    if (by.w === 'pickaxe' && by.lv < LADDER.length - 1 && victim.lv > 0) { victim.lv--; } // a pickaxe takes one step from them
    by.lv++;
    if (by.lv >= LADDER.length) { tellScore(m); return finish(m, by.team); }
    arm(m, by);
  }
  if (by && m.mode === 'oitc') bcast(m, { t: 'arm', id: by.id, w: 'pistol', add: 1 });
  if (m.M.lives) {
    victim.lives--;
    if (victim.lives <= 0) {
      victim.out = true;
      const left = [...m.players.values()].filter((p) => !p.out && !p.gone);
      victim.place = left.length + 1;
      tellScore(m);
      if (left.length <= 1) finish(m, left[0] ? left[0].team : null);
      return;
    }
  }
  victim.back = now() + m.M.back * 1000;
  tellScore(m);
}
function arm(m, p) {
  const w = m.mode === 'gun' ? LADDER[p.lv] : 'pistol';
  if (p.jugg) p.before = new Set([w, 'pickaxe']); // (a juggernaut keeps the minigun until the suit gives in)
  else { p.w = w; if (!p.bot) p.allowed = new Set([w, 'pickaxe']); }
  bcast(m, { t: 'arm', id: p.id, w, lv: p.lv, ammo: m.mode === 'oitc' ? 1 : undefined });
}
function tellScore(m) {
  if (m.trust) return bcast(m, { t: 'score', left: Math.max(0, Math.ceil(m.left)), l: [] }); // (who eliminated whom stays a secret)
  bcast(m, { t: 'score', left: Math.max(0, Math.ceil(m.left)), team: m.M.teams ? m.score : undefined, l: [...m.players.values()].filter((p) => !p.gone).map((p) => [p.id, p.kills, m.mode === 'gun' ? p.lv : p.lives, p.deaths]) });
}
/** Back on your feet, as far from the enemy as the arena allows. */
function comeBack(m, p, swap = false) {
  let best = null, bs = -1; const H = m.heist, near = H && (goldAt(m) || H.bank);
  for (let i = 0; i < 14; i++) {
    const a = Math.random() * Math.PI * 2, r = m.mode === 'surv' ? 3 + Math.random() * 8 : m.arena.r * (0.25 + Math.random() * 0.55), at = [m.arena.x + Math.sin(a) * r, 0, m.arena.z + Math.cos(a) * r];
    if (near) { const d = swap ? (p.team === H.crew ? 9 : 62) + Math.random() * 6 : 45 + Math.random() * 40; at[0] = near[0] + Math.sin(a) * d; at[2] = near[1] + Math.cos(a) * d; const o = Math.hypot(at[0] - m.arena.x, at[2] - m.arena.z), k = Math.min(1, (m.arena.r - 12) / (o || 1)); at[0] = m.arena.x + (at[0] - m.arena.x) * k; at[2] = m.arena.z + (at[2] - m.arena.z) * k; }
    let q = 999; for (const o of m.players.values()) if (o.alive && o !== p && !friends(m, o, p)) q = Math.min(q, Math.hypot(o.p[0] - at[0], o.p[2] - at[2]));
    if (m.map) { at[0] = Math.max(-42, Math.min(42, at[0])); at[2] = Math.max(-42, Math.min(42, at[2])); }
    else if (m.water) { const w = dryAt(m, at, 4); at[0] = w[0]; at[2] = w[2]; }
    if (q > bs) { bs = q; best = at; }
  }
  if (p.jugg) { const C = CHARS[p.skin] || CHARS.kade; p.jugg = null; p.maxHp = C.hp; p.maxSh = 100; p.armor = C.armor; p.allowed = p.before || p.allowed; } // (the suit is gone)
  p.fx = null; p.burn = null; p.mask = null; p.v = -1; p.sv = -1; p.alive = true; p.back = 0; p.turn = 0; p.hp = p.maxHp; p.sh = m.hide ? 0 : p.perk === 'shield' ? 100 : 50; p.p = best; p.hist = [{ t: now(), p: best }]; p.lastHurt = now(); p.safe = now() + 1500; p.warp = now() + 2500;
  if (p.bot) p.host = hostFor(m, best, null) || p.host;
  bcast(m, { t: 'spawn', id: p.id, p: best, hp: p.hp, sh: p.sh, host: p.host || undefined });
  if (m.mode === 'gun' || m.mode === 'oitc') arm(m, p);
}
/** A quick mode or a survival run is over. `team`: who won (null: nobody; survival never has a winner, only a wave reached). */
function finish(m, team) {
  if (m.over) return;
  m.over = true;
  const l = [...m.players.values()].filter((p) => !p.gone);
  const won = (p) => (m.pg && m.pg.share ? p.alive : m.hide ? p.team === team && !p.found : m.trust ? m.trust.roles.get(p.id) === team : p.team === team);
  const worth = (p) => (won(p) ? 1e6 : 0) + (m.pg ? partyWorth(p) : 0) + (m.mode === 'gun' ? p.lv * 1e3 : m.mode === 'oitc' ? Math.max(0, p.lives) * 1e3 : 0) + (m.pg && m.pg.game !== 'soccer' && m.pg.game !== 'park' && !m.pg.hunt ? 0 : p.kills * 10) - p.deaths * 0.01;
  l.sort((a, b) => worth(b) - worth(a)).forEach((p, i) => { p.place = m.M.teams || m.trust || m.hide || (m.pg && m.pg.hunt) ? (won(p) ? 1 : 2) : m.mode === 'surv' || (m.pg && m.pg.share && won(p)) ? 1 : i + 1; });
  const top = l[0] || null;
  bcast(m, { t: 'end', mode: m.mode, game: m.pg ? m.pg.game : undefined, beasts: m.pg && m.pg.hunt ? m.pg.done : undefined, wave: m.mode === 'surv' ? m.wave : undefined, winner: team !== null && top ? top.id : null, team, score: m.M.teams ? m.score : undefined, rule: m.rule, done: m.trust ? m.trust.done : undefined, standings: l.map((p) => ({ id: p.id, role: m.trust ? m.trust.roles.get(p.id) : undefined, team: p.team, name: p.name, kills: p.kills, deaths: p.deaths, lv: p.lv, place: p.place, bot: p.bot || undefined })) });
  for (const p of m.players.values()) if (!p.gone) rank(m, p);
  log(`[match ${m.id}] ${m.mode} ended`);
  closeMatch(m);
}
function closeMatch(m) {
  setTimeout(() => {
    for (const p of m.players.values()) { const c = clients.get(p.id); if (c && c.matchId === m.id) { c.state = 'lobby'; c.matchId = null; } }
    matches.delete(m.id);
  }, 5000);
}

// ---- Zombie Survival: every player's game runs a share of the wave and says how many of its zombies are left
function startWave(m) {
  m.wave++; m.rest = 0;
  const H = humans(m), k = H.length, n = m.wave, boss = n % 5 === 0;
  const total = Math.min(70, Math.round((5 + n * 3.2) * (0.62 + 0.38 * k) * (boss ? 0.6 : 1)));
  const quota = {}; m.left0 = new Map();
  H.forEach((p, i) => { const q = Math.floor(total / k) + (i < total % k ? 1 : 0); quota[p.id] = q; m.left0.set(p.id, q); });
  m.waveAt = now();
  bcast(m, { t: 'wave', n, quota, total, hp: +(0.8 + n * 0.11).toFixed(2), fast: +Math.min(0.95, 0.25 + n * 0.06).toFixed(2) });
  if (boss) spawnBoss(m, [m.arena.x, 0, m.arena.z], 1100 + 900 * k + 500 * (n / 5 - 1) * (0.6 + 0.4 * k));
}
function tickSurvival(m, dt) {
  if (m.rest > 0) {
    m.rest -= dt;
    if (m.rest <= 0) startWave(m);
    return;
  }
  // a player who left: the others finish their share
  for (const [id, q] of m.left0) if (!clients.has(id) || (m.players.get(id) || {}).gone) {
    m.left0.delete(id);
    const H = humans(m);
    if (q > 0 && H.length) { const o = H[Math.floor(Math.random() * H.length)]; m.left0.set(o.id, (m.left0.get(o.id) || 0) + q); send(clients.get(o.id), { t: 'waveadd', n: q }); }
  }
  let left = 0; for (const q of m.left0.values()) left += q;
  if (left > 0 || m.boss || now() - m.waveAt < 2500) return;
  // cleared: a breather, and everybody who was down is back
  m.rest = 22;
  bcast(m, { t: 'rest', n: m.wave, s: 22 });
  for (const p of m.players.values()) if (!p.alive && !p.gone) comeBack(m, p);
}

// ---- Trust Nobody: bring the crates home while two of you are secretly working against it
const T_GOAL = 8, T_TRAITORS = 2;
function makeTrust(m) {
  const ids = [...m.players.keys()].sort(() => Math.random() - 0.5);
  return { roles: new Map(ids.map((q, i) => [q, i < T_TRAITORS ? 'traitor' : 'loyal'])), done: 0, hub: null, spots: [], crates: [], n: 0, dead: 0, end: null };
}
/** Everybody learns their own side; traitors know each other; the game that runs a bot has to know what it's up to. */
function tellRoles(m) {
  const R = m.trust.roles;
  for (const p of humans(m)) {
    const bots = {}; for (const q of m.players.values()) if (q.bot && q.host === p.id) bots[q.id] = R.get(q.id);
    send(clients.get(p.id), { t: 'trust', a: 'role', role: R.get(p.id), pals: R.get(p.id) === 'traitor' ? [...R].filter(([id, r]) => r === 'traitor' && id !== p.id).map(([id]) => id) : undefined, bots });
  }
}
const tellCrates = (m) => bcast(m, { t: 'trust', a: 'state', done: m.trust.done, goal: T_GOAL, hub: m.trust.hub, crates: m.trust.crates.map((q) => ({ k: q.k, p: q.p.map((v) => +v.toFixed(2)), by: q.by })) });
function newCrate(m) {
  const T = m.trust, far = (s) => Math.hypot(s[0] - T.hub[0], s[1] - T.hub[1]);
  const free = T.spots.filter((s) => s !== T.lastSpot && !T.crates.some((q) => Math.hypot(q.p[0] - s[0], q.p[1] - s[1]) < 25)), l = free.filter((s) => far(s) > 62), at = pickOf(l.length ? l : free.length ? free : T.spots);
  T.lastSpot = at; T.crates.push({ k: ++T.n, p: [...at], by: null });
}
function trustPlaces(m, l) {
  const T = m.trust; if (T.hub) return;
  T.hub = l[0]; T.spots = l.slice(1); newCrate(m); newCrate(m); tellCrates(m);
}
function letCrateGo(m, p) {
  const q = m.trust.crates.find((x) => x.by === p.id); if (!q) return false;
  q.by = null; q.p = [p.p[0], p.p[2]]; return true;
}
function killedInTrust(m, victim, by, why) {
  const T = m.trust, R = T.roles, r = R.get(victim.id);
  victim.out = true;
  const wrong = by && R.get(by.id) === 'loyal' && r === 'loyal';
  if (by && !wrong) by.kills++;
  bcast(m, { t: 'kill', victim: victim.id, killer: by ? by.id : null, why, role: r });
  if (letCrateGo(m, victim)) tellCrates(m);
  trustEnd(m); if (m.over) return;
  // a loyal fighter who eliminates a loyal fighter: the first time their guns lock for a while, the second time they're out too
  if (wrong && by.alive) {
    by.strikes = (by.strikes || 0) + 1;
    if (by.strikes > 1) return killPlayer(m, by, null, 'guilt');
    by.jam = now() + 20000;
    send(clients.get(by.bot ? by.host : by.id), { t: 'trust', a: 'jam', id: by.id, s: 20 });
  }
}
function trustEnd(m) {
  const R = m.trust.roles; let loyal = 0, traitors = 0;
  for (const p of m.players.values()) if (p.alive && !p.gone) if (R.get(p.id) === 'traitor') traitors++; else loyal++;
  if (!traitors) finish(m, 'loyal'); else if (!loyal) finish(m, 'traitor');
  return [loyal, traitors];
}
function tickTrust(m, dt) {
  const T = m.trust;
  T.age = (T.age || 0) + dt;
  if (!T.hub && T.age > 12) trustPlaces(m, [[m.arena.x, m.arena.z], ...Array.from({ length: 9 }, (_, i) => [m.arena.x + Math.sin(i * 0.698) * 80, m.arena.z + Math.cos(i * 0.698) * 80])]); // (no game told us where the roads are)
  if (T.hub) for (const q of [...T.crates]) {
    if (!q.by) continue;
    const p = m.players.get(q.by);
    if (!p || !p.alive) { q.by = null; if (p) q.p = [p.p[0], p.p[2]]; tellCrates(m); continue; }
    if (Math.hypot(p.p[0] - T.hub[0], p.p[2] - T.hub[1]) > 7.5) continue;
    T.crates.splice(T.crates.indexOf(q), 1); T.done++;
    bcast(m, { t: 'trust', a: 'home', id: p.id, done: T.done });
    if (T.done >= T_GOAL) { tellCrates(m); return finish(m, 'loyal'); }
    tellCrates(m); T.nextIn = 5;
  }
  // the next one turns up a moment later
  if (T.hub && T.crates.length < 2 && T.done + T.crates.length < T_GOAL && (T.nextIn = (T.nextIn ?? 5) - dt) <= 0) { newCrate(m); tellCrates(m); T.nextIn = 5; }
  // no real person left in it: nobody has to wait for the bots to sort it out
  if (humans(m).some((p) => p.alive)) { T.dead = 0; return; }
  T.dead += dt;
  if (T.dead > 8) { const [loyal, traitors] = trustEnd(m); if (!m.over) finish(m, loyal > traitors * 2 ? 'loyal' : 'traitor'); }
}

// ---- Getaway: the crew carries the gold from the bank to the helicopter, the others bring it back. Half time: they swap
const goldAt = (m) => { const g = m.heist.gold; if (!g) return null; const p = g.by && m.players.get(g.by); return p ? [p.p[0], p.p[2]] : g.p; };
const tellGold = (m, a = 'state', more = {}) => { const H = m.heist; bcast(m, { t: 'heist', a, round: H.round, crew: H.crew, bank: H.bank, exit: H.exit, gold: H.gold ? { k: H.gold.k, p: H.gold.p.map((v) => +v.toFixed(2)), by: H.gold.by, home: H.gold.home } : null, ...more }); };
function heistPlaces(m, l) {
  const H = m.heist; if (H.bank) return;
  H.bank = l[0]; H.spots = l.slice(1); newExit(m); newGold(m); tellGold(m);
}
function newExit(m) {
  const H = m.heist, far = (s) => Math.hypot(s[0] - H.bank[0], s[1] - H.bank[1]), l = H.spots.filter((s) => !H.exit || Math.hypot(s[0] - H.exit[0], s[1] - H.exit[1]) > 90), L = l.length ? l : H.spots;
  const good = L.filter((s) => far(s) > 125); H.exit = good.length ? pickOf(good) : [...L].sort((a, b) => far(b) - far(a))[0];
}
function newGold(m) { const H = m.heist; H.gold = { k: ++H.k, p: [...H.bank], by: null, home: true, t: 0 }; }
function dropGold(m, p) { const g = m.heist && m.heist.gold; if (!g || g.by !== p.id) return false; g.by = null; g.p = [p.p[0], p.p[2]]; g.t = 0; return true; }
function tickHeist(m, dt) {
  const H = m.heist; H.age += dt;
  if (!H.bank) { if (H.age > 12) heistPlaces(m, [[m.arena.x, m.arena.z], ...Array.from({ length: 12 }, (_, i) => [m.arena.x + Math.sin(i * 0.52) * 160, m.arena.z + Math.cos(i * 0.52) * 160])]); return; }
  if (!H.gold) { H.nextIn -= dt; if (H.nextIn <= 0) { newExit(m); newGold(m); tellGold(m, 'new'); } }
  const g = H.gold; if (!g) return;
  if (!g.by) {
    // lying about for too long: it goes back to the bank
    if (!g.home) { g.t += dt; if (g.t > 30) { newGold(m); tellGold(m, 'back', { id: null }); } }
    return;
  }
  const p = m.players.get(g.by);
  if (!p || !p.alive || p.gone) { g.by = null; if (p) g.p = [p.p[0], p.p[2]]; g.t = 0; tellGold(m); return; }
  g.p = [p.p[0], p.p[2]];
  if (p.team === H.crew) {
    if (Math.hypot(g.p[0] - H.exit[0], g.p[1] - H.exit[1]) > 8.5) return;
    m.score[H.crew]++; p.golds = (p.golds || 0) + 1; H.gold = null; H.nextIn = 6;
    tellGold(m, 'out', { id: p.id }); tellScore(m);
    if (H.round === 2 && m.score[H.crew] > m.score[1 - H.crew]) finish(m, H.crew); // (nobody can catch up any more)
  } else if (Math.hypot(g.p[0] - H.bank[0], g.p[1] - H.bank[1]) < 8.5) { p.saves = (p.saves || 0) + 1; newGold(m); tellGold(m, 'back', { id: p.id }); }
}
/** The first round is over: the sides swap, everybody starts again from the bank. */
function swapSides(m) {
  const H = m.heist; H.round = 2; H.crew = 1 - H.crew; m.left = m.M.time; m.kicks = [];
  if (H.bank) { newExit(m); newGold(m); }
  tellGold(m, 'swap');
  for (const p of m.players.values()) if (!p.gone) comeBack(m, p, true);
  tellScore(m);
}

// ---- Crazy Day with chickens: they look harmless
const BIRDS = 16, BIRD_R = 6.5;
const tellBirds = (m, more = {}) => bcast(m, { t: 'birds', l: m.birds.l, ...more });
function newBird(m) { const B = m.birds, free = B.spots.filter((s) => !B.l.some((b) => Math.hypot(b[1] - s[0], b[2] - s[1]) < 7)); const s = pickOf(free.length ? free : B.spots); B.l.push([++B.k, s[0], s[1]]); }
function boomBird(m, k, by) {
  const B = m.birds, i = B.l.findIndex((b) => b[0] === k); if (i < 0) return;
  const [, x, z] = B.l.splice(i, 1)[0];
  bcast(m, { t: 'birds', boom: k, by: by.id });
  setTimeout(() => { if (!m.over) { newBird(m); tellBirds(m); } }, 5000);
  for (const q of [...m.players.values()]) {
    if (!q.alive || friends(m, by, q)) continue;
    const d = Math.hypot(q.p[0] - x, q.p[2] - z); if (d > BIRD_R + 1.5) continue;
    applyDamage(m, q, Math.round(105 * (1 - 0.6 * Math.min(1, d / BIRD_R)) * (q === by ? 0.35 : 1)), q === by ? null : by, 'chicken'); if (m.over) return;
  }
}

// ---- sharing a car: throwing somebody out
function tickKicks(m) {
  const t = now();
  for (const k of [...m.kicks]) {
    if (t < k.at) continue;
    m.kicks.splice(m.kicks.indexOf(k), 1);
    const a = m.players.get(k.by), b = m.players.get(k.id);
    if (!a || !b || !a.alive || !b.alive || cabOf(a) < 0 || cabOf(a) !== cabOf(b)) continue;
    b.kicked = { by: a.id, t };
    if (m.heist && m.heist.gold && m.heist.gold.by === b.id) { m.heist.gold.by = a.id; tellGold(m, 'steal', { id: a.id, from: b.id }); } // (the gold stays in the car)
    bcast(m, { t: 'kick', a: 'out', by: a.id, id: b.id });
  }
}

// ---- voice: small pieces of sound go through the server (nobody sees anybody's address) to the people close enough to hear them
const VOICE_R = 38, REPORTS = 3, BAN = 24 * 3600e3;
const bans = cfg.bans || new Map(), reports = new Map(); // by the anonymous number of an installation
const pidOf = (s) => { if (typeof s !== 'string' || !/^[a-z0-9]{16,40}$/.test(s)) return null; let a = 0x811c9dc5, b = 0x1b873593; for (let i = 0; i < s.length; i++) { a = Math.imul(a ^ s.charCodeAt(i), 16777619) >>> 0; b = Math.imul(b ^ s.charCodeAt(i), 2246822519) >>> 0; b = (b ^ (b >>> 13)) >>> 0; } return a.toString(36) + b.toString(36); };
const banned = (c) => { const u = bans.get(c.pid); if (!u) return 0; if (u < now()) { bans.delete(c.pid); return 0; } return u; };
/** Friends: the same own room, or a team made with a code. */
const pals = (m, a, b) => !!m.room || (!!a.party && a.party === b.party);
/** Do these two hear each other however far apart they are? Friends and teammates do, and so does everybody while only a few real
 *  people are in the match. Not in Trust Nobody: whispering in a corner is what that game is about. */
const farVoice = (m, me, p, a, b) => m.over || (m.size > 1 && me.team === p.team && !m.trust) || (!m.trust && (pals(m, a, b) || humans(m).length <= 4));
/** Who has voice on in this match, who of them you hear from anywhere, and who has it off (only people who have it on themselves are told). */
function tellVoices(m) {
  const all = humans(m), on = all.filter((p) => { const c = clients.get(p.id); return c.vOn && !c.lost && !banned(c); }), l = on.map((p) => p.id);
  for (const p of all) { const c = clients.get(p.id); if (c.vOn) send(c, { t: 'vwho', l, f: on.filter((q) => q !== p && farVoice(m, p, q, c, clients.get(q.id))).map((q) => q.id), o: all.filter((q) => !on.includes(q)).map((q) => q.id) }); }
}
function onVoice(c, msg, t) {
  const m = matches.get(c.matchId), me = m && m.players.get(c.id);
  if (!me || me.gone || !c.vOn || !c.pid || banned(c)) return;
  if (typeof msg.d !== 'string' || msg.d.length < 8 || msg.d.length > 1100 || !/^[A-Za-z0-9+/]+={0,2}$/.test(msg.d) || !Number.isInteger(msg.n)) return;
  if (t - (c.vT || 0) > 1000) { c.vT = t; c.vN = 0; } if (++c.vN > 26) return;
  const out = { t: 'vc', id: c.id, n: msg.n, d: msg.d, r: c.vRec ? 1 : undefined }, wide = { ...out, f: 1 }; // (f: at full loudness, wherever they are)
  for (const p of humans(m)) {
    if (p === me) continue;
    const q = clients.get(p.id);
    if (!q.vOn || (q.vBlock && q.vBlock.has(c.pid)) || (c.vBlock && c.vBlock.has(q.pid))) continue;
    const far = farVoice(m, me, p, c, q);
    // once the match is decided everybody hears everybody; before that the eliminated only talk among themselves (and with their friends)
    if (!m.over) {
      const mate = m.size > 1 && me.team === p.team;
      if (!mate && (m.trust || (m.mode === 'br' && !pals(m, c, q))) && me.alive !== p.alive) continue;
      const near = Math.hypot(p.p[0] - me.p[0], p.p[2] - me.p[2]) < VOICE_R || (cabOf(me) >= 0 && cabOf(me) === cabOf(p));
      if (me.alive && !near && !mate && !far) continue;
    }
    send(q, far ? wide : out);
  }
}
function onReport(c, msg, t) {
  const m = matches.get(c.matchId), q = m && m.players.has(msg.id) && clients.get(msg.id);
  if (!q || q === c || !q.pid || !c.pid || t - (c.repT || 0) < 2000) return;
  c.repT = t;
  const why = String(msg.why || '').replace(/[^\w ]/g, '').slice(0, 24), l = reports.get(q.pid) || new Map();
  for (const [k, at] of l) if (t - at > BAN) l.delete(k);
  l.set(c.pid, t); reports.set(q.pid, l);
  log(`[report] ${c.name} (${c.pid}) reported ${q.name} (${q.pid}): ${why || 'voice'}, ${l.size} different players in 24 h`);
  send(c, { t: 'vreported', id: msg.id });
  if (l.size >= REPORTS) { bans.set(q.pid, t + BAN); if (cfg.saveBan) cfg.saveBan(q.pid, t + BAN); reports.delete(q.pid); log(`[report] ${q.name} (${q.pid}): voice off for 24 hours`); send(q, { t: 'vban', h: 24 }); tellVoices(m); }
}

// ---- the giant bosses: the server keeps the health; the nearest player's game moves it, everybody's game works out what hits THEM
const BOSS_OF = { desert: 'scorpion', west: 'scorpion', jungle: 'scorpion', city: 'mech', neon: 'mech', rain: 'mech', night: 'mech', snow: 'frost', volcano: 'magma', meadow: 'golem', autumn: 'golem', dusk: 'golem', island: 'scorpion', river: 'golem' };
function spawnBoss(m, at, hp) {
  const kind = BOSS_OF[m.biome] || 'golem';
  m.boss = { kind, hp, max: hp, p: at, yaw: 0, host: hostFor(m, at, null), told: 0, since: now() };
  bcast(m, { t: 'boss', a: 'spawn', kind, p: at, hp, host: m.boss.host });
}
function hurtBoss(m, dmg, by) {
  const B = m.boss;
  if (!B || m.over) return;
  B.hp -= dmg; if (by) by.bossDmg = (by.bossDmg || 0) + dmg;
  if (B.hp > 0) { if (now() - B.told > 120) { B.told = now(); bcast(m, { t: 'boss', a: 'hp', hp: Math.round(B.hp) }); } return; }
  m.boss = null; m.bossDead = { p: B.p, t: now() };
  bcast(m, { t: 'boss', a: 'dead', by: by ? by.id : null, host: B.host, p: B.p });
}

function checkEnd(m) {
  if (m.over) return;
  const alive = [...m.players.values()].filter((p) => p.alive);
  if (aliveTeams(m).size <= 1) {
    m.over = true;
    const winner = alive[0] || null;
    if (winner) for (const p of m.players.values()) if (p.team === winner.team) p.place = 1;
    const standings = [...m.players.values()].map((p) => ({ id: p.id, team: p.team, name: p.name, kills: p.kills, place: p.place, bot: p.bot || undefined }));
    for (const p of m.players.values()) rank(m, p);
    bcast(m, { t: 'end', winner: winner ? winner.id : null, team: winner ? winner.team : null, standings });
    log(`[match ${m.id}] ended, winner ${winner ? winner.name : 'none'}`);
    closeMatch(m);
  }
}

/** Small (shrink ray) or big (giant potion) for a while: everybody is told, and it changes how hard hits are. */
function setFx(m, p, k, s) { if (!p.alive || p.jugg) return; p.fx = { k, until: now() + s * 1000 }; bcast(m, { t: 'fx', id: p.id, k, s }); }
const fxOf = (p) => (p && p.fx && p.fx.until > now() ? p.fx.k : null);
/** What some guns do besides hurting (weapons.json: fx, fxv, fxt): set alight, slow down, give health back. The jump of the arc gun is in onShot. */
function gunFx(m, me, target, w, dmg) {
  const t = now(), s = w.fxt;
  if (w.fx === 'leech') { if (me.alive && !me.turn && !me.jugg) me.hp = Math.min(me.maxHp, me.hp + Math.max(1, Math.round(dmg * w.fxv))); return; }
  if ((w.fx !== 'burn' && w.fx !== 'cold') || !target.alive || target.jugg || target.turn || target.safe > t) return;
  if (w.fx === 'burn') target.burn = { by: me, until: t + s * 1000, next: target.burn ? target.burn.next : t + 500, n: (w.fxv / 2) * me.mul };
  const said = target.said || (target.said = {}); // (a fast gun hits many times a second: say it now and then)
  if (t - (said[w.fx] || 0) > 700) { said[w.fx] = t; bcast(m, { t: 'fx', id: target.id, k: w.fx, s }); }
}
/** On fire: a little every half second until it goes out. */
function tickBurn(m, p) {
  const B = p.burn, t = now(); if (!p.alive || p.jugg || p.turn || t > B.until) { p.burn = null; return; }
  if (t >= B.next) { B.next += 500; applyDamage(m, p, B.n, B.by); }
}
function applyDamage(m, target, dmg, by, why) {
  if (m.pg) return;
  if (fxOf(target) === 'big') dmg *= 0.7; if (by && by !== target && fxOf(by) === 'small') dmg *= 0.6;
  if (target.turn || !target.alive || m.over) return; // bitten: already lost
  if (target.safe > now() && by) return; // (just came back)
  dmg = Math.max(1, Math.round(dmg * (1 - (target.armor || 0) / 100)));
  target.lastHurt = now();
  const fromShield = Math.min(target.sh, dmg);
  target.sh -= fromShield;
  target.hp -= dmg - fromShield;
  bcast(m, { t: 'hit', target: target.id, by: by ? by.id : null, hp: Math.max(0, Math.round(target.hp)), sh: Math.round(target.sh), dmg, z: why === 'claw' ? 1 : why === 'boss' ? 2 : undefined });
  if (target.hp <= 0) killPlayer(m, target, by, by && why !== 'chicken' ? undefined : why || 'self');
}

// JUGGERNAUT armour (same numbers as the game): bullets only hurt through the broken visor or where a part's armour is gone
const JUGG_ZONES = { head: 500, torso: 300, arms: 300, legs: 250 };
const JUGG_VISOR = 250;
function p_ok(p, w) { return p.allowed.has(w); }
function juggAbsorb(m, target, z, dmg) {
  const J = target.jugg;
  if (!J) return dmg;
  const zone = ['visor', 'head', 'torso', 'arms', 'legs'].includes(z) ? z : 'torso';
  if (zone === 'visor') {
    if (J.visor <= 0) return dmg; // broken: the eyes take normal (headshot) damage
    J.visor = Math.max(0, J.visor - dmg);
    bcast(m, { t: 'jz', id: target.id, z: 'visor', hp: Math.round(J.visor) });
    return 0;
  }
  if (J.zones[zone] <= 0) return dmg;
  J.zones[zone] = Math.max(0, J.zones[zone] - dmg);
  if (zone === 'head' && J.zones.head <= 0) J.visor = 0; // the visor goes with the helmet
  bcast(m, { t: 'jz', id: target.id, z: zone, hp: Math.round(J.zones[zone]) });
  return 0;
}

// ---- the gas and the masks (same numbers as src/game/gasmask.ts): seconds of clean air in the gas
const MASK = { mask: 30, supermask: 90 }, JUGG_AIR = 180;
/** Picked up: a dropped one has what was left in it. Super ones exist only in vaults (two each), so somebody has to open one first. */
function giveMask(m, p, n, k) {
  const d = m.masks.get(n); if (!d) { if (n.includes('.') || (k === 'supermask' && ++m.supers > m.vaults.size * 2)) k = 'mask'; p.masks = (p.masks || 0) + 1; if (p.masks > 15) return; }
  if (d) { k = d.k; m.masks.delete(n); } const left = d ? d.left : MASK[k]; if (!p.jugg && (!p.mask || left > p.mask.left)) p.mask = { k, left };
}
/** One second in the gas. True: the mask kept it out. */
function breathe(m, p) {
  const A = p.jugg ? (p.jugg.air > 0 ? p.jugg : null) : p.mask; if (!A) return false;
  const left = p.jugg ? --A.air : --A.left; if (left <= 0) { bcast(m, { t: 'mask', a: 'break', id: p.id }); if (!p.jugg) p.mask = null; } return true;
}
const maskOf = (p) => (p.jugg ? (p.jugg.air > 0 ? [3, p.jugg.air] : undefined) : p.mask ? [p.mask.k === 'supermask' ? 2 : 1, p.mask.left] : undefined);

// ---- ranks: points for how you do against other people. The server works them out and signs them, so nobody can make up their own
const RANKS = [0, 200, 500, 900, 1400, 2000], monthNo = (at = Date.now()) => { const d = new Date(at); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
const board = cfg.ranks || new Map(); // pid -> { n: name, p: points, m: month, s: skin }
// c: how many matches have counted. With several servers the newest one is right, whichever server it comes from
const signRank = (pid, p, m, c) => (cfg.sign ? cfg.sign(pid + '|' + p + '|' + m + (c === undefined ? '' : '|' + c)) : '');
/** A new month: everybody starts again with half of their points. */
const carry = (r) => { const now_ = monthNo(); if (r.m < now_) { r.p = Math.floor(r.p * Math.pow(0.5, Math.min(12, now_ - r.m))); r.m = now_; } return r; };
function loadRank(c, k) {
  if (!cfg.sign || !c.pid) return;
  let r = board.get(c.pid);
  const n = k && Number.isInteger(k.c) && k.c >= 0 && k.c < 1e7 ? k.c : undefined;
  if (k && (!r || (n || 0) > (r.c || 0)) && Number.isInteger(k.p) && k.p >= 0 && k.p < 1e6 && Number.isInteger(k.m) && k.m <= monthNo() && typeof k.s === 'string' && k.s === signRank(c.pid, k.p, k.m, n)) r = { p: k.p, m: k.m, c: n || 0 };
  if (r) { r.n = c.name; r.s = c.skin; board.set(c.pid, carry(r)); if (cfg.rankNews) cfg.rankNews(c.pid, r); if (board.size > 5000) { const low = [...board].sort((a, b) => a[1].p - b[1].p)[0]; board.delete(low[0]); } }
  c.rank = r || null; tellRank(c, 0);
}
function tellRank(c, d) { const r = c.rank || { p: 0, m: monthNo() }; const n = c.nx ? r.c || 0 : undefined; send(c, { t: 'rank', p: r.p, m: r.m, c: n, d, s: signRank(c.pid, r.p, r.m, n) }); }
function rank(m, p) {
  if (p.bot || p.ranked || m.room || !cfg.sign || m.mode === 'surv' || m.pg) return; p.ranked = true;
  const c = clients.get(p.id); if (!c || !c.pid) return;
  const all = [...m.players.values()], real = all.filter((q) => !q.bot).length, kills = Math.min(8, p.kills) * 3; let d;
  if (!m.M) { const n = m.size > 1 ? new Set(all.map((q) => q.team)).size : all.length, k = n > 1 ? 1 - ((p.place || n) - 1) / (n - 1) : 0; d = Math.round(46 * (k - 0.42)) + kills + (p.place === 1 ? 14 : 0); }
  else d = (p.place === 1 ? 16 : -8) + Math.min(9, Math.floor(p.kills / 2));
  if (d > 0 && real < 2) d = Math.ceil(d * 0.35); // (nobody but bots: worth less)
  const r = c.rank || { p: 0, m: monthNo() }, was = r.p; carry(r); r.c = (r.c || 0) + 1; r.p = Math.max(0, r.p + d); r.n = c.name; r.s = c.skin; c.rank = r; board.set(c.pid, r); tellRank(c, r.p - was); if (cfg.saveRanks) cfg.saveRanks(c.pid, r);
}
function topList(c) {
  const now_ = monthNo(), l = [...board].filter(([, r]) => r.m === now_ && r.p > 0).sort((a, b) => b[1].p - a[1].p), me = l.findIndex(([k]) => k === c.pid);
  return { t: 'top', l: l.slice(0, 50).map(([k, r]) => ({ n: r.n, p: r.p, s: r.s, me: k === c.pid || undefined })), place: me + 1, of: l.length };
}

// ---- bounty: whoever is on the longest run is worth coins to whoever stops them
const bountyFor = (n) => Math.min(400, 25 + n * 25);
function tickBounty(m) {
  if (m.trust || m.hide || m.pg || m.mode === 'surv' || m.over) return;
  const cur = m.bounty && m.players.get(m.bounty.id); let best = cur && cur.alive && !cur.gone ? cur : null;
  for (const p of m.players.values()) if (p.alive && !p.gone && (p.run || 0) >= 3 && (!best || p.run > best.run)) best = p;
  const n = best ? bountyFor(best.run) : 0;
  if ((m.bounty ? m.bounty.id : null) === (best ? best.id : null) && (!best || m.bounty.n === n)) return;
  m.bounty = best ? { id: best.id, n } : null; bcast(m, { t: 'bounty', id: best ? best.id : null, n });
}
function payBounty(m, victim, killer) {
  if (!m.bounty || m.bounty.id !== victim.id) return;
  bcast(m, { t: 'bounty', id: null, paid: killer.id, of: victim.id, n: m.bounty.n }); m.bounty = null;
}

// ---- disasters: a tornado, a flood or an earthquake. The server says what, when and where; every game works it out the same way
const DIS = { tornado: 38, flood: 42, quake: 16 };
function tickDisaster(m, dt) {
  const D = m.dis; D.t -= dt; if (D.t > 0) return;
  const l = Object.keys(DIS).filter((k) => k !== D.last && !((m.map || m.biome === 'island' || m.biome === 'river') && k === 'flood')), k = cfg.DIS_KIND || pickOf(l), s = m.storm, R = m.arena ? m.arena.r : s.r;
  D.n++; D.last = k; D.t = DIS[k] + (m.arena ? 40 : 95 + Math.random() * 60); if (!m.arena && (D.n > 3 || s.r < 40)) { m.dis.t = 1e9; if (s.r < 40) return; }
  D.now = { k, end: now() + (DIS[k] + 5) * 1000 };
  bcast(m, { t: 'dis', k, s: DIS[k], at: [+s.cx.toFixed(1), +s.cz.toFixed(1)], r: +Math.min(R, 170).toFixed(1), a: +(Math.random() * 6.28).toFixed(3), n: D.n });
}

// ---- Hide as an Object
const HIDE_KINDS = 10;
const hiding = (m) => [...m.players.values()].filter((p) => p.team === 0 && !p.found && !p.gone);
function hideEnd(m) { if (!hiding(m).length) finish(m, 1); else if (![...m.players.values()].some((p) => p.team === 1 && !p.gone)) finish(m, 0); }
function found(m, victim, by, why) {
  if (by) by.kills++;
  bcast(m, { t: 'kill', victim: victim.id, killer: by ? by.id : null, kills: by ? by.kills : 0, why });
  if (victim.team === 0) { victim.found = true; victim.seek = true; victim.team = 1; m.hide.as.delete(victim.id); victim.w = 'rifle'; if (!victim.bot) victim.allowed = new Set(['rifle', 'shotgun', 'pistol', 'pickaxe']); bcast(m, { t: 'hide', a: 'found', id: victim.id, left: hiding(m).length }); }
  hideEnd(m); if (m.over) return;
  victim.back = now() + m.M.back * 1000; tellScore(m);
}
function tickHide(m, dt) {
  const H = m.hide;
  if (H.prep > 0) { H.prep -= dt; if (H.prep <= 0) bcast(m, { t: 'hide', a: 'go' }); return; }
  H.callT -= dt; if (H.callT <= 0) { H.callT = m.left < 60 ? 12 : 22; bcast(m, { t: 'hide', a: 'call' }); }
}
function onHide(m, p, msg, t) {
  if (!p.alive) return;
  if (msg.a === 'as' && p.team === 0 && Number.isInteger(msg.k) && msg.k >= 0 && msg.k < HIDE_KINDS && t - (p.asT || 0) > 900) { p.asT = t; m.hide.as.set(p.id, msg.k); bcast(m, { t: 'hide', a: 'as', id: p.id, k: msg.k }); }
  else if (msg.a === 'miss' && p.team === 1 && t - (p.missT || 0) > 300) { p.missT = t; if (p.hp > 12) { p.hp -= 6; p.lastHurt = t; bcast(m, { t: 'hit', target: p.id, by: null, hp: Math.round(p.hp), sh: 0, dmg: 6 }); } }
}

// ---- Soul Mode (battle royale): whoever is out flies about as a soul, slips into things and earns their body back
const SOUL = { cow: { dmg: 24, r: 3.6, cd: 1000, hp: 90 }, chest: { dmg: 30, r: 3.2, cd: 1200, hp: 70 }, barrel: { dmg: 55, r: 6, cd: 1500, hp: 40 }, car: { dmg: 40, r: 4.6, cd: 900, hp: 160 }, zombie: { dmg: 22, r: 3.2, cd: 800, hp: 100 }, cactus: { dmg: 20, r: 3, cd: 800, hp: 70 } };
function soulGain(c, p, n) { const S = p.soul; if (!S || p.risen) return; S.e = Math.min(100, S.e + n); send(c, { t: 'soule', e: Math.round(S.e) }); }
function onSoul(c, m, p, msg, t) {
  if (msg.t === 'shoo') {
    // somebody alive shoots at a thing that isn't what it seems
    const q = m.players.get(msg.id), S = q && q.soul;
    if (!p.alive || !S || !S.k || friends(m, p, q) || !isNum(msg.dmg) || Math.hypot(S.p[0] - p.p[0], S.p[2] - p.p[2]) > 160 || t - (p.shooT || 0) < 40) return;
    p.shooT = t; S.hp -= Math.max(0, Math.min(120, msg.dmg)); if (S.hp > 0) return;
    S.k = ''; S.i = -1; S.stun = t + 4000; S.e = Math.max(0, S.e - 15); bcast(m, { t: 'soul', id: q.id, a: 'out', by: p.id }); send(clients.get(q.id), { t: 'soule', e: Math.round(S.e) }); return;
  }
  if (p.alive || m.M || !p.diedAt || t - p.diedAt < 1500) return;
  if (msg.t === 'soul') {
    if (!isVec(msg.p) || t - (p.soulT || 0) < 60) return; p.soulT = t;
    const S = p.soul || (p.soul = { e: 0, k: '', i: -1, hp: 0, stun: 0, p: msg.p, hitT: 0, booT: 0 });
    const k = SOUL[msg.k] && S.stun < t ? msg.k : '', i = k && Number.isInteger(msg.i) ? msg.i : -1;
    if (k && (S.i !== i || S.k !== k)) { if ([...m.players.values()].some((q) => q !== p && q.soul && q.soul.k && q.soul.i === i)) return send(c, { t: 'soulno' }); S.hp = SOUL[k].hp; }
    S.k = k; S.i = i; S.p = [msg.p[0], Math.max(-30, Math.min(220, msg.p[1])), msg.p[2]]; p.p = S.p; // (the bots near you are run by your game)
    const out = JSON.stringify({ t: 'soul', id: p.id, p: S.p.map((v) => +v.toFixed(2)), y: isNum(msg.y) ? +msg.y.toFixed(2) : 0, k, i, v: isNum(msg.v) ? +msg.v.toFixed(1) : 0 });
    for (const q of m.players.values()) { if (q === p || q.bot || q.gone) continue; const o = clients.get(q.id); if (o && o.ws.readyState === 1 && Math.hypot(q.p[0] - S.p[0], q.p[2] - S.p[2]) < 240) o.ws.send(out); }
    return;
  }
  const S = p.soul; if (!S) return;
  if (msg.t === 'boo') {
    if (t - S.booT < 3400) return; S.booT = t; let n = 0; const to = [];
    for (const q of m.players.values()) if (q.alive && !friends(m, p, q) && Math.hypot(q.p[0] - S.p[0], q.p[1] - S.p[1], q.p[2] - S.p[2]) < 9) { n++; to.push(q.id); }
    bcast(m, { t: 'soul', id: p.id, a: 'boo', to }); if (n) soulGain(c, p, 8 + 6 * Math.min(3, n)); riseIf(m, p, c); return;
  }
  // haunt: bite, kick, ram
  const q = m.players.get(msg.id), K = SOUL[S.k]; if (!K || !q || !q.alive || friends(m, p, q) || t - S.hitT < K.cd) return;
  if (Math.hypot(q.p[0] - S.p[0], q.p[2] - S.p[2]) > K.r + 1.2 || Math.abs(q.p[1] - S.p[1]) > 4) return;
  S.hitT = t; const kind = S.k; bcast(m, { t: 'soul', id: p.id, a: 'hit', to: q.id, k: kind });
  if (kind === 'barrel') { S.k = ''; S.i = -1; S.stun = t + 2500; bcast(m, { t: 'soul', id: p.id, a: 'boom' }); }
  applyDamage(m, q, K.dmg, p, 'haunt'); soulGain(c, p, q.alive ? K.dmg * 0.75 : 45); riseIf(m, p, c);
}
/** Enough people scared: back in your own body, where the soul was. Once a match. */
function riseIf(m, p, c) {
  const S = p.soul; if (!S || S.e < 100 || p.risen || m.over || p.alive) return;
  p.risen = true; p.soul = null; const s = m.storm, d = Math.hypot(S.p[0] - s.cx, S.p[2] - s.cz), k = d > s.r * 0.85 ? (s.r * 0.8) / (d || 1) : 1, at = dryAt(m, [s.cx + (S.p[0] - s.cx) * k, 0, s.cz + (S.p[2] - s.cz) * k], 4);
  const C = CHARS[p.skin] || CHARS.kade; p.jugg = null; p.maxHp = C.hp; p.maxSh = 100; p.armor = C.armor; p.allowed = new Set([c.weapon, C.weapon, 'shotgun', 'rifle', 'pistol', 'pickaxe'].filter(START));
  p.burn = null; p.mask = null; p.v = p.sv = -1; p.alive = true; p.turn = 0; p.hp = Math.round(p.maxHp * 0.75); p.sh = 25; p.p = at; p.hist = [{ t: now(), p: at }]; p.lastHurt = now(); p.safe = now() + 2500; p.warp = now() + 3000; p.w = 'rifle';
  for (const q of m.players.values()) if (q === p || (m.size > 1 && q.team === p.team)) q.place = 0;
  bcast(m, { t: 'soul', id: p.id, off: 1 }); bcast(m, { t: 'spawn', id: p.id, p: at, hp: p.hp, sh: p.sh, soul: 1 });
}

// ---- party games. Whoever is out is out; the games work out the obstacles, the server what counts (the same numbers are in src/game/party.ts)
const seasonOf = (d) => { const m = d.getUTCMonth(); return m === 11 || m < 2 ? 'winter' : m < 5 ? 'spring' : m < 9 ? 'summer' : 'haunted'; };
const SEASON_LOOK = { winter: 'snow', spring: 'meadow', summer: 'island', haunted: 'night' };
const PG_LOOK = { blocks: 'amn', lava: 'h', race: 'amn', tag: 'bmn', soccer: 'amn', hunt: 'm', park: 'ai' }; // (one of these at random: a meadow, an autumn wood, a beach, an islet in a river)
const lavaAt = (t) => (t < 4 ? -0.6 : t < 52 ? -0.6 + (t - 4) * 0.1125 : Math.min(9, 4.8 + (t - 52) * 0.006 + Math.max(0, t - 118) * 0.1));
/** Colour Blocks: how long you get in round n, how long the other blocks are away, the break after it, and how high they are. */
const BLOCKS = { high: 9, away: 2.6, rest: 1.3 };
const blockTime = (n) => Math.max(1.9, 6.2 - n * 0.27);
const RACE = [[-70,-25.4,3],[-70,25.4,3],[-70,87.7,3],[-13,87.7,15],[-13,23.3,15],[-13,-31.9,15],[-13,-65.2,22.5],[-13,-102.2,22.5],[35.5,-102.2,37.5],[35.5,-61.9,37.5],[35.5,-0.1,37.5],[35.5,80.2,37.5],[35.5,111.1,37.5],[88,111.1,21.5],[88,62.6,21.5],[88,0.9,26.5],[88,-54.1,35.6],[88,-78.1,35.6]]; // x, z, height (printed by app/tools/race-flags.ts)
const PITCH = { x: 26, z: 38, goal: 7, high: 5.2, deep: 5, r: 1.9 };
/** Where the players of a party game start. */
function partySpot(game, i, team, n) {
  if (game === 'park') return { p: [...PARK.spawns[i % PARK.spawns.length]], yaw: 0 };
  if (game === 'soccer') return { p: [[-9, 0, 9][n % 3], 0, team ? 22 : -22], yaw: team ? Math.PI : 0 };
  if (game === 'race') return { p: [-74.2 + (i % 4) * 2.8, 3, -90 + Math.floor(i / 4) * 2.6], yaw: 0 };
  const a = (i / 8) * Math.PI * 2, r = game === 'lava' ? 18.5 : game === 'blocks' ? 9 : 15; return { p: [Math.sin(a) * r, game === 'blocks' ? BLOCKS.high : 0, Math.cos(a) * r], yaw: a + Math.PI };
}
function startParty(m, game, ids) {
  const G = (m.pg = { game, prep: cfg.PREP ?? 6, t: 0, out: 0, idle: 0, it: null, fuse: 0, round: 0, safe: null, done: 0, endIn: 0, ball: null, stop: 0 }), k = [0, 0];
  ids.forEach((id, i) => { const p = m.players.get(id), s = partySpot(game, i, p.team, k[p.team]++ || 0); p.home = s; p.p = s.p; p.yaw = s.yaw; p.hist = [{ t: now(), p: s.p }]; p.cp = -1; p.sh = p.maxSh = 0; p.armor = 0; p.perk = null; p.hp = p.maxHp = 100; p.w = 'pickaxe'; p.warp = now() + 20000; if (!p.bot) p.allowed = new Set(['pickaxe']); });
  if (game === 'soccer') G.ball = newBall(); if (game === 'hunt') startHunt(m, ids); if (game === 'park') startPark(m);
}
const newBall = () => ({ p: [0, 3, 0], v: [0, 0, 0], by: null });
const partyWorth = (p) => (p.pgOut ? p.pgOut * 10 : p.pgDone ? 1e4 - p.pgDone * 10 : p.alive ? 9e3 : 0) + (p.cp > 0 ? p.cp : 0);
function outOfParty(m, victim, why) {
  const G = m.pg; victim.out = true; victim.pgOut = ++G.out; victim.kills = Math.round(G.t);
  bcast(m, { t: 'kill', victim: victim.id, killer: null, kills: 0, why });
  partyLeft(m);
}
/** Only one still in it? */
function partyLeft(m) {
  const G = m.pg; if (m.over || G.game === 'soccer' || G.game === 'race' || G.game === 'park' || G.hunt) return;
  const l = [...m.players.values()].filter((p) => p.alive && !p.gone); if (l.length < 2) { for (const p of l) p.kills = Math.round(G.t); finish(m, l[0] ? l[0].team : null); }
}
function giveBomb(m, id, by) { const G = m.pg; G.it = id; G.safe = by; G.itAt = now(); bcast(m, { t: 'pg', a: 'it', id, by, fuse: +G.fuse.toFixed(1), of: G.of }); }
function tickParty(m, dt) {
  if (m.pg.hunt) return tickHunt(m, dt);
  const G = m.pg, all = [...m.players.values()].filter((p) => !p.gone), alive = all.filter((p) => p.alive);
  if (G.prep > 0) { G.prep -= dt; if (G.prep <= 0) { G.prep = 0; bcast(m, { t: 'pg', a: 'go' }); } return; }
  G.t += dt;
  if ((G.sync = (G.sync || 0) - dt) <= 0) { G.sync = 3; bcast(m, { t: 'pg', a: 'time', s: +G.t.toFixed(2) }); }
  if (G.game === 'lava') { const y = lavaAt(G.t); for (const p of alive.sort(() => Math.random() - 0.5)) if (p.p[1] < y - 0.25) { killPlayer(m, p, null, 'lava'); if (m.over) return; } }
  if (G.game === 'blocks') {
    // whoever is below the blocks is out (the lowest first, so that the last one standing is the last one standing)
    for (const p of alive.sort((a, b) => a.p[1] - b.p[1])) if (p.p[1] < BLOCKS.high - 4.5) { killPlayer(m, p, null, 'blocks'); if (m.over) return; }
    if ((G.wait = (G.wait ?? 0.4) - dt) <= 0) { const T = +blockTime(G.round).toFixed(2); G.wait = T + BLOCKS.away + BLOCKS.rest; bcast(m, { t: 'pg', a: 'round', n: G.round++, s: 1 + Math.floor(Math.random() * 2e9), T }); }
  }
  if (G.game === 'tag') {
    const it = G.it && m.players.get(G.it);
    if (!it || !it.alive || it.gone) { if ((G.wait = (G.wait ?? 1.5) - dt) <= 0) { G.wait = 2.5; G.of = G.fuse = Math.max(9, 21 - G.round++ * 1.7); if (alive.length) giveBomb(m, pickOf(alive).id, null); } }
    else {
      G.fuse -= dt;
      if (G.fuse <= 0) { G.it = null; killPlayer(m, it, null, 'bomb'); if (m.over) return; }
      else if (now() - G.itAt > 700) for (const p of alive) if (p !== it && (p.id !== G.safe || now() - G.itAt > 2200) && Math.hypot(p.p[0] - it.p[0], p.p[2] - it.p[2]) < 1.75 && Math.abs(p.p[1] - it.p[1]) < 1.7) { giveBomb(m, p.id, it.id); break; }
    }
  }
  if (G.game === 'race') {
    // it goes on for as long as a real person is running. Bots at the finish never stop it; once a real person is there, the others have 3 more minutes (the clock shows it)
    const run = all.filter((p) => !p.pgDone), real = run.some((p) => !p.bot); if (!G.first && all.some((p) => p.pgDone && !p.bot)) { G.first = true; if (real && m.left > 180) { m.left = 180; tellScore(m); bcast(m, { t: 'pg', a: 'last' }); } }
    if (G.done && !real) G.endIn += dt; if (G.done && (!run.length || (!real && (G.done >= 3 || G.endIn > 8)))) return partyRace(m, all);
  }
  if (G.game === 'soccer') { tickBall(m, dt, all); if (m.over) return; } if (G.game === 'park') { tickPark(m, dt, all); return; }
  // no real person left in it: nobody has to wait for the bots to sort it out
  if ((G.game === 'lava' || G.game === 'tag' || G.game === 'blocks') && !humans(m).some((p) => p.alive)) { G.idle += dt; if (G.idle > 5) { const w = pickOf(alive); for (const p of alive) p.kills = Math.round(G.t); finish(m, w ? w.team : null); } }
}
function partyRace(m, all) { const w = all.find((p) => p.pgDone === 1) || all.sort((a, b) => b.cp - a.cp)[0]; finish(m, w ? w.team : null); }
/** The ball: cars push it, walls and floor bounce it, and behind the line it's a goal. */
function tickBall(m, dt, all) {
  const G = m.pg, B = G.ball, P = PITCH;
  if (G.stop > 0) { G.stop -= dt; if (G.stop <= 0) { G.stop = 0; G.ball = newBall(); bcast(m, { t: 'pg', a: 'ball', p: G.ball.p, v: G.ball.v }); } return; }
  const N = 5, h = dt / N, cars = all.filter((p) => p.v >= 0);
  for (let i = 0; i < N; i++) {
    B.v[1] -= 13 * h; const drag = 1 - 0.22 * h; for (let k = 0; k < 3; k++) { B.v[k] *= drag; B.p[k] += B.v[k] * h; }
    const inGoal = Math.abs(B.p[0]) < P.goal - P.r * 0.4 && B.p[1] < P.high;
    if (B.p[1] < P.r) { B.p[1] = P.r; if (B.v[1] < 0) B.v[1] = B.v[1] < -1.2 ? -B.v[1] * 0.66 : 0; B.v[0] *= 1 - 0.35 * h; B.v[2] *= 1 - 0.35 * h; }
    if (B.p[1] > 15) { B.p[1] = 15; B.v[1] = -Math.abs(B.v[1]) * 0.5; }
    if (Math.abs(B.p[0]) > P.x - P.r) { const s = Math.sign(B.p[0]); B.p[0] = s * (P.x - P.r); B.v[0] = -s * Math.abs(B.v[0]) * 0.78; }
    if (Math.abs(B.p[2]) > P.z + P.r * 0.6 && inGoal) {
      const team = B.p[2] > 0 ? 0 : 1; m.score[team]++; const by = B.by && m.players.get(B.by), own = by && by.team !== team; if (by && !own) by.kills++;
      bcast(m, { t: 'pg', a: 'goal', team, id: by ? by.id : null, own: own || undefined, p: B.p.map((v) => +v.toFixed(2)) }); tellScore(m); G.stop = 3.2; for (const p of all) p.warp = now() + 6000;
      if (m.score[team] >= m.M.goal) finish(m, team); return;
    }
    if (Math.abs(B.p[2]) > P.z - P.r && !inGoal) { const s = Math.sign(B.p[2]); B.p[2] = s * (P.z - P.r); B.v[2] = -s * Math.abs(B.v[2]) * 0.78; }
    for (const p of cars) {
      // the car as three balls in a row: nose, middle, tail
      const fx = Math.sin(p.vy || 0), fz = Math.cos(p.vy || 0), vx = fx * (p.vs || 0), vz = fz * (p.vs || 0), lag = Math.min(0.2, (now() - (p.hist[p.hist.length - 1] || { t: now() }).t) / 1000);
      for (const o of [1.35, 0, -1.35]) {
        const d = [B.p[0] - (p.p[0] + vx * lag + fx * o), B.p[1] - (p.p[1] + 0.75), B.p[2] - (p.p[2] + vz * lag + fz * o)], l = Math.hypot(...d) || 0.01, R = P.r + 1.05; if (l >= R) continue;
        const n = d.map((q) => q / l); for (let k = 0; k < 3; k++) B.p[k] += n[k] * (R - l); if (B.p[1] < P.r) B.p[1] = P.r;
        const rel = (B.v[0] - vx) * n[0] + B.v[1] * n[1] + (B.v[2] - vz) * n[2]; if (rel < 0) { const j = -rel * 1.55; B.v[0] += n[0] * j; B.v[1] += Math.max(n[1] * j, Math.min(6, Math.abs(p.vs || 0) * 0.2)); B.v[2] += n[2] * j; B.by = p.id; if (now() - (G.kickT || 0) > 250) { G.kickT = now(); bcast(m, { t: 'pg', a: 'kick', k: +Math.min(1, j / 25).toFixed(2) }); } }
        break;
      }
    }
    const v = Math.hypot(...B.v); if (v > 36) for (let k = 0; k < 3; k++) B.v[k] *= 36 / v;
  }
  bcast(m, { t: 'pg', a: 'ball', p: B.p.map((v) => +v.toFixed(2)), v: B.v.map((v) => +v.toFixed(2)) });
}
function onPartyGame(m, p, msg, t) {
  const G = m.pg; if (!p.alive) return; if (G.hunt) return onHunt(m, p, msg, t); if (G.prep > 0) return; if (G.game === 'park') return onPark(m, p, msg, t);
  if (msg.a === 'push') {
    const q = m.players.get(msg.id); if (G.game === 'soccer' || !q || q === p || !q.alive || t - (p.pushT || 0) < 550) return; const dx = q.p[0] - p.p[0], dz = q.p[2] - p.p[2], d = Math.hypot(dx, dz); if (d > 3.6 || Math.abs(q.p[1] - p.p[1]) > 2) return;
    p.pushT = t; bcast(m, { t: 'pg', a: 'push', by: p.id, id: q.id, d: [+(dx / (d || 1)).toFixed(3), +(dz / (d || 1)).toFixed(3)] });
  } else if (msg.a === 'fell' && G.game === 'race') p.warp = t + 2500;
  else if (msg.a === 'cp' && G.game === 'race' && !p.pgDone && msg.n === p.cp + 1 && RACE[msg.n] && Math.hypot(p.p[0] - RACE[msg.n][0], p.p[2] - RACE[msg.n][1]) < 11 && Math.abs(p.p[1] - RACE[msg.n][2]) < 6 && t - (p.cpT || 0) > 900) {
    p.cp = msg.n; p.cpT = t; if (p.cp === RACE.length - 1) { p.pgDone = ++G.done; p.kills = Math.round(G.t); } bcast(m, { t: 'pg', a: 'cp', id: p.id, n: p.cp, done: p.pgDone, s: p.pgDone ? +G.t.toFixed(1) : undefined });
  }
}

// ---- Trampoline Park. The game does the bouncing; the server says which stars are there, which trampolines glow, what is a point and when
// something special happens. <park> below comes from the game's own plan of the hall.
// <park> (made from app/src/game/parkplan.ts by app/tools/make-park.mjs: change it there)
const PARK = {"stars":[[-18.9,5.8,-26.2,2],[-8.1,5.8,-26.2,2],[2.7,5.8,-26.2,2],[13.5,5.8,-26.2,2],[-13.5,7.1,-20.8,2],[-2.7,7.1,-20.8,2],[8.1,7.1,-20.8,2],[18.9,7.1,-20.8,2],[-18.9,8.2,-15.4,3],[-8.1,8.2,-15.4,3],[2.7,8.2,-15.4,3],[13.5,8.2,-15.4,3],[-13.5,5.8,-10,2],[-2.7,5.8,-10,2],[8.1,5.8,-10,2],[18.9,5.8,-10,2],[-18.9,7.1,-4.6,2],[-8.1,7.1,-4.6,2],[2.7,7.1,-4.6,2],[13.5,7.1,-4.6,2],[-13.5,8.2,0.8,3],[-2.7,8.2,0.8,3],[8.1,8.2,0.8,3],[18.9,8.2,0.8,3],[-18.9,5.8,6.2,2],[-8.1,5.8,6.2,2],[2.7,5.8,6.2,2],[13.5,5.8,6.2,2],[-16,10.2,17.5,3],[-14.5,13.8,17.5,5],[0,10.2,17.5,3],[1.5,13.8,17.5,5],[16,10.2,17.5,3],[17.5,13.8,17.5,5],[-68,10.7,13.8,2],[-66.35,10.7,13.8,2],[-64.7,10.7,13.8,2],[-63.05,10.7,13.8,2],[-55,4.5,9.8,3],[-52.75,12.72,24.1,2],[-60.4,10.4,16.9,3],[-10,13.1,35,3],[26,9.8,37.9,3],[-64,19.4,28,5],[-68,4.7,-12,2],[-62,4.7,-9,2],[-48,4.7,-14,2],[-51,4.7,5,2],[-69,4.7,-3,2],[-55,4.7,-6.5,2],[-58,8.2,-13.5,3],[-47.5,8.2,-4,3],[-65,2.85,-16.5,3],[-53,2.85,1,3],[-72,2.85,6,3],[-44.5,2.85,-18,3],[-60,2.85,-1,3],[-35.5,6.6,-4,2],[-35.5,6.6,-16,2],[-35.5,7,-31,3],[-54,13.4,-31,5],[-54,8.7,-27.4,2],[-54,7.2,-38.5,3],[-68,5.2,-47,3],[-61,5.2,-47,3],[-45,10.4,-33,2],[-45,9.2,-48.6,5],[-38,3,-44,3],[-48,3,-38,3],[-70,3,-36,3],[-60,3,-50,3],[53.8,6.8,-49.5,2],[53.8,6.8,-44,2],[53.8,6.8,-38.5,2],[53.8,6.8,-33,2],[44.25,6.4,-21.65,3],[59.55,6.4,-21.65,3],[54.45,6.4,-16.55,3],[69.75,6.4,-16.55,3],[49.35,6.4,-11.45,3],[64.65,6.4,-11.45,3],[44.25,6.4,-6.35,3],[59.55,6.4,-6.35,3],[58.39,4.9,19.86,3],[62.83,4.9,16.87,3],[63.86,4.9,11.61,3],[60.87,4.9,7.17,3],[55.61,4.9,6.14,3],[51.17,4.9,9.13,3],[50.14,4.9,14.39,3],[53.13,4.9,18.83,3],[57,6.4,13,5],[65,2.85,5,3],[48,2.85,21,3],[58.6,9.2,40,2],[57.6,13.2,40,3],[56.8,16.6,40,5],[68,18.4,40,5],[50,5.9,36,2],[50,5.9,44,2],[36.3,7.8,15,2],[36.3,9.2,19.4,3],[-19.5,5.6,48.4,2],[-7.6,5.4,49.5,3],[-0.2,5.7,49.5,2],[11.6,5.5,49.5,3],[22.2,6.9,50.5,2],[31.6,10.5,49.5,5],[32.4,6.8,38.6,2],[-2,4.3,35,2],[-25,7.7,27,2],[-3,7.7,37,2],[-14,11.1,36,3],[-3,11.1,32,3],[-24.7,6.6,17.6,2],[11,6.9,36,2],[25,6.9,36,2],[18,6.9,31,2],[12,6.7,29,2],[24,6.7,29,2],[18,7.7,37.6,3],[20,5.6,-37.4,2],[23.4,5.6,-34,2],[34.6,3.1,-34,2],[-35,4.7,17,3],[29,4.6,-47.5,2],[0,4.3,-40,1],[-22,4.3,-44,1],[40,4.3,-28,1],[-28.5,4.3,-4,1],[28.5,4.3,-4,1],[-39.8,4.3,2,1],[40,4.3,30,1],[-40,4.3,44,1],[42,4.3,-0.5,1],[0,4.3,42.6,1],[-22,4.3,-52,1],[72,4.3,-28,1]],"glow":[[0,-18.9,-26.2],[1,-13.5,-26.2],[2,-8.1,-26.2],[3,-2.7,-26.2],[4,2.7,-26.2],[5,8.1,-26.2],[6,13.5,-26.2],[7,18.9,-26.2],[8,-18.9,-20.8],[9,-13.5,-20.8],[10,-8.1,-20.8],[11,-2.7,-20.8],[12,2.7,-20.8],[13,8.1,-20.8],[14,13.5,-20.8],[15,18.9,-20.8],[16,-18.9,-15.4],[17,-13.5,-15.4],[18,-8.1,-15.4],[19,-2.7,-15.4],[20,2.7,-15.4],[21,8.1,-15.4],[22,13.5,-15.4],[23,18.9,-15.4],[24,-18.9,-10],[25,-13.5,-10],[26,-8.1,-10],[27,-2.7,-10],[28,2.7,-10],[29,8.1,-10],[30,13.5,-10],[31,18.9,-10],[32,-18.9,-4.6],[33,-13.5,-4.6],[34,-8.1,-4.6],[35,-2.7,-4.6],[36,2.7,-4.6],[37,8.1,-4.6],[38,13.5,-4.6],[39,18.9,-4.6],[40,-18.9,0.8],[41,-13.5,0.8],[42,-8.1,0.8],[43,-2.7,0.8],[44,2.7,0.8],[45,8.1,0.8],[46,13.5,0.8],[47,18.9,0.8],[48,-18.9,6.2],[49,-13.5,6.2],[50,-8.1,6.2],[51,-2.7,6.2],[52,2.7,6.2],[53,8.1,6.2],[54,13.5,6.2],[55,18.9,6.2]],"hoops":[[60.6,6.5,-49.5,4],[60.6,7.7,-44,5],[60.6,9.1,-38.5,7],[60.6,10.6,-33,9]],"spawns":[[0,3.2,-38.5],[2.3,3.2,-38.5],[-2.3,3.2,-38.5],[4.6,3.2,-38.5],[-4.6,3.2,-38.5],[6.9,3.2,-38.5],[-6.9,3.2,-38.5],[9.2,3.2,-38.5],[-9.2,3.2,-38.5],[11.5,3.2,-38.5],[0,3.2,-43],[2.3,3.2,-43],[-2.3,3.2,-43],[4.6,3.2,-43],[-4.6,3.2,-43],[6.9,3.2,-43],[-6.9,3.2,-43],[9.2,3.2,-43],[-9.2,3.2,-43],[11.5,3.2,-43]],"stamps":[[0,-10,28],[0,17.5,24],[-65.5,1.5,14],[-55,10,12],[-60.4,3,10],[52,40,14],[-58,-3,25],[-52.5,-40,26],[-54,-31,9],[-45,-42,14],[-35.5,-9,26],[58,-41,18],[57,-14,20],[57,13,13],[53.5,40,14],[36,17,9],[31,49,10],[-24,14,12],[18,33,16],[0,0,80]],"wall":[37.2,17,10],"most":64,"lit":3,"every":55,"len":20};
// </park>
const EVS = ['gold', 'moon', 'rain', 'glow'], FLIPS = [0, 1, 3, 6, 9, 12, 15];
function startPark(m) {
  const G = m.pg; G.free = !!m.M.free; G.on = new Set(); G.back = []; G.lit = []; G.ev = null; G.evIn = cfg.EVENT_T ?? PARK.every; G.bag = []; G.tell = 0; G.lead = null; G.leadT = 0;
  for (const i of shuffled(PARK.stars.length).slice(0, starsOut(G))) G.on.add(i); while (G.lit.length < PARK.lit) lightUp(G);
  for (const p of m.players.values()) { p.pts = 0; p.kills = 0; p.keys = []; p.pt = {}; p.did = new Set(); }
}
const starsOut = (G) => (G.free || (G.ev && G.ev.k === 'rain') ? PARK.stars.length : PARK.most);
const shuffled = (n) => { const l = Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; } return l; };
/** One more glowing trampoline, not right beside another one. */
function lightUp(G, not) { const l = PARK.glow.filter((b) => b[0] !== not && !G.lit.includes(b[0])), far = l.filter((b) => !PARK.glow.some((q) => (G.lit.includes(q[0]) || q[0] === not) && Math.hypot(q[1] - b[1], q[2] - b[2]) < 8)); const b = pickOf(far.length ? far : l); if (b) G.lit.push(b[0]); }
const parkOn = (G) => { let s = ''; for (let i = 0; i < PARK.stars.length; i += 4) { let v = 0; for (let k = 0; k < 4; k++) if (G.on.has(i + k)) v |= 1 << k; s += v.toString(16); } return s; };
const parkSync = (m) => ({ t: 'pg', a: 'sync', on: parkOn(m.pg), lit: m.pg.lit, pts: [...m.players.values()].filter((p) => !p.gone).map((p) => [p.id, p.pts]), ev: m.pg.ev ? { k: m.pg.ev.k, left: +m.pg.ev.left.toFixed(1) } : null });
function tickPark(m, dt, all) {
  const G = m.pg; if ((G.tell -= dt) <= 0) { G.tell = 4; bcast(m, parkSync(m)); }
  // stars that were taken come back, but somewhere else
  const up = []; while (G.back.length && G.back[0] <= G.t) { G.back.shift(); if (G.on.size >= starsOut(G)) continue; const l = shuffled(PARK.stars.length).filter((i) => !G.on.has(i) && !(G.gone && G.gone.includes(i))), i = l[0] ?? shuffled(PARK.stars.length).find((q) => !G.on.has(q)); if (i === undefined) continue; G.on.add(i); up.push(i); } if (up.length) bcast(m, { t: 'pg', a: 'up', l: up });
  if (G.ev) { G.ev.left -= dt; if (G.ev.left <= 0) { const k = G.ev.k; G.ev = null; G.evIn = PARK.every; bcast(m, { t: 'pg', a: 'event', k: null }); if (k === 'glow') { G.lit.length = Math.min(G.lit.length, PARK.lit); bcast(m, { t: 'pg', a: 'lit', l: G.lit }); } } }
  else if ((G.evIn -= dt) <= 0 && m.left > 12) {
    if (!G.bag.length) G.bag = shuffled(EVS.length).map((i) => EVS[i]); const k = G.bag.pop(); G.ev = { k, left: PARK.len }; bcast(m, { t: 'pg', a: 'event', k, s: PARK.len });
    if (k === 'rain') { const l = []; for (let i = 0; i < PARK.stars.length; i++) if (!G.on.has(i)) { G.on.add(i); l.push(i); } G.back = []; bcast(m, { t: 'pg', a: 'up', l }); } if (k === 'glow') { while (G.lit.length < 14) lightUp(G); bcast(m, { t: 'pg', a: 'lit', l: G.lit }); }
  }
  if ((G.leadT -= dt) <= 0 && G.t > 15 && !G.free) { const l = all.slice().sort((a, b) => b.pts - a.pts); if (l[0] && l[0].id !== G.lead && l[0].pts > (l[1] ? l[1].pts : 0)) { G.lead = l[0].id; G.leadT = 6; bcast(m, { t: 'pg', a: 'lead', id: l[0].id }); } }
}
/** Points for somebody; in the golden time twice as many. */
function parkPoints(m, p, v) { const G = m.pg, n = Math.max(1, Math.round(v)) * (G.ev && G.ev.k === 'gold' ? 2 : 1); p.pts += n; p.kills = p.pts; return n; }
/** The same trick in the same place again and again is worth less and less. */
function fresh(p, key) { let n = 0; for (const k of p.keys) if (k === key) n++; p.keys.push(key); if (p.keys.length > 8) p.keys.shift(); return 1 / (1 + n * 0.45); }
function onPark(m, p, msg, t) {
  const G = m.pg, T = p.pt, [x, y, z] = p.p, often = (k, ms) => { if (t - (T[k] || 0) < ms) return true; T[k] = t; return false; }, reach = p.bot ? 8 : 6.5; if (m.over) return;
  if (msg.a === 'star') {
    const s = Number.isInteger(msg.n) && PARK.stars[msg.n]; if (!s || !G.on.has(msg.n) || Math.hypot(s[0] - x, s[2] - z) > reach || Math.abs(s[1] - y - 0.95) > reach || often('star', 60)) return;
    G.on.delete(msg.n); (G.gone ||= []).push(msg.n); if (G.gone.length > (G.free ? 0 : 12)) G.gone.shift(); if (G.on.size < starsOut(G)) G.back.push(G.t + (G.free ? 9 : 1.4)); const v = parkPoints(m, p, s[3]); bcast(m, { t: 'pg', a: 'star', id: p.id, n: msg.n, v, p: p.pts });
  } else if (msg.a === 'bed') {
    const b = PARK.glow.find((q) => q[0] === msg.n), i = G.lit.indexOf(msg.n); if (!b || i < 0 || Math.hypot(b[1] - x, b[2] - z) > reach) return; G.lit.splice(i, 1); if (G.lit.length < PARK.lit || (G.ev && G.ev.k === 'glow')) lightUp(G, msg.n); const v = parkPoints(m, p, 4); bcast(m, { t: 'pg', a: 'lit', l: G.lit, id: p.id, v, p: p.pts });
  } else if (msg.a === 'dunk') {
    const h = Number.isInteger(msg.n) && PARK.hoops[msg.n]; if (!h || Math.hypot(h[0] - x, h[2] - z) > 5 || y < h[1] - 5 || often('dunk', 1500)) return; const v = parkPoints(m, p, h[3] * fresh(p, 'dunk' + msg.n)); bcast(m, { t: 'pg', a: 'pts', id: p.id, k: 'dunk', n: msg.n, v, p: p.pts });
  } else if (msg.a === 'trick') {
    const n = msg.n; if (!Number.isInteger(n) || n < 1 || n > 6 || t - (T.trick || 0) < 360 * n) return; T.trick = t; const v = parkPoints(m, p, FLIPS[n] * fresh(p, `f${Math.round(x / 8)},${Math.round(z / 8)}`)); bcast(m, { t: 'pg', a: 'pts', id: p.id, k: 'flip', n, v, p: p.pts });
  } else if (msg.a === 'stick') {
    const w = PARK.wall; if (Math.abs(x - w[0]) > 6 || Math.abs(z - w[1]) > w[2] / 2 + 3 || often('stick', 2500)) return; const v = parkPoints(m, p, 3 * fresh(p, 'stick')); bcast(m, { t: 'pg', a: 'pts', id: p.id, k: 'stick', v, p: p.pts });
  } else if (msg.a === 'did') {
    const s = Number.isInteger(msg.n) && PARK.stamps[msg.n]; if (!s || p.did.has(msg.n) || Math.hypot(s[0] - x, s[1] - z) > s[2] + 7) return; p.did.add(msg.n); const c = p.did.size, v = parkPoints(m, p, c === PARK.stamps.length ? 60 : 6); bcast(m, { t: 'pg', a: 'did', id: p.id, n: msg.n, c, v, p: p.pts });
  } else if (msg.a === 'flip') { if (often('flip', 90)) return; bcast(m, { t: 'pg', a: 'flip', id: p.id, d: ['front', 'back', 'left', 'right'].includes(msg.d) ? msg.d : 'back' }, p.id); }
  else if (msg.a === 'throw') { const ok = (l) => Array.isArray(l) && l.length === 3 && l.every((v) => isNum(v) && Math.abs(v) < 200); if (!ok(msg.o) || !ok(msg.v) || often('throw', 250)) return; bcast(m, { t: 'pg', a: 'throw', id: p.id, o: msg.o, v: msg.v }, p.id); }
  else if (msg.a === 'hit' || msg.a === 'push') {
    const hit = msg.a === 'hit', q = m.players.get(msg.to); if (!q || q === p || !q.alive || q.gone || t - (T.hit || 0) < (hit ? 200 : 350)) return; const dx = q.p[0] - x, dz = q.p[2] - z, d = Math.hypot(dx, dz) || 1; if (d > (hit ? 48 : 4) || (!hit && Math.abs(q.p[1] - y) > 3)) return; T.hit = t;
    const v = hit && t - (q.pt.hitAt || 0) > 900 ? parkPoints(m, p, 1) : 0; q.pt.hitAt = t; const k = hit ? 5.5 : 10; bcast(m, { t: 'pg', a: 'push', id: q.id, by: p.id, k, d: [+(dx / d).toFixed(3), +(dz / d).toFixed(3)] }); if (v) bcast(m, { t: 'pg', a: 'pts', id: p.id, k: 'hit', to: q.id, v, p: p.pts });
  }
}

// ---- Sea Monster Hunt: four people, one boat, at night. The server steers the boat (as the one at the wheel says) and the monster, counts
// the water in the hold and says who hangs where; the game shows it and says who does what (the same numbers are in src/game/hunt.ts)
const SEA = -1.4, HUNT = {
  R: 185, seats: [[0, 1.8, -3.75], [1.02, 1.5, 3.7], [-1.02, 1.5, 3.7], [1.52, 1.2, 0.28]], // the wheel, two harpoons, the bucket: left, up, forward
  rocks: [[0, 0, 11], [82, 44, 5], [-70, 76, 6], [-96, -40, 5], [52, -92, 6], [134, -34, 5], [-24, 142, 6], [-146, 26, 5], [6, -152, 5], [108, 118, 6], [-104, -122, 6]],
  // rest: seconds it swims beside you before the next attack; dive: seconds under water before it; again: how often it attacks a second time without a rest; brave: how much it takes to scare it off
  // spit / grab: does it also spit ink / reach for somebody while it swims beside you? (all of them when they are furious: at half their health)
  beasts: [
    { hp: 540, speed: 16, arms: 2, rest: 6.4, dive: 2.1, again: 0.1, brave: 78, spit: false, grab: false, moves: ['ram', 'wave', 'ram', 'arms'] },
    { hp: 700, speed: 17.5, arms: 3, rest: 5.6, dive: 1.8, again: 0.25, brave: 88, spit: true, grab: false, moves: ['arms', 'ram', 'ink', 'wave', 'ram'] },
    { hp: 860, speed: 19, arms: 4, rest: 4.8, dive: 1.4, again: 0.4, brave: 104, spit: true, grab: true, moves: ['ram', 'arms', 'ram', 'ink', 'wave', 'arms'] }],
};
const onBoat = (B, x, y, z) => { const s = Math.sin(B.yaw), c = Math.cos(B.yaw); return [B.x + x * c + z * s, SEA + y, B.z - x * s + z * c]; };
/** How far it is from here to the planks of the boat. */
const hullGap = (B, x, z) => { const s = Math.sin(B.yaw), c = Math.cos(B.yaw), dx = x - B.x, dz = z - B.z, l = dx * s + dz * c, q = Math.max(-4.6, Math.min(5.2, l)); return Math.hypot(dx * c - dz * s, l - q) - 1.9; };
const turnTo = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a)), lim = (v, a, b) => Math.max(a, Math.min(b, v));
function startHunt(m, ids) {
  const H = (m.pg.hunt = { boat: { x: 26, z: -58, yaw: 0.9, v: 0, s: 0, px: 0, pz: 0, boost: 0, cool: 0, rock: 0 }, w: 0, leaks: 0, fix: 0, crew: [], b: null, n: 0, calm: cfg.CALM ?? 5, arms: [], wave: null, ink: null, end: 0, win: false, late: [], share: 0, armN: 0, lead: 0 });
  // people first: one at a harpoon, the next at the wheel, and so on; bots do the rest
  ids.forEach((id, i) => { const p = m.players.get(id), k = [1, 0, 2, 3][i % 4]; H.crew.push({ p, seat: k, own: k, k: 0, t: 0, from: null, to: null, T: 1, how: '', brace: 0, shot: 0, bail: 0, tap: 0, g: 0, s: 0, boost: false, want: -1, wantT: 0, swap: 0, think: 1 + Math.random(), brave: null }); p.pts = 0; });
  for (const c of H.crew) crewTo(H, c);
}
const crewOf = (m, p) => m.pg.hunt.crew.find((c) => c.p === p), there = (c) => !c.p.gone, aboard = (c) => c.k === 0 && !c.p.gone, atSeat = (H, k) => H.crew.find((c) => there(c) && (c.k === 0 || c.k === 1 || (c.k === 4 && c.how === 'drop')) && c.seat === k);
function setCrew(c, at, yaw) { c.p.p = at; c.p.hist = [{ t: now(), p: at }]; if (yaw !== undefined && c.p.bot) c.p.yaw = yaw; }
function crewTo(H, c) { const q = HUNT.seats[c.seat]; setCrew(c, onBoat(H.boat, ...q)); }
const huntSay = (m, a, more) => bcast(m, { t: 'pg', a, ...more });
const points = (c, n) => { c.p.pts += n; c.p.kills = Math.round(c.p.pts); };
/** Back on board: at your own place; a bot that took it over makes room. */
function boardAgain(m, H, c) {
  let k = c.own; const o = atSeat(H, k), free = [0, 1, 2, 3].filter((q) => !atSeat(H, q));
  if (o && o !== c) { if (o.p.bot && !c.p.bot && free.length) { o.seat = o.own = free[0]; o.think = 0.8; } else k = free[0] ?? 3; }
  c.k = 0; c.seat = c.own = k; c.t = 0; c.brace = 0; c.g = c.s = 0; crewTo(H, c);
}
function overboard(m, H, c, dx, dz, far) {
  if (!aboard(c) && c.k !== 1) return; const at = c.p.p, l = Math.hypot(dx, dz) || 1; c.own = c.seat;
  c.k = 2; c.t = 0; c.T = 1.15 + far * 0.02; c.from = [...at]; c.to = [at[0] + (dx / l) * far, SEA - 1.15, at[2] + (dz / l) * far]; for (const [x, z, r] of HUNT.rocks) { const d = Math.hypot(c.to[0] - x, c.to[2] - z); if (d < r + 2.5) { c.to[0] = x + ((c.to[0] - x) / (d || 1)) * (r + 2.6); c.to[2] = z + ((c.to[2] - z) / (d || 1)) * (r + 2.6); } }
  c.g = c.s = 0; c.p.warp = now() + 4000; huntSay(m, 'over', { id: c.p.id });
}
function fetch(m, H, c, how, by) { c.k = 4; c.t = 0; c.how = how; c.from = [...c.p.p]; c.T = how === 'reel' ? 0.9 : how === 'drop' ? 0.7 : how === 'climb' ? 0.6 : 2.4; c.p.warp = now() + 3000; if (how !== 'drop') huntSay(m, 'saved', { id: c.p.id, how, by: by ? by.p.id : undefined }); if (by) points(by, 8); }
function leak(m, H, n, w) { H.leaks = Math.min(5, H.leaks + n); H.w = Math.min(1, H.w + w); }
/** Something hits the boat: whoever isn't holding on may go over the side. */
function shaken(m, H, dx, dz, odds, most) {
  let n = 0; for (const c of H.crew.filter(aboard).sort(() => Math.random() - 0.5)) if (n < most && c.brace < now() && Math.random() < odds) { n++; overboard(m, H, c, dx + (Math.random() - 0.5) * 0.7, dz + (Math.random() - 0.5) * 0.7, 9 + Math.random() * 7); }
}
function hurtBeast(m, H, c, n, weak) {
  const D = H.b; if (!D || D.st === 'dead' || D.st === 'rise') return; D.hp -= n; D.hurt += n; points(c, weak ? 3 : 1.5); huntSay(m, 'hurt', { id: c.p.id, n, w: weak ? 1 : undefined });
  if (!D.mad && D.hp > 0 && D.hp <= D.max / 2) { D.mad = true; huntSay(m, 'fury', { n: D.n }); }
  if (D.hp <= 0) {
    if (m.pg.t - D.born < 78) H.lead++; // (a crew that makes short work of one meets a stronger one next)
    D.hp = 0; D.st = 'dead'; D.k = 0; for (const a of H.arms) dropArm(m, H, a); H.ink = null; huntSay(m, 'beat', { n: D.n, id: c.p.id }); m.pg.done = D.n + 1;
  }
}
function dropArm(m, H, a, by) { if (a.st === 2) return; const c = a.c; if (c && c.k === 1) { fetch(m, H, c, 'drop'); huntSay(m, 'free', { id: c.p.id, by: by && by !== c ? by.p.id : undefined }); if (by && by !== c) points(by, 8); } a.st = 2; a.k = 0; }
const go = (H, st, k = 0) => { const D = H.b; D.st = st; D.k = k; D.did = 0; D.hurt = 0; D.hit = false; for (const c of H.crew) c.brave = null; };
/** The bot at the wheel: gas, wheel, full steam. */
function helm(H, c) {
  const B = H.boat, D = H.b, sk = c.p.skill ?? 0.5, r = Math.hypot(B.x, B.z), out = Math.atan2(B.x, B.z); let g = 0.7, boost = false;
  let want = out + Math.PI / 2 + (r > 105 ? 0.7 : r < 62 ? -0.7 : 0); // round and round, between the rocks in the middle and the edge
  const lost = H.crew.filter((q) => there(q) && q.k === 3 && q.t > 0.4).sort((a, b) => hullGap(B, a.p.p[0], a.p.p[2]) - hullGap(B, b.p.p[0], b.p.p[2]))[0];
  if (D && D.st === 'ram' && D.k > 0.5 + (1 - sk) * 0.9) { const a = Math.atan2(B.x - D.x, B.z - D.z), l = a + Math.PI / 2, q = a - Math.PI / 2; want = Math.abs(turnTo(B.yaw, l)) < Math.abs(turnTo(B.yaw, q)) ? l : q; g = 1; boost = D.k > 2.1 && Math.hypot(D.x - B.x, D.z - B.z) < 24 && Math.random() < sk * 0.15; }
  else if (H.wave || (D && D.st === 'wave' && D.k > 0.4)) { const o = H.wave || D; want = Math.atan2(o.x - B.x, o.z - B.z) + (sk < 0.4 ? 0.5 : 0); g = 0.5; }
  else if (lost) { const x = lost.p.p[0] - B.x, z = lost.p.p[2] - B.z, d = Math.hypot(x, z); want = Math.atan2(x, z); g = d < 9 ? 0.25 : 0.8; }
  // not onto the rocks
  let best = want, bs = 1e9; for (const o of [0, 0.35, -0.35, 0.8, -0.8, 1.4, -1.4]) { const a = want + o, x = B.x + Math.sin(a) * 20, z = B.z + Math.cos(a) * 20, x2 = B.x + Math.sin(a) * 9, z2 = B.z + Math.cos(a) * 9; let k = Math.abs(o) + Math.abs(turnTo(B.yaw, a)) * 0.08; for (const [rx, rz, rr] of HUNT.rocks) k += Math.max(0, rr + 9 - Math.min(Math.hypot(x - rx, z - rz), Math.hypot(x2 - rx, z2 - rz))) * 3; if (Math.hypot(x, z) > HUNT.R - 8) k += 2; if (k < bs) { bs = k; best = a; } }
  return [g, lim(-turnTo(B.yaw, best) * 1.6, -1, 1), boost];
}
/** What a bot does at the harpoon and with the bucket, and whether it holds on in time. */
function botWork(m, H, c, dt) {
  const D = H.b, B = H.boat, sk = c.p.skill ?? 0.5, t = now();
  const risk = D && ((D.st === 'ram' && D.k > 2.1 && Math.hypot(D.x - B.x, D.z - B.z) < 13) || (H.wave && H.wave.left < 0.6)) || H.arms.some((a) => a.st === 0 && a.c === c && a.k > 2.9);
  if (risk) { if (c.brave === null) c.brave = Math.random() < 0.3 + sk * 0.45; if (c.brave && c.brace < t) { c.brace = t + 1600; huntSay(m, 'brace', { id: c.p.id }); } } else c.brave = null;
  if ((c.think -= dt) > 0 || c.brace > t) return;
  if (c.seat === 3) { c.think = 0.62 + Math.random() * 0.4 - sk * 0.15; if (H.w > 0.015 || H.leaks) bail(m, H, c); return; }
  if (c.seat !== 1 && c.seat !== 2) return; c.think = 1.35 + Math.random() * 0.9 + (1 - sk) * 0.6;
  const me = c.p.p, lost = H.crew.find((q) => there(q) && q.k === 3 && q.t > 4 && Math.hypot(q.p.p[0] - me[0], q.p.p[2] - me[2]) < 40); if (lost && Math.random() < 0.35 + sk * 0.4) return shoot(m, H, c, lost.p.p, 's', H.crew.indexOf(lost));
  const arm = H.arms.filter((a) => a.st < 2 && !(a.c === c && a.st === 1)).sort((a, b) => b.st - a.st)[0];
  if (arm) { const at = onBoat(B, arm.side * 3.6, 4.5, arm.l), ok = Math.random() < 0.45 + sk * 0.35; return shoot(m, H, c, ok ? at : [at[0] + 3, at[1] + 2, at[2] - 2], ok ? 'a' : '', H.arms.indexOf(arm)); }
  if (!D || D.st === 'dead' || D.st === 'rise' || D.y < -3) return; const d = Math.hypot(D.x - me[0], D.z - me[2]); if (d > 80) return;
  const ok = Math.random() < 0.5 + sk * 0.35 - d * 0.004, weak = ok && Math.random() < 0.12 + sk * 0.25; shoot(m, H, c, [D.x + (ok ? 0 : 5), SEA + 2.5 + D.y, D.z + (ok ? 0 : 3)], ok ? (weak ? 'w' : 'b') : '', 0);
}
/** A harpoon leaves the gun; what it hits, it hits when it gets there. */
function shoot(m, H, c, at, k, i) {
  const t = now(), a = k === 'a' ? H.arms[i] : null, D = H.b, d = Math.hypot(at[0] - c.p.p[0], at[1] - c.p.p[1], at[2] - c.p.p[2]); c.shot = t; huntSay(m, 'fire', { id: c.p.id, p: at.map((v) => +v.toFixed(1)), k: k || undefined, i: k === 'a' || k === 's' ? i : undefined });
  if (!k) return; H.late.push({ at: t + Math.min(1300, d * 12), f() {
    if (k === 's') { const q = H.crew[i]; if (q && there(q) && q.k === 3) fetch(m, H, q, 'reel', c); }
    else if (k === 'a') { if (a && a.st < 2) { a.hp--; points(c, 1.5); huntSay(m, 'hurt', { id: c.p.id, n: 1, arm: 1 }); if (a.hp <= 0) { dropArm(m, H, a, c); if (D && D === H.b) { points(c, 2); hurtBeast(m, H, c, 14, false); } } } }
    else if (D === H.b) hurtBeast(m, H, c, k === 'w' ? 24 : 13, k === 'w');
  } });
}
function bail(m, H, c) {
  c.bail = now(); if (H.w > 0.015) { H.w = Math.max(0, H.w - 0.036); points(c, 0.5); } else if (H.leaks) { H.fix += 0.3; if (H.fix >= 1) { H.fix = 0; H.leaks--; points(c, 5); huntSay(m, 'fixed', { id: c.p.id }); } } else return;
  huntSay(m, 'bail', { id: c.p.id });
}
/** Bots go where they are needed most: nobody at the wheel is worse than one harpoon less. */
function shareWork(H) {
  const need = (k) => (k === 0 ? 3 : k === 3 ? (H.w > 0.3 ? 2.9 : H.leaks || H.w > 0.1 ? 2.2 : 0.6) : 1.6);
  const free = [0, 1, 2, 3].filter((k) => !atSeat(H, k)).sort((a, b) => need(b) - need(a))[0]; if (free === undefined) return;
  const l = H.crew.filter((c) => c.p.bot && aboard(c)).sort((a, b) => need(a.seat) - need(b.seat))[0]; if (l && need(free) > need(l.seat) + 0.5) { l.seat = l.own = free; l.think = 0.7; }
}
function tickHunt(m, dt) {
  const G = m.pg, H = G.hunt, B = H.boat, t = now(), sin = Math.sin, cos = Math.cos;
  if (G.prep > 0) { G.prep -= dt; if (G.prep <= 0) { G.prep = 0; bcast(m, { t: 'pg', a: 'go' }); } } else G.t += dt;
  // ---- the boat
  const wheel = H.crew.find((c) => aboard(c) && c.seat === 0); let g = 0, s = 0, boost = false;
  if (wheel && G.prep <= 0 && !H.end) { if (wheel.p.bot) [g, s, boost] = helm(H, wheel); else if (t - (wheel.heard || 0) < 1500) { g = wheel.g; s = wheel.s; boost = wheel.boost; } }
  B.boost = Math.max(0, B.boost - dt); B.cool = Math.max(0, B.cool - dt); if (boost && !B.boost && !B.cool && G.prep <= 0) { B.boost = 1.9; B.cool = 9; huntSay(m, 'steam', {}); }
  const held = H.arms.some((a) => a.st < 2), top = (B.boost ? 19 : 12.5) * (1 - 0.4 * H.w) * (held ? 0.4 : 1), want = B.boost ? top : g * (g < 0 ? 5 : top);
  B.v += lim(want - B.v, -(want < B.v - 0.5 && g < 0 ? 9 : 5) * dt, (B.boost ? 13 : 4.6) * dt); B.s += (s - B.s) * Math.min(1, dt * 5);
  B.yaw -= B.s * (0.14 + 0.66 * Math.min(1, Math.abs(B.v) / 8)) * (B.v < -0.5 ? -1 : 1) * dt; B.x += (sin(B.yaw) * B.v + B.px) * dt; B.z += (cos(B.yaw) * B.v + B.pz) * dt; { const k = Math.max(0, 1 - dt * 1.6); B.px *= k; B.pz *= k; }
  { const r = Math.hypot(B.x, B.z); if (r > HUNT.R) { B.x *= HUNT.R / r; B.z *= HUNT.R / r; const a = Math.atan2(-B.x, -B.z); B.yaw += lim(turnTo(B.yaw, a), -0.9, 0.9) * dt; B.v = Math.min(B.v, 8); } }
  for (const [x, z, r] of HUNT.rocks) for (const o of [5.2, 0, -4.4]) {
    const px = B.x + sin(B.yaw) * o, pz = B.z + cos(B.yaw) * o, dx = px - x, dz = pz - z, d = Math.hypot(dx, dz) || 1, gap = d - r - 1.9; if (gap >= 0) continue;
    B.x -= (dx / d) * gap; B.z -= (dz / d) * gap; const hard = Math.abs(B.v) > 5; B.v *= hard ? -0.25 : 0.8;
    if (hard && t - B.rock > 1500) { B.rock = t; leak(m, H, 1, 0.05); huntSay(m, 'rock', { d: [+(dx / d).toFixed(2), +(dz / d).toFixed(2)] }); shaken(m, H, dx, dz, 0.35, 1); }
  }
  // ---- the crew
  for (let i = H.late.length - 1; i >= 0; i--) if (H.late[i].at <= t) { const q = H.late[i]; H.late.splice(i, 1); if (!H.end) q.f(); }
  if ((H.share -= dt) <= 0) { H.share = 1.2; shareWork(H); }
  for (const c of H.crew) {
    if (!there(c)) continue; c.t += dt; const p = c.p;
    if (c.k === 0) { crewTo(H, c); if (p.bot) { p.yaw = c.seat === 0 ? B.yaw : c.seat === 3 ? B.yaw - Math.PI / 2 : H.b ? Math.atan2(H.b.x - p.p[0], H.b.z - p.p[2]) : B.yaw + (c.seat === 1 ? 0.5 : -0.5); if (!H.end && G.prep <= 0) botWork(m, H, c, dt); } }
    else if (c.k === 1) { const a = H.arms.find((q) => q.c === c); if (!a) { fetch(m, H, c, 'drop'); continue; } setCrew(c, onBoat(B, a.side * 3.2, 6.2, a.l)); if (p.bot && (c.think -= dt) <= 0) { c.think = 0.16 + Math.random() * 0.14; a.tap++; } if (a.tap >= 18) dropArm(m, H, a, c); }
    else if (c.k === 2) { const k = Math.min(1, c.t / c.T); setCrew(c, [c.from[0] + (c.to[0] - c.from[0]) * k, c.from[1] + (c.to[1] - c.from[1]) * k + sin(k * Math.PI) * 4.2, c.from[2] + (c.to[2] - c.from[2]) * k]); if (k >= 1) { c.k = 3; c.t = 0; p.warp = t + 1200; } }
    else if (c.k === 3) {
      if (p.bot) { const x = B.x - p.p[0], z = B.z - p.p[2], d = Math.hypot(x, z) || 1; setCrew(c, [p.p[0] + (x / d) * 3.1 * dt, SEA - 1.15, p.p[2] + (z / d) * 3.1 * dt], Math.atan2(x, z)); }
      if (hullGap(B, p.p[0], p.p[2]) < (p.bot ? 0.9 : 1.4) && c.t > 0.5) fetch(m, H, c, 'climb'); else if (c.t > 14) fetch(m, H, c, 'dolphin');
    } else if (c.k === 4) { const k = Math.min(1, c.t / c.T), o = atSeat(H, c.own), to = onBoat(B, ...HUNT.seats[o && o !== c ? 3 : c.own]); setCrew(c, [c.from[0] + (to[0] - c.from[0]) * k, c.from[1] + (to[1] - c.from[1]) * k + (c.how === 'dolphin' ? Math.abs(sin(k * 9.4)) * 1.4 : sin(k * Math.PI) * (c.how === 'reel' ? 2.6 : 0.8)), c.from[2] + (to[2] - c.from[2]) * k]); if (k >= 1) boardAgain(m, H, c); }
  }
  // ---- the water in the hold
  if (G.prep <= 0 && !H.end) H.w = Math.min(1, H.w + H.leaks * 0.0116 * dt);
  // ---- the monster
  if (!H.end && G.prep <= 0) beastMoves(m, H, dt);
  if (H.w >= 1 && !H.end) { H.end = 0.01; H.win = false; huntSay(m, 'sunk', {}); }
  if (H.end) { H.end += dt; if (H.end > 5.5) { for (const c of H.crew) c.p.kills = Math.round(c.p.pts); return finish(m, H.win ? 0 : null); } }
  tellHunt(m, H);
}
function beastMoves(m, H, dt) {
  const B = H.boat, G = m.pg; let D = H.b;
  if (!D) {
    if ((H.calm -= dt) > 0) return; const k = HUNT.beasts[H.n], a = B.yaw + (Math.random() < 0.5 ? 0.7 : -0.7); let x = B.x + Math.sin(a) * 34, z = B.z + Math.cos(a) * 34;
    const hp = Math.round(k.hp * (0.86 + 0.14 * humans(m).length) * (1 + 0.2 * H.lead)); D = H.b = { born: G.t, n: H.n, hp, max: hp, x, z, y: -9, yaw: a + Math.PI, v: 4, st: 'rise', k: 0, hurt: 0, hit: false, turn: Math.random() < 0.5 ? 1 : -1, i: 0, up: 0 }; huntSay(m, 'rise', { n: H.n }); H.arms = []; return;
  }
  const K = HUNT.beasts[D.n], dx = B.x - D.x, dz = B.z - D.z, dist = Math.hypot(dx, dz) || 1, to = Math.atan2(dx, dz); D.k += dt;
  const swim = (a, v, turn) => { D.yaw += lim(turnTo(D.yaw, a), -turn * dt, turn * dt); D.v += lim(v - D.v, -14 * dt, 14 * dt); D.x += Math.sin(D.yaw) * D.v * dt; D.z += Math.cos(D.yaw) * D.v * dt; }, rise = (y, v = 4) => { D.y += lim(y - D.y, -v * dt, v * dt); };
  /** round the boat, at about this distance */
  const circle = (r, v) => { const a = to + Math.PI, q = a + D.turn * 0.5, x = B.x + Math.sin(q) * r + Math.sin(B.yaw) * B.v * 0.6, z = B.z + Math.cos(q) * r + Math.cos(B.yaw) * B.v * 0.6, l = Math.hypot(x - D.x, z - D.z); swim(Math.atan2(x - D.x, z - D.z), Math.min(24, v + Math.max(0, l - 12) * 0.7 + Math.max(0, B.v) * 0.5), 2.4); };
  /** After an attack: a rest beside the boat, or straight on to the next one. */
  const after = () => { D.past = false; if (Math.random() < K.again + (D.mad ? 0.2 : 0) && (D.row = (D.row || 0) + 1) < 3) go(H, 'lurk'); else { D.row = 0; go(H, 'up'); } };
  const reach = (n, wait) => { const l = H.crew.filter((c) => aboard(c) && !H.arms.some((a) => a.st < 2 && a.c === c)).sort(() => Math.random() - 0.5), side = Math.random() < 0.5 ? 1 : -1; for (let i = 0; i < n; i++) H.arms.push({ side: i % 2 ? side : -side, l: [2.4, -1.6, -3.4, 4.6][i], hp: 3, st: 0, k: -i * wait, c: l[i] || null, tap: 0, n: ++H.armN }); };
  const spit = () => { const T = 1; H.ink = { x: B.x + Math.sin(B.yaw) * B.v * T * 0.45, z: B.z + Math.cos(B.yaw) * B.v * T * 0.45, left: T }; huntSay(m, 'spit', { x: +H.ink.x.toFixed(1), z: +H.ink.z.toFixed(1), T }); }, mad = (D.mad ? [0.85, 0.78, 0.7][D.n] : 1) * (1 - 0.1 * H.lead);
  if (D.st === 'rise') { rise(0.6, 6); swim(to, D.k < 1.5 ? 4 : 1.5, 1.5); if (D.k > 3.4) go(H, 'up'); }
  else if (D.st === 'up') {
    rise(0); circle(20, 6);
    // it doesn't just swim there: ink in your eyes, or an arm for somebody
    if (D.did < 1 && D.k > 2.2 * mad) { D.did = 1; D.up++; if (D.up > 1 && (K.grab || (D.mad && D.n)) && D.up % 2 && !H.arms.length) { huntSay(m, 'arms', {}); reach(1, 0); } else if (D.up > 1 && (K.spit || D.mad) && !H.ink) spit(); }
    if (D.k > K.rest * mad && !H.arms.some((a) => a.st < 2)) go(H, 'lurk');
  }
  else if (D.st === 'lurk') { rise(-4.3); circle(32, 9); if (D.k > K.dive * mad && dist > 22 && dist < 48) { const mv = K.moves[D.i++ % K.moves.length]; go(H, mv, mv === 'arms' ? 0 : D.mad ? 0.5 : 0); if (mv === 'arms') { huntSay(m, 'arms', {}); reach(K.arms, D.mad ? 0.45 : 0.65); } else huntSay(m, mv === 'ram' ? 'ramming' : mv, {}); } }
  else if (D.st === 'ram') {
    if (D.k < 2.1) { rise(-2.3); swim(to, 2.5, 2.6); }
    else {
      const V = K.speed * (D.mad ? 1.08 : 1) * (1 + 0.03 * H.lead), T = Math.min(1.2, dist / V) * 0.6, a = Math.atan2(B.x + Math.sin(B.yaw) * B.v * T - D.x, B.z + Math.cos(B.yaw) * B.v * T - D.z); swim(D.hit || D.past ? D.yaw : a, V, D.mad ? 0.56 : 0.5); rise(-2.1);
      const fx = Math.sin(D.yaw), fz = Math.cos(D.yaw), gap = Math.min(hullGap(B, D.x + fx * 2.2, D.z + fz * 2.2), hullGap(B, D.x, D.z));
      if (!D.hit && !D.past && gap < 0.9) {
        D.hit = true; B.px += fx * 6.5; B.pz += fz * 6.5; B.v *= 0.5; leak(m, H, 1 + (D.n === 2 && D.mad ? 1 : 0) + (H.lead && H.crew.some((c) => aboard(c) && c.seat === 3 && !c.p.bot) ? 1 : 0), 0.07); /* (a person with the bucket is twice as fast as a bot: that crew can take more) */ huntSay(m, 'ram', { d: [+fx.toFixed(2), +fz.toFixed(2)] }); shaken(m, H, fx, fz, 0.55, D.n + 1); D.v = 5; D.k = 6;
      } else if (!D.hit && !D.past && D.k > 2.6 && dx * fx + dz * fz < -4) { D.past = true; const c = H.crew.find((q) => aboard(q) && q.seat === 0); if (c) points(c, 8); huntSay(m, 'dodge', { id: c ? c.p.id : undefined }); }
      if (D.hurt >= K.brave && !D.hit) { huntSay(m, 'scared', {}); D.past = false; D.row = 0; go(H, 'up'); }
      else if (D.k > 7.2) after();
    }
  } else if (D.st === 'wave') {
    rise(-1.2); if (D.k < 1.9) { swim(to + Math.PI, dist < 24 ? 5 : 1.5, 2); } else swim(D.yaw, 3, 1);
    if (D.k >= 1.9 && !D.hit) { D.hit = true; H.wave = { x: D.x, z: D.z, left: Math.min(2.6, dist / 15), T: Math.min(2.6, dist / 15) }; huntSay(m, 'slam', { x: +D.x.toFixed(1), z: +D.z.toFixed(1), T: +H.wave.T.toFixed(2) }); }
    if (D.k > 5) after();
  } else if (D.st === 'ink') {
    rise(0.4); swim(to, 2, 2.2); if (D.k > 1.3 && !D.hit) { D.hit = true; spit(); }
    if (D.k > 3.2) after();
  } else if (D.st === 'arms') { rise(-8); const l = Math.max(0, dist - 3); swim(to, Math.min(16, l * 1.5), 3); if (D.k > 4 && !H.arms.length) after(); }
  else if (D.st === 'dead') {
    rise(D.k < 2.2 ? 1.6 : -10, D.k < 2.2 ? 3 : 2.6); swim(D.yaw, 1, 0.5); if (D.k > 6) { H.b = null; H.n++; H.calm = 5.5; H.leaks = Math.max(0, H.leaks - 1); if (H.n >= HUNT.beasts.length) { H.end = 0.01; H.win = true; huntSay(m, 'won', {}); } return; }
  }
  // the wave gets here: with the bow into it, it only splashes
  if (H.wave && (H.wave.left -= dt) <= 0) { const q = H.wave, a = Math.atan2(q.x - B.x, q.z - B.z), good = Math.abs(turnTo(B.yaw, a)) < 0.75, c = H.crew.find((x) => aboard(x) && x.seat === 0); H.wave = null; H.w = Math.min(1, H.w + (good ? 0.04 : 0.18)); B.px -= Math.sin(a) * (good ? 1.5 : 4.5); B.pz -= Math.cos(a) * (good ? 1.5 : 4.5); huntSay(m, 'wet', { good: good ? 1 : undefined, d: [+(-Math.sin(a)).toFixed(2), +(-Math.cos(a)).toFixed(2)] }); if (good) { if (c) points(c, 6); } else shaken(m, H, -Math.sin(a), -Math.cos(a), 0.45, 1); }
  if (H.ink && (H.ink.left -= dt) <= 0) { const q = H.ink, hit = Math.hypot(q.x - B.x, q.z - B.z) < 6.5; H.ink = null; huntSay(m, 'inked', { l: hit ? H.crew.filter((c) => aboard(c)).map((c) => c.p.id) : [] }); if (hit) for (const c of H.crew) if (c.p.bot) c.think += 2; }
  // the arms: up beside the boat, a look round, a grab
  for (const a of H.arms) {
    a.k += dt;
    if (a.st === 0 && a.k > 3.5) {
      if (!a.c || !aboard(a.c) || H.arms.some((q) => q !== a && q.st === 1 && q.c === a.c)) a.c = H.crew.filter((c) => aboard(c) && !H.arms.some((q) => q !== a && q.st < 2 && q.c === c))[0] || null;
      if (!a.c) { a.st = 2; a.k = 0; } else if (a.c.brace > now()) { huntSay(m, 'missed', { id: a.c.p.id }); points(a.c, 3); H.w = Math.min(1, H.w + 0.03); a.st = 2; a.k = 0; }
      else { a.st = 1; a.k = 0; a.tap = 0; a.c.own = a.c.seat; a.c.k = 1; a.c.t = 0; a.c.g = a.c.s = 0; a.c.think = 1.4; huntSay(m, 'grab', { id: a.c.p.id }); }
    } else if (a.st === 1 && a.k > 6.5) { const c = a.c; a.st = 2; a.k = 0; const q = onBoat(B, a.side * 10, 0, a.l); if (c && c.k === 1) overboard(m, H, c, q[0] - B.x, q[2] - B.z, 17); }
    else if (a.st === 1 && (!a.c || !there(a.c))) { a.st = 2; a.k = 0; }
  }
  H.arms = H.arms.filter((a) => !(a.st === 2 && a.k > 1.1));
}
const HUNT_ST = ['rise', 'up', 'lurk', 'ram', 'wave', 'ink', 'arms', 'dead'];
/** Where everything is, 15 times a second: whoever misses one hears it all again a moment later. */
function tellHunt(m, H) {
  const B = H.boat, D = H.b, r1 = (v) => +v.toFixed(1), r2 = (v) => +v.toFixed(2), r3 = (v) => +v.toFixed(3), ix = (c) => c.p.ix;
  bcast(m, { t: 'sea', k: r2(now() / 1000 - m.started / 1000), b: [r2(B.x), r2(B.z), r3(B.yaw), r1(B.v), r2(B.s), r1(B.boost), r1(B.cool)], w: r3(H.w), l: H.leaks, f: r2(H.fix), n: H.n, c: H.b ? 0 : r1(H.calm), m: D ? [r2(D.x), r2(D.y), r2(D.z), r3(D.yaw), HUNT_ST.indexOf(D.st), r2(D.k), Math.round(D.hp), D.max, D.n] : null, a: H.arms.map((a) => [a.side, a.l, a.st, r2(a.k), a.hp, a.c ? ix(a.c) : -1, a.tap, a.n]), s: H.crew.map((c) => (there(c) ? [ix(c), c.k, c.seat, r2(c.t), ...(c.k > 1 ? c.p.p.map(r2) : []), ...(c.k === 4 ? [c.how] : [])] : [ix(c), 5, -1])), e: H.end ? (H.win ? 1 : 2) : 0 });
}
function onHunt(m, p, msg, t) {
  const G = m.pg, H = G.hunt, c = crewOf(m, p); if (!c || p.bot || !there(c) || H.end) return;
  if (msg.a === 'helm') { if (![msg.g, msg.s].every(isNum)) return; c.g = lim(msg.g, -1, 1); c.s = lim(msg.s, -1, 1); c.boost = !!msg.b; c.heard = t; return; }
  if (msg.a === 'seat') {
    const k = msg.k; if (![0, 1, 2, 3].includes(k) || !aboard(c) || c.seat === k || t - c.swap < 350) return; c.swap = t; const o = atSeat(H, k); if (o && (o.k !== 0)) return;
    const move = (q, s) => { q.seat = q.own = s; q.want = -1; q.g = q.s = 0; q.think = 0.6; crewTo(H, q); };
    if (!o) move(c, k); else if (o.p.bot || (o.want === c.seat && t - o.wantT < 9000)) { const was = c.seat; move(o, was); move(c, k); huntSay(m, 'swap', { id: p.id, with: o.p.id }); } else { c.want = k; c.wantT = t; huntSay(m, 'want', { id: p.id, with: o.p.id }); }
    return;
  }
  if (G.prep > 0) return;
  if (msg.a === 'brace') { if (!aboard(c) || t - (c.braceT || 0) < 2700) return; c.braceT = t; c.brace = t + 1600; huntSay(m, 'brace', { id: p.id }); }
  else if (msg.a === 'wriggle') { const a = H.arms.find((q) => q.st === 1 && q.c === c); if (!a || c.k !== 1 || t - (c.tapT || 0) < 70) return; c.tapT = t; if (++a.tap >= 14) dropArm(m, H, a, c); }
  else if (msg.a === 'climb') { if (c.k === 3 && c.t > 0.3 && hullGap(H.boat, p.p[0], p.p[2]) < 5) fetch(m, H, c, 'climb'); }
  else if (msg.a === 'bail') { if (!aboard(c) || c.seat !== 3 || c.brace > t || t - c.bail < 380) return; bail(m, H, c); }
  else if (msg.a === 'fire') {
    if (!aboard(c) || (c.seat !== 1 && c.seat !== 2) || c.brace > t || t - c.shot < 950 || !isVec(msg.p)) return; let k = ['w', 'b', 'a', 's'].includes(msg.k) ? msg.k : ''; const i = msg.i, D = H.b, far = (q, l) => !q || Math.hypot(q[0] - msg.p[0], q[2] - msg.p[2]) > l;
    if (Math.hypot(msg.p[0] - p.p[0], msg.p[2] - p.p[2]) > 130) return;
    // does it make sense? (what you see is a moment old, so there is some room)
    if ((k === 'w' || k === 'b') && (!D || D.st === 'dead' || D.y < -5.5 || far([D.x, 0, D.z], k === 'w' ? 14 : 34))) k = ''; if (k === 'a' && (!H.arms[i] || H.arms[i].st > 1 || far(onBoat(H.boat, H.arms[i].side * 3, 0, H.arms[i].l), 14))) k = ''; if (k === 's' && (!H.crew[i] || H.crew[i] === c || H.crew[i].k !== 3 || far(H.crew[i].p.p, 10))) k = '';
    shoot(m, H, c, msg.p, k, i);
  }
}

// ---- carrying friends (and throwing them), and the cannons. Who carries whom is decided here; how it looks is in src/game/carry.ts
const canCarry = (m) => !m.pg && !m.hide && !m.trust;
const onFeet = (p) => p.alive && !p.turn && !p.gone && p.v < 0 && p.sv < 0 && !p.jugg;
/** Whoever sits on your shoulders is where you are. */
function carryAlong(m, p, t) { const q = m.players.get(p.has); if (!q || q.by !== p.id) { p.has = null; return; } q.p = [p.p[0], p.p[1] + 0.7, p.p[2]]; q.hist.push({ t, p: q.p }); while (q.hist.length > 1 && t - q.hist[0].t > 1000) q.hist.shift(); }
/** Somebody is put down, thrown, or jumps off. */
function letDown(m, p, a, v) {
  const q = p.has && m.players.get(p.has); p.has = null; if (!q || q.by !== p.id) return; q.by = null; q.offT = now(); q.warp = now() + 2500; q.fast = a === 'throw' ? now() + 5000 : 0; q.hist.push({ t: now(), p: q.p }); bcast(m, { t: 'lift', a, by: p.id, id: q.id, v });
}
/** This one is out of the game, in a car, or gone: nobody holds them any more, and they hold nobody. */
function untie(m, p) { if (p.has) letDown(m, p, 'drop'); if (p.by) { const q = m.players.get(p.by); if (q && q.has === p.id) letDown(m, q, 'drop'); p.by = null; } if (p.can !== undefined) leaveCannon(m, p); }
function leaveCannon(m, p) { const c = m.guns && m.guns.get(p.can); if (c && c.id === p.id) { m.guns.delete(p.can); bcast(m, { t: 'cannon', a: 'out', i: p.can, id: p.id }); } p.can = undefined; }
function onLift(m, p, msg, t) {
  if (!canCarry(m) || !p.alive || p.gone) return;
  if (msg.a === 'take') {
    const q = m.players.get(msg.id); if (!q || q === p || !friends(m, p, q) || !onFeet(p) || !onFeet(q) || p.has || p.by || q.has || q.by || p.can !== undefined || q.can !== undefined || t - (p.liftT || 0) < 500 || t - (q.offT || 0) < (q.bot ? 700 : 2500) || Math.hypot(q.p[0] - p.p[0], q.p[2] - p.p[2]) > 4 || Math.abs(q.p[1] - p.p[1]) > 2.5) return;
    if (m.heist && m.heist.gold && m.heist.gold.by === p.id) return; // (both hands are full)
    if (!q.bot && !(clients.get(q.id) || {}).lift) { p.liftT = t; send(clients.get(p.id), { t: 'lift', a: 'no', by: p.id, id: q.id }); return; } // (would rather not, or can't)
    p.liftT = t; p.has = q.id; q.by = p.id; q.p = [p.p[0], p.p[1] + 0.7, p.p[2]]; bcast(m, { t: 'lift', a: 'take', by: p.id, id: q.id });
  } else if (msg.a === 'drop' && p.has) letDown(m, p, 'drop');
  else if (msg.a === 'throw' && p.has && isVec(msg.v)) { const l = Math.hypot(...msg.v), k = l > 24 ? 24 / l : 1; letDown(m, p, 'throw', msg.v.map((v) => +(v * k).toFixed(2))); }
  else if (msg.a === 'off' && p.by) { const q = m.players.get(p.by); if (q && q.has === p.id) letDown(m, q, 'off'); else p.by = null; if (msg.no && q) send(clients.get(q.id), { t: 'lift', a: 'no', by: q.id, id: p.id }); }
}
function onCannon(m, p, msg, t) {
  if (!canCarry(m) || !p.alive || p.gone || !Number.isInteger(msg.i) || msg.i < 0 || msg.i > 9999) return; const G = m.guns || (m.guns = new Map()), c = G.get(msg.i);
  if (msg.a === 'in') {
    const q = p.has ? m.players.get(p.has) : p; if (c || !q || !q.alive || (q === p && (!onFeet(p) || p.by)) || q.can !== undefined || t - (p.canT || 0) < 400 || ![msg.y, msg.p].every(isNum)) return; if (q !== p) { p.has = null; q.by = null; }
    p.canT = t; q.can = msg.i; q.warp = t + 4000; G.set(msg.i, { id: q.id, by: p.id, y: msg.y, p: Math.max(0.3, Math.min(1.35, msg.p)) }); bcast(m, { t: 'cannon', a: 'in', i: msg.i, id: q.id, by: p.id, y: msg.y, p: msg.p }); return;
  }
  if (!c) return; const mine = c.id === p.id, near = c.by === p.id || (() => { const q = m.players.get(c.id); return !!q && friends(m, p, q) && Math.hypot(q.p[0] - p.p[0], q.p[2] - p.p[2]) < 8; })();
  if (msg.a === 'aim' && (mine || (near && (m.players.get(c.id) || {}).bot))) { if (![msg.y, msg.p].every(isNum) || t - (c.at || 0) < 60) return; c.at = t; c.y = msg.y; c.p = Math.max(0.3, Math.min(1.35, msg.p)); bcast(m, { t: 'caim', i: msg.i, y: +c.y.toFixed(3), p: +c.p.toFixed(3) }, p.id); }
  else if (msg.a === 'fire' && (mine || near)) { if (mine && [msg.y, msg.p].every(isNum)) { c.y = msg.y; c.p = Math.max(0.3, Math.min(1.35, msg.p)); } const q = m.players.get(c.id); G.delete(msg.i); if (!q || !q.alive) return; q.can = undefined; q.fast = t + 8000; q.warp = t + 2500; q.offT = t; bcast(m, { t: 'cannon', a: 'fire', i: msg.i, id: q.id, by: p.id, y: +c.y.toFixed(3), p: +c.p.toFixed(3) }); }
  else if (msg.a === 'out' && mine) leaveCannon(m, p);
}

// ---- private rooms: a code, and your own rules
const rooms = new Map(), MAP_HALF = 50, ROOM_MAX = 20, ONLY = ['pistol', 'revolver', 'shotgun', 'sniper', 'smg', 'pickaxe', 'rail', 'disc', 'popper'];
const hashOf = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0; return h; };
const isMap = (s) => typeof s === 'string' && /^FS1[a-n][0-9A-Za-z]{3,3000}$/.test(s);
// With several processes or servers, a code itself says where its room or team lives (one of 64 places), so friends always end up together.
const placeOf = (s) => { let h = 7; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i) * 17) % 4093; return h % 64; }, here = (s) => cfg.place === undefined || placeOf(s) === cfg.place;
const newCode = (n, has) => { let c; do c = Array.from({ length: n }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join(''); while (!here(c) || has(c)); return c; };
/** Nobody here has this code: it lives somewhere else, or nowhere. */
const elsewhere = (c, code, err) => { if (c.nx && !here(code)) send(c, { t: 'move', s: placeOf(code), err }); else send(c, err); };
const roomSet = (s, old = {}) => {
  s = s && typeof s === 'object' ? s : {}; const R = { mode: 'tdm', size: 1, rule: null, only: null, bots: true, skill: 1, dis: false, map: null, mapName: '', ...old };
  if (s.mode === 'br' || (MODES[s.mode] && s.mode !== 'crazy')) R.mode = s.mode;
  if ([1, 2, 3, 4].includes(s.size)) R.size = s.size;
  if (s.rule !== undefined) R.rule = CRAZY.includes(s.rule) ? s.rule : null;
  if (s.only !== undefined) R.only = ONLY.includes(s.only) ? s.only : null;
  if (typeof s.bots === 'boolean') R.bots = s.bots; if ([0, 1, 2].includes(s.skill)) R.skill = s.skill; if (typeof s.dis === 'boolean') R.dis = s.dis;
  if (s.map !== undefined) { R.map = isMap(s.map) ? s.map : null; R.mapName = R.map ? clean(s.mapName, 28) : ''; }
  // what doesn't go together
  if (R.mode !== 'tdm') R.only = null; if (!['tdm', 'gun', 'oitc', 'hide', 'surv'].includes(R.mode)) R.map = null;
  if (['trust', 'heist', 'surv', 'hide'].includes(R.mode)) R.rule = null; if ((R.mode === 'br' || R.map) && ['road', 'chicken'].includes(R.rule)) R.rule = null; if (R.mode !== 'tdm' && ['road', 'chicken'].includes(R.rule)) R.rule = null;
  if (R.mode === 'hide' || R.mode === 'surv' || R.mode === 'trust' || MODES[R.mode]?.game) R.dis = false; if (MODES[R.mode]?.game || R.mode === 'season') { R.rule = null; R.dis = false; }
  return R;
};
const tellRoom = (R) => { for (const id of R.ids) send(clients.get(id), { t: 'room', code: R.code, host: R.ids.includes(R.host) ? R.host : R.ids[0], set: { ...R.set, map: undefined, custom: !!R.set.map }, max: ROOM_MAX, members: R.ids.map((x) => ({ id: x, name: (clients.get(x) || {}).name || 'Player', busy: (clients.get(x) || {}).state === 'match' || undefined })) }); };
function leaveRoom(c) {
  const R = rooms.get(c.room); c.room = null; if (!R) return;
  R.ids = R.ids.filter((id) => id !== c.id); if (R.host === c.id && R.ids.length) R.host = null; R.t = now(); if (R.ids.length) { if (!R.host) R.host = R.ids[0]; tellRoom(R); }
}
function onRoom(c, msg) {
  if (!c.name || c.state === 'match') return;
  for (const [k, R] of rooms) if (!R.ids.length && now() - R.t > 30 * 60e3) rooms.delete(k); // (kept for half an hour, so everybody finds it again after a match)
  if (msg.a === 'leave') return leaveRoom(c);
  if (msg.a === 'create' || msg.a === 'join') {
    const code = String(msg.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5); let R = msg.a === 'join' ? rooms.get(code) : null;
    if (msg.a === 'join' && !R) return elsewhere(c, code, { t: 'roomerr', why: 'none' });
    if (R && !R.ids.includes(c.id) && R.ids.length >= ROOM_MAX) return send(c, { t: 'roomerr', why: 'full' });
    leaveLines(c.id); c.state = 'lobby'; leaveParty(c); if (c.room !== code) leaveRoom(c);
    if (!R) { const k = newCode(5, (q) => rooms.has(q)); rooms.set(k, (R = { code: k, ids: [], host: c.id, owner: c.pid || c.id, set: roomSet(msg.set), t: now() })); }
    if (!R.ids.includes(c.id)) R.ids.push(c.id); c.room = R.code;
    if (R.owner === (c.pid || c.id) || !R.ids.includes(R.host)) R.host = R.owner === (c.pid || c.id) ? c.id : R.ids[0]; // (whoever made it is the boss again when they come back)
    return tellRoom(R);
  }
  const R = rooms.get(c.room); if (!R || R.host !== c.id) return;
  if (msg.a === 'set') { R.set = roomSet(msg.set, R.set); return tellRoom(R); }
  if (msg.a === 'kick') { const q = clients.get(msg.id); if (q && q.room === R.code && q !== c) { leaveRoom(q); send(q, { t: 'roomerr', why: 'kicked' }); } return; }
  if (msg.a !== 'start') return;
  const ids = R.ids.filter((id) => clients.has(id) && clients.get(id).state === 'lobby'), S = R.set, M = MODES[S.mode];
  if (S.mode === 'surv' && ids.length > 4) return send(c, { t: 'roomerr', why: 'four' });
  if ((['trust', 'heist'].includes(S.mode) || (M && M.game && M.game !== 'park')) && ids.length > M.total) return send(c, { t: 'roomerr', why: 'many', n: M.total });
  if (!S.bots && S.mode !== 'surv' && S.mode !== 'hunt' && S.mode !== 'parkfree' && ids.length < (S.mode === 'trust' ? 4 : 2)) return send(c, { t: 'roomerr', why: 'few' });
  if (!S.bots && S.mode === 'br' && S.size > 1 && ids.length <= S.size) return send(c, { t: 'roomerr', why: 'teams' });
  if (!ids.length) return;
  const one = ids.sort(() => Math.random() - 0.5).map((id) => [id]);
  if (S.mode === 'surv') startMatch([ids], 4, 'surv', { ...S, code: R.code }); else startMatch(S.mode === 'br' ? makeTeams(S.size, one.map((l) => ({ ids: l }))) : one, S.mode === 'br' ? S.size : 1, S.mode, { ...S, code: R.code });
}

// ---- maps people made: a short code for each. The code is worked out from the map, so it is always the same one
const maps = new Map();
const codeOfMap = (d) => { let h = hashOf(d) * 4096 + (hashOf(d + '~') & 4095), s = ''; for (let i = 0; i < 6; i++) { s += LETTERS[h % 24]; h = Math.floor(h / 24); } return s; };
function onMap(c, msg, t) {
  if (msg.a === 'put' && isMap(msg.d) && t - (c.mapT || 0) > 250) {
    c.mapT = t; const code = codeOfMap(msg.d); maps.delete(code); maps.set(code, { d: msg.d, name: clean(msg.name, 20), by: clean(msg.by || c.name, 16) }); if (maps.size > 3000) maps.delete(maps.keys().next().value);
    send(c, { t: 'map', a: 'put', code });
  } else if (msg.a === 'get' && typeof msg.code === 'string') { const code = msg.code.toUpperCase().slice(0, 6), e = shop.get(code), q = maps.get(code) || (e && seen(e) ? { d: e.d, name: e.t, by: e.by } : null); send(c, q ? { t: 'map', a: 'got', code: msg.code.toUpperCase().slice(0, 6), ...q } : { t: 'map', a: 'none' }); }
}

// ---- the workshop: maps people publish, with a title and a type; others search them, like them and keep favorites
const shop = cfg.shop || new Map(), gone = cfg.gone || new Set(), TYPES = ['1v1', 'team', 'hide', 'zombie', 'gun', 'jump', 'cars', 'other'], PER = 12, MINE = 12;
const saveShop = () => { if (cfg.saveShop) cfg.saveShop(); };
const RUDE = /fuck|shit|bitch|cunt|nigg|fagg?ot|whore|slut|rape|porn|nazi|hitler|dick(?!en|son|er)|penis|vagina|cock(?!pit|tail|ro)|pussy|asshole|retard|kys|killyourself|sex(?!t)/;
const rude = (s) => { const q = s.toLowerCase().replace(/0/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/4|@/g, 'a').replace(/5|\$/g, 's').replace(/7/g, 't'); return RUDE.test(q.replace(/[^a-z]/g, '')) && !/scunthorpe|grape|drape|essex|sussex/.test(q); };
const signMap = (e) => cfg.sign(['map', e.id, e.o, hashOf(e.d), e.t, e.g, e.by, e.at].join('|'));
/** Reported by several people, and not simply a popular map that somebody dislikes. */
const seen = (e) => !(e.R.size >= 3 && e.R.size * 4 > e.L.size) && !(cfg.block && cfg.block.has(e.id));
const tiles = (d) => { let n = 0; for (const q of d.slice(4).match(/[0-9]*[A-Z]/g) || []) if (!q.endsWith('A')) n += parseInt(q, 10) || 1; return n; };
const card = (e, c) => ({ id: e.id, t: e.t, g: e.g, by: e.by, d: e.d, o: e.o, at: e.at, sig: signMap(e), l: e.L.size, f: e.F.size, n: e.D.size, ml: e.L.has(c.pid) || undefined, mf: e.F.has(c.pid) || undefined, me: e.o === c.pid || undefined });
function onShop(c, msg, t) {
  if (!cfg.sign || !c.pid) return; const e = typeof msg.id === 'string' ? shop.get(msg.id) : null, no = (why) => send(c, { t: 'shop', a: 'no', why });
  if (t - (c.shT || 0) > 1000) { c.shT = t; c.shN = 0; } if (++c.shN > 40) return; // (a burst when somebody opens the workshop)
  if (msg.a === 'list') {
    const words = String(msg.q || '').toLowerCase().replace(/[^\w ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 6), g = TYPES.includes(msg.g) ? msg.g : null, s = ['new', 'fav', 'mine', 'got'].includes(msg.s) ? msg.s : 'top';
    const l = [...shop.values()].filter((q) => (s === 'mine' ? q.o === c.pid : seen(q)) && (!g || q.g === g) && (s !== 'fav' || q.F.has(c.pid)) && words.every((w) => (q.t + ' ' + q.by + ' ' + q.id).toLowerCase().includes(w)));
    const worth = (q) => q.L.size + q.F.size; l.sort((a, b) => (s === 'new' || s === 'mine' ? 0 : s === 'got' ? b.D.size - a.D.size : worth(b) - worth(a)) || b.at - a.at);
    const p = Number.isInteger(msg.p) && msg.p > 0 ? Math.min(msg.p, 500) : 0; return send(c, { t: 'shop', a: 'list', n: msg.n, p, of: l.length, per: PER, l: l.slice(p * PER, p * PER + PER).map((q) => card(q, c)) });
  }
  if (msg.a === 'pub') {
    if (!isMap(msg.d) || typeof msg.k !== 'string' || !/^[a-z0-9]{4,20}$/.test(msg.k)) return no('bad'); if (t - (c.pubT || 0) < 2500) return no('slow');
    const title = String(msg.name || '').replace(/[^\w \-.!?&]/g, '').replace(/\s+/g, ' ').trim().slice(0, 28), g = TYPES.includes(msg.g) ? msg.g : 'other', id = codeOfMap(c.pid + msg.k), was = shop.get(id);
    if (title.length < 3) return no('title'); if (rude(title)) return no('rude'); if (tiles(msg.d) < 6) return no('empty');
    if (was && was.o !== c.pid) return no('bad'); if (!was && [...shop.values()].filter((q) => q.o === c.pid).length >= MINE) return no('many');
    if ([...shop.values()].some((q) => q.d === msg.d && q.id !== id)) return no('same');
    c.pubT = t; const n = { id, d: msg.d, t: title, g, by: rude(c.name) ? 'Player' : c.name, o: c.pid, at: was ? was.at : t, L: was ? was.L : new Set(), F: was ? was.F : new Set(), R: was ? was.R : new Set(), D: was ? was.D : new Set() }; gone.delete(id); shop.set(id, n);
    if (shop.size > 3000) { const low = [...shop.values()].sort((a, b) => a.L.size + a.F.size - b.L.size - b.F.size || a.at - b.at)[0]; shop.delete(low.id); }
    saveShop(); return send(c, { t: 'shop', a: 'pub', e: card(n, c) });
  }
  if (msg.a === 'back') {
    // the server may have forgotten a map (it only has a memory when it isn't given a place to keep things): whoever has it, brings it back. The signature proves it is the real one
    const r = msg.r; if (!r || !isMap(r.d) || [r.id, r.t, r.g, r.by, r.o, r.sig].some((q) => typeof q !== 'string' || q.length > 60) || !isNum(r.at) || gone.has(r.id) || shop.has(r.id) || r.sig !== signMap(r)) return;
    shop.set(r.id, { id: r.id, d: r.d, t: r.t, g: r.g, by: r.by, o: r.o, at: r.at, L: new Set(), F: new Set(), R: new Set(), D: new Set() }); return saveShop();
  }
  if (msg.a === 'mine') { for (const [k, l] of [['L', msg.l], ['F', msg.f], ['D', msg.g]]) for (const id of Array.isArray(l) ? l.slice(0, 200) : []) { const q = shop.get(id); if (q && q.o !== c.pid && !q[k].has(c.pid)) { q[k].add(c.pid); saveShop(); } } return; }
  if (!e) return no('gone');
  if (msg.a === 'del') { if (e.o !== c.pid) return; shop.delete(e.id); gone.add(e.id); saveShop(); return send(c, { t: 'shop', a: 'del', id: e.id }); }
  if (msg.a === 'like' || msg.a === 'fav') { if (e.o === c.pid) return no('own'); const s = msg.a === 'like' ? e.L : e.F; if (msg.on) s.add(c.pid); else s.delete(c.pid); saveShop(); return send(c, { t: 'shop', a: 'card', e: card(e, c) }); }
  if (msg.a === 'got') { if (e.o !== c.pid && !e.D.has(c.pid)) { e.D.add(c.pid); saveShop(); } return send(c, { t: 'shop', a: 'card', e: card(e, c) }); } // (copied or played: once for each player)
  if (msg.a === 'rep' && e.o !== c.pid) { e.R.add(c.pid); saveShop(); log(`[report] map ${e.id} "${e.t}" by ${e.by}: ${e.R.size} reports`); send(c, { t: 'shop', a: 'rep', id: e.id }); }
}

function onShot(c, m, msg) {
  const me = m.players.get(c.id);
  if (!me || !me.alive || m.over) return;
  const w = WEAPONS[msg.w];
  if (!w || !me.allowed.has(msg.w) || me.jam > now() || (m.hide && (m.hide.prep > 0 || me.team === 0))) return;
  if (!isVec(msg.o) || !isVec(msg.d)) return;
  const t = now();
  // fire-rate check (20% tolerance for network jitter); burst weapons may fire `burst` shots per cycle
  const windowMs = (1000 / w.fireRate) * 0.8;
  me.shots = me.shots.filter((s) => t - s < windowMs);
  if (me.shots.length >= (w.burst || 1)) return;
  if (me.shots.length && t - me.shots[me.shots.length - 1] < 50) return;
  me.shots.push(t);
  me.w = msg.w;
  // shot origin must be near where the server thinks the shooter is (camera sits behind the player)
  if (Math.hypot(msg.o[0] - me.p[0], msg.o[2] - me.p[2]) > 7) return;
  const dl = Math.hypot(...msg.d) || 1;
  const d = msg.d.map((v) => v / dl);
  tellShot(m, me, msg.w, msg.o, d);

  const hits = Array.isArray(msg.hits) ? msg.hits.slice(0, w.pellets) : [];
  const dmgBy = new Map();
  for (const h of hits) {
    const target = m.players.get(h && h.id);
    if (!target || !target.alive || target === me || friends(m, me, target)) continue;
    // lag compensation: accept if the ray passes near any position the target had in the last 600ms
    let best = Infinity, bestHead = Infinity, along = 0;
    for (const s of [...target.hist, { t, p: target.p }]) {
      if (t - s.t > 600) continue;
      const body = pointRayDist([s.p[0], s.p[1] + 0.9, s.p[2]], msg.o, d);
      const head = pointRayDist([s.p[0], s.p[1] + 1.78, s.p[2]], msg.o, d);
      if (body.dist < best) { best = body.dist; along = body.along; }
      bestHead = Math.min(bestHead, head.dist);
    }
    // sitting in the same car (or on the same bike): an arm's length away, whichever way you look
    const same = cabOf(me) >= 0 && cabOf(me) === cabOf(target);
    if (same) { best = 0; bestHead = 0; along = 1; }
    const tol = (fxOf(target) === 'big' ? 2.3 : 1.4) + w.spread * along * 1.5; // allow pellet / bloom spread
    if (best > tol || along > w.range + 3) continue;
    const head = !!h.head && bestHead < (m.rule === 'heads' ? 1.7 : 0.9) + w.spread * along;
    const falloff = along > w.range * 0.6 ? 0.75 : 1;
    const sharp = (CHARS[me.skin] || {}).perk === 'sharp' ? 1.25 : 1;
    let dmg = (m.mode === 'oitc' && !me.jugg) || m.rule === 'golden' ? 999 : Math.round((m.rule === 'road' ? 0.35 : 1) * w.damage * (head ? w.headMult * sharp : 1) * falloff * me.mul);
    if (target.jugg) dmg = juggAbsorb(m, target, h.z, dmg);
    if (dmg > 0) dmgBy.set(target, (dmgBy.get(target) || 0) + dmg);
    // lightning: on to the next two standing close (not where that would give somebody away, or hit the wrong one)
    if (w.fx === 'chain' && dmg > 0 && !m.hide && !m.trust) {
      const near = []; for (const q of m.players.values()) if (q !== me && q !== target && q.alive && !q.turn && !q.jugg && !dmgBy.has(q) && !friends(m, me, q)) { const l = Math.hypot(q.p[0] - target.p[0], q.p[1] - target.p[1], q.p[2] - target.p[2]); if (l < w.fxt) near.push([l, q]); }
      for (const [, q] of near.sort((a, b) => a[0] - b[0]).slice(0, 2)) dmgBy.set(q, Math.round(dmg * w.fxv));
    }
    if (msg.w === 'shrink') setFx(m, target, 'small', 8);
  }
  for (const [target, dmg] of dmgBy) { applyDamage(m, target, dmg, me); if (w.fx) gunFx(m, me, target, w, dmg); }
}

function tickMatch(m, dt) {
  if (m.over) return;
  if (!humans(m).length) { m.over = true; log(`[match ${m.id}] everybody left`); matches.delete(m.id); return; }
  m.shareT -= dt;
  if (m.shareT <= 0) { m.shareT = 1.5; shareBots(m); tickBounty(m); }
  for (const p of m.players.values()) if (p.burn) { tickBurn(m, p); if (m.over) return; }
  if (m.dis) tickDisaster(m, dt);
  if (m.hide) { tickHide(m, dt); if (m.over) return; }
  if (m.pg) { tickParty(m, dt); if (m.over) return; }
  if (m.bossT > 0 && !m.over) { m.bossT -= dt; if (m.bossT <= 0) { const a = Math.random() * 6.28, r = Math.min(m.storm.r * 0.3, 90); spawnBoss(m, dryAt(m, [m.storm.cx + Math.sin(a) * r, 0, m.storm.cz + Math.cos(a) * r], 10), 1500 + 55 * m.players.size); } }
  // it doesn't stay for the finish: the last circle is for people
  if (m.boss && m.mode === 'br' && (now() - m.boss.since > 150e3 || (m.storm.state !== 'wait' && m.storm.r < 45))) { m.boss = null; bcast(m, { t: 'boss', a: 'leave' }); }
  if (m.kicks.length) tickKicks(m);
  if (m.trust) { tickTrust(m, dt); if (m.over) return; }
  if (m.heist) { tickHeist(m, dt); if (m.over) return; }
  if (m.mode === 'surv') { tickSurvival(m, dt); if (m.over) return; }
  else if (m.M) {
    if (!(m.pg && m.pg.prep > 0)) m.left -= dt; m.secT -= dt;
    for (const p of m.players.values()) if (!p.alive && p.back && !p.gone && now() >= p.back) comeBack(m, p);
    if (m.secT <= 0) { m.secT = 1; tellScore(m); }
    if (m.left <= 0) {
      if (m.heist && m.heist.round === 1) return swapSides(m);
      if (m.M.teams) return finish(m, m.score[0] === m.score[1] ? null : m.score[0] > m.score[1] ? 0 : 1);
      if (m.hide) return finish(m, 0); // not everybody was found
      if (m.pg && m.pg.hunt) return finish(m, null); // it got away
      if (m.pg && m.pg.game === 'park') { const w = [...m.players.values()].filter((p) => !p.gone).sort((a, b) => b.pts - a.pts)[0]; return finish(m, w && w.pts > 0 ? w.team : null); }
      if (m.pg) { const l = [...m.players.values()].filter((p) => !p.gone); if (m.pg.game === 'race') return partyRace(m, l); const up = l.filter((p) => p.alive); for (const p of up) p.kills = Math.round(m.pg.t); m.pg.share = true; return finish(m, up[0] ? up[0].team : null); } // (everybody who is still standing has won)
      if (m.trust) return finish(m, 'traitor'); // out of time
      const l = [...m.players.values()].filter((p) => !p.gone).sort((a, b) => (m.mode === 'gun' ? b.lv - a.lv : b.lives - a.lives) || b.kills - a.kills);
      return finish(m, l[0] ? l[0].team : null);
    }
  }
  const s = m.storm;
  s.t -= dt;
  if (s.state === 'arena') s.t = 9999; else if ((s.state === 'wait' || s.state === 'hold') && s.t <= 0) {
    // the wall never moves faster than ~5 m/s (slower than a sprint), so big circles take longer to close
    s.state = 'shrink'; s.fromR = s.r; s.toR = Math.max(6, s.r * 0.55); s.dur = Math.min(150, Math.max(20, (s.fromR - s.toR) / 5)); s.t = s.dur; s.phase++;
    if (s.phase > 1) { s.cx += (Math.random() - 0.5) * s.r * 0.3; s.cz += (Math.random() - 0.5) * s.r * 0.3; towardsLand(m, s); }
  } else if (s.state === 'shrink') {
    s.r = s.fromR + (s.toR - s.fromR) * (1 - Math.max(0, s.t) / (s.dur || 20));
    if (s.t <= 0) { s.r = s.toR; if (s.r <= 6.5) { s.state = 'final'; s.t = 15; } else { s.state = 'hold'; s.t = Math.min(60, Math.max(15, s.r * 0.12)); } }
  } else if (s.state === 'final' && s.t <= 0) {
    s.phase++; // final circle keeps getting deadlier
    s.t = 15;
  }
  // bitten by a zombie: they turn, and a few seconds later they're gone
  for (const p of m.players.values()) if (p.alive && p.turn && now() > p.turn) { killPlayer(m, p, null, 'zombie'); if (m.over) return; }
  s.tick -= dt;
  if (s.tick <= 0) {
    s.tick = 1;
    const DPS = [1, 1, 2, 5, 8, 16, 32];
    const dps = DPS[Math.min(DPS.length - 1, s.phase)];
    for (const p of m.players.values()) {
      if (!p.alive || p.turn) continue;
      if (Math.hypot(p.p[0] - s.cx, p.p[2] - s.cz) > s.r) {
        if (breathe(m, p)) continue;
        p.hp -= dps;
        p.lastHurt = now();
        if (p.hp <= 0) killPlayer(m, p, null, 'storm');
      } else if (p.perk === 'regen' && p.hp < p.maxHp && now() - p.lastHurt > 4000) {
        p.hp = Math.min(p.maxHp, p.hp + 3); // Second Wind: heals slowly when nobody has hurt you for 4 s
      }
    }
  }
  // who gets to hear about whom: people near you 15 times a second, everybody else about once a second (with 100
  // players on a map almost 2 km wide, sending everyone everything would be 10,000 positions per tick)
  m.tick = (m.tick || 0) + 1;
  const pack = (p) => ({ id: p.id, p: p.p, yaw: p.yaw, pitch: p.pitch, w: p.w, c: p.c || 0, hp: Math.max(0, Math.round(p.hp)), sh: Math.round(p.sh), alive: p.alive, v: p.v ?? -1, vy: p.vy || 0, vf: p.vf, vq: p.vq, r: p.r || 0, vs: p.vs || 0, sv: p.sv >= 0 ? p.sv : undefined, ss: p.sv >= 0 ? p.ss : undefined, vb: p.vb || undefined, em: p.em || undefined, gl: p.gl || undefined, em: p.em || undefined, jt: p.jt || undefined, mk: maskOf(p) });
  const L = [...m.players.values()], small = wide(m); let any = false, texts = null; for (const p of L) if (!p.bot && !p.gone) { const c = clients.get(p.id); if (c) if (small && c.z) any = true; else texts = L; }
  if (any) for (const p of L) look(m, p);
  const all = L.map((p) => ({ p, json: texts ? JSON.stringify(pack(p)) : '' }));
  const tail = !texts ? '' : JSON.stringify({ storm: [+s.cx.toFixed(2), +s.cz.toFixed(2), +s.r.toFixed(2), s.phase, s.state], stormT: Math.max(0, +s.t.toFixed(1)) }).slice(1);
  all.forEach((me, i) => {
    const c = clients.get(me.p.id);
    if (me.p.bot || !c || c.ws.readyState !== 1) return;
    const full = me.p.alive ? (m.tick + i) % 12 === 0 : (m.tick + i) % 3 === 0; // (someone watching after being eliminated sees everybody)
    if (!full && !me.p.alive && !me.p.soul) return;
    if (small && c.z) return update(m, me.p, c, L, full, !me.p.alive && !me.p.soul);
    const list = full ? all : all.filter((o) => o === me || Math.hypot(o.p.p[0] - me.p.p[0], o.p.p[2] - me.p.p[2]) < 340);
    c.ws.send('{"t":"snap","players":[' + list.map((o) => o.json).join(',') + '],' + tail);
  });
}

/** Everybody you played against has left (a room without bots): you have won, nobody has to wait for the clock. */
function nobodyLeft(m) {
  if (m.over || m.mode === 'surv' || m.trust || m.hide || (m.pg && m.pg.game !== 'soccer')) return; // (those say themselves when it is over)
  const l = [...m.players.values()].filter((p) => !p.gone), left = new Set(l.map((p) => p.team)); if (l.some((p) => !p.bot) && left.size === 1) finish(m, l[0].team);
}
function leaveMatch(c) {
  const m = matches.get(c.matchId);
  if (!m) return;
  const p = m.players.get(c.id);
  if (!p || p.gone) return;
  untie(m, p); p.gone = true; if (!m.over) tellVoices(m); if (p.soul) { p.soul = null; bcast(m, { t: 'soul', id: p.id, off: 1 }); }
  if (m.trust && p.alive) { p.alive = false; if (letCrateGo(m, p)) tellCrates(m); trustEnd(m); }
  if (m.heist && dropGold(m, p)) tellGold(m);
  if (m.hide && p.alive && !m.over) { p.alive = false; hideEnd(m); }
  if (m.pg && p.alive && !m.over) { p.alive = false; partyLeft(m); }
  if (m.M) { p.alive = false; p.back = 0; bcast(m, { t: 'leave', id: c.id }, c.id); if (humans(m).length && m.mode === 'surv' && !humans(m).some((q) => q.alive)) finish(m, null); if (m.mode === 'oitc') { const l = [...m.players.values()].filter((q) => !q.out && !q.gone); if (l.length <= 1) finish(m, l[0] ? l[0].team : null); } nobodyLeft(m); shareBots(m); return; }
  if (p.alive) {
    bcast(m, { t: 'leave', id: c.id }, c.id);
    killPlayer(m, p, null, 'left');
  }
  if (!m.M) rank(m, p);
  shareBots(m);
}

// ------------------------------------------------------------------ messages
function onMessage(c, raw) {
  // simple flood protection
  const t = now();
  if (t - c.windowStart > 1000) { c.windowStart = t; c.count = 0; }
  if (++c.count > 260) return; // (your own moves, and those of the bots your game runs)
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg.t !== 'string') return;
  if (msg.as) {
    // something a bot does: only its host's game may say so
    const m = matches.get(c.matchId), b = m && m.players.get(msg.as);
    if (!b || !b.bot || b.host !== c.id || !['shot', 'proj', 'blast', 'phit', 'loot', 'heal', 'build', 'fall', 'bdmg', 'door', 'crate', 'kick', 'cdmg', 'wreck', 'prop', 'gold', 'bird', 'carhit', 'crash', 'park', 'settle', 'hide', 'env', 'fx', 'pg'].includes(msg.t)) return;
    c = b.cx;
  }

  switch (msg.t) {
    case 'hello':
      if (HOLD && msg.back && typeof msg.back === 'object' && comeOnline(c, msg.back)) break;
      c.name = clean(msg.name, 16);
      c.skin = SKINS.includes(msg.skin) ? msg.skin : 'kade';
      c.weapon = START(msg.weapon) ? msg.weapon : 'pistol';
      c.look = cleanLook(msg.look); c.lift = msg.lift === 1; // (friends may pick this one up; older versions of the game don't know how)
      c.nameFx = /^name_[a-z0-9_]{2,24}$/.test(msg.nameFx) ? msg.nameFx : undefined;
      c.crown = Number.isInteger(msg.crown) && msg.crown > 0 ? Math.min(999, msg.crown) : undefined; // wearing the Victory Crown: wins in a row
      c.pet = /^pet_[a-z0-9_]{2,24}$/.test(msg.pet) ? msg.pet : undefined;
      c.petLv = Number.isInteger(msg.petLv) && msg.petLv >= 1 && msg.petLv <= 10 ? msg.petLv : undefined;
      c.pick = /^pick_[a-z0-9_]{2,24}$/.test(msg.pick) ? msg.pick : undefined;
      c.pid = pidOf(msg.vid);
      c.banner = /^banner_[a-z0-9_]{2,24}$/.test(msg.banner) ? msg.banner : undefined;
      send(c, { t: 'welcome', id: c.id, online: cfg.online ? cfg.online() : clients.size, teams: true, modes: true, trust: true, voice: true, heist: true, rooms: true, party: true, blocks: true, hunt: true, park: true, lift: true, shop: !!cfg.sign, key: c.key, place: cfg.place, guns: (c.nx = c.z = msg.z === 1 ? 1 : 0) ? GUNS : undefined });
      loadRank(c, msg.rank);
      break;
    case 'plain': c.z = 0; break; // (this game can't read the small updates after all)
    case 'queue':
      // solo, or one player looking for teammates (`size` 2, 3 or 4)
      if (c.state === 'lobby' && c.name) {
        const size = [1, 2, 3, 4].includes(msg.size) ? msg.size : 1, key = MODES[msg.mode] ? msg.mode : size;
        leaveParty(c);
        c.state = 'queue';
        lines[key].groups.push({ ids: [c.id], since: now() });
      }
      queueNews();
      break;
    case 'unqueue': // back to choosing a mode (a team that is waiting stops as a whole)
      if (c.state === 'queue') {
        const P = parties.get(c.party);
        for (const id of P ? P.ids : [c.id]) { const q = clients.get(id); if (q && q.state === 'queue') { q.state = 'lobby'; leaveLines(id); send(q, { t: 'queue', off: 1 }); } }
        queueNews();
      }
      break;
    case 'party':
      onParty(c, msg);
      break;
    case 'room':
      onRoom(c, msg);
      break;
    case 'map':
      if (cfg.relay) cfg.relay(c, msg); else onMap(c, msg, t);
      break;
    case 'shop':
      if (cfg.relay) cfg.relay(c, msg); else onShop(c, msg, t);
      break;
    case 'top':
      if (t - (c.topT || 0) > 700) { c.topT = t; send(c, topList(c)); }
      break;
    case 'soul': case 'haunt': case 'boo': case 'shoo': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (p && !p.gone && !m.over) onSoul(c, m, p, msg, t);
      break;
    }
    case 'hide': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (p && m.hide && !m.over) onHide(m, p, msg, t);
      break;
    }
    case 'pg': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (p && m.pg && !m.over) onPartyGame(m, p, msg, t);
      break;
    }
    case 'lift': case 'cannon': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (p && !m.over) (msg.t === 'lift' ? onLift : onCannon)(m, p, msg, t);
      break;
    }
    case 'env': {
      // carried off by a tornado, under water, knocked over by the quake: your own game saw it happen
      const m = matches.get(c.matchId), p = m && m.players.get(c.id), D = m && m.dis && m.dis.now;
      if (!p || !p.alive || p.turn || !D || t > D.end + 3000 || !isNum(msg.d) || t - (p.envT || 0) < 450) return;
      p.envT = t; applyDamage(m, p, Math.max(1, Math.min(30, msg.d)), null, D.k);
      break;
    }
    case 'state': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p) return; p.seen = t; if (!p.alive || !isVec(msg.p)) return;
      if (m.pg && m.pg.hunt && crewOf(m, p).k !== 3) { if (isNum(msg.yaw)) p.yaw = msg.yaw; if (isNum(msg.pitch)) p.pitch = Math.max(-1.2, Math.min(1.2, msg.pitch)); return; } // (on the boat: the server knows where you stand)
      // basic speed check: ignore teleports
      if (p.by) { if (isNum(msg.yaw)) p.yaw = msg.yaw; if (isNum(msg.pitch)) p.pitch = Math.max(-1.2, Math.min(1.2, msg.pitch)); if (WEAPONS[msg.w] && p.allowed.has(msg.w)) p.w = msg.w; return; } // (on somebody's shoulders: they go where the other one goes)
      const last = p.hist[p.hist.length - 1];
      const dtS = Math.max(0.03, (t - last.t) / 1000);
      const moved = Math.hypot(msg.p[0] - p.p[0], msg.p[2] - p.p[2]);
      // a passenger: which car, which seat (one person per seat)
      let seat = Number.isInteger(msg.sv) && msg.sv >= 0 && msg.sv < 5000 && [1, 2, 3].includes(msg.ss) && !m.wrecks.has(msg.sv);
      if (seat && (p.sv !== msg.sv || p.ss !== msg.ss) && [...m.players.values()].some((q) => q !== p && q.alive && q.sv === msg.sv && q.ss === msg.ss)) { seat = false; send(c, { t: 'seatdeny', i: msg.sv }); }
      const wasSeat = p.sv >= 0;
      let inCar = !seat && Number.isInteger(msg.v) && msg.v >= 0 && msg.v < 5000;
      if (inCar && p.v !== msg.v && (m.wrecks.has(msg.v) || [...m.players.values()].some((q) => q !== p && q.alive && q.v === msg.v))) {
        inCar = false; // wrecked, or two players got in at the same moment: the first one drives
        send(c, { t: 'cardeny', i: msg.v });
      }
      if (p.warp > t && m.pg) { /* set down somewhere else: the start, the last checkpoint, kick-off */ }
      else if (p.warp > t && Math.hypot(msg.p[0] - p.p[0], msg.p[2] - p.p[2]) < 40) p.warp = 0; // (stepping out of a wall where they came back)
      else if (moved / dtS > (p.fast > t ? 85 : inCar || p.v >= 0 || seat || wasSeat ? 46 : 26) && moved > 2) return; // on foot: sprinting ~10, grappler / zipline ~20 m/s
      p.v = inCar ? msg.v : -1;
      p.sv = seat ? msg.sv : -1; p.ss = seat ? msg.ss : 0;
      p.vb = inCar && Number.isInteger(msg.vb) ? msg.vb & 3 : 0; // turbo, drifting
      p.vy = inCar && isNum(msg.vy) ? msg.vy : 0;
      p.vf = inCar && isNum(msg.vf) ? Math.max(0, Math.min(1, msg.vf)) : undefined; // gas left
      p.vq = inCar && Array.isArray(msg.vq) && msg.vq.length === 3 && msg.vq.every(isNum) ? msg.vq.map((q) => Math.max(-3.2, Math.min(3.2, q))) : undefined; // pitch, lean, wheelie
      p.gl = !inCar && !seat && Number.isInteger(msg.gl) && msg.gl > 0 && msg.gl < 100 ? msg.gl : 0; // which glider is open (the game knows them by number)
      p.em = typeof msg.em === 'string' && /^emote_[a-z0-9_]{2,20}$/.test(msg.em) ? msg.em : undefined;
      p.jt = msg.jt === 1 || msg.jt === 2 ? msg.jt : 0; // jet pack: worn, burning
      p.r = msg.r ? 1 : 0; // knocked down
      if (inCar) { p.lastV = msg.v; p.lastVT = t; }
      p.vs = inCar && isNum(msg.vs) ? Math.max(-10, Math.min(40, msg.vs)) : 0;
      p.p = [msg.p[0], Math.max(-30, Math.min(200, msg.p[1])), msg.p[2]];
      if (isNum(msg.yaw)) p.yaw = msg.yaw;
      if (isNum(msg.pitch)) p.pitch = Math.max(-1.2, Math.min(1.2, msg.pitch));
      if (WEAPONS[msg.w] && p.allowed.has(msg.w)) p.w = msg.w;
      p.c = msg.c ? 1 : 0;
      p.hist.push({ t, p: p.p });
      while (p.hist.length && t - p.hist[0].t > 1000) p.hist.shift();
      if (!p.hist.length) p.hist.push({ t, p: p.p });
      if (p.has) { if (p.v >= 0 || p.sv >= 0) letDown(m, p, 'drop'); else carryAlong(m, p, t); } if (p.can !== undefined && (p.v >= 0 || p.sv >= 0)) leaveCannon(m, p);
      break;
    }
    case 'bots': {
      // where the bots you run are
      const m = matches.get(c.matchId);
      if (!m || !Array.isArray(msg.l)) return; { const me = m.players.get(c.id); if (me) me.seen = t; } if (m.pg && m.pg.hunt) return;
      for (const q of msg.l.slice(0, 40)) {
        const p = Array.isArray(q) && m.players.get(q[0]);
        if (!p || !p.bot || p.host !== c.id || !p.alive || ![q[1], q[2], q[3], q[4], q[5]].every(isNum)) continue;
        if (p.by) continue; p.p = [q[1], Math.max(-30, Math.min(200, q[2])), q[3]]; p.yaw = q[4]; p.pitch = Math.max(-1.2, Math.min(1.2, q[5]));
        if (WEAPONS[q[6]]) p.w = q[6];
        p.c = q[7] ? 1 : 0;
        // riding along in somebody's car
        // at the wheel (Getaway, Crazy Day on wheels)
        const wheel = Number.isInteger(q[8]) && q[8] >= 0 && q[8] < 5000 && q[9] === 0 && isNum(q[10]) && isNum(q[11]) && !m.wrecks.has(q[8]) ? q[8] : -1;
        if (wheel >= 0) {
          if (p.v !== wheel && [...m.players.values()].some((o) => o !== p && o.alive && o.v === wheel)) { p.v = -1; send(c, { t: 'cardeny', i: wheel, id: p.id }); }
          else { p.v = wheel; p.vy = q[10]; p.vs = Math.max(-10, Math.min(40, q[11])); p.vf = isNum(q[12]) ? Math.max(0, Math.min(1, q[12])) : undefined; p.vq = Array.isArray(q[13]) && q[13].length === 3 && q[13].every(isNum) ? q[13].map((k) => Math.max(-3.2, Math.min(3.2, k))) : undefined; p.vb = q[14] & 3; p.lastV = wheel; p.lastVT = t; }
        } else p.v = -1;
        const cab = Number.isInteger(q[8]) && q[8] >= 0 && q[8] < 5000 && [1, 2, 3].includes(q[9]) && !m.wrecks.has(q[8]) ? q[8] : -1;
        if (cab >= 0 && (p.sv !== cab || p.ss !== q[9]) && [...m.players.values()].some((o) => o !== p && o.alive && o.sv === cab && o.ss === q[9])) { p.sv = -1; send(c, { t: 'seatdeny', i: cab, id: p.id }); } else { p.sv = cab; p.ss = cab >= 0 ? q[9] : 0; }
        p.hist.push({ t, p: p.p }); while (p.hist.length > 1 && t - p.hist[0].t > 1000) p.hist.shift();
      }
      break;
    }
    case 'tspots': {
      // Trust Nobody: where the roads are (the game knows the map, the server doesn't). The first list counts
      const m = matches.get(c.matchId);
      if (!m || !(m.trust ? !m.trust.hub : m.hide ? !m.hide.spots : m.heist ? !m.heist.bank : m.birds && !m.birds.spots) || !Array.isArray(msg.l) || msg.l.length < 5 || msg.l.length > 60) return;
      const l = msg.l.filter((s) => Array.isArray(s) && s.length === 2 && s.every(isNum) && Math.hypot(s[0] - m.arena.x, s[1] - m.arena.z) < m.arena.r - 4);
      if (l.length < 5) return;
      if (m.trust) trustPlaces(m, l); else if (m.hide) { m.hide.spots = l.map((s) => [+s[0].toFixed(1), +s[1].toFixed(1)]); bcast(m, { t: 'hide', a: 'spots', l: m.hide.spots }); } else if (m.heist) heistPlaces(m, l); else { m.birds.spots = l; for (let i = 0; i < Math.min(BIRDS, l.length); i++) newBird(m); tellBirds(m); }
      break;
    }
    case 'gold': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id), g = m && m.heist && m.heist.gold;
      if (!p || !p.alive || !g || m.over) return;
      if (msg.a === 'take') {
        if (g.by || (g.home && p.team !== m.heist.crew) || Math.hypot(g.p[0] - p.p[0], g.p[1] - p.p[2]) > 7 || t - (p.goldT || 0) < 700) return;
        g.by = p.id; const first = g.home; g.home = false; tellGold(m, first ? 'grab' : 'state', { id: p.id });
      } else if (msg.a === 'drop' && dropGold(m, p)) { p.goldT = t; tellGold(m); }
      break;
    }
    case 'bird': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id), b = m && m.birds && m.birds.l.find((q) => q[0] === msg.k);
      if (!p || !p.alive || !b || m.over || Math.hypot(b[1] - p.p[0], b[2] - p.p[2]) > 130 || t - (p.birdT || 0) < 80) return;
      p.birdT = t; boomBird(m, msg.k, p);
      break;
    }
    case 'crate': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (!p || !p.alive || !m.trust || !m.trust.hub || m.over) return;
      const l = m.trust.crates;
      if (msg.a === 'take') {
        const q = l.find((x) => x.k === msg.k);
        if (!q || q.by || l.some((x) => x.by === p.id) || Math.hypot(q.p[0] - p.p[0], q.p[1] - p.p[2]) > 6 || t - (p.crateT || 0) < 700) return;
        q.by = p.id; tellCrates(m);
      } else if (msg.a === 'drop' && letCrateGo(m, p)) { p.crateT = t; tellCrates(m); }
      break;
    }
    case 'kick': {
      // out with you: whoever is being thrown out has a moment to hold on
      const m = matches.get(c.matchId), a = m && m.players.get(c.id), b = m && m.players.get(msg.id);
      if (!a || !b || a === b || m.over || !a.alive || !b.alive || b.jugg || cabOf(a) < 0 || cabOf(a) !== cabOf(b) || friends(m, a, b) || t - (a.lastKick || 0) < 5000 || m.kicks.some((k) => k.id === b.id)) return;
      a.lastKick = t;
      m.kicks.push({ by: a.id, id: b.id, at: t + 900 });
      bcast(m, { t: 'kick', a: 'try', by: a.id, id: b.id });
      if (b.bot && Math.random() < 0.3) { m.kicks.pop(); bcast(m, { t: 'kick', a: 'held', by: a.id, id: b.id }); }
      break;
    }
    case 'brace': {
      const m = matches.get(c.matchId), k = m && m.kicks.find((q) => q.id === c.id);
      if (!k) return;
      m.kicks.splice(m.kicks.indexOf(k), 1);
      bcast(m, { t: 'kick', a: 'held', by: k.by, id: c.id });
      break;
    }
    case 'horn': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (!p || !p.alive || p.v < 0 || t - (p.lastHorn || 0) < 250) return;
      p.lastHorn = t; bcast(m, { t: 'horn', id: c.id, i: p.v }, c.id);
      break;
    }
    case 'crash': {
      // hit something so hard that everybody goes through the windscreen
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (!p || !p.alive || !Number.isInteger(msg.i) || (p.v !== msg.i && !(p.lastV === msg.i && t - p.lastVT < 1500)) || !isNum(msg.s) || msg.s < 10 || msg.s > 60 || t - (p.lastCrash || 0) < 1000) return;
      p.lastCrash = t; bcast(m, { t: 'crash', id: c.id, i: msg.i, s: msg.s }, c.id);
      break;
    }
    case 'vset': {
      c.vOn = !!msg.on && !!c.pid; c.vRec = !!msg.rec;
      const u = c.vOn && banned(c); if (u) send(c, { t: 'vban', h: Math.ceil((u - t) / 3600e3) });
      const m = matches.get(c.matchId); if (m) tellVoices(m);
      break;
    }
    case 'vblock':
      if (Array.isArray(msg.l)) c.vBlock = new Set(msg.l.filter((q) => typeof q === 'string').slice(0, 300));
      break;
    case 'vc': onVoice(c, msg, t); break;
    case 'vreport': onReport(c, msg, t); break;
    case 'bfight': {
      // two bots met far from anybody: one of them lost
      const m = matches.get(c.matchId), a = m && m.players.get(msg.a), b = m && m.players.get(msg.b);
      if (!a || !b || a === b || !a.bot || !b.bot || a.host !== c.id || b.host !== c.id || !a.alive || !b.alive || m.M || friends(m, a, b) || Math.hypot(a.p[0] - b.p[0], a.p[2] - b.p[2]) > 90) return;
      if (humans(m).some((p) => p.alive && Math.hypot(p.p[0] - b.p[0], p.p[2] - b.p[2]) < 70)) return;
      killPlayer(m, b, a);
      break;
    }
    case 'left': {
      // survival: how much of your share of the wave is still coming
      const m = matches.get(c.matchId);
      if (m && m.mode === 'surv' && msg.n === m.wave && m.left0.has(c.id) && Number.isInteger(msg.left)) m.left0.set(c.id, Math.max(0, Math.min(200, msg.left)));
      break;
    }
    case 'buy': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (p && m.mode === 'surv' && WEAPONS[msg.w] && msg.w !== 'minigun') p.allowed.add(msg.w);
      break;
    }
    case 'bs': {
      const m = matches.get(c.matchId);
      if (!m || !m.boss || m.boss.host !== c.id || !isVec(msg.p) || !isNum(msg.yaw)) return;
      m.boss.p = msg.p;
      bcast(m, { t: 'bs', p: msg.p, yaw: msg.yaw, a: String(msg.a || '').slice(0, 10), k: isNum(msg.k) ? msg.k : 0, at: isVec(msg.at) ? msg.at : undefined }, c.id);
      break;
    }
    case 'bhit': {
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (!m || !m.boss || !p || !p.alive || !isNum(msg.dmg) || Math.hypot(p.p[0] - m.boss.p[0], p.p[2] - m.boss.p[2]) > 260) return;
      hurtBoss(m, Math.max(0, Math.min(400, msg.dmg)), p);
      break;
    }
    case 'bdmg': {
      // hit by the boss: your own game saw it land on you
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (!p || !p.alive || !(m.boss || (m.bossDead && t - m.bossDead.t < 3000)) || !isNum(msg.d) || t - (p.lastBoss || 0) < 250) return;
      p.lastBoss = t;
      applyDamage(m, p, Math.max(1, Math.min(90, msg.d)), null, 'boss');
      break;
    }
    case 'shot': {
      const m = matches.get(c.matchId);
      if (m) onShot(c, m, msg);
      break;
    }
    case 'build': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || t - p.lastBuild < 100) return;
      if (!['wall', 'ramp', 'floor', 'cone'].includes(msg.piece) || !msg.g || ![msg.g.q, msg.g.x, msg.g.y, msg.g.z].every(isNum)) return;
      if (Math.hypot(msg.g.x - p.p[0], msg.g.z - p.p[2]) > 10) return;
      p.lastBuild = t;
      bcast(m, { t: 'build', owner: c.id, id: String(msg.id).slice(0, 40), piece: msg.piece, mat: ['wood', 'brick', 'metal'].includes(msg.mat) ? msg.mat : 'wood', g: msg.g }, c.id);
      break;
    }
    case 'piecehit': {
      const m = matches.get(c.matchId);
      if (m && isNum(msg.dmg)) bcast(m, { t: 'piecehit', id: String(msg.id).slice(0, 40), dmg: Math.min(600, msg.dmg) }, c.id);
      break;
    }
    case 'door': {
      const m = matches.get(c.matchId);
      if (m && Number.isInteger(msg.i) && msg.i >= 0 && msg.i < 30000) bcast(m, { t: 'door', id: c.id, i: msg.i, open: !!msg.open }, c.id);
      break;
    }
    // ---- shared loot: picked-up items, opened chests and dropped items show up on every player's map
    case 'loot': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      // a player who was just eliminated still sends the gear they drop (for 3 seconds)
      if (!p || (!p.alive && !(msg.a === 'drop' && t - (p.diedAt || 0) < 3000))) return;
      const n = typeof msg.n === 'string' ? msg.n.slice(0, 40) : null;
      if (msg.a === 'take' && n) {
        if (m.taken.has(n)) return send(c, { t: 'loot', a: 'deny', n, w: msg.w }); // someone else got it first
        m.taken.add(n);
        if (typeof msg.w === 'string' && WEAPONS[msg.w] && msg.w !== 'minigun' && !m.only && !m.hide) p.allowed.add(msg.w); // you can now use what you picked up
        if (Object.hasOwn(MASK, msg.k)) giveMask(m, p, n, msg.k);
        bcast(m, { t: 'loot', a: 'take', id: c.id, n }, c.id);
      } else if (msg.a === 'chest' && Number.isInteger(msg.i) && msg.i >= 0 && msg.i < 60000) {
        if (m.chests.has(msg.i)) return send(c, { t: 'loot', a: 'chestdeny', i: msg.i });
        m.chests.add(msg.i);
        bcast(m, { t: 'loot', a: 'chest', id: c.id, i: msg.i }, c.id);
      } else if (msg.a === 'drop' && n && ['weapon', 'health', 'shield', 'mats', 'ammo', 'gas', 'jetpack', 'mask', 'supermask'].includes(msg.k) && isVec(msg.p)) {
        if (Math.hypot(msg.p[0] - p.p[0], msg.p[2] - p.p[2]) > 12 && !(m.bossDead && t - m.bossDead.t < 8000 && Math.hypot(msg.p[0] - m.bossDead.p[0], msg.p[2] - m.bossDead.p[2]) < 25)) return; // drops land next to you or the chest you opened
        if (Object.hasOwn(MASK, msg.k)) { // the mask of somebody who was eliminated (what's left of it), or a fresh one from a chest
          if (p.alive ? msg.k !== 'mask' : !p.mask || p.mask.k !== msg.k) return; const left = p.alive ? MASK.mask : p.mask.left; m.masks.set(n, { k: msg.k, left }); msg.amt = left; if (!p.alive) p.mask = null;
        }
        bcast(m, {
          t: 'loot', a: 'drop', id: c.id, n, k: msg.k, p: msg.p,
          w: typeof msg.w === 'string' && WEAPONS[msg.w] ? msg.w : undefined,
          m: ['wood', 'brick', 'metal'].includes(msg.m) ? msg.m : undefined,
          am: typeof msg.am === 'string' ? msg.am.slice(0, 12) : undefined,
          amt: isNum(msg.amt) ? Math.max(0, Math.min(999, msg.amt)) : undefined,
          r: isNum(msg.r) ? Math.max(0, Math.min(999, msg.r)) : undefined,
        }, c.id);
      }
      break;
    }
    case 'fx': {
      // drank a giant potion
      const m = matches.get(c.matchId), p = m && m.players.get(c.id);
      if (p && p.alive && msg.k === 'big' && p.allowed.has('giant') && t - (p.fxT || 0) > 1500) { p.fxT = t; setFx(m, p, 'big', 12); }
      break;
    }
    case 'heal': {
      // medkits, potions, health / shield pickups: the game reports how much it healed
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || t - p.lastHeal < 250) return;
      p.lastHeal = t;
      const h = isNum(msg.h) ? Math.max(0, Math.min(100, msg.h)) : 0;
      const s = isNum(msg.s) ? Math.max(0, Math.min(100, msg.s)) : 0;
      p.hp = Math.min(p.maxHp, p.hp + h);
      p.sh = Math.min(p.maxSh, p.sh + s);
      break;
    }
    case 'proj': {
      // rockets, grenades, bolts: the others see them fly (damage comes from 'blast' / 'phit')
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || !WEAPONS[msg.w] || !p.allowed.has(msg.w) || !isVec(msg.o) || !isVec(msg.d)) return;
      if (!['rocket', 'grenade', 'bolt', 'nade'].includes(msg.k)) return;
      bcast(m, { t: 'proj', id: c.id, k: msg.k, w: msg.w, o: msg.o, d: msg.d, s: isNum(msg.s) ? Math.min(60, msg.s) : undefined }, c.id);
      break;
    }
    case 'blast': {
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      const w = WEAPONS[msg.w];
      if (!me || !w || !w.splash || !p_ok(me, msg.w) || me.jam > t || !isVec(msg.p) || t - me.lastBlast < 250) return;
      me.lastBlast = t;
      let R = w.splash * ((CHARS[me.skin] || {}).perk === 'grenadier' ? 1.2 : 1);
      for (const id of Array.isArray(msg.ids) ? msg.ids.slice(0, 32) : []) {
        const target = m.players.get(id);
        if (!target || !target.alive || friends(m, me, target)) continue;
        const d = Math.hypot(target.p[0] - msg.p[0], target.p[1] + 1 - msg.p[1], target.p[2] - msg.p[2]);
        if (d > R + 1.5) continue; // a little slack for movement
        let dmg = Math.round(w.damage * (1 - 0.6 * Math.min(1, d / R)) * (target === me ? 0.5 : 1) * me.mul);
        if (target.jugg && target !== me) dmg = msg.w === 'rocket' ? (target.maxHp + target.maxSh) / 2 : dmg * 0.3; // two rockets kill a juggernaut
        if (target.perk === 'iron') dmg *= 0.5; // takes half damage from explosions
        if (dmg > 0) applyDamage(m, target, dmg, target === me ? null : me);
      }
      break;
    }
    case 'phit': {
      // a projectile's direct hit (crossbow bolt)
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      const w = WEAPONS[msg.w];
      const target = m && m.players.get(msg.id);
      if (!me || !w || !p_ok(me, msg.w) || !target || !target.alive || target === me || me.jam > t || friends(m, me, target)) return;
      if (t - me.lastPhit < (1000 / (w.fireRate || 1)) * 0.8) return;
      if (Math.hypot(target.p[0] - me.p[0], target.p[2] - me.p[2]) > (w.range || 80) + 5) return;
      me.lastPhit = t;
      const sharp = (CHARS[me.skin] || {}).perk === 'sharp' ? 1.25 : 1;
      let dmg = Math.round(w.damage * (msg.head ? (w.headMult || 1) * sharp : 1) * me.mul);
      if (target.jugg) dmg = juggAbsorb(m, target, msg.z, dmg);
      if (dmg > 0) applyDamage(m, target, dmg, me);
      break;
    }
    case 'carhit': {
      // run over by a car: the driver's game reports it; the server checks they're driving and close
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      const target = m && m.players.get(msg.id);
      if (!me || !me.alive || me.v < 0 || !target || !target.alive || target === me || friends(m, me, target) || !isNum(msg.s)) return;
      if (Math.hypot(target.p[0] - me.p[0], target.p[2] - me.p[2]) > 5) return;
      if (t - (me.carHits.get(target.id) || 0) < 700) return;
      me.carHits.set(target.id, t);
      const dmg = m.rule === 'road' ? Math.round(Math.max(0, Math.min(32, msg.s)) * 16) : Math.min(90, Math.round(Math.max(0, Math.min(32, msg.s)) * 3.2)); // (Road Rage: a car is the weapon)
      if (dmg > 0) {
        // thrown along the car's path and off to the side they were on
        const s = Math.min(32, Math.abs(msg.s)), rx = target.p[0] - me.p[0], rz = target.p[2] - me.p[2], rl = Math.hypot(rx, rz) || 1;
        const sg = me.vs < 0 ? -1 : 1;
        send(clients.get(target.bot ? target.host : target.id), { t: 'bump', id: target.bot ? target.id : undefined, dx: (rx / rl) * 0.6 + Math.sin(me.vy) * 0.5 * sg, dz: (rz / rl) * 0.6 + Math.cos(me.vy) * 0.5 * sg, s });
        applyDamage(m, target, dmg, me);
      }
      break;
    }
    case 'park': {
      // got out of a car: the others put it in exactly the same spot
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || p.v < 0 || p.v !== msg.i || ![msg.x, msg.z, msg.yaw].every(isNum) || Math.hypot(msg.x - p.p[0], msg.z - p.p[2]) > 6) return;
      p.v = -1;
      bcast(m, { t: 'park', id: c.id, i: msg.i, x: msg.x, z: msg.z, yaw: msg.yaw, f: isNum(msg.f) ? Math.max(0, Math.min(1, msg.f)) : undefined, d: msg.d === 1 || msg.d === -1 ? msg.d : 0, s: isNum(msg.s) ? Math.max(-10, Math.min(30, msg.s)) : 0 }, c.id);
      break;
    }
    case 'settle': {
      // a car or bike they left while it was still moving has come to rest
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !Number.isInteger(msg.i) || p.lastV !== msg.i || t - p.lastVT > 15000 || ![msg.x, msg.z, msg.yaw].every(isNum) || Math.hypot(msg.x - p.p[0], msg.z - p.p[2]) > 90) return;
      if ([...m.players.values()].some((q) => q.alive && q.v === msg.i)) return; // somebody else is on it already
      p.lastV = -1;
      bcast(m, { t: 'park', id: c.id, i: msg.i, x: msg.x, z: msg.z, yaw: msg.yaw, f: isNum(msg.f) ? Math.max(0, Math.min(1, msg.f)) : undefined, d: msg.d === 1 || msg.d === -1 ? msg.d : 0, s: 0 }, c.id);
      break;
    }
    case 'cdmg': {
      // a car's tyre popped, a window broke, or it took damage: the same on every screen
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !Number.isInteger(msg.i) || msg.i < 0 || msg.i > 4999 || m.wrecks.has(msg.i) || !['t', 'g', 'b'].includes(msg.k) || !Number.isInteger(msg.n) || msg.n < 0 || msg.n > 5) return;
      bcast(m, { t: 'cdmg', id: c.id, i: msg.i, k: msg.k, n: msg.n, d: isNum(msg.d) ? Math.max(0, Math.min(400, msg.d)) : 1 }, c.id);
      break;
    }
    case 'prop': {
      // a tree, lamp post, fence... knocked down
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !Number.isInteger(msg.b) || msg.b < 0 || msg.b > 999 || !Number.isInteger(msg.k) || msg.k < 0 || msg.k > 9999) return;
      bcast(m, { t: 'prop', id: c.id, b: msg.b, k: msg.k }, c.id);
      break;
    }
    case 'wreck': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !Number.isInteger(msg.i) || msg.i < 0 || msg.i > 4999 || m.wrecks.has(msg.i)) return;
      m.wrecks.add(msg.i);
      for (const q of m.players.values()) { if (q.v === msg.i) q.v = -1; if (q.sv === msg.i) q.sv = -1; }
      bcast(m, { t: 'wreck', id: c.id, i: msg.i }, c.id);
      break;
    }
    case 'vault': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || !Number.isInteger(msg.i) || msg.i < 0 || msg.i > 9999 || m.vaults.has(msg.i)) return;
      m.vaults.add(msg.i);
      bcast(m, { t: 'vault', id: c.id, i: msg.i }, c.id);
      break;
    }
    case 'jugg': {
      // suited up in a vault: 250 health, 250 shield, armour zones, the minigun
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || p.jugg || !Number.isInteger(msg.r) || msg.r < 0 || msg.r > 9999 || m.racks.has(msg.r)) return;
      m.racks.add(msg.r);
      p.before = p.allowed;
      untie(m, p); p.jugg = { visor: JUGG_VISOR, zones: { ...JUGG_ZONES }, air: JUGG_AIR }; // (the helmet has its own gas mask)
      p.maxHp = 250; p.maxSh = 250; p.hp = 250; p.sh = 250; p.armor = 0;
      p.allowed = new Set(['minigun', 'pickaxe']);
      p.w = 'minigun';
      bcast(m, { t: 'jugg', id: c.id, r: msg.r }, c.id);
      break;
    }
    // ---- zombies: each player's game runs the ones around that player; the server passes them on and does the harm
    case 'zs': {
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      if (!me || !Array.isArray(msg.l) || t - (me.lastZ || 0) < 60) return;
      me.lastZ = t;
      const l = msg.l.slice(0, m.mode === 'surv' ? 26 : 8).filter((z) => Array.isArray(z) && typeof z[0] === 'string' && z[0].startsWith(c.id + '~') && z[0].length < 24 && [z[1], z[2], z[3], z[4]].every(isNum) && ['roam', 'chase', 'swipe', 'grab', 'stun', 'dead'].includes(z[5]) && Math.hypot(z[1] - me.p[0], z[3] - me.p[2]) < 160)
        .map((z) => [z[0], z[1], z[2], z[3], z[4], z[5], isNum(z[6]) ? z[6] : 0]);
      me.zs = new Map(l.filter((z) => z[5] !== 'dead').map((z) => [z[0], z]));
      tellZombies(m, me, l);
      break;
    }
    case 'zclaw': case 'zgrab': {
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      const target = m && m.players.get(msg.id);
      // (survival: whoever is being held reports the bite, also of a zombie another player's game runs)
      const own = msg.bite && m && m.mode === 'surv' && msg.id === c.id && typeof msg.z === 'string' ? m.players.get(msg.z.split('~')[0]) : me;
      const z = own && own.zs && own.zs.get(msg.z);
      if (!z || !target || !target.alive || target.turn || t - (me.lastClaw || 0) < 150) return;
      if (Math.hypot(z[1] - target.p[0], z[3] - target.p[2]) > 4.5) return;
      me.lastClaw = t;
      if (msg.t === 'zclaw') applyDamage(m, target, msg.bite && m.mode === 'surv' ? 40 : m.mode === 'surv' ? Math.min(24, 9 + m.wave) : 12, null, 'claw');
      else if (target !== me) send(clients.get(target.id), { t: 'zgrab', z: msg.z });
      break;
    }
    case 'zhit': case 'zfree': {
      // shot at (or pushed away) a zombie that another player's game runs: that game hears about it
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      if (!me || typeof msg.z !== 'string') return;
      const owner = m.players.get(msg.z.split('~')[0]);
      if (!owner || owner === me) return;
      if (msg.t === 'zfree') send(clients.get(owner.id), { t: 'zfree', z: msg.z });
      else if (me.alive && isNum(msg.dmg)) send(clients.get(owner.id), { t: 'zhit', id: c.id, z: msg.z, dmg: Math.max(0, Math.min(400, msg.dmg)), x: msg.x ? 1 : 0, d: Array.isArray(msg.d) && msg.d.length === 2 && msg.d.every(isNum) ? msg.d : undefined });
      break;
    }
    case 'zk': {
      const m = matches.get(c.matchId);
      if (m && m.players.has(c.id) && m.players.has(msg.id) && msg.id !== c.id) send(clients.get(msg.id), { t: 'zk', h: msg.h ? 1 : 0 });
      break;
    }
    case 'zbitten': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || p.turn || p.jugg || m.M) return;
      p.turn = t + 5600;
      p.v = -1; untie(m, p);
      bcast(m, { t: 'turn', id: c.id }, c.id);
      break;
    }
    case 'fall': {
      // fall damage is reported by the client; cap it and rate-limit it
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || p.turn || m.pg || !isNum(msg.dmg) || t - (p.lastFall || 0) < 400) return;
      p.lastFall = t;
      p.lastHurt = t;
      p.hp -= Math.max(0, Math.min(p.maxHp * 1.5, msg.dmg)); // (the game sends a share of max health: 50% from a roof)
      bcast(m, { t: 'hit', target: p.id, by: null, hp: Math.max(0, Math.round(p.hp)), sh: Math.round(p.sh), dmg: msg.dmg });
      const K = p.kicked && t - p.kicked.t < 5000 ? m.players.get(p.kicked.by) : null; // (thrown out of a moving car: that's on whoever did it)
      if (p.hp <= 0) killPlayer(m, p, K, 'fall');
      break;
    }
    case 'leave':
      leaveMatch(c);
      break;
  }
}

// ------------------------------------------------------------------ connections (real ones, or the game itself when there's no internet)
function connect(ws) {
  const c = { id: 'p' + nextId++, ws, state: 'lobby', name: '', skin: 'kade', weapon: 'pistol', matchId: null, windowStart: now(), count: 0, alive: true, lost: 0 };
  if (HOLD) { c.key = cfg.secret(); c.log = []; c.said = 0; }
  clients.set(c.id, c);
  return c;
}
/** The line is gone. In a match their place is kept for a while: perhaps they only went through a tunnel, or answered a message. */
function drop(c) {
  const m = c.state === 'match' && matches.get(c.matchId), p = m && m.players.get(c.id);
  if (!HOLD || !p || p.gone || m.over) return disconnect(c);
  if (!c.lost) { c.lost = now(); bcast(m, { t: 'away', id: c.id, on: 1 }, c.id); tellVoices(m); }
}
/** …and here they are again, on a new line: everything they missed, in order. */
function comeOnline(c, back) {
  const o = typeof back.id === 'string' ? clients.get(back.id) : null, n = Number.isInteger(back.n) ? back.n : -1;
  if (!o || o === c || typeof back.key !== 'string' || o.key !== back.key || !o.matchId || (o.log.length ? o.log[0].n > n + 1 : o.said !== n)) return false;
  const was = o.ws, t = now(); clients.delete(c.id); c.became = o; o.ws = c.ws; o.alive = true; const away = o.lost; o.lost = 0; if (was && was !== o.ws && was.terminate) try { was.terminate(); } catch { /* it's gone already */ }
  o.ws.send(JSON.stringify({ t: 'welcome', id: o.id, key: o.key, back: 1 }));
  o.zs = null; for (const l of o.log) if (l.n > n) o.ws.send(l.j.slice(0, -1) + ',"q":' + l.n + ',"late":' + ((t - l.t) / 1000).toFixed(1) + '}');
  o.ws.send('{"t":"caught"}');
  const m = matches.get(o.matchId); if (m && away) { bcast(m, { t: 'away', id: o.id, on: 0 }, o.id); tellVoices(m); }
  return true;
}
function disconnect(c) {
  if (c.state === 'match') leaveMatch(c);
  leaveLines(c.id);
  clients.delete(c.id);
  leaveParty(c); leaveRoom(c);
  queueNews();
}
return {
  clients, matches, connect, disconnect, drop, message: onMessage,
  waiting: () => Object.values(lines).reduce((n, L) => n + heads(L), 0),
  /** 15 times a second. k, of: only every so many-th match, so a full server does its work evenly and not all at once */
  tick(k = 0, of = 1) { const t = now(); if (stir) { stir = false; updateQueue(); if (t - told > 300) broadcastQueue(); else stir = true; } for (const m of [...matches.values()]) { if (of > 1 && m.no % of !== k) continue; const dt = Math.min(0.5, (t - m.at) / 1000); m.at = t; try { tickMatch(m, dt); } catch (e) { if (!cfg.oops) throw e; cfg.oops(e, 'match ' + m.mode); } } }, // (trouble in one match doesn't stop the others)
  /** once a second */
  second() { for (const c of [...clients.values()]) if (c.lost && now() - c.lost > HOLD) disconnect(c); updateQueue(); broadcastQueue(); },
};
}
//#core-end

// ------------------------------------------------------------------ boot
const http = require('http');
const { WebSocketServer } = require('ws');
const num = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : Number(process.env[k]));
const PORT = num('PORT', 8080);
// ---- one processor core can only do so much, so on a bigger machine several of these run side by side: a doorman (this program), which
// hands out the connections and keeps the ranks and the workshop, and one copy per core in which the matches are played.
// Render says how many cores there are. Elsewhere: WORKERS=4 (or WORKERS=auto for all of them). With one core everything stays in one program.
const fs = require('fs'), CORES = (() => { const l = [Number(process.env.RENDER_CPU_COUNT)]; try { const [q, per] = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(' '); l.push(Number(q) / Number(per)); } catch { /* not in a container */ } const k = l.filter((v) => v > 0); return k.length ? Math.min(...k) : 0; })();
const WORKER = process.send && process.env.FS_WORKER !== undefined ? Number(process.env.FS_WORKER) : -1;
const COPIES = Math.max(1, Math.min(8, process.env.WORKERS === 'auto' ? require('os').cpus().length : num('WORKERS', Math.floor(CORES + 0.01) || 1))), DOOR = WORKER < 0 && COPIES > 1;
// Several servers: the game has their addresses in order (game.config.json), and each one says which it is: SERVER_NO=0, SERVER_NO=1 ...
const FIRST = num('SERVER_NO', 0) * 8, PLACE = WORKER >= 0 || process.env.SERVER_NO !== undefined ? FIRST + Math.max(0, WORKER) : undefined, SHARE = Math.min(1, (CORES || COPIES) / COPIES) || 1;
const FILL = num('BOTS', 20); // BOTS=0 switches the bots off
// Ranks are signed with this, so nobody can write their own points. Set RANK_KEY on Render to a long word of your own and never change it.
const RANK_KEY = process.env.RANK_KEY || 'fightersoul-ranks-1', ranks = new Map(), shop = new Map(), gone = new Set(); let saveT = null;
// Where the workshop and the ranks are kept, so a restart doesn't lose them: a file on a disk (DATA_FILE), or a secret gist in your
// own GitHub account (GIST_TOKEN: a token that may only touch gists). With neither they live in memory until the next restart.
const GIST = process.env.GIST_TOKEN, FILE = process.env.DATA_FILE, API = process.env.GIST_API || 'https://api.github.com', NAME = 'fightersoul-data.json';
let store = GIST || FILE ? 'starting' : 'memory', gistId = null, dirty = false, saving = false, lastSave = 0;
const pack = () => JSON.stringify({ v: 1, gone: [...gone].slice(-2000), shop: [...shop.values()].map((e) => ({ ...e, L: [...e.L], F: [...e.F], R: [...e.R], D: [...e.D] })), ranks: [...ranks] });
function unpack(s) {
  const q = JSON.parse(s); for (const id of q.gone || []) gone.add(id);
  for (const e of q.shop || []) { const now_ = shop.get(e.id); if (now_) { for (const k of ['L', 'F', 'R', 'D']) for (const p of e[k] || []) now_[k].add(p); } else if (!gone.has(e.id)) shop.set(e.id, { ...e, L: new Set(e.L), F: new Set(e.F), R: new Set(e.R), D: new Set(e.D) }); }
  for (const [k, r] of q.ranks || []) if (!ranks.has(k)) ranks.set(k, r);
}
const github = async (path, o = {}) => { const r = await fetch(path.startsWith('http') ? path : API + path, { ...o, signal: AbortSignal.timeout(20000), headers: { authorization: 'Bearer ' + GIST, accept: 'application/vnd.github+json', 'user-agent': 'FighterSoul', 'content-type': 'application/json' } }); if (!r.ok) throw new Error('GitHub says ' + r.status); return r; };
async function loadData() {
  try {
    if (FILE) { try { unpack(require('fs').readFileSync(FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    else if (GIST) {
      for (let p = 1; p <= 10 && !gistId; p++) { const l = await (await github('/gists?per_page=100&page=' + p)).json(); const g = l.find((q) => q.files && q.files[NAME]); if (g) gistId = g.id; if (l.length < 100) break; }
      if (!gistId) gistId = (await (await github('/gists', { method: 'POST', body: JSON.stringify({ description: 'FighterSoul: workshop maps and ranks (written by the game server, do not edit)', public: false, files: { [NAME]: { content: pack() } } }) })).json()).id;
      else { const f = (await (await github('/gists/' + gistId)).json()).files[NAME]; unpack(f.truncated ? await (await github(f.raw_url)).text() : f.content); }
    } else return;
    if (GIST && store === 'starting') { lastSave = Date.now() + 60000; setTimeout(async () => { try { const f = (await (await github('/gists/' + gistId)).json()).files[NAME]; unpack(f.truncated ? await (await github(f.raw_url)).text() : f.content); } catch {} }, 90000); } // (during an update the old server saves for the last time a moment after this one has read the list)
    store = 'saved'; if (DOOR) tellAll({ ranks: [...ranks] }); console.log(`[data] ${shop.size} maps, ${ranks.size} ranks`);
  } catch (e) { store = 'error'; console.log('[data] could not load: ' + e.message + '. Trying again'); setTimeout(loadData, 30000); }
}
/** Never before everything has been read: that would write an empty list over the real one. */
async function saveData(force) {
  if (!dirty || saving || !gistId && !FILE || !['saved', 'retry'].includes(store) || (!force && Date.now() - lastSave < (FILE ? 5000 : 60000))) return;
  saving = true; dirty = false; lastSave = Date.now();
  try { if (FILE) { const fs = require('fs'); fs.writeFileSync(FILE + '.new', pack()); fs.renameSync(FILE + '.new', FILE); } else await github('/gists/' + gistId, { method: 'PATCH', body: JSON.stringify({ files: { [NAME]: { content: pack() } } }) }); store = 'saved'; }
  catch (e) { dirty = true; store = 'retry'; console.log('[data] could not save: ' + e.message); }
  saving = false;
}
if (WORKER < 0) setInterval(() => saveData(false), 5000);
// Render says goodbye before it stops the server: save first
if (WORKER >= 0) for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => {}); // (the doorman says when)
else for (const s of ['SIGTERM', 'SIGINT']) process.on(s, async () => { leaving = true; for (let i = 0; i < 40 && saving; i++) await new Promise((r) => setTimeout(r, 250)); await saveData(true); process.exit(0); });
/** Something went wrong: say so in the log (not ten thousand times), and carry on. */
const said = new Map(); function oops(e, where) { const k = String((e && e.stack) || e).split('\n').slice(0, 2).join(' '), n = (said.get(k) || 0) + 1; if (said.size > 200) said.clear(); said.set(k, n); if (n < 4 || n % 1000 === 0) console.error(`[error] ${where}: ${(e && e.stack) || e}${n > 1 ? ` (${n} times)` : ''}`); }
/** A small packet, straight onto the line in one piece (the library writes its head and its body separately, which costs twice). */
function wire(ws, w) {
  const n = w.n, s = ws._socket; w.n = 0; if (!s || s.destroyed || ws.readyState !== 1) return;
  const h = n < 126 ? 2 : 4, b = Buffer.allocUnsafe(h + n); b[0] = 0x82; if (h === 2) b[1] = n; else { b[1] = 126; b.writeUInt16BE(n, 2); } b.set(w.b.subarray(0, n), h); s.write(b);
}
const bans = new Map(); let total = null; const up = (m) => { try { process.send(m); } catch { /* the doorman is gone: so are we, in a moment */ } };
const game = createGame(require('./weapons.json'), require('./characters.json'), {
  DISASTERS: process.env.DISASTERS !== '0', DIS_T: num('DIS_T', undefined), shop, gone, saveShop: () => { dirty = true; }, block: new Set((process.env.BLOCK_MAPS || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean)), DIS_KIND: process.env.DIS_KIND, PREP: num('PREP', undefined), SEASON: process.env.SEASON || undefined, ranks,
  place: PLACE, bans, online: WORKER >= 0 ? () => total ?? clients.size : undefined,
  relay: WORKER >= 0 ? (c, m) => up({ ask: c.id, n: c.name, p: c.pid, m }) : undefined, saveBan: WORKER >= 0 ? (pid, t) => up({ ban: [pid, t] }) : undefined, rankNews: WORKER >= 0 ? (pid, r) => up({ rank: [pid, r] }) : undefined,
  wire, stuck: (ws) => ws._socket && ws._socket.writableLength > 60000, hold: DOOR ? 0 : num('HOLD', 45), secret: () => require('crypto').randomBytes(12).toString('hex'), oops,
  sign: (s) => require('crypto').createHmac('sha256', RANK_KEY).update(s).digest('hex').slice(0, 24),
  saveRanks: (pid, r) => { if (WORKER >= 0) return up({ rank: [pid, r], save: 1 }); dirty = true; if (process.env.RANK_FILE && !saveT) saveT = setTimeout(() => { saveT = null; try { require('fs').writeFileSync(process.env.RANK_FILE, JSON.stringify([...ranks])); } catch {} }, 5000); },
  FILL, MODE_BOTS: FILL > 0, MIN_PLAYERS: FILL ? 1 : num('MIN_PLAYERS', 2), MAX_PLAYERS: num('MAX_PLAYERS', 100), COUNTDOWN: num('COUNTDOWN', FILL ? 15 : 10), TEAM_WAIT: num('TEAM_WAIT', 40), BOSS: process.env.BOSS !== '0', BOSS_T: num('BOSS_T', undefined), log: (...a) => console.log(...a),
});
const { clients, matches } = game;
if (process.env.RANK_FILE && WORKER < 0) try { for (const [k, r] of JSON.parse(fs.readFileSync(process.env.RANK_FILE, 'utf8'))) ranks.set(k, r); } catch {}
process.on('uncaughtException', (e) => oops(e, 'server')); process.on('unhandledRejection', (e) => oops(e, 'server')); // (a mistake somewhere must never end everybody's match)
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const LIMIT = num('MAX_ONLINE', 0); // 0: as many as the machine can take (it notices by itself when it is getting too much)

// ---- how busy this program is: 1 = everything it may use. Too busy: whoever is playing goes on playing, new people wait at the door
// It learns what one player costs while playing, and counts everybody who is inside already, also those still waiting for their match.
const load = { busy: 0, late: 0, sum: 0, n: 0, play: 0, cost: 0.0006 / SHARE }; let cpu0 = process.cpuUsage(), at0 = process.hrtime.bigint(), due = 0;
function measure() { const u = process.cpuUsage(cpu0), t = process.hrtime.bigint(), s = Number(t - at0) / 1e9; cpu0 = process.cpuUsage(); at0 = t; load.busy += (Math.min(1.5, (u.user + u.system) / 1e6 / s / SHARE) - load.busy) * 0.3; load.late += (load.sum / (load.n || 1) - load.late) * 0.3; load.sum = load.n = 0;
  let k = 0; for (const c of clients.values()) if (c.state === 'match') k++; if (k >= 40 && Math.abs(k - load.play) < k * 0.1 && load.busy > 0.05 && load.busy < 0.9) load.cost += (Math.max(load.busy / k, 0.0002 / SHARE) - load.cost) * 0.1; load.play = k; }
const tired = (q, n) => n >= 20 && (Math.max(q.busy, q.play * q.cost) + Math.max(0, n - q.play) * q.cost > 0.85 || q.late > 8); // (late: how much longer than planned one beat takes on average, in thousandths of a second. 17 is planned)
/** Who is let in: a new player, or somebody who comes back to a match (always). */
const comesBack = (url) => /[?&][bm]=1/.test(url || ''); // (m: only looking at maps or ranks, which is hardly any work)
const query = (url, k) => { const m = new RegExp('[?&]' + k + '=(\\d{1,3})(&|$)').exec(url || ''); return m ? Number(m[1]) : null; };
/** No room: said in a way the game understands, and then the line is closed. The game tries the next server, or waits a little. */
function sorry(ws) { try { ws.send('{"t":"full"}'); ws.close(4001, 'full'); } catch { /* gone already */ } }

/** Somebody is here: everything they say goes to the match engine. */
function welcome(ws) {
  let c = game.connect(ws); const who = () => { if (c.became) c = c.became; return c; }; // (somebody whose line was gone carries on as who they were)
  const safe = (what, f) => { try { f(); } catch (e) { oops(e, what); } };
  ws.on('message', (data) => safe('message ' + String(data).slice(0, 60), () => game.message(who(), data.toString())));
  ws.on('close', () => safe('goodbye', () => { if (who().ws === ws) game.drop(c); }));
  ws.on('error', () => {}); // (nonsense, or far too long: that line is closed, everybody else plays on)
  ws.on('pong', () => { who().alive = true; });
}
/** The heartbeat of the matches: 15 times a second each, but not all of them at the same moment. */
function beat() {
  let k = 0; due = performance.now(); setInterval(() => { const t = performance.now(); load.sum += Math.max(0, t - due - 17.5); load.n++; due = t; game.tick(k = (k + 1) % 4, 4); }, 1000 / 60);
  setInterval(() => { try { game.second(); } catch (e) { oops(e, 'second'); } measure(); }, 1000);
  setInterval(() => { for (const c of clients.values()) { if (c.lost) continue; if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; try { c.ws.ping(); } catch {} } }, 15000); // drop dead connections
}

// ---- the doorman: which copy takes whom, and what all of them have in common
const staff = [], asks = new Map(), tellAll = (m, not) => { for (const w of staff) if (w && w.ok && w !== not) w.p.send(m, () => {}); };
function hire(i) {
  const w = (staff[i] = { i, ok: false, n: 0, m: 0, q: 0, busy: 0, late: 0, came: 0, play: 0, cost: 0.0006 / SHARE, p: require('child_process').fork(__filename, [], { env: { ...process.env, FS_WORKER: String(i), WORKERS: String(COPIES) } }) });
  w.p.on('message', (m) => {
    if (m.ready) { w.ok = true; w.p.send({ ranks: [...ranks], bans: [...bans] }); console.log(`[copy ${i}] ready`); }
    else if (m.load) { Object.assign(w, m.load); w.came = 0; }
    else if (m.rank) { ranks.set(m.rank[0], m.rank[1]); if (m.save) dirty = true; tellAll({ rank: m.rank }, w); }
    else if (m.ban) { bans.set(m.ban[0], m.ban[1]); tellAll({ ban: m.ban }, w); }
    else if (m.ask) { // the workshop and the map codes: one place for everybody
      const k = i + ':' + m.ask; let c = asks.get(k); if (!c) { c = game.connect({ readyState: 1, send: (j) => { if (w.ok) w.p.send({ to: m.ask, j: String(j) }, () => {}); }, ping() {}, terminate() {} }); asks.set(k, c); } c.name = m.n; c.pid = m.p; c.heard = Date.now();
      try { game.message(c, JSON.stringify(m.m)); } catch (e) { oops(e, 'workshop'); }
    }
  });
  w.p.on('exit', (code) => { w.ok = false; if (leaving) return; console.log(`[copy ${i}] stopped (${code}): starting it again`); for (const [k, c] of asks) if (k.startsWith(i + ':')) { game.disconnect(c); asks.delete(k); } setTimeout(() => hire(i), 500); });
  w.p.on('error', (e) => oops(e, 'copy ' + i));
}
let leaving = false;
/** People should meet, so one copy fills up first, then the next; when all have plenty, the emptiest. */
function pick(url) {
  const s = query(url, 's'), own = s === null ? null : staff[s - FIRST]; if (own) return own.ok ? own : comesBack(url) ? null : undefined;
  const back = comesBack(url), l = staff.filter((w) => w.ok && (back || !tired(w, w.n + w.came))); if (!back && LIMIT && staff.reduce((n, w) => n + w.n + w.came, 0) >= LIMIT) return null;
  return l.find((w) => w.busy < 0.5 && w.came < 150 && w.n + w.came < 700) || l.sort((a, b) => a.busy + (a.n + a.came) / 2000 - b.busy - (b.n + b.came) / 2000)[0] || null;
}

const facts = () => { const c = DOOR ? staff.filter((w) => w.ok) : [{ n: clients.size, m: matches.size, q: game.waiting(), ...load, n: clients.size }], sum = (k) => c.reduce((n, w) => n + w[k], 0); return { online: sum('n'), matches: sum('m'), queue: sum('q'), copies: c.length, busy: c.map((w) => Math.round(w.busy * 100) + '%'), late: c.map((w) => Math.round(w.late)), full: !c.some((w) => !tired(w, w.n)) }; };
const server = http.createServer((req, res) => {
  if (/^\/(health)?(\?|$)/.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, game: 'FighterSoul', version: VERSION, teams: true, rooms: true, data: store, workshop: shop.size, rankKey: !!process.env.RANK_KEY, bots: FILL, ...facts(), place: PLACE }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  if (!DOOR) return wss.handleUpgrade(req, socket, head, (ws) => { if (!comesBack(req.url) && query(req.url, 's') === null && (tired(load, clients.size) || (LIMIT && clients.size >= LIMIT))) { ws.on('error', () => {}); return sorry(ws); } welcome(ws); });
  const go = (n) => {
    if (socket.destroyed) return; if (!staff.some((w) => w && w.ok)) { if (n > 60) return socket.destroy(); setTimeout(() => go(n + 1), 250); return; } // (just started)
    let w = pick(req.url); if (w === undefined) w = pick(''); if (!w) return wss.handleUpgrade(req, socket, head, (ws) => { ws.on('error', () => {}); sorry(ws); });
    // from here on the copy listens, not the doorman: otherwise the first thing the player says can end up here, where nobody hears it
    const h = socket._handle; if (!h) return; h.reading = false; h.readStop();
    w.came++; w.p.send({ sock: { url: req.url, method: req.method, headers: req.headers }, head: head.toString('base64') }, socket, {}, (e) => { if (e) socket.destroy(); });
  };
  go(0);
});

if (WORKER >= 0) {
  // one of several: connections come from the doorman
  process.on('message', (m, socket) => {
    if (m.sock) { if (!socket) return; socket.on('error', () => {}); try { wss.handleUpgrade(m.sock, socket, Buffer.from(m.head, 'base64'), welcome); } catch (e) { oops(e, 'door'); socket.destroy(); } }
    else if (m.to) { const c = clients.get(m.to); if (c && c.ws && c.ws.readyState === 1) c.ws.send(m.j); }
    else if (m.rank) ranks.set(m.rank[0], m.rank[1]); else if (m.ban) bans.set(m.ban[0], m.ban[1]); else if (m.tot !== undefined) total = m.tot;
    if (m.ranks) for (const [k, r] of m.ranks) ranks.set(k, r); if (m.bans) for (const [k, r] of m.bans) bans.set(k, r);
  });
  process.on('disconnect', () => process.exit(0));
  setInterval(() => up({ load: { n: clients.size, m: matches.size, q: game.waiting(), busy: load.busy, late: load.late, play: load.play, cost: load.cost } }), 1000);
  beat(); up({ ready: 1 });
} else {
  server.on('error', (e) => { console.error('[error] could not start: ' + e.message); process.exit(1); });
  server.listen(PORT, () => console.log(`FighterSoul server listening on :${PORT}${DOOR ? `, ${COPIES} copies` : ''}`));
  if (DOOR) {
    for (let i = 0; i < COPIES; i++) hire(i);
    setInterval(() => { tellAll({ tot: facts().online }); game.second(); for (const [k, c] of asks) if (Date.now() - c.heard > 10 * 60e3) { game.disconnect(c); asks.delete(k); } }, 1000);
  } else beat();
}

if (WORKER < 0) loadData();

module.exports = { server };
