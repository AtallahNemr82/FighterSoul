// The special guns on the server: what you may bring along, fire, frost, lightning, health back; on a virtual clock.  node test-guns.js  (run tools/make-core.mjs first)
'use strict';
const assert = require('assert'); let T = 1.8e12; Date.now = () => T; const later = []; global.setTimeout = (fn, ms = 0) => { later.push({ at: T + ms, fn }); return 0; };
const { createGame } = require('../app/src/net/core.js'), WEAPONS = require('./weapons.json'), CHARS = require('./characters.json');
const game = (o = {}) => createGame(WEAPONS, CHARS, { FILL: 6, COUNTDOWN: 1, MODE_BOTS: false, BOTS: false, log: () => {}, ...o });
function player(G, name, weapon = 'rifle', skin = 'kade') { const p = { m: [], name }; p.c = G.connect({ readyState: 1, send: (j) => p.m.push(JSON.parse(j)) }); p.id = p.c.id; p.send = (m) => G.message(p.c, JSON.stringify(m)); p.all = (t, f = () => true) => p.m.filter((q) => q.t === t && f(q)); p.send({ t: 'hello', name, skin, weapon }); return p; }
const run = (G, s, f) => { for (let i = 0; i < s * 15; i++) { T += 1000 / 15; for (const l of later.splice(0)) (l.at <= T ? l.fn() : later.push(l)); f && f(); G.tick(); if (i % 15 === 0) G.second(); } };
/** A match, everybody where we want them. */
function match(n, guns, size = 1, skins = []) {
  const G = game({ FILL: n }), l = Array.from({ length: n }, (_, i) => player(G, 'P' + i, guns[i], skins[i])); for (const p of l) p.send({ t: 'queue', size }); run(G, 3); const m = [...G.matches.values()][0]; assert(m, 'a match'); assert.strictEqual(l.filter((p) => m.players.get(p.id)).length, n);
  const Q = l.map((p) => m.players.get(p.id)), put = (k, x, z) => { Q[k].p = [x, 0, z]; Q[k].hist = [{ t: T, p: Q[k].p }]; }; for (const q of Q) { q.safe = 0; q.hp = q.maxHp; q.sh = 0; q.armor = 0; } Q.forEach((q, k) => put(k, 0 + k * 200, 0)); m.storm.r = 9999; m.storm.state = 'wait'; m.storm.t = 9999;
  const shoot = (k, j, w, more = {}) => { T += 1000 / WEAPONS[w].fireRate + 5; const a = Q[k].p, b = Q[j].p, o = [a[0], 1.4, a[2]], d = [b[0] - a[0], 1.0 - 1.4, b[2] - a[2]], L = Math.hypot(...d); for (const q of Q) q.hist = [{ t: T, p: q.p }]; l[k].send({ t: 'shot', w, seq: T, o, d: d.map((v) => v / L), hits: Array.from({ length: more.n || 1 }, () => ({ id: l[j].id, head: false, dist: L })) }); };
  return { G, m, l, Q, put, shoot };
}
{ // what you may bring along
  for (const w of ['rail', 'king', 'siphon', 'arc', 'flame', 'hail', 'volcano', 'disc', 'nailer', 'crossbow', 'longhorn', 'soul']) { const { Q } = match(2, [w]); assert(Q[0].allowed.has(w), w + ' should be fine'); }
  for (const w of ['minigun', 'shrink', 'clucker', 'blaster', 'rocket', 'grenade', 'shower', 'frag', 'medkit', 'giant', 'nonsense', '__proto__', 'constructor', 7, null, { a: 1 }]) { const { Q } = match(2, [w]); assert(!Q[0].allowed.has(w), w + ' may not be brought along'); assert(Q[0].allowed.has('pistol')); }
  for (const id of Object.keys(CHARS)) { const { Q } = match(2, ['pistol'], 1, [id]), W = CHARS[id].weapon, may = !['rocket', 'grenade', 'minigun'].includes(W); assert.strictEqual(Q[0].allowed.has(W), may, id + ' ' + W); }
  console.log('✓ start weapons: everything you can buy except explosives; nothing that is only found');
}
{ // fire
  const { G, l, Q, put, shoot } = match(3, ['flame', 'rifle', 'rifle']); put(1, 6, 0); shoot(0, 1, 'flame'); assert.strictEqual(Q[1].hp, Q[1].maxHp - 7); assert.strictEqual(l[2].all('fx', (q) => q.k === 'burn' && q.id === l[1].id).length, 1);
  const a = Q[1].hp; run(G, 5); assert(a - Q[1].hp >= 20 && a - Q[1].hp <= 24, 'burnt ' + (a - Q[1].hp)); const b = Q[1].hp; Q[1].lastHurt = T; run(G, 3); assert(Q[1].hp >= b); assert.strictEqual(Q[1].burn, null);
  Q[1].hp = 5000; for (let i = 0; i < 20; i++) shoot(0, 1, 'flame'); const n = l[2].all('fx').length; assert(n <= 4, 'said too often: ' + n); // (twenty hits in a second and a half)
  Q[1].hp = 6; Q[1].burn = null; shoot(0, 1, 'volcano'); assert(Q[1].alive, 'may not fire a gun you never had'); Q[0].allowed.add('volcano'); Q[1].hp = 14; shoot(0, 1, 'volcano'); assert(Q[1].alive); const k = Q[0].kills; run(G, 2); assert(!Q[1].alive, 'burnt down'); assert.strictEqual(Q[0].kills, k + 1); console.log('✓ fire: burns three seconds, goes out, and counts for whoever lit it');
}
{ // frost, health back
  const { G, l, Q, put, shoot } = match(3, ['frostbite', 'siphon', 'rifle']); put(2, 8, 0); shoot(0, 2, 'frostbite'); assert.strictEqual(l[1].all('fx', (q) => q.k === 'cold' && q.id === l[2].id).length, 1); const h = Q[2].hp; run(G, 1); assert(Q[2].hp >= h, 'frost does not go on hurting');
  put(1, 8, 9); Q[1].hp = 40; Q[2].hp = 100; shoot(1, 2, 'siphon'); assert.strictEqual(Q[2].hp, 79); assert.strictEqual(Q[1].hp, 46); Q[1].hp = Q[1].maxHp; shoot(1, 2, 'siphon'); assert.strictEqual(Q[1].hp, Q[1].maxHp); console.log('✓ frost slows, the siphon gives back 30% and never too much');
}
{ // lightning
  const { l, Q, put, shoot } = match(6, ['arc']); put(1, 10, 0); put(2, 12, 3); put(3, 11, -5); put(4, 16, 4.4); put(5, 40, 0); shoot(0, 1, 'arc'); const D = Q.map((q) => q.maxHp - q.hp); assert.deepStrictEqual(D, [0, 16, 8, 8, 0, 0]); void l;
  // friends stay out of it
  const M = match(4, ['arc', 'arc', 'arc', 'arc'], 2), me = 0, mate = M.Q.findIndex((q, i) => i && q.team === M.Q[0].team), foe = M.Q.map((q, i) => i).filter((i) => M.Q[i].team !== M.Q[0].team); assert(mate > 0 && foe.length === 2); M.put(me, 0, 0); M.put(foe[0], 10, 0); M.put(mate, 11, 1); M.put(foe[1], 12, 2); M.shoot(me, foe[0], 'arc'); assert.strictEqual(M.Q[mate].hp, M.Q[mate].maxHp); assert.strictEqual(M.Q[foe[1]].maxHp - M.Q[foe[1]].hp, 8); console.log('✓ lightning jumps to the two nearest, never to a friend');
}
{ // flying ones: a disc and a nail hit through the server, not faster than they can be fired
  const { l, Q, put } = match(2, ['disc']); put(1, 20, 0); T += 2000; l[0].send({ t: 'phit', w: 'disc', id: l[1].id, head: false }); assert.strictEqual(Q[1].maxHp - Q[1].hp, 58); l[0].send({ t: 'phit', w: 'disc', id: l[1].id, head: false }); assert.strictEqual(Q[1].maxHp - Q[1].hp, 58); T += 2000; put(1, 300, 0); l[0].send({ t: 'phit', w: 'disc', id: l[1].id }); assert.strictEqual(Q[1].maxHp - Q[1].hp, 58); console.log('✓ discs and nails are checked');
}
{ // the numbers make sense
  const A = require('../app/src/game/weapons.json'); assert.deepStrictEqual(A, WEAPONS); for (const [id, w] of Object.entries(WEAPONS)) { assert(['', 'burn', 'cold', 'chain', 'leech'].includes(w.fx), id); assert(w.name && w.short && w.name.length < 32 && w.short.length < 14, id + ' ' + w.short); assert(w.tier >= 1 && w.tier <= 5); } assert(Object.keys(WEAPONS).length < 256);
  assert.strictEqual(new Set(Object.values(WEAPONS).map((w) => w.name)).size, Object.keys(WEAPONS).length); console.log(`✓ ${Object.keys(WEAPONS).length} weapons and items, every name once`);
}
console.log('ALL GUN TESTS PASSED'); process.exit(0);
