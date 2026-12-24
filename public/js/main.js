/*
 * BLOCK OPS: TACTICAL DRIFT — client entry.
 * Fixed-step client-side prediction + server reconciliation, entity interpolation,
 * lag-compensated shooting (sends render time), recoil-driven camera, spectating,
 * menus and the full render pipeline.
 */
import { Renderer, BoxBatch, M4 } from './engine.js';
import { WorldRenderer } from './world.js';
import { ViewModel } from './viewmodel.js';
import { Avatar, buildBomb, buildGun } from './models.js';
import { Effects, setParticleBudget } from './effects.js';
import { Sfx } from './audio.js';
import { Input, ACTIONS, loadLayoutMap, savedKey } from './input.js';
import { HUD } from './hud.js';
import { Net } from './net.js';
import { Voice } from './voice.js';
import { Friends } from './friends.js';
import { LayoutEditor } from './layout.js';
import { Account } from './account.js';
import { buildScenery, SKIES } from './scenery.js';
import { Tutorial } from './tutorial.js';

const S = window.SHARED;
const { CONFIG, WEAPONS, BTN } = S;
const COS = window.COSMETICS;
const KILLCAM_FALL = 900, KILLCAM_LEN = 3000, KILLCAM_BEFORE = 2500;
const STEP = 1 / CONFIG.INPUT_RATE;
const $ = (id) => document.getElementById(id);

const isTouch = (window.matchMedia && matchMedia('(pointer: coarse)').matches) || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
if (isTouch) document.body.classList.add('touch');

// ---------------------------------------------------------------------------
// GRAPHICS TIERS + DEVICE DETECTION
// ---------------------------------------------------------------------------
const TIERS = {
  low: { label: 'Düşük', ratio: 0.75, msaa: false, particles: 150, smoke: 34, clouds: false, lights: 2, fog: 0.75, sat: 1.06 },
  medium: { label: 'Orta', ratio: 1.0, msaa: !isTouch, particles: 300, smoke: 50, clouds: true, lights: true, fog: 0.9, sat: 1.1 },
  high: { label: 'Yüksek', ratio: 1.5, msaa: true, particles: 600, smoke: 70, clouds: true, lights: true, fog: 1.0, sat: 1.12 },
  ultra: { label: 'Ultra', ratio: 2.0, msaa: true, particles: 900, smoke: 90, clouds: true, lights: true, fog: 1.25, sat: 1.15 }
};
const TIER_ORDER = ['low', 'medium', 'high', 'ultra'];
/** lowest render scale auto mode may use: never below 0.75 so the picture doesn't turn to pixels */
function minRatioFor(maxRatio) { return Math.min(maxRatio, Math.max(0.75, maxRatio * 0.8)); }
function probeGpu() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
    return String(r || '');
  } catch { return ''; }
}
/** Picks a graphics tier from the GPU name, RAM and CPU cores. */
function detectTier(gpu) {
  const g = gpu.toLowerCase();
  const mem = navigator.deviceMemory || 0, cores = navigator.hardwareConcurrency || 4;
  if (/swiftshader|llvmpipe|softpipe|software|basic render/.test(g)) return 'low';
  let t;
  if (isTouch) {
    const adreno = /adreno[^0-9]*(\d{3})/.exec(g), mali = /mali-?g(\d+)/.exec(g);
    if (/apple/.test(g) || /iphone|ipad/i.test(navigator.userAgent)) t = 'high';
    else if (/xclipse|immortalis/.test(g)) t = 'high';
    else if (adreno) { const n = +adreno[1]; t = n >= 730 ? 'ultra' : n >= 640 ? 'high' : n >= 610 ? 'medium' : 'low'; }
    else if (mali) { const n = +mali[1]; t = n >= 710 || (n >= 76 && n < 100) ? (cores >= 8 ? 'high' : 'medium') : n >= 52 ? 'medium' : 'low'; }
    else t = 'medium';
    if (mem && mem <= 3) t = 'low';
    else if (mem && mem <= 4 && t !== 'low') t = 'medium';
  } else {
    if (/rtx|gtx (9|1[0-9]|16)|radeon rx|radeon pro|arc\(tm\) a|arc a\d/.test(g)) t = 'ultra';
    else if (/geforce|nvidia|radeon(?!.*graphics)|apple m\d|iris\(r\) xe|iris xe/.test(g)) t = 'high';
    else if (/radeon.*graphics|vega/.test(g)) t = 'high';
    else if (/intel/.test(g)) t = 'medium';
    else t = 'high';
    if (mem && mem <= 4 && t !== 'low') t = 'medium';
  }
  return t;
}

// ---------------------------------------------------------------------------
// SETTINGS
// ---------------------------------------------------------------------------
const DEFAULTS = { name: '', room: '', bots: '9', server: '', sens: 1, tsens: 1, fov: 82, vol: 0.7, quality: 'auto', map: 'dustgrid', difficulty: 'medium', showFps: false,
  voice: false, voiceMode: 'ptt', vvol: 0.9, mode: 'comp', vibrate: true, killcam: true, amb: 0.5 };
function loadSettings() {
  try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('blockops.settings') || '{}')); }
  catch { return Object.assign({}, DEFAULTS); }
}
function saveSettings(s) { try { localStorage.setItem('blockops.settings', JSON.stringify(s)); } catch { /* storage unavailable */ } }

// ---------------------------------------------------------------------------
// GAME
// ---------------------------------------------------------------------------
class Game {
  constructor() {
    this.settings = loadSettings();
    this.canvas = $('game');
    const q = this.settings.quality;
    const dpr = window.devicePixelRatio || 1;
    this.isTouch = isTouch;
    // graphics tier: chosen by the player, or detected from the device ("auto")
    this.probedGpu = probeGpu();
    this.detectedTier = detectTier(this.probedGpu);
    // Auto mode always starts at the detected tier. (Older builds saved every live downgrade
    // forever, so one stutter could leave a fast PC on "Düşük" for good: forget it.)
    if (this.settings.autoTier) { this.settings.autoTier = null; saveSettings(this.settings); }
    this.tierId = TIERS[q] ? q : this.detectedTier;
    const T = this.tier = TIERS[this.tierId];
    this.maxRatio = Math.min(dpr, T.ratio);
    this.minRatio = q === 'auto' ? minRatioFor(this.maxRatio) : this.maxRatio;
    this.renderer = new Renderer(this.canvas, { antialias: T.msaa, pixelRatio: this.maxRatio });
    this.renderer.saturation = T.sat;
    this.lastScaleDown = 0;
    this.perf = {
      particles: T.particles, smokeCubes: T.smoke, clouds: T.clouds, dynamicLights: T.lights,
      hudHz: isTouch ? 20 : 30, radarHz: this.tierId === 'low' || isTouch ? 10 : 20, chunkBudgetMs: isTouch ? 3 : 5
    };
    setParticleBudget(this.perf.particles);
    this.renderer.dynamicLights = this.perf.dynamicLights;
    this.hudAt = 0; this.tagsAt = 0; this.lowFpsTimeTier = 0; this.highFpsTimeTier = 0; this.badChecks = 0;
    this.frameTimes = []; this.lastScaleCheck = performance.now();
    this.detectGpu();
    this.opaque = new BoxBatch(this.renderer, 2048);
    this.alphaBatch = new BoxBatch(this.renderer, 512);
    this.addBatch = new BoxBatch(this.renderer, 512);
    this.vmBatch = new BoxBatch(this.renderer, 256);
    this.vmAdd = new BoxBatch(this.renderer, 32);

    this.world = new S.VoxelWorld();
    this.worldR = new WorldRenderer(this.renderer, this.world);
    this.fx = new Effects(this.world);
    this.fx.smokeCubes = this.perf.smokeCubes;
    this.vm = new ViewModel();
    this.sfx = new Sfx();
    this.sfx.setVolume(this.settings.vol);
    this.input = new Input(this.canvas, $('touch'), isTouch);
    this.input.sens = this.settings.sens;
    this.input.touchSens = this.settings.tsens;
    this.hud = new HUD(this);
    this.net = null;
    this.nadeModels = {};
    for (const n of S.GRENADE_ORDER) this.nadeModels[n] = buildGun(n);
    this.blocked = new Set(JSON.parse(localStorage.getItem('blockops.blocked') || '[]'));
    this.rosterMap = new Map();
    this.mapThumbs = {};
    this.loadWorld(S.MAPS[this.settings.map] ? this.settings.map : S.MAP_ORDER[0]);

    this.proj = M4.create(); this.view = M4.create(); this.vp = M4.create();
    this.camWorld = M4.create();
    this.bomb = buildBomb();
    this.clouds = this.makeClouds();
    this.tagEls = new Map();

    this.gunModels = {};
    this.showcase = [new Avatar('T'), new Avatar('CT')];
    this.showcase[0].setWeapon('krait'); this.showcase[1].setWeapon('sentinel');
    this.drops = [];

    this.resetState();
    this.voice = new Voice(this);
    this.voice.onStatus = (t) => this.hud.centerMsg('🎤 ' + t, 3000);
    this.talkers = new Map();
    this.friends = new Friends(this);
    this.account = new Account(this);
    this.layout = new LayoutEditor(this);
    this.bindUI();
    this.bindInput();
    this.lobbyUrl = this.settings.server || (location.protocol.startsWith('http') ? location.origin : (window.BLOCKOPS_CONFIG && window.BLOCKOPS_CONFIG.serverUrl) || '');
    this.friends.connect(this.lobbyUrl);
    this.pollOnline();
    setInterval(() => this.pollOnline(), 20000);
    $('newsBody').innerHTML = '<b>v' + CONFIG.VERSION + '</b> · 🎓 Yeni oyuncular için eğitim (Oyna sekmesi)<br>🛡 Otomatik hile tespiti<br>⏱ 12-12 olursa MR3 uzatma<br>' + (isTouch ? '' : '⌨ Tuş atama (Kontroller sekmesi)<br>') + '🔌 Bağlantın koparsa aynı maça geri dön<br>🛡 Daha sıkı hile koruması<br>🎖 Profil, seviye, rütbe<br>🛒 Her silaha özel kaplama koleksiyonu (85 kaplama)<br>🏆 Dereceli · ☠ Ölüm Maçı · 🔫 Silah Oyunu · 🔪 Bıçak · ⚔ 1v1<br>🔥 Molotof + 💥 duvar kıran C4<br>🗺 2 yeni harita + harita oylaması<br>🎥 Leş kamerası · 🎉 Parti sistemi';
    this.applyShowcaseCosmetics();
    window.addEventListener('resize', () => this.renderer.resize());
    window.addEventListener('orientationchange', () => setTimeout(() => this.renderer.resize(), 200));
    this.last = performance.now();
    this.fpsAcc = 0; this.fpsFrames = 0; this.fps = 0;
    requestAnimationFrame((t) => this.frame(t));
  }

  resetState() {
    this.inGame = false;
    this.myId = null; this.myNum = 0; this.roomId = '';
    this.me = { x: 32.5, y: 1, z: 32.5, vx: 0, vy: 0, vz: 0, onGround: true, crouch: false };
    this.smooth = [0, 0, 0];
    this.yaw = 0; this.pitch = 0;
    this.seq = 0; this.pending = []; this.sendBuf = []; this.lastSend = 0;
    this.accum = 0;
    this.you = null; this.myTeam = 'SPEC'; this.alive = false;
    this.phase = 'warmup'; this.phaseEnd = 0; this.round = 0; this.score = { T: 0, CT: 0 }; this.bombState = { s: 'none' };
    this.remotes = new Map();
    this.slot = 2; this.lastSwitchLocal = -1e9; this.drawUntil = 0; this.prevSlot = 3;
    this.reloadUntil = 0; this.reloadReqAt = -1e9;
    this.shotSeq = 0; this.lastFireLocal = -1e9; this.recoilIdx = 0; this.unacked = [];
    this.triggerHeld = false; this.dryClick = false;
    this.recoilView = [0, 0]; this.punch = [0, 0];
    this.scoped = 0;
    this.eyeH = CONFIG.PLAYER.EYE;
    this.stepDist = 0;
    this.specIdx = 0; this.specTarget = null; this.deathTime = 0; this.deathPos = null; this.killerId = null;
    this.lastBeep = 0;
    this.menuCam = 0;
    this.showStats = false;
    this.paused = false;
    this.chatOpen = false;
    this.nadesView = new Map();
    this.smokes = [];
    this.flashUntil = 0; this.flashDur = 1;
    this.interpDelay = CONFIG.INTERP_DELAY_MS; this.snapJitter = 0; this.lastSnapAt = 0;
    this.radarDots = []; this.radarBomb = null; this.radarCenter = [32, 32]; this.lastRadar = 0;
    this.seenEnemy = new Map();
    this.difficulty = this.settings ? this.settings.difficulty : 'medium';
    this.mode = this.settings ? this.settings.mode : 'comp';
    this.fires = [];
    this.selfBuf = []; this.selfGhost = null; this.killcam = null; this.endOpen = false;
    this.gg = 0;
    if (this.fx) { this.fx.particles = []; this.fx.decals = []; this.fx.tracers = []; }
  }

  makeClouds() {
    const rng = S.mulberry32(42);
    const out = [];
    for (let i = 0; i < 22; i++) out.push({ x: rng() * 200 - 70, y: 48 + rng() * 8, z: rng() * 200 - 70, sx: 8 + rng() * 14, sz: 6 + rng() * 10 });
    return out;
  }

  /**
   * Detect software rendering (browser hardware acceleration off / no GPU driver).
   * That is the #1 cause of extreme lag: the game is then drawn by the CPU at 1-10 FPS.
   */
  detectGpu() {
    const gl = this.renderer.gl;
    let name = '';
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    } catch { name = ''; }
    this.gpuName = String(name || 'bilinmiyor');
    this.softwareGpu = /swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/i.test(this.gpuName);
    if (this.softwareGpu) {
      // keep it playable as much as possible
      this.maxRatio = 0.6; this.minRatio = 0.45;
      this.renderer.setPixelRatio(0.6);
      const w = $('gpuWarn');
      w.classList.remove('hidden');
      w.innerHTML = '⚠ <b>Ekran kartı kullanılmıyor</b> — oyun işlemcide çiziliyor, bu yüzden çok kasar.<br>' +
        'Chrome/Edge: <b>Ayarlar → Sistem → "Mümkün olduğunda grafik hızlandırmayı kullan"</b> seçeneğini AÇ ve tarayıcıyı yeniden başlat.<br>' +
        '<small>Algılanan: ' + this.gpuName.replace(/[<>&]/g, '') + '</small>';
    }
  }

  async pollOnline() {
    try {
      const base = location.protocol.startsWith('http') && !this.settings.server ? '' : (this.lobbyUrl || '').replace(/\/$/, '');
      const r = await fetch(base + '/health', { cache: 'no-store' });
      const h = await r.json();
      $('onlineCount').textContent = `${h.players} oyuncu çevrimiçi · ${h.rooms} aktif oda`;
    } catch { $('onlineCount').textContent = 'Sunucu uyanıyor…'; }
  }

  joinRoom(code) {
    if (this.inGame) this.leave();
    $('inRoom').value = code;
    this.start(code);
  }

  // -------------------------------------------------------------------------
  // WORLD / MAP LOADING
  // -------------------------------------------------------------------------
  loadWorld(mapId) {
    this.mapId = mapId;
    const map = S.getMap(mapId);
    S.generateMap(this.world, mapId);
    this.renderer.setTheme(Object.assign({}, map.theme, { sky: SKIES[mapId] }));
    // the view reaches the horizon now (scenery outside the map): fog starts later and ends far out,
    // which also keeps far players clear through a scope
    this.renderer.fog = [map.theme.fog[0] * 1.5 * this.tier.fog, Math.min(300, map.theme.fog[1] * 2.0 * this.tier.fog)];
    if (!this.sceneryBatch) this.sceneryBatch = new BoxBatch(this.renderer, 2048);
    buildScenery(this.sceneryBatch, mapId, !this.tier.clouds);
    this.worldR.markAll();
    this.radarImg = WorldRenderer.topDownCanvas(this.world, map, 4, true);
    if (this.fx) { this.fx.particles = []; this.fx.decals = []; this.fx.tracers = []; }
    const rm = $('radarMap'); if (rm) rm.textContent = map.name.toUpperCase();
    if (this.inGame) { this.sfx.setAmbienceVolume(this.settings.amb); this.sfx.ambience(map.amb || null); }
  }

  buildMenu() {
    const cards = $('mapCards');
    cards.innerHTML = '';
    const tmp = new S.VoxelWorld();
    for (const id of S.MAP_ORDER) {
      const m = S.getMap(id);
      S.generateMap(tmp, id);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'map-card' + (id === this.settings.map ? ' on' : '');
      card.setAttribute('aria-label', 'Harita: ' + m.name);
      const thumb = WorldRenderer.topDownCanvas(tmp, m, 3);
      const cv = document.createElement('canvas');
      cv.width = 192; cv.height = 120;
      const ctx = cv.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(thumb, 0, (thumb.height - thumb.width * 120 / 192) / 2, thumb.width, thumb.width * 120 / 192, 0, 0, 192, 120);
      card.appendChild(cv);
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.innerHTML = `<div class="name">${m.name.toUpperCase()}</div><div class="desc">${m.desc}</div>`;
      card.appendChild(meta);
      card.addEventListener('click', () => {
        this.settings.map = id; saveSettings(this.settings);
        cards.querySelectorAll('.map-card').forEach((c) => c.classList.remove('on'));
        card.classList.add('on');
        if (!this.inGame) this.loadWorld(id);
      });
      cards.appendChild(card);
    }
    const mb = $('modeBtns');
    mb.innerHTML = '';
    if (!S.MODES[this.settings.mode]) this.settings.mode = 'comp';
    for (const id of S.MODE_ORDER) {
      const m = S.MODES[id];
      const b = document.createElement('button');
      b.className = 'mode-btn' + (id === this.settings.mode ? ' on' : '') + (m.ranked ? ' ranked' : '');
      b.innerHTML = `<span class="mi">${m.icon}</span><b>${m.label}</b><small>${m.perTeam === 1 ? '1v1' : m.perTeam + 'v' + m.perTeam}</small>`;
      b.addEventListener('click', () => {
        this.settings.mode = id; saveSettings(this.settings);
        mb.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
        this.showModeDesc();
      });
      mb.appendChild(b);
    }
    this.showModeDesc();
    const db = $('diffBtns');
    db.innerHTML = '';
    for (const id of ['easy', 'medium', 'hard']) {
      const d = S.DIFFICULTY[id];
      const b = document.createElement('button');
      b.className = id + (id === this.settings.difficulty ? ' on' : '');
      b.textContent = d.label;
      b.addEventListener('click', () => {
        this.settings.difficulty = id; saveSettings(this.settings);
        db.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
        $('diffDesc').textContent = d.desc;
      });
      db.appendChild(b);
    }
    $('diffDesc').textContent = (S.DIFFICULTY[this.settings.difficulty] || S.DIFFICULTY.medium).desc;
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t));
      document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.dataset.pane === t.dataset.tab));
      $('menu').dataset.tab = t.dataset.tab;   // the news card only shows next to the PLAY pane
    }));
    $('menu').dataset.tab = 'play';
    $('verText').textContent = 'v' + CONFIG.VERSION + ' · ' + S.MAP_ORDER.length + ' harita · ' + S.MODE_ORDER.length + ' mod · ' + Object.keys(WEAPONS).length + ' silah/bomba';
  }
  showModeDesc() {
    const m = S.MODES[this.settings.mode] || S.MODES.comp;
    $('modeDesc').textContent = m.desc + (m.ranked ? ' · Botlar her zaman ZOR seviyede.' : '');
  }

  // ---------------------------------------------------------------- cosmetics
  skinOfPlayer(id, w) {
    if (id === this.myId) return this.account.equippedFor(w);
    const r = this.rosterMap.get(id);
    const sk = r && r.sk;
    return (sk && (sk[w] || sk['*'])) || '';
  }
  accentOfPlayer(id) {
    const r = this.rosterMap.get(id);
    const a = r && r.sk && r.sk.agent;
    return a && COS.AGENTS[a] ? COS.AGENTS[a].color : null;
  }
  applyShowcaseCosmetics() {
    const acc = this.account.agentColor();
    this.showcase = [new Avatar('T', acc), new Avatar('CT', acc)];
    this.showcase[0].setWeapon('krait', this.account.equippedFor('krait'));
    this.showcase[1].setWeapon('sentinel', this.account.equippedFor('sentinel'));
  }
  onCosmeticsChanged() {
    if (this.showcase) this.applyShowcaseCosmetics();
    if (this.inGame && this.vm.weaponId && this.alive) this.vm.setWeapon(this.vm.weaponId, true, this.account.equippedFor(this.vm.weaponId));
    this.selfGhost = null;
  }

  // ---------------------------------------------------------------- blocking / reporting
  blockKey(id) { const r = this.rosterMap.get(id); return r ? (r.bk ? 'b:' + r.bk : 'n:' + r.n) : null; }
  isBlockedId(id) { const k = this.blockKey(id); return !!(k && this.blocked.has(k)); }
  isBlockedName(name) {
    if (this.blocked.has('n:' + name)) return true;
    for (const r of this.rosterMap.values()) if (r.n === name && r.bk && this.blocked.has('b:' + r.bk)) return true;
    return false;
  }
  toggleBlock(id) {
    const k = this.blockKey(id);
    if (!k) return;
    if (this.blocked.has(k)) this.blocked.delete(k); else this.blocked.add(k);
    localStorage.setItem('blockops.blocked', JSON.stringify([...this.blocked]));
    $('blockedCount').textContent = this.blocked.size;
    this.voice.refreshMutes();
    this.renderPausePlayers();
  }
  report(id) {
    const reasons = ['Hile şüphesi', 'Küfür / hakaret', 'Takım arkadaşına zarar', 'Uygunsuz isim', 'Oyunu sabote etme'];
    const pick = prompt('Bildirme sebebi (numara yaz):\n' + reasons.map((r, i) => `${i + 1}) ${r}`).join('\n'), '1');
    const i = parseInt(pick, 10) - 1;
    if (!(i >= 0 && i < reasons.length) || !this.net) return;
    this.net.emit('report', { id, reason: reasons[i] });
  }
  renderPausePlayers() {
    const box = $('pausePlayers');
    if (!box) return;
    const list = [...this.rosterMap.values()].filter((p) => !p.bt && p.i !== this.myId);
    if (!list.length) { box.innerHTML = '<div class="muted">Odada başka gerçek oyuncu yok.</div>'; return; }
    const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    box.innerHTML = list.map((p) => {
      const bl = this.isBlockedId(p.i);
      return `<div class="friend"><div><b>${esc(p.n)}</b>${p.lv ? `<small>Sv. ${p.lv}</small>` : ''}<br><span class="${p.t === 'T' ? 'game' : 'on'}">${p.t === 'T' ? 'SALDIRI' : p.t === 'CT' ? 'SAVUNMA' : 'İZLEYİCİ'}</span></div>` +
        `<div class="fa"><button data-block="${esc(p.i)}">${bl ? '🔊 ENGELİ KALDIR' : '🔇 ENGELLE'}</button><button data-report="${esc(p.i)}" class="del">⚑ BİLDİR</button></div></div>`;
    }).join('');
    box.querySelectorAll('[data-block]').forEach((b) => b.addEventListener('click', () => this.toggleBlock(b.dataset.block)));
    box.querySelectorAll('[data-report]').forEach((b) => b.addEventListener('click', () => this.report(b.dataset.report)));
  }
  vibrate(pattern) {
    if (isTouch && this.settings.vibrate && navigator.vibrate) { try { navigator.vibrate(pattern); } catch { /* ignore */ } }
  }

  // -------------------------------------------------------------------------
  // UI BINDINGS
  // -------------------------------------------------------------------------
  /** Controls tab: one row per action, click → press a key */
  renderBinds() {
    const list = $('bindList');
    if (!list) return;
    list.innerHTML = '';
    for (const a of ACTIONS) {
      const row = document.createElement('div');
      const b = document.createElement('button');
      b.className = 'bind'; b.lang = 'en'; b.textContent = this.input.keyOf(a.id);
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.renderBinds();   // a second click elsewhere cancels the first wait
        const nb = list.children[ACTIONS.indexOf(a)].firstChild;
        nb.classList.add('wait'); nb.textContent = '…';
        $('bindMsg').textContent = `"${a.label}" için yeni tuşa bas (Esc: vazgeç)`;
        this.input.startCapture((code) => {
          if (code !== 'Escape') {
            const lost = this.input.setBind(a.id, code);
            const other = lost && ACTIONS.find((x) => x.id === lost);
            $('bindMsg').textContent = other ? `"${other.label}" artık ${this.input.keyOf(lost)} tuşunda (yer değiştirdi)` : 'Kaydedildi';
          } else $('bindMsg').textContent = '';
          this.renderBinds();
        }, () => { $('bindMsg').textContent = ''; this.renderBinds(); });
      });
      const lab = document.createElement('span'); lab.textContent = a.label;
      row.append(b, lab);
      list.appendChild(row);
    }
  }

  /** results screen away (button, Esc / M, or when the next match is about to start) */
  closeEnd() {
    if (!this.endOpen) return;
    clearTimeout(this._endT);
    this.hud.endScreen(null, false); this.endOpen = false; this.updateInputEnabled();
    if (this.inGame && !isTouch && !this.paused) this.hud.centerMsg('Devam etmek için ekrana tıkla', 3000);
  }

  bindUI() {
    $('btnEndClose').addEventListener('click', () => this.closeEnd());
    if (isTouch) $('btnEndClose').textContent = 'KAPAT';
    this.renderBinds();
    loadLayoutMap(() => this.renderBinds());
    // a pending key wait ends with any click elsewhere or when the window loses focus
    document.addEventListener('click', () => this.input.cancelCapture());
    window.addEventListener('blur', () => this.input.cancelCapture());
    // leaving the page mid-match (Ctrl+W, closing the tab) asks first
    window.addEventListener('beforeunload', (e) => { if (this.inGame && this.phase && this.phase !== 'gameover') { e.preventDefault(); e.returnValue = ''; } });
    $('btnResetBinds').addEventListener('click', () => { this.input.resetBinds(); $('bindMsg').textContent = 'Varsayılan tuşlar geri yüklendi'; this.renderBinds(); });
    this.buildMenu();
    const s = this.settings;
    if (!s.name) { s.name = 'Oyuncu' + Math.floor(Math.random() * 900 + 100); saveSettings(s); }   // keep the first random name
    $('inName').value = s.name;
    $('inRoom').value = s.room || '';
    $('inBots').value = s.bots;
    $('inServer').value = s.server || (window.BLOCKOPS_CONFIG && window.BLOCKOPS_CONFIG.serverUrl) || '';
    const bindRange = (id, lbl, key, fmt, apply) => {
      const el = $(id);
      el.value = s[key];
      const upd = () => { s[key] = parseFloat(el.value); $(lbl).textContent = fmt(s[key]); apply && apply(s[key]); saveSettings(s); };
      el.addEventListener('input', upd); upd();
    };
    bindRange('inSens', 'sensVal', 'sens', (v) => v.toFixed(2), (v) => { this.input.sens = v; $('inSens2').value = v; $('sensVal2').textContent = v.toFixed(2); });
    bindRange('inSens2', 'sensVal2', 'sens', (v) => v.toFixed(2), (v) => { this.input.sens = v; $('inSens').value = v; $('sensVal').textContent = v.toFixed(2); });
    bindRange('inTSens', 'tsensVal', 'tsens', (v) => v.toFixed(2), (v) => { this.input.touchSens = v; });
    bindRange('inFov', 'fovVal', 'fov', (v) => v + '°');
    bindRange('inVVol', 'vvolVal', 'vvol', (v) => Math.round(v * 100) + '%', (v) => this.voice && this.voice.setVolume(v));
    bindRange('inVol', 'volVal', 'vol', (v) => Math.round(v * 100) + '%', (v) => { this.sfx.setVolume(v); $('inVol2').value = v; $('volVal2').textContent = Math.round(v * 100) + '%'; });
    bindRange('inVol2', 'volVal2', 'vol', (v) => Math.round(v * 100) + '%', (v) => { this.sfx.setVolume(v); $('inVol').value = v; $('volVal').textContent = Math.round(v * 100) + '%'; });
    $('inQuality').value = s.quality;
    $('inQuality').addEventListener('change', () => { s.quality = $('inQuality').value; s.autoTier = null; saveSettings(s); location.reload(); });
    $('qualityInfo').textContent = `Şu an: ${this.tier.label}` + (s.quality === 'auto' ? ` (otomatik) · Cihaz: ${this.probedGpu.slice(0, 60) || 'bilinmiyor'} → önerilen ${TIERS[this.detectedTier].label}` : '');
    $('inVoice').checked = !!s.voice;
    $('inVoice').addEventListener('change', () => {
      s.voice = $('inVoice').checked; saveSettings(s);
      if (!this.inGame) return;
      if (s.voice) this.voice.start(); else this.voice.stop();
    });
    $('inVoiceMode').value = s.voiceMode;
    $('inVoiceMode').addEventListener('change', () => { s.voiceMode = $('inVoiceMode').value; saveSettings(s); this.voice.setOpenMic(s.voiceMode === 'open'); });
    this.voice.openMic = s.voiceMode === 'open';
    $('inName').addEventListener('change', () => { s.name = $('inName').value.trim().slice(0, 16); saveSettings(s); this.friends.rename(); this.account.auth(); });
    bindRange('inAmb', 'ambVal', 'amb', (v) => Math.round(v * 100) + '%', (v) => this.sfx.setAmbienceVolume(v));
    $('inVibrate').checked = !!s.vibrate;
    $('inVibrate').addEventListener('change', () => { s.vibrate = $('inVibrate').checked; saveSettings(s); if (s.vibrate) this.vibrate(40); });
    $('inKillcam').checked = !!s.killcam;
    $('inKillcam').addEventListener('change', () => { s.killcam = $('inKillcam').checked; saveSettings(s); });
    $('blockedCount').textContent = this.blocked.size;
    $('btnClearBlocks').addEventListener('click', () => { this.blocked.clear(); localStorage.setItem('blockops.blocked', '[]'); $('blockedCount').textContent = 0; this.voice.refreshMutes(); });
    $('weaponBox').addEventListener('click', () => { if (this.inGame && this.alive) this.vm.inspect(); });
    $('inShowFps').checked = !!s.showFps;
    this.showStats = !!s.showFps; $('stats').classList.toggle('hidden', !this.showStats);
    $('inShowFps').addEventListener('change', () => { s.showFps = $('inShowFps').checked; saveSettings(s); this.showStats = s.showFps; $('stats').classList.toggle('hidden', !this.showStats); });

    $('btnQuick').addEventListener('click', () => this.start(''));
    // first-start tutorial
    this.tutorial = new Tutorial(this, isTouch);
    const tutStart = () => { $('tutOffer').classList.add('hidden'); this.tutorial.start(); };
    $('btnTutorial').addEventListener('click', tutStart);
    $('btnTutYes').addEventListener('click', tutStart);
    $('btnTutNo').addEventListener('click', () => { $('tutOffer').classList.add('hidden'); this.settings.tutorialDismissed = true; this.persistSettings(); });
    if (!this.settings.tutorialDone && !this.settings.tutorialDismissed) $('tutOffer').classList.remove('hidden');
    $('tutSkip').addEventListener('click', () => {
      const fin = this.tutorial.steps[this.tutorial.i].final;
      this.tutorial.stop(true);
      if (!fin) this.leave();   // skipped: back to the menu; finished: stay and play around
      else if (this.paused) this.setPaused(false);
    });
    $('tutNext').addEventListener('click', () => { this.tutorial.stop(true); this.leave(); setTimeout(() => this.start(''), 300); });
    $('btnJoin').addEventListener('click', () => {
      const code = $('inRoom').value.trim().toUpperCase() || Math.random().toString(36).slice(2, 7).toUpperCase();
      $('inRoom').value = code;
      this.start(code);
    });
    $('btnResume').addEventListener('click', () => this.setPaused(false));
    $('btnTeamT').addEventListener('click', () => { this.net.emit('team', 'T'); this.setPaused(false); });
    $('btnTeamCT').addEventListener('click', () => { this.net.emit('team', 'CT'); this.setPaused(false); });
    $('btnSpec').addEventListener('click', () => { this.net.emit('team', 'SPEC'); this.setPaused(false); });
    $('btnBotT').addEventListener('click', () => this.net.emit('addBot', 'T'));
    $('btnBotCT').addEventListener('click', () => this.net.emit('addBot', 'CT'));
    $('btnKick').addEventListener('click', () => this.net.emit('kickBots'));
    $('btnLeave').addEventListener('click', () => this.leave());
    $('chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        let v = e.target.value.trim(), team = this.chatTeam;
        if (v.startsWith('/')) { team = true; v = v.slice(1).trim(); }   // "/mesaj" = team chat (works on phones too)
        if (v && this.net) this.net.emit('chat', { m: v, team: team ? 1 : 0 });
        this.closeChat();
      } else if (e.key === 'Escape') this.closeChat();
      else if (e.key === 'Tab') e.preventDefault();   // focus must not leave the open chat box
      e.stopPropagation();
    });
  }

  bindInput() {
    const I = this.input;
    const unlockAudio = () => this.sfx.unlock();
    window.addEventListener('pointerdown', unlockAudio);
    window.addEventListener('keydown', unlockAudio);
    window.addEventListener('touchstart', unlockAudio, { passive: true });

    I.on('reload', () => { this.requestReload(); if (this.tutorial) this.tutorial.reload(); });
    I.on('slot1', () => this.switchTo(1));
    I.on('slot2', () => this.switchTo(2));
    I.on('slot3', () => this.switchTo(3));
    I.on('slot4', () => this.switchTo(4));
    I.on('lastWeapon', () => this.switchTo(this.prevSlot));
    I.on('nextWeapon', () => this.cycleWeapon(1));
    I.on('prevWeapon', () => this.cycleWeapon(-1));
    I.on('scope', () => this.toggleScope());
    I.on('buy', () => this.toggleBuy());
    I.on('scoreboard', (on) => { if (this.inGame) { this.hud.setScoreboard(on); if (on && this.tutorial) this.tutorial.board(); } });
    I.on('teamMenu', () => { if (this.endOpen) { this.closeEnd(); return; } if (this.inGame) this.setPaused(!this.paused); });
    I.on('tapLook', () => { if (this.inGame && !this.alive && !this.paused) this.nextSpectate(); });
    I.on('stats', () => { this.showStats = !this.showStats; $('stats').classList.toggle('hidden', !this.showStats); });
    I.on('chat', () => { if (this.inGame && !this.chatOpen) this.openChat(false); });
    I.on('teamChat', () => { if (this.inGame && !this.chatOpen) this.openChat(true); });
    I.on('dropWeapon', () => { if (this.inGame && this.alive && (this.slot === 1 || this.slot === 2)) { this.net.emit('drop'); this.sfx.throwNade(null); } });
    I.on('usePress', () => { if (this.inGame && this.alive && this.nearDrop) this.net.emit('pickup', this.nearDrop.id); });
    I.on('ptt', (on) => { if (this.inGame && this.voice.active && this.settings.voiceMode !== 'open') { this.voice.setTalking(on); this.renderVoice(); } });
    I.on('nextSpec', () => this.nextSpectate());
    I.on('inspect', () => { if (this.inGame && this.alive) this.vm.inspect(); });
    I.on('escape', () => {
      if (!this.inGame) return;
      if (this.endOpen) { this.closeEnd(); return; }
      if (this.hud.buyOpen) { this.toggleBuy(false); return; }
      if (this.chatOpen) { this.closeChat(); return; }
      if (isTouch || this.paused) this.setPaused(!this.paused);   // Esc also closes the pause menu
    });
    I.on('lockchange', (locked) => {
      if (!this.inGame || isTouch) return;
      if (!locked && !this.hud.buyOpen && !this.chatOpen && !this.endOpen) this.setPaused(true);
      if (locked) this.setPaused(false, true);
    });
    this.canvas.addEventListener('mousedown', (e) => {
      if (this.inGame && !this.alive && e.button === 0 && I.locked) this.nextSpectate();
    });
  }

  setPaused(p, fromLock) {
    if (p && isTouch && this.tutorial) this.tutorial.board();   // on phones the scoreboard is in the pause menu
    this.paused = p;
    if (p && !fromLock && !isTouch) this.input.releaseLock();   // M used to open the menu with the mouse still captured
    $('pause').classList.toggle('hidden', !p);
    $('pauseRoom').textContent = 'Oda kodu: ' + this.roomId;
    if (p) this.renderPausePlayers();
    this.updateInputEnabled();
    if (!p && !fromLock && !isTouch) this.input.requestLock();
  }
  updateInputEnabled() {
    this.input.enabled = this.inGame && !this.paused && !this.hud.buyOpen && !this.chatOpen && !this.endOpen;
    this.input.inGame = this.inGame;
    document.body.classList.toggle('in-game', !!this.inGame);
    $('touch').classList.toggle('ingame', this.inGame && !this.paused && !this.hud.buyOpen);
  }
  openChat(team) {
    if (this.paused || this.endOpen) return;
    this.chatOpen = true;
    this.chatTeam = !!team;
    this.input.releaseLock();
    const c = $('chatInput');
    c.placeholder = team ? '[TAKIM] Mesaj yaz, Enter ile gönder' : isTouch ? '[HERKES] Mesaj yaz · başına / koyarsan sadece takıma' : `[HERKES] Mesaj yaz, Enter ile gönder (${this.input.keyOf('teamChat')} ya da başına /: takım)`;
    c.classList.remove('hidden'); c.value = ''; c.focus();
    this.updateInputEnabled();
  }
  closeChat() {
    this.chatOpen = false;
    const c = $('chatInput');
    c.blur(); c.classList.add('hidden');
    this.updateInputEnabled();
    if (!isTouch) this.input.requestLock();
  }
  toggleBuy(force) {
    if (!this.inGame) return;
    if ((this.paused || this.endOpen) && force !== false) return;
    const open = force === undefined ? !this.hud.buyOpen : force;
    if (open && !(this.you && this.you.cb)) { this.hud.centerMsg('Şu an satın alma yapamazsın (bölge/süre)', 2000); return; }
    this.hud.setBuyOpen(open);
    if (open) this.input.releaseLock();
    else if (!isTouch) this.input.requestLock();
    this.updateInputEnabled();
  }
  buy(id) { if (this.net) this.net.emit('buy', id); }

  // -------------------------------------------------------------------------
  // CONNECT / JOIN / LEAVE
  // -------------------------------------------------------------------------
  persistSettings() { saveSettings(this.settings); }

  async start(roomCode, auto, override) {
    if (!auto) this.reconnectToken = null;   // the player chose something: stop retrying the old match
    const s = this.settings;
    s.name = $('inName').value.trim().slice(0, 16);
    s.room = roomCode;
    s.bots = $('inBots').value;
    s.server = $('inServer').value.trim();
    saveSettings(s);
    this.sfx.unlock();
    $('menuErr').textContent = '';
    $('loading').classList.remove('hidden');
    $('loadingText').textContent = 'Sunucuya bağlanılıyor...';
    try {
      this.net = new Net();
      const url = s.server || (location.protocol.startsWith('http') ? location.origin : '');
      await this.net.connect(url);
      this.bindNet();
      $('loadingText').textContent = 'Odaya katılınıyor...';
      const res = await this.net.join(Object.assign({ name: s.name, room: roomCode, bots: parseInt(s.bots, 10) || 0, map: s.map, difficulty: s.difficulty, mode: s.mode,
        code: this.friends.code, token: this.friends.token }, override || {}));
      this.onJoined(res);
      if (res.rejoined) setTimeout(() => this.hud.centerMsg('Maçına geri döndün — skorun ve takımın korundu', 4000), 800);
      if (res.nameRejected) setTimeout(() => this.hud.centerMsg('Seçtiğin isim kabul edilmedi (uygunsuz / boş) — Ayarlar\'dan başka bir isim seç', 5000), 1200);
    } catch (err) {
      $('menuErr').textContent = err.message || String(err);
      if (this.net) this.net.close();
      this.net = null;
    } finally {
      $('loading').classList.add('hidden');
    }
  }

  onJoined(res) {
    this.resetState();
    this.myId = res.id; this.myNum = res.num; this.roomId = res.room;
    this.difficulty = res.difficulty || 'medium';
    this.mode = res.mode || 'comp';
    this.loadWorld(res.map);
    this.rosterMap = new Map((res.roster || []).map((p) => [p.i, p]));
    for (const [x, y, z, t] of res.blocks) this.world.set(x, y, z, t);
    this.worldR.markAll();
    this.hud.setRoster(res.roster || []);
    this.net.startSync();
    this.inGame = true;
    $('menu').classList.add('hidden');
    this.hud.show(true);
    this.updateInputEnabled();
    if (!isTouch) this.input.requestLock();
    const md = S.MODES[this.mode] || S.MODES.comp;
    this.hud.centerMsg(`${md.icon} ${md.label} · ${S.getMap(this.mapId).name} · ${(S.DIFFICULTY[this.difficulty] || {}).label} · Oda kodu: ${this.roomId} — arkadaşlarını davet et!`, 7000);
    if (!res.account && this.account.online === false) this.hud.centerMsg('Hesap sunucusuna bağlanılamadı — bu maçın ilerlemesi kaydedilmeyecek', 5000);
    if (isTouch && document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
    this.friends.render();
  }

  leave() {
    clearTimeout(this._endT);
    if (this.tutorial && this.tutorial.active) this.tutorial.stop(false);
    if (this.chatOpen) this.closeChat();
    const ci = $('chatInput'); ci.classList.add('hidden'); ci.value = ''; ci.blur();
    this.voice.stop();
    this.talkers.clear();
    this.drops = [];
    if (this.net) this.net.close();
    this.net = null;
    this.input.releaseLock();
    this.resetState();
    $('pause').classList.add('hidden');
    this.hud.setBuyOpen(false);
    this.hud.setScoreboard(false);
    this.hud.show(false);
    $('menu').classList.remove('hidden');
    for (const el of this.tagEls.values()) el.remove();
    this.tagEls.clear();
    this.hud.endScreen(null, false);
    this.sfx.ambience(null);
    this.loadWorld(S.MAPS[this.settings.map] ? this.settings.map : S.MAP_ORDER[0]);
    this.updateInputEnabled();
    this.account.loadHistory();
  }

  bindNet() {
    const n = this.net;
    n.on('snap', (m) => this.onSnap(m));
    n.on('shot', (m) => this.onRemoteShot(m));
    n.on('hitc', (m) => { if (this.tutorial) this.tutorial.hit(); this.hud.hitmarker(m.hs); this.sfx.hit(m.hs); if (m.k) { this.sfx.kill(); this.vibrate([18, 40, 18]); } });
    n.on('dmg', (m) => {
      let ang = null;
      if (m.f) {
        const a = Math.atan2(-(m.f[0] - this.me.x), -(m.f[1] - this.me.z));
        ang = -S.wrapAngle(a - this.yaw);
      }
      this.hud.damage(ang);
      this.sfx.hurt();
      this.vibrate(Math.min(90, 20 + m.d));
      this.punch[1] -= Math.min(4, m.d * 0.06) * S.DEG;
      this.punch[0] += (Math.random() - 0.5) * 2 * S.DEG;
    });
    n.on('kill', (k) => this.onKill(k));
    n.on('blocks', (list) => {
      for (const [x, y, z, t, old] of list) {
        this.world.set(x, y, z, t);
        this.worldR.markBlock(x, y, z);
        if (t === 0 && old) this.fx.blockBreak(x, y, z, old);
      }
    });
    n.on('wreset', (m) => {
      const mapId = m && m.map ? m.map : this.mapId;
      if (mapId !== this.mapId) { this.loadWorld(mapId); this.hud.big(S.getMap(mapId).name.toUpperCase(), 'Yeni harita · ısınma', '', 4000); this.hud.endScreen(null, false); }
      else { S.generateMap(this.world, mapId); this.worldR.markAll(); this.fx.clearDecals(); }
      this.nadesView.clear(); this.smokes = [];
    });
    n.on('throw', (m) => {
      const r = this.remotes.get(m.i);
      if (r && r.state) { r.avatar.recoil = 1.5; this.sfx.throwNade([r.state.x, r.state.y + 1.5, r.state.z]); }
      if (m.ty === 'breach') setTimeout(() => { const v = [...this.nadesView.values()].find((x) => x.ty === 'breach'); const b = v && v.buf[v.buf.length - 1]; this.sfx.c4Stick(b ? [b.x, b.y, b.z] : null); }, 400);
    });
    n.on('nadeb', (m) => this.sfx.nadeBounce([m.x, m.y, m.z]));
    n.on('nade', (m) => {
      const pos = [m.x, m.y, m.z];
      if (m.e === 'he') { this.fx.heBlast(m.x, m.y, m.z); this.sfx.heBlast(pos); }
      else if (m.e === 'flash') { this.fx.flashBurst(m.x, m.y, m.z); this.sfx.flashBang(pos, 0); }
      else if (m.e === 'smoke') this.sfx.smokeHiss(pos);
      else if (m.e === 'molotov') { this.fx.molotovBurst(m.x, m.y, m.z); this.sfx.molotovBurst(pos); }
      else if (m.e === 'fireout') { this.fx.fireOut(m.x, m.y, m.z); this.sfx.fireOut(pos); }
      else if (m.e === 'breach') { this.fx.breachBlast(m.x, m.y, m.z); this.sfx.breachBlast(pos); this.vibrate(60); }
      this.nadesView.delete(m.id);
    });
    n.on('flashed', (m) => {
      this.flashUntil = performance.now() + m.d;
      this.flashDur = m.d;
      this.sfx.flashBang(null, Math.min(3, m.d / 1000));
    });
    n.on('rstart', (m) => {
      const md = S.MODES[m.mode || this.mode] || S.MODES.comp;
      this.killcam = null;
      if (md.respawn) this.hud.big(md.icon + ' ' + md.label, md.freeBuy ? (isTouch ? '$ butonuyla' : '[' + this.input.keyOf('buy') + '] ile') + ' istediğin silahı bedava al' : 'Her leş = yeni silah · son silah bıçak', '', 3200);
      else if (md.loadout === 'duel' && m.set) this.hud.big('RAUNT ' + m.rd, 'Silahlar: ' + m.set.filter(Boolean).map((w) => WEAPONS[w].name).join(' + '), '', 2600);
      else if (md.loadout === 'knife') this.hud.big('RAUNT ' + m.rd, '🔪 Sadece bıçak!', '', 2600);
      else this.hud.big('RAUNT ' + m.rd, 'Hazırlık süresi — ' + (isTouch ? '$ butonu' : '[' + this.input.keyOf('buy') + ']') + ' ile market', '', 2600);
      this.sfx.roundStart();
      if (m.carrier === this.myId) this.hud.centerMsg('💣 Bomba sende! Bir bölgeye (A/B) git ve ' + (isTouch ? 'E butonuna' : this.input.keyOf('use') + ' tuşuna') + ' basılı tut.', 6000);
      this.unacked = []; this.recoilIdx = 0;
      this.reloadUntil = 0; this.vm.cancelReload(); this.scoped = 0;
    });
    n.on('live', () => { this.hud.centerMsg('GİT GİT GİT!', 1500); if (this.hud.buyOpen && !(this.you && this.you.cb)) this.toggleBuy(false); });
    n.on('rend', (m) => { this.hud.roundEnd(m, this.myTeam); this.sfx.roundEnd(m.w === this.myTeam); if (m.hl) this.hud.highlight(m.hl); });
    n.on('half', () => this.hud.big('DEVRE ARASI', 'Takımlar taraf değiştiriyor', '', 4000));
    n.on('overtime', (m) => this.hud.big('UZATMA ' + ((m && m.n) || ''), 'Berabere! 3+3 raunt · herkese $10000', '', 4000));
    n.on('over', (m) => {
      if (this.hud.buyOpen) this.toggleBuy(false);
      if (this.chatOpen) this.closeChat();
      this.killcam = null;
      this.endOpen = true;
      this.input.releaseLock();
      this.hud.endScreen(m, true);
      this.updateInputEnabled();   // no walking around behind the results screen
      this.sfx.roundEnd(m.w === this.myTeam);
      this.vibrate(m.w === this.myTeam ? [40, 60, 40, 60, 120] : 200);
      clearTimeout(this._endT);
      this._endT = setTimeout(() => this.closeEnd(), (CONFIG.ROUND.GAMEOVER - 0.5) * 1000);
    });
    n.on('votes', (t) => this.hud.voteTally(t));
    n.on('progress', (res) => this.account.onProgress(res));
    n.on('ggup', (m) => {
      this.sfx.levelUp();
      const last = m.w === 'knife';
      this.hud.big(last ? 'SON SİLAH: BIÇAK' : `SİLAH ${m.lv + 1}/${m.of}`, WEAPONS[m.w].name, '', 1800);
    });
    n.on('bomb', (m) => this.onBombEvent(m));
    n.on('buyr', (r) => { this.hud.buyResult(r); this.sfx.ui(r.ok); });
    n.on('msg', (m) => this.hud.centerMsg(m.text, 4000));
    n.on('chat', (m) => { if (m.i ? this.isBlockedId(m.i) : this.isBlockedName(m.n)) return; this.hud.chat(m); this.sfx.ui(true); });
    n.on('killinfo', (m) => { this.killInfo = m; if (this.killcam && this.killcam.killer === m.k) this.killcam.kh = m.kh; });
    n.on('rtc', (m) => this.voice.onSignal(m));
    n.on('talk', (m) => { if (m.on) this.talkers.set(m.i, m.n); else this.talkers.delete(m.i); this.renderVoice(); });
    n.on('picked', (m) => { this.sfx.draw(); this.hud.centerMsg('Alındı: ' + (WEAPONS[m.w] ? WEAPONS[m.w].name : m.w), 1500); });
    n.on('disconnect', (reason) => {
      if (!this.inGame) return;
      const room = this.roomId;
      this.leave();
      // the server closed us on purpose (same account connected elsewhere): stay in the menu
      if (reason === 'io server disconnect') { $('menuErr').textContent = 'Bağlantı sunucu tarafından kapatıldı.'; return; }
      // a short drop (Wi-Fi ↔ 4G, sleep): back into the same match by ourselves — the server keeps
      // the seat, score and side for 75 s
      this.reconnect(room);
      setTimeout(() => Updater.check(), 5000); setTimeout(() => Updater.check(), 30000);
    });
  }

  async reconnect(room) {
    const waits = [1000, 2000, 4000, 4000, 4000, 5000, 5000];
    const token = this.reconnectToken = {};
    for (let i = 0; i < waits.length; i++) {
      $('menuErr').textContent = `Bağlantı koptu — yeniden bağlanılıyor (${i + 1}/${waits.length})…`;
      await new Promise((r) => { setTimeout(r, waits[i]); });
      if (this.reconnectToken !== token || this.inGame) return;   // the player started something else
      await this.start(room, true);
      if (this.inGame) { $('menuErr').textContent = ''; return; }
    }
    if (this.reconnectToken === token) $('menuErr').textContent = 'Sunucuya yeniden bağlanılamadı (güncelleme yükleniyor olabilir). Biraz sonra tekrar dene.';
  }

  onKill(k) {
    this.hud.killfeed(k, this.myId);
    const now = performance.now();
    // ragdoll direction (away from the killer) + helmet pop on helmeted headshots
    const victimPos = k.v === this.myId ? [this.me.x, this.me.y, this.me.z] : (this.remotes.get(k.v) && this.remotes.get(k.v).state ? [this.remotes.get(k.v).state.x, this.remotes.get(k.v).state.y, this.remotes.get(k.v).state.z] : null);
    let dir = null;
    if (Array.isArray(k.rd)) dir = [+k.rd[0] || 0, +k.rd[1] || 0];   // away from the killer
    const r = this.remotes.get(k.v);
    if (r) {
      r.deadAt = now;
      r.deathInfo = { dir: dir || [Math.random() - 0.5, Math.random() - 0.5], hs: !!k.hs, hm: !!k.hm };
    }
    if (k.hm && victimPos) {
      const col = k.vt === 'CT' ? [0.24, 0.29, 0.23] : [0.2, 0.2, 0.2];
      this.fx.helmetPop([victimPos[0], victimPos[1] + 1.75, victimPos[2]], dir ? [dir[0], 0, dir[1]] : [0, 0, 1], col);
    }
    if (k.v === this.myId) {
      this.deathTime = now; this.deathPos = [this.me.x, this.me.y, this.me.z]; this.killerId = k.k; this.scoped = 0;
      this.vm.cancelInspect();
      this.vibrate(220);
      const md = S.MODES[this.mode] || S.MODES.comp;
      // only a killer we actually saw in the replayed seconds (shot through a wall / smoke: no replay)
      const kb = this.remotes.has(k.k) ? this.remotes.get(k.k).buf : [];
      const tNow = this.net ? this.net.serverNow() : 0;
      const sawKiller = kb.some((e) => !e.hidden && e.t >= tNow - KILLCAM_BEFORE - 300);
      if (this.settings.killcam && k.k && k.k !== this.myId && sawKiller && !md.respawn && this.phase !== 'gameover') {
        this.killcam = { killer: k.k, name: k.kn, team: k.kt, w: k.w, hs: k.hs, kh: this.killInfo && this.killInfo.k === k.k ? this.killInfo.kh : '?', start: now, deathT: this.net.serverNow() };
      }
    } else if (k.k === this.myId && k.v !== this.myId) this.vibrate(25);
  }

  /** server time to show during the killcam (null when not replaying) */
  killcamTime(now) {
    const kc = this.killcam;
    if (!kc || this.alive) { this.killcam = null; return null; }
    const e = now - kc.start;
    if (e < KILLCAM_FALL) return null;
    if (e > KILLCAM_FALL + KILLCAM_LEN) { this.killcam = null; $('killcamBar').classList.add('hidden'); return null; }
    return kc.deathT - KILLCAM_BEFORE + (e - KILLCAM_FALL);
  }

  onBombEvent(m) {
    const pos = m.x !== undefined ? [m.x, m.y + 0.3, m.z] : null;
    switch (m.e) {
      case 'planted': this.hud.big('BOMBA KURULDU', `${m.site} bölgesi · ${m.by}`, 'T', 3000); this.sfx.beep(pos, true); this.vibrate(80); break;
      case 'defused': this.hud.big('BOMBA İMHA EDİLDİ', m.by, 'CT', 3000); break;
      case 'exploded': this.fx.explosion(m.x, m.y, m.z); this.sfx.explosion(pos); break;
      case 'dropped': if (this.myTeam === 'T') this.hud.centerMsg(`💣 ${m.by} bombayı düşürdü!`, 3000); break;
      case 'picked': if (this.myTeam === 'T') this.hud.centerMsg(`💣 ${m.by} bombayı aldı`, 2500); break;
      case 'defusing': this.hud.centerMsg(`${m.by} bombayı imha ediyor${m.kit ? ' (kitli)' : ''}...`, 2500); break;
    }
  }

  // -------------------------------------------------------------------------
  // SNAPSHOT + RECONCILIATION
  // -------------------------------------------------------------------------
  onSnap(m) {
    const arrival = performance.now();
    if (Number.isFinite(m.t)) this.lastSnapT = m.t;   // echoed in inputs: the server measures our lag from it
    if (this.lastSnapAt) {
      const gap = arrival - this.lastSnapAt;
      this.snapJitter = this.snapJitter * 0.9 + Math.abs(gap - 1000 / CONFIG.TICK_RATE) * 0.1;
      const target = S.clamp(1000 / CONFIG.TICK_RATE * 2 + this.snapJitter * 3, 70, 260);
      this.interpDelay += (target - this.interpDelay) * 0.05;
    }
    this.lastSnapAt = arrival;
    // grenades in flight
    const liveIds = new Set();
    if (m.g) for (const [id, ty, x, y, z] of m.g) {
      liveIds.add(id);
      let v = this.nadesView.get(id);
      if (!v) { v = { ty, buf: [] }; this.nadesView.set(id, v); }
      v.buf.push({ t: m.t, x, y, z });
      if (v.buf.length > 8) v.buf.shift();
    }
    for (const id of [...this.nadesView.keys()]) if (!liveIds.has(id)) this.nadesView.delete(id);
    this.smokes = m.sm ? m.sm.map(([id, x, y, z, t0]) => ({ id, x, y, z, t0 })) : [];
    this.fires = m.f ? m.f.map(([id, x, y, z, t0]) => ({ id, x, y, z, t0 })) : [];
    this.phase = m.ph; this.phaseEnd = m.pe; this.round = m.rd; this.score = m.sc; this.bombState = m.b;
    if (m.r) {
      this.hud.setRoster(m.r); this.rosterMap = new Map(m.r.map((p) => [p.i, p]));
      // voice links only ever with current teammates
      const me = this.rosterMap.get(this.myId);
      if (me && this.voice && this.voice.peers) for (const id of [...this.voice.peers.keys()]) { const q = this.rosterMap.get(id); if (!q || q.t !== me.t) this.voice.close(id); }
    }
    const y = m.y;
    const prevTeam = this.myTeam;
    this.you = y;
    this.myTeam = y.tm;
    if (prevTeam !== y.tm) {
      this.vm.setTeam(y.tm === 'CT' ? 'CT' : 'T');
      this.talkers.clear(); this.renderVoice();
      if (this.settings.voice && (y.tm === 'T' || y.tm === 'CT')) { if (this.voice.active) this.voice.restart(); else this.voice.start(); }
    }
    this.drops = m.d ? m.d.map(([id, wid, x, yy, z, yaw, sk]) => ({ id, wid, x, y: yy, z, yaw, sk: sk || '' })) : [];
    this.gg = y.gg || 0;
    const wasAlive = this.alive;
    this.alive = y.a === 1;

    // --- weapons
    const now = performance.now();
    if (y.sl !== this.slot && now - this.lastSwitchLocal > 450) {
      this.prevSlot = this.slot;
      this.slot = y.sl;
    }
    const ws = y.wp[this.slot];
    if (!ws) { this.slot = y.sl; }
    const curId = this.curWeaponId();
    const mySkin = this.account.equippedFor(curId);
    if (this.vm.weaponId !== curId) { this.vm.setWeapon(curId, false, mySkin); this.drawUntil = now + y.dr; this.scoped = 0; }
    else if (this.alive && this.vm.skin !== mySkin) this.vm.setWeapon(curId, true, mySkin);
    this.unacked = this.unacked.filter((u) => u.seq > y.ss && now - u.t < 500);
    if (y.rl > 0 && !(this.reloadUntil > now)) {
      const w = WEAPONS[curId];
      this.reloadUntil = now + y.rl;
      this.vm.reloadStart = this.vm.time - (w.reload - y.rl / 1000);
      this.vm.reloadDur = w.reload;
    } else if (y.rl === 0 && this.reloadUntil > now && now - this.reloadReqAt > 400) {
      this.reloadUntil = 0; this.vm.cancelReload();
    }
    if (y.sc === 0 && this.scoped && now - (this.scopeAt || 0) > 400) this.scoped = 0;

    // --- movement reconciliation
    if (y.fs || !wasAlive && this.alive) {
      this.me = { x: y.x, y: y.y, z: y.z, vx: y.vx, vy: y.vy, vz: y.vz, onGround: !!y.og, crouch: !!y.c };
      if (y.fs) { this.yaw = y.yw; this.pitch = y.pt; }
      this.pending = this.pending.filter((i) => i.s > y.s);
      this.smooth = [0, 0, 0];
      this.recoilView = [0, 0];
    } else if (this.alive) {
      this.pending = this.pending.filter((i) => i.s > y.s);
      const before = [this.me.x, this.me.y, this.me.z];
      const st = { x: y.x, y: y.y, z: y.z, vx: y.vx, vy: y.vy, vz: y.vz, onGround: !!y.og, crouch: !!y.c };
      const opts = this.moveOpts();
      for (const inp of this.pending) S.stepPlayer(st, { mx: inp.x, mz: inp.z, yaw: inp.y, b: inp.b }, STEP, this.world, opts);
      const err = [before[0] - st.x, before[1] - st.y, before[2] - st.z];
      const el = Math.hypot(err[0], err[1], err[2]);
      if (el > 2) this.smooth = [0, 0, 0];
      else if (el > 0.001) { this.smooth[0] += err[0]; this.smooth[1] += err[1]; this.smooth[2] += err[2]; }
      this.me = st;
    } else {
      this.pending = [];
      this.me.x = y.x; this.me.y = y.y; this.me.z = y.z;
    }

    // --- remote entities
    const seen = new Set();
    for (const a of m.p) {
      const f = a[8];
      const p = { i: a[0], x: a[1], y: a[2], z: a[3], yw: a[4], pt: a[5], vx: a[6], vz: a[7],
        c: f & 1, a: (f >> 1) & 1, g: (f >> 2) & 1, rl: (f >> 3) & 1, pl: (f >> 4) & 1, df: (f >> 5) & 1,
        t: a[9] ? 'CT' : 'T', w: a[10], h: a[11] };
      const entry = { t: m.t, x: p.x, y: p.y, z: p.z, yw: p.yw, pt: p.pt, c: p.c, a: p.a, g: p.g, vx: p.vx, vz: p.vz, w: p.w, rl: p.rl, pl: p.pl || p.df };
      if (p.i === this.myId) {
        this.myPub = p;
        this.selfBuf.push(entry);     // own history for the killcam replay
        while (this.selfBuf.length > 2 && this.selfBuf[1].t < m.t - 4500) this.selfBuf.shift();
        continue;
      }
      seen.add(p.i);
      let r = this.remotes.get(p.i);
      const acc = this.accentOfPlayer(p.i);
      if (!r) { r = { buf: [], avatar: new Avatar(p.t, acc), team: p.t, accent: acc, stepT: 0, deadAt: 0 }; this.remotes.set(p.i, r); }
      if (r.team !== p.t || r.accent !== acc) { r.avatar = new Avatar(p.t, acc); r.team = p.t; r.accent = acc; }
      r.buf.push(entry);
      r.lastSeenT = m.t;
      if (entry.a && r.buf.length > 1 && !r.buf[r.buf.length - 2].a && !r.buf[r.buf.length - 2].hidden) r.deathInfo = null;   // respawned
      while (r.buf.length > 2 && r.buf[1].t < m.t - 4500) r.buf.shift();   // 4.5 s kept for the killcam
    }
    // a player left out of this snapshot (out of sight) is hidden from that moment on the
    // interpolation timeline — not deleted: deleting and re-creating made peeking enemies blink and
    // restart their animation. Gone for good after 20 s (left the match).
    for (const [id, r] of this.remotes) {
      if (seen.has(id)) continue;
      const last = r.buf[r.buf.length - 1];
      if (last && !last.hidden) r.buf.push({ t: m.t, hidden: true });
      if (m.t - (r.lastSeenT || 0) > 20000 || !this.hud.roster.some((p) => p.i === id) && m.t - (r.lastSeenT || 0) > 3000) this.remotes.delete(id);
    }
  }

  moveOpts() {
    const usingUse = !!(this.input.buttons() & BTN.USE);
    const busy = usingUse && ((this.you && this.you.pl > 0) || (this.myPub && this.myPub.df));
    return { speedMul: S.weaponSpeedMul(this.curWeaponId(), this.scoped > 0), frozen: this.phase === 'freeze' || this.phase === 'gameover' || busy };
  }

  // -------------------------------------------------------------------------
  // WEAPONS (client side prediction of actions)
  // -------------------------------------------------------------------------
  curWeaponId() { const ws = this.you && this.you.wp[this.slot]; return ws && WEAPONS[ws[0]] ? ws[0] : 'knife'; }
  ammoDisplay() {
    const ws = this.you && this.you.wp[this.slot];
    if (!ws) return [0, 0];
    if (this.slot === 4) return [ws[1], 0];
    return [Math.max(0, ws[1] - this.unacked.length), ws[2]];
  }
  switchTo(slot) {
    if (!this.inGame || !this.alive || !this.you) return;
    if (!this.you.wp[slot]) return;
    if (slot === this.slot) {
      if (slot === 4) { this.net.emit('switch', 4); this.sfx.draw(); }   // cycle grenade type
      return;
    }
    this.prevSlot = this.slot;
    this.slot = slot;
    this.lastSwitchLocal = performance.now();
    const id = this.you.wp[slot][0];
    this.vm.setWeapon(id, false, this.account.equippedFor(id));
    this.drawUntil = performance.now() + WEAPONS[id].drawTime * 1000;
    this.reloadUntil = 0;
    this.scoped = 0;
    this.recoilIdx = 0;
    this.sfx.draw();
    this.net.emit('switch', slot);
  }
  cycleWeapon(dir) {
    if (!this.you) return;
    const order = [1, 2, 3, 4];
    let i = order.indexOf(this.slot);
    for (let k = 0; k < 4; k++) {
      i = (i + dir + 4) % 4;
      if (this.you.wp[order[i]]) { this.switchTo(order[i]); return; }
    }
  }
  requestReload() {
    if (!this.inGame || !this.alive || !this.you) return;
    const id = this.curWeaponId(), w = WEAPONS[id];
    const [ammo, res] = this.ammoDisplay();
    const now = performance.now();
    if (w.melee || ammo >= w.mag || res <= 0 || this.reloadUntil > now || now < this.drawUntil) return;
    this.reloadUntil = now + w.reload * 1000;
    this.reloadReqAt = now;
    this.scoped = 0;
    this.vm.startReload(w.reload);
    this.sfx.reload(this.vm.kind);
    this.net.emit('reload');
  }
  toggleScope() {
    if (!this.inGame || !this.alive) return;
    const w = WEAPONS[this.curWeaponId()];
    if (w.grenade) { this.throwGrenade(performance.now(), true); return; }
    if (!w.scope || this.reloadUntil > performance.now()) return;
    this.scoped = (this.scoped + 1) % (w.scope.length + 1);
    this.scopeAt = performance.now();
    this.net.emit('scope', this.scoped);
  }

  handleFire(now) {
    if (!this.alive || !this.you) { this.triggerHeld = false; return; }
    const firing = this.input.firing();
    if (!firing) { this.triggerHeld = false; this.dryClick = false; return; }
    const id = this.curWeaponId(), w = WEAPONS[id];
    if (!w.auto && this.triggerHeld) return;
    if (!['live', 'warmup', 'post'].includes(this.phase)) return;
    // hands busy planting / defusing (the server ignores these shots too)
    if (this.input.buttons() & S.BTN.USE && ((this.you && this.you.pl > 0) || (this.myPub && this.myPub.df))) return;
    if (w.grenade) { this.triggerHeld = true; this.throwGrenade(now, false); return; }
    if (now < this.drawUntil || this.reloadUntil > now) return;
    const [ammo] = this.ammoDisplay();
    if (!w.melee && ammo <= 0) {
      if (!this.dryClick) { this.sfx.dryFire(); this.dryClick = true; this.requestReload(); }
      this.triggerHeld = true;
      return;
    }
    if (now - this.lastFireLocal < 60000 / w.rpm) return;
    this.triggerHeld = true;
    this.fireShot(now, w);
  }

  throwGrenade(now, lob) {
    if (!this.alive || now < this.drawUntil || now - this.lastFireLocal < 700) return;
    if (!['live', 'warmup', 'post'].includes(this.phase)) return;
    const seq = ++this.shotSeq;
    this.flushInputs();
    this.net.emit('shoot', { seq, yaw: +this.yaw.toFixed(5), pitch: +this.pitch.toFixed(5), t: Math.round(this.net.serverNow()), lob: lob ? 1 : 0 });
    this.lastFireLocal = now;
    this.vm.throwNade();
    this.sfx.throwNade(null);
    this.drawUntil = now + 700;
  }

  fireShot(now, w) {
    const idx = S.recoilIndexAt(this.recoilIdx, now - this.lastFireLocal, w);
    const speed = Math.hypot(this.me.vx, this.me.vz);
    const spread = S.getSpread(w, speed, this.me.onGround, this.me.crouch, this.scoped > 0);
    const recoil = w.melee ? [0, 0] : S.getRecoil(w, idx);
    const seq = ++this.shotSeq;
    const dirs = S.shotDirections(w, this.yaw, this.pitch, recoil, spread, this.myNum, seq);
    const renderT = this.net.serverNow() - this.interpDelay;
    this.flushInputs();
    this.net.emit('shoot', { seq, yaw: +this.yaw.toFixed(5), pitch: +this.pitch.toFixed(5), t: Math.round(renderT) });
    this.recoilIdx = idx + 1;
    this.lastFireLocal = now;
    if (!w.melee) this.unacked.push({ seq, t: now });
    this.vm.fire(w);
    this.sfx.shot(w.id, null);
    if (!w.melee) {
      this.punch[1] += w.kick * 0.35 * S.DEG;
      this.punch[0] += (Math.random() - 0.5) * w.kick * 0.3 * S.DEG;
    }
    // local impact prediction (every pellet)
    const eye = [this.me.x, this.me.y + this.eyeH, this.me.z];
    const mz = this.cameraPoint(0.17, -0.11, -0.75);
    for (const dir of dirs) {
      const hit = this.world.raycast(eye, dir, w.range);
      let end = hit ? [eye[0] + dir[0] * hit.t, eye[1] + dir[1] * hit.t, eye[2] + dir[2] * hit.t] : [eye[0] + dir[0] * w.range, eye[1] + dir[1] * w.range, eye[2] + dir[2] * w.range];
      const renderPlayerHit = this.predictPlayerHit(eye, dir, hit ? hit.t : w.range);
      if (renderPlayerHit) { end = renderPlayerHit.point; this.fx.blood(end, dir); }
      else if (hit) this.fx.impact(end, hit.normal, hit.type);
      if (!w.melee && (w.pellets <= 1 || Math.random() < 0.5)) this.fx.tracer(mz, end);
    }
    if (w.id === 'breacher') this.sfx.pump();
    if (!w.melee) {
      this.fx.light(mz[0], mz[1], mz[2], 0.55, [1, 0.78, 0.45], 45);
      const right = this.cameraDir(1, 0, 0), up = this.cameraDir(0, 1, 0), fwd = this.cameraDir(0, 0, -1);
      if (w.id !== 'longshot') this.fx.shell(this.cameraPoint(0.14, -0.08, -0.35), right, up, fwd);
      this.fx.muzzleSmoke(mz);
    }
    if (w.scope && this.scoped) this.scoped = 0;
  }

  predictPlayerHit(eye, dir, maxT) {
    let best = null;
    for (const r of this.remotes.values()) {
      if (!r.state || !r.state.alive || r.team === this.myTeam) continue;
      const s = r.state;
      for (const hb of S.getHitboxes(s.x, s.y, s.z, s.crouch)) {
        const t = S.rayAABB(eye, dir, hb.min, hb.max);
        if (t >= 0 && t < maxT && (!best || t < best.t)) best = { t, point: [eye[0] + dir[0] * t, eye[1] + dir[1] * t, eye[2] + dir[2] * t] };
      }
    }
    return best;
  }

  cameraPoint(x, y, z) { return M4.transformPoint(this.camWorld, x, y, z).slice(0, 3); }
  cameraDir(x, y, z) {
    const m = this.camWorld;
    return [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];
  }

  onRemoteShot(m) {
    if (m.i === this.myId) return;
    const r = this.remotes.get(m.i);
    let origin = m.o;
    if (r && r.avatar) {
      r.avatar.recoil = 1;
      const mz = r.avatar.muzzleWorld();
      if (mz && Math.hypot(mz[0] - m.o[0], mz[2] - m.o[2]) < 2) origin = mz;
    }
    const w = WEAPONS[m.w];
    const ends = Array.isArray(m.e[0]) ? m.e : [m.e];
    if (w && !w.melee) this.fx.light(origin[0], origin[1], origin[2], 0.5, [1, 0.78, 0.45], 45);
    ends.forEach((e, i) => {
      if (w && !w.melee && (ends.length === 1 || i % 2 === 0)) this.fx.tracer(origin, e, [1, 0.8, 0.45]);
      if (m.hp) {
        const d = [e[0] - m.o[0], e[1] - m.o[1], e[2] - m.o[2]];
        const l = Math.hypot(d[0], d[1], d[2]) || 1;
        if (i === 0) this.fx.blood(e, [d[0] / l, d[1] / l, d[2] / l]);
      } else if (m.n && i < 3) this.fx.impact(e, m.n, m.bt);
    });
    if (r && r.state) this.seenEnemy.set(m.i, performance.now());
    this.sfx.shot(m.w, origin);
  }

  // -------------------------------------------------------------------------
  // SPECTATING
  // -------------------------------------------------------------------------
  spectateCandidates() {
    const list = [];
    for (const [id, r] of this.remotes) if (r.state && r.state.alive && (this.myTeam === 'SPEC' || r.team === this.myTeam)) list.push(id);
    if (!list.length) for (const [id, r] of this.remotes) if (r.state && r.state.alive) list.push(id);
    return list;
  }
  nextSpectate() {
    if (this.killcam) { this.killcam = null; $('killcamBar').classList.add('hidden'); return; }
    const list = this.spectateCandidates();
    if (!list.length) { this.specTarget = null; return; }
    // step from the current target in a stable (id) order: the candidate list changes as players
    // come in and out of sight, so a bare index skipped people or went back
    const sorted = list.slice().sort();
    const i = sorted.indexOf(this.specTarget);
    this.specTarget = sorted[(i + 1) % sorted.length];
  }

  // -------------------------------------------------------------------------
  // MAIN LOOP
  // -------------------------------------------------------------------------
  frame(t) {
    requestAnimationFrame((tt) => this.frame(tt));
    const rawDt = (t - this.last) / 1000;
    const dt = Math.min(0.1, Math.max(0.0005, rawDt));
    this.last = t;
    // a single long frame (tab switch, alt-tab, GC, map load) is not "the PC is slow":
    // keep it out of the FPS meter that drives the automatic quality settings
    this.hitch = rawDt > 0.1 || document.hidden;
    if (!this.hitch) { this.fpsAcc += dt; this.fpsFrames++; }
    if (this.fpsAcc >= 0.5) { this.fps = Math.round(this.fpsFrames / this.fpsAcc); this.fpsAcc = 0; this.fpsFrames = 0; }
    // anonymous performance report once a minute while playing (no names: fps, quality, phone or not)
    if (this.inGame && !this.hitch && this.fps) {
      const pr = this.perfRep || (this.perfRep = { t: 0, s: [] });
      if (this.fpsAcc === 0) pr.s.push(this.fps);
      pr.t += dt;
      if (pr.t >= 60 && pr.s.length >= 20 && this.net) {
        const xs = pr.s.slice().sort((x, y) => x - y);
        this.net.emit('perf', { fps: xs[Math.floor(xs.length / 2)], low: xs[Math.floor(xs.length * 0.05)], tier: this.tierId, mob: isTouch ? 1 : 0 });
        pr.t = 0; pr.s = [];
      }
    }
    try {
      if (this.inGame) this.updateGame(dt, t); else this.updateMenu(dt);
      if (this.tutorial) this.tutorial.update();
      this.render(dt);
      if (!window.__splash.done) window.__splash.tick(this);
    } catch (err) {
      console.error(err);
      if (!this._errShown) { this._errShown = true; this.hud.centerMsg('Hata: ' + err.message, 8000); }
    }
  }

  updateMenu(dt) {
    this.adaptResolution(dt);
    this.menuCam += dt;
    // cinematic: two agents stand at T spawn, the camera slowly drifts around them with the map behind
    const t = this.menuCam;
    const ax = 30.6, az = 6.6;
    // camera at the south edge looking north: agents in front, the whole map behind them
    this.camPos = [ax + 3.2 + Math.sin(t * 0.15) * 0.3, 1.95 + Math.sin(t * 0.27) * 0.06, 1.75];
    this.camYaw = Math.PI + Math.sin(t * 0.1) * 0.05; this.camPitch = -0.06; this.camRoll = 0;
    this.fov = 58;
    const poses = [[ax - 0.45, az + 0.5, 0.45], [ax + 0.75, az - 0.2, -0.35]];
    this.showcase.forEach((av, i) => {
      const [x, z, yaw] = poses[i];
      const breathe = Math.sin(t * 1.6 + i * 1.3);
      av.update(dt, { x, y: 1, z, yaw: yaw + Math.sin(t * 0.4 + i) * 0.12, pitch: -0.05 + breathe * 0.03, crouch: false, alive: true,
        speed: 0, onGround: true, reloading: false, planting: false, time: t });
      av.hips.pos[1] += breathe * 0.012;
      av.root.update(null);
    });
    this.worldR.update(16, 12);
    this.fx.update(dt);
  }

  adaptResolution(dt) {
    if (this.minRatio >= this.maxRatio) return;
    if (this.hitch) return;   // one-off hitches say nothing about sustained GPU load
    this.frameTimes.push(dt);
    if (this.frameTimes.length > 120) this.frameTimes.shift();
    const now = performance.now();
    // slow, hysteretic changes: every resize reallocates the framebuffer (a hitch of its own),
    // so only react to load that lasts several seconds
    if (now - this.lastScaleCheck < 4000 || this.frameTimes.length < 120) return;
    this.lastScaleCheck = now;
    const sorted = this.frameTimes.slice().sort((a, b) => a - b);
    const p80 = sorted[Math.floor(sorted.length * 0.8)] * 1000;
    let r = this.renderer.pixelRatio;
    if (p80 > 26) {
      // two bad checks in a row (8 s) before giving up sharpness
      if (++this.badChecks >= 2) { r = Math.max(this.minRatio, r - 0.1); this.lastScaleDown = now; this.badChecks = 0; }
    } else {
      this.badChecks = 0;
      // 18 ms = holding ~60 FPS. (The old 12 ms limit is never reached with 60 Hz V-Sync,
      // so the resolution could drop but never come back.)
      if (p80 < 18 && r < this.maxRatio && now - this.lastScaleDown > 10000) r = Math.min(this.maxRatio, r + 0.1);
    }
    if (Math.abs(r - this.renderer.pixelRatio) > 0.01) { this.renderer.setPixelRatio(r); this.frameTimes.length = 0; }
  }

  updateGame(dt, nowMs) {
    this.adaptResolution(dt);
    const now = performance.now();
    const I = this.input;
    // --- look
    const [ldx, ldy] = I.consumeLook();
    const w = WEAPONS[this.curWeaponId()];
    const baseFov = this.settings.fov;
    const fov = this.scoped && w.scope ? w.scope[this.scoped - 1] : baseFov;
    const sensScale = Math.tan(fov * S.DEG / 2) / Math.tan(baseFov * S.DEG / 2);
    const k = 0.0022 * sensScale;
    this.yaw = S.wrapAngle(this.yaw - ldx * k);
    this.pitch = S.clamp(this.pitch - ldy * k, -1.55, 1.55);

    // --- fixed-step prediction
    this.accum += dt;
    let steps = 0;
    while (this.accum >= STEP && steps < 8) {
      this.accum -= STEP; steps++;
      this.simStep();
    }
    if (steps >= 8) this.accum = 0;
    if (this.sendBuf.length && (now - this.lastSend > 30 || this.sendBuf.length >= 3)) {
      this.net.emit('input', this.sendBuf);
      this.sendBuf = [];
      this.lastSend = now;
    }
    // smoothing offset decay
    const decay = Math.exp(-dt * 12);
    this.smooth[0] *= decay; this.smooth[1] *= decay; this.smooth[2] *= decay;

    this.handleFire(now);

    // --- recoil camera
    let target = [0, 0];
    if (!w.melee && !w.grenade) target = S.getRecoil(w, S.recoilIndexAt(this.recoilIdx, now - this.lastFireLocal, w));
    const rk = 1 - Math.exp(-dt * 35);
    this.recoilView[0] += (target[0] - this.recoilView[0]) * rk;
    this.recoilView[1] += (target[1] - this.recoilView[1]) * rk;
    const pk = Math.exp(-dt * 10);
    this.punch[0] *= pk; this.punch[1] *= pk;

    // --- remote interpolation
    const serverNow = this.net.serverNow();
    const renderT = serverNow - this.interpDelay;
    const kcT = this.killcamTime(now);
    this.renderT = kcT !== null ? kcT : renderT;
    for (const [id, r] of this.remotes) this.updateRemote(r, this.renderT, dt, id);
    if (kcT !== null) {
      // replay my own last seconds as a ghost avatar so I can see how I died
      if (!this.selfGhost || this.selfGhost.team !== this.myTeam) this.selfGhost = { buf: this.selfBuf, avatar: new Avatar(this.myTeam === 'CT' ? 'CT' : 'T', this.account.agentColor()), team: this.myTeam, stepT: 0 };
      this.selfGhost.buf = this.selfBuf;
      this.updateRemote(this.selfGhost, kcT, dt, this.myId);
    }

    // --- camera
    const eyeTarget = this.me.crouch ? CONFIG.PLAYER.CROUCH_EYE : CONFIG.PLAYER.EYE;
    this.eyeH += (eyeTarget - this.eyeH) * (1 - Math.exp(-dt * 14));
    let spec = null;
    const shake = this.fx.shake;
    const sh = [(Math.random() - 0.5) * shake * 0.03, (Math.random() - 0.5) * shake * 0.03];
    if (this.alive) {
      this.camPos = [this.me.x + this.smooth[0], this.me.y + this.smooth[1] + this.eyeH, this.me.z + this.smooth[2]];
      this.camYaw = this.yaw - this.recoilView[0] * S.DEG + this.punch[0] + sh[0];
      this.camPitch = this.pitch + this.recoilView[1] * S.DEG + this.punch[1] + sh[1];
      this.camRoll = 0;
      this.specTarget = null;
    } else {
      const sinceDeath = now - this.deathTime;
      const kr = kcT !== null && this.killcam && this.remotes.get(this.killcam.killer);
      if (kr && kr.state) {
        // KILLCAM: the killer's point of view, replayed from the interpolation history
        const s = kr.state;
        this.camPos = [s.x, s.y + (s.crouch ? CONFIG.PLAYER.CROUCH_EYE : CONFIG.PLAYER.EYE), s.z];
        this.camYaw = s.yaw; this.camPitch = s.pitch; this.camRoll = 0;
        const kw = s.w || this.killcam.w;
        if (WEAPONS[kw] && this.vm.weaponId !== kw) this.vm.setWeapon(kw, true, this.skinOfPlayer(this.killcam.killer, kw));
        const kc = this.killcam;
        const wName = WEAPONS[kc.w] ? WEAPONS[kc.w].name : kc.w;
        const left = Math.max(0, (KILLCAM_FALL + KILLCAM_LEN - (now - kc.start)) / 1000);
        const html = `<b>🎥 LEŞ KAMERASI</b> <span class="${kc.team}">${(kc.name || '').replace(/[<>&]/g, '')}</span> seni <b>${wName}</b> ile öldürdü${kc.hs ? ' · <b>KAFADAN</b>' : ''} · kalan canı: <b>${kc.kh}</b> <small>${left.toFixed(1)} sn · ${isTouch ? 'dokun' : 'tıkla'}: geç</small>`;
        if (this._kcHtml !== html) { this._kcHtml = html; $('killcamBar').innerHTML = html; }
        $('killcamBar').classList.remove('hidden');
        spec = null;
      } else if (this.deathPos && sinceDeath < (this.killcam ? KILLCAM_FALL : 2200) && this.myTeam !== 'SPEC') {
        const f = Math.min(1, sinceDeath / 600);
        this.camPos = [this.deathPos[0], this.deathPos[1] + CONFIG.PLAYER.EYE - f * 1.2, this.deathPos[2]];
        const killer = this.killerId && this.remotes.get(this.killerId);
        if (killer && killer.state) {
          const d = [killer.state.x - this.camPos[0], killer.state.y + 1.4 - this.camPos[1], killer.state.z - this.camPos[2]];
          const l = Math.hypot(d[0], d[1], d[2]) || 1;
          const a = S.dirToAngles([d[0] / l, d[1] / l, d[2] / l]);
          this.yaw = S.lerpAngle(this.yaw, a.yaw, 1 - Math.exp(-dt * 4));
          this.pitch += (a.pitch - this.pitch) * (1 - Math.exp(-dt * 4));
        }
        this.camYaw = this.yaw; this.camPitch = this.pitch; this.camRoll = f * 0.4;
        spec = 'Öldün';
        this.specWeapon = null;
      } else {
        const list = this.spectateCandidates();
        if (!this.specTarget || !list.includes(this.specTarget)) { this.specTarget = list[0] || null; this.specIdx = 0; }
        const r = this.specTarget && this.remotes.get(this.specTarget);
        this.specWeapon = r && r.state && WEAPONS[r.state.w] ? r.state.w : null;
        if (r && r.state) {
          const s = r.state;
          this.camPos = [s.x, s.y + (s.crouch ? CONFIG.PLAYER.CROUCH_EYE : CONFIG.PLAYER.EYE), s.z];
          this.camYaw = s.yaw; this.camPitch = s.pitch; this.camRoll = 0;
          const name = (this.hud.roster.find((p) => p.i === this.specTarget) || {}).n || '';
          spec = `İZLENİYOR: ${name} · ${isTouch ? 'ekrana dokun' : 'Sol tık / ' + this.input.keyOf('nextSpec')} = sonraki`;
          const ssk = this.skinOfPlayer(this.specTarget, s.w);
          if (this.vm.weaponId !== s.w || this.vm.skin !== ssk) this.vm.setWeapon(s.w, true, ssk);
        } else {
          // free overview camera
          this.camPos = [32, 20, 4];
          this.camYaw = Math.PI; this.camPitch = -0.45; this.camRoll = 0;
          spec = this.myTeam === 'SPEC' ? 'İZLEYİCİ — ' + (isTouch ? '⏸ butonundan' : '[' + this.input.keyOf('teamMenu') + ']') + ' takım seç' : 'Bir sonraki raunt bekleniyor';
        }
      }
      if (this.phase === 'warmup' && this.myTeam !== 'SPEC') spec = (spec || '') + ' · Isınmada yeniden doğacaksın';
    }
    if (kcT === null && !$('killcamBar').classList.contains('hidden')) $('killcamBar').classList.add('hidden');
    this.fov = this.alive ? fov : 78;
    this.worldR.focus = this.camPos;
    this.worldR.update(16, this.perf.chunkBudgetMs);
    this.fx.update(dt);

    // --- view model
    const speed = Math.hypot(this.me.vx, this.me.vz);
    const runSpeed = CONFIG.MOVE.RUN_SPEED * w.speedMul;
    this.vm.update(dt, {
      speedFrac: this.alive ? Math.min(1.2, speed / runSpeed) : 0, onGround: this.me.onGround, crouch: this.me.crouch,
      lookDX: I.frameDX, lookDY: I.frameDY, vy: this.me.vy, scoped: this.alive ? this.scoped > 0 : false
    });

    // --- bomb beeps
    const b = this.bombState;
    if (b && b.s === 'planted') {
      const left = (b.ex - serverNow) / 1000;
      const interval = S.clamp(0.12 + (left / CONFIG.BOMB.TIMER) * 0.9, 0.12, 1.0) * 1000;
      if (now - this.lastBeep > interval && left > 0) { this.lastBeep = now; this.sfx.beep([b.x, b.y + 0.3, b.z], left < 10); }
    }

    // --- audio listener
    this.sfx.setListener(this.camPos, S.anglesToDir(this.camYaw, 0));

    // --- HUD
    const [ammo, reserve] = this.ammoDisplay();
    const spreadDeg = this.alive ? S.getSpread(w, speed, this.me.onGround, this.me.crouch, this.scoped > 0) : 0;
    const recoilSpread = w.melee || w.grenade ? 0 : S.recoilIndexAt(this.recoilIdx, now - this.lastFireLocal, w) * 0.15;
    const pxPerDeg = this.canvas.clientHeight / fov;
    let aliveT = 0, aliveCT = 0, totalT = 0, totalCT = 0;
    for (const r of this.remotes.values()) {
      if (r.team === 'T') totalT++; else totalCT++;
      if (r.state && r.state.alive) { if (r.team === 'T') aliveT++; else aliveCT++; }
    }
    if (this.myTeam === 'T') totalT++; else if (this.myTeam === 'CT') totalCT++;
    if (this.alive) { if (this.myTeam === 'T') aliveT++; else if (this.myTeam === 'CT') aliveCT++; }
    // weapon on the ground nearby?
    this.nearDrop = null;
    if (this.alive) {
      let bd = 1.25;
      for (const d of this.drops) {
        const dist = Math.hypot(d.x - this.me.x, d.z - this.me.z);
        if (dist < bd && Math.abs(this.me.y + 0.3 - d.y) < 1.6) { bd = dist; this.nearDrop = d; }
      }
    }
    if (this.nearDrop && now - (this.pickHintAt || 0) > 100) {
      this.pickHintAt = now;
      const w = WEAPONS[this.nearDrop.wid];
      $('pickHint').innerHTML = `<kbd>${isTouch ? 'E' : this.input.keyOf('use').replace(/[<>&]/g, '')}</kbd> AL: ${w.name}`;
      $('pickHint').classList.remove('hidden');
    } else if (!this.nearDrop) $('pickHint').classList.add('hidden');
    // auto mode: if the device can't hold 28 FPS, step the tier down live (and remember it)
    // auto mode: step the tier down only after 20 s of really low FPS, and back up after
    // 45 s of smooth play (never above what the device was detected as)
    if (this.settings.quality === 'auto' && this.fps && !this.hitch) {
      if (this.fps < 28 && this.tierId !== 'low') {
        this.lowFpsTimeTier += dt; this.highFpsTimeTier = 0;
        if (this.lowFpsTimeTier > 20) { this.lowFpsTimeTier = 0; this.stepTier(-1); }
      } else if (this.fps >= 55 && TIER_ORDER.indexOf(this.tierId) < TIER_ORDER.indexOf(this.detectedTier)) {
        this.highFpsTimeTier += dt; this.lowFpsTimeTier = 0;
        if (this.highFpsTimeTier > 45) { this.highFpsTimeTier = 0; this.stepTier(1); }
      } else { this.lowFpsTimeTier = 0; this.highFpsTimeTier = 0; }
    }
    // flash blindness (full white, then fades out over the last 60%)
    const flashLeft = this.flashUntil - now;
    const flash = flashLeft > 0 ? Math.min(1, flashLeft / (this.flashDur * 0.6)) : 0;
    // radar (20 Hz)
    if (now - this.lastRadar > 1000 / this.perf.radarHz) { this.lastRadar = now; this.updateRadar(now); }
    let progress = null;
    if (this.you && this.you.pl > 0) progress = { label: 'BOMBA KURULUYOR...', f: this.you.pl };
    else if (b && b.dp && this.myPub && this.myPub.df) progress = { label: 'BOMBA İMHA EDİLİYOR...', f: b.dp };
    const specW = !this.alive && this.specWeapon && this.specTarget ? this.specWeapon : null;
    const hudDue = now - this.hudAt >= 1000 / this.perf.hudHz || flash > 0;
    if (hudDue) this.hudAt = now;
    if (hudDue) this.hud.update({
      phase: this.phase, phaseEnd: this.phaseEnd, serverNow, round: this.round, score: this.score, you: this.you,
      // while spectating, the weapon box shows the watched player's gun (not my own knife)
      ammo: specW ? '—' : ammo, reserve: specW ? '—' : reserve, weaponId: specW || this.curWeaponId(), slots: specW ? {} : this.you ? this.you.wp : {}, slot: this.slot,
      spreadPx: Math.min(60, (spreadDeg + recoilSpread) * pxPerDeg), scoped: this.alive && this.scoped > 0,
      showCrosshair: this.alive, bomb: b, myTeam: this.myTeam,
      iCarryBomb: !!(b && b.s === 'carried' && b.c === this.myId), aliveT, aliveCT, totalT, totalCT, progress, flash,
      spec: this.alive ? null : spec, mode: this.mode, gg: this.gg, protect: !!(this.you && this.you.pr)
    });
    if (this.fps && this.fps < 25 && this.phase !== 'gameover') {
      this.lowFpsTime = (this.lowFpsTime || 0) + dt;
      if (this.lowFpsTime > 6 && !this.lowFpsWarned) {
        this.lowFpsWarned = true;
        this.hud.centerMsg(this.softwareGpu ? '⚠ Ekran kartı kapalı: tarayıcı ayarlarından donanım hızlandırmayı aç' : `⚠ Düşük FPS (${this.fps}). Menü → Ayarlar → Kalite: Düşük deneyebilirsin`, 9000);
      }
    } else this.lowFpsTime = 0;
    if (this.showStats) {
      this.hud.stats(`GPU ${this.gpuName.slice(0, 48)}\nFPS ${this.fps}  ping ${Math.round(this.net.rtt)} ms  interp ${Math.round(this.interpDelay)} ms\nçözünürlük x${this.renderer.pixelRatio.toFixed(2)}  draws ${this.renderer.stats.draws}  inst ${this.renderer.stats.instances}\nüçgen ${Math.round(this.renderer.stats.tris)}  pos ${this.me.x.toFixed(1)} ${this.me.z.toFixed(1)}`);
    }
  }

  stepTier(dir) {
    const i = TIER_ORDER.indexOf(this.tierId) + dir;
    if (i < 0 || i >= TIER_ORDER.length) return;
    this.tierId = TIER_ORDER[i];
    this.tier = TIERS[this.tierId];
    this.maxRatio = Math.min(window.devicePixelRatio || 1, this.tier.ratio);
    this.minRatio = minRatioFor(this.maxRatio);
    if (this.softwareGpu) { this.maxRatio = 0.6; this.minRatio = 0.45; }
    if (!this.softwareGpu) this.renderer.setPixelRatio(dir < 0 ? this.maxRatio : Math.max(this.minRatio, this.renderer.pixelRatio));
    this.frameTimes.length = 0; this.badChecks = 0; this.lastScaleDown = performance.now();
    this.perf.particles = this.tier.particles; setParticleBudget(this.tier.particles);
    this.perf.smokeCubes = this.fx.smokeCubes = this.tier.smoke;
    this.perf.clouds = this.tier.clouds;
    this.renderer.dynamicLights = this.tier.lights;
    this.renderer.saturation = this.tier.sat;
    if (dir < 0) this.hud.centerMsg(`Grafik otomatik olarak "${this.tier.label}" seviyesine düşürüldü (akıcılık için)`, 4000);
  }

  renderVoice() {
    const rows = [];
    if (this.voice.active && (this.voice.talking || this.voice.openMic) && this.voice.stream) rows.push(`<div class="me">🎤 Sen konuşuyorsun</div>`);
    for (const n of this.talkers.values()) rows.push(`<div>🔊 ${n.replace(/[<>&]/g, '')}</div>`);
    $('voiceBox').innerHTML = rows.join('');
  }

  updateRadar(now) {
    const dots = [];
    const eye = this.camPos || [32, 2, 32];
    this.radarCenter = this.alive ? [this.me.x, this.me.z] : [eye[0], eye[2]];
    for (const [id, r] of this.remotes) {
      if (!r.state) continue;
      const s = r.state;
      const friendly = r.team === this.myTeam || this.myTeam === 'SPEC';
      let show = friendly;
      if (!friendly && s.alive) {
        // enemies appear when you (or the server-told shot) can see them
        const visible = S.lineClear(this.world, eye, [s.x, s.y + 1.4, s.z]) && !S.smokeBlocks(this.smokes, eye, [s.x, s.y + 1.4, s.z], this.net.serverNow());
        if (visible) this.seenEnemy.set(id, now);
        show = now - (this.seenEnemy.get(id) || -1e9) < 1500;
      }
      if (!show) continue;
      dots.push({ x: s.x, z: s.z, color: r.team === 'T' ? '#f0a640' : '#5fb0ff', dead: !s.alive });
    }
    this.radarDots = dots;
    const b = this.bombState;
    this.radarBomb = null;
    if (b && (b.s === 'planted' || (b.s === 'dropped' && this.myTeam === 'T'))) this.radarBomb = [b.x, b.z];
    else if (b && b.s === 'carried' && this.myTeam === 'T') {
      const r = this.remotes.get(b.c);
      if (r && r.state) this.radarBomb = [r.state.x, r.state.z];
      else if (b.c === this.myId) this.radarBomb = [this.me.x, this.me.z];
    }
    this.hud.drawRadar(this, this.radarImg);
  }

  simStep() {
    const mv = this.input.move();
    const b = this.input.buttons();
    const inp = { s: ++this.seq, x: mv.mx, z: mv.mz, y: +this.yaw.toFixed(4), p: +this.pitch.toFixed(4), b };
    if (this.lastSnapT) inp.a = this.lastSnapT;
    this.sendBuf.push(inp);   // the same object as in the prediction list (see flushInputs)
    if (!this.alive || (this.myTeam !== 'T' && this.myTeam !== 'CT')) return;
    this.pending.push(inp);
    if (this.pending.length > 240) this.pending.shift();
    const wasGround = this.me.onGround;
    const ev = S.stepPlayer(this.me, { mx: inp.x, mz: inp.z, yaw: inp.y, b }, STEP, this.world, this.moveOpts());
    if (ev.landSpeed > 4 && !wasGround) { this.vm.landed(ev.landSpeed); this.sfx.land(Math.min(0.5, ev.landSpeed * 0.04)); }
    if (ev.jumped) this.sfx.footstep(null, 0.25);
    // footsteps (silent while walking/crouching like CS)
    const sp = Math.hypot(this.me.vx, this.me.vz);
    if (this.me.onGround && sp > CONFIG.MOVE.RUN_SPEED * 0.6) {
      this.stepDist += sp * STEP;
      if (this.stepDist > 2.1) { this.stepDist = 0; this.sfx.footstep(null, 0.13); }
    }
  }

  /** send the inputs still waiting, with the current view, right before a shot (the server checks the
   *  shot against the view it last heard of) */
  flushInputs() {
    if (!this.net) return;
    // the input not yet sent carries the current view (same object as in the prediction replay list,
    // so client and server simulate it alike): the server compares the shot with it
    const last = this.sendBuf[this.sendBuf.length - 1];
    if (last) { last.y = +this.yaw.toFixed(4); last.p = +this.pitch.toFixed(4); }
    if (this.sendBuf.length) { this.net.emit('input', this.sendBuf); this.sendBuf = []; this.lastSend = performance.now(); }
  }

  updateRemote(r, renderT, dt, id) {
    const buf = r.buf;
    if (!buf.length) return;
    let a = buf[0], b = buf[0];
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf[i].t <= renderT) { a = buf[i]; b = buf[i + 1] || buf[i]; break; }
    }
    if (renderT < buf[0].t) { a = b = buf[0]; }
    // out of sight at this moment: not drawn (the avatar is kept for when they show up again) —
    // except the killer in our killcam, who holds the last pose we saw
    if (a.hidden && this.killcam && this.killcam.killer === id) {
      let k = buf.indexOf(a) - 1;
      while (k >= 0 && buf[k].hidden) k--;
      if (k < 0) { r.state = null; return; }
      a = b = buf[k];
    } else if (a.hidden) { r.state = null; return; }
    if (b.hidden) b = a;
    const f = b.t > a.t ? S.clamp((renderT - a.t) / (b.t - a.t), 0, 1) : 0;
    // one state object per player, refilled every frame (no garbage per frame)
    const st = r._st || (r._st = {});
    st.x = S.lerp(a.x, b.x, f); st.y = S.lerp(a.y, b.y, f); st.z = S.lerp(a.z, b.z, f);
    st.yaw = S.lerpAngle(a.yw, b.yw, f); st.pitch = S.lerp(a.pt, b.pt, f);
    st.crouch = !!(f < 0.5 ? a.c : b.c); st.alive = !!b.a; st.onGround = !!b.g;
    st.speed = Math.hypot(S.lerp(a.vx, b.vx, f), S.lerp(a.vz, b.vz, f)); st.reloading = !!b.rl; st.planting = !!b.pl;
    st.time = performance.now() / 1000; st.w = b.w;
    r.state = st;
    if (!st.alive && r.deathInfo && !r.avatar.deathDir) {
      r.avatar.deathDir = r.deathInfo.dir; r.avatar.deathHs = r.deathInfo.hs; r.avatar.helmetPopped = r.deathInfo.hm;
    }
    r.avatar.setWeapon(st.w, this.skinOfPlayer(id, st.w));
    r.avatar.update(dt, st);
    // footsteps for running enemies/teammates
    if (st.alive && st.onGround && st.speed > CONFIG.MOVE.RUN_SPEED * 0.6) {
      r.stepT += dt * st.speed;
      if (r.stepT > 2.1) { r.stepT = 0; this.sfx.footstep([st.x, st.y, st.z], 0.35); }
    }
  }

  // -------------------------------------------------------------------------
  // RENDER
  // -------------------------------------------------------------------------
  render(dt) {
    const R = this.renderer;
    R.resize();
    const pos = this.camPos || [32, 20, 32];
    M4.perspective(this.proj, (this.fov || 78) * S.DEG, R.aspect, 0.08, 420);   // near 0.08: depth precision for far scenery
    M4.compose(this.camWorld, pos[0], pos[1], pos[2], this.camPitch || 0, this.camYaw || 0, this.camRoll || 0, 1, 1, 1);
    M4.invertRigid(this.view, this.camWorld);
    M4.multiply(this.vp, this.proj, this.view);
    R.setLights(this.fx.activeLights(pos));
    R.beginFrame();
    R.drawSky(this.vp, pos);
    R.setBlend('none');
    this.worldR.draw(this.vp, pos);

    // ---- dynamic boxes
    const O = this.opaque, A = this.alphaBatch, D = this.addBatch;
    O.clear(); A.clear(); D.clear();
    R.clouds = !!this.perf.clouds;   // clouds are drawn by the sky shader now
    // grenades in flight (interpolated)
    const rt = this.renderT || 0;
    for (const v of this.nadesView.values()) {
      const buf = v.buf;
      let a = buf[0], bb = buf[buf.length - 1];
      for (let i = buf.length - 1; i > 0; i--) if (buf[i - 1].t <= rt) { a = buf[i - 1]; bb = buf[i]; break; }
      const f = bb.t > a.t ? S.clamp((rt - a.t) / (bb.t - a.t), 0, 1.5) : 1;
      const model = this.nadeModels[v.ty];
      model.root.pos = [S.lerp(a.x, bb.x, f), S.lerp(a.y, bb.y, f), S.lerp(a.z, bb.z, f)];
      model.root.rot = [performance.now() / 90, performance.now() / 130, 0];
      model.root.scl = [1.4, 1.4, 1.4];
      model.root.update(null);
      model.root.render(O);
    }
    // avatars
    const me = this.myId;
    const planes = this.worldR.planesFrom(this.vp);
    if (!this.inGame) for (const av of this.showcase) { av.root.render(O); A.pushAABB(av.root.pos[0], 1.015, av.root.pos[2], 0.9, 0.02, 0.9, 0, 0, 0, 0.35, 0); }
    // weapons on the ground
    for (const d of this.drops) {
      const gk = d.wid + ':' + d.sk;
      let m = this.gunModels[gk];
      if (!m) m = this.gunModels[gk] = buildGun(d.wid, d.sk);
      m.root.pos = [d.x, d.y + 0.05, d.z];
      m.root.rot = [0, d.yaw, Math.PI / 2];
      m.root.scl = [1.15, 1.15, 1.15];
      m.root.update(null);
      m.root.render(O);
      A.pushAABB(d.x, Math.floor(d.y) + 0.015, d.z, 0.35, 0.02, 0.7, 0, 0, 0, 0.25, 0);
      if (this.nearDrop === d) A.pushAABB(d.x, d.y + 0.1, d.z, 0.5, 0.25, 0.9, 1, 0.85, 0.4, 0.18, 1);
    }
    const visible = (x, y, z, rad) => { for (const pl of planes) if (pl[0] * x + pl[1] * y + pl[2] * z + pl[3] < -rad) return false; return true; };
    const kcKiller = this.killcam && this.renderT !== null && performance.now() - this.killcam.start > KILLCAM_FALL ? this.killcam.killer : null;
    if (kcKiller && this.selfGhost && this.selfGhost.state) this.selfGhost.avatar.root.render(O);
    for (const [id, r] of this.remotes) {
      if (!r.state) continue;
      if (!this.alive && (id === this.specTarget || id === kcKiller)) continue;
      if (!r.state.alive && r.deadAt && performance.now() - r.deadAt > 8000) continue;
      if (!visible(r.state.x, r.state.y + 1, r.state.z, 1.4)) continue;
      r.avatar.root.render(O);
      if (r.state.alive && r.state.onGround) A.pushAABB(r.state.x, Math.floor(r.state.y + 0.01) + 0.015, r.state.z, 0.85, 0.02, 0.85, 0, 0, 0, 0.32, 0);
    }
    // bomb
    const b = this.bombState;
    if (b && (b.s === 'dropped' || b.s === 'planted' || b.s === 'defused')) {
      this.bomb.root.pos = [b.x, b.y, b.z];
      this.bomb.root.rot = [0, 0.6, 0];
      const blink = b.s === 'planted' && (performance.now() % 1000) < 120;
      this.bomb.led.visible = b.s !== 'planted' || blink || (b.ex - this.net.serverNow()) < 5000;
      this.bomb.root.update(null);
      this.bomb.root.render(O);
    } else if (b && b.s === 'carried' && this.myTeam === 'T' && b.c !== me) {
      const r = this.remotes.get(b.c);
      if (r && r.state && r.state.alive) {
        this.bomb.root.pos = [0, 0.18, 0.25]; this.bomb.root.rot = [-1.4, 0, 0];
        this.bomb.led.visible = true;
        this.bomb.root.update(r.avatar.torso.world);
        this.bomb.root.render(O);
      }
    }
    this.fx.render(O, A, D);
    if (this.smokes.length && this.net) this.fx.renderSmokes(A, this.smokes, this.net.serverNow());
    if (this.fires.length && this.net) {
      this.fx.renderFires(D, this.fires, this.net.serverNow(), dt);
      if (Math.random() < dt * 5) { const f = this.fires[Math.floor(Math.random() * this.fires.length)]; this.sfx.fireCrackle([f.x, f.y + 0.3, f.z]); }
    }

    R.useBoxes(this.vp, pos);
    R.setBlend('none'); if (this.sceneryBatch) this.sceneryBatch.draw(R); O.draw(R);
    R.setBlend('alpha'); A.draw(R);
    R.setBlend('add'); D.draw(R);
    R.setBlend('none');

    // ---- view model (separate depth range)
    const showVm = this.inGame && (this.alive || !!kcKiller || (this.specTarget && this.remotes.get(this.specTarget)));
    if (showVm) this.vm.render(R, this.vmBatch, this.vmAdd, this.view, 56);

    const tnow = performance.now();
    if (tnow - this.tagsAt > 33) { this.tagsAt = tnow; this.updateTags(); }
  }

  updateTags() {
    const used = new Set();
    if (this.inGame) {
      const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
      const items = [];
      const place = (key, x, y, z, text, cls) => {
        const p = M4.transformPoint(this.vp, x, y, z);
        if (p[3] <= 0 || Math.abs(p[0]) > 1.1 || Math.abs(p[1]) > 1.1) return;
        items.push({ key, text, cls, depth: p[3], sx: (p[0] * 0.5 + 0.5) * w, sy: (-p[1] * 0.5 + 0.5) * h });
      };
      for (const [id, r] of this.remotes) {
        if (!r.state || !r.state.alive || id === this.specTarget) continue;
        if (r.team !== this.myTeam && this.myTeam !== 'SPEC') continue;
        const name = (this.hud.roster.find((p) => p.i === id) || {}).n || '';
        place(id, r.state.x, r.state.y + 2.15, r.state.z, name, r.team);
      }
      const b = this.bombState;
      if (b && (b.s === 'planted' || (b.s === 'dropped' && this.myTeam === 'T'))) place('bomb', b.x, b.y + 0.9, b.z, '💣', 'bomb');
      // de-clutter: nearest first; a tag that would overlap one already placed moves up a line
      // (teammates standing in a row used to print their names on top of each other)
      items.sort((p, q) => p.depth - q.depth);
      const boxes = [];
      for (const it of items) {
        const half = it.text.length * 3.6 + 6;
        let y = it.sy;
        for (let guard = 0; guard < 6; guard++) {
          let hit = null;
          for (const bx of boxes) if (Math.abs(bx.x - it.sx) < bx.half + half && Math.abs(bx.y - y) < 14) { hit = bx; break; }
          if (!hit) break;
          y = hit.y - 15;
        }
        boxes.push({ x: it.sx, y, half });
        let el = this.tagEls.get(it.key);
        if (!el) { el = document.createElement('div'); $('tags').appendChild(el); this.tagEls.set(it.key, el); }
        el.className = 'tag ' + it.cls;
        if (el.textContent !== it.text) el.textContent = it.text;
        el.style.left = it.sx.toFixed(1) + 'px';
        el.style.top = y.toFixed(1) + 'px';
        el.style.zIndex = String(1000 - Math.round(it.depth));
        used.add(it.key);
      }
    }
    for (const [k, el] of this.tagEls) if (!used.has(k)) { el.remove(); this.tagEls.delete(k); }
  }
}

// ---------------------------------------------------------------------------
// SPLASH: tips + real loading progress, fades into the menu when the world is built
// ---------------------------------------------------------------------------
const Splash = {
  t0: performance.now(), done: false, pct: 4,
  tips: (isTouch ? [
    'Bombayı kurmak için bölgede E butonuna basılı tut',
    'Yerdeki silahın yanına gelince E butonuna dokun',
    'Sesli sohbet: 🎤 butonuna basılı tutarak takımınla konuş',
    'Joystick\'i az itersen sessiz yürürsün, düşmanlar ayak sesini duymaz'
  ] : [
    `Bombayı kurmak için bölgede ${savedKey('use')} tuşuna basılı tut`,
    `Yerdeki silahı ${savedKey('use')} ile al, ${savedKey('dropWeapon')} ile kendi silahını at`,
    `Sesli sohbet: ${savedKey('ptt')} tuşuna basılı tutarak takımınla konuş`,
    `${savedKey('walk')} ile yürürsen düşmanlar ayak sesini duymaz`,
    'Kontroller sekmesinden bütün tuşları değiştirebilirsin'
  ]).concat([
    'Arkadaş kodunu paylaş, tek dokunuşla maça davet et',
    'Sandıkların ve tahtaların arkasından ateş edebilirsin — mermi deler',
    'Flaş bombası ona bakan herkesi kör eder, arkanı dön!',
    'Sis bombası botların görüşünü de keser',
    isTouch ? 'Ayarlar → Butonları Düzenle ile kontrolleri kendine göre yerleştir' : '12-12 biterse 3+3 raunt uzatma oynanır — ilk 16 kazanır'
  ]),
  set(p, status) {
    this.pct = Math.max(this.pct, Math.min(100, p));
    const bar = $('spBar'); if (bar) bar.style.width = this.pct.toFixed(0) + '%';
    const pc = $('spPct'); if (pc) pc.textContent = this.pct.toFixed(0) + '%';
    if (status) { const st = $('spStatus'); if (st) st.textContent = status; }
  },
  tick(game) {
    if (this.done) return;
    const total = game.worldR.chunks.length;
    const built = total - game.worldR.dirty.size;
    const elapsed = performance.now() - this.t0;
    // 0-30% boot, 30-95% world meshing, then a short minimum display time
    this.set(30 + 65 * (built / total), built < total ? 'HARİTA OLUŞTURULUYOR' : 'HAZIRLANIYOR');
    if (built >= total && elapsed > 2600) this.finish();
  },
  finish() {
    if (this.done) return;
    this.done = true;
    this.set(100, 'HAZIR');
    setTimeout(() => {
      const el = $('splash');
      if (el) { el.classList.add('out'); setTimeout(() => el.remove(), 900); }
    }, 250);
  }
};
{
  let i = Math.floor(Math.random() * Splash.tips.length);
  const showTip = () => { const el = $('spTip'); if (el) el.textContent = '💡 ' + Splash.tips[i++ % Splash.tips.length]; };
  showTip();
  const tipTimer = setInterval(() => { if (Splash.done) clearInterval(tipTimer); else showTip(); }, 2200);
  Splash.set(18, 'MOTOR BAŞLATILIYOR');
}
window.__splash = Splash;

// ---------------------------------------------------------------------------
// INSTALLABLE APP (PWA): service worker + install button / iOS guide
// ---------------------------------------------------------------------------
const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) ||
  (window.matchMedia && matchMedia('(display-mode: fullscreen)').matches) || navigator.standalone === true;
const isNativeApp = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !isNativeApp) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW kaydı başarısız', e)));
}
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  if (!standalone) $('btnInstall').classList.remove('hidden');
});
$('btnInstall').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  const choice = await installEvent.userChoice.catch(() => null);
  if (choice && choice.outcome === 'accepted') $('btnInstall').classList.add('hidden');
  installEvent = null;
});
window.addEventListener('appinstalled', () => $('btnInstall').classList.add('hidden'));
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (isIOS && !standalone && !isNativeApp) $('iosHint').classList.remove('hidden');
if (standalone && screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});

// ---------------------------------------------------------------------------
// UPDATE CHECK: polls /version; when a new deploy is live, show the update button.
// ---------------------------------------------------------------------------
const Updater = {
  build: null, dismissed: null,
  base() {
    if (location.protocol.startsWith('http')) return '';
    const s = (window.BLOCKOPS_CONFIG && window.BLOCKOPS_CONFIG.serverUrl) || '';
    return s.replace(/\/$/, '');
  },
  async check() {
    try {
      const r = await fetch(this.base() + '/version?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) return;
      const v = await r.json();
      if (!this.build) { this.build = v.build; return; }
      if (v.build !== this.build && v.build !== this.dismissed) this.show(v);
    } catch { /* offline / server waking up */ }
  },
  show(v) {
    const inGame = window.game && window.game.inGame;
    $('updateNote').textContent = inGame ? '(maçtan çıkıp yeniden yüklenir)' : 'v' + v.version;
    $('updateBar').classList.remove('hidden');
    this.latest = v.build;
  },
  async apply() {
    $('btnUpdate').textContent = 'YÜKLENİYOR...';
    try {
      if ('caches' in window) for (const k of await caches.keys()) await caches.delete(k);
      if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.update().catch(() => {});
    } catch { /* ignore */ }
    location.reload();
  }
};
window.__updater = Updater;
$('btnUpdate').addEventListener('click', () => Updater.apply());
$('btnUpdateLater').addEventListener('click', () => { Updater.dismissed = Updater.latest; $('updateBar').classList.add('hidden'); });
if (!isNativeApp) {
  Updater.check();
  setInterval(() => Updater.check(), 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) Updater.check(); });
}

// ---------------------------------------------------------------------------
// BOOT
// ---------------------------------------------------------------------------
$('btnFatalReload').addEventListener('click', () => location.reload());   // (no inline handlers: CSP)
setTimeout(() => window.__splash && window.__splash.finish(), 12000);
try {
  window.game = new Game();
} catch (err) {
  Splash.finish();
  console.error(err);
  $('fatal').classList.remove('hidden');
  $('fatalText').textContent = 'Oyun başlatılamadı: ' + err.message + '. Cihazınız WebGL2 desteklemiyor olabilir.';
  $('menu').classList.add('hidden');
}
