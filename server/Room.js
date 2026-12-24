'use strict';
/*
 * Room — one authoritative 5v5 match.
 * - Fixed-rate tick (CONFIG.TICK_RATE): consumes queued client inputs with a real-time
 *   budget (anti speed-hack), runs shared physics, records position history.
 * - Lag-compensated hit detection: shooter's view angles + seeded spread/recoil/pellets are
 *   re-simulated on the server; victims are rewound to the client's render time.
 * - CS-style competitive loop: warmup → freeze/buy → live → post, MR12, halftime swap, MR3 overtime,
 *   economy with loss bonus, bomb plant/defuse, destructible voxels.
 * - Grenades (HE / flash / smoke) simulated server-side with voxel bouncing.
 * - Per-room map (rotates after every match) and difficulty preset.
 */
const crypto = require('crypto');
const S = require('../shared/shared.js');
const BotBrain = require('./Bot');

const { CONFIG, WEAPONS, ITEMS, BLOCK, BLOCK_INFO, BTN, DIFFICULTY, MODES, GRENADE_ORDER } = S;
const COS = require('../shared/cosmetics.js');
const RESPAWN_MS = 2000, PROTECT_MS = 1500, FIRE_TICK_MS = 250;
const emptyNades = () => ({ he: 0, flash: 0, smoke: 0, molotov: 0, breach: 0 });
const R = CONFIG.ROUND, E = CONFIG.ECON, BB = CONFIG.BOMB, GN = CONFIG.GRENADE;
const AC = require('./anticheat');
const SPEC_DELAY = 2500;   // ms a spectator lags behind live rounds
const REJOIN_GRACE = +process.env.REJOIN_GRACE_MS || 75000;   // a dropped player may come back this long without an abandon

const BOT_NAMES = ['Ayaz', 'Kartal', 'Bora', 'Toprak', 'Demir', 'Atlas', 'Poyraz', 'Tuna', 'Yiğit', 'Arda', 'Kaya', 'Alp', 'Doruk', 'Efe'];
let numCounter = 1;
let nadeCounter = 1;
let dropCounter = 1;
let fireCounter = 1;
const MAX_DROPS = 30;
const PICKUP_RANGE = 1.25;

const r2 = (v) => Math.round(v * 100) / 100;
// stable, non-reversible per-account key so players can block someone across matches
// without the account code (which grants friend/presence lookups) being sent to everyone
const BLOCK_SALT = process.env.BLOCK_SALT || process.env.SUPABASE_SERVICE_KEY || crypto.randomBytes(16).toString('hex');
const blockKey = (acct) => crypto.createHmac('sha256', BLOCK_SALT).update(acct).digest('base64url').slice(0, 12);
const r3 = (v) => Math.round(v * 1000) / 1000;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

class Room {
  constructor(io, id, onEmpty, opts) {
    opts = opts || {};
    this.io = io;
    this.id = id;
    this.onEmpty = onEmpty;
    this.players = new Map();
    this.bots = new Map();
    this.diff = DIFFICULTY[opts.difficulty] || DIFFICULTY.medium;
    this.mode = MODES[opts.mode] || MODES.comp;
    this.perTeam = this.mode.perTeam;
    this.store = opts.store || null;
    this.fires = [];
    this.voteOpts = null;
    this.votes = new Map();
    this.clutch = {};
    this.world = new S.VoxelWorld();
    this.loadMap(S.MAPS[opts.map] ? opts.map : S.MAP_ORDER[0]);
    this.startTime = Date.now();
    this.phase = 'warmup';
    this.phaseEnd = 0;
    this.roundStart = 0;
    this.buyEnd = 0;
    this.round = 0;
    this.score = { T: 0, CT: 0 };
    this.lossStreak = { T: 0, CT: 0 };
    this.bomb = { state: 'none' };
    this.botPlan = { site: 'A' };
    this.nades = [];
    this.smokes = [];
    this.drops = [];
    this.tickCount = 0;
    this.lastTickReal = Date.now();
    this.timer = setInterval(() => this.safeTick(), 1000 / CONFIG.TICK_RATE);
  }

  now() { return Date.now() - this.startTime; }

  destroy() {
    this.flushLeavers();
    clearInterval(this.timer);
    this.players.clear();
    this.bots.clear();
  }

  loadMap(id) {
    this.mapId = id;
    this.map = S.getMap(id);
    S.generateMap(this.world, id);
    this.baseData = this.world.data.slice();
    this.blockHp = new Map();
    this.pendingBlocks = [];
    this.nav = S.buildNav(this.world);
    this.navVersion = (this.navVersion || 0) + 1;
  }

  // -------------------------------------------------------------------------
  // PLAYER MANAGEMENT
  // -------------------------------------------------------------------------
  humanCount() { let n = 0; for (const p of this.players.values()) if (!p.isBot) n++; return n; }
  teamCount(team) { let n = 0; for (const p of this.players.values()) if (p.team === team && !p.leaveAtRoundEnd) n++; return n; }
  aliveCount(team) { let n = 0; for (const p of this.players.values()) if (p.team === team && p.alive) n++; return n; }

  createPlayer(id, name, isBot, socket) {
    return {
      id, num: numCounter++, name, isBot, socket, team: 'SPEC',
      x: 32.5, y: 1, z: 32.5, vx: 0, vy: 0, vz: 0, onGround: true, crouch: false, yaw: 0, pitch: 0,
      alive: false, hp: 100, armor: 0, helmet: false, kit: false, money: this.diff.startMoney,
      weapons: { 1: null, 2: null, 3: { id: 'knife', ammo: 0, reserve: 0 } },
      nades: emptyNades(), nadeSel: 'he',
      slot: 3, prevSlot: 2, drawEnd: 0, reloadEnd: 0, lastShot: -1e9, recoilIdx: 0, lastShotSeq: 0, scoped: 0,
      inputQueue: [], lastSeq: 0, budget: 0, buttons: 0, useHeld: false, history: [],
      kills: 0, deaths: 0, assists: 0, mvps: 0, roundKills: 0, dmgBy: new Map(), damageDealt: 0, headshots: 0,
      respawnAt: 0, ping: 0, lastAttacker: null, lastAttackTime: 0, blindUntil: 0,
      acct: null, equip: {}, level: 0, rankId: '', gg: 0, lockedTeam: null, roundsWon: 0, protectUntil: 0, recorded: false, dmLoad: {}, fireAcc: 0
    };
  }

  addHuman(socket, name, team) {
    // two people with the same name in one room = easy impersonation in chat: number the newcomer
    const taken = new Set([...this.players.values()].map((q) => q.name.toLowerCase()));
    if (taken.has(name.toLowerCase())) {
      let i = 2;
      while (taken.has((name.slice(0, 13) + '#' + i).toLowerCase())) i++;
      name = name.slice(0, 13) + '#' + i;
    }
    const p = this.createPlayer(socket.id, name, false, socket);
    this.players.set(p.id, p);
    socket.join(this.id);
    this.assignTeam(p, team || this.autoTeam());   // a returning player waits as a spectator for their own seat
    return p;
  }

  addBot(team) {
    const t = team === 'T' || team === 'CT' ? team : this.autoTeam();
    if (!t || t === 'SPEC' || this.teamCount(t) >= this.perTeam) return null;
    const used = new Set([...this.players.values()].map((p) => p.name));
    const base = BOT_NAMES.find((n) => !used.has('BOT ' + n)) || ('X' + numCounter);
    const id = 'bot_' + numCounter + '_' + Math.random().toString(36).slice(2, 6);
    const p = this.createPlayer(id, 'BOT ' + base, true, null);
    // bots show off a random cosmetic now and then (purely visual)
    p.equip = {};
    for (const wid of Object.keys(COS.COLLECTIONS)) {
      const list = COS.skinsFor(wid);
      if (Math.random() < 0.3) p.equip[wid] = list[Math.floor(Math.random() * list.length)].id;
    }
    this.players.set(id, p);
    this.bots.set(id, new BotBrain(this, p));
    this.assignTeam(p, t);
    this.broadcastMsg(`${p.name} ${t === 'T' ? 'Saldırı' : 'Savunma'} takımına katıldı`);
    return p;
  }

  kickBots() { for (const id of [...this.bots.keys()]) this.removePlayer(id); }

  /** seats kept for players of this side who dropped and may still come back */
  reserved(team) { let n = 0; if (this.leavers) for (const e of this.leavers.values()) if (e.p.lockedTeam === team) n++; return n; }
  autoTeam() {
    const t = this.teamCount('T') + this.reserved('T'), ct = this.teamCount('CT') + this.reserved('CT');
    if (t >= this.perTeam && ct >= this.perTeam) return 'SPEC';
    if (t === ct) return Math.random() < 0.5 ? 'T' : 'CT';
    return t < ct ? 'T' : 'CT';
  }

  assignTeam(p, team) {
    if (team !== 'T' && team !== 'CT') team = 'SPEC';
    // a dropped player's seat counts as taken (except for that player coming back)
    const held = p.restoring ? 0 : this.reserved(team);
    if (team !== 'SPEC' && p.team !== team && this.teamCount(team) + held >= this.perTeam) {
      const bot = [...this.players.values()].find((q) => q.isBot && q.team === team && !q.leaveAtRoundEnd);
      if (!bot) return false;
      this.retireBot(bot);
    }
    if (p.alive && this.phase !== 'warmup') this.killPlayer(p, null, 'suicide', false);
    p.team = team;
    p.alive = false;
    if ((team === 'T' || team === 'CT') && !p.lockedTeam && this.matchRunning()) { p.lockedTeam = team; p.matchJoinAt = this.now(); }
    this.giveDefaults(p);
    if (this.phase === 'warmup' && team !== 'SPEC') { p.money = E.WARMUP_MONEY; this.spawn(p, -1); }
    else if (this.phase === 'freeze' && !this.mode.respawn && team !== 'SPEC') this.spawn(p, -1);   // still in time for this round
    else if (this.mode.respawn && this.phase === 'live' && team !== 'SPEC') p.respawnAt = this.now() + 500;
    return true;
  }

  /**
   * Once a match is running a player stays on their side (until halftime swaps everyone).
   * Without this a player could jump to the winning team in the last round, or hide in
   * spectator to dodge a loss / rank penalty.
   */
  teamLocked(p, team) {
    if (p.isBot || !this.matchRunning() || !p.lockedTeam) return false;
    // spectator counts too: going SPEC mid-round used to hand the round to the enemy (a reward farm)
    return team !== p.lockedTeam;
  }

  /** a side that loses all its players mid-match gets a bot, so nobody wins rounds against nobody */
  fillEmptyTeams() {
    if (!this.matchRunning() || this.humanCount() === 0) return;
    for (const t of ['T', 'CT']) {
      const other = t === 'T' ? 'CT' : 'T';
      if (this.teamCount(t) === 0 && this.teamCount(other) > 0) { const b = this.addBot(t); if (b) b.filler = true; }
    }
  }
  /** the side a player's result counts for (their locked side even if they went spectator) */
  resultTeam(p) {
    if (p.team === 'T' || p.team === 'CT') return p.team;
    return this.matchRunning() || this.phase === 'gameover' ? p.lockedTeam || null : null;
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    // leaving alive in a running round is a death (a quick disconnect / reconnect used to erase it and the enemy's kill)
    if (p.alive && !p.isBot && this.matchRunning() && this.phase === 'live' && !this.mode.respawn) {
      const k = p.lastAttacker && this.now() - p.lastAttackTime < 10000 ? this.players.get(p.lastAttacker) : null;
      // credited to the last attacker with the gun they hold (not 'suicide', which paid the knife bonus)
      const kw = k && k !== p ? (k.weapons[k.slot] && k.weapons[k.slot].id) || 'knife' : 'suicide';
      this.killPlayer(p, k && k !== p ? k : null, kw === 'knife' && k ? 'suicide' : kw, false);
    }
    if (p.alive) this.dropBombIfCarrier(p);
    if (p.socket) p.socket.leave(this.id);
    // leaving a running match counts as an abandon (no rewards, rank penalty in ranked) — but only
    // after a grace period: a dropped connection that comes back in time picks up where it left off.
    // Only someone who actually played a side abandons it (a spectator who leaves did not).
    const decided = !p.isBot && p.acct && !p.recorded && p.lockedTeam ? this.decidedWinner() : null;
    if (decided) {
      // the match is already decided (results pause after the last round): leaving now is no abandon
      this.recordFor(p, this.resultFor(p, decided));
    } else if (!p.isBot && p.acct && !p.recorded && this.matchRunning() && p.lockedTeam) {
      const acct = p.acct;
      this.leavers = this.leavers || new Map();
      const old = this.leavers.get(acct); if (old) clearTimeout(old.timer);
      p.socket = null;
      p.leftAt = this.now();
      // still alive (left between rounds, not killed above): their gear waits for them
      p.boughtWeapons = p.alive ? JSON.parse(JSON.stringify(p.weapons)) : null;
      if (!p.alive) { p.armor = 0; p.helmet = false; p.kit = false; }
      if (this.store && this.store.pin) this.store.pin(acct);   // keep the account loaded until it is settled
      this.leavers.set(acct, { p, timer: setTimeout(() => { if (this.leavers.get(acct) && this.leavers.get(acct).p === p) { this.leavers.delete(acct); this.recordFor(p, 'abandon'); this.unpinLeaver(acct); } }, REJOIN_GRACE) });
    }
    this.players.delete(id);
    this.bots.delete(id);
    if (this.humanCount() === 0) this.onEmpty(this);
    else if (!p.isBot) this.fillEmptyTeams();
  }

  /** a real opponent: another account on the other side, still here, there for at least half the match
   *  (a guest tab that joined for a second and left used to lift the bots-only reward cut) */
  hasRealFoe(p, other) {
    const now = this.now(), length = Math.max(1, now - (this.matchStartAt || now));
    for (const q of this.players.values()) {
      if (q.isBot || !q.acct || q.acct === p.acct || q.lockedTeam !== other) continue;
      if (q.matchJoinAt == null || q.matchJoinAt <= (this.matchStartAt || 0) || (now - q.matchJoinAt) / length >= 0.5) return true;
    }
    return false;
  }
  unpinLeaver(acct) { if (this.store && this.store.unpin) this.store.unpin(acct); }
  /** take a bot out: right away, or — if it is alive in a running round — when the round ends */
  retireBot(bot) {
    if (bot.alive && this.phase === 'live' && !this.mode.respawn) bot.leaveAtRoundEnd = true;
    else this.removePlayer(bot.id);
  }
  /** a disconnected player of this match within the grace period? */
  hasLeaver(acct) { return !!(acct && this.leavers && this.leavers.has(acct)); }
  /** the account came back: same side, same match stats, no abandon */
  restoreLeaver(np, acct) {
    const e = this.leavers && this.leavers.get(acct);
    if (!e) return false;
    clearTimeout(e.timer); this.leavers.delete(acct); this.unpinLeaver(acct);
    const o = e.p;
    for (const k of ['kills', 'deaths', 'assists', 'mvps', 'damageDealt', 'headshots', 'roundsWon', 'objective', 'gg', 'level', 'matchJoinAt', 'dmLoad']) np[k] = o[k];
    np.lockedTeam = o.lockedTeam;
    // the bot that stood in for them goes again
    const filler = [...this.players.values()].find((q) => q.isBot && q.filler && q.team === o.lockedTeam && !q.leaveAtRoundEnd);
    if (filler) this.retireBot(filler);
    np.restoring = true;
    const placed = this.assignTeam(np, o.lockedTeam);
    if (!placed) {
      // their seat was given to someone else meanwhile: that newcomer gives it back
      const late = [...this.players.values()].find((q) => !q.isBot && q !== np && q.team === o.lockedTeam && q.matchJoinAt > (o.leftAt || 0));
      if (late) { late.lockedTeam = null; this.assignTeam(late, 'SPEC'); if (late.socket) late.socket.emit('msg', { text: 'Asıl oyuncu geri döndü, izleyiciye alındın' }); }
      if (!this.assignTeam(np, o.lockedTeam)) {
        // no way back onto their side: they watch, and this match counts as neither win nor loss for them
        this.assignTeam(np, 'SPEC'); np.forceDraw = true;
      }
    }
    np.restoring = false;
    np.money = o.money;
    // the gear they paid for comes back with them (only between rounds: no respawn mid-round)
    np.armor = o.armor; np.helmet = o.helmet; np.kit = o.kit;
    if (o.boughtWeapons) { np.weapons = o.boughtWeapons; np.keepGear = true; }
    return true;
  }
  /** everyone still in the grace period is recorded as having abandoned (match over / room closing) */
  flushLeavers() {
    if (!this.leavers) return;
    for (const [acct, e] of this.leavers) { clearTimeout(e.timer); this.recordFor(e.p, 'abandon'); this.unpinLeaver(acct); }
    this.leavers.clear();
  }

  giveDefaults(p) {
    const M = this.mode;
    const full = (id) => (id && WEAPONS[id] ? { id, ammo: WEAPONS[id].mag, reserve: WEAPONS[id].reserve } : null);
    const pistol = p.team === 'CT' ? 'p12' : 'p9';
    p.weapons = { 1: null, 2: full(pistol), 3: { id: 'knife', ammo: 0, reserve: 0 } };
    p.nades = emptyNades();
    p.armor = 0; p.helmet = false; p.kit = false;
    if (M.loadout === 'knife') {
      p.weapons[2] = null;
    } else if (M.loadout === 'duel') {
      const set = this.duelSet || M.sets[0];
      p.weapons[1] = full(set[0]); p.weapons[2] = full(set[1]);
      p.armor = 100; p.helmet = true;
    } else if (M.ladder) {
      const id = M.ladder[Math.min(p.gg, M.ladder.length - 1)];
      p.weapons[2] = null;
      if (id !== 'knife') p.weapons[WEAPONS[id].slot] = full(id);
      p.armor = 100; p.helmet = true;
    } else if (M.freeBuy) {
      p.money = E.MAX;
      for (const s of [1, 2]) if (p.dmLoad[s]) p.weapons[s] = full(p.dmLoad[s]);
      p.armor = 100; p.helmet = true;
    }
    p.slot = p.weapons[1] ? 1 : p.weapons[2] ? 2 : 3; p.prevSlot = 3;
    p.reloadEnd = 0; p.scoped = 0; p.recoilIdx = 0;
  }

  nadeCount(p) { let n = 0; for (const k of GRENADE_ORDER) n += p.nades[k] || 0; return n; }
  hasSlot(p, slot) { return slot === 4 ? this.nadeCount(p) > 0 : !!p.weapons[slot]; }
  currentWeaponId(p) {
    if (p.slot === 4) return this.nadeCount(p) > 0 ? p.nadeSel : 'knife';
    return p.weapons[p.slot] ? p.weapons[p.slot].id : 'knife';
  }

  /** respawn modes: choose a spawn point far from living enemies (no spawn camping) */
  safeSpawn(p) {
    const cands = this.map.spawns.T.concat(this.map.spawns.CT);
    for (const site of ['A', 'B']) { const c = S.siteCenter(this.map, site); const n = S.nearestWalkable(this.nav, c[0], c[1]); if (n) cands.push([n[0] + 0.5, 1, n[1] + 0.5]); }
    for (let i = 0; i < 14; i++) {
      const n = S.nearestWalkable(this.nav, 4 + Math.random() * 56, 4 + Math.random() * 56);
      if (n && !this.world.isSolid(n[0], 1, n[1]) && !this.world.isSolid(n[0], 2, n[1])) cands.push([n[0] + 0.5, 1, n[1] + 0.5]);
    }
    let best = cands[0], bestScore = -1;
    for (const c of cands) {
      let dmin = 99;
      for (const q of this.players.values()) if (q !== p && q.alive && q.team !== p.team) dmin = Math.min(dmin, Math.hypot(q.x - c[0], q.z - c[2]));
      let mate = 0;
      for (const q of this.players.values()) if (q !== p && q.alive && Math.hypot(q.x - c[0], q.z - c[2]) < 0.9) mate = 1;
      const score = Math.min(dmin, 30) + Math.random() * 6 - mate * 50;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return best;
  }

  spawn(p, index) {
    if (p.team !== 'T' && p.team !== 'CT') return;
    const list = this.map.spawns[p.team];
    let sp;
    if (this.mode.respawn && this.phase === 'live') sp = this.safeSpawn(p);
    else if (index >= 0) sp = list[index % list.length];
    else {
      const shuffled = list.slice().sort(() => Math.random() - 0.5);
      sp = shuffled.find((c) => ![...this.players.values()].some((q) => q !== p && q.alive && Math.hypot(q.x - c[0], q.z - c[2]) < 0.8)) || shuffled[0];
    }
    p.x = sp[0]; p.y = sp[1]; p.z = sp[2];
    p.vx = p.vy = p.vz = 0; p.onGround = true; p.crouch = false;
    p.yaw = this.map.spawnYaw[p.team]; p.pitch = 0;
    p.alive = true; p.hp = 100;
    p.protectUntil = this.mode.respawn ? this.now() + PROTECT_MS : 0;
    if (this.mode.respawn && this.phase === 'live') p.yaw = Math.atan2(-(32 - p.x), -(32 - p.z));
    p.dmgBy = new Map();
    p.history = [];
    p.reloadEnd = 0; p.scoped = 0; p.planting = 0; p.defusing = 0; p.blindUntil = 0;
    p.inputQueue.length = 0;
    p.drawEnd = this.now() + 300;
    if (!this.hasSlot(p, p.slot)) p.slot = p.weapons[1] ? 1 : 2;
    p.forceSync = true;
    const bot = this.bots.get(p.id);
    if (bot) { bot.onSpawn(); if (this.phase === 'warmup') { bot.bought = false; bot.buyAt = this.now() + 500; } }
  }

  // -------------------------------------------------------------------------
  // NETWORK INPUT HANDLERS
  // -------------------------------------------------------------------------
  onInputs(p, arr) {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length && i < 40; i++) {
      const inp = arr[i];
      if (!inp || !finite(inp.s) || inp.s <= 0 || inp.s >= 2147483647 || inp.s <= Math.max(p.lastSeq, p.lastQueuedSeq || 0)) continue;
      if (!finite(inp.y) || !finite(inp.p) || Math.abs(inp.y) > 1000) continue;
      p.inputQueue.push({
        seq: inp.s | 0,
        mx: S.clamp(+inp.x || 0, -1, 1),
        mz: S.clamp(+inp.z || 0, -1, 1),
        yaw: S.wrapAngle(inp.y),
        pitch: S.clamp(inp.p, -1.55, 1.55),
        b: inp.b | 0
      });
      p.lastQueuedSeq = inp.s | 0;
      p.lastRecvYaw = inp.y; p.lastRecvPitch = inp.p;   // the view the shot must match (no silent aim)
      // input-stream latency: the last snapshot time the client had seen. The lowest value over a
      // few seconds is the real round trip; a separate ping ack alone could be delayed on purpose
      if (finite(inp.a)) {
        const now = this.now(), lag = now - inp.a;
        if (lag >= 0 && lag < 5000) {
          if (!p.inLagT || now - p.inLagT > 3000) { p.inLagPrev = p.inLagCur; p.inLagCur = lag; p.inLagT = now; }
          else if (lag < p.inLagCur) p.inLagCur = lag;
        }
      }
    }
    if (p.inputQueue.length > 120) p.inputQueue.splice(0, p.inputQueue.length - 120);
  }

  queueBotInput(p, inp) { p.inputQueue.push(inp); }

  canBuy(p) {
    if (!p.alive || (p.team !== 'T' && p.team !== 'CT')) return false;
    if (this.mode.freeBuy) return true;
    if (!this.mode.buy) return false;
    if (!S.inZone(this.map.buyZones[p.team], p.x, p.z)) return false;
    if (this.phase === 'warmup' || this.phase === 'freeze') return true;
    if (this.phase === 'live') return this.now() < this.buyEnd;
    return false;
  }

  onBuy(p, item) {
    const reply = (ok, msg) => { if (p.socket) p.socket.emit('buyr', { ok, msg, item }); return ok; };
    if (typeof item !== 'string' || !(S.has(WEAPONS, item) || S.has(ITEMS, item))) return false;
    if (!Number.isFinite(p.money)) p.money = 0;   // belt and braces: money can never stay NaN
    if (!this.canBuy(p)) return reply(false, this.mode.buy || this.mode.freeBuy ? 'Satın alma bölgesinde/süresinde değilsin' : 'Bu modda market kapalı');
    if (this.mode.freeBuy) {
      // death-match: everything is free; remember the loadout for the next respawns
      p.money = E.MAX;
      const fw = WEAPONS[item];
      if (fw && !fw.melee && !fw.grenade && fw.team && fw.team !== p.team) return reply(false, 'Bu silah karşı takıma ait');
      if (fw && !fw.melee && !fw.grenade) {
        const cur = p.weapons[fw.slot];
        if (cur && cur.id === item) return reply(false, 'Bu silah zaten elinde');
        p.dmLoad[fw.slot] = item;
        // a swapped-in gun keeps the old one's magazine fill (swapping must not be a free reload)
        const fill = cur && WEAPONS[cur.id] && WEAPONS[cur.id].mag ? S.clamp(cur.ammo / WEAPONS[cur.id].mag, 0, 1) : 1;
        p.weapons[fw.slot] = { id: item, ammo: Math.round(fw.mag * fill), reserve: fw.reserve };
        this.switchSlot(p, fw.slot, true);
        return reply(true, `${fw.name} (her doğuşta seninle)`);
      }
    }
    const w = WEAPONS[item];
    if (w && w.grenade) {
      if (p.nades[item] >= GN.MAX[item]) return reply(false, 'Bu bombadan daha fazla taşıyamazsın');
      if (this.nadeCount(p) >= GN.MAX_TOTAL) return reply(false, `En fazla ${GN.MAX_TOTAL} bomba taşıyabilirsin`);
      if (!(p.money >= w.price)) return reply(false, 'Yetersiz bakiye');
      p.money -= w.price;
      p.nades[item]++;
      if (p.slot !== 4) p.nadeSel = item;
      return reply(true, `${w.name} alındı`);
    }
    if (w && !w.melee) {
      if (w.team && w.team !== p.team) return reply(false, 'Bu silah karşı takıma ait');
      const cur = p.weapons[w.slot];
      if (cur && cur.id === item) return reply(false, 'Zaten sende var');
      if (!(p.money >= w.price)) return reply(false, 'Yetersiz bakiye');
      p.money -= w.price;
      if (cur) this.spawnDrop(p, cur, false);
      p.weapons[w.slot] = { id: item, ammo: w.mag, reserve: w.reserve };
      this.switchSlot(p, w.slot, true);
      return reply(true, `${w.name} satın alındı`);
    }
    const it = ITEMS[item];
    if (!it) return reply(false, 'Bilinmeyen eşya');
    if (it.team && it.team !== p.team) return reply(false, 'Bu ekipman sadece CT içindir');
    if (item === 'kevlar') {
      if (p.armor >= 100) return reply(false, 'Zırhın zaten tam');
      if (!(p.money >= it.price)) return reply(false, 'Yetersiz bakiye');
      p.money -= it.price; p.armor = 100;
      return reply(true, 'Kevlar alındı');
    }
    if (item === 'helmet') {
      if (p.armor >= 100 && p.helmet) return reply(false, 'Zırh ve kask zaten var');
      const price = p.armor >= 100 ? 350 : it.price;
      if (!(p.money >= price)) return reply(false, 'Yetersiz bakiye');
      p.money -= price; p.armor = 100; p.helmet = true;
      return reply(true, 'Kevlar + Kask alındı');
    }
    if (item === 'defuse') {
      if (p.kit) return reply(false, 'İmha kitin zaten var');
      if (!(p.money >= it.price)) return reply(false, 'Yetersiz bakiye');
      p.money -= it.price; p.kit = true;
      return reply(true, 'İmha kiti alındı');
    }
    return reply(false, 'Geçersiz');
  }

  switchSlot(p, slot, force) {
    slot = slot | 0;
    if (slot < 1 || slot > 4 || !this.hasSlot(p, slot)) return;
    if (slot === 4 && p.slot === 4 && !force) {
      // cycle grenade type
      const i = GRENADE_ORDER.indexOf(p.nadeSel);
      const L = GRENADE_ORDER.length;
      for (let k = 1; k <= L; k++) {
        const n = GRENADE_ORDER[(i + k) % L];
        if (p.nades[n] > 0) { p.nadeSel = n; break; }
      }
      p.drawEnd = this.now() + 300;
      return;
    }
    if (slot === p.slot && !force) return;
    if (slot === 4 && !p.nades[p.nadeSel]) p.nadeSel = GRENADE_ORDER.find((n) => p.nades[n] > 0);
    if (slot !== p.slot) p.prevSlot = p.slot;
    p.slot = slot;
    p.reloadEnd = 0;
    p.scoped = 0;
    p.recoilIdx = 0;
    p.drawEnd = this.now() + WEAPONS[this.currentWeaponId(p)].drawTime * 1000;
  }

  onReload(p) {
    if (!p.alive || p.slot === 4) return;
    const ws = p.weapons[p.slot];
    if (!ws) return;
    const w = WEAPONS[ws.id];
    if (w.melee || p.reloadEnd || ws.ammo >= w.mag || ws.reserve <= 0) return;
    p.reloadEnd = this.now() + w.reload * 1000;
    p.scoped = 0;
  }

  onScope(p, level) {
    const ws = p.weapons[p.slot];
    if (!p.alive || !ws || p.slot === 4) return;
    const w = WEAPONS[ws.id];
    if (!w.scope || p.reloadEnd) { p.scoped = 0; return; }
    p.scoped = S.clamp(level | 0, 0, w.scope.length);
  }

  onShoot(p, msg) {
    const now = this.now();
    if (!p.alive || !msg || (this.phase !== 'live' && this.phase !== 'warmup' && this.phase !== 'post')) return;
    if (!finite(msg.seq) || msg.seq <= p.lastShotSeq) return;
    if (!finite(msg.yaw) || !finite(msg.pitch) || Math.abs(msg.yaw) > 1000) return;
    if (now < p.drawEnd - 60 || p.reloadEnd) return;
    if (p.planting || p.defusing) return;   // hands are busy with the bomb
    // the shot goes where the player is seen looking (their latest input), not anywhere: silent aim
    // fired behind the back while others saw them face away. 0.5 rad leaves room for a fast flick
    if (p.lastRecvYaw != null && finite(msg.yaw) && finite(msg.pitch) &&
      (Math.abs(S.wrapAngle(msg.yaw - p.lastRecvYaw)) > 0.5 || Math.abs(msg.pitch - p.lastRecvPitch) > 0.5)) return;
    const yaw = S.wrapAngle(msg.yaw), pitch = S.clamp(msg.pitch, -1.55, 1.55);
    p.protectUntil = 0;   // shooting ends spawn protection
    if (p.slot === 4) { p.lastShotSeq = msg.seq | 0; this.throwGrenade(p, yaw, pitch, !!msg.lob); return; }
    const ws = p.weapons[p.slot];
    if (!ws) return;
    const w = WEAPONS[ws.id];
    const interval = 60000 / w.rpm;
    // fire-rate credit: absorbs network jitter but never lets the AVERAGE rate exceed the weapon's
    // (the old "80 % of the interval" rule let every gun fire 25 % faster forever)
    // kept on the weapon itself, so switching away and back can't reset it;
    // a shot may come up to 15 % early (jitter), but idle time never banks extra shots
    // per player and weapon TYPE: re-buying / swapping for a fresh copy can't reset it either
    p.nextShotBy = p.nextShotBy || Object.create(null);
    const ns = p.nextShotBy[w.id] || 0;
    if (now < ns - interval * 0.15) return;
    p.nextShotBy[w.id] = Math.max(now, ns) + interval;
    if (!w.melee) {
      if (ws.ammo <= 0) return;
      ws.ammo--;
    }
    // recoil comes from the server's own count only (a client-sent index could pin it at 0)
    const idx = S.recoilIndexAt(p.recoilIdx, now - p.lastShot, w);
    const speed = Math.hypot(p.vx, p.vz);
    const spread = S.getSpread(w, speed, p.onGround, p.crouch, p.scoped > 0);
    const recoil = w.melee ? [0, 0] : S.getRecoil(w, idx);
    // spread seed: fresh, unpredictable per shot. It used to be (player number, client seq), both known to
    // the client, so a cheat could pre-compute the spread and aim against it for 100 % accuracy.
    const dirs = S.shotDirections(w, yaw, pitch, recoil, spread, crypto.randomInt(0x7fffffff), crypto.randomInt(0x7fffffff));
    p.recoilIdx = idx + 1;
    p.lastShot = now;
    p.lastShotSeq = msg.seq | 0;
    if (w.scope && p.scoped) p.scoped = 0;
    const eye = [p.x, p.y + S.eyeHeight(p), p.z];
    // lag compensation window from the latency the SERVER measured (not what the client claims):
    // half the round trip + interpolation buffer + this connection's jitter
    // the smaller of: ping-ack round trip, and the input stream's own echo of our snapshots.
    // No echo (old / modified client) counts as 150 ms; jitter adds at most 40 ms
    // no echo at all (a modified client leaving it out): no rewind beyond the interpolation delay
    const echoed = p.inLagCur != null;
    const inLag = echoed ? Math.min(p.inLagCur, p.inLagPrev == null ? Infinity : p.inLagPrev) : 0;
    const rtt = Math.min(p.srvRtt == null ? inLag : p.srvRtt, inLag);
    const maxBack = Math.min(CONFIG.MAX_REWIND_MS, rtt / 2 + 120 + (echoed ? Math.min(40, (p.srvJit || 0) * 3) : 0) + 40);
    const rewindT = finite(msg.t) ? S.clamp(msg.t, now - maxBack, now) : now;
    const summary = { dealt: 0, head: false, killed: false, victims: new Set() };
    const ends = [];
    let hitAny = false, normal = null, bt = 0;
    for (const dir of dirs) {
      const res = this.traceShot(p, eye, dir, w, rewindT, summary);
      ends.push([r2(res.end[0]), r2(res.end[1]), r2(res.end[2])]);
      if (res.hitPlayer) hitAny = true;
      if (!normal && res.normal) { normal = res.normal; bt = res.blockType; }
    }
    AC.onShot(p, w, summary);
    if (this.seenAt) for (const v of summary.victims) AC.onHit(p, v, this.seenAt.get(p.team + v.id), now);
    if (summary.dealt > 0 && p.socket) p.socket.emit('hitc', { d: Math.round(summary.dealt), hs: summary.head ? 1 : 0, k: summary.killed ? 1 : 0 });
    // Shots carry the shooter's exact position: only players who could hear them (or whose
    // surroundings the bullets hit) get them, not the whole map. Teammates / spectators always.
    const shotMsg = { i: p.id, w: w.id, o: [r2(eye[0]), r2(eye[1]), r2(eye[2])], e: ends.length === 1 ? ends[0] : ends, n: normal, bt, hp: hitAny ? 1 : 0 };
    const hear2 = (w.melee ? 10 : 48) ** 2;
    this.emitFiltered('shot', shotMsg, (q) => {
      if (q === p || q.team === p.team) return true;
      const dx = q.x - p.x, dz = q.z - p.z;
      if (dx * dx + dz * dz < hear2) return true;
      for (const e of ends) { const ex = q.x - e[0], ez = q.z - e[2]; if (ex * ex + ez * ez < 400) return true; }
      return false;
    });
    if (ws.ammo === 0 && ws.reserve > 0 && !w.melee) p.reloadEnd = now + w.reload * 1000 + 250;
  }

  // -------------------------------------------------------------------------
  // DROPPED WEAPONS (CS-style: drop on death, G to throw, walk over / E to pick up)
  // -------------------------------------------------------------------------
  spawnDrop(p, ws, thrown) {
    if (!ws || !WEAPONS[ws.id] || WEAPONS[ws.id].melee) return null;
    const dir = S.anglesToDir(p.yaw, thrown ? 0.25 : 0);
    const sp = thrown ? 5.5 : 1.2;
    const d = {
      id: dropCounter++, wid: ws.id, ammo: ws.ammo, reserve: ws.reserve, by: p.id, t0: this.now(), sk: this.skinOf(p, ws.id),
      x: p.x + dir[0] * 0.3, y: p.y + (thrown ? 1.4 : 0.9), z: p.z + dir[2] * 0.3,
      vx: dir[0] * sp + p.vx * 0.5, vy: thrown ? 2.5 : 1.5, vz: dir[2] * sp + p.vz * 0.5, yaw: p.yaw + (Math.random() - 0.5)
    };
    if (this.world.isSolid(Math.floor(d.x), Math.floor(d.y), Math.floor(d.z))) { d.x = p.x; d.z = p.z; }
    this.drops.push(d);
    if (this.drops.length > MAX_DROPS) this.drops.shift();
    return d;
  }
  skinOf(p, wid) { return (p.equip && (p.equip[wid] || p.equip['*'])) || ''; }
  onDropWeapon(p) {
    if (!this.mode.buy || !p.alive || (p.slot !== 1 && p.slot !== 2)) return;
    const ws = p.weapons[p.slot];
    if (!ws) return;
    this.spawnDrop(p, ws, true);
    p.weapons[p.slot] = null;
    p.reloadEnd = 0; p.scoped = 0;
    this.switchSlot(p, p.weapons[1] ? 1 : p.weapons[2] ? 2 : 3, true);
  }
  canTake(p, d, now) {
    if (!p.alive || p.team === 'SPEC') return false;
    if (d.by === p.id && now - d.t0 < 1200) return false;   // don't instantly re-grab what you threw
    return Math.hypot(p.x - d.x, p.z - d.z) < PICKUP_RANGE && Math.abs(p.y + 0.3 - d.y) < 1.6;
  }
  takeDrop(p, d) {
    const w = WEAPONS[d.wid];
    const slot = w.slot;
    const i = this.drops.indexOf(d);
    if (i < 0) return;
    this.drops.splice(i, 1);
    if (p.weapons[slot]) this.spawnDrop(p, p.weapons[slot], false);    // swap: drop what we hold in that slot
    p.weapons[slot] = { id: d.wid, ammo: d.ammo, reserve: d.reserve };
    this.switchSlot(p, slot, true);
    if (p.socket) p.socket.emit('picked', { w: d.wid });
  }
  /** E near a weapon: swap with the one in the same slot */
  onPickup(p, id) {
    const now = this.now();
    const d = this.drops.find((x) => x.id === id) || this.drops.find((x) => this.canTake(p, x, now));
    if (d && this.canTake(p, d, now)) this.takeDrop(p, d);
  }
  updateDrops(now, dt) {
    for (const d of this.drops) {
      if (d.rest) continue;
      S.stepGrenade(d, dt, this.world);
    }
    // auto pick-up into EMPTY slots (walking over a weapon)
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      for (let i = this.drops.length - 1; i >= 0; i--) {
        const d = this.drops[i];
        if (!this.canTake(p, d, now)) continue;
        if (!p.weapons[WEAPONS[d.wid].slot]) { this.takeDrop(p, d); break; }
      }
    }
  }

  // -------------------------------------------------------------------------
  // GRENADES
  // -------------------------------------------------------------------------
  throwGrenade(p, yaw, pitch, lob) {
    const type = p.nadeSel;
    if (!type || p.nades[type] <= 0) return;
    const now = this.now();
    if (now - p.lastShot < 600) return;
    p.lastShot = now;
    p.nades[type]--;
    const dir = S.anglesToDir(yaw, Math.min(1.4, pitch + 0.08));
    const sp = lob ? GN.LOB_SPEED : GN.THROW_SPEED;
    const eye = [p.x, p.y + S.eyeHeight(p) - 0.1, p.z];
    const g = {
      id: nadeCounter++, type, owner: p.id, team: p.team, t0: now,
      x: eye[0] + dir[0] * 0.4, y: eye[1] + dir[1] * 0.4, z: eye[2] + dir[2] * 0.4,
      vx: dir[0] * sp + p.vx * 0.6, vy: dir[1] * sp + (lob ? 1.5 : 2.2), vz: dir[2] * sp + p.vz * 0.6,
      stick: type === 'breach'
    };
    if (this.world.isSolid(Math.floor(g.x), Math.floor(g.y), Math.floor(g.z))) { g.x = eye[0]; g.y = eye[1]; g.z = eye[2]; }
    this.nades.push(g);
    // "who threw what": heard nearby only
    // "who threw what": the own side, and enemies who can see the thrower right now
    this.emitFiltered('throw', { i: p.id, ty: type }, (q) => { if (q.team === p.team) return true; const v = this.visibleEnemies(q.team, now); return !v || v.has(p.id); });
    if (this.nadeCount(p) === 0) this.switchSlot(p, p.weapons[1] ? 1 : 2, true);
    else if (!p.nades[type]) this.switchSlot(p, 4, false);
    p.drawEnd = now + 450;
  }

  updateGrenades(now, dt) {
    for (let i = this.nades.length - 1; i >= 0; i--) {
      const g = this.nades[i];
      const bounced = S.stepGrenade(g, dt, this.world);
      if (bounced) {
        const seen = { T: this.nadeSeenBy('T', g, now), CT: this.nadeSeenBy('CT', g, now) };
        this.emitFiltered('nadeb', { x: r2(g.x), y: r2(g.y), z: r2(g.z) }, (q) => seen[q.team]);
      }
      const age = (now - g.t0) / 1000;
      let det = false;
      if (g.type === 'he') det = age >= GN.he.fuse;
      else if (g.type === 'flash') det = age >= GN.flash.fuse;
      else if (g.type === 'smoke') det = (g.rest && age >= GN.smoke.minFuse) || age >= GN.smoke.maxFuse;
      else if (g.type === 'molotov') det = g.landed || age >= GN.molotov.maxFuse;
      else if (g.type === 'breach') det = (g.stuck && age >= GN.breach.fuse) || age >= GN.breach.fuse + 2;
      if (!det) continue;
      this.nades.splice(i, 1);
      this.detonate(g, now);
    }
    this.smokes = this.smokes.filter((s) => now - s.t0 < GN.smoke.duration * 1000);
    this.updateFires(now);
  }

  /** burning molotov areas: damage over time, smoke puts them out */
  updateFires(now) {
    if (!this.fires.length) return;
    const cfg = GN.molotov;
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      const smoked = this.smokes.some((s) => now - s.t0 > 500 && Math.hypot(s.x - f.x, s.z - f.z) < cfg.radius + GN.smoke.radius * 0.6);
      if (now - f.t0 > cfg.duration * 1000 || smoked) {
        this.fires.splice(i, 1);
        if (smoked) this.io.to(this.id).emit('nade', { e: 'fireout', x: r2(f.x), y: r2(f.y), z: r2(f.z), id: f.id });
        continue;
      }
      if (now - f.lastDmg < FIRE_TICK_MS) continue;
      f.lastDmg = now;
      const owner = this.players.get(f.owner) || null;
      const OWNER_ID = f.owner, OWNER_TEAM = f.team;
      for (const q of this.players.values()) {
        if (!q.alive || Math.abs(q.y - f.y) > 1.6 || Math.hypot(q.x - f.x, q.z - f.z) > cfg.radius) continue;
        // flames don't pass walls: the fire must reach the feet or the knees
        if (!S.lineClear(this.world, [f.x, f.y + 0.3, f.z], [q.x, q.y + 0.25, q.z]) && !S.lineClear(this.world, [f.x, f.y + 0.3, f.z], [q.x, q.y + 0.8, q.z])) continue;
        if (q.id !== OWNER_ID && q.team === OWNER_TEAM && !CONFIG.FRIENDLY_FIRE) continue;
        const r = this.dealDamage(q, owner, cfg.dps * FIRE_TICK_MS / 1000, 'legs', 'molotov', [f.x, f.y, f.z]);
        if (owner && owner.socket && q !== owner && r.dealt > 0 && r.killed) owner.socket.emit('hitc', { d: r.dealt, hs: 0, k: 1 });
      }
    }
  }

  detonate(g, now) {
    const pos = [g.x, g.y + 0.1, g.z];
    const owner = this.players.get(g.owner) || null;
    const OWNER_ID = g.owner, OWNER_TEAM = g.team;
    this.io.to(this.id).emit('nade', { e: g.type, x: r2(pos[0]), y: r2(pos[1]), z: r2(pos[2]), id: g.id });
    if (g.type === 'he') {
      const cfg = GN.he;
      for (const q of this.players.values()) {
        if (!q.alive) continue;
        if (q.id !== OWNER_ID && q.team === OWNER_TEAM && !CONFIG.FRIENDLY_FIRE) continue;
        const chest = [q.x, q.y + 1.1, q.z];
        const d = Math.hypot(chest[0] - pos[0], chest[1] - pos[1], chest[2] - pos[2]);
        if (d > cfg.radius || !S.lineClear(this.world, pos, chest)) continue;
        let dmg = cfg.damage * Math.pow(1 - d / cfg.radius, 1.3);
        if (q.armor > 0) { const a = Math.min(q.armor, dmg * 0.25); q.armor = Math.max(0, Math.round(q.armor - a)); dmg *= 0.55; }
        if (dmg < 1) continue;
        const r = this.dealDamage(q, owner, dmg, 'chest', 'he', pos);
        if (owner && owner.socket && q !== owner && r.dealt > 0) owner.socket.emit('hitc', { d: Math.round(r.dealt), hs: 0, k: r.killed ? 1 : 0 });
      }
      const rr = cfg.blockRadius;
      for (let y = Math.floor(pos[1] - rr); y <= pos[1] + rr; y++)
        for (let z = Math.floor(pos[2] - rr); z <= pos[2] + rr; z++)
          for (let x = Math.floor(pos[0] - rr); x <= pos[0] + rr; x++)
            if (Math.hypot(x + 0.5 - pos[0], y + 0.5 - pos[1], z + 0.5 - pos[2]) <= rr) this.damageBlock(x, y, z, 220);
    } else if (g.type === 'flash') {
      const cfg = GN.flash;
      for (const q of this.players.values()) {
        if (!q.alive) continue;
        const eye = [q.x, q.y + S.eyeHeight(q), q.z];
        const d = Math.hypot(eye[0] - pos[0], eye[1] - pos[1], eye[2] - pos[2]);
        if (d > cfg.range || !S.lineClear(this.world, pos, eye) || S.smokeBlocks(this.smokes, eye, pos, now)) continue;
        const view = S.anglesToDir(q.yaw, q.pitch);
        const to = [(pos[0] - eye[0]) / (d || 1), (pos[1] - eye[1]) / (d || 1), (pos[2] - eye[2]) / (d || 1)];
        const facing = view[0] * to[0] + view[1] * to[1] + view[2] * to[2];
        const f = facing > 0.55 ? 1 : facing > 0.05 ? 0.55 : 0.2;
        const ms = Math.round(cfg.maxBlind * 1000 * f * S.clamp(1.15 - d / cfg.range, 0.3, 1));
        if (ms < 150) continue;
        q.blindUntil = Math.max(q.blindUntil, now + ms);
        if (q.socket) q.socket.emit('flashed', { d: ms });
        // the thrower only hears about players they can actually see (else a flash over a wall was a radar)
        if (owner && owner.socket && q !== owner && q.team !== owner.team) {
          const v = this.visibleEnemies(owner.team, now);
          if (!v || v.has(q.id)) owner.socket.emit('msg', { text: `${q.name} kör oldu (${(ms / 1000).toFixed(1)} sn)` });
        }
      }
    } else if (g.type === 'smoke') {
      this.smokes.push({ id: g.id, x: pos[0], y: pos[1] + 0.8, z: pos[2], t0: now });
      // smoke grenades extinguish fires they land in
    } else if (g.type === 'molotov') {
      // find the floor under the burst point
      let fy = Math.floor(pos[1]);
      while (fy > 1 && !this.world.isSolid(Math.floor(pos[0]), fy - 1, Math.floor(pos[2]))) fy--;
      const inSmoke = this.smokes.some((s) => now - s.t0 > 500 && Math.hypot(s.x - pos[0], s.z - pos[2]) < GN.smoke.radius);
      if (inSmoke) { this.io.to(this.id).emit('nade', { e: 'fireout', x: r2(pos[0]), y: fy, z: r2(pos[2]), id: g.id }); return; }
      this.fires.push({ id: fireCounter++, x: pos[0], y: fy, z: pos[2], t0: now, owner: g.owner, team: g.team, lastDmg: 0 });
    } else if (g.type === 'breach') {
      const cfg = GN.breach;
      for (const q of this.players.values()) {
        if (!q.alive) continue;
        if (q.id !== OWNER_ID && q.team === OWNER_TEAM && !CONFIG.FRIENDLY_FIRE) continue;
        const chest = [q.x, q.y + 1.1, q.z];
        const d = Math.hypot(chest[0] - pos[0], chest[1] - pos[1], chest[2] - pos[2]);
        if (d > cfg.radius || (d > 1.6 && !S.lineClear(this.world, pos, chest))) continue;
        let dmg = cfg.damage * Math.pow(1 - d / cfg.radius, 1.1);
        if (q.armor > 0) { q.armor = Math.max(0, Math.round(q.armor - dmg * 0.2)); dmg *= 0.6; }
        if (dmg < 1) continue;
        const r = this.dealDamage(q, owner, dmg, 'chest', 'breach', pos);
        if (owner && owner.socket && q !== owner && r.dealt > 0) owner.socket.emit('hitc', { d: Math.round(r.dealt), hs: 0, k: r.killed ? 1 : 0 });
      }
      // blows a hole through walls (even "indestructible" ones) — never the floor or the map border
      const rr = cfg.blockRadius;
      for (let y = Math.floor(pos[1] - rr); y <= pos[1] + rr; y++)
        for (let z = Math.floor(pos[2] - rr); z <= pos[2] + rr; z++)
          for (let x = Math.floor(pos[0] - rr); x <= pos[0] + rr; x++)
            if (Math.hypot(x + 0.5 - pos[0], (y + 0.5 - pos[1]) * 0.85, z + 0.5 - pos[2]) <= rr) this.damageBlock(x, y, z, 9999, true);
    }
  }

  // -------------------------------------------------------------------------
  // HIT DETECTION (lag compensated)
  // -------------------------------------------------------------------------
  positionAt(q, t) {
    const h = q.history;
    if (!h.length) return { x: q.x, y: q.y, z: q.z, crouch: q.crouch };
    if (t >= h[h.length - 1].t) return h[h.length - 1];
    for (let i = h.length - 1; i > 0; i--) {
      const a = h[i - 1], b = h[i];
      if (t >= a.t && t <= b.t) {
        const f = (t - a.t) / Math.max(1, b.t - a.t);
        return { x: S.lerp(a.x, b.x, f), y: S.lerp(a.y, b.y, f), z: S.lerp(a.z, b.z, f), crouch: f < 0.5 ? a.crouch : b.crouch };
      }
    }
    return h[0];
  }

  traceShot(p, eye, dir, w, rewindT, summary) {
    const range = w.range;
    const blockHits = [];
    let tStop = range;
    let penLeft = w.penetration;
    let stopNormal = null, stopType = 0;
    this.world.traverse(eye, dir, range, (x, y, z, t, n, type) => {
      const info = BLOCK_INFO[type];
      blockHits.push({ x, y, z, t, n, type });
      if (info.hp > 0 && penLeft > 0) { penLeft--; return false; }
      tStop = t; stopNormal = n; stopType = type;
      return true;
    });
    let best = null;
    for (const q of this.players.values()) {
      if (q === p || !q.alive) continue;
      const pos = this.positionAt(q, rewindT);
      for (const hb of S.getHitboxes(pos.x, pos.y, pos.z, pos.crouch)) {
        const t = S.rayAABB(eye, dir, hb.min, hb.max);
        if (t >= 0 && t < tStop && t <= range && (!best || t < best.t)) best = { q, part: hb.part, t };
      }
    }
    let dmgMul = 1;
    const blockDmg = w.pellets > 1 ? w.damage * 0.5 : w.damage * (w.melee ? 1.2 : 0.6);
    for (const bh of blockHits) {
      if (best && bh.t > best.t) break;
      if (BLOCK_INFO[bh.type].hp > 0) {
        this.damageBlock(bh.x, bh.y, bh.z, blockDmg * dmgMul);
        if (bh.t < tStop) dmgMul *= 0.5;
      }
    }
    if (best) {
      const dist = best.t;
      const dmg = w.damage * dmgMul * Math.pow(w.rangeMod, dist / 10) * (w.melee ? 1 : CONFIG.PART_MUL[best.part]);
      const r = this.dealDamage(best.q, p, dmg, best.part, w.id);
      if (summary) {
        summary.dealt += r.dealt;
        if (r.dealt > 0) summary.victims.add(best.q);
        if (best.part === 'head' && r.dealt > 0) summary.head = true;
        if (r.killed) summary.killed = true;
      }
      return { end: [eye[0] + dir[0] * dist, eye[1] + dir[1] * dist, eye[2] + dir[2] * dist], normal: null, blockType: 0, hitPlayer: true };
    }
    const tEnd = Math.min(tStop, range);
    return { end: [eye[0] + dir[0] * tEnd, eye[1] + dir[1] * tEnd, eye[2] + dir[2] * tEnd], normal: stopNormal, blockType: stopType, hitPlayer: false };
  }

  damageBlock(x, y, z, amount, force) {
    if (y <= 0) return;   // never open holes in the floor
    const type = this.world.get(x, y, z);
    const info = BLOCK_INFO[type];
    if (!info || type === BLOCK.AIR) return;
    if (info.hp <= 0) {
      // only breach charges remove solid walls, and never the outer border of the map
      if (!force || x <= 0 || z <= 0 || x >= this.world.sx - 1 || z >= this.world.sz - 1) return;
      this.world.set(x, y, z, BLOCK.AIR);
      this.pendingBlocks.push([x, y, z, BLOCK.AIR, type]);
      this.navDirty = true;
      return;
    }
    const key = x + ',' + y + ',' + z;
    const hp = (this.blockHp.has(key) ? this.blockHp.get(key) : info.hp) - amount;
    if (hp <= 0) {
      this.blockHp.delete(key);
      this.world.set(x, y, z, BLOCK.AIR);
      this.pendingBlocks.push([x, y, z, BLOCK.AIR, type]);
      if (y <= 2) this.navDirty = true;
    } else this.blockHp.set(key, hp);
  }

  /** Applies armour + difficulty modifiers. Returns {dealt, killed}. */
  dealDamage(victim, attacker, rawDmg, part, weaponId, srcPos) {
    if (!victim.alive) return { dealt: 0, killed: false };
    if (attacker && attacker !== victim && attacker.team === victim.team && !CONFIG.FRIENDLY_FIRE) return { dealt: 0, killed: false };
    if (victim.protectUntil > this.now() && attacker !== victim) return { dealt: 0, killed: false };
    if (attacker && attacker.isBot && !victim.isBot) rawDmg *= this.diff.botDamageMul;
    const w = WEAPONS[weaponId] || { armorPen: 1 };
    let health = rawDmg;
    if (weaponId !== 'he' && weaponId !== 'breach' && weaponId !== 'molotov') {
      const armored = victim.armor > 0 && (part === 'chest' || (part === 'head' && victim.helmet));
      if (armored) {
        health = rawDmg * w.armorPen;
        let armorDmg = (rawDmg - health) * 0.5;
        if (armorDmg > victim.armor) { health += (armorDmg - victim.armor) * 2; armorDmg = victim.armor; }
        victim.armor = Math.max(0, Math.round(victim.armor - armorDmg));
      }
    }
    health = Math.max(1, Math.round(health));
    const dealt = Math.min(health, victim.hp);
    victim.hp -= health;
    if (attacker) {
      victim.dmgBy.set(attacker.id, (victim.dmgBy.get(attacker.id) || 0) + dealt);
      victim.lastAttacker = attacker.id;
      victim.lastAttackTime = this.now();
      if (attacker !== victim) { attacker.damageDealt += dealt; if (attacker.team !== victim.team) attacker.roundDmg = (attacker.roundDmg || 0) + dealt; }
    }
    const killed = victim.hp <= 0;
    if (victim.socket) {
      // grenades / fire point at the blast, not at the thrower (who may be anywhere by now)
      const from = srcPos ? [r2(srcPos[0]), r2(srcPos[2])] : attacker && attacker !== victim ? [r2(attacker.x), r2(attacker.z)] : null;
      victim.socket.emit('dmg', { d: dealt, f: from, hs: part === 'head' ? 1 : 0 });
    }
    const bot = this.bots.get(victim.id);
    if (bot && attacker) bot.onDamaged(attacker);
    if (killed) {
      victim.hp = 0;
      if (attacker && part === 'head') attacker.headshots++;
      this.killPlayer(victim, attacker, weaponId, part === 'head');
    }
    return { dealt, killed };
  }

  killPlayer(victim, killer, weaponId, headshot) {
    if (!victim.alive) return;
    victim.alive = false;
    victim.hp = 0;
    victim.deaths++;
    victim.scoped = 0;
    this.dropBombIfCarrier(victim);
    const hadHelmet = victim.helmet;
    victim.respawnAt = this.now() + (this.mode.respawn && this.phase === 'live' ? RESPAWN_MS : R.WARMUP_RESPAWN * 1000);
    const warm = this.phase === 'warmup';
    let ggUp = false;
    if (killer && killer !== victim) {
      if (killer.team === victim.team) {
        killer.kills--;
        if (!warm) killer.money = Math.max(0, killer.money - 300);
      } else {
        killer.kills++;
        killer.roundKills++;
        const reward = (WEAPONS[weaponId] || WEAPONS.knife).killReward;
        if (!warm && this.mode.buy) killer.money = Math.min(E.MAX, killer.money + reward);
        if (this.mode.respawn && this.phase === 'live') {
          this.score[killer.team]++;
          if (this.mode.ladder) ggUp = true;
        }
      }
    }
    for (const [aid, dmg] of victim.dmgBy) {
      if (killer && aid === killer.id) continue;
      const a = this.players.get(aid);
      if (a && dmg >= 41 && a.team !== victim.team) a.assists++;
    }
    const best = victim.weapons[1] || victim.weapons[2];
    if (best && this.mode.buy) this.spawnDrop(victim, best, false);
    victim.weapons = { 1: null, 2: null, 3: { id: 'knife', ammo: 0, reserve: 0 } };
    victim.nades = emptyNades();
    victim.armor = 0; victim.helmet = false; victim.kit = false;
    victim.needsDefaults = true;
    this.io.to(this.id).emit('kill', {
      k: killer ? killer.id : null, kn: killer ? killer.name : '', kt: killer ? killer.team : '',
      v: victim.id, vn: victim.name, vt: victim.team, w: weaponId, hs: headshot ? 1 : 0,
      hm: headshot && hadHelmet ? 1 : 0,
      rd: killer && killer !== victim ? (() => { const dx = victim.x - killer.x, dz = victim.z - killer.z, l = Math.hypot(dx, dz) || 1; return [Math.round(dx / l * 10) / 10, Math.round(dz / l * 10) / 10]; })() : null
    });
    // the killer's remaining health is for the victim's kill-cam only
    if (victim.socket && killer && killer !== victim) victim.socket.emit('killinfo', { k: killer.id, kh: Math.max(0, killer.hp) });
    if (ggUp) this.gunGameAdvance(killer, victim, weaponId);
  }

  /** gun game: every kill = next weapon; knife kill also demotes the victim */
  gunGameAdvance(killer, victim, weaponId) {
    const L = this.mode.ladder;
    // only a kill with the current step's gun counts (one shotgun blast killing two jumped a step)
    if (weaponId !== L[killer.gg] && weaponId !== 'knife') return;
    if (weaponId === 'knife' && victim.gg > 0 && L[killer.gg] !== 'knife') { victim.gg--; if (victim.socket) victim.socket.emit('msg', { text: 'Bıçaklandın — bir silah geri düştün!' }); }
    killer.gg++;
    if (killer.gg >= L.length) {
      this.endMatch(killer.team, { n: killer.name, txt: `${killer.name} SİLAH OYUNUNU BİTİRDİ!` });
      return;
    }
    const keepNades = killer.nades;
    this.giveDefaults(killer);
    killer.nades = keepNades;
    this.switchSlot(killer, killer.slot, true);
    if (killer.socket) killer.socket.emit('ggup', { lv: killer.gg, w: L[killer.gg], of: L.length });
    if (L[killer.gg] === 'knife') this.broadcastMsg(`⚠ ${killer.name} son silahta: BIÇAK!`);
  }

  dropBombIfCarrier(p) {
    if (this.bomb.state === 'carried' && this.bomb.carrier === p.id) {
      // onto the ground below (a carrier shot in mid-jump left it hanging out of reach)
      const bx = Math.floor(p.x), bz = Math.floor(p.z);
      let y = Math.floor(p.y);
      while (y > 1 && !this.world.isSolid(bx, y - 1, bz)) y--;
      y = Math.min(p.y, y);
      this.bomb = { state: 'dropped', x: p.x, y, z: p.z };
      for (const s2 of this.teamSockets('T')) s2.emit('bomb', { e: 'dropped', x: r2(p.x), y: r2(y), z: r2(p.z), by: p.name });
    }
  }

  // -------------------------------------------------------------------------
  // WORLD
  // -------------------------------------------------------------------------
  resetWorld() {
    this.world.data.set(this.baseData);
    this.blockHp.clear();
    this.pendingBlocks = [];
    this.nades = [];
    this.smokes = [];
    this.drops = []; this.dropKnown = null; this.dropListCache = null;
    this.fires = [];
    this.nav = S.buildNav(this.world);
    this.navVersion++;
    this.io.to(this.id).emit('wreset', { map: this.mapId });
  }

  worldDiff() {
    const out = [];
    const d = this.world.data, b = this.baseData, w = this.world;
    for (let i = 0; i < d.length; i++) {
      if (d[i] !== b[i]) {
        const x = i % w.sx, z = Math.floor(i / w.sx) % w.sz, y = Math.floor(i / (w.sx * w.sz));
        out.push([x, y, z, d[i]]);
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // ROUND FLOW
  // -------------------------------------------------------------------------
  matchRunning() {
    return (this.phase === 'freeze' || this.phase === 'live' || this.phase === 'post') && (this.round >= 1 || this.mode.respawn);
  }

  startMatch() {
    // ranked: the server, not the players, fills both sides to full strength with bots
    if (this.mode.ranked) for (const t of ['T', 'CT']) while (this.teamCount(t) < this.perTeam && this.addBot(t));
    this.round = 0;
    const t0 = this.now();   // one timestamp: a player "joining" a millisecond after the start is no late joiner
    this.matchStartAt = t0;
    this.recordedAccts = new Set();   // an account gets ONE result per match (reconnects, second sockets)
    this.score = { T: 0, CT: 0 }; this.otBlock = 0;
    this.lossStreak = { T: 0, CT: 0 };
    const M = this.mode;
    for (const p of this.players.values()) {
      p.kills = p.deaths = p.assists = p.mvps = p.damageDealt = p.headshots = 0;
      p.ac = null;
      p.roundsWon = 0; p.objective = false; p.gg = 0; p.recorded = false; p.dmLoad = {};
      p.lockedTeam = p.team === 'T' || p.team === 'CT' ? p.team : null;
      p.matchJoinAt = t0;
      p.money = this.diff.startMoney;
      p.alive = false;
      this.giveDefaults(p);
    }
    if (M.respawn) {
      const goal = M.killLimit ? `${M.killLimit} leşe ilk ulaşan takım kazanır` : M.ladder ? `${M.ladder.length} silahı ilk bitiren kazanır` : 'serbest antrenman';
      this.broadcastMsg(`${M.label} BAŞLIYOR · ${this.map.name} · ${goal}`);
      this.resetWorld();
      this.bomb = { state: 'none' };
      this.phase = 'live';
      this.roundStart = this.now();
      this.phaseEnd = this.now() + M.timeLimit * 1000;
      for (const p of this.players.values()) if (p.team === 'T' || p.team === 'CT') { this.giveDefaults(p); this.spawn(p, -1); }
      for (const b of this.bots.values()) b.onRoundStart();
      this.io.to(this.id).emit('rstart', { rd: 0, carrier: null, mode: M.id });
      this.io.to(this.id).emit('live', {});
      return;
    }
    this.broadcastMsg(`MAÇ BAŞLIYOR · ${M.label} · ${this.map.name} · ${this.diff.label} · İlk ${M.win} raunt kazanan takım galip gelir.`);
    this.startRound();
  }

  startRound() {
    for (const q of [...this.players.values()]) if (q.leaveAtRoundEnd) this.removePlayer(q.id);
    this.round++;
    this.visMemo = null; this.seenAt = null;
    this.resetWorld();
    const now = this.now();
    const M = this.mode;
    if (M.loadout === 'duel') this.duelSet = M.sets[(this.round - 1) % M.sets.length];
    this.clutch = {};
    let ti = 0, ci = 0;
    for (const p of this.players.values()) {
      p.roundKills = 0; p.roundDmg = 0;
      if (p.team !== 'T' && p.team !== 'CT') continue;
      if (M.loadout) { this.giveDefaults(p); p.needsDefaults = false; }
      else if ((!p.alive && !p.keepGear) || p.needsDefaults) {
        const keepMoney = p.money;
        this.giveDefaults(p);
        p.money = keepMoney;
        p.needsDefaults = false;
      }
      p.keepGear = false;
      this.spawn(p, p.team === 'T' ? ti++ : ci++);
      // every round starts with full magazines and full reserve ammo
      for (const slot of [1, 2]) {
        const ws = p.weapons[slot];
        if (ws && WEAPONS[ws.id]) { ws.ammo = WEAPONS[ws.id].mag; ws.reserve = WEAPONS[ws.id].reserve; }
      }
      p.reloadEnd = 0;
      if (!p.weapons[2] && !M.loadout) {
        const pistol = p.team === 'CT' ? 'p12' : 'p9';
        p.weapons[2] = { id: pistol, ammo: WEAPONS[pistol].mag, reserve: WEAPONS[pistol].reserve };
      }
    }
    const ts = [...this.players.values()].filter((p) => p.team === 'T' && p.alive);
    const humansT = ts.filter((p) => !p.isBot);
    const pool = humansT.length ? humansT : ts;
    const carrier = M.bomb ? pool[Math.floor(Math.random() * pool.length)] : null;
    this.bomb = carrier ? { state: 'carried', carrier: carrier.id } : { state: 'none' };
    this.botPlan = { site: Math.random() < 0.5 ? 'A' : 'B' };
    this.phase = 'freeze';
    this.roundStart = now;
    this.phaseEnd = now + R.FREEZE * 1000;
    this.buyEnd = now + (R.FREEZE + R.BUY_WINDOW) * 1000;
    for (const b of this.bots.values()) b.onRoundStart();
    for (const q of this.players.values()) {
      if (q.socket) q.socket.emit('rstart', { rd: this.round, carrier: carrier && q.team === 'T' ? carrier.id : null, mode: M.id, set: this.duelSet || null });
    }
  }

  endRound(winner, reason) {
    if (this.phase !== 'live') return;
    const now = this.now();
    const loser = winner === 'T' ? 'CT' : 'T';
    this.score[winner]++;
    let winMoney = E.WIN_ELIM;
    if (reason === 'bomb') winMoney = E.WIN_BOMB;
    else if (reason === 'defuse') winMoney = E.WIN_DEFUSE;
    else if (reason === 'time') winMoney = E.WIN_TIME;
    const lossMoney = Math.round(Math.min(E.LOSS_BASE + E.LOSS_STEP * this.lossStreak[loser], E.LOSS_MAX) * this.diff.lossBonusMul);
    this.lossStreak[loser] = Math.min(this.lossStreak[loser] + 1, 4);
    this.lossStreak[winner] = Math.max(0, this.lossStreak[winner] - 1);
    const planted = this.bomb.state === 'planted' || this.bomb.state === 'exploded' || this.bomb.state === 'defused';
    let mvp = null;
    for (const p of this.players.values()) {
      if (p.team === winner) {
        p.roundsWon++;
        p.money = Math.min(E.MAX, p.money + winMoney);
        // most kills, ties broken by damage; a round won by the bomb goes to its planter / defuser
        if (!mvp || p.roundKills > mvp.roundKills || (p.roundKills === mvp.roundKills && (p.roundDmg || 0) > (mvp.roundDmg || 0))) mvp = p;
      } else if (p.team === loser) {
        const noBonus = loser === 'T' && reason === 'time' && p.alive;
        let m = noBonus ? 0 : lossMoney;
        if (loser === 'T' && planted) m += E.PLANT_TEAM_BONUS;
        p.money = Math.min(E.MAX, p.money + m);
      }
    }
    // dropped players earn their side's round money too (they come back with it)
    for (const e of (this.leavers || new Map()).values()) {
      const q = e.p;
      if (q.lockedTeam === winner) q.money = Math.min(E.MAX, q.money + winMoney);
      else if (q.lockedTeam === loser) q.money = Math.min(E.MAX, q.money + lossMoney + (loser === 'T' && planted ? E.PLANT_TEAM_BONUS : 0));
    }
    const bombHero = reason === 'defuse' ? this.players.get(this.bomb.defusedBy) : reason === 'bomb' ? this.players.get(this.bomb.planter) : null;
    if (bombHero && bombHero.team === winner) mvp = bombHero;
    if (mvp && mvp.roundKills === 0 && !bombHero && !(mvp.roundDmg > 0)) mvp = null;   // nobody did anything: no MVP
    if (mvp) mvp.mvps++;
    this.phase = 'post';
    this.phaseEnd = now + R.POST * 1000;
    this.io.to(this.id).emit('rend', { w: winner, r: reason, sc: this.score, mvp: mvp ? mvp.name : null, hl: this.roundHighlight(winner) });
  }

  /** "play of the round": clutches and multi-kills */
  roundHighlight(winner) {
    const c = this.clutch[winner];
    if (c) { const p = this.players.get(c.id); if (p && p.alive) return { n: p.name, t: p.team, txt: `1v${c.vs} CLUTCH`, k: p.roundKills }; }
    let best = null;
    for (const p of this.players.values()) if (p.roundKills >= 3 && (!best || p.roundKills > best.roundKills)) best = p;
    if (!best) return null;
    const txt = best.roundKills >= this.perTeam && this.perTeam >= 5 ? 'ACE!' : best.roundKills + ' LEŞ';
    return { n: best.name, t: best.team, txt, k: best.roundKills };
  }

  /** rounds a team needs to win right now (regulation, or the current MR3 overtime block) */
  winTarget(total) {
    const M = this.mode;
    if (!M.ot || total <= M.maxRounds) return M.win;
    const R = M.ot.rounds, block = Math.ceil((total - M.maxRounds) / R) - 1;
    return M.maxRounds / 2 + block * (R / 2) + R / 2 + 1;
  }

  /** halftime / overtime side swap */
  swapSides(money, msg) {
    for (const p of this.players.values()) {
      if (p.team === 'T') p.team = 'CT'; else if (p.team === 'CT') p.team = 'T';
      if (p.lockedTeam) p.lockedTeam = p.lockedTeam === 'T' ? 'CT' : 'T';
      p.money = money;
      p.alive = false;
      this.giveDefaults(p);
    }
    for (const e of (this.leavers || new Map()).values()) {   // the ones away right now swap too
      const q = e.p;
      if (q.team === 'T') q.team = 'CT'; else if (q.team === 'CT') q.team = 'T';
      if (q.lockedTeam) q.lockedTeam = q.lockedTeam === 'T' ? 'CT' : 'T';
      q.money = money; q.boughtWeapons = null; q.armor = 0; q.helmet = false; q.kit = false;
    }
    this.score = { T: this.score.CT, CT: this.score.T };
    this.lossStreak = { T: 0, CT: 0 };
    this.io.to(this.id).emit('half', { sc: this.score, ot: this.otBlock || 0 });
    this.broadcastMsg(msg);
  }

  afterPost() {
    const total = this.score.T + this.score.CT;
    const M = this.mode;
    const lead = Math.max(this.score.T, this.score.CT);
    const leader = this.score.T > this.score.CT ? 'T' : this.score.CT > this.score.T ? 'CT' : 'DRAW';
    if (lead >= this.winTarget(total)) { this.endMatch(leader, null); return; }
    if (total >= M.maxRounds) {
      if (!M.ot) { this.endMatch(leader, null); return; }
      const R = M.ot.rounds, into = total - M.maxRounds;
      if (into % R === 0) {
        // regulation or an overtime block ended level → next overtime block (same sides, fresh money)
        this.otBlock = into / R + 1;
        if (this.otBlock > M.ot.max) { this.endMatch('DRAW', null); return; }
        for (const p of this.players.values()) { p.money = M.ot.money; p.alive = false; this.giveDefaults(p); }
        for (const e of (this.leavers || new Map()).values()) { e.p.money = M.ot.money; e.p.boughtWeapons = null; e.p.armor = 0; e.p.helmet = false; e.p.kit = false; }
        this.lossStreak = { T: 0, CT: 0 };
        this.io.to(this.id).emit('overtime', { n: this.otBlock, sc: this.score });
        this.broadcastMsg(`UZATMA ${this.otBlock} — ilk ${this.winTarget(total + 1)} raunda ulaşan kazanır · herkese $${M.ot.money}`);
      } else if (into % R === R / 2) {
        this.swapSides(M.ot.money, 'UZATMA DEVRE ARASI — Takımlar taraf değiştirdi!');
      }
    } else if (M.half && total === M.half) {
      this.swapSides(this.diff.startMoney, 'DEVRE ARASI — Takımlar taraf değiştirdi!');
    }
    this.startRound();
  }

  /** end of the whole match: stats, map vote, persistent rewards */
  endMatch(winner, hl) {
    this.phase = 'gameover';
    this.phaseEnd = this.now() + R.GAMEOVER * 1000;
    for (const p of this.players.values()) { p.planting = 0; p.defusing = 0; }
    const next = S.nextMapId(this.mapId);
    const others = S.MAP_ORDER.filter((id) => id !== next && id !== this.mapId).sort(() => Math.random() - 0.5);
    this.voteOpts = [next].concat(others.slice(0, 2));
    if (this.voteOpts.length < 3 && !this.voteOpts.includes(this.mapId)) this.voteOpts.push(this.mapId);
    this.votes = new Map();
    const stats = [...this.players.values()].filter((p) => p.team !== 'SPEC').map((p) => ({
      n: p.name, t: p.team, k: p.kills, d: p.deaths, a: p.assists, mv: p.mvps, dmg: p.damageDealt, hs: p.headshots, bt: p.isBot ? 1 : 0,
      gg: this.mode.ladder ? p.gg : undefined, lv: p.level || undefined
    }));
    // gun game is won by a ladder, not team kills: show each side's best ladder step
    const lad = (t) => Math.max(0, ...[...this.players.values()].filter((p) => p.team === t).map((p) => (p.gg || 0) + 1));
    this.io.to(this.id).emit('over', {
      w: winner, sc: this.mode.ladder ? { T: lad('T'), CT: lad('CT') } : this.score, next, nextName: S.getMap(next).name, stats, mode: this.mode.id, hl: hl || null,
      vote: this.voteOpts.map((id) => [id, S.getMap(id).name])
    });
    this.flushLeavers();
    // statistical cheat check for every human of this match (guests too): flagged for a person to review
    for (const p of this.players.values()) {
      const v = !p.isBot && !this.mode.noReward && (p.team === 'T' || p.team === 'CT') ? AC.verdict(p) : null;
      if (v && this.store && this.store.flag) this.store.flag({ code: p.acct || '', name: p.name, room: this.id, mode: this.mode.id, ...v });
    }
    for (const p of this.players.values()) {
      if (p.isBot || !p.acct || p.recorded || !this.resultTeam(p)) continue;
      this.recordFor(p, this.resultFor(p, winner));
    }
  }

  /** win / loss / draw of one player for a match won by `winner` */
  resultFor(p, winner) {
    const team = this.resultTeam(p);
    const now = this.now(), length = Math.max(1, now - (this.matchStartAt || now));
    let result = winner === 'DRAW' || p.forceDraw ? 'draw' : winner === team ? 'win' : 'loss';
    // joined for less than half the match: neither the win nor the loss is really theirs
    if (this.matchStartAt != null && p.matchJoinAt != null && p.matchJoinAt > this.matchStartAt && (now - p.matchJoinAt) / length < 0.5) result = 'draw';
    // a win needs a part in it: AFK while bots carry the match is no win (no damage, kill or bomb work)
    p.contributed = p.damageDealt >= 100 || p.kills > 0 || !!p.objective;
    if (result === 'win' && !p.contributed) result = 'draw';
    return result;
  }

  /** after the deciding round, during the results pause: who has won (null = the match goes on) */
  decidedWinner() {
    if (this.phase !== 'post' || this.mode.respawn) return null;
    const M = this.mode, total = this.score.T + this.score.CT;
    const lead = Math.max(this.score.T, this.score.CT);
    const leader = this.score.T > this.score.CT ? 'T' : this.score.CT > this.score.T ? 'CT' : 'DRAW';
    if (lead >= this.winTarget(total)) return leader;
    if (total >= M.maxRounds && !M.ot) return leader;
    if (M.ot && total >= M.maxRounds && (total - M.maxRounds) % M.ot.rounds === 0 && (total - M.maxRounds) / M.ot.rounds + 1 > M.ot.max) return 'DRAW';
    return null;
  }

  recordFor(p, result) {
    if (!this.store || p.recorded || this.mode.noReward) return;
    p.recorded = true;
    if (this.recordedAccts) {
      if (this.recordedAccts.has(p.acct)) return;
      this.recordedAccts.add(p.acct);
    }
    const team = this.resultTeam(p) || p.team;
    const other = team === 'T' ? 'CT' : 'T';
    const res = this.store.recordMatch(p.acct, {
      result, mode: this.mode.id, ranked: !!this.mode.ranked, map: this.mapId,
      kills: Math.max(0, p.kills), deaths: p.deaths, assists: p.assists, hs: p.headshots, mvps: p.mvps, dmg: p.damageDealt,
      roundsWon: p.contributed === false ? 0 : p.roundsWon, score: [this.score[team] || 0, this.score[other] || 0],
      vsBots: !this.hasRealFoe(p, other)
    });
    if (res && p.socket && result !== 'abandon') p.socket.emit('progress', res);
    if (res) { p.level = res.level; }
  }

  onVote(p, mapId) {
    if (this.phase !== 'gameover' || !this.voteOpts || !this.voteOpts.includes(mapId)) return;
    this.votes.set(p.id, mapId);
    const tally = {};
    for (const id of this.voteOpts) tally[id] = 0;
    for (const v of this.votes.values()) tally[v]++;
    this.io.to(this.id).emit('votes', tally);
  }
  votedMap() {
    if (!this.voteOpts) return S.nextMapId(this.mapId);
    const tally = new Map(this.voteOpts.map((id) => [id, 0]));
    for (const v of this.votes.values()) tally.set(v, (tally.get(v) || 0) + 1);
    let best = this.voteOpts[0], n = -1;
    for (const [id, c] of tally) if (c > n) { n = c; best = id; }
    return best;
  }

  plantBomb(p, site) {
    const now = this.now();
    this.bomb = { state: 'planted', x: p.x, y: p.y, z: p.z, site, plantedAt: now, explodeAt: now + BB.TIMER * 1000, defuser: null, defuseStart: 0, defuseDur: 0, planter: p.id };
    p.objective = true;
    p.money = Math.min(E.MAX, p.money + E.PLANT_REWARD);
    p.planting = 0;
    this.io.to(this.id).emit('bomb', { e: 'planted', x: r2(p.x), y: r2(p.y), z: r2(p.z), site, by: p.name, ex: this.bomb.explodeAt });
  }

  explodeBomb() {
    const b = this.bomb;
    b.state = 'exploded';
    const c = [b.x, b.y + 0.5, b.z];
    const sigma = BB.RADIUS / 3;
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      const d = Math.hypot(p.x - c[0], p.y + 0.9 - c[1], p.z - c[2]);
      if (d > BB.RADIUS * 1.2) continue;
      let dmg = BB.DAMAGE * Math.exp(-(d * d) / (2 * sigma * sigma));
      if (p.armor > 0) { const a = Math.min(p.armor, dmg * 0.25); p.armor -= Math.round(a); dmg -= a * 2; }
      if (dmg >= 1) {
        p.hp -= Math.round(dmg);
        if (p.socket) p.socket.emit('dmg', { d: Math.round(dmg), f: [r2(c[0]), r2(c[2])], hs: 0 });
        if (p.hp <= 0) this.killPlayer(p, null, 'bomb', false);
      }
    }
    const rr = BB.BLOCK_RADIUS;
    for (let y = Math.floor(c[1] - rr); y <= c[1] + rr; y++)
      for (let z = Math.floor(c[2] - rr); z <= c[2] + rr; z++)
        for (let x = Math.floor(c[0] - rr); x <= c[0] + rr; x++)
          if (Math.hypot(x + 0.5 - c[0], y + 0.5 - c[1], z + 0.5 - c[2]) <= rr) this.damageBlock(x, y, z, 9999);
    this.io.to(this.id).emit('bomb', { e: 'exploded', x: r2(b.x), y: r2(b.y), z: r2(b.z) });
  }

  updateGame(now) {
    switch (this.phase) {
      case 'warmup': {
        for (const p of this.players.values()) {
          if ((p.team === 'T' || p.team === 'CT') && !p.alive && now >= p.respawnAt) {
            this.giveDefaults(p);
            p.money = E.WARMUP_MONEY;
            this.spawn(p, -1);
          }
        }
        // ranked fills both sides with bots at the start, so one human is enough there
        const ready = this.mode.ranked ? this.humanCount() > 0 && (this.teamCount('T') > 0 || this.teamCount('CT') > 0)
          : this.teamCount('T') > 0 && this.teamCount('CT') > 0;
        if (!ready) { this.phaseEnd = 0; break; }
        if (!this.phaseEnd) this.phaseEnd = now + R.WARMUP * 1000;
        if (now >= this.phaseEnd) this.startMatch();
        break;
      }
      case 'freeze':
        if (now >= this.phaseEnd) {
          this.phase = 'live';
          this.phaseEnd = now + (this.mode.live || R.LIVE) * 1000;
          this.io.to(this.id).emit('live', {});
        }
        break;
      case 'live':
        if (this.mode.respawn) { this.updateRespawnMode(now); break; }
        this.updateBomb(now);
        if (this.phase !== 'live') break;
        this.checkRoundEnd(now);
        break;
      case 'post':
        this.updateBomb(now);
        if (now >= this.phaseEnd) this.afterPost();
        break;
      case 'gameover':
        if (now >= this.phaseEnd) {
          this.loadMap(this.votedMap());
          this.voteOpts = null; this.votes = new Map(); this.fires = [];
          this.phase = 'warmup';
          this.phaseEnd = 0;
          this.round = 0;
          this.score = { T: 0, CT: 0 }; this.otBlock = 0;
          this.bomb = { state: 'none' };
          this.nades = []; this.smokes = [];
          this.drops = []; this.dropKnown = null; this.dropListCache = null;   // last match's guns don't follow onto the new map
          this.io.to(this.id).emit('wreset', { map: this.mapId });
          for (const p of this.players.values()) { p.alive = false; p.respawnAt = 0; p.kills = p.deaths = p.assists = p.mvps = 0; p.gg = 0; p.recorded = false; p.lockedTeam = null; }
        }
        break;
    }
  }

  updateRespawnMode(now) {
    const M = this.mode;
    for (const p of this.players.values()) {
      if ((p.team === 'T' || p.team === 'CT') && !p.alive && now >= p.respawnAt) {
        this.giveDefaults(p);
        this.spawn(p, -1);
      }
    }
    if (M.killLimit && (this.score.T >= M.killLimit || this.score.CT >= M.killLimit)) {
      return this.endMatch(this.score.T >= M.killLimit ? 'T' : 'CT', null);
    }
    if (M.timeLimit && now >= this.phaseEnd) {   // (no time limit: the tutorial)
      let winner;
      if (M.ladder) {
        let lead = null;
        for (const p of this.players.values()) if ((p.team === 'T' || p.team === 'CT') && (!lead || p.gg > lead.gg || (p.gg === lead.gg && p.kills > lead.kills))) lead = p;
        // the other side level on ladder step AND kills → nobody won
        const tie = lead && [...this.players.values()].some((q) => (q.team === 'T' || q.team === 'CT') && q.team !== lead.team && q.gg === lead.gg && q.kills === lead.kills);
        winner = !lead || tie ? 'DRAW' : lead.team;
        return this.endMatch(winner, lead && !tie ? { n: lead.name, txt: `${lead.name} en ileri silahta (${lead.gg + 1}/${M.ladder.length})` } : null);
      }
      winner = this.score.T > this.score.CT ? 'T' : this.score.CT > this.score.T ? 'CT' : 'DRAW';
      this.endMatch(winner, null);
    }
  }

  updateBomb(now) {
    const b = this.bomb;
    if (b.state === 'carried') {
      const c = this.players.get(b.carrier);
      if (!c || !c.alive || c.team !== 'T') {
        if (c) this.dropBombIfCarrier(c);
        else this.bomb = { state: 'none' };
        return;
      }
      const site = S.siteAt(this.map, c.x, c.z);
      if (this.phase === 'live' && c.useHeld && site && c.onGround) {
        if (!c.planting) c.planting = Math.max(1, now);
        if (now - c.planting >= BB.PLANT * 1000) this.plantBomb(c, site);
      } else c.planting = 0;
    } else if (b.state === 'dropped') {
      for (const p of this.players.values()) {
        if (p.alive && p.team === 'T' && Math.hypot(p.x - b.x, p.z - b.z) < BB.PICKUP_RANGE && Math.abs(p.y - b.y) < 2 &&
          S.lineClear(this.world, [p.x, p.y + 1.0, p.z], [b.x, b.y + 0.3, b.z])) {
          this.bomb = { state: 'carried', carrier: p.id };
          for (const s2 of this.teamSockets('T')) s2.emit('bomb', { e: 'picked', by: p.name, id: p.id });
          break;
        }
      }
    } else if (b.state === 'planted') {
      if (now >= b.explodeAt) {
        this.explodeBomb();
        if (this.phase === 'live') this.endRound('T', 'bomb');
        return;
      }
      if (this.phase !== 'live') return;
      let def = b.defuser ? this.players.get(b.defuser) : null;
      // within reach AND able to touch it: not through a wall
      const inRange = (p) => p && p.alive && p.team === 'CT' && p.useHeld && p.onGround &&
        Math.hypot(p.x - b.x, p.z - b.z) < BB.DEFUSE_RANGE && Math.abs(p.y - b.y) < 2 &&
        S.lineClear(this.world, [p.x, p.y + 1.0, p.z], [b.x, b.y + 0.3, b.z]);
      if (!inRange(def)) {
        if (def) def.defusing = 0;
        def = null; b.defuser = null;
        for (const p of this.players.values()) if (inRange(p)) { def = p; break; }
        if (def) {
          b.defuser = def.id; b.defuseStart = now; b.defuseDur = (def.kit ? BB.DEFUSE_KIT : BB.DEFUSE) * 1000;
          def.defusing = Math.max(1, now);
          this.io.to(this.id).emit('bomb', { e: 'defusing', by: def.name, kit: def.kit ? 1 : 0 });
        }
      }
      if (def && now - b.defuseStart >= b.defuseDur) {
        b.state = 'defused'; b.defusedBy = def.id; def.objective = true;
        def.defusing = 0;
        def.money = Math.min(E.MAX, def.money + E.DEFUSE_REWARD);
        this.io.to(this.id).emit('bomb', { e: 'defused', by: def.name, x: r2(b.x), y: r2(b.y), z: r2(b.z) });
        this.endRound('CT', 'defuse');
      }
    }
  }

  checkRoundEnd(now) {
    const tCount = this.teamCount('T'), ctCount = this.teamCount('CT');
    const tAlive = this.aliveCount('T'), ctAlive = this.aliveCount('CT');
    const planted = this.bomb.state === 'planted';
    // clutch tracking: last player alive against 2+
    for (const [team, mine, theirs] of [['T', tAlive, ctAlive], ['CT', ctAlive, tAlive]]) {
      if (mine === 1 && theirs >= 2 && !this.clutch[team]) {
        const last = [...this.players.values()].find((p) => p.team === team && p.alive);
        if (last) this.clutch[team] = { id: last.id, vs: theirs };
      }
    }
    if (!this.mode.bomb) {
      if (tCount > 0 && tAlive === 0 && ctAlive > 0) return this.endRound('CT', 'elim');
      if (ctCount > 0 && ctAlive === 0 && tAlive > 0) return this.endRound('T', 'elim');
      if (tAlive === 0 && ctAlive === 0) return this.endRound(Math.random() < 0.5 ? 'T' : 'CT', 'elim');
      if (now >= this.phaseEnd) {
        let hpT = 0, hpCT = 0;
        for (const p of this.players.values()) if (p.alive) { if (p.team === 'T') hpT += p.hp; else if (p.team === 'CT') hpCT += p.hp; }
        return this.endRound(tAlive > ctAlive || (tAlive === ctAlive && hpT > hpCT) ? 'T' : 'CT', 'time');
      }
      return;
    }
    if (ctCount > 0 && ctAlive === 0) return this.endRound('T', 'elim');
    if (ctCount === 0) return this.endRound('T', 'elim');
    if (!planted && (tCount === 0 || tAlive === 0)) return this.endRound('CT', 'elim');
    if (!planted && now >= this.phaseEnd) return this.endRound('CT', 'time');
  }

  // -------------------------------------------------------------------------
  // TICK
  // -------------------------------------------------------------------------
  safeTick() {
    try { this.tick(); } catch (err) { console.error('[room ' + this.id + '] tick error', err); }
  }

  tick() {
    const real = Date.now();
    // Real elapsed time (not the nominal 33 ms): keeps movement speed correct even when
    // the host CPU is throttled and timers fire late (e.g. free cloud tiers).
    const elapsed = Math.min(0.5, Math.max(0, (real - this.lastTickReal) / 1000));
    this.lastTickReal = real;
    const now = this.now();
    this.tickCount++;

    if (this.navDirty) { this.nav = S.buildNav(this.world); this.navVersion++; this.navDirty = false; }

    // Bots think at 15 Hz (staggered) — plenty for human-like reactions, halves CPU cost
    let bi = 0;
    for (const b of this.bots.values()) {
      if ((this.tickCount + bi++) % 2 === 0) b.think(now, 2);
    }

    const stepDt = 1 / CONFIG.INPUT_RATE;
    for (const p of this.players.values()) {
      // movement allowance: lets a briefly lagging client catch up, but a client that goes silent
      // on purpose can bank at most 0.15 s (was 0.5 s → a 2.6 m "lag-switch" jump in one tick)
      p.budget = Math.min(p.budget + elapsed, p.inputQueue.length ? 0.25 : 0.15);   // real time exactly (1.03 was a 3 % speedhack)
      if (p.reloadEnd && now >= p.reloadEnd) {
        const ws = p.weapons[p.slot];
        if (ws && p.slot !== 4) {
          const w = WEAPONS[ws.id];
          const take = Math.min(w.mag - ws.ammo, ws.reserve);
          ws.ammo += take; ws.reserve -= take;
        }
        p.reloadEnd = 0;
      }
      let steps = 0;
      while (p.inputQueue.length && p.budget >= stepDt * 0.999 && steps++ < 6) {
        const inp = p.inputQueue.shift();
        p.budget -= stepDt;
        this.applyInput(p, inp, stepDt);
      }
      if (p.alive) {
        p.history.push({ t: now, x: p.x, y: p.y, z: p.z, crouch: p.crouch });
        while (p.history.length && p.history[0].t < now - 1000) p.history.shift();
      }
    }

    this.updateGrenades(now, elapsed || 1 / CONFIG.TICK_RATE);
    if (this.drops.length) this.updateDrops(now, elapsed || 1 / CONFIG.TICK_RATE);
    this.updateGame(this.now());

    if (this.pendingBlocks.length) {
      this.io.to(this.id).emit('blocks', this.pendingBlocks);
      this.pendingBlocks = [];
    }
    this.sendSnapshots(now);
  }

  applyInput(p, inp, dt) {
    p.lastSeq = inp.seq;
    p.yaw = inp.yaw; p.pitch = inp.pitch;
    p.buttons = inp.b;
    if (!p.alive) { p.useHeld = false; return; }
    p.useHeld = !!(inp.b & BTN.USE);
    const frozen = this.phase === 'freeze' || this.phase === 'gameover' || !!p.planting || !!p.defusing;
    const ev = S.stepPlayer(p, inp, dt, this.world, { speedMul: S.weaponSpeedMul(this.currentWeaponId(p), p.scoped > 0), frozen });
    if (ev.landSpeed > CONFIG.FALL.SAFE_SPEED) {
      const dmg = Math.round((ev.landSpeed - CONFIG.FALL.SAFE_SPEED) * CONFIG.FALL.DMG_PER);
      if (dmg > 0) {
        p.hp -= dmg;
        if (p.socket) p.socket.emit('dmg', { d: dmg, f: null, hs: 0 });
        if (p.hp <= 0) this.killPlayer(p, null, 'fall', false);
      }
    }
  }

  // -------------------------------------------------------------------------
  // SNAPSHOTS
  // -------------------------------------------------------------------------
  bombPublic(now, team) {
    const b = this.bomb;
    const o = { s: b.state };
    if (b.state === 'carried' && team !== 'CT') o.c = b.carrier;   // who has it is the attackers' secret
    // a dropped / carried bomb is the attackers' secret too (where it lies, when it is picked up)
    if (team === 'CT' && (b.state === 'dropped' || b.state === 'carried')) o.s = 'none';
    else if (b.state === 'dropped' || b.state === 'planted' || b.state === 'defused' || b.state === 'exploded') { o.x = r2(b.x); o.y = r2(b.y); o.z = r2(b.z); }
    if (b.state === 'planted') {
      o.ex = b.explodeAt; o.site = b.site;
      if (b.defuser) o.dp = r3(Math.min(1, (now - b.defuseStart) / b.defuseDur));
    }
    return o;
  }

  /** can `team` know about grenade g? its own always; an enemy one once a living teammate is near it or sees it */
  nadeSeenBy(team, g, now) {
    if (g.team === team) return true;
    // just thrown, still in the thrower's hand: only for those who can see the thrower
    if (now - g.t0 < 200) { const v = this.visibleEnemies(team, now); return !v || v.has(g.owner); }
    return this.posSeenBy(team, g.x, g.y, g.z, now);
  }
  roundPlaying() { return this.phase === 'live' || this.phase === 'freeze' || this.phase === 'post'; }
  /** is a point right next to, or in plain sight of, a living member of `team`? */
  posSeenBy(team, x, y, z, now) {
    for (const q of this.players.values()) {
      if (!q.alive || q.team !== team) continue;
      const dx = q.x - x, dz = q.z - z;
      if (dx * dx + dz * dz < 16) return true;   // right next to it (was 30 m: through walls)
      const eye = [q.x, q.y + 1.6, q.z], at = [x, y + 0.2, z];
      if (S.lineClear(this.world, eye, at) && !S.smokeBlocks(this.smokes, eye, at, now)) return true;
    }
    return false;
  }
  /**
   * Weapons on the ground as one team knows them: a drop shows up once someone of that team could see
   * it, and one picked up out of their sight stays on their list until they look at the spot again
   * (otherwise drops and pick-ups behind walls gave enemies away). Rechecked every 3 ticks.
   */
  dropsFor(team, now) {
    this.dropKnown = this.dropKnown || { T: new Map(), CT: new Map() };
    const known = this.dropKnown[team];
    if (this.tickCount % 3 === 0 || !this.dropListCache || !this.dropListCache[team]) {
      const live = new Map(this.drops.map((d) => [d.id, d]));
      for (const d of this.drops) {
        const row = [d.id, d.wid, r2(d.x), r2(d.y), r2(d.z), r2(d.yaw), d.sk || ''];
        if (known.has(d.id) || !this.roundPlaying() || this.posSeenBy(team, d.x, d.y, d.z, now)) known.set(d.id, row);
      }
      for (const [id, row] of known) if (!live.has(id) && (!this.roundPlaying() || this.posSeenBy(team, row[2], row[3], row[4], now))) known.delete(id);
      this.dropListCache = this.dropListCache || {};
      this.dropListCache[team] = [...known.values()];
    }
    return this.dropListCache[team];
  }
  /** send to every human socket; spectators get it SPEC_DELAY late during rounds, like their snapshots */
  emitFiltered(ev, msg, allow) {
    const late = this.phase === 'live' || this.phase === 'freeze';
    for (const q of this.players.values()) {
      if (!q.socket) continue;
      if (q.team !== 'T' && q.team !== 'CT') {
        if (!late) q.socket.emit(ev, msg);
        else { const s2 = q.socket; setTimeout(() => s2.emit(ev, msg), SPEC_DELAY); }
      } else if (allow(q)) q.socket.emit(ev, msg);
    }
  }

  roster(viewerTeam) {
    // spectators get money / weapons only between rounds (live it would be one side's intel)
    const open = !viewerTeam || (viewerTeam === 'SPEC' && this.phase !== 'live' && this.phase !== 'freeze') || this.phase === 'warmup' || this.phase === 'gameover';
    return [...this.players.values()].map((p) => {
      const mine = open || p.team === viewerTeam || (p.team !== 'T' && p.team !== 'CT');
      return {
        i: p.id, n: p.name, t: p.team, k: p.kills, d: p.deaths, a: p.assists, mv: p.mvps,
        m: mine ? p.money : undefined, pg: p.isBot ? 0 : p.ping, bt: p.isBot ? 1 : 0, al: p.alive ? 1 : 0, nu: p.num,
        ar: mine ? (p.armor > 0 ? (p.helmet ? 2 : 1) : 0) : undefined, wp: mine && p.alive ? this.currentWeaponId(p) : '',
        sk: p.equip && Object.keys(p.equip).length ? p.equip : undefined, bk: p.acct ? blockKey(p.acct) : undefined, lv: p.level || undefined,
        rk: this.mode.ranked && p.rankId ? p.rankId : undefined, gg: this.mode.ladder ? p.gg : undefined
      };
    });
  }

  youState(p, now) {
    const wp = {};
    for (const s of [1, 2, 3]) { const ws = p.weapons[s]; wp[s] = ws ? [ws.id, ws.ammo, ws.reserve] : null; }
    const nc = this.nadeCount(p);
    wp[4] = nc > 0 ? [p.nadeSel && p.nades[p.nadeSel] ? p.nadeSel : GRENADE_ORDER.find((n) => p.nades[n] > 0), nc, 0] : null;
    const y = {
      s: p.lastSeq, x: r3(p.x), y: r3(p.y), z: r3(p.z), vx: r3(p.vx), vy: r3(p.vy), vz: r3(p.vz),
      og: p.onGround ? 1 : 0, c: p.crouch ? 1 : 0, a: p.alive ? 1 : 0, tm: p.team,
      hp: Math.max(0, p.hp), ar: p.armor, hm: p.helmet ? 1 : 0, kt: p.kit ? 1 : 0, m: p.money,
      sl: p.slot, wp, nd: GRENADE_ORDER.map((k) => p.nades[k] || 0),
      rl: p.reloadEnd ? Math.max(0, p.reloadEnd - now) : 0, dr: Math.max(0, p.drawEnd - now),
      ss: p.lastShotSeq, sc: p.scoped, cb: this.canBuy(p) ? 1 : 0
    };
    if (p.planting) y.pl = r3(Math.min(1, (now - p.planting) / (BB.PLANT * 1000)));
    if (this.mode.ladder) y.gg = p.gg;
    if (p.protectUntil > now) y.pr = 1;
    if (p.forceSync) { y.fs = 1; y.yw = r3(p.yaw); y.pt = r3(p.pitch); p.forceSync = false; }
    return y;
  }

  /**
   * Anti-wallhack: which enemies may team `team` know about right now?
   * An enemy is sent only if some living player of that team has line of sight to it (head, chest or
   * a point a quarter second ahead of it, so it never pops in late), is very close to it, or saw it
   * in the last 0.5 s. Outside live play everything is sent. Cost: ~2-3k cheap voxel rays/s per room.
   */
  visibleEnemies(team, now) {
    if (this.phase === 'warmup' || this.phase === 'gameover') return null;   // null = everyone (no round being played)
    // full re-check every other tick (≈66 ms); in between, the last answer plus anyone who just died
    this.visCache = this.visCache || {};
    const c = this.visCache[team];
    if (c && c.tick === this.tickCount - 1 && c.round === this.round) {
      c.tick = -1;   // next tick checks again
      for (const q of this.players.values()) if (!q.alive && q.team !== team) c.set.add(q.id);
      return c.set;
    }
    const seen = this.visibleEnemiesNow(team, now);
    this.visCache[team] = { tick: this.tickCount, round: this.round, set: seen };
    return seen;
  }
  visibleEnemiesNow(team, now) {
    const seen = new Set();
    const mine = [], theirs = [];
    for (const q of this.players.values()) {
      if (q.team === team && q.alive) mine.push(q);
      else if (q.team !== team && (q.team === 'T' || q.team === 'CT')) theirs.push(q);
    }
    const memo = this.visMemo || (this.visMemo = new Map());
    for (const e of theirs) {
      if (!e.alive) { seen.add(e.id); continue; }   // bodies lie where everyone saw them fall
      const key = team + e.id;
      // seen within the last 0.9 s stays sent: a peek that is visible on the screen must not blink
      let vis = memo.has(key) && memo.get(key) > now - 900, fresh = false;
      const eh = S.eyeHeight(e);
      for (let i = 0; i < mine.length && !vis; i++) {
        const m = mine[i];
        const dx = e.x - m.x, dz = e.z - m.z;
        if (dx * dx + dz * dz < 9) { vis = fresh = true; break; }
        // the whole body, not three points: head, shoulders on both sides (across the line of
        // sight), hips, knees — plus where they will be a moment later
        const len = Math.hypot(dx, dz) || 1, sx = -dz / len * 0.4, sz = dx / len * 0.4;
        const px = e.x + e.vx * 0.25, pz = e.z + e.vz * 0.25;
        // (offset / predicted points only count when reachable from the body itself: never through a wall)
        const ec = [e.x, e.y + 1.0, e.z];
        const pts = [[e.x, e.y + eh + 0.15, e.z], [e.x, e.y + 0.95, e.z]];
        for (const pt of [[e.x + sx, e.y + eh - 0.25, e.z + sz], [e.x - sx, e.y + eh - 0.25, e.z - sz],
          [e.x + sx, e.y + 0.45, e.z + sz], [e.x - sx, e.y + 0.45, e.z - sz], [px, e.y + 1.2, pz]]) if (S.lineClear(this.world, ec, pt)) pts.push(pt);
        // and from where the viewer's own eye can be: leaning a little either side or a step ahead
        // (again only where that eye could really be, not inside / behind the wall in front of it)
        const mh = S.eyeHeight(m);
        const eye0 = [m.x, m.y + mh, m.z];
        const eyes = [eye0];
        for (const ey of [[m.x + sx * 0.8, m.y + mh, m.z + sz * 0.8], [m.x - sx * 0.8, m.y + mh, m.z - sz * 0.8],
          [m.x + S.clamp(m.vx * 0.2, -0.6, 0.6), m.y + mh, m.z + S.clamp(m.vz * 0.2, -0.6, 0.6)]]) if (S.lineClear(this.world, eye0, ey)) eyes.push(ey);
        for (const eye of eyes) {
          for (const pt of pts) if (S.lineClear(this.world, eye, pt) && !S.smokeBlocks(this.smokes, eye, pt, now)) { vis = fresh = true; break; }
          if (vis) break;
        }
      }
      if (fresh) {
        // a new sighting (not seen for a while): the clock for the reaction-time check starts here
        if (!(memo.has(key) && memo.get(key) > now - 900)) { this.seenAt = this.seenAt || new Map(); this.seenAt.set(key, now); }
        memo.set(key, now);
      }
      if (vis) seen.add(e.id);
    }
    return seen;
  }

  sendSnapshots(now) {
    const rows = new Map();
    for (const p of this.players.values()) {
      if (p.team !== 'T' && p.team !== 'CT') continue;
      // compact wire format (≈45% smaller than named objects):
      // [id, x, y, z, yaw, pitch, vx, vz, flags, team(0=T,1=CT), weapon, hp]
      const flags = (p.crouch ? 1 : 0) | (p.alive ? 2 : 0) | (p.onGround ? 4 : 0) | (p.reloadEnd ? 8 : 0) | (p.planting ? 16 : 0) | (p.defusing ? 32 : 0);
      rows.set(p.id, [p.id, r2(p.x), r2(p.y), r2(p.z), r3(p.yaw), r3(p.pitch), Math.round(p.vx * 10) / 10, Math.round(p.vz * 10) / 10,
        flags, p.team === 'CT' ? 1 : 0, this.currentWeaponId(p), Math.max(0, p.hp)]);
    }
    // per team: teammates in full, enemies only when visible and never with their health
    const teamRows = {};
    for (const team of ['T', 'CT']) {
      const vis = this.visibleEnemies(team, now);
      const out = [];
      for (const [id, row] of rows) {
        const q = this.players.get(id);
        if (q.team === team) { out.push(row); continue; }
        if (vis && !vis.has(id)) continue;
        const r = row.slice(); r[11] = q.alive ? 100 : 0; out.push(r);
      }
      teamRows[team] = out;
    }
    // grenades in flight: own team's always, enemy ones only once seen (their spawn point is the thrower's eye)
    const nadesFor = { SPEC: this.nades.map((g) => [g.id, g.type, r2(g.x), r2(g.y), r2(g.z)]) };
    for (const team of ['T', 'CT']) nadesFor[team] = this.nades.filter((g) => this.nadeSeenBy(team, g, now)).map((g) => [g.id, g.type, r2(g.x), r2(g.y), r2(g.z)]);
    const sendRoster = this.tickCount % 15 === 1;
    const rosterFor = {}, bombFor = {};
    for (const team of ['T', 'CT', 'SPEC']) {
      bombFor[team] = this.bombPublic(now, team);
      if (sendRoster) rosterFor[team] = this.roster(team);
    }
    const dropsFor = { T: this.dropsFor('T', now), CT: this.dropsFor('CT', now),
      SPEC: this.drops.map((d) => [d.id, d.wid, r2(d.x), r2(d.y), r2(d.z), r2(d.yaw), d.sk || '']) };
    // spectators see everyone, but 2.5 s late during live rounds: a ghosting spectator on voice
    // chat must not be a free real-time radar for one side (players, grenades, bomb, drops)
    const all = [...rows.values()];
    let specRows = all;
    if (this.phase === 'live' || this.phase === 'freeze') {
      this.specBuf = this.specBuf || [];
      this.specBuf.push({ t: now, rows: all, g: nadesFor.SPEC, b: bombFor.SPEC, d: dropsFor.SPEC });
      while (this.specBuf.length > 1 && now - this.specBuf[1].t >= SPEC_DELAY) this.specBuf.shift();
      const old = this.specBuf[0];   // ≈ SPEC_DELAY old (the buffer fills during freeze time)
      specRows = old.rows;
      nadesFor.SPEC = old.g; bombFor.SPEC = old.b; dropsFor.SPEC = old.d;
    } else this.specBuf = null;
    const base = {
      t: now, ph: this.phase, pe: this.phaseEnd, rd: this.round, sc: this.score, be: this.buyEnd
    };
    if (this.fires.length) base.f = this.fires.map((f) => [f.id, r2(f.x), f.y, r2(f.z), f.t0]);
    if (this.smokes.length) base.sm = this.smokes.map((s) => [s.id, r2(s.x), r2(s.y), r2(s.z), s.t0]);
    for (const p of this.players.values()) {
      if (!p.socket) continue;
      const team = p.team === 'T' || p.team === 'CT' ? p.team : 'SPEC';
      const msg = Object.assign({}, base, { p: team === 'SPEC' ? specRows : teamRows[team], b: bombFor[team], y: this.youState(p, now) });
      if (nadesFor[team].length) msg.g = nadesFor[team];
      if (dropsFor[team].length) msg.d = dropsFor[team];
      if (sendRoster) msg.r = rosterFor[team];
      p.socket.volatile.emit('snap', msg);
    }
  }

  broadcastMsg(text) { this.io.to(this.id).emit('msg', { text }); }
  /** send to every human socket of a team (team chat / voice signalling) */
  teamSockets(team, exceptId) {
    const out = [];
    for (const q of this.players.values()) if (q.socket && q.team === team && q.id !== exceptId) out.push(q.socket);
    return out;
  }

  initPayload(p) {
    return {
      id: p.id, num: p.num, room: this.id, t: this.now(), blocks: this.worldDiff(), roster: this.roster(p.team === 'T' || p.team === 'CT' ? p.team : 'SPEC'),
      version: CONFIG.VERSION, map: this.mapId, difficulty: this.diff.id, mode: this.mode.id
    };
  }
}

module.exports = Room;
