/*
 * First-start tutorial: a private "tutorial" room (server mode: never ends, no rewards, bots walk
 * around without shooting) with a step card that ticks itself off as the player does each thing.
 */
import { savedKey } from './input.js';

const $ = (id) => document.getElementById(id);

export class Tutorial {
  constructor(game, isTouch) {
    this.g = game; this.touch = isTouch;
    this.active = false;
    const k = (id) => (isTouch ? null : savedKey(id));
    const T = isTouch;
    this.steps = [
      { title: 'Yürü', text: T ? 'Sol alttaki joystick ile birkaç adım yürü.' : `Önce oyun ekranına bir kez tıkla (fare oyuna kilitlenir), sonra ${k('forward')} ${k('left')} ${k('back')} ${k('right')} tuşlarıyla birkaç adım yürü.`, check: (s) => s.moved > 6 },
      { title: 'Zıpla ve eğil', text: T ? 'Zıplama ve eğilme butonlarına birer kez bas.' : `${k('jump')} ile zıpla, ${k('crouch')} ile eğil.`, check: (s) => s.jumped && s.crouched },
      { title: 'Etrafına bak', text: T ? 'Ekranın sağ yarısında parmağını kaydırarak etrafına bak.' : 'Fareyi oynatarak etrafına bak.', check: (s) => s.looked > 3 },
      { title: 'Silah al', text: T ? 'Sağ üstteki $ butonuyla marketi aç ve bir tüfek seç (eğitimde bedava).' : `${k('buy')} ile marketi aç ve bir tüfek seç (eğitimde bedava).`, check: (s) => s.rifle },
      { title: 'Ateş et', text: T ? 'Bir bot bul, nişan al ve ateş butonuyla vur. Botlar eğitimde ateş etmez.' : 'Bir bot bul, nişan al ve sol tıkla vur. Botlar eğitimde ateş etmez.', check: (s) => s.hits >= 3 },
      { title: 'Şarjör değiştir', text: T ? 'Şarjör butonuna (↻) bas.' : `${k('reload')} ile şarjör değiştir.`, check: (s) => s.reloaded },
      { title: 'Skor tablosu', text: T ? 'Sağ üstteki ⏸ menüsünden skoru gör.' : `${k('scoreboard')} tuşunu basılı tut: skor tablosu.`, check: (s) => s.board },
      { title: 'Hazırsın!', text: 'Rekabetçi maçta saldıran taraf bombayı A ya da B bölgesine kurar (bölgede E\'yi basılı tut), savunan taraf onu çözer. Her raunt başında paranla silah al; 13 raunt alan kazanır.', final: true }
    ];
  }

  /** start: a private tutorial room with two walking targets */
  async start() {
    const g = this.g;
    this.state = { moved: 0, jumped: false, crouched: false, looked: 0, rifle: false, hits: 0, reloaded: false, board: false };
    this.i = 0; this.active = false;
    this.last = null; this.lastYaw = null;
    const room = 'EGT' + Math.random().toString(36).slice(2, 7).toUpperCase();
    await g.start(room, false, { mode: 'tutorial', bots: 2, difficulty: 'easy' });
    if (!g.inGame) return;
    this.active = true;   // only now: joining resets the game state (which would end the tutorial)
    this.show();
  }

  stop(done) {
    this.active = false;
    $('tutorial').classList.add('hidden');
    if (done) { this.g.settings.tutorialDone = true; this.g.persistSettings(); }
  }

  show() {
    const st = this.steps[this.i];
    $('tutorial').classList.remove('hidden');
    $('tutStep').textContent = st.final ? '✓' : `${this.i + 1}/${this.steps.length - 1}`;
    $('tutTitle').textContent = st.title;
    $('tutText').textContent = st.text;
    $('tutDots').innerHTML = this.steps.slice(0, -1).map((_, j) => `<i class="${j < this.i ? 'on' : j === this.i ? 'cur' : ''}"></i>`).join('');
    $('tutNext').classList.toggle('hidden', !st.final);
    $('tutSkip').textContent = st.final ? 'EĞİTİMDE KAL' : 'GEÇ';
    if (st.final && document.pointerLockElement) document.exitPointerLock();   // the buttons need the cursor
  }

  // ---- events from the game ----
  hit() { if (this.active) this.state.hits++; }
  reload() { if (this.active) this.state.reloaded = true; }
  board() { if (this.active) this.state.board = true; }

  /** every frame while in game */
  update() {
    if (!this.active) return;
    const g = this.g, s = this.state;
    if (!g.inGame) { this.stop(false); return; }
    const me = g.me;
    if (this.last && g.alive) s.moved += Math.hypot(me.x - this.last[0], me.z - this.last[1]);
    this.last = [me.x, me.z];
    if (this.lastYaw != null) s.looked += Math.abs(g.yaw - this.lastYaw);
    this.lastYaw = g.yaw;
    const b = g.input.buttons();
    if (b & window.SHARED.BTN.JUMP) s.jumped = true;
    if (b & window.SHARED.BTN.CROUCH) s.crouched = true;
    const wp = g.you && g.you.wp;
    if (wp && wp[1]) s.rifle = true;
    const st = this.steps[this.i];
    if (!st.final && st.check(s)) {
      this.i++;
      g.sfx.hit(false);
      this.show();
    }
  }
}
