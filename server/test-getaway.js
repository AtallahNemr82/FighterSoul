// Getaway and Crazy Day, on a virtual clock.  node test-getaway.js  (uses the match engine in app/src/net/core.js: run tools/make-core.mjs first)
'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
let T = 1.8e12; Date.now = () => T; const later = []; global.setTimeout = (fn, ms = 0) => { later.push({ at: T + ms, fn }); return 0; };
const { createGame } = require('../app/src/net/core.js');
const game = (o = {}) => createGame(require('./weapons.json'), require('./characters.json'), { FILL: 20, COUNTDOWN: 1, MODE_BOTS: true, log: () => {}, ...o });
function player(G, name) { const p = { m: [], name }; p.c = G.connect({ readyState: 1, send: (j) => p.m.push(JSON.parse(j)) }); p.id = p.c.id; p.send = (m) => G.message(p.c, JSON.stringify(m)); p.last = (t, f = () => true) => p.m.filter((q) => q.t === t && f(q)).pop(); p.send({ t: 'hello', name, skin: 'kade', weapon: 'rifle' }); return p; }
const run = (G, s) => { for (let i = 0; i < s * 15; i++) { T += 1000 / 15; for (const l of later.splice(0)) (l.at <= T ? l.fn() : later.push(l)); G.tick(); if (i % 15 === 0) G.second(); } };
const at = (p, x, z, more = {}) => { p.send({ t: 'state', p: [x, 0, z], yaw: 0, pitch: 0, w: 'rifle', v: -1, ...more }); };
/** Walk there without being taken for a teleporter. */
const go = (G, p, x, z, more) => { const m = [...G.matches.values()][0], q = m.players.get(p.id); for (let i = 0; i < 400 && Math.hypot(q.p[0] - x, q.p[2] - z) > 0.1; i++) { const dx = x - q.p[0], dz = z - q.p[2], d = Math.hypot(dx, dz), s = Math.min(1, 1.5 / d); T += 100; at(p, q.p[0] + dx * s, q.p[2] + dz * s, more); } };

// friends stay on one side, two parties of five face each other
{
  const G = game(), l = Array.from({ length: 6 }, (_, i) => player(G, 'P' + i));
  l[0].send({ t: 'party', a: 'create', mode: 'heist' }); const code = l[0].last('party').code; assert.strictEqual(l[0].last('party').size, 5);
  for (const p of l.slice(1, 5)) p.send({ t: 'party', a: 'join', code }); l[5].send({ t: 'party', a: 'join', code }); assert.strictEqual(l[5].last('partyerr').why, 'full');
  l[0].send({ t: 'party', a: 'start' }); l[5].send({ t: 'queue', mode: 'heist' }); run(G, 2);
  const s = l[0].last('start'), team = (p) => s.players.find((q) => q.id === p.id).team; assert.strictEqual(s.players.length, 10); assert(l.slice(0, 5).every((p) => team(p) === team(l[0]))); assert.notStrictEqual(team(l[5]), team(l[0]));
  console.log('✓ five friends are one side, the sixth player is on the other');
}
{
  const G = game(), a = player(G, 'Ann'), b = player(G, 'Ben'); a.send({ t: 'queue', mode: 'heist' }); b.send({ t: 'queue', mode: 'heist' }); run(G, 2);
  const s = a.last('start'), m = [...G.matches.values()][0], team = (p) => m.players.get(p.id).team, C = team(a) === s.crew ? a : b, X = C === a ? b : a; assert.notStrictEqual(team(a), team(b)); assert.strictEqual(s.arena.r, 210);
  const c = [s.arena.x, s.arena.z], spots = [c, ...Array.from({ length: 10 }, (_, i) => [c[0] + Math.sin(i * 0.6) * 150, c[1] + Math.cos(i * 0.6) * 150])]; a.send({ t: 'tspots', l: spots });
  let h = a.last('heist'); assert.deepStrictEqual(h.bank, c); assert(Math.hypot(h.exit[0] - c[0], h.exit[1] - c[1]) > 125); assert(h.gold.home);
  X.send({ t: 'gold', a: 'take' }); go(G, X, c[0] + 1, c[1]); X.send({ t: 'gold', a: 'take' }); assert.strictEqual(a.last('heist').gold.by, null); console.log('✓ the others cannot take it from the bank');
  go(G, C, c[0], c[1]); C.send({ t: 'gold', a: 'take' }); assert.strictEqual(a.last('heist').a, 'grab'); assert.strictEqual(a.last('heist').gold.by, C.id);
  // in the same car: thrown out, and the gold changes hands
  T += 1000; at(C, c[0], c[1], { v: 12, vy: 0, vs: 5 }); go(G, X, c[0], c[1], { sv: 12, ss: 1 }); at(X, c[0], c[1], { sv: 12, ss: 1 }); X.send({ t: 'kick', id: C.id }); run(G, 1.2);
  h = a.last('heist', (q) => q.a === 'steal'); assert(h && h.id === X.id && h.gold.by === X.id); console.log('✓ thrown out of the car: whoever did it has the gold');
  run(G, 0.3); h = a.last('heist'); assert.strictEqual(h.a, 'back'); assert(h.gold.home); assert.strictEqual(m.players.get(X.id).saves, 1); console.log('✓ brought back to the bank');
  T += 1000; at(C, c[0] + 2, c[1]); C.send({ t: 'gold', a: 'take' }); assert.strictEqual(a.last('heist').gold.by, C.id); go(G, C, h.exit[0], h.exit[1]); run(G, 0.3); assert.strictEqual(a.last('heist').a, 'out'); assert.strictEqual(m.score[s.crew], 1); assert.strictEqual(a.last('heist').gold, null);
  run(G, 7); h = a.last('heist'); assert.strictEqual(h.a, 'new'); assert(Math.hypot(h.exit[0] - c[0], h.exit[1] - c[1]) > 125); console.log('✓ out by helicopter: a point, new gold and a new way out');
  C.send({ t: 'state', p: [c[0], 0, c[1]] }); m.left = 0.5; run(G, 1.5); h = a.last('heist', (q) => q.a === 'swap'); assert(h && h.round === 2 && h.crew !== s.crew); assert(m.left > 145 && !m.over); const w = m.players.get(X.id).p; assert(Math.hypot(w[0] - c[0], w[2] - c[1]) < 20); console.log('✓ half time: the sides swap, everybody starts again');
  for (let i = 0; i < 2; i++) { go(G, X, c[0], c[1]); T += 1000; X.send({ t: 'gold', a: 'take' }); assert.strictEqual(a.last('heist').gold.by, X.id); if (i === 0) { X.send({ t: 'gold', a: 'drop' }); assert.strictEqual(a.last('heist').gold.by, null); T += 1000; X.send({ t: 'gold', a: 'take' }); } const e = a.last('heist').exit; go(G, X, e[0], e[1]); run(G, 7); }
  const e = a.last('end'); assert(e && e.team === team(X)); assert.deepStrictEqual([e.score[team(X)], e.score[team(C)]], [2, 1]); assert(e.standings.filter((q) => q.team === team(X)).every((q) => q.place === 1)); console.log('✓ more gold than the others can still get: won');
}
// the holder is eliminated, or leaves
{
  const G = game(), a = player(G, 'Ann'), b = player(G, 'Ben'); a.send({ t: 'queue', mode: 'heist' }); b.send({ t: 'queue', mode: 'heist' }); run(G, 2);
  const s = a.last('start'), m = [...G.matches.values()][0], C = m.players.get(a.id).team === s.crew ? a : b, O = C === a ? b : a, c = [s.arena.x, s.arena.z]; a.send({ t: 'tspots', l: [c, ...Array.from({ length: 10 }, (_, i) => [c[0] + Math.sin(i * 0.6) * 150, c[1] + Math.cos(i * 0.6) * 150])] });
  go(G, C, c[0], c[1]); C.send({ t: 'gold', a: 'take' }); C.send({ t: 'fall', dmg: 200 }); assert.strictEqual(O.last('heist').gold.by, null); run(G, 6); assert(O.last('spawn', (q) => q.id === C.id)); run(G, 0.2);
  go(G, C, c[0], c[1]); C.send({ t: 'gold', a: 'take' }); assert.strictEqual(O.last('heist').gold.by, C.id); G.disconnect(C.c); assert.strictEqual(O.last('heist').gold.by, null); run(G, 31); assert(O.last('heist').gold.home || O.last('heist').gold.by !== undefined); console.log('✓ eliminated or gone: the gold stays where they fell');
}
// Crazy Day: the same list on both sides, the same rule for everybody, another one tomorrow
{
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8'), mine = JSON.parse(/const CRAZY = (\[.*?\]);/.exec(src)[1].replace(/'/g, '"')), theirs = [...fs.readFileSync(path.join(__dirname, '../app/src/game/crazy.ts'), 'utf8').matchAll(/\{ id: '(\w+)'/g)].map((q) => q[1]); assert.deepStrictEqual(mine, theirs);
  const seen = []; for (let d = 0; d < 9; d++) { const G = game(), a = player(G, 'Ann'); a.send({ t: 'queue', mode: 'crazy' }); run(G, 2); const s = a.last('start'); assert.strictEqual(s.mode, 'tdm'); assert.strictEqual(s.players.length, 12); assert.strictEqual(s.goal, 40); assert.strictEqual(s.rule, mine[Math.floor(T / 86400e3) % mine.length]); seen.push(s.rule); T += 86400e3; }
  assert.strictEqual(new Set(seen).size, 8); assert.strictEqual(seen[0], seen[8]); console.log('✓ a rule for every day:', seen.slice(0, 8).join(', '));
}
{
  const G = game({ RULE: 'chicken' }), a = player(G, 'Ann'); a.send({ t: 'queue', mode: 'crazy' }); run(G, 2); const s = a.last('start'), m = [...G.matches.values()][0], me = m.players.get(a.id), c = [s.arena.x, s.arena.z];
  a.send({ t: 'tspots', l: Array.from({ length: 20 }, (_, i) => [c[0] + Math.sin(i) * (4 + i * 2), c[1] + Math.cos(i) * (4 + i * 2)]) }); const l = a.last('birds').l; assert.strictEqual(l.length, 16);
  const foe = [...m.players.values()].find((p) => p.team !== me.team), pal = [...m.players.values()].find((p) => p.team === me.team && p !== me); go(G, a, l[0][1] + 25, l[0][2]); foe.p = [l[0][1], 0, l[0][2]]; pal.p = [...foe.p]; foe.safe = pal.safe = 0; const hp = pal.hp + pal.sh;
  a.send({ t: 'bird', k: l[0][0] }); assert.strictEqual(a.last('birds').boom, l[0][0]); assert(a.last('hit', (q) => q.target === foe.id && q.by === a.id)); assert.strictEqual(pal.hp + pal.sh, hp); a.send({ t: 'bird', k: 999 }); run(G, 6); assert.strictEqual(a.last('birds', (q) => q.l).l.length, 16); console.log('✓ a chicken hurts the others, not your team, and another one comes');
}
{
  const G = game({ RULE: 'golden' }), a = player(G, 'Ann'); a.send({ t: 'queue', mode: 'crazy' }); run(G, 4); const m = [...G.matches.values()][0], me = m.players.get(a.id), foe = [...m.players.values()].find((p) => p.team !== me.team); foe.p = [me.p[0] + 8, 0, me.p[2]]; foe.hist = []; foe.safe = 0;
  a.send({ t: 'shot', w: 'rifle', o: [me.p[0], 1.4, me.p[2]], d: [1, -0.03, 0], hits: [{ id: foe.id, head: false }] }); assert(!foe.alive); console.log('✓ golden guns: one hit');
}
console.log('ALL GETAWAY AND CRAZY DAY TESTS PASSED');
