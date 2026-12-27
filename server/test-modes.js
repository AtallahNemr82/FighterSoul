// Bots, quick modes, Zombie Survival and the boss, against a real server with bots on.  node test-modes.js
'use strict';
const assert = require('assert'), { spawn } = require('child_process'), path = require('path'), WebSocket = require('ws');
const PORT = 18081, srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT, COUNTDOWN: '1', BOTS: '20', BOSS_T: '3' }, stdio: 'inherit' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function player(name) {
  const p = { m: [], id: null, start: null, ws: new WebSocket(`ws://localhost:${PORT}`) };
  p.send = (x) => p.ws.send(JSON.stringify(x)); p.all = (t, f = () => true) => p.m.filter((q) => q.t === t && f(q));
  p.wait = async (t, f = () => true, ms = 8000) => { for (let i = 0; i < ms / 50; i++) { const q = p.all(t, f); if (q.length) return q[q.length - 1]; await sleep(50); } throw new Error(`${name}: no ${t}`); };
  p.ws.on('message', (d) => { const q = JSON.parse(d); p.m.push(q); if (q.t === 'welcome') p.id = q.id; if (q.t === 'start') p.start = q; });
  p.ready = new Promise((r) => p.ws.on('open', () => { p.send({ t: 'hello', name, skin: 'blaze', weapon: 'rifle' }); r(); }));
  return p;
}
(async () => {
  try {
    await sleep(500);
    // ---- battle royale: one person, the rest bots
    const A = player('Ann'), B = player('Ben'); await A.ready; await B.ready;
    A.send({ t: 'queue', size: 1 }); B.send({ t: 'queue', size: 1 });
    const s = await A.wait('start'); await B.wait('start');
    assert.strictEqual(s.players.length, 20); assert.strictEqual(s.players.filter((p) => p.bot).length, 18);
    assert(s.players.filter((p) => p.bot).every((p) => [A.id, B.id].includes(p.host)));
    console.log('✓ 2 people + 18 bots, each bot has a host');
    const mine = s.players.find((p) => p.host === A.id), his = s.players.find((p) => p.host === B.id) || mine, me = s.players.find((p) => p.id === A.id);
    A.send({ t: 'state', p: me.spawn, yaw: 0, pitch: 0, w: 'rifle' });
    A.send({ t: 'bots', l: [[mine.id, me.spawn[0] + 9, 0, me.spawn[2], 1, 0, 'rifle', 0]] }); await sleep(250);
    const seen = (await A.wait('snap', (q) => q.players.some((p) => p.id === mine.id))).players.find((p) => p.id === mine.id);
    assert(Math.abs(seen.p[0] - me.spawn[0] - 9) < 0.1); console.log('✓ a bot stands where its host says');
    // its shot at you counts; a shot in the name of somebody else's bot doesn't
    const o = [me.spawn[0] + 9, 1.4, me.spawn[2]], hit = (as) => A.send({ t: 'shot', as, w: 'rifle', o, d: [-1, -0.05, 0], hits: [{ id: A.id, head: false }] });
    if (his !== mine) { hit(his.id); await sleep(200); assert(!A.all('hit').length, 'shot with a foreign bot accepted'); }
    hit(mine.id); const h = await A.wait('hit'); assert.strictEqual(h.target, A.id); assert.strictEqual(h.by, mine.id); assert(h.dmg < 30); console.log('✓ bots hit (softer than people), only through their own host');
    // the boss
    const bs = await A.wait('boss', (q) => q.a === 'spawn'); assert(bs.hp > 1000); console.log('✓ boss lands:', bs.kind, bs.hp);
    for (let i = 0; i < 12; i++) A.send({ t: 'bhit', dmg: 400 });
    // (only from close enough: go there first)
    if (!A.all('boss', (q) => q.a === 'dead').length) { const H = bs.host === A.id ? A : B; H.send({ t: 'bs', p: me.spawn, yaw: 0, a: '', k: 0 }); await sleep(150); for (let i = 0; i < 12; i++) A.send({ t: 'bhit', dmg: 400 }); }
    await A.wait('boss', (q) => q.a === 'dead'); console.log('✓ boss beaten');
    // the host leaves: the bots go on with the other one
    B.ws.close(); await A.wait('host', () => true, 5000).catch(() => {}); await sleep(1800);
    const now = new Map(s.players.filter((p) => p.bot).map((p) => [p.id, p.host])); for (const q of A.all('host')) for (const [b, id] of q.l) now.set(b, id);
    assert([...now.values()].every((id) => id === A.id)); console.log('✓ a leaving player\'s bots move to the other game'); A.ws.close();
    // ---- quick modes, alone
    for (const mode of ['tdm', 'gun', 'oitc']) {
      const P = player('Pam'); await P.ready; P.send({ t: 'queue', mode }); const q = await P.wait('start'); assert.strictEqual(q.mode, mode); assert(q.arena && q.arena.r > 30);
      const you = q.players.find((p) => p.id === P.id), foe = q.players.find((p) => p.bot && (mode !== 'tdm' || p.team !== you.team)), w = mode === 'gun' ? q.ladder[0] : mode === 'oitc' ? 'pistol' : 'rifle';
      P.send({ t: 'state', p: you.spawn, yaw: 0, pitch: 0, w }); await sleep(1700);
      for (let i = 0; i < 9 && !P.all('kill').length; i++) { P.send({ t: 'bots', l: [[foe.id, you.spawn[0] + 8, 0, you.spawn[2], 0, 0, 'rifle', 0]] }); await sleep(80); P.send({ t: 'shot', w, o: [you.spawn[0], 1.4, you.spawn[2]], d: [1, -0.03, 0], hits: [{ id: foe.id, head: true }] }); await sleep(180); }
      const k = await P.wait('kill'); assert.strictEqual(k.victim, foe.id); await P.wait('score', (x) => x.l.some(([id, n]) => id === P.id && n === 1)); await P.wait('spawn', (x) => x.id === foe.id);
      if (mode === 'gun') assert.strictEqual((await P.wait('arm', (x) => x.id === P.id)).w, q.ladder[1]); if (mode === 'oitc') await P.wait('arm', (x) => x.id === P.id && x.add === 1);
      console.log(`✓ ${mode}: ${q.players.length} fighters, elimination counted, the bot is back`); P.ws.close();
    }
    // ---- survival with a friend
    const C = player('Cat'), D = player('Dan'); await C.ready; await D.ready;
    C.send({ t: 'party', a: 'create', size: 4, mode: 'surv' }); const pt = await C.wait('party'); assert.strictEqual(pt.mode, 'surv'); D.send({ t: 'party', a: 'join', code: pt.code }); await C.wait('party', (q) => q.members.length === 2); C.send({ t: 'party', a: 'start' });
    const v = await C.wait('start'); await D.wait('start'); assert.strictEqual(v.mode, 'surv'); assert.strictEqual(v.players.length, 2);
    const wv = await C.wait('wave', () => true, 18000); assert.strictEqual(wv.quota[C.id] + wv.quota[D.id], wv.total); C.send({ t: 'left', n: 1, left: 0 }); await sleep(2700); assert(!C.all('rest').length); D.send({ t: 'left', n: 1, left: 0 }); await C.wait('rest');
    console.log('✓ survival with a friend: the wave is shared, and cleared when both are done');
    C.ws.close(); D.ws.close(); console.log('ALL MODE TESTS PASSED');
  } catch (e) { console.error('FAILED', e); process.exitCode = 1; } finally { srv.kill(); setTimeout(() => process.exit(), 100); }
})();
