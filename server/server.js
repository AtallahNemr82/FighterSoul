// FighterSoul online battle server
// Plain Node.js + WebSocket. Server owns health, damage, kills and the storm,
// and validates every shot so players can't simply send "I killed everyone".
'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');
const WEAPONS = require('./weapons.json');
const CHARS = require('./characters.json');

const PORT = Number(process.env.PORT || 8080);
const MIN_PLAYERS = Number(process.env.MIN_PLAYERS || 2);
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 100);
const COUNTDOWN = Number(process.env.COUNTDOWN || 10); // seconds after MIN_PLAYERS join
const TICK_HZ = 15;
const BIOMES = ['meadow', 'autumn', 'desert', 'jungle', 'snow', 'dusk', 'rain', 'volcano', 'night', 'neon'];
const SKINS = Object.keys(require('./characters.json')); // every character (incl. Season 2 battle pass ones)
const HEX = /^#[0-9a-fA-F]{6}$/;
const cleanLook = (l) => (l && HEX.test(l.outfit) && HEX.test(l.glow) && ['core', 'tactical', 'none', 'katana', 'jetpack', 'holo', 'wings', 'drone'].includes(l.pack) ? { outfit: l.outfit, glow: l.glow, pack: l.pack } : undefined);

let nextId = 1;
const clients = new Map(); // id -> client
let queue = []; // client ids
let countdownAt = null; // ms timestamp when queued match will start
const matches = new Map();

// ------------------------------------------------------------------ helpers
const now = () => Date.now();
const send = (c, msg) => {
  if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(msg));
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
function broadcastQueue() {
  const countdown = countdownAt ? Math.max(0, Math.ceil((countdownAt - now()) / 1000)) : undefined;
  for (const id of queue) send(clients.get(id), { t: 'queue', count: queue.length, needed: MIN_PLAYERS, countdown });
}

function updateQueue() {
  queue = queue.filter((id) => clients.has(id) && clients.get(id).state === 'queue');
  if (queue.length >= MAX_PLAYERS) return startMatch(queue.splice(0, MAX_PLAYERS));
  if (queue.length >= MIN_PLAYERS) {
    if (!countdownAt) countdownAt = now() + COUNTDOWN * 1000;
    if (now() >= countdownAt) {
      countdownAt = null;
      return startMatch(queue.splice(0, MAX_PLAYERS));
    }
  } else countdownAt = null;
}

function startMatch(ids) {
  const id = 'm' + nextId++;
  const n = ids.length;
  // half-width in metres, in whole 100 m map blocks: 2 players = 800 m across, 24+ players = 1.8 km (20 x the old area)
  const mapSize = Math.min(900, 50 * Math.round((4.47 * (80 + n * 5)) / 50));
  // where people start: a ring that grows with the lobby, so two friends can find each other on a map this big
  const ring = Math.min(mapSize * 0.7, 42 + 10 * n);
  const room = Math.max(0, mapSize - ring - 40);
  const mid = [(Math.random() * 2 - 1) * room, (Math.random() * 2 - 1) * room];
  const seed = Math.floor(Math.random() * 1e9);
  const players = new Map();
  const startAngle = Math.random() * Math.PI * 2;
  ids.forEach((cid, i) => {
    const c = clients.get(cid);
    const a = startAngle + (i / n) * Math.PI * 2;
    const r = n > 12 ? ring * Math.sqrt(0.08 + 0.92 * ((i * 0.618034) % 1)) : ring; // big lobbies fill the circle, small ones stand round it
    const p = [mid[0] + Math.sin(a) * r, 0, mid[1] + Math.cos(a) * r];
    c.state = 'match';
    c.matchId = id;
    players.set(cid, {
      id: cid, name: c.name, skin: c.skin, look: c.look, nameFx: c.nameFx, banner: c.banner, p, yaw: a + Math.PI, pitch: 0, w: c.weapon,
      hp: (CHARS[c.skin] || CHARS.kade).hp, sh: (CHARS[c.skin] || CHARS.kade).perk === 'shield' ? 100 : 50, alive: true, perk: (CHARS[c.skin] || CHARS.kade).perk, lastHurt: 0, kills: 0, place: 0,
      allowed: new Set([c.weapon, (CHARS[c.skin] || CHARS.kade).weapon, 'shotgun', 'rifle', 'pistol', 'pickaxe'].filter((w) => WEAPONS[w] && w !== 'minigun' && ['hitscan', 'laser', 'melee'].includes(WEAPONS[w].type)).concat((CHARS[c.skin] || CHARS.kade).perk === 'grenadier' ? ['frag'] : [])), // the minigun comes only with the Juggernaut suit
      maxHp: (CHARS[c.skin] || CHARS.kade).hp, maxSh: 100, jugg: null, v: -1, vy: 0, vs: 0, carHits: new Map(), lastHeal: 0, lastBlast: 0, lastPhit: 0,
      armor: (CHARS[c.skin] || CHARS.kade).armor,
      shots: [], lastBuild: 0, hist: [{ t: now(), p }],
    });
  });
  const m = {
    id, seed, mapSize, biome: BIOMES[Math.floor(Math.random() * BIOMES.length)],
    players, started: now(), over: false,
    taken: new Set(), chests: new Set(), vaults: new Set(), racks: new Set(), wrecks: new Set(), // loot is shared: each item / chest / suit once
    storm: { cx: mid[0] + (Math.random() - 0.5) * ring * 0.8, cz: mid[1] + (Math.random() - 0.5) * ring * 0.8, r: mapSize * 1.5, fromR: 0, toR: 0, state: 'wait', t: 45 + Math.round(mapSize * 0.05), dur: 20, phase: 0, tick: 1 },
  };
  matches.set(id, m);
  const startMsg = {
    t: 'start', matchId: id, seed, biome: m.biome, mapSize, structures: 0,
    players: [...players.values()].map((p) => ({ id: p.id, name: p.name, skin: p.skin, look: p.look, nameFx: p.nameFx, banner: p.banner, spawn: p.p })),
  };
  for (const cid of ids) send(clients.get(cid), startMsg);
  console.log(`[match ${id}] started with ${n} players`);
}

// ------------------------------------------------------------------ match logic
function bcast(m, msg, exceptId) {
  for (const p of m.players.values()) if (p.id !== exceptId) send(clients.get(p.id), msg);
}

function aliveCount(m) {
  let n = 0;
  for (const p of m.players.values()) if (p.alive) n++;
  return n;
}

function killPlayer(m, victim, killer, why) {
  if (!victim.alive) return;
  victim.alive = false;
  victim.diedAt = now();
  victim.hp = 0;
  victim.v = -1; // out of the car they were driving
  victim.place = aliveCount(m) + 1;
  if (killer && killer !== victim) killer.kills++;
  bcast(m, { t: 'kill', victim: victim.id, killer: killer ? killer.id : null, kills: killer ? killer.kills : 0, why });
  checkEnd(m);
}

function checkEnd(m) {
  if (m.over) return;
  const alive = [...m.players.values()].filter((p) => p.alive);
  if (alive.length <= 1) {
    m.over = true;
    const winner = alive[0] || null;
    if (winner) winner.place = 1;
    const standings = [...m.players.values()].map((p) => ({ id: p.id, name: p.name, kills: p.kills, place: p.place }));
    bcast(m, { t: 'end', winner: winner ? winner.id : null, standings });
    console.log(`[match ${m.id}] ended, winner ${winner ? winner.name : 'none'}`);
    setTimeout(() => {
      for (const p of m.players.values()) {
        const c = clients.get(p.id);
        if (c && c.matchId === m.id) { c.state = 'lobby'; c.matchId = null; }
      }
      matches.delete(m.id);
    }, 5000);
  }
}

function applyDamage(m, target, dmg, by) {
  dmg = Math.max(1, Math.round(dmg * (1 - (target.armor || 0) / 100)));
  target.lastHurt = now();
  const fromShield = Math.min(target.sh, dmg);
  target.sh -= fromShield;
  target.hp -= dmg - fromShield;
  bcast(m, { t: 'hit', target: target.id, by: by ? by.id : null, hp: Math.max(0, Math.round(target.hp)), sh: Math.round(target.sh), dmg });
  if (target.hp <= 0) killPlayer(m, target, by, by ? undefined : 'self');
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

function onShot(c, m, msg) {
  const me = m.players.get(c.id);
  if (!me || !me.alive || m.over) return;
  const w = WEAPONS[msg.w];
  if (!w || !me.allowed.has(msg.w)) return;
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
  bcast(m, { t: 'shot', id: me.id, w: msg.w, o: msg.o, d }, me.id);

  const hits = Array.isArray(msg.hits) ? msg.hits.slice(0, w.pellets) : [];
  const dmgBy = new Map();
  for (const h of hits) {
    const target = m.players.get(h && h.id);
    if (!target || !target.alive || target === me) continue;
    // lag compensation: accept if the ray passes near any position the target had in the last 600ms
    let best = Infinity, bestHead = Infinity, along = 0;
    for (const s of [...target.hist, { t, p: target.p }]) {
      if (t - s.t > 600) continue;
      const body = pointRayDist([s.p[0], s.p[1] + 0.9, s.p[2]], msg.o, d);
      const head = pointRayDist([s.p[0], s.p[1] + 1.78, s.p[2]], msg.o, d);
      if (body.dist < best) { best = body.dist; along = body.along; }
      bestHead = Math.min(bestHead, head.dist);
    }
    const tol = 1.4 + w.spread * along * 1.5; // allow pellet / bloom spread
    if (best > tol || along > w.range + 3) continue;
    const head = !!h.head && bestHead < 0.9 + w.spread * along;
    const falloff = along > w.range * 0.6 ? 0.75 : 1;
    const sharp = (CHARS[me.skin] || {}).perk === 'sharp' ? 1.25 : 1;
    let dmg = Math.round(w.damage * (head ? w.headMult * sharp : 1) * falloff);
    if (target.jugg) dmg = juggAbsorb(m, target, h.z, dmg);
    if (dmg > 0) dmgBy.set(target, (dmgBy.get(target) || 0) + dmg);
  }
  for (const [target, dmg] of dmgBy) applyDamage(m, target, dmg, me);
}

function tickMatch(m, dt) {
  if (m.over) return;
  const s = m.storm;
  s.t -= dt;
  if ((s.state === 'wait' || s.state === 'hold') && s.t <= 0) {
    // the wall never moves faster than ~5 m/s (slower than a sprint), so big circles take longer to close
    s.state = 'shrink'; s.fromR = s.r; s.toR = Math.max(6, s.r * 0.55); s.dur = Math.min(150, Math.max(20, (s.fromR - s.toR) / 5)); s.t = s.dur; s.phase++;
    if (s.phase > 1) { s.cx += (Math.random() - 0.5) * s.r * 0.3; s.cz += (Math.random() - 0.5) * s.r * 0.3; }
  } else if (s.state === 'shrink') {
    s.r = s.fromR + (s.toR - s.fromR) * (1 - Math.max(0, s.t) / (s.dur || 20));
    if (s.t <= 0) { s.r = s.toR; if (s.r <= 6.5) { s.state = 'final'; s.t = 15; } else { s.state = 'hold'; s.t = Math.min(60, Math.max(15, s.r * 0.12)); } }
  } else if (s.state === 'final' && s.t <= 0) {
    s.phase++; // final circle keeps getting deadlier
    s.t = 15;
  }
  s.tick -= dt;
  if (s.tick <= 0) {
    s.tick = 1;
    const DPS = [1, 1, 2, 5, 8, 16, 32];
    const dps = DPS[Math.min(DPS.length - 1, s.phase)];
    for (const p of m.players.values()) {
      if (!p.alive) continue;
      if (Math.hypot(p.p[0] - s.cx, p.p[2] - s.cz) > s.r) {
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
  const pack = (p) => ({ id: p.id, p: p.p, yaw: p.yaw, pitch: p.pitch, w: p.w, c: p.c || 0, hp: Math.max(0, Math.round(p.hp)), sh: Math.round(p.sh), alive: p.alive, v: p.v ?? -1, vy: p.vy || 0, vf: p.vf, vq: p.vq, r: p.r || 0, vs: p.vs || 0 });
  const all = [...m.players.values()].map((p) => ({ p, json: JSON.stringify(pack(p)) }));
  const tail = JSON.stringify({ storm: [+s.cx.toFixed(2), +s.cz.toFixed(2), +s.r.toFixed(2), s.phase, s.state], stormT: Math.max(0, +s.t.toFixed(1)) }).slice(1);
  all.forEach((me, i) => {
    const c = clients.get(me.p.id);
    if (!c || c.ws.readyState !== 1) return;
    const full = me.p.alive ? (m.tick + i) % 12 === 0 : (m.tick + i) % 3 === 0; // (someone watching after being eliminated sees everybody)
    if (!full && !me.p.alive) return;
    const list = full ? all : all.filter((o) => o === me || Math.hypot(o.p.p[0] - me.p.p[0], o.p.p[2] - me.p.p[2]) < 340);
    c.ws.send('{"t":"snap","players":[' + list.map((o) => o.json).join(',') + '],' + tail);
  });
}

function leaveMatch(c) {
  const m = matches.get(c.matchId);
  if (!m) return;
  const p = m.players.get(c.id);
  if (p && p.alive) {
    bcast(m, { t: 'leave', id: c.id }, c.id);
    killPlayer(m, p, null, 'left');
  }
}

// ------------------------------------------------------------------ messages
function onMessage(c, raw) {
  // simple flood protection
  const t = now();
  if (t - c.windowStart > 1000) { c.windowStart = t; c.count = 0; }
  if (++c.count > 80) return;
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg.t !== 'string') return;

  switch (msg.t) {
    case 'hello':
      c.name = clean(msg.name, 16);
      c.skin = SKINS.includes(msg.skin) ? msg.skin : 'kade';
      c.weapon = WEAPONS[msg.weapon] && msg.weapon !== 'minigun' ? msg.weapon : 'pistol';
      c.look = cleanLook(msg.look);
      c.nameFx = /^name_[a-z]{2,16}$/.test(msg.nameFx) ? msg.nameFx : undefined;
      c.banner = /^banner_[a-z]{2,16}$/.test(msg.banner) ? msg.banner : undefined;
      send(c, { t: 'welcome', id: c.id, online: clients.size });
      break;
    case 'queue':
      if (c.state === 'lobby' && c.name) {
        c.state = 'queue';
        queue.push(c.id);
        updateQueue();
        broadcastQueue();
      }
      break;
    case 'state': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || !isVec(msg.p)) return;
      // basic speed check: ignore teleports
      const last = p.hist[p.hist.length - 1];
      const dtS = Math.max(0.03, (t - last.t) / 1000);
      const moved = Math.hypot(msg.p[0] - p.p[0], msg.p[2] - p.p[2]);
      let inCar = Number.isInteger(msg.v) && msg.v >= 0 && msg.v < 5000;
      if (inCar && p.v !== msg.v && (m.wrecks.has(msg.v) || [...m.players.values()].some((q) => q !== p && q.alive && q.v === msg.v))) {
        inCar = false; // wrecked, or two players got in at the same moment: the first one drives
        send(c, { t: 'cardeny', i: msg.v });
      }
      if (moved / dtS > (inCar || p.v >= 0 ? 32 : 26) && moved > 2) return; // on foot: sprinting ~10, grappler / zipline ~20 m/s
      p.v = inCar ? msg.v : -1;
      p.vy = inCar && isNum(msg.vy) ? msg.vy : 0;
      p.vf = inCar && isNum(msg.vf) ? Math.max(0, Math.min(1, msg.vf)) : undefined; // gas left
      p.vq = inCar && Array.isArray(msg.vq) && msg.vq.length === 3 && msg.vq.every(isNum) ? msg.vq.map((q) => Math.max(-3.2, Math.min(3.2, q))) : undefined; // pitch, lean, wheelie
      p.r = msg.r ? 1 : 0; // knocked down
      if (inCar) { p.lastV = msg.v; p.lastVT = t; }
      p.vs = inCar && isNum(msg.vs) ? Math.max(-10, Math.min(30, msg.vs)) : 0;
      p.p = [msg.p[0], Math.max(-30, Math.min(200, msg.p[1])), msg.p[2]];
      if (isNum(msg.yaw)) p.yaw = msg.yaw;
      if (isNum(msg.pitch)) p.pitch = Math.max(-1.2, Math.min(1.2, msg.pitch));
      if (WEAPONS[msg.w] && p.allowed.has(msg.w)) p.w = msg.w;
      p.c = msg.c ? 1 : 0;
      p.hist.push({ t, p: p.p });
      while (p.hist.length && t - p.hist[0].t > 1000) p.hist.shift();
      if (!p.hist.length) p.hist.push({ t, p: p.p });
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
        if (typeof msg.w === 'string' && WEAPONS[msg.w] && msg.w !== 'minigun') p.allowed.add(msg.w); // you can now use what you picked up
        bcast(m, { t: 'loot', a: 'take', id: c.id, n }, c.id);
      } else if (msg.a === 'chest' && Number.isInteger(msg.i) && msg.i >= 0 && msg.i < 60000) {
        if (m.chests.has(msg.i)) return send(c, { t: 'loot', a: 'chestdeny', i: msg.i });
        m.chests.add(msg.i);
        bcast(m, { t: 'loot', a: 'chest', id: c.id, i: msg.i }, c.id);
      } else if (msg.a === 'drop' && n && ['weapon', 'health', 'shield', 'mats', 'ammo', 'gas'].includes(msg.k) && isVec(msg.p)) {
        if (Math.hypot(msg.p[0] - p.p[0], msg.p[2] - p.p[2]) > 12) return; // drops land next to you or the chest you opened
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
      if (!me || !w || !w.splash || !p_ok(me, msg.w) || !isVec(msg.p) || t - me.lastBlast < 250) return;
      me.lastBlast = t;
      let R = w.splash * ((CHARS[me.skin] || {}).perk === 'grenadier' ? 1.2 : 1);
      for (const id of Array.isArray(msg.ids) ? msg.ids.slice(0, 32) : []) {
        const target = m.players.get(id);
        if (!target || !target.alive) continue;
        const d = Math.hypot(target.p[0] - msg.p[0], target.p[1] + 1 - msg.p[1], target.p[2] - msg.p[2]);
        if (d > R + 1.5) continue; // a little slack for movement
        let dmg = Math.round(w.damage * (1 - 0.6 * Math.min(1, d / R)) * (target === me ? 0.5 : 1));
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
      if (!me || !w || !p_ok(me, msg.w) || !target || !target.alive || target === me) return;
      if (t - me.lastPhit < (1000 / (w.fireRate || 1)) * 0.8) return;
      if (Math.hypot(target.p[0] - me.p[0], target.p[2] - me.p[2]) > (w.range || 80) + 5) return;
      me.lastPhit = t;
      const sharp = (CHARS[me.skin] || {}).perk === 'sharp' ? 1.25 : 1;
      let dmg = Math.round(w.damage * (msg.head ? (w.headMult || 1) * sharp : 1));
      if (target.jugg) dmg = juggAbsorb(m, target, msg.z, dmg);
      if (dmg > 0) applyDamage(m, target, dmg, me);
      break;
    }
    case 'carhit': {
      // run over by a car: the driver's game reports it; the server checks they're driving and close
      const m = matches.get(c.matchId);
      const me = m && m.players.get(c.id);
      const target = m && m.players.get(msg.id);
      if (!me || !me.alive || me.v < 0 || !target || !target.alive || target === me || !isNum(msg.s)) return;
      if (Math.hypot(target.p[0] - me.p[0], target.p[2] - me.p[2]) > 5) return;
      if (t - (me.carHits.get(target.id) || 0) < 700) return;
      me.carHits.set(target.id, t);
      const dmg = Math.min(90, Math.round(Math.max(0, Math.min(32, msg.s)) * 3.2));
      if (dmg > 0) {
        // thrown along the car's path and off to the side they were on
        const s = Math.min(32, Math.abs(msg.s)), rx = target.p[0] - me.p[0], rz = target.p[2] - me.p[2], rl = Math.hypot(rx, rz) || 1;
        const sg = me.vs < 0 ? -1 : 1;
        send(clients.get(target.id), { t: 'bump', dx: (rx / rl) * 0.6 + Math.sin(me.vy) * 0.5 * sg, dz: (rz / rl) * 0.6 + Math.cos(me.vy) * 0.5 * sg, s });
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
    case 'wreck': {
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !Number.isInteger(msg.i) || msg.i < 0 || msg.i > 4999 || m.wrecks.has(msg.i)) return;
      m.wrecks.add(msg.i);
      for (const q of m.players.values()) if (q.v === msg.i) q.v = -1;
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
      p.jugg = { visor: JUGG_VISOR, zones: { ...JUGG_ZONES } };
      p.maxHp = 250; p.maxSh = 250; p.hp = 250; p.sh = 250; p.armor = 0;
      p.allowed = new Set(['minigun', 'pickaxe']);
      p.w = 'minigun';
      bcast(m, { t: 'jugg', id: c.id, r: msg.r }, c.id);
      break;
    }
    case 'fall': {
      // fall damage is reported by the client; cap it and rate-limit it
      const m = matches.get(c.matchId);
      const p = m && m.players.get(c.id);
      if (!p || !p.alive || !isNum(msg.dmg) || t - (p.lastFall || 0) < 400) return;
      p.lastFall = t;
      p.lastHurt = t;
      p.hp -= Math.max(0, Math.min(p.maxHp * 1.5, msg.dmg)); // (the game sends a share of max health: 50% from a roof)
      bcast(m, { t: 'hit', target: p.id, by: null, hp: Math.max(0, Math.round(p.hp)), sh: Math.round(p.sh), dmg: msg.dmg });
      if (p.hp <= 0) killPlayer(m, p, null, 'fall');
      break;
    }
    case 'leave':
      leaveMatch(c);
      break;
  }
}

// ------------------------------------------------------------------ boot
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, game: 'FighterSoul', online: clients.size, matches: matches.size, queue: queue.length }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 });
wss.on('connection', (ws) => {
  const c = { id: 'p' + nextId++, ws, state: 'lobby', name: '', skin: 'kade', weapon: 'pistol', matchId: null, windowStart: now(), count: 0, alive: true };
  clients.set(c.id, c);
  ws.on('message', (data) => onMessage(c, data.toString()));
  ws.on('close', () => {
    if (c.state === 'match') leaveMatch(c);
    clients.delete(c.id);
    queue = queue.filter((id) => id !== c.id);
    updateQueue();
    broadcastQueue();
  });
  ws.on('pong', () => { c.alive = true; });
});

// game loop
let last = now();
setInterval(() => {
  const t = now();
  const dt = (t - last) / 1000;
  last = t;
  for (const m of matches.values()) tickMatch(m, dt);
}, 1000 / TICK_HZ);

// queue ticker
setInterval(() => {
  updateQueue();
  broadcastQueue();
}, 1000);

// drop dead connections
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    try { c.ws.ping(); } catch {}
  }
}, 15000);

server.listen(PORT, () => console.log(`FighterSoul server listening on :${PORT}`));

module.exports = { server };
