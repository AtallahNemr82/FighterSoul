// Trust Nobody's secrets and voice chat, against a real server.  node test-voice.js
'use strict';
const assert = require('assert'), { spawn } = require('child_process'), path = require('path'), WebSocket = require('ws');
const PORT = 18083, srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT, COUNTDOWN: '1', BOTS: '20' }, stdio: 'ignore' }), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function player(name, vid) {
  const p = { m: [], ws: new WebSocket(`ws://localhost:${PORT}`) }; p.send = (x) => p.ws.send(JSON.stringify(x)); p.all = (t, f = () => true) => p.m.filter((q) => q.t === t && f(q));
  p.wait = async (t, f = () => true, ms = 8000) => { for (let i = 0; i < ms / 50; i++) { const q = p.all(t, f); if (q.length) return q[q.length - 1]; await sleep(50); } throw new Error(`${name}: no ${t}`); };
  p.ws.on('message', (d) => { const q = JSON.parse(d); p.m.push(q); if (q.t === 'welcome') p.id = q.id; }); p.ready = new Promise((r) => p.ws.on('open', () => { p.send({ t: 'hello', name, skin: 'blaze', weapon: 'rifle', vid }); r(); })); return p;
}
(async () => {
  try {
    await sleep(500); const P = ['Ann', 'Ben', 'Cat', 'Dan', 'Eve'].map((n, i) => player(n, 'installation0000000' + i)); for (const p of P) await p.ready; const [A, B, C, D, E] = P;
    // friends with a code: one match for all of them
    A.send({ t: 'party', a: 'create', mode: 'trust' }); const pt = await A.wait('party'); assert.strictEqual(pt.size, 8); assert.strictEqual(pt.mode, 'trust'); for (const p of [B, C, D, E]) { p.send({ t: 'party', a: 'join', code: pt.code }); await p.wait('party'); } A.send({ t: 'party', a: 'start' });
    const s = await A.wait('start'); for (const p of P) assert.strictEqual((await p.wait('start')).matchId, s.matchId); assert.strictEqual(s.players.length, 8); assert(!JSON.stringify(s).includes('traitor')); console.log('✓ five friends and three bots in one match, and the start gives nothing away');
    const roles = []; for (const p of P) roles.push(await p.wait('trust', (q) => q.a === 'role')); roles.forEach((r) => { if (r.role === 'loyal') assert.strictEqual(r.pals, undefined); else assert.strictEqual(r.pals.length, 1); }); console.log('✓ everybody only learns their own side');
    const at = s.players[0].spawn, stand = (p, dx) => p.send({ t: 'state', p: [at[0] + dx, at[1], at[2]], yaw: 0, pitch: 0, w: 'rifle' }); for (const [i, p] of P.entries()) { p.send({ t: 'state', p: s.players.find((q) => q.id === p.id).spawn, yaw: 0, pitch: 0, w: 'rifle' }); } await sleep(1200); P.slice(0, 4).forEach((p, i) => stand(p, i)); await sleep(200);
    const d = Buffer.from(new Uint8Array(363)).toString('base64'); let n = 0; const say = async (p) => { for (const q of P) q.m = q.m.filter((x) => x.t !== 'vc'); p.send({ t: 'vc', n: n++, d }); await sleep(150); return P.filter((q) => q.all('vc').length).map((q) => P.indexOf(q)); };
    assert.deepStrictEqual(await say(A), []); console.log('✓ voice off: nothing is passed on');
    for (const p of [A, B, C]) p.send({ t: 'vset', on: true, rec: p === A }); await A.wait('vwho', (q) => q.l.length === 3); assert.deepStrictEqual(await say(A), [1, 2]); assert.strictEqual(B.all('vc')[0].r, 1); assert.strictEqual((await say(B)).length, 2); assert.strictEqual(A.all('vc')[0].r, undefined); console.log('✓ voice on: whoever has it on and is near hears it');
    // far away
    for (let i = 1; i <= 6; i++) { stand(C, 2 + i * 9); await sleep(500); } assert.deepStrictEqual(await say(A), [1]); console.log('✓ out of earshot');
    // block, both ways
    const pid = (p) => s.players.find((q) => q.id === p.id).pid; assert(pid(A) && !JSON.stringify(s).includes('installation')); B.send({ t: 'vblock', l: [pid(A)] }); await sleep(100); assert.deepStrictEqual(await say(A), []); assert.deepStrictEqual(await say(B), []); B.send({ t: 'vblock', l: [] }); await sleep(100); assert.deepStrictEqual(await say(A), [1]); console.log('✓ blocked: neither hears the other');
    // rubbish is not passed on
    for (const bad of [{ d: 'x'.repeat(3000) }, { d: '<script>' }, { d: 5 }, {}]) B.send({ t: 'vc', n: 1, ...bad }); await sleep(150); assert(!A.all('vc', (q) => q.d !== d).length); for (let i = 0; i < 80; i++) B.send({ t: 'vc', n: i, d }); await sleep(200); assert(A.all('vc').length < 40); console.log('✓ rubbish and floods stop at the server');
    // reports: one person can't switch somebody off, three can
    await sleep(1100); B.send({ t: 'vreport', id: A.id, why: 'voice' }); await B.wait('vreported'); await sleep(2100); B.send({ t: 'vreport', id: A.id }); await sleep(200); assert(!A.all('vban').length); assert.deepStrictEqual(await say(A), [1]);
    D.send({ t: 'vreport', id: A.id }); E.send({ t: 'vreport', id: A.id }); await A.wait('vban'); assert.deepStrictEqual(await say(A), []); console.log('✓ three different players reported: voice off for a day');
    // crates only by hand
    A.send({ t: 'crate', a: 'take', k: 1 }); await sleep(150); assert(!A.all('trust', (q) => q.a === 'state').length); const g = Array.from({ length: 9 }, (_, i) => [at[0] + (i ? Math.sin(i) * (40 + i * 6) : 0), at[2] + (i ? Math.cos(i) * (40 + i * 6) : 0)]); A.send({ t: 'tspots', l: g }); const st = await A.wait('trust', (q) => q.a === 'state'); assert.strictEqual(st.crates.length, 2); A.send({ t: 'crate', a: 'take', k: st.crates[0].k }); await sleep(200); assert(!A.all('trust', (q) => q.a === 'state' && q.crates.some((c) => c.by)).length); console.log('✓ a crate far away cannot be taken');
    // everybody leaves: the match goes away
    for (const p of P) p.ws.close(); await sleep(300);
    // friends hear each other from anywhere; strangers only close by, unless there are hardly any real people
    const far = async (names, begin) => {
      const Q = names.map((x, i) => player(x, `second${x.toLowerCase()}000000000${i}`)); for (const p of Q) await p.ready; await begin(Q); const st = await Q[0].wait('start'); for (const p of Q) assert.strictEqual((await p.wait('start')).matchId, st.matchId, 'one match');
      for (const p of Q) p.send({ t: 'vset', on: true }); const v = await Q[0].wait('vwho', (q) => q.l.length === Q.length), ids = Q.map((p) => p.id), at0 = st.players.find((q) => q.id === Q[0].id).spawn;
      for (const p of Q) p.send({ t: 'state', p: st.players.find((q) => q.id === p.id).spawn, yaw: 0, pitch: 0, w: 'rifle' }); await sleep(200);
      Q[0].send({ t: 'vc', n: 1, d }); await sleep(200); const got = Q.slice(1).map((p) => p.all('vc').length ? (p.all('vc')[0].f ? 'far' : 'near') : ''), dist = Q.slice(1).map((p) => { const s2 = st.players.find((q) => q.id === p.id).spawn; return Math.round(Math.hypot(s2[0] - at0[0], s2[2] - at0[2])); });
      return { Q, st, got, dist, v, ids };
    };
    const room = (mode) => async (Q) => { Q[0].send({ t: 'room', a: 'create', set: { mode } }); const r = await Q[0].wait('room', (q) => q.code); for (const p of Q.slice(1)) { p.send({ t: 'room', a: 'join', code: r.code }); await p.wait('room', (q) => q.code); } await sleep(100); Q[0].send({ t: 'room', a: 'start' }); };
    let r = await far(['Fay', 'Gus', 'Hal', 'Ida', 'Jon', 'Kim'], room('br')); assert.deepStrictEqual(r.got, Array(5).fill('far')); assert(r.dist.some((x) => x > 38), 'somebody is far away: ' + r.dist); assert.strictEqual(r.v.f.length, 5); console.log(`✓ an own room: six friends hear each other, ${r.dist.join(', ')} m apart`);
    r.Q[0].m = r.Q[0].m.filter((q) => q.t !== 'vwho'); r.Q[1].send({ t: 'vset', on: false }); const o = await r.Q[0].wait('vwho', (q) => q.o.length); assert.deepStrictEqual(o.o, [r.ids[1]]); r.Q[2].ws.close(); await r.Q[0].wait('vwho', (q) => q.l.length === 4); console.log('✓ the game knows whose voice chat is off, and who left'); for (const p of r.Q) p.ws.close(); await sleep(200);
    r = await far(['Lea', 'Max'], async (Q) => { for (const p of Q) p.send({ t: 'queue', size: 1 }); }); assert.deepStrictEqual(r.got, ['far']); console.log(`✓ two strangers and bots: they hear each other, ${r.dist} m apart`); for (const p of r.Q) p.ws.close(); await sleep(200);
    r = await far(['Ned', 'Oda', 'Pia', 'Quy', 'Roy', 'Sue'], async (Q) => { for (const p of Q) p.send({ t: 'queue', size: 1 }); }); assert.deepStrictEqual(r.got, r.dist.map((x) => (x < 38 ? 'near' : ''))); assert.strictEqual(r.v.f.length, 0); console.log(`✓ six strangers: only close by (${r.dist.join(', ')} m)`); for (const p of r.Q) p.ws.close();
    r = await far(['Tia', 'Uwe'], room('trust')); assert(r.got.every((x) => x !== 'far')); console.log('✓ Trust Nobody: only close by, also with friends'); for (const p of r.Q) p.ws.close(); console.log('ALL VOICE TESTS PASSED');
  } catch (e) { console.error('FAILED', e); process.exitCode = 1; } finally { srv.kill(); setTimeout(() => process.exit(), 100); }
})();
