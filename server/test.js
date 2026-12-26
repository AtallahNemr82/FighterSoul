// End-to-end test: 2 fake players join, one cheats (rejected), one shoots the other until a winner is declared.
'use strict';
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

// weapons.json must match the app's copy so client and server agree on damage
const a = fs.readFileSync(path.join(__dirname, 'weapons.json'), 'utf8');
const appCopy = path.join(__dirname, '../app/src/game/weapons.json');
const charCopy = path.join(__dirname, '../app/src/game/characters.json');
if (fs.existsSync(charCopy)) assert.deepStrictEqual(require('./characters.json'), JSON.parse(fs.readFileSync(charCopy, 'utf8')), 'characters.json differs from app copy');
if (fs.existsSync(appCopy)) assert.deepStrictEqual(JSON.parse(a), JSON.parse(fs.readFileSync(appCopy, 'utf8')), 'weapons.json differs from app copy');

const PORT = 18080;
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT, COUNTDOWN: '1' }, stdio: 'inherit' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function player(name, weapon) {
  const ws = new WebSocket(`ws://localhost:${PORT}`);
  const p = { ws, name, msgs: [], id: null, start: null, on: {} };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    p.msgs.push(m);
    if (m.t === 'welcome') { p.id = m.id; ws.send(JSON.stringify({ t: 'queue' })); }
    if (m.t === 'start') p.start = m;
  });
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', name, skin: 'blaze', weapon })));
  return p;
}

(async () => {
  try {
    await sleep(400);
    const A = player('Alice', 'sniper');
    const B = player('Bob', 'pistol');
    for (let i = 0; i < 50 && !(A.start && B.start); i++) await sleep(100);
    assert(A.start && B.start, 'match did not start');
    assert.strictEqual(A.start.matchId, B.start.matchId);
    console.log('✓ matchmaking: both players in', A.start.matchId, 'biome', A.start.biome);

    // put both players near each other
    const aPos = A.start.players.find((x) => x.id === A.id).spawn;
    const bPos = B.start.players.find((x) => x.id === B.id).spawn;
    A.ws.send(JSON.stringify({ t: 'state', p: aPos, yaw: 0, pitch: 0, w: 'sniper' }));
    B.ws.send(JSON.stringify({ t: 'state', p: bPos, yaw: Math.PI, pitch: 0, w: 'pistol' }));
    await sleep(150);
    // teleport hack should be ignored
    B.ws.send(JSON.stringify({ t: 'state', p: [80, 0, 80], yaw: 0, pitch: 0, w: 'pistol' }));
    await sleep(100);

    // cheat 1: claim a hit while aiming the opposite way
    const o = [aPos[0], 1.6, aPos[2]];
    const toB = [bPos[0] - aPos[0], 0.9 - 1.6, bPos[2] - aPos[2]];
    const L = Math.hypot(...toB);
    const d = toB.map((v) => v / L);
    A.ws.send(JSON.stringify({ t: 'shot', w: 'sniper', o, d: d.map((v) => -v), hits: [{ id: B.id, head: true }] }));
    await sleep(200);
    assert(!A.msgs.some((m) => m.t === 'hit'), 'cheat hit was accepted');
    console.log('✓ anti-cheat: impossible hit rejected');

    // cheat 2: weapon not in loadout
    await sleep(1300);
    A.ws.send(JSON.stringify({ t: 'shot', w: 'soul', o, d, hits: [{ id: B.id }] }));
    await sleep(200);
    assert(!A.msgs.some((m) => m.t === 'hit'), 'locked weapon hit accepted');
    console.log('✓ anti-cheat: un-owned weapon rejected');

    // legit body shots aimed at Bob's chest (sniper 95 dmg; Bob has 50 shield + 100 hp)
    for (let i = 0; i < 3; i++) {
      A.ws.send(JSON.stringify({ t: 'shot', w: 'sniper', o, d, hits: [{ id: B.id, head: false }] }));
      await sleep(1300); // sniper fire rate 0.8/s
    }
    const hits = A.msgs.filter((m) => m.t === 'hit');
    assert(hits.length >= 2, 'legit hits not registered: ' + hits.length);
    console.log('✓ damage:', hits.map((h) => `${h.dmg} (hp ${h.hp}, sh ${h.sh})`).join(' → '));
    assert(A.msgs.some((m) => m.t === 'kill' && m.victim === B.id && m.killer === A.id), 'no kill');
    console.log('✓ kill registered');
    await sleep(200);
    const end = A.msgs.find((m) => m.t === 'end');
    assert(end && end.winner === A.id, 'no winner');
    console.log('✓ match end, winner Alice, standings', JSON.stringify(end.standings));
    assert(B.msgs.some((m) => m.t === 'shot' && m.id === A.id), 'tracer not relayed to Bob');
    assert(B.msgs.some((m) => m.t === 'snap' && m.storm), 'no snapshots');
    console.log('✓ snapshots and shot relay');
    A.ws.close(); B.ws.close();

    // ---- second match: shared loot, heals, vault, juggernaut armour, rockets
    const C = player('Cara', 'sniper');
    const D = player('Dan', 'rifle');
    for (let i = 0; i < 60 && !(C.start && D.start); i++) await sleep(100);
    assert(C.start && D.start && C.start.matchId === D.start.matchId, 'second match did not start');
    const cPos = C.start.players.find((x) => x.id === C.id).spawn;
    const dPos = D.start.players.find((x) => x.id === D.id).spawn;
    C.ws.send(JSON.stringify({ t: 'state', p: cPos, yaw: 0, pitch: 0, w: 'sniper' }));
    D.ws.send(JSON.stringify({ t: 'state', p: dPos, yaw: 0, pitch: 0, w: 'rifle' }));
    await sleep(200);
    const sendC = (m) => C.ws.send(JSON.stringify(m)), sendD = (m) => D.ws.send(JSON.stringify(m));
    // loot: Cara picks up a rocket launcher lying on the map; Dan's copy disappears; a second take of it is ignored
    sendC({ t: 'loot', a: 'take', n: 'g12', w: 'rocket' });
    sendD({ t: 'loot', a: 'take', n: 'g12', w: 'rocket' });
    sendC({ t: 'loot', a: 'chest', i: 3 });
    sendC({ t: 'loot', a: 'drop', n: 'x.1', k: 'weapon', w: 'scoped', p: [cPos[0] + 1, 0, cPos[2]], r: 20 });
    sendC({ t: 'vault', i: 2 });
    await sleep(250);
    assert(D.msgs.some((m) => m.t === 'loot' && m.a === 'take' && m.n === 'g12' && m.id === C.id), 'take not relayed');
    assert(!C.msgs.some((m) => m.t === 'loot' && m.a === 'take' && m.n === 'g12'), 'duplicate take relayed');
    assert(D.msgs.some((m) => m.t === 'loot' && m.a === 'chest' && m.i === 3), 'chest not relayed');
    assert(D.msgs.some((m) => m.t === 'loot' && m.a === 'drop' && m.w === 'scoped' && m.r === 20), 'drop not relayed');
    assert(D.msgs.some((m) => m.t === 'vault' && m.i === 2), 'vault not relayed');
    console.log('✓ shared loot: pickups, chests, drops and vault doors reach the other player; an item can only be taken once');
    // heal: Dan takes a hit, then drinks; the server applies it (capped)
    const toD = [dPos[0] - cPos[0], 0.9 - 1.6, dPos[2] - cPos[2]];
    const dl = Math.hypot(...toD), dd = toD.map((v) => v / dl), co = [cPos[0], 1.6, cPos[2]];
    sendC({ t: 'shot', w: 'sniper', o: co, d: dd, hits: [{ id: D.id, head: false }] });
    await sleep(250);
    const hpAfterShot = C.msgs.filter((m) => m.t === 'hit' && m.target === D.id).pop();
    sendD({ t: 'heal', h: 999, s: 999 });
    await sleep(300);
    const snapD = C.msgs.filter((m) => m.t === 'snap').pop().players.find((x) => x.id === D.id);
    assert(hpAfterShot && snapD.hp === require('./characters.json').blaze.hp && snapD.hp >= hpAfterShot.hp && snapD.sh === 100, `heal not applied: ${JSON.stringify(snapD)}`);
    console.log(`✓ heal: after a hit (hp ${hpAfterShot.hp}, sh ${hpAfterShot.sh}) a heal brings Dan to ${snapD.hp}/${snapD.sh} (capped)`);
    // juggernaut: Dan suits up; body shots chip armour only, the visor breaks, then the eyes hurt
    sendD({ t: 'jugg', r: 0 });
    await sleep(250);
    assert(C.msgs.some((m) => m.t === 'jugg' && m.id === D.id), 'jugg not relayed');
    let snap = C.msgs.filter((m) => m.t === 'snap').pop().players.find((x) => x.id === D.id);
    assert(snap.hp === 250 && snap.sh === 250, 'juggernaut health not 250/250');
    const hitsBefore = C.msgs.filter((m) => m.t === 'hit' && m.target === D.id).length;
    for (let i = 0; i < 3; i++) { await sleep(1300); sendC({ t: 'shot', w: 'sniper', o: co, d: dd, hits: [{ id: D.id, head: false, z: 'torso' }] }); }
    await sleep(250);
    assert.strictEqual(C.msgs.filter((m) => m.t === 'hit' && m.target === D.id).length, hitsBefore, 'bullets hurt the juggernaut through armour');
    const jz = C.msgs.filter((m) => m.t === 'jz' && m.id === D.id && m.z === 'torso');
    assert(jz.length === 3 && jz[2].hp < 300, 'torso armour not worn down');
    console.log(`✓ juggernaut: 250/250, sniper body shots only wear the chest armour (300 → ${jz[2].hp}), no health lost`);
    // rocket: Cara fires the launcher she picked up; two blasts kill the juggernaut
    for (let i = 0; i < 2; i++) { sendC({ t: 'blast', w: 'rocket', p: [dPos[0], 1, dPos[2]], ids: [D.id] }); await sleep(320); }
    assert(C.msgs.some((m) => m.t === 'kill' && m.victim === D.id && m.killer === C.id), 'two rockets did not kill the juggernaut');
    console.log('✓ rockets: two direct rockets kill a juggernaut');
    C.ws.close(); D.ws.close();

    // ---- third match: underground, races for the same thing, cars
    const E = player('Eve', 'sniper');
    const F = player('Finn', 'rifle');
    for (let i = 0; i < 60 && !(E.start && F.start); i++) await sleep(100);
    assert(E.start && F.start, 'third match did not start');
    const sE = (m) => E.ws.send(JSON.stringify(m)), sF = (m) => F.ws.send(JSON.stringify(m));
    const last = (p, id) => p.msgs.filter((m) => m.t === 'snap').pop().players.find((x) => x.id === id);
    const ep = E.start.players.find((x) => x.id === E.id).spawn, fp = F.start.players.find((x) => x.id === F.id).spawn;
    // both go down into a vault, 6 m underground, and end up near each other
    const walk = async (send, from, to, y) => { for (let i = 1; i <= 14; i++) { send({ t: 'state', p: [from[0] + (to[0] - from[0]) * i / 14, y, from[2] + (to[2] - from[2]) * i / 14], yaw: 0, pitch: 0, w: 'pistol' }); await sleep(420); } };
    await walk(sF, fp, [ep[0] + 5, 0, ep[2]], -6);
    sE({ t: 'state', p: [ep[0], -6, ep[2]], yaw: 0, pitch: 0, w: 'sniper' });
    await sleep(700);
    assert(Math.abs(last(E, F.id).p[1] + 6) < 0.01, `player underground shown at the wrong height: ${last(E, F.id).p}`);
    const fpos = last(E, F.id).p, before = last(E, F.id);
    const eo = [ep[0], -4.4, ep[2]], ed = [fpos[0] - eo[0], -5.1 - eo[1], fpos[2] - eo[2]];
    sE({ t: 'shot', w: 'sniper', o: eo, d: ed, hits: [{ id: F.id, head: false }] });
    await sleep(250);
    const after = last(E, F.id);
    assert(after.hp + after.sh < before.hp + before.sh, 'a hit in a vault did not count');
    console.log('✓ underground: right height for the others, and shots in a vault count');
    sE({ t: 'loot', a: 'take', n: 'g5', w: 'dmr' }); await sleep(60); sF({ t: 'loot', a: 'take', n: 'g5', w: 'dmr' });
    sE({ t: 'loot', a: 'chest', i: 1 }); await sleep(60); sF({ t: 'loot', a: 'chest', i: 1 });
    sE({ t: 'state', p: [ep[0], 0, ep[2]], yaw: 0, pitch: 0, w: 'pistol', v: 4, vy: 0, vs: 0 }); await sleep(60);
    sF({ t: 'state', p: [ep[0] + 1, 0, ep[2]], yaw: 0, pitch: 0, w: 'pistol', v: 4, vy: 0, vs: 0 });
    await sleep(200);
    assert(F.msgs.some((m) => m.a === 'deny' && m.n === 'g5'), 'second taker not told');
    assert(F.msgs.some((m) => m.a === 'chestdeny' && m.i === 1), 'second chest opener not told');
    assert(F.msgs.some((m) => m.t === 'cardeny' && m.i === 4) && last(E, E.id).v === 4 && last(E, F.id).v === -1, 'two drivers in one car');
    console.log('✓ races: one item, one chest, one driver; the second player is told');
    sE({ t: 'carhit', id: F.id, s: 10 }); await sleep(150);
    assert(F.msgs.some((m) => m.t === 'bump' && m.s === 10), 'run-over player not thrown aside');
    sE({ t: 'park', i: 4, x: ep[0] + 1, z: ep[2], yaw: 0.5 }); await sleep(150);
    assert(F.msgs.some((m) => m.t === 'park' && m.i === 4 && m.yaw === 0.5) && last(F, E.id).v === -1, 'parking spot not shared');
    sF({ t: 'wreck', i: 4 }); await sleep(200);
    assert(E.msgs.some((m) => m.t === 'wreck' && m.i === 4) && last(F, E.id).v === -1, 'wreck not shared');
    console.log('✓ cars: running someone over throws them, a wrecked car is wrecked for everyone');
    E.ws.close(); F.ws.close();
    console.log('\nALL SERVER TESTS PASSED');
    srv.kill();
    process.exit(0);
  } catch (e) {
    console.error('TEST FAILED:', e.message);
    srv.kill();
    process.exit(1);
  }
})();
