/*
 * Unified input: keyboard + mouse (pointer lock) on PC, multi-touch virtual controls on mobile.
 */
const S = window.SHARED;
const BTN = S.BTN;

/**
 * Rebindable actions. `key` is the default; `extra` are fixed second keys (arrows, Enter…) that
 * keep working unless the player binds that key to something else. `hold` actions are read every
 * frame, the others fire once per press.
 */
export const ACTIONS = [
  { id: 'forward', label: 'İleri', key: 'KeyW', extra: ['ArrowUp'], hold: true },
  { id: 'back', label: 'Geri', key: 'KeyS', extra: ['ArrowDown'], hold: true },
  { id: 'left', label: 'Sola', key: 'KeyA', extra: ['ArrowLeft'], hold: true },
  { id: 'right', label: 'Sağa', key: 'KeyD', extra: ['ArrowRight'], hold: true },
  { id: 'jump', label: 'Zıpla', key: 'Space', hold: true },
  // C by default: Ctrl+W / Ctrl+T can't be blocked by a page, so crouch-walking with Ctrl closed the tab
  { id: 'crouch', label: 'Eğil', key: 'KeyC', extra: ['ControlLeft'], hold: true },
  { id: 'walk', label: 'Sessiz yürü', key: 'ShiftLeft', extra: ['ShiftRight'], hold: true },
  { id: 'use', label: 'Bomba kur/çöz · silah al', key: 'KeyE', hold: true },
  { id: 'reload', label: 'Şarjör', key: 'KeyR' },
  { id: 'slot1', label: 'Ana silah', key: 'Digit1' },
  { id: 'slot2', label: 'Tabanca', key: 'Digit2' },
  { id: 'slot3', label: 'Bıçak', key: 'Digit3' },
  { id: 'slot4', label: 'Bombalar', key: 'Digit4', extra: ['Digit5'] },
  { id: 'lastWeapon', label: 'Son silah', key: 'KeyQ' },
  { id: 'dropWeapon', label: 'Silahı at', key: 'KeyG' },
  { id: 'inspect', label: 'Silahı incele', key: 'KeyF' },
  { id: 'buy', label: 'Market', key: 'KeyB' },
  { id: 'scoreboard', label: 'Skor tablosu', key: 'Tab', hold: true },
  { id: 'chat', label: 'Genel sohbet', key: 'KeyY', extra: ['Enter'] },
  { id: 'teamChat', label: 'Takım sohbeti', key: 'KeyU' },
  { id: 'ptt', label: 'Bas-konuş', key: 'KeyV', hold: true },
  { id: 'teamMenu', label: 'Menü', key: 'KeyM' },
  { id: 'nextSpec', label: 'Sonraki oyuncuyu izle', key: 'KeyN' },
  { id: 'stats', label: 'Performans bilgisi', key: 'F3' }
];
const BINDS_KEY = 'blockops.binds';

// the keyboard's own layout (Chrome): shows Ğ/Ü/Ş on a Turkish Q keyboard instead of [ ] ;
let layoutMap = null, layoutTr = false;
export function loadLayoutMap(done) {
  try {
    if (navigator.keyboard && navigator.keyboard.getLayoutMap) navigator.keyboard.getLayoutMap().then((m) => {
      layoutMap = m;
      layoutTr = [...m.values()].includes('ı');   // Turkish layout: the "i" key is labelled İ
      if (done) done();
    }).catch(() => {});
  } catch { /* ignore */ }
}
/** the key bound to an action, as saved (usable before an Input exists, e.g. on the splash screen) */
export function savedKey(id) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(BINDS_KEY)) || {}; } catch { saved = {}; }
  const a = ACTIONS.find((x) => x.id === id);
  return keyLabel(typeof saved[id] === 'string' ? saved[id] : a && a.key);
}
/** readable key name: KeyW → W, Digit1 → 1, ControlLeft → Ctrl … (punctuation defaults: Turkish Q) */
export function keyLabel(code) {
  if (!code) return '—';
  if ((code.startsWith('Key') || !/^(Digit|Numpad|F\d|Arrow|Shift|Control|Alt|Meta|Space|Tab|Enter)/.test(code)) && layoutMap && layoutMap.get(code)) return layoutMap.get(code).toLocaleUpperCase(layoutTr ? 'tr' : 'en');   // real keycap letter when the browser tells us
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return 'Num ' + code.slice(6);
  const map = { Space: 'Space', ControlLeft: 'Ctrl', ControlRight: 'Sağ Ctrl', ShiftLeft: 'Shift', ShiftRight: 'Sağ Shift', AltLeft: 'Alt',
    AltRight: 'AltGr', Tab: 'Tab', Enter: 'Enter', Backspace: '⌫', CapsLock: 'Caps', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Backquote: '"', Minus: '*', Equal: '-', BracketLeft: 'Ğ', BracketRight: 'Ü', Semicolon: 'Ş', Quote: 'İ', Backslash: ',', Comma: 'Ö', Period: 'Ç', Slash: '.',
    IntlBackslash: '<', MetaLeft: 'Win', MetaRight: 'Sağ Win', ContextMenu: 'Menü', Delete: 'Del', Insert: 'Ins', Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn' };
  return map[code] || code;
}

export class Input {
  constructor(canvas, touchRoot, isTouch) {
    this.canvas = canvas;
    this.isTouch = isTouch;
    this.keys = new Set();
    this.mouseFire = false;
    this.lookDX = 0; this.lookDY = 0;
    this.frameDX = 0; this.frameDY = 0;
    this.handlers = {};
    this.enabled = false;  // false while menus are open
    this.joy = { x: 0, y: 0, id: null, ox: 0, oy: 0 };
    this.lookTouches = new Map();
    this.touchFire = false;
    this.touchHeld = { jump: false, use: false, walk: false };
    this.crouchToggle = false;
    this.sens = 1; this.touchSens = 1;
    this.loadBinds();
    this.bindKeyboard();
    if (isTouch) this.bindTouch(touchRoot);
  }

  on(action, fn) { (this.handlers[action] = this.handlers[action] || []).push(fn); }
  emit(action, arg) { for (const fn of this.handlers[action] || []) fn(arg); }

  get locked() { return document.pointerLockElement === this.canvas; }
  requestLock() {
    if (this.isTouch || this.locked) return;
    try {
      const p = this.canvas.requestPointerLock({ unadjustedMovement: true });
      if (p && p.catch) p.catch(() => { try { this.canvas.requestPointerLock(); } catch { /* ignore */ } });
    } catch { try { this.canvas.requestPointerLock(); } catch { /* ignore */ } }
  }
  releaseLock() { if (this.locked) document.exitPointerLock(); }

  // ---- key bindings
  loadBinds() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(BINDS_KEY)) || {}; } catch { saved = {}; }
    // v3.3 saved the whole table, so crouch stayed on its old default Ctrl (Ctrl+W closes the tab)
    try {
      if (localStorage.getItem(BINDS_KEY + 'V') !== '2') {
        if (saved.crouch === 'ControlLeft') delete saved.crouch;
        localStorage.setItem(BINDS_KEY + 'V', '2');
        localStorage.setItem(BINDS_KEY, JSON.stringify(saved));
      }
    } catch { /* ignore */ }
    this.binds = {};
    for (const a of ACTIONS) this.binds[a.id] = typeof saved[a.id] === 'string' && saved[a.id] !== 'Escape' ? saved[a.id] : a.key;
    this.rebuildBinds();
  }
  rebuildBinds() {
    this.codeMap = new Map();
    for (const a of ACTIONS) if (this.binds[a.id]) this.codeMap.set(this.binds[a.id], a.id);
    for (const a of ACTIONS) for (const k of a.extra || []) if (!this.codeMap.has(k)) this.codeMap.set(k, a.id);   // fixed extras yield to custom binds
  }
  /** bind `code` to action `id`; a key already used elsewhere swaps over. Returns the action that lost it. */
  setBind(id, code) {
    if (code === 'Escape') return null;
    let swapped = null;
    for (const a of ACTIONS) if (a.id !== id && this.binds[a.id] === code) { this.binds[a.id] = this.binds[id]; swapped = a.id; }
    this.binds[id] = code;
    this.rebuildBinds();
    // only what differs from the defaults is saved, so a later change of a default reaches everyone
    const diff = {};
    for (const a of ACTIONS) if (this.binds[a.id] !== a.key) diff[a.id] = this.binds[a.id];
    try { localStorage.setItem(BINDS_KEY, JSON.stringify(diff)); } catch { /* ignore */ }
    return swapped;
  }
  resetBinds() { try { localStorage.removeItem(BINDS_KEY); } catch { /* ignore */ } this.loadBinds(); }
  keyOf(id) { return keyLabel(this.binds[id]); }
  startCapture(cb, onCancel) {
    this.cancelCapture();
    this.capture = (code) => { clearTimeout(this.captureT); cb(code); };
    this.captureAt = performance.now(); this.onCaptureCancel = onCancel || null;
    this.captureT = setTimeout(() => this.cancelCapture(), 8000);   // the button stops waiting visibly too
  }
  cancelCapture() {
    clearTimeout(this.captureT);
    if (!this.capture) return;
    this.capture = null;
    const f = this.onCaptureCancel; this.onCaptureCancel = null;
    if (f) f();
  }
  held(id) {
    for (const k of this.keys) if (this.codeMap.get(k) === id) return true;
    return false;
  }

  bindKeyboard() {
    // pressing a bound key fires these events (the rest are read as "held" every frame)
    const EVENT = { use: 'usePress' };
    window.addEventListener('keydown', (e) => {
      if (this.capture) {
        // only while the Controls tab is in front, in the menu, and for a few seconds
        const tab = document.querySelector('.tab.on');
        if (!this.inGame && tab && tab.dataset.tab === 'controls' && performance.now() - this.captureAt < 8000) {
          e.preventDefault(); e.stopPropagation(); const cb = this.capture; this.capture = null; cb(e.code); return;
        }
        this.cancelCapture();
      }
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT')) return;
      // in the menus the keyboard belongs to the page: Tab moves focus, Enter / Space press buttons
      if (!this.inGame) { if (e.code === 'Escape') this.emit('escape'); return; }
      if (e.code === 'Escape') { this.emit('escape'); return; }
      const act = this.codeMap.get(e.code);
      if (act || e.code === 'Space' || e.code === 'Tab') e.preventDefault();   // no page scrolling / focus jumps in game
      if (act && !e.repeat) {
        if (act === 'scoreboard') this.emit('scoreboard', true);
        else if (act === 'ptt') this.emit('ptt', true);
        else if (EVENT[act]) this.emit(EVENT[act]);
        else if (!ACTIONS.find((a) => a.id === act).hold) this.emit(act);
      }
      this.keys.add(e.code);
    }, true);
    window.addEventListener('keyup', (e) => {
      const act = this.codeMap.get(e.code);
      if (act === 'scoreboard') { e.preventDefault(); this.emit('scoreboard', false); }
      if (act === 'ptt') this.emit('ptt', false);
      this.keys.delete(e.code);
    });
    window.addEventListener('blur', () => { this.keys.clear(); this.mouseFire = false; });
    this.canvas.addEventListener('mousedown', (e) => {
      if (!this.enabled) return;
      if (!this.locked) { this.requestLock(); return; }
      if (e.button === 0) this.mouseFire = true;
      if (e.button === 2) this.emit('scope');
    });
    window.addEventListener('mouseup', (e) => { if (e.button === 0) this.mouseFire = false; });
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('mousemove', (e) => {
      if (!this.locked || !this.enabled) return;
      // clamp absurd spikes some browsers produce on lock
      const dx = S.clamp(e.movementX, -300, 300), dy = S.clamp(e.movementY, -300, 300);
      this.lookDX += dx * this.sens; this.lookDY += dy * this.sens;
    });
    window.addEventListener('wheel', (e) => { if (this.locked && this.enabled) this.emit(e.deltaY > 0 ? 'nextWeapon' : 'prevWeapon'); }, { passive: true });
    document.addEventListener('pointerlockchange', () => { this.emit('lockchange', this.locked); if (!this.locked) this.mouseFire = false; });
  }

  bindTouch(root) {
    root.classList.add('active');
    const joyZone = root.querySelector('#joyZone');
    const joyBase = root.querySelector('#joyBase');
    const joyKnob = root.querySelector('#joyKnob');
    const lookZone = root.querySelector('#lookZone');
    const R = 60;
    const prevent = (e) => { if (e.cancelable) e.preventDefault(); };

    joyZone.addEventListener('touchstart', (e) => {
      prevent(e);
      if (this.joy.id !== null) return;
      const t = e.changedTouches[0];
      this.joy.id = t.identifier; this.joy.ox = t.clientX; this.joy.oy = t.clientY;
      joyBase.style.left = (t.clientX - 70) + 'px'; joyBase.style.top = (t.clientY - 70) + 'px';
      joyBase.classList.add('on');
      joyKnob.style.transform = 'translate(0px,0px)';
    }, { passive: false });
    const joyMove = (e) => {
      for (const t of e.changedTouches) {
        if (t.identifier !== this.joy.id) continue;
        prevent(e);
        let dx = t.clientX - this.joy.ox, dy = t.clientY - this.joy.oy;
        const l = Math.hypot(dx, dy);
        if (l > R) { dx *= R / l; dy *= R / l; }
        this.joy.x = dx / R; this.joy.y = -dy / R;
        joyKnob.style.transform = `translate(${dx}px,${dy}px)`;
      }
    };
    const joyEnd = (e) => {
      for (const t of e.changedTouches) {
        if (t.identifier !== this.joy.id) continue;
        this.joy.id = null; this.joy.x = 0; this.joy.y = 0;
        joyBase.classList.remove('on');
      }
    };
    joyZone.addEventListener('touchmove', joyMove, { passive: false });
    joyZone.addEventListener('touchend', joyEnd);
    joyZone.addEventListener('touchcancel', joyEnd);

    // Look: any touch in look zone or on the fire button drags the camera
    const lookStart = (e, fire) => {
      prevent(e);
      for (const t of e.changedTouches) this.lookTouches.set(t.identifier, { x: t.clientX, y: t.clientY, fire, x0: t.clientX, y0: t.clientY, t0: performance.now() });
      if (fire) this.touchFire = true;
    };
    const lookMove = (e) => {
      for (const t of e.changedTouches) {
        const lt = this.lookTouches.get(t.identifier);
        if (!lt) continue;
        prevent(e);
        this.lookDX += (t.clientX - lt.x) * 2.2 * this.touchSens;
        this.lookDY += (t.clientY - lt.y) * 2.2 * this.touchSens;
        lt.x = t.clientX; lt.y = t.clientY;
      }
    };
    const lookEnd = (e) => {
      for (const t of e.changedTouches) {
        const lt = this.lookTouches.get(t.identifier);
        if (lt && lt.fire) this.touchFire = [...this.lookTouches.values()].some((o) => o !== lt && o.fire);
        // a short tap on the look area (not a drag): "next" while spectating
        if (lt && !lt.fire && performance.now() - lt.t0 < 300 && Math.hypot(t.clientX - lt.x0, t.clientY - lt.y0) < 12) this.emit('tapLook');
        this.lookTouches.delete(t.identifier);
      }
    };
    lookZone.addEventListener('touchstart', (e) => lookStart(e, false), { passive: false });
    for (const id of ['tFire', 'tFire2']) {
      const el = root.querySelector('#' + id);
      el.addEventListener('touchstart', (e) => { e.stopPropagation(); lookStart(e, true); }, { passive: false });
    }
    window.addEventListener('touchmove', lookMove, { passive: false });
    window.addEventListener('touchend', lookEnd);
    window.addEventListener('touchcancel', lookEnd);

    const hold = (id, key) => {
      const el = root.querySelector('#' + id);
      el.addEventListener('touchstart', (e) => { prevent(e); e.stopPropagation(); this.touchHeld[key] = true; el.classList.add('down'); }, { passive: false });
      const up = (e) => { this.touchHeld[key] = false; el.classList.remove('down'); };
      el.addEventListener('touchend', up); el.addEventListener('touchcancel', up);
    };
    const tap = (id, action, arg) => {
      const el = root.querySelector('#' + id);
      el.addEventListener('touchstart', (e) => {
        prevent(e); e.stopPropagation(); el.classList.add('down');
        this.emit(action, arg);
      }, { passive: false });
      const up = () => { el.classList.remove('down'); if (action === 'scoreboard') this.emit('scoreboard', false); };
      el.addEventListener('touchend', up); el.addEventListener('touchcancel', up);
    };
    hold('tJump', 'jump');
    hold('tUse', 'use');
    root.querySelector('#tUse').addEventListener('touchstart', () => this.emit('usePress'), { passive: true });
    const mic = root.querySelector('#tMic');
    mic.addEventListener('touchstart', (e) => { prevent(e); e.stopPropagation(); mic.classList.add('down'); this.emit('ptt', true); }, { passive: false });
    const micUp = () => { mic.classList.remove('down'); this.emit('ptt', false); };
    mic.addEventListener('touchend', micUp); mic.addEventListener('touchcancel', micUp);
    tap('tReload', 'reload');
    tap('tScope', 'scope');
    tap('tSwitch', 'nextWeapon');
    tap('tNade', 'slot4');
    tap('tDrop', 'dropWeapon');
    tap('tChat', 'chat');
    tap('tBuy', 'buy');
    tap('tScore', 'scoreboard', true);
    tap('tMenu', 'escape');
    const crouchEl = root.querySelector('#tCrouch');
    crouchEl.addEventListener('touchstart', (e) => {
      prevent(e); e.stopPropagation();
      this.crouchToggle = !this.crouchToggle;
      crouchEl.classList.toggle('down', this.crouchToggle);
    }, { passive: false });
  }

  move() {
    if (!this.enabled) return { mx: 0, mz: 0 };
    let mx = 0, mz = 0;
    if (this.held('forward')) mz += 1;
    if (this.held('back')) mz -= 1;
    if (this.held('right')) mx += 1;
    if (this.held('left')) mx -= 1;
    if (this.isTouch && (this.joy.x || this.joy.y)) {
      mx = this.joy.x; mz = this.joy.y;
      const l = Math.hypot(mx, mz);
      if (l < 0.15) { mx = 0; mz = 0; }
    }
    return { mx: Math.round(mx * 100) / 100, mz: Math.round(mz * 100) / 100 };
  }

  buttons() {
    if (!this.enabled) return 0;
    let b = 0;
    if (this.held('jump') || this.touchHeld.jump) b |= BTN.JUMP;
    if (this.held('crouch') || this.crouchToggle) b |= BTN.CROUCH;
    if (this.held('walk')) b |= BTN.WALK;
    if (this.isTouch && this.joy.id !== null && Math.hypot(this.joy.x, this.joy.y) < 0.55) b |= BTN.WALK;
    if (this.held('use') || this.touchHeld.use) b |= BTN.USE;
    return b;
  }

  firing() { return this.enabled && (this.mouseFire || this.touchFire); }

  consumeLook() {
    const r = [this.lookDX, this.lookDY];
    this.lookDX = 0; this.lookDY = 0;
    this.frameDX = r[0]; this.frameDY = r[1];
    return r;
  }
}
