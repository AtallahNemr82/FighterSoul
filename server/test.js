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
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT, COUNTDOWN: '1', TEAM_WAIT: '2', BOTS: '0', HOLD: '0' }, stdio: 'inherit' });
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
    // zombies: E's game runs one next to F
    const stay = async () => { sE({ t: 'state', p: [ep[0], 0, ep[2]], yaw: 0, pitch: 0, w: 'pistol', v: -1, vy: 0, vs: 0 }); sF({ t: 'state', p: [ep[0] + 1, 0, ep[2]], yaw: 0, pitch: 0, w: 'pistol', v: -1, vy: 0, vs: 0 }); await sleep(120); };
    await stay();
    const zid = `${E.id}~1`;
    sE({ t: 'zs', l: [[zid, ep[0] + 2, 0, ep[2], 0, 'chase', 1], ['x~1', 0, 0, 0, 0, 'chase', 1]] }); await sleep(150);
    const zs = F.msgs.filter((m) => m.t === 'zs').pop();
    assert(zs && zs.l.length === 1 && zs.l[0][0] === zid, 'zombie not shown to the other player (or a faked one let through)');
    const zb = last(E, F.id); sE({ t: 'zclaw', id: F.id, z: zid }); await sleep(250); const za = last(E, F.id);
    assert(zb.hp + zb.sh - za.hp - za.sh === 12, 'claw did the wrong damage');
    sE({ t: 'zgrab', id: F.id, z: zid }); await sleep(150); assert(F.msgs.some((m) => m.t === 'zgrab' && m.z === zid), 'grab not passed on');
    sF({ t: 'zfree', z: zid }); sF({ t: 'zhit', z: zid, dmg: 50, d: [0, 1] }); await sleep(150);
    assert(E.msgs.some((m) => m.t === 'zfree') && E.msgs.some((m) => m.t === 'zhit' && m.dmg === 50), 'breaking free / shooting it not passed on');
    sF({ t: 'zbitten' }); await sleep(300); assert(E.msgs.some((m) => m.t === 'turn' && m.id === F.id), 'the bite was not shown to others');
    await sleep(5900); assert(E.msgs.some((m) => m.t === 'kill' || m.t === 'elim' || m.t === 'dead' || m.t === 'end'), 'bitten player never died');
    console.log('✓ zombies: seen by others, claws, grab / break free, a bite turns you and then you are out');
    E.ws.close(); F.ws.close();
    // ---- teams: duos with a code, others filled in, no friendly fire, the team wins together
    const guest = (name) => { const ws = new WebSocket(`ws://localhost:${PORT}`), p = { ws, name, msgs: [], id: null, start: null, s: (o) => ws.send(JSON.stringify(o)), last: (t) => p.msgs.filter((m) => m.t === t).pop() };
      ws.on('message', (d) => { const m = JSON.parse(d); p.msgs.push(m); if (m.t === 'welcome') p.id = m.id; if (m.t === 'start') p.start = m; }); ws.on('open', () => p.s({ t: 'hello', name, skin: 'kade', weapon: 'rifle' })); return p; };
    const [G, H2, I, J, K] = ['Gus', 'Hal', 'Ida', 'Joe', 'Kim'].map(guest);
    await sleep(400);
    G.s({ t: 'party', a: 'create', size: 2 }); await sleep(120);
    const code = G.last('party').code; assert(/^[A-Z]{4}$/.test(code), 'no team code');
    H2.s({ t: 'party', a: 'join', code: 'QQQQ' === code ? 'ZZZZ' : 'QQQQ' }); await sleep(100); assert.strictEqual(H2.last('partyerr').why, 'none');
    H2.s({ t: 'party', a: 'join', code: code.toLowerCase() }); await sleep(120);
    assert(G.last('party').members.length === 2 && H2.last('party').leader === G.id, 'friend not in the team');
    I.s({ t: 'party', a: 'join', code }); await sleep(100); assert.strictEqual(I.last('partyerr').why, 'full');
    H2.s({ t: 'party', a: 'start' }); await sleep(100); assert(!H2.last('queue'), 'only the leader starts');
    G.s({ t: 'party', a: 'start' }); await sleep(1500); assert(!G.start && G.last('queue').needed === 3, 'one team alone must not start');
    G.s({ t: 'unqueue' }); await sleep(100); assert(H2.last('queue').off, 'team did not stop together'); G.s({ t: 'party', a: 'start' });
    I.s({ t: 'queue', size: 2 }); J.s({ t: 'queue', size: 2 }); K.s({ t: 'queue', size: 1 });
    for (let i = 0; i < 40 && !(G.start && J.start); i++) await sleep(100);
    assert(G.start && H2.start && I.start && J.start && !K.start, 'duos did not start (or a solo player got in)');
    const tm = (p) => G.start.players.find((q) => q.id === p.id).team;
    assert(G.start.size === 2 && tm(G) === tm(H2) && tm(I) === tm(J) && tm(G) !== tm(I), 'wrong teams');
    const sp = (p) => G.start.players.find((q) => q.id === p.id).spawn;
    assert(Math.hypot(sp(G)[0] - sp(H2)[0], sp(G)[2] - sp(H2)[2]) < 3.5, 'teammates start apart');
    const fire = (a, b, n) => (async () => { const o = [sp(a)[0], 1, sp(a)[2]], v = [sp(b)[0] - o[0], 0, sp(b)[2] - o[2]], l = Math.hypot(...v); for (let i = 0; i < n; i++) { a.s({ t: 'shot', w: 'rifle', o, d: v.map((x) => x / l), hits: [{ id: b.id, head: false }] }); await sleep(260); } })();
    await fire(G, H2, 2); assert(!G.msgs.some((m) => m.t === 'hit' && m.target === H2.id), 'friendly fire!');
    // four seats in a car: one person per seat, and tyres / windows / knocked down things are the same on every screen
    const st = (p, o = {}) => p.s({ t: 'state', p: sp(p), yaw: 0, pitch: 0, ...o }), seen = (by, of) => G.msgs && by.msgs.filter((m) => m.t === 'snap' && m.players.some((q) => q.id === of.id)).pop().players.find((q) => q.id === of.id);
    st(G, { v: 7, vb: 1 }); st(H2, { sv: 7, ss: 1 }); await sleep(120); st(I, { sv: 7, ss: 1 }); await sleep(250);
    assert(seen(J, G).v === 7 && seen(J, H2).sv === 7 && seen(J, H2).ss === 1, 'driver or passenger not seen in the car');
    assert(I.last('seatdeny') && I.last('seatdeny').i === 7 && !(seen(J, I).sv >= 0), 'two people in one seat');
    st(I, { sv: 7, ss: 2 }); await sleep(250); assert(seen(J, I).sv === 7 && seen(J, I).ss === 2, 'free seat refused');
    G.s({ t: 'cdmg', i: 7, k: 't', n: 1 }); G.s({ t: 'cdmg', i: 7, k: 'x', n: 1 }); G.s({ t: 'cdmg', i: 7, k: 'g', n: 9 }); G.s({ t: 'prop', b: 3, k: 12 }); G.s({ t: 'prop', b: -3, k: 12 }); await sleep(150);
    assert(J.msgs.filter((m) => m.t === 'cdmg').length === 1 && J.last('cdmg').k === 't' && J.msgs.filter((m) => m.t === 'prop').length === 1 && J.last('prop').k === 12, 'car damage not passed on (or nonsense was)');
    st(I, { gl: 4, jt: 2 }); await sleep(250); assert(seen(J, I).gl === 4 && seen(J, I).jt === 2, 'glider / jet pack not seen');
    st(I, { gl: 'x', jt: 9 }); await sleep(250); assert(!seen(J, I).gl && !seen(J, I).jt, 'nonsense glider passed on');
    I.s({ t: 'loot', a: 'drop', n: 'jp.1', k: 'jetpack', p: sp(I) }); await sleep(120); assert(J.msgs.some((m) => m.t === 'loot' && m.a === 'drop' && m.k === 'jetpack'), 'dropped jet pack not seen');
    console.log('✓ gliders and jet packs: seen by the others, can be dropped');
    st(I, { sv: 7, ss: 2 }); await sleep(120);
    G.s({ t: 'wreck', i: 7 }); await sleep(250); assert([G, H2, I].every((p) => !(seen(J, p).sv >= 0) && !(seen(J, p).v >= 0)), 'still sitting in a wreck');
    console.log('✓ cars: four seats, one person each, tyres / windows / broken things shared, a wreck throws everybody out');
    I.ws.close(); await sleep(200); assert(!G.last('end'), 'ended while a whole team was still in');
    H2.ws.close(); await sleep(200); assert(!G.last('end'), 'ended although both teams have a player left');
    J.ws.close(); await sleep(250);
    const fin = G.last('end'); assert(fin && fin.team === tm(G) && fin.standings.filter((q) => q.place === 1).length === 2 && fin.standings.filter((q) => q.place === 2).length === 2, 'team result wrong');
    console.log('✓ teams: codes, full teams, leader starts, right teams, side by side, no friendly fire, team places');
    // two lone players in squads: after a while they play each other
    const [L1, L2] = ['Lee', 'Lou'].map(guest); await sleep(300); L1.s({ t: 'queue', size: 4 }); L2.s({ t: 'queue', size: 4 });
    await sleep(700); assert(L1.last('queue').soon != null && !L1.start); for (let i = 0; i < 60 && !L1.start; i++) await sleep(100);
    assert(L1.start && L1.start.players[0].team !== L1.start.players[1].team, 'the two should be opponents');
    console.log('✓ teams: nobody waits forever');
    for (const p of [G, K, L1, L2]) p.ws.close();
    console.log('\nALL SERVER TESTS PASSED');
    srv.kill();
    process.exit(0);
  } catch (e) {
    console.error('TEST FAILED:', e.message);
    srv.kill();
    process.exit(1);
  }
})();
