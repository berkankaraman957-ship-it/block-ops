'use strict';
/*
 * Automated server-side tests (no browser needed):
 *  1. Physics determinism (client prediction == server)
 *  2. Hitscan: chest / headshot / armour / wall-block / crate penetration / lag-compensation rewind
 *  3. Economy: buy rules, kill rewards, loss bonus
 *  4. Bomb: plant → defuse with kit
 *  5. Maps: every map valid (spawns free, both sites reachable by A* from both spawns)
 *  6. Grenades (HE damage + voxel destruction, flash blinding, smoke blocks bot vision), shotgun pellets
 *  7. Difficulty presets change bot damage
 *  8. Full bot-vs-bot match on EVERY map completes with halftime
 *  9. v3: molotov fire + smoke extinguish, C4 breach holes walls (never the border),
 *     accounts/store (rewards, purchases, cheating attempts), game modes, map vote
 * Run: node scripts/smoke-test.js
 */
const assert = require('assert');
const S = require('../shared/shared.js');
const Room = require('../server/Room.js');
const { Store } = require('../server/store.js');
const C = require('../shared/cosmetics.js');
const os = require('os');
const path = require('path');

let passed = 0;
const pending = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { passed++; console.log('  ✓', name); }, (e) => { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }));
      return;
    }
    passed++; console.log('  ✓', name);
  } catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
}
function fakeSocket(id) {
  const s = { id, events: [], join() {}, leave() {}, emit(ev, d) { s.events.push([ev, d]); } };
  s.volatile = { emit: s.emit };
  return s;
}
function makeRoom(opts) {
  const io = { to: () => ({ emit() {} }) };
  const r = new Room(io, 'TEST', () => {}, Object.assign({ map: 'dustgrid', difficulty: 'medium' }, opts || {}));
  clearInterval(r.timer);
  return r;
}
function aim(from, to) {
  const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const l = Math.hypot(...d);
  return S.dirToAngles([d[0] / l, d[1] / l, d[2] / l]);
}
function place(p, x, y, z) { p.x = x; p.y = y; p.z = z; p.vx = p.vy = p.vz = 0; p.onGround = true; p.history = []; }

console.log('BLOCK OPS smoke tests');

test('physics is deterministic between two simulations', () => {
  const w = new S.VoxelWorld(); S.generateMap(w, 'dustgrid');
  const a = { x: 32.5, y: 1, z: 5.5, vx: 0, vy: 0, vz: 0, onGround: true, crouch: false };
  const b = Object.assign({}, a);
  const rng = S.mulberry32(7);
  for (let i = 0; i < 600; i++) {
    const inp = { mx: Math.round((rng() * 2 - 1) * 100) / 100, mz: 1, yaw: Math.PI + (rng() - 0.5), b: rng() < 0.05 ? S.BTN.JUMP : 0 };
    S.stepPlayer(a, inp, 1 / 60, w, { speedMul: 0.86 });
    S.stepPlayer(b, inp, 1 / 60, w, { speedMul: 0.86 });
  }
  assert.strictEqual(a.x, b.x); assert.strictEqual(a.z, b.z); assert.strictEqual(a.y, b.y);
});

test('player cannot walk through walls', () => {
  const w = new S.VoxelWorld(); S.generateMap(w, 'dustgrid');
  const s = { x: 13.5, y: 1, z: 20.5, vx: 0, vy: 0, vz: 0, onGround: true, crouch: false };
  for (let i = 0; i < 300; i++) S.stepPlayer(s, { mx: 0, mz: 1, yaw: -Math.PI / 2, b: 0 }, 1 / 60, w, {}); // walk +x into B1 wall (x=15)
  assert.ok(s.x < 15 - S.CONFIG.PLAYER.RADIUS + 0.01, 'x=' + s.x);
});

function duel(weapon, victimArmor, helmet, targetPart, dist) {
  const r = makeRoom();
  r.phase = 'live';
  const sa = fakeSocket('a'), sv = fakeSocket('v');
  const a = r.addHuman(sa, 'A'); const v = r.addHuman(sv, 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT');
  a.alive = v.alive = true; a.hp = v.hp = 100;
  place(a, 32.5, 1, 15); place(v, 32.5, 1, 15 + (dist || 10));
  v.armor = victimArmor; v.helmet = helmet;
  a.weapons[1] = { id: weapon, ammo: S.WEAPONS[weapon].mag, reserve: 90 }; a.slot = 1; a.drawEnd = 0;
  const eye = [a.x, a.y + S.CONFIG.PLAYER.EYE, a.z];
  const ty = targetPart === 'head' ? v.y + 1.7 : v.y + 1.1;
  const ang = aim(eye, [v.x, ty, v.z]);
  r.onShoot(a, { seq: 1, yaw: ang.yaw, pitch: ang.pitch, ri: 0, t: r.now() });
  return { r, a, v, sa, sv };
}

test('rifle body shot deals expected damage (no armour)', () => {
  const { v } = duel('krait', 0, false, 'chest');
  const expected = Math.round(36 * Math.pow(0.98, 10 / 10));
  assert.strictEqual(100 - v.hp, expected);
});
test('armour reduces body damage', () => {
  const { v } = duel('krait', 100, false, 'chest');
  assert.ok(100 - v.hp < 36 && 100 - v.hp >= 26, 'dmg ' + (100 - v.hp));
  assert.ok(v.armor < 100);
});
test('Krait headshot kills through helmet (one-tap)', () => {
  const { v, a } = duel('krait', 100, true, 'head');
  assert.strictEqual(v.alive, false);
  assert.strictEqual(a.kills, 1);
  assert.strictEqual(a.money, S.DIFFICULTY.medium.startMoney + 300);
});
test('Sentinel headshot vs helmet does NOT one-tap', () => {
  const { v } = duel('sentinel', 100, true, 'head');
  assert.strictEqual(v.alive, true);
});
test('indestructible wall blocks bullets', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT');
  a.alive = v.alive = true;
  place(a, 12.5, 1, 20.5); place(v, 30.5, 1, 20.5); // B1 wall between (x 15..26)
  a.weapons[1] = { id: 'longshot', ammo: 5, reserve: 30 }; a.slot = 1; a.drawEnd = 0; a.scoped = 1;
  const eye = [a.x, a.y + 1.62, a.z];
  const ang = aim(eye, [v.x, v.y + 1.1, v.z]);
  r.onShoot(a, { seq: 1, yaw: ang.yaw, pitch: ang.pitch, ri: 0, t: r.now() });
  assert.strictEqual(v.hp, 100);
});
test('bullets penetrate a crate with reduced damage and damage the crate', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT');
  a.alive = v.alive = true;
  // crate at x 34..35, z 17..18, y 1..2  → shoot along z through it at x=34.5
  place(a, 34.5, 1, 13.5); place(v, 34.5, 1, 21.5);
  a.weapons[1] = { id: 'krait', ammo: 30, reserve: 90 }; a.slot = 1; a.drawEnd = 0;
  const eye = [a.x, a.y + 1.62, a.z];
  const ang = aim(eye, [v.x, v.y + 1.1, v.z]);
  r.onShoot(a, { seq: 1, yaw: ang.yaw, pitch: ang.pitch, ri: 0, t: r.now() });
  const dmg = 100 - v.hp;
  assert.ok(dmg > 0 && dmg < 30, 'wallbang dmg ' + dmg);
  assert.ok(r.blockHp.size > 0, 'crate took damage');
});
test('crate is destroyed after enough damage and broadcast', () => {
  const r = makeRoom();
  for (let i = 0; i < 10; i++) r.damageBlock(34, 1, 17, 30);
  assert.strictEqual(r.world.get(34, 1, 17), 0);
  assert.ok(r.pendingBlocks.some((b) => b[0] === 34 && b[2] === 17));
});
test('lag compensation: shot hits where victim WAS at client render time', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT');
  a.alive = v.alive = true;
  place(a, 32.5, 1, 15); place(v, 32.5, 1, 25);
  const now = r.now();
  v.history = [{ t: now - 200, x: 32.5, y: 1, z: 25, crouch: false }, { t: now - 50, x: 34.5, y: 1, z: 25, crouch: false }, { t: now, x: 35.5, y: 1, z: 25, crouch: false }];
  v.x = 35.5;
  a.weapons[1] = { id: 'krait', ammo: 30, reserve: 90 }; a.slot = 1; a.drawEnd = 0;
  a.srvRtt = 80; a.inLagCur = 80;   // an ordinary client: ping 80 ms, echoes the snapshots it saw
  const eye = [a.x, a.y + 1.62, a.z];
  const ang = aim(eye, [32.5, 2.1, 25]);
  r.onShoot(a, { seq: 1, yaw: ang.yaw, pitch: ang.pitch, ri: 0, t: now - 200 });
  assert.ok(v.hp < 100, 'rewound hit registered');
  // a client that leaves the echo out gets no extra rewind (it can't fake a bigger ping that way)
  a.inLagCur = null; a.srvRtt = 400; a.nextShotBy = null;
  v.hp = 100; v.alive = true;
  r.onShoot(a, { seq: 2, yaw: ang.yaw, pitch: ang.pitch, ri: 0, t: now - 200 });
  assert.strictEqual(v.hp, 100, 'no echo: no 200 ms rewind');
});
test('fire-rate limit rejects too-fast shots', () => {
  const { r, a, v } = duel('krait', 0, false, 'chest');
  const hp = v.hp;
  const eye = [a.x, a.y + 1.62, a.z];
  const ang = aim(eye, [v.x, v.y + 1.1, v.z]);
  r.onShoot(a, { seq: 2, yaw: ang.yaw, pitch: ang.pitch, ri: 1, t: r.now() });
  assert.strictEqual(v.hp, hp);
});
test('buy: rifle restricted by team and money', () => {
  const r = makeRoom(); r.phase = 'freeze'; r.buyEnd = r.now() + 10000;
  const s = fakeSocket('a'); const a = r.addHuman(s, 'A'); r.assignTeam(a, 'CT');
  r.spawn(a, 0); a.money = 3000;
  r.onBuy(a, 'krait');
  assert.strictEqual(a.weapons[1], null);
  r.onBuy(a, 'sentinel');
  assert.strictEqual(a.weapons[1].id, 'sentinel'); assert.strictEqual(a.money, 100);
  r.onBuy(a, 'helmet');
  assert.strictEqual(a.armor, 0, 'not enough money for helmet');
});
test('bomb: plant in site then defuse with kit → CT win + money', () => {
  const r = makeRoom();
  const t = r.addHuman(fakeSocket('t'), 'T1'), c = r.addHuman(fakeSocket('c'), 'C1');
  r.assignTeam(t, 'T'); r.assignTeam(c, 'CT');
  r.startMatch();
  t.alive = c.alive = true;
  r.bomb = { state: 'carried', carrier: t.id };
  r.phase = 'live'; r.phaseEnd = r.now() + 100000;
  place(t, 11.5, 1, 46.5);
  t.useHeld = true;
  const realNow = r.now.bind(r);
  let fake = realNow();
  r.now = () => fake;
  r.updateBomb(fake);
  fake += 3300; r.updateBomb(fake);
  assert.strictEqual(r.bomb.state, 'planted');
  t.useHeld = false;
  c.kit = true; place(c, 12, 1, 46.5); c.useHeld = true;
  r.updateBomb(fake);
  fake += 5100; r.updateBomb(fake);
  assert.strictEqual(r.bomb.state, 'defused');
  assert.strictEqual(r.phase, 'post');
  assert.strictEqual(r.score.CT, 1);
  assert.ok(t.money >= S.DIFFICULTY.medium.startMoney + 300 + 1400 + 800 - 1, 'T got plant + loss + plant bonus: ' + t.money);
});

for (const id of S.MAP_ORDER) {
  test(`map "${id}": spawns free, both sites reachable from both spawns`, () => {
    const m = S.getMap(id);
    const w = new S.VoxelWorld(); S.generateMap(w, id);
    const nav = S.buildNav(w);
    for (const t of ['T', 'CT']) for (const sp of m.spawns[t]) assert.ok(!S.boxCollides(w, sp[0], sp[1], sp[2], 1.8), `spawn ${t} ${sp}`);
    for (const site of ['A', 'B']) {
      const c = S.siteCenter(m, site);
      for (const t of ['T', 'CT']) assert.ok(S.navPath(nav, w, m.spawns[t][0][0], m.spawns[t][0][2], c[0], c[1]), `${t} → ${site}`);
    }
  });
}

test('HE grenade damages players behind it and destroys crates; walls block it', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V'), hidden = r.addHuman(fakeSocket('h'), 'H');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT'); r.assignTeam(hidden, 'CT');
  a.alive = v.alive = hidden.alive = true;
  place(a, 32.5, 1, 10); place(v, 34.5, 1, 15.5); place(hidden, 12.5, 1, 20.5);   // hidden is behind the B1 wall
  r.detonate({ id: 1, type: 'he', owner: a.id, x: 34.5, y: 1.2, z: 17.5, t0: 0 }, r.now());   // next to crate (34..35,17..18)
  assert.ok(v.hp < 100 && v.hp > 0, 'victim hurt: ' + v.hp);
  assert.strictEqual(hidden.hp, 100);
  assert.ok(r.pendingBlocks.length > 0, 'crate destroyed');
});
test('flashbang blinds a player looking at it, not one looking away', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), b = r.addHuman(fakeSocket('b'), 'B');
  r.assignTeam(a, 'T'); r.assignTeam(b, 'CT');
  a.alive = b.alive = true;
  place(a, 32.5, 1, 10); place(b, 32.5, 1, 20);
  a.yaw = Math.PI;  // a looks +z (towards the flash)
  b.yaw = Math.PI;  // b looks +z (away from the flash behind him)
  r.detonate({ id: 2, type: 'flash', owner: a.id, x: 32.5, y: 2, z: 14, t0: 0 }, r.now());
  const now = r.now();
  assert.ok(a.blindUntil - now > 2500, 'facing player fully blind');
  assert.ok(b.blindUntil - now < 1200, 'player looking away barely blind');
});
test('smoke cloud blocks line of sight', () => {
  const now = 10000;
  const smokes = [{ x: 32.5, y: 2, z: 20, t0: now - 3000 }];
  assert.strictEqual(S.smokeBlocks(smokes, [32.5, 2.6, 10], [32.5, 2.6, 30], now), true);
  assert.strictEqual(S.smokeBlocks(smokes, [20, 2.6, 10], [20, 2.6, 30], now), false);
});
test('shotgun fires 9 pellets and is deadly up close', () => {
  const { v } = duel('breacher', 0, false, 'chest', 4);
  assert.strictEqual(S.shotDirections(S.WEAPONS.breacher, 0, 0, [0, 0], 4, 1, 1).length, 9);
  assert.ok(100 - v.hp > 60 || !v.alive, 'close-range pump damage ' + (100 - v.hp));
});
test('difficulty: easy bots deal much less damage to humans than hard bots', () => {
  const dmgFor = (diff) => {
    const r = makeRoom({ difficulty: diff }); r.phase = 'live';
    const bot = r.addBot('T'), h = r.addHuman(fakeSocket('h'), 'H');
    r.assignTeam(h, 'CT'); bot.alive = h.alive = true;
    r.dealDamage(h, bot, 40, 'chest', 'krait');
    return 100 - h.hp;
  };
  assert.ok(dmgFor('easy') < dmgFor('hard') * 0.7, `easy ${dmgFor('easy')} vs hard ${dmgFor('hard')}`);
});

test('dropped weapons: death drops rifle, walking over picks it into an empty slot, E swaps', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V'), c = r.addHuman(fakeSocket('c'), 'C');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT'); r.assignTeam(c, 'T');
  a.alive = v.alive = c.alive = true;
  place(v, 32.5, 1, 20); place(a, 32.5, 1, 10); place(c, 40.5, 1, 8);
  v.weapons[1] = { id: 'sentinel', ammo: 17, reserve: 60 };
  r.killPlayer(v, a, 'krait', false);
  assert.strictEqual(r.drops.length, 1, 'rifle dropped');
  assert.strictEqual(r.drops[0].wid, 'sentinel');
  // let it fall, then walk A (empty slot 1) onto it
  for (let i = 0; i < 40; i++) r.updateDrops(r.now() + 2000, 1 / 30);
  place(a, r.drops[0].x, 1, r.drops[0].z);
  r.updateDrops(r.now() + 2000, 1 / 30);
  assert.ok(a.weapons[1] && a.weapons[1].id === 'sentinel' && a.weapons[1].ammo === 17, 'picked up with its ammo');
  assert.strictEqual(r.drops.length, 0);
  // A throws it (G), C has a krait and swaps with E
  r.onDropWeapon(a);
  assert.strictEqual(a.weapons[1], null);
  for (let i = 0; i < 40; i++) r.updateDrops(r.now() - 5000, 1 / 30);
  c.weapons[1] = { id: 'krait', ammo: 30, reserve: 90 };
  place(c, r.drops[0].x, 1, r.drops[0].z);
  r.onPickup(c, r.drops[0].id);
  assert.strictEqual(c.weapons[1].id, 'sentinel');
  assert.ok(r.drops.some((d) => d.wid === 'krait'), 'old weapon dropped on swap');
});
test('buying a weapon into an occupied slot drops the old one', () => {
  const r = makeRoom(); r.phase = 'freeze'; r.buyEnd = r.now() + 10000;
  const a = r.addHuman(fakeSocket('a'), 'A'); r.assignTeam(a, 'T'); r.spawn(a, 0); a.money = 9000;
  r.onBuy(a, 'viper'); r.onBuy(a, 'krait');
  assert.strictEqual(a.weapons[1].id, 'krait');
  assert.ok(r.drops.some((d) => d.wid === 'viper'));
});


// ------------------------------------------------------------------ v3.0
test('molotov burns players standing in it; smoke puts the fire out', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT'); a.alive = v.alive = true; a.hp = v.hp = 100;
  place(a, 32.5, 1, 6); place(v, 32.5, 1, 18);
  r.detonate({ type: 'molotov', owner: a.id, x: 32.5, y: 1.1, z: 18 }, r.now());
  assert.strictEqual(r.fires.length, 1, 'fire created');
  const t0 = r.now();
  for (let k = 1; k <= 8; k++) r.updateFires(t0 + k * 260);
  assert.ok(v.hp < 100 && v.hp > 0, 'victim burned: ' + v.hp);
  r.smokes.push({ id: 99, x: 32.5, y: 2, z: 18.5, t0: t0 - 1000 });
  r.updateFires(t0 + 3000);
  assert.strictEqual(r.fires.length, 0, 'smoke extinguished the fire');
});

test('C4 breach charge sticks to a wall, blows a hole in it, never the map border', () => {
  const r = makeRoom(); r.phase = 'live';
  const a = r.addHuman(fakeSocket('a'), 'A'); r.assignTeam(a, 'T'); a.alive = true;
  // dustgrid: B-block wall at x=15..26, z=12..38 (indestructible WALL)
  assert.strictEqual(r.world.get(15, 2, 16), S.BLOCK.WALL);
  const g = { x: 13.5, y: 2.5, z: 16.5, vx: 8, vy: 0, vz: 0, stick: true };
  for (let i = 0; i < 30 && !g.stuck; i++) S.stepGrenade(g, 1 / 30, r.world);
  assert.ok(g.stuck, 'charge stuck to the wall');
  r.detonate({ type: 'breach', owner: a.id, x: g.x, y: g.y, z: g.z }, r.now());
  assert.strictEqual(r.world.get(15, 2, 16), S.BLOCK.AIR, 'wall opened');
  assert.ok(r.navDirty, 'bots re-path through the new hole');
  r.detonate({ type: 'breach', owner: a.id, x: 0.9, y: 2.5, z: 30 }, r.now());
  assert.notStrictEqual(r.world.get(0, 2, 30), S.BLOCK.AIR, 'border stays intact');
  assert.notStrictEqual(r.world.get(14, 0, 16), S.BLOCK.AIR, 'floor stays intact');
});

function tmpStore() {
  const file = path.join(os.tmpdir(), 'blockops-test-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.json');
  return new Store({ url: '', key: '', file, flushMs: 60000 });
}
const TOKEN = 'abcdefghijklmnopqrstuvwxyz123456';

test('accounts: create / login / wrong token / rewards / buy / equip', () => {
  const st = tmpStore();
  return st.auth('ABC1234', TOKEN, 'Ali').then(async (res) => {
    assert.ok(res.ok && res.created, 'created');
    assert.strictEqual(res.profile.coins, C.COINS.NEW_ACCOUNT);
    const bad = await st.auth('ABC1234', 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', 'X');
    assert.ok(!bad.ok && bad.err === 'auth', 'stolen code rejected');
    const r1 = st.recordMatch('ABC1234', { result: 'win', mode: 'ranked', ranked: true, map: 'dustgrid', kills: 20, deaths: 10, assists: 3, hs: 8, mvps: 4, dmg: 2500, roundsWon: 13, score: [13, 7] });
    assert.ok(r1.xp > 500 && r1.coins <= C.COINS.MAX_PER_MATCH + r1.levelUps * C.COINS.LEVEL_UP, 'xp/coins ' + r1.xp + '/' + r1.coins);
    assert.ok(r1.rankDelta > 0 && r1.profile.rank_points > 1000, 'rank up');
    const ab = st.recordMatch('ABC1234', { result: 'abandon', mode: 'ranked', ranked: true, map: 'harbor', kills: 1, deaths: 5, assists: 0, hs: 0, mvps: 0, dmg: 100, roundsWon: 0, score: [2, 5] });
    assert.ok(ab.rankDelta < 0 && ab.coins === 0, 'abandon is punished');
    const coins = st.cached('ABC1234').coins;
    const LEG = 'krait_dragon_breath';
    const tooExpensive = st.buySkin('ABC1234', LEG);
    if (coins < C.SKINS[LEG].price) assert.ok(!tooExpensive.ok, 'cannot buy without coins');
    st.cached('ABC1234').coins = 5000;
    assert.ok(st.buySkin('ABC1234', LEG).ok);
    assert.ok(!st.buySkin('ABC1234', LEG).ok, 'no double purchase');
    assert.strictEqual(st.cached('ABC1234').coins, 5000 - C.SKINS[LEG].price);
    assert.ok(!st.equip('ABC1234', 'krait', 'krait_jade', S.WEAPONS).ok, 'cannot equip unowned skin');
    assert.ok(!st.equip('ABC1234', 'sentinel', LEG, S.WEAPONS).ok, 'a Krait skin cannot go on the Sentinel');
    assert.ok(st.equip('ABC1234', 'krait', LEG, S.WEAPONS).ok);
    assert.ok(!st.equip('ABC1234', 'he', LEG, S.WEAPONS).ok, 'grenades have no skins');
    assert.strictEqual(st.view('ABC1234').equipped.krait, LEG);
    for (const w of C.skinnable(S.WEAPONS)) assert.strictEqual(C.skinsFor(w).length, 5, 'collection of ' + w);
    assert.strictEqual(new Set(Object.values(C.SKINS).map((k) => k.weapon + k.name)).size, Object.keys(C.SKINS).length);
    assert.ok(!st.grantCoins('ABC1234', -50), 'negative grants refused');
    const h = await st.history('ABC1234', 10);
    assert.strictEqual(h.length, 2);
    const del = await st.deleteAccount('ABC1234', TOKEN);
    assert.ok(del.ok && !st.cached('ABC1234'));
    await st.close();
  });
});

test('skins are visual only: weapon stats identical with any cosmetic equipped', () => {
  const r1 = duel('krait', 0, false, 'chest');
  const r2 = (() => {
    const r = makeRoom(); r.phase = 'live';
    const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
    r.assignTeam(a, 'T'); r.assignTeam(v, 'CT'); a.alive = v.alive = true; a.hp = v.hp = 100;
    a.equip = { krait: 'diamond', agent: 'gold' };
    place(a, 32.5, 1, 15); place(v, 32.5, 1, 25);
    a.weapons[1] = { id: 'krait', ammo: 30, reserve: 90 }; a.slot = 1; a.drawEnd = 0;
    const eye = [a.x, a.y + S.CONFIG.PLAYER.EYE, a.z];
    const ang = aim(eye, [v.x, v.y + 1.1, v.z]);
    r.onShoot(a, { seq: 1, yaw: ang.yaw, pitch: ang.pitch, ri: 0, t: r.now() });
    return { v };
  })();
  assert.strictEqual(r1.v.hp, r2.v.hp);
});

test('death match: free buy, kills score, instant respawn with spawn protection', () => {
  const r = makeRoom({ mode: 'dm' });
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT');
  r.startMatch();
  assert.strictEqual(r.phase, 'live');
  assert.ok(r.onBuy(a, 'longshot') !== false && a.weapons[1].id === 'longshot', 'free AWP');
  v.protectUntil = 0;
  r.killPlayer(v, a, 'longshot', false);
  assert.strictEqual(r.score.T, 1, 'team kill counted');
  const now = r.now();
  r.updateRespawnMode(now + 2100);
  assert.ok(v.alive, 'respawned');
  assert.ok(v.protectUntil > now, 'spawn protection');
  const res = r.dealDamage(v, a, 50, 'chest', 'krait');
  assert.strictEqual(res.dealt, 0, 'protected');
  r.killPlayer(a, v, 'knife', false); r.updateRespawnMode(r.now() + 2100);
  assert.strictEqual(a.weapons[1] && a.weapons[1].id, 'longshot', 'loadout remembered');
});

test('gun game: every kill advances the ladder; last knife kill wins the match', () => {
  const events = [];
  const io = { to: () => ({ emit: (ev, d) => events.push([ev, d]) }) };
  const r = new Room(io, 'GG', () => {}, { map: 'dustgrid', mode: 'gungame' }); clearInterval(r.timer);
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  r.assignTeam(a, 'T'); r.assignTeam(v, 'CT'); r.startMatch();
  const L = S.MODES.gungame.ladder;
  assert.strictEqual(a.weapons[1].id, L[0]);
  for (let i = 0; i < L.length; i++) {
    v.alive = true; v.hp = 100; v.protectUntil = 0;
    r.killPlayer(v, a, L[Math.min(i, L.length - 1)], false);
    if (i < L.length - 1) assert.strictEqual(r.currentWeaponId(a), L[i + 1], 'step ' + i);
  }
  assert.strictEqual(r.phase, 'gameover');
  const over = events.find((e) => e[0] === 'over');
  assert.ok(over && over[1].w === 'T' && over[1].hl, 'winner announced');
});

test('1v1 duel: one player per team, preset loadout, no buying, no drops', () => {
  const r = makeRoom({ mode: 'duel' });
  const a = r.addHuman(fakeSocket('a'), 'A'), v = r.addHuman(fakeSocket('v'), 'V');
  assert.notStrictEqual(a.team, v.team);
  assert.strictEqual(r.addBot('T'), null, 'teams are full (1v1)');
  r.startMatch();
  const set = S.MODES.duel.sets[0];
  assert.strictEqual(a.weapons[1].id, set[0]); assert.strictEqual(a.weapons[2].id, set[1]);
  assert.ok(!r.canBuy(a), 'no market');
  r.phase = 'live';
  r.killPlayer(v, a, set[0], false);
  assert.strictEqual(r.drops.length, 0, 'no weapon drops');
  r.checkRoundEnd(r.now());
  assert.strictEqual(r.score[a.team], 1);
});

test('knife-only: knife is the only weapon', () => {
  const r = makeRoom({ mode: 'knife' });
  const a = r.addHuman(fakeSocket('a'), 'A'); r.assignTeam(a, 'T');
  r.startMatch();
  assert.ok(!a.weapons[1] && !a.weapons[2] && a.weapons[3].id === 'knife');
  assert.strictEqual(r.currentWeaponId(a), 'knife');
});

test('map vote: most-voted map is loaded next; rewards recorded once per match', () => {
  const st = tmpStore();
  const r = makeRoom({ store: st });
  return st.auth('VOTE123', TOKEN, 'V').then(() => {
    const sa = fakeSocket('a'), sb = fakeSocket('b');
    const a = r.addHuman(sa, 'A'), b = r.addHuman(sb, 'B');
    r.assignTeam(a, 'T'); r.assignTeam(b, 'CT');
    a.acct = 'VOTE123';
    r.startMatch();
    a.damageDealt = 120;   // took part (an AFK "win" is recorded as a draw)
    r.endMatch('T', null);
    assert.strictEqual(r.voteOpts.length, 3);
    const pick = r.voteOpts[2];
    r.onVote(a, pick); r.onVote(b, pick);
    assert.strictEqual(r.votedMap(), pick);
    assert.ok(sa.events.some((e) => e[0] === 'progress'), 'progress sent');
    r.removePlayer(a.id);    // leaving after the match is over is NOT an abandon
    assert.strictEqual(st.cached('VOTE123').stats.matches, 1);
    assert.strictEqual(st.cached('VOTE123').stats.wins, 1);
    return st.close();
  });
});

test('fair play: no side switching mid-match; spectating does not dodge a loss', () => {
  const st = tmpStore();
  return st.auth('FAIR123', TOKEN, 'Ali').then(() => {
    const r = makeRoom({ store: st });
    const a = r.addHuman(fakeSocket('a'), 'A'); r.assignTeam(a, 'T'); a.acct = 'FAIR123';
    const b = r.addHuman(fakeSocket('b'), 'B'); r.assignTeam(b, 'CT');
    assert.ok(!r.teamLocked(a, 'CT'), 'switching is free during warmup');
    r.startMatch();
    assert.ok(r.matchRunning());
    assert.ok(r.teamLocked(a, 'CT'), 'cannot jump to the other side mid-match');
    assert.ok(!r.teamLocked(a, 'T'));
    assert.ok(r.teamLocked(a, 'SPEC'), 'no hiding in spectator mid-match');
    r.assignTeam(a, 'SPEC');   // (e.g. a forced move) — the result still counts for the locked side
    assert.ok(r.teamLocked(a, 'CT'), 'spectator cannot then join the other side');
    r.score = { T: 3, CT: 13 };
    r.endMatch('CT', null);
    const sock = a.socket.events.find((e) => e[0] === 'progress');
    assert.ok(sock && sock[1].entry.r === 'loss', 'loss recorded for the side the player belonged to');
    assert.deepStrictEqual(sock[1].entry.sc, [3, 13]);
    return st.close();
  });
});

test('store: concurrent first logins for one new code create a single account', () => {
  const st = tmpStore();
  return Promise.all([st.auth('RACE123', TOKEN, 'A'), st.auth('RACE123', TOKEN, 'A')]).then(async ([x, y]) => {
    assert.ok(x.ok && y.ok);
    assert.strictEqual([x, y].filter((r) => r.created).length, 1, 'only one creation');
    const z = await st.auth('RACE123', 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', 'X');
    assert.ok(!z.ok, 'other token still rejected');
    return st.close();
  });
});

test('security: ids like "toString" / "constructor" never resolve (store, market, modes)', () => {
  const st = tmpStore();
  return st.auth('PROTO12', TOKEN, 'P').then(() => {
    for (const id of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
      assert.ok(!st.buySkin('PROTO12', id).ok, 'skin ' + id);
      assert.ok(!st.buyAgent('PROTO12', id).ok, 'agent ' + id);
    }
    assert.strictEqual(st.cached('PROTO12').coins, 300, 'coins untouched');
    assert.strictEqual(S.MODES.constructor, undefined);
    assert.strictEqual(S.WEAPONS.toString, undefined);
    const r = makeRoom({ mode: 'constructor' });
    assert.strictEqual(r.mode.id, 'comp');
    const p = r.addHuman(fakeSocket('m'), 'M'); r.assignTeam(p, 'T');
    const before = p.money;
    for (const id of ['constructor', 'toString', '__proto__']) r.onBuy(p, id);
    assert.strictEqual(p.money, before, 'money unchanged and finite');
    return st.close();
  });
});

test('security: a huge yaw is handled instantly (used to hang the server)', () => {
  const t = Date.now();
  for (const v of [1e12, 1e17, 1e300, -1e300]) { const a = S.wrapAngle(v); assert.ok(a >= -Math.PI && a <= Math.PI); }
  assert.ok(Date.now() - t < 50);
  const r = makeRoom();
  const p = r.addHuman(fakeSocket('y'), 'Y'); r.assignTeam(p, 'T');
  r.onInputs(p, [{ s: 1, y: 1e15, p: 0, x: 0, z: 1, b: 0 }]);
  assert.strictEqual(p.inputQueue.length, 0, 'absurd yaw rejected');
});

test('anti-cheat: lag compensation window comes from the server-measured ping', () => {
  const r = makeRoom({ mode: 'dm' });
  const a = r.addHuman(fakeSocket('att'), 'att'), v = r.addHuman(fakeSocket('vic'), 'vic');
  a.team = 'T'; v.team = 'CT'; r.phase = 'live';
  const shoot = (rtt) => {
    const now = r.now();
    a.alive = v.alive = true; a.hp = v.hp = 100; a.protectUntil = v.protectUntil = 0; a.srvRtt = rtt; a.srvJit = 0; a.inLagCur = rtt; a.inLagPrev = null; a.nextShotBy = null;
    a.x = 32.5; a.y = 1; a.z = 20; a.vx = a.vz = 0; a.onGround = true; a.crouch = false;
    a.weapons[1] = { id: 'longshot', ammo: 5, reserve: 10 }; a.slot = 1; a.drawEnd = 0; a.reloadEnd = 0; a.lastShot = -1e9; a.nextShot = 0; a.scoped = 1;
    v.history = [{ t: now - 300, x: 32.5, y: 1, z: 30, crouch: false }, { t: now - 235, x: 32.5, y: 1, z: 30, crouch: false }, { t: now, x: 35, y: 1, z: 30, crouch: false }];
    v.x = 35; v.y = 1; v.z = 30;
    const eye = [a.x, a.y + S.eyeHeight(a), a.z];
    const ang = aim(eye, [32.5, 2, 30]);
    r.onShoot(a, { seq: ++a.lastShotSeq + 1, yaw: ang.yaw, pitch: ang.pitch, t: now - 240 });
    return v.hp;
  };
  assert.strictEqual(shoot(2), 100, 'a 2 ms player cannot shoot where the enemy was 240 ms ago');
  assert.ok(shoot(700) < 100, 'a genuinely laggy player still gets full compensation');
  // claiming a huge ping no longer buys more than the 250 ms cap
  a.inLagCur = a.inLagPrev = null;
  assert.strictEqual(S.CONFIG.MAX_REWIND_MS, 250);
});

test('anti-cheat: spread is not predictable from data the client knows', () => {
  const r = makeRoom({ mode: 'dm' });
  const a = r.addHuman(fakeSocket('sp'), 'sp'); a.team = 'T'; r.phase = 'live';
  const ends = [];
  for (let i = 0; i < 2; i++) {
    a.alive = true; a.x = 32.5; a.y = 1; a.z = 20; a.vx = a.vz = 0; a.onGround = true; a.num = 7;
    a.weapons[1] = { id: 'ranger', ammo: 5, reserve: 10 }; a.slot = 1; a.drawEnd = 0; a.reloadEnd = 0; a.lastShot = -1e9; a.nextShotBy = null; a.recoilIdx = 0; a.scoped = 0;
    a.lastShotSeq = 0; a.socket.events.length = 0;
    r.onShoot(a, { seq: 1, yaw: 0, pitch: 0, t: r.now() });
    const ev = a.socket.events.find((e) => e[0] === 'shot');
    assert.ok(ev, 'the shooter gets its own shot event');
    ends.push(JSON.stringify(ev[1].e));
  }
  assert.notStrictEqual(ends[0], ends[1], 'same player number + same seq no longer give the same spread');
});

test('rewards: one account, one result per match; late joiners never inherit a win', () => {
  const st = tmpStore();
  return Promise.all([st.auth('ONEACC1', TOKEN, 'A'), st.auth('LATEJN1', TOKEN, 'L')]).then(() => {
    const r = makeRoom({ store: st });
    const a1 = r.addHuman(fakeSocket('a1'), 'A'); r.assignTeam(a1, 'T'); a1.acct = 'ONEACC1';
    const a2 = r.addHuman(fakeSocket('a2'), 'A2'); r.assignTeam(a2, 'CT'); a2.acct = 'ONEACC1';
    r.startMatch();
    const late = r.addHuman(fakeSocket('l'), 'L'); late.acct = 'LATEJN1';
    r.assignTeam(late, 'SPEC');
    r.matchStartAt = r.now() - 600000;   // pretend the match has run for 10 minutes …
    late.matchJoinAt = r.now() - 1000;    // … and the late player picked a side a second ago
    late.lockedTeam = 'T'; r.assignTeam(late, 'T');
    r.score = { T: 13, CT: 2 };
    r.endMatch('T', null);
    const prog = (s) => s.events.filter((e) => e[0] === 'progress');
    assert.strictEqual(prog(a1.socket).length + prog(a2.socket).length, 1, 'only one socket of the account is rewarded');
    assert.strictEqual(st.cached('ONEACC1').stats.matches, 1);
    assert.strictEqual(prog(late.socket)[0][1].entry.r, 'draw', 'no free win for a late joiner');
    return st.close();
  });
});

test('security: only this site, the apps, LAN and listed origins may open a game connection', () => {
  const { makeOriginCheck } = require('../server/origin.js');
  const ok = makeOriginCheck('https://friend.example');
  const H = 'blockops.example';
  for (const o of [undefined, 'https://blockops.example', 'capacitor://localhost', 'https://localhost', 'http://localhost:3000',
    'http://192.168.1.20:3000', 'http://10.0.0.5', 'http://172.20.1.1', 'https://friend.example']) assert.ok(ok(o, H), 'allowed: ' + o);
  for (const o of ['https://evil.example', 'http://10.evil.com', 'http://192.168.1.evil.com', 'http://172.15.0.1', 'http://8.8.8.8',
    'null', 'file://x', 'javascript:alert(1)', 'https://blockops.example.evil.com', 'http://999.1.1.1']) assert.ok(!ok(o, H), 'blocked: ' + o);
  assert.ok(makeOriginCheck('*')('https://anything.example', H), 'CORS_ORIGIN=* opens it up');
});

test('chat / names: profanity is masked, innocent words are untouched', () => {
  const { filter } = require('../server/profanity.js');
  for (const w of ['amk', 'siktir git', 'orospu', 'OROSPU çocuğu', 'f u c k', 'fuuuck you', 'piç', 's1kt1r', 'nigger', 'yarrak'])
    assert.ok(filter(w).flagged, 'flagged: ' + w);
  for (const w of ['оrospu', 'f\u0301uck', 's/i/k/t/i/r', 'orrospu', 'fuuck', 'piiç', 'amkk', 'ibné', '\uff46\uff55\uff43\uff4b'])
    assert.ok(filter(w).flagged, 'flagged (evasion): ' + w);
  for (const w of ['götürmek lazım', 'sikke topladım', 'amca geldi', 'shiitake', 'Scunthorpe', 'class', 'assume', 'iyi oyundu', 'A noktası',
    'I got it', 'sıkı dur', 'sıkıştım', 'nice pic'])
    assert.ok(!filter(w).flagged, 'clean: ' + w);
  const m = filter('siktir git noob').clean;
  assert.ok(!/siktir/i.test(m) && /\*/.test(m) && /noob/.test(m), 'only the bad word is masked: ' + m);
});

test('anti-cheat: shot sounds are not broadcast to far-away enemies', () => {
  const r = makeRoom({ mode: 'dm' });
  const a = r.addHuman(fakeSocket('sh'), 'SH'); r.assignTeam(a, 'T');
  const far = r.addHuman(fakeSocket('far'), 'FAR'); r.assignTeam(far, 'CT');
  const near = r.addHuman(fakeSocket('near'), 'NEAR'); r.assignTeam(near, 'CT');
  r.phase = 'live';
  for (const p of [a, far, near]) { p.alive = true; p.y = 1; p.onGround = true; }
  a.x = 10; a.z = 10; near.x = 14; near.z = 14; far.x = a.x + 200; far.z = a.z + 200;
  a.weapons[1] = { id: 'ranger', ammo: 5, reserve: 10 }; a.slot = 1; a.drawEnd = 0; a.reloadEnd = 0; a.lastShot = -1e9; a.nextShot = 0; a.recoilIdx = 0; a.scoped = 0; a.lastShotSeq = 0;
  r.onShoot(a, { seq: 1, yaw: Math.PI, pitch: 0, t: r.now() });   // aim away from both enemies
  const got = (p) => p.socket.events.some((e) => e[0] === 'shot');
  assert.ok(got(a), 'shooter sees own shot');
  assert.ok(got(near), 'nearby enemy hears it');
  assert.ok(!got(far), 'an enemy 280 m away gets nothing to triangulate');
});

test('competitive: 12-12 goes to MR3 overtime (16 wins, side swap after 3, $10000)', () => {
  const r = makeRoom({ mode: 'comp' });
  const a = r.addHuman(fakeSocket('ot'), 'OT'); r.assignTeam(a, 'T');
  r.startMatch();
  let ended = null; const endMatch = r.endMatch.bind(r); r.endMatch = (w) => { ended = w; };
  r.startRound = () => {};
  const roomEv = []; r.io = { to: () => ({ emit: (e, d) => roomEv.push([e, d]) }) };
  r.score = { T: 12, CT: 12 }; r.afterPost();
  assert.strictEqual(ended, null, '12-12 is not the end');
  assert.strictEqual(r.otBlock, 1); assert.strictEqual(a.money, 10000); assert.strictEqual(a.team, 'T', 'no swap at the start of overtime');
  assert.ok(roomEv.some((e) => e[0] === 'overtime'), 'everyone is told about overtime');
  r.score = { T: 14, CT: 13 }; r.afterPost();
  assert.strictEqual(a.team, 'CT', 'sides swap after 3 overtime rounds'); assert.deepStrictEqual(r.score, { T: 13, CT: 14 });
  r.score = { T: 15, CT: 13 }; r.afterPost(); assert.strictEqual(ended, null, '15 is not enough in OT 1');
  r.score = { T: 16, CT: 13 }; r.afterPost(); assert.strictEqual(ended, 'T', '16 wins overtime 1');
  ended = null; r.score = { T: 15, CT: 15 }; r.afterPost();
  assert.strictEqual(ended, null); assert.strictEqual(r.otBlock, 2, '15-15 → overtime 2 (first to 19)');
  r.score = { T: 18, CT: 17 }; r.afterPost(); assert.strictEqual(ended, null);
  r.score = { T: 19, CT: 17 }; r.afterPost(); assert.strictEqual(ended, 'T');
  ended = null; r.score = { T: 27, CT: 27 }; r.afterPost();
  assert.strictEqual(ended, 'DRAW', 'endless ties stop after the last overtime');
  assert.strictEqual(r.winTarget(10), 13);
  r.endMatch = endMatch;
  const k = makeRoom({ mode: 'knife' }); let kw = null; k.endMatch = (w) => { kw = w; }; k.startRound = () => {};
  k.score = { T: 7, CT: 8 }; k.afterPost(); assert.strictEqual(kw, 'CT', 'modes without overtime are unchanged');
});

test('anti-cheat: idle time banks no extra shot (no sniper double-tap), switching guns resets nothing', () => {
  const r = makeRoom({ mode: 'dm' });
  const a = r.addHuman(fakeSocket('ft'), 'FT'); r.assignTeam(a, 'T'); r.phase = 'live';
  a.alive = true; a.x = 32.5; a.y = 1; a.z = 20; a.onGround = true;
  a.weapons[1] = { id: 'longshot', ammo: 5, reserve: 10 }; a.slot = 1; a.drawEnd = 0; a.reloadEnd = 0; a.scoped = 0; a.lastShotSeq = 0;
  const interval = 60000 / S.WEAPONS.longshot.rpm;
  let t = 100000; r.now = () => t;
  const fire = () => { const before = a.weapons[1].ammo; r.onShoot(a, { seq: a.lastShotSeq + 1, yaw: 0, pitch: 0, t }); return a.weapons[1].ammo < before; };
  assert.ok(fire(), 'first shot');
  t += interval * 0.4; assert.ok(!fire(), 'second shot at 0.4 interval is refused');
  t += interval * 0.5; assert.ok(fire(), 'at 0.9 interval (jitter allowance) it is fine');
  a.slot = 2; a.slot = 1;
  t += interval * 0.3; assert.ok(!fire(), 'switching away and back does not reset the timer');
});

test('bomb: no shooting while planting / defusing; CT never sees a dropped bomb', () => {
  const r = makeRoom({ mode: 'comp' });
  const a = r.addHuman(fakeSocket('pl'), 'PL'); r.assignTeam(a, 'T'); r.phase = 'live';
  a.alive = true; a.x = 32.5; a.y = 1; a.z = 20; a.onGround = true;
  a.weapons[1] = { id: 'ranger', ammo: 5, reserve: 10 }; a.slot = 1; a.drawEnd = 0; a.reloadEnd = 0; a.scoped = 0; a.lastShotSeq = 0;
  a.planting = r.now() + 1;
  r.onShoot(a, { seq: 1, yaw: 0, pitch: 0, t: r.now() });
  assert.strictEqual(a.weapons[1].ammo, 5, 'no shot while planting');
  a.planting = 0;
  r.bomb = { state: 'dropped', x: 10, y: 1, z: 10 };
  assert.strictEqual(r.bombPublic(r.now(), 'CT').s, 'none');
  assert.strictEqual(r.bombPublic(r.now(), 'CT').x, undefined);
  assert.strictEqual(r.bombPublic(r.now(), 'T').s, 'dropped');
  r.bomb = { state: 'carried', carrier: a.id };
  assert.strictEqual(r.bombPublic(r.now(), 'CT').s, 'none', 'nor when it is picked up again');
});

test('info: enemy grenades only once seen; spectators lag 2.5 s; molotov damage points at the fire', () => {
  const r = makeRoom({ mode: 'comp' });
  const t1 = r.addHuman(fakeSocket('g1'), 'G1'); r.assignTeam(t1, 'T');
  const c1 = r.addHuman(fakeSocket('g2'), 'G2'); r.assignTeam(c1, 'CT');
  r.phase = 'live';
  t1.alive = c1.alive = true; t1.y = c1.y = 1;
  t1.x = 10; t1.z = 10; c1.x = 10 + 150; c1.z = 10 + 150;
  const g = { id: 1, type: 'he', team: 'T', x: 10, y: 2, z: 10.4 };
  assert.ok(r.nadeSeenBy('T', g, r.now()));
  assert.ok(!r.nadeSeenBy('CT', g, r.now()) || S.lineClear(r.world, [c1.x, 2.6, c1.z], [g.x, g.y, g.z]), 'far away and out of sight: unknown');
  c1.x = 12; c1.z = 12;
  assert.ok(r.nadeSeenBy('CT', g, r.now()), 'within 30 m: heard');
  const v = r.addHuman(fakeSocket('mv'), 'MV'); r.assignTeam(v, 'CT'); v.alive = true; v.hp = 100; v.x = 50; v.z = 50; v.y = 1;
  r.dealDamage(v, t1, 5, 'legs', 'molotov', [48, 1, 49]);
  const d = v.socket.events.find((e) => e[0] === 'dmg');
  assert.deepStrictEqual(d[1].f, [48, 49], 'direction of the fire, not of the thrower');
});

test('matches: AFK wins are draws, ranked fills both sides, spectators never abandon, a dropped player can come back', () => {
  const st = tmpStore();
  return Promise.all([st.auth('AFKWIN1', TOKEN, 'A'), st.auth('SPECAB1', TOKEN, 'S'), st.auth('BACKAG1', TOKEN, 'B')]).then(() => {
    const r = makeRoom({ store: st });
    const a = r.addHuman(fakeSocket('afk'), 'AFK'); r.assignTeam(a, 'T'); a.acct = 'AFKWIN1';
    r.startMatch(); r.endMatch('T', null);
    assert.strictEqual(st.cached('AFKWIN1').stats.wins, 0, 'no damage, kill or bomb work → not a win');

    const rk = makeRoom({ store: st, mode: 'ranked' });
    const h = rk.addHuman(fakeSocket('rk'), 'RK'); rk.assignTeam(h, 'T');
    rk.startMatch();
    assert.strictEqual(rk.teamCount('T'), 5); assert.strictEqual(rk.teamCount('CT'), 5);

    const r2 = makeRoom({ store: st });
    r2.addHuman(fakeSocket('x'), 'X');
    const sp = r2.addHuman(fakeSocket('sp'), 'SP'); r2.assignTeam(sp, 'SPEC'); sp.acct = 'SPECAB1';
    r2.startMatch();
    r2.removePlayer(sp.id); r2.flushLeavers();
    assert.strictEqual(st.cached('SPECAB1').stats.matches, 0, 'a spectator who leaves is not an abandon');

    const r3 = makeRoom({ store: st });
    r3.addHuman(fakeSocket('y'), 'Y');
    const b = r3.addHuman(fakeSocket('b1'), 'B'); r3.assignTeam(b, 'CT'); b.acct = 'BACKAG1';
    r3.startMatch(); b.kills = 4;
    r3.removePlayer(b.id);
    assert.ok(r3.hasLeaver('BACKAG1'));
    assert.strictEqual(st.cached('BACKAG1').stats.matches, 0, 'no abandon during the grace period');
    const b2 = r3.addHuman(fakeSocket('b2'), 'B'); b2.acct = 'BACKAG1';
    assert.ok(r3.restoreLeaver(b2, 'BACKAG1'));
    assert.strictEqual(b2.team, 'CT'); assert.strictEqual(b2.kills, 4);
    r3.endMatch('CT', null);
    assert.strictEqual(st.cached('BACKAG1').stats.wins, 1, 'came back and won');
    assert.strictEqual(st.cached('BACKAG1').stats.abandons || 0, 0);
    return st.close();
  });
});

test('gun game: a tie on time is a draw', () => {
  const r = makeRoom({ mode: 'gungame' });
  const a = r.addHuman(fakeSocket('gt'), 'GA'); r.assignTeam(a, 'T');
  const b = r.addHuman(fakeSocket('gu'), 'GB'); r.assignTeam(b, 'CT');
  r.startMatch(); r.phase = 'live';
  a.gg = b.gg = 3; a.kills = b.kills = 5;
  let w = null; r.endMatch = (x) => { w = x; };
  r.phaseEnd = r.now() - 1; r.tick();
  assert.strictEqual(w, 'DRAW');
});

test('rejoin: halftime swaps the absent too; filler bot leaves; leaving alive mid-round is a death; seat comes back', () => {
  const r = makeRoom({ mode: 'comp' });
  const a = r.addHuman(fakeSocket('ra'), 'RA'); r.assignTeam(a, 'T'); a.acct = 'RJACC01';
  const b = r.addHuman(fakeSocket('rb'), 'RB'); r.assignTeam(b, 'CT');
  r.startMatch(); r.phase = 'live';
  a.alive = b.alive = true; a.hp = 10; a.lastAttacker = b.id; a.lastAttackTime = r.now();
  const k0 = b.kills;
  r.removePlayer(a.id);
  assert.strictEqual(b.kills, k0 + 1, 'the enemy gets the kill');
  const filler = [...r.players.values()].find((q) => q.isBot && q.team === 'T');
  assert.ok(filler && filler.filler, 'an empty side gets a filler bot');
  r.startRound = () => {};
  r.score = { T: 8, CT: 4 };
  r.score = { T: 6, CT: 6 }; r.afterPost();   // halftime while A is away
  assert.strictEqual(b.team, 'T');
  const a2 = r.addHuman(fakeSocket('ra2'), 'RA'); a2.acct = 'RJACC01';
  r.phase = 'freeze';
  assert.ok(r.restoreLeaver(a2, 'RJACC01'));
  assert.strictEqual(a2.team, 'CT', 'comes back on the swapped side, against B');
  assert.strictEqual(a2.money, r.diff.startMoney, 'with halftime money');
  assert.strictEqual(a2.deaths, 1);
  assert.ok(!r.players.has(filler.id) || filler.leaveAtRoundEnd || filler.team !== 'CT', 'filler bot of that side goes');
});

test('ranked starts with a single human (server bots on both sides); no echo = no extra rewind; no DM re-buy', () => {
  Object.assign(S.CONFIG.ROUND, { WARMUP: 1 });
  const r = makeRoom({ mode: 'ranked' });
  const h = r.addHuman(fakeSocket('solo'), 'SOLO'); r.assignTeam(h, 'T');
  let t = r.now(); r.now = () => t;
  for (let i = 0; i < 40 && !r.matchRunning(); i++) { t += 100; r.tick(); }
  assert.ok(r.matchRunning(), 'solo ranked match starts');
  assert.strictEqual(r.teamCount('CT'), 5);
  const d = makeRoom({ mode: 'dm' });
  const p = d.addHuman(fakeSocket('dmb'), 'DMB'); d.assignTeam(p, 'T'); d.phase = 'live'; p.alive = true;
  d.onBuy(p, 'longshot');
  const first = p.weapons[1];
  d.onBuy(p, 'longshot');
  assert.strictEqual(p.weapons[1], first, 'buying the same gun again does not hand out a fresh copy');
});

test('security: real client address behind Cloudflare / Render, spoofed X-Forwarded-For ignored', () => {
  const { clientIp } = require('../server/clientip.js');
  assert.strictEqual(clientIp('10.1.2.3', '99.61.165.29, 104.22.17.40'), '99.61.165.29', 'Cloudflare edge skipped');
  assert.strictEqual(clientIp('10.1.2.3', '6.6.6.6, 99.61.165.29, 104.22.17.40'), '99.61.165.29', 'client-written front entries ignored');
  assert.strictEqual(clientIp('10.1.2.3', '6.6.6.6, 99.61.165.29'), '99.61.165.29');
  assert.strictEqual(clientIp('::ffff:127.0.0.1', ''), '127.0.0.1');
});

test('names: BOT look-alikes, invisible characters and emoji halves handled; ordinary names kept', () => {
  const { nameOrEmpty } = require('../server/names.js');
  for (const n of ['BOT Ali', 'BOT BOT Ali', 'B0T Ali', 'ΒΟΤ Ali', 'ʙᴏᴛ Ali', '[BOT] Ali', 'BOT|Ali', 'B O T Ali', 'BOT·Ali']) assert.strictEqual(nameOrEmpty(n), 'Ali', n);
  for (const n of ['807', '807 Kartal', 'Botan', 'Bot_Avcisi', 'SIKI', 'Ali']) assert.strictEqual(nameOrEmpty(n), n, n);
  assert.strictEqual(nameOrEmpty('Kartal\u{E0020}'), 'Kartal');
  assert.strictEqual(nameOrEmpty('\u3164\u3164'), '');
  assert.strictEqual(nameOrEmpty('★★★'), '');
  assert.strictEqual(nameOrEmpty('orospu'), '');
  assert.ok(!/[\ud800-\udbff]$/.test(nameOrEmpty('AAAAAAAAAAAAAAA😀')), 'never half an emoji');
  assert.strictEqual(nameOrEmpty({ toString: 1 }), '', 'odd input never throws');
});

test('chat filter: Turkish case rule and proper spellings', () => {
  const { filter } = require('../server/profanity.js');
  for (const w of ['amına koyim', 'amcık', 'ananın', 'götün', 'bacını', 'taşak', 'ꜰᴜᴄᴋ you', 'go\u0308t', 'pic\u0327', 'gö t', 'SHIT', 'AMINA', 'SİKTİR', 'oro\u{E0073}spu'])
    assert.ok(filter(w).flagged, 'flagged: ' + w);
  for (const w of ['SIK SIK OYNARIM', 'SIKI DURUN', 'SIKIŞTIM', 'SIKTI BENI', 'ok i am', 'B ye gel', 'g g w p', 'go go go'])
    assert.ok(!filter(w).flagged, 'clean: ' + w);
});

test('match flow: a living bot keeps its seat until the round ends; joining may not stack a side', () => {
  const r = makeRoom({ mode: 'comp' });
  for (let i = 0; i < 5; i++) r.addBot('T');
  r.addBot('CT');
  const h = r.addHuman(fakeSocket('st'), 'ST'); r.assignTeam(h, 'SPEC');
  r.startMatch(); r.phase = 'live';
  for (const q of r.players.values()) if (q.isBot) q.alive = true;
  assert.ok(r.assignTeam(h, 'T'));
  const leaving = [...r.players.values()].filter((q) => q.isBot && q.team === 'T' && q.leaveAtRoundEnd);
  assert.strictEqual(leaving.length, 1, 'one bot marked'); assert.ok(leaving[0].alive, 'and still alive this round');
  r.startRound();
  assert.ok(!r.players.has(leaving[0].id), 'gone at the next round');
  assert.strictEqual(r.teamCount('T'), 5);
});

test('round 4: leaving after the deciding round is no abandon; mid-air bomb lands; dc kill pays the gun; gun game one step per kill', () => {
  const st = tmpStore();
  return st.auth('LASTPST1', TOKEN, 'L').then(() => {
    const r = makeRoom({ store: st, mode: 'comp' });
    const a = r.addHuman(fakeSocket('lp'), 'LP'); r.assignTeam(a, 'T'); a.acct = 'LASTPST1';
    const b = r.addHuman(fakeSocket('lq'), 'LQ'); r.assignTeam(b, 'CT');
    r.startMatch(); a.kills = 20; a.damageDealt = 2000;
    r.score = { T: 13, CT: 3 }; r.phase = 'post';
    r.removePlayer(a.id);
    assert.strictEqual(st.cached('LASTPST1').stats.wins, 1, 'recorded as the win it was');
    assert.ok(!r.hasLeaver('LASTPST1'));
    // bomb dropped by a carrier shot mid-air lands on the ground
    r.phase = 'live'; b.alive = true; b.team = 'T'; r.bomb = { state: 'carried', carrier: b.id };
    b.x = 32.5; b.z = 32.5; b.y = 1; while (r.world.isSolid(32, Math.floor(b.y), 32)) b.y++;
    const ground = b.y; b.y = ground + 2.4;
    r.dropBombIfCarrier(b);
    assert.ok(r.bomb.y <= ground + 0.01, 'bomb on the ground, not at ' + r.bomb.y);
    // disconnect kill: rifle money, not the knife bonus
    const c = makeRoom({ mode: 'comp' });
    const k = c.addHuman(fakeSocket('k1'), 'K'); c.assignTeam(k, 'T');
    const v = c.addHuman(fakeSocket('v1'), 'V'); c.assignTeam(v, 'CT');
    c.startMatch(); c.phase = 'live'; k.alive = v.alive = true;
    k.weapons[1] = { id: 'krait', ammo: 30, reserve: 90 }; k.slot = 1;
    v.lastAttacker = k.id; v.lastAttackTime = c.now();
    const m0 = k.money; c.removePlayer(v.id);
    assert.strictEqual(k.money - m0, S.WEAPONS.krait.killReward);
    // gun game: a second kill with the old gun does not jump a step
    const g = makeRoom({ mode: 'gungame' });
    const ga = g.addHuman(fakeSocket('ga'), 'GA'); g.assignTeam(ga, 'T');
    const gv = g.addHuman(fakeSocket('gv'), 'GV'); g.assignTeam(gv, 'CT');
    ga.gg = 3; const L = g.mode.ladder;
    g.gunGameAdvance(ga, gv, L[3]); g.gunGameAdvance(ga, gv, L[3]);
    assert.strictEqual(ga.gg, 4);
    return st.close();
  });
});

test('round 4: returning in freeze goes straight to the own side; absent players earn round money; old drops cleared', () => {
  const r = makeRoom({ mode: 'comp' });
  const a = r.addHuman(fakeSocket('rf'), 'RF'); r.assignTeam(a, 'T'); a.acct = 'RFACC01';
  for (let i = 0; i < 4; i++) r.addBot('T');
  for (let i = 0; i < 4; i++) r.addBot('CT');
  r.startMatch(); r.phase = 'freeze';
  const d0 = a.deaths, m0 = a.money;
  r.removePlayer(a.id);
  r.phase = 'live'; r.endRound('T', 'elim');
  const a2 = r.addHuman(fakeSocket('rf2'), 'RF', 'SPEC'); a2.acct = 'RFACC01';
  const kills = []; r.io = { to: () => ({ emit: (e, d) => { if (e === 'kill') kills.push(d); } }) };
  r.phase = 'freeze';
  assert.ok(r.restoreLeaver(a2, 'RFACC01'));
  assert.strictEqual(a2.team, 'T'); assert.strictEqual(a2.deaths, d0, 'no extra death');
  assert.strictEqual(kills.length, 0, 'no "suicide" in the feed');
  assert.ok(a2.money > m0, 'got the round win money while away');
  r.drops.push({ id: 99, wid: 'krait', x: 5, y: 1, z: 5 });
  r.phase = 'gameover'; r.phaseEnd = r.now() - 1; r.tick();
  assert.strictEqual(r.drops.length, 0);
});

test('round 4 anti-cheat: wall jiggle sees nothing; post phase filtered; fire stops at walls; silent aim refused', () => {
  const r = makeRoom({ mode: 'comp' });
  const a = r.addHuman(fakeSocket('jg'), 'JG'); r.assignTeam(a, 'T');
  const e = r.addHuman(fakeSocket('je'), 'JE'); r.assignTeam(e, 'CT');
  r.startMatch(); r.phase = 'live';
  // open floor, one wall x=40 from z 20..40, full height
  for (let x = 30; x < 52; x++) for (let z = 18; z < 44; z++) for (let y = 1; y < 8; y++) r.world.set(x, y, z, 0);
  for (let z = 18; z < 44; z++) for (let y = 1; y < 8; y++) r.world.set(40, y, z, S.BLOCK.STONE || 1);
  for (const p of [a, e]) { p.alive = true; p.hp = 100; p.y = 1; p.onGround = true; }
  a.x = 39.6; a.z = 30.5; a.vx = 7.4; a.vz = 0;   // running into the wall
  e.x = 44.5; e.z = 30.5; e.vx = e.vz = 0;
  r.visMemo = null; r.visCache = null;
  assert.ok(!r.visibleEnemiesNow('T', r.now()).has(e.id), 'running into a wall does not see through it');
  r.phase = 'post'; r.visCache = null;
  const v = r.visibleEnemies('T', r.now());
  assert.ok(v && !v.has(e.id), 'results pause: still filtered');
  // molotov on this side of the wall does not burn the other side
  r.phase = 'live';
  r.fires = [{ id: 1, x: 39.2, y: 1, z: 30.5, t0: r.now(), lastDmg: 0, owner: a.id, team: 'T' }];
  e.x = 40.9; e.z = 30.5;
  r.updateFires(r.now() + 1000);
  assert.strictEqual(e.hp, 100, 'no fire damage through the wall');
  // silent aim: shot direction far from the view in the last input
  a.lastRecvYaw = 0; a.lastRecvPitch = 0; a.x = 35.5; a.vx = 0;
  a.weapons[1] = { id: 'krait', ammo: 30, reserve: 90 }; a.slot = 1; a.drawEnd = 0; a.reloadEnd = 0;
  r.onShoot(a, { seq: 9, yaw: Math.PI, pitch: 0, t: r.now() });
  assert.strictEqual(a.weapons[1].ammo, 30, 'a shot behind the back is refused');
  r.onShoot(a, { seq: 10, yaw: 0.3, pitch: 0.1, t: r.now() });
  assert.strictEqual(a.weapons[1].ammo, 29, 'a quick flick still fires');
});

test('round 4 rewards: matches against bots only pay a quarter, no win bonus', () => {
  const st = tmpStore();
  return Promise.all([st.auth('BOTFARM1', TOKEN, 'B'), st.auth('HUMWIN01', TOKEN, 'H')]).then(() => {
    const r = makeRoom({ store: st, mode: 'duel' });
    const a = r.addHuman(fakeSocket('bf'), 'BF'); r.assignTeam(a, 'T'); a.acct = 'BOTFARM1';
    r.addBot('CT');
    r.startMatch(); a.kills = 8; a.damageDealt = 900; a.roundsWon = 8; a.mvps = 5;
    r.endMatch('T', null);
    const botXp = st.cached('BOTFARM1').xp;
    const r2 = makeRoom({ store: st, mode: 'duel' });
    const h = r2.addHuman(fakeSocket('hw'), 'HW'); r2.assignTeam(h, 'T'); h.acct = 'HUMWIN01';
    const o = r2.addHuman(fakeSocket('ho'), 'HO'); r2.assignTeam(o, 'CT'); o.acct = 'HUMOPP01';   // a real (account) opponent
    r2.startMatch(); h.kills = 8; h.damageDealt = 900; h.roundsWon = 8; h.mvps = 5;
    r2.endMatch('T', null);
    assert.ok(botXp * 3 < st.cached('HUMWIN01').xp, `bots ${botXp} vs humans ${st.cached('HUMWIN01').xp}`);
    // a guest who drops in on the other side for a moment does not lift the cut
    const r3 = makeRoom({ store: st, mode: 'duel' });
    const f = r3.addHuman(fakeSocket('gf'), 'GF'); r3.assignTeam(f, 'T'); f.acct = 'BOTFARM1';
    const g = r3.addHuman(fakeSocket('gg'), 'GG'); r3.assignTeam(g, 'CT');
    r3.startMatch(); r3.removePlayer(g.id);
    assert.ok(!r3.hasRealFoe(f, 'CT'), 'guest tab that left is no opponent');
    return st.close();
  });
});

test('anti-cheat statistics: an instant-reaction lock-on match is flagged, a normal one is not; bans', () => {
  const AC = require('../server/anticheat.js');
  const human = { id: 'h', kills: 12, headshots: 4, ac: { shots: 160, hits: 52, heads: 9, reacts: [260, 310, 240, 400, 280, 220, 350, 300, 270, 330, 290], reacted: new Set() } };
  assert.strictEqual(AC.verdict(human), null, 'ordinary match: nothing');
  const bot = { id: 'b', kills: 22, headshots: 20, ac: { shots: 120, hits: 110, heads: 90, reacts: [20, 35, 15, 40, 25, 30, 10, 22, 28, 18, 33], reacted: new Set() } };
  const v = AC.verdict(bot);
  assert.ok(v && /tepki/.test(v.why) && /kafa/.test(v.why) && /isabet/.test(v.why), JSON.stringify(v));
  // reaction measured from the sighting minus the round trip
  const p = { id: 'x', isBot: false, inLagCur: 60 };
  AC.onHit(p, { id: 'v' }, 1000, 1300);
  AC.onHit(p, { id: 'v' }, 1000, 1500);   // same sighting: counted once
  assert.deepStrictEqual(p.ac.reacts, [240]);
  // flags reach the store; bans
  const st = tmpStore();
  st.flag({ code: 'AIMBOT01', name: 'X', room: 'R', mode: 'comp', why: 'test' });
  assert.strictEqual(st.flags[0].code, 'AIMBOT01');
  return st.ban('AIMBOT01', 'hile', 7).then(() => {
    assert.ok(st.banOf('AIMBOT01'));
    assert.ok(Date.parse(st.banOf('AIMBOT01').until) > Date.now() + 6 * 86400e3);
    return st.unban('AIMBOT01');
  }).then(() => { assert.strictEqual(st.banOf('AIMBOT01'), null); return st.close(); });
});

test('accounts: a banned account cannot log in; a deleted code stays retired; IPv6 limits per /64', () => {
  const { netKey } = require('../server/clientip.js');
  assert.strictEqual(netKey('2a02:1:2:3:4::5'), netKey('2a02:1:2:3:ffff::9'));
  assert.notStrictEqual(netKey('2a02:1:2:3::1'), netKey('2a02:1:2:4::1'));
  assert.strictEqual(netKey('::ffff:1.2.3.4'), '1.2.3.4');
  const st = tmpStore();
  return st.auth('BANNED01', TOKEN, 'B').then(() => st.ban('BANNED01', 'hile', 0)).then(() => st.auth('BANNED01', TOKEN, 'B')).then((r) => {
    assert.strictEqual(r.err, 'banned');
    return st.auth('GONEACC1', TOKEN, 'G');
  }).then(() => st.deleteAccount('GONEACC1', TOKEN)).then((d) => {
    assert.ok(d.ok);
    return st.auth('GONEACC1', 'zyxwvutsrqponmlkjihgfedcba654321', 'Taklitçi');
  }).then((r) => {
    assert.ok(!r.ok, 'nobody can re-open a deleted code');
    assert.ok(!st.listBans().some((b) => b.code === 'GONEACC1'), 'retired codes are not listed as bans');
    return st.close();
  });
});

for (const mapId of S.MAP_ORDER) {
  test(`full 10-bot match on ${mapId} completes with a winner`, () => {
    Object.assign(S.CONFIG.ROUND, { WARMUP: 1, FREEZE: 1, POST: 1, GAMEOVER: 1, LIVE: 90 });
    const events = [];
    const io = { to: () => ({ emit: (ev, d) => events.push([ev, d]) }) };
    const r = new Room(io, 'SIM', () => {}, { map: mapId, difficulty: 'medium' });
    clearInterval(r.timer);
    const watcher = r.addHuman(fakeSocket('w'), 'W'); r.assignTeam(watcher, 'SPEC');
    for (let i = 0; i < 5; i++) { r.addBot('T'); r.addBot('CT'); }
    let virtual = Date.now();
    const realDate = Date.now;
    Date.now = () => virtual;
    try {
      for (let i = 0; i < 30 * 60 * 75 && !events.some((e) => e[0] === 'over'); i++) { virtual += 1000 / 30; r.tick(); }
    } finally { Date.now = realDate; }
    const over = events.find((e) => e[0] === 'over');
    assert.ok(over, 'match ended (phase ' + r.phase + ', score ' + JSON.stringify(r.score) + ')');
    const ends = events.filter((e) => e[0] === 'rend').map((e) => e[1].r);
    console.log('     final', JSON.stringify(over[1].sc), 'rounds', ends.length, 'halftime', events.some((e) => e[0] === 'half'),
      JSON.stringify(ends.reduce((m, x) => (m[x] = (m[x] || 0) + 1, m), {})), 'grenades', events.filter((e) => e[0] === 'nade').length);
  });
}

Promise.all(pending).then(() => console.log(`\n${passed} test geçti${process.exitCode ? ', bazı testler BAŞARISIZ' : ''}.`));
