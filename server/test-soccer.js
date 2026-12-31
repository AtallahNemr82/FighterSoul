// Car Soccer: whose goal is whose, own goals, who gets the point, the end.  node test-soccer.js  (run tools/make-core.mjs first)
'use strict';
const assert = require('assert'); let T = 1.8e12; Date.now = () => T; const later = []; global.setTimeout = (fn, ms = 0) => { later.push({ at: T + ms, fn }); return 0; };
const { createGame } = require('../app/src/net/core.js'), WEAPONS = require('./weapons.json'), CHARS = require('./characters.json');
const run = (G, s) => { for (let i = 0; i < s * 15; i++) { T += 1000 / 15; for (const l of later.splice(0)) (l.at <= T ? l.fn() : later.push(l)); G.tick(); if (i % 15 === 0) G.second(); } };
function player(G, name) { const p = { m: [], name }; p.c = G.connect({ readyState: 1, send: (j) => { if (typeof j === 'string') p.m.push(JSON.parse(j)); } }); p.id = p.c.id; p.send = (m) => G.message(p.c, JSON.stringify(m)); p.send({ t: 'hello', name, skin: 'kade', weapon: 'rifle' }); p.last = (t, a) => [...p.m].reverse().find((q) => q.t === t && (!a || q.a === a)); return p; }
function match() { const G = createGame(WEAPONS, CHARS, { COUNTDOWN: 0.1, PREP: 0.1, MODE_BOTS: true, TEAM_WAIT: 0, log: () => {} }), l = [0, 1].map((i) => player(G, 'P' + i)); l[0].send({ t: 'room', a: 'create' }); l[1].send({ t: 'room', a: 'join', code: l[0].last('room').code }); l[0].send({ t: 'room', a: 'set', set: { mode: 'soccer', bots: true } }); l[0].send({ t: 'room', a: 'start' }); for (let i = 0; i < 60 && !G.matches.size; i++) run(G, 0.5); run(G, 1); const m = [...G.matches.values()][0]; assert(m && m.pg.ball && !m.pg.prep); return { G, l, m, P: (p) => m.players.get(p.id) }; }
const far = (m) => { for (const p of m.players.values()) { p.v = -1; } }; // (no car near the ball)
let n = 0;
for (let r = 0; r < 12; r++) { // whoever touched it last, on either side: the point always goes to the team whose goal it was NOT
  const { G, l, m, P } = match(); for (const who of l) for (const side of [1, -1]) {
    far(m); const p = P(who), was = [...m.score], owner = side > 0 ? 1 : 0; // (team 1 lives at the far end, team 0 at the near end)
    for (const q of m.players.values()) assert.strictEqual(Math.sign(q.home.p[2]), q.team ? 1 : -1, 'everybody starts in front of their own goal'); m.pg.stop = 0; m.pg.ball = { p: [0, 2, side * 38], v: [0, 0, side * 20], by: p.id }; const kills = p.kills; run(G, 0.5);
    const g = l[0].last('pg', 'goal'), own = p.team === owner; assert(g, 'a goal'); assert.strictEqual(m.score[1 - owner], was[1 - owner] + 1, 'the point is for the other team'); assert.strictEqual(m.score[owner], was[owner], 'and not for the team whose goal it was'); assert.strictEqual(g.team, 1 - owner); assert.strictEqual(!!g.own, own, 'an own goal is called an own goal'); assert.strictEqual(p.kills, kills + (own ? 0 : 1), 'nobody gets a goal for an own goal'); assert.deepStrictEqual(l[1].last('score').team, m.score); n++; if (own) l[0].own = (l[0].own || 0) + 1; run(G, 4); if (m.over) break;
  }
}
console.log(`✓ ${n} goals on both sides by both teams: an own goal is always a point for the other team`);
{ const { G, l, m, P } = match(), t = P(l[0]).team; for (let i = 0; i < 5; i++) { far(m); m.pg.stop = 0; m.pg.ball = { p: [0, 2, t ? 38 : -38], v: [0, 0, t ? 20 : -20], by: l[0].id }; run(G, 4); } assert(m.over || !G.matches.has(m.id), 'five goals: over'); const e = l[0].last('end'), o = l[1].last('end'); assert(e); assert.strictEqual(e.score[1 - t], 5); assert.strictEqual(e.score[t], 0); assert.strictEqual(e.winner === null, false); assert.strictEqual(e.win ?? e.winner === t, false, 'five own goals: lost'); assert(o); console.log('✓ five own goals lose the match'); }
console.log('ALL SOCCER TESTS PASSED');
