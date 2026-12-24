'use strict';
/*
 * Account store: persistent player profiles (level, XP, Blok Coin, rank, stats,
 * cosmetics inventory, match history, reports).
 *
 *  - If SUPABASE_URL + SUPABASE_SERVICE_KEY are set → Supabase (PostgREST REST API, no SDK).
 *    The service key stays on the server; tables have RLS enabled with no public policies,
 *    so browsers can never read or write them directly.
 *  - Otherwise → local JSON file (data/accounts.json). Fine for local play / LAN.
 *
 * Accounts need no e-mail/password: an account = friend code (public id) + a random secret
 * token generated on the device. Only sha256(token) is stored. The pair (code-token) is the
 * "account key" players can copy to move their profile to another device.
 *
 * All rewards are computed HERE on the server from authoritative match stats — a client can
 * never grant itself XP, coins or skins.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const C = require('../shared/cosmetics.js');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const CODE_RE = /^[A-Z0-9]{6,8}$/;
/** own-property lookup: never resolve ids like "toString" / "__proto__" through Object.prototype */
const own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
const okInt = (v) => Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
/** repair a profile loaded from storage (an older exploit could have written NaN coins / bogus ids) */
function sanitizeProfile(p) {
  p.coins = okInt(p.coins); p.xp = okInt(p.xp);
  p.rank_points = Number.isFinite(p.rank_points) ? Math.round(p.rank_points) : 1000;
  p.inventory = (Array.isArray(p.inventory) ? p.inventory : []).filter((id) => typeof id === 'string' &&
    (own(C.SKINS, id) || (id.startsWith('agent:') && own(C.AGENTS, id.slice(6)))));
  const eq = p.equipped && typeof p.equipped === 'object' ? p.equipped : {};
  p.equipped = {};
  for (const k of Object.keys(eq)) if (typeof eq[k] === 'string') p.equipped[k] = eq[k];
  return p;
}
const TOKEN_RE = /^[A-Za-z0-9]{16,64}$/;

function emptyStats() {
  return { matches: 0, wins: 0, losses: 0, kills: 0, deaths: 0, assists: 0, hs: 0, mvps: 0, dmg: 0, ranked: 0, abandons: 0, bestKills: 0 };
}

function newProfile(code, tokenHash, name) {
  return {
    id: code, token_hash: tokenHash, name: name || 'Oyuncu', xp: 0, level: 1, coins: C.COINS.NEW_ACCOUNT, premium: false,
    rank_points: 1000, stats: emptyStats(), inventory: [], equipped: {}, created_at: new Date().toISOString()
  };
}

/** what we send to the owning client (never the token hash) */
function publicView(p) {
  const lv = C.levelFromXp(p.xp);
  const rank = C.rankOf(p.rank_points);
  return {
    id: p.id, name: p.name, xp: p.xp, level: lv.level, into: lv.into, need: lv.need, coins: p.coins,
    rank_points: p.rank_points, rank: { id: rank.id, name: rank.name, icon: rank.icon, color: rank.color },
    stats: p.stats, inventory: p.inventory, equipped: p.equipped, created_at: p.created_at
  };
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------
const DELETED = '__silindi__';   // ban reason marking a deleted account's code as retired

class SupabaseBackend {
  constructor(url, key) {
    this.base = url.replace(/\/$/, '') + '/rest/v1';
    // New-style keys (sb_secret_…) are not JWTs: send them only as `apikey`.
    // Legacy service_role keys (JWT) also go in the Authorization header.
    this.headers = key.startsWith('sb_') ? { apikey: key, 'Content-Type': 'application/json' }
      : { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    this.name = 'supabase';
  }
  async req(method, p, body, extra) {
    const res = await fetch(this.base + p, { method, headers: Object.assign({}, this.headers, extra || {}), body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000) });   // a hung database must not hang every login
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      const err = new Error(`supabase ${method} ${p.split('?')[0]} → ${res.status} ${t.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const txt = await res.text();
    return txt ? JSON.parse(txt) : null;
  }
  async load(code) {
    const rows = await this.req('GET', `/players?id=eq.${encodeURIComponent(code)}&select=*`);
    return rows && rows[0] ? rows[0] : null;
  }
  row(p) {
    return {
      id: p.id, token_hash: p.token_hash, name: p.name, xp: p.xp, level: C.levelFromXp(p.xp).level, coins: p.coins,
      premium: !!p.premium, rank_points: p.rank_points, stats: p.stats, inventory: p.inventory, equipped: p.equipped,
      updated_at: new Date().toISOString()
    };
  }
  /** brand-new account: plain INSERT, so a load that wrongly came back empty can never overwrite a real row */
  async create(p) {
    try { await this.req('POST', '/players', this.row(p), { Prefer: 'return=minimal' }); }
    catch (e) { if (e.status === 409) { const x = new Error('exists'); x.exists = true; throw x; } throw e; }
  }
  async save(p) {
    const row = {
      id: p.id, token_hash: p.token_hash, name: p.name, xp: p.xp, level: C.levelFromXp(p.xp).level, coins: p.coins,
      premium: !!p.premium, rank_points: p.rank_points, stats: p.stats, inventory: p.inventory, equipped: p.equipped,
      updated_at: new Date().toISOString()
    };
    await this.req('POST', '/players?on_conflict=id', row, { Prefer: 'resolution=merge-duplicates,return=minimal' });
  }
  async addMatch(code, data) { await this.req('POST', '/matches', { player_id: code, data }, { Prefer: 'return=minimal' }); }
  async history(code, n) {
    const rows = await this.req('GET', `/matches?player_id=eq.${encodeURIComponent(code)}&select=data,created_at&order=created_at.desc&limit=${n}`);
    return (rows || []).map((r) => Object.assign({ at: r.created_at }, r.data));
  }
  async addReport(r) { await this.req('POST', '/reports', r, { Prefer: 'return=minimal' }); }
  async listReports(n) { return (await this.req('GET', `/reports?select=*&order=created_at.desc&limit=${n | 0}`)) || []; }
  async listBans() { return (await this.req('GET', '/bans?select=*')) || []; }
  async addBan(b) { await this.req('POST', '/bans?on_conflict=player_id', b, { Prefer: 'resolution=merge-duplicates,return=minimal' }); }
  async removeBan(code) { await this.req('DELETE', `/bans?player_id=eq.${encodeURIComponent(code)}`); }
  async remove(code) {
    await this.req('DELETE', `/matches?player_id=eq.${encodeURIComponent(code)}`);
    await this.req('DELETE', `/players?id=eq.${encodeURIComponent(code)}`);
  }
}

class FileBackend {
  constructor(file) {
    this.file = file;
    this.name = 'file';
    this.db = { players: {}, matches: {}, reports: [], bans: {} };
    try { this.db = Object.assign(this.db, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* new file */ }
    this.timer = null;
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flushNow(), 500);
  }
  /** write now (also on shutdown: the 500 ms debounce used to lose the last changes) */
  flushNow() {
    clearTimeout(this.timer); this.timer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.db));
      fs.renameSync(tmp, this.file);
    } catch (e) { console.warn('[store] yazılamadı:', e.message); }
  }
  async load(code) { const p = this.db.players[code]; return p ? JSON.parse(JSON.stringify(p)) : null; }
  async create(p) { if (this.db.players[p.id]) { const x = new Error('exists'); x.exists = true; throw x; } return this.save(p); }
  async save(p) { this.db.players[p.id] = JSON.parse(JSON.stringify(p)); this.flush(); }
  async addMatch(code, data) {
    const list = this.db.matches[code] || (this.db.matches[code] = []);
    list.unshift(Object.assign({ at: new Date().toISOString() }, data));
    if (list.length > 30) list.length = 30;
    this.flush();
  }
  async history(code, n) { return (this.db.matches[code] || []).slice(0, n); }
  async addReport(r) { this.db.reports.push(Object.assign({ created_at: new Date().toISOString() }, r)); if (this.db.reports.length > 2000) this.db.reports.shift(); this.flush(); }
  async listReports(n) { return this.db.reports.slice(-n).reverse(); }
  async listBans() { return Object.values(this.db.bans || {}); }
  async addBan(b) { (this.db.bans || (this.db.bans = {}))[b.player_id] = Object.assign({ created_at: new Date().toISOString() }, b); this.flush(); }
  async removeBan(code) { if (this.db.bans) delete this.db.bans[code]; this.flush(); }
  async remove(code) { delete this.db.players[code]; delete this.db.matches[code]; this.flush(); }
}

// ---------------------------------------------------------------------------
// Store (cache + debounced writes in front of a backend)
// ---------------------------------------------------------------------------
function isServiceKey(key) {
  if (key.startsWith('sb_')) return key.startsWith('sb_secret_');
  try { const pl = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()); return pl.role === 'service_role'; }
  catch { return true; }   // unknown format: let the self test decide
}

class Store {
  constructor(opts) {
    opts = opts || {};
    let url = opts.url !== undefined ? opts.url : process.env.SUPABASE_URL;
    let key = opts.key !== undefined ? opts.key : (process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY);
    url = (url || '').trim(); key = (key || '').trim();
    this.problem = '';
    // a masked key copied from the dashboard ("sb_secret_abc…••••") can never work: say so loudly
    if (key && !/^[\x21-\x7e]+$/.test(key)) {
      this.problem = 'SUPABASE_SERVICE_KEY geçersiz: gizlenmiş (•••) ya da hatalı karakterli anahtar kopyalanmış. Supabase\'te göz simgesiyle anahtarı GÖSTER, sonra kopyala.';
      console.error('[store] ' + this.problem);
    }
    if (key && !this.problem && !isServiceKey(key)) {
      this.problem = 'SUPABASE_SERVICE_KEY yanlış türde: publishable/anon anahtar girilmiş. Supabase → Settings → API Keys → Secret keys (sb_secret_…) anahtarını kullan.';
      console.error('[store] ' + this.problem);
    }
    if (url && key && !this.problem) this.backend = new SupabaseBackend(url, key);
    else this.backend = new FileBackend(opts.file || path.join(__dirname, '..', 'data', 'accounts.json'));
    this.cache = new Map();     // code -> profile
    this.dirty = new Set();
    this.loading = new Map();   // code -> promise (dedupe concurrent loads)
    this.pins = new Map();      // code -> number of connected sockets using it (never evicted)
    this.saveTimer = setInterval(() => this.flushDirty(), opts.flushMs || 4000);
    if (this.saveTimer.unref) this.saveTimer.unref();
    console.log('[store] hesap deposu:', this.backend.name === 'supabase' ? 'Supabase' : 'yerel dosya (' + (this.problem ? 'anahtar geçersiz' : 'SUPABASE_URL / SUPABASE_SERVICE_KEY ayarlı değil') + ')');
    if (this.backend.name === 'supabase') this.selfTest();
    this.bans = new Map();      // code -> { reason, until }
    this.loadBans();
  }

  // ---- bans (admin page) ----
  async loadBans() {
    try { for (const b of await this.backend.listBans()) this.bans.set(b.player_id, { reason: b.reason || '', until: b.until || null }); }
    catch (e) { console.warn('[store] ban listesi okunamadı', e.message); }
  }
  /** null, or { reason, until } while the account is banned */
  banOf(code) {
    const b = code && this.bans.get(code);
    if (!b) return null;
    if (b.until && Date.parse(b.until) < Date.now()) { this.bans.delete(code); return null; }
    return b;
  }
  async ban(code, reason, days) {
    const until = days > 0 ? new Date(Date.now() + days * 86400e3).toISOString() : null;
    const row = { player_id: String(code).slice(0, 16), reason: String(reason || '').slice(0, 120), until };
    await this.backend.addBan(row);
    this.bans.set(row.player_id, { reason: row.reason, until });
    return row;
  }
  /** real bans only (not retired codes of deleted accounts) */
  listBans() { return [...this.bans.entries()].filter(([, b]) => b.reason !== DELETED).map(([code, b]) => ({ code, ...b })); }
  async unban(code) { await this.backend.removeBan(code); this.bans.delete(code); }
  async listReports(n) { try { return await this.backend.listReports(Math.min(300, n || 100)); } catch (e) { console.warn('[store] raporlar okunamadı', e.message); return []; } }

  /** one cheap request at startup so a wrong key shows up in the logs immediately */
  async selfTest() {
    this.lastDbCheck = Date.now();
    try { await this.backend.req('GET', '/players?select=id&limit=1'); console.log('[store] Supabase bağlantısı OK'); this.dbOk = true; }
    catch (e) { this.problem = 'Supabase bağlantı testi başarısız: ' + e.message; console.error('[store] ' + this.problem); this.dbOk = false; }
  }

  async get(code) {
    if (this.cache.has(code)) return this.cache.get(code);
    if (this.loading.has(code)) return this.loading.get(code);
    // codes that do not exist are remembered for a minute: random codes must not each cost a DB request
    this.missing = this.missing || new Map();
    const miss = this.missing.get(code);
    if (miss && Date.now() - miss < 60000) return null;
    const pr = this.backend.load(code).then((p) => {
      if (!p) { if (this.missing.size > 50000) this.missing.clear(); this.missing.set(code, Date.now()); }
      if (p) {
        p.stats = Object.assign(emptyStats(), p.stats || {});
        sanitizeProfile(p);
        this.cache.set(code, p);
      }
      this.loading.delete(code);
      return p;
    }, (e) => { this.loading.delete(code); throw e; });
    this.loading.set(code, pr);
    return pr;
  }
  touch(p) { this.dirty.add(p.id); }
  async flushDirty() {
    const ids = [...this.dirty];
    this.dirty.clear();
    for (const id of ids) {
      const p = this.cache.get(id);
      if (!p) continue;
      try { await this.backend.save(p); }
      catch (e) { console.warn('[store] kayıt hatası', id, e.message); this.dirty.add(id); }
    }
    // keep the cache bounded
    if (this.cache.size > 5000) {
      let n = 0;
      for (const id of this.cache.keys()) {
        if (n >= 1000) break;
        if (this.dirty.has(id) || this.pins.get(id)) continue;   // online players keep their profile
        this.cache.delete(id); n++;
      }
    }
  }

  /** Log in or create. Returns {ok, profile} or {ok:false, err} */
  async auth(code, token, name, canCreate) {
    code = (typeof code === 'string' ? code : '').toUpperCase();
    token = (typeof token === 'string' ? token : '');
    if (!CODE_RE.test(code) || !TOKEN_RE.test(token)) return { ok: false, err: 'bad' };
    // a deleted account's code stays retired (else anyone could re-open it and pose as that player)
    const b0 = this.banOf(code);
    if (b0 && b0.reason === DELETED) return { ok: false, err: 'auth' };
    let p;
    try { p = await this.get(code); }
    catch (e) { console.warn('[store] auth yüklenemedi', e.message); return { ok: false, err: 'db' }; }
    const h = sha(token);
    // two logins for a brand-new code can race (lobby + game socket): the first one creates it
    if (!p && this.cache.has(code)) p = this.cache.get(code);
    if (!p) {
      if (canCreate && !canCreate()) return { ok: false, err: 'limit' };
      p = newProfile(code, h, name);
      this.cache.set(code, p);
      if (this.missing) this.missing.delete(code);
      try { await (this.backend.create ? this.backend.create(p) : this.backend.save(p)); }
      catch (e) {
        if (e.exists) {   // the row exists after all (the load raced or lied): never overwrite it
          this.cache.delete(code);
          return { ok: false, err: 'auth' };
        }
        console.warn('[store] yeni hesap kaydedilemedi', e.message); this.touch(p);
      }
      return { ok: true, profile: publicView(p), created: true };
    }
    if (p.token_hash !== h) return { ok: false, err: 'auth' };
    // banned: no login at all (store, friends, parties and matches all go through here)
    const ban = this.banOf(code);
    if (ban) return { ok: false, err: 'banned', ban };
    if (name && name !== p.name) { p.name = name; this.touch(p); }
    return { ok: true, profile: publicView(p) };
  }

  pin(code) { if (code) this.pins.set(code, (this.pins.get(code) || 0) + 1); }
  unpin(code) { if (!code) return; const n = (this.pins.get(code) || 0) - 1; if (n > 0) this.pins.set(code, n); else this.pins.delete(code); }

  /** Synchronous lookup for already-authenticated accounts */
  cached(code) { return this.cache.get(code) || null; }
  view(code) { const p = this.cache.get(code); return p ? publicView(p) : null; }

  buySkin(code, skinId) {
    const p = this.cache.get(code);
    if (!p) return { ok: false, err: 'Giriş yapılmamış' };
    const sk = own(C.SKINS, skinId) ? C.SKINS[skinId] : null;
    if (!sk || !Number.isInteger(sk.price) || sk.price < 0) return { ok: false, err: 'Bilinmeyen kaplama' };
    if (p.inventory.includes(skinId)) return { ok: false, err: 'Bu kaplama zaten sende' };
    if (!(Number.isFinite(p.coins) && p.coins >= sk.price)) return { ok: false, err: 'Yetersiz Blok Coin' };
    p.coins -= sk.price;
    p.inventory.push(skinId);
    this.touch(p);
    return { ok: true, profile: publicView(p) };
  }
  buyAgent(code, agentId) {
    const p = this.cache.get(code);
    if (!p) return { ok: false, err: 'Giriş yapılmamış' };
    const ag = own(C.AGENTS, agentId) ? C.AGENTS[agentId] : null;
    if (!ag || !Number.isInteger(ag.price) || ag.price < 0) return { ok: false, err: 'Bilinmeyen ajan rozeti' };
    const key = 'agent:' + agentId;
    if (agentId === 'default' || p.inventory.includes(key)) return { ok: false, err: 'Zaten sende' };
    if (!(Number.isFinite(p.coins) && p.coins >= ag.price)) return { ok: false, err: 'Yetersiz Blok Coin' };
    p.coins -= ag.price;
    p.inventory.push(key);
    this.touch(p);
    return { ok: true, profile: publicView(p) };
  }
  /** weaponId = a skinnable weapon id or 'agent'; itemId = skin/agent id or '' to unequip */
  equip(code, weaponId, itemId, WEAPONS) {
    const p = this.cache.get(code);
    if (!p) return { ok: false, err: 'Giriş yapılmamış' };
    if (weaponId === 'agent') {
      if (itemId && itemId !== 'default' && (!own(C.AGENTS, itemId) || !p.inventory.includes('agent:' + itemId))) return { ok: false, err: 'Bu rozet sende yok' };
      if (!itemId || itemId === 'default') delete p.equipped.agent; else p.equipped.agent = itemId;
    } else {
      if (!own(WEAPONS, weaponId) || WEAPONS[weaponId].grenade) return { ok: false, err: 'Geçersiz silah' };
      if (itemId && (!own(C.SKINS, itemId) || !p.inventory.includes(itemId))) return { ok: false, err: 'Bu kaplama sende yok' };
      if (itemId && C.SKINS[itemId].weapon !== weaponId) return { ok: false, err: 'Bu kaplama başka bir silaha ait' };
      if (!itemId) delete p.equipped[weaponId]; else p.equipped[weaponId] = itemId;
    }
    this.touch(p);
    return { ok: true, profile: publicView(p) };
  }

  /**
   * Apply the result of one match. m = {result:'win'|'loss'|'draw'|'abandon', mode, ranked, map,
   *   kills, deaths, assists, hs, mvps, dmg, roundsWon, score:[my,their]}
   */
  recordMatch(code, m) {
    if (this.histCache) this.histCache.delete(code);
    const p = this.cache.get(code);
    if (!p) return null;
    const X = C.XP, K = C.COINS;
    let xp = X.PLAYED + m.kills * X.KILL + m.hs * X.HEADSHOT + m.assists * X.ASSIST + m.mvps * X.MVP + (m.roundsWon || 0) * X.ROUND_WIN;
    if (m.result === 'win') xp += X.MATCH_WIN;
    if (m.result === 'abandon') xp = Math.round(xp * X.ABANDON_MUL);
    // no human on the other side (bots only): a quarter, and no win bonus — a script with an aimbot
    // against one easy bot was the fastest way to farm
    if (m.vsBots) xp = (xp - (m.result === 'win' ? X.MATCH_WIN : 0)) * 0.25;
    xp = Math.max(0, Math.round(xp));
    let coins = m.result === 'abandon' ? 0 : Math.min(K.MAX_PER_MATCH, K.BASE + m.kills * K.PER_KILL + (m.result === 'win' && !m.vsBots ? K.WIN : 0));
    if (m.vsBots) coins = Math.round(coins * 0.25);
    const before = C.levelFromXp(p.xp).level;
    p.xp += xp;
    const after = C.levelFromXp(p.xp).level;
    const levelUps = Math.max(0, after - before);
    coins = Math.min(K.MAX_PER_MATCH, coins + levelUps * K.LEVEL_UP);   // the level-up bonus counts in the cap
    p.coins += coins;
    let rankDelta = 0;
    const rankBefore = C.rankOf(p.rank_points).id;
    if (m.ranked) {
      rankDelta = C.rankDelta(m.result, m.kills, m.deaths, m.mvps);
      if (m.vsBots && rankDelta > 0) rankDelta = Math.round(rankDelta * 0.25);
      p.rank_points = Math.max(0, p.rank_points + rankDelta);
      p.stats.ranked++;
    }
    const s = p.stats;
    s.matches++;
    if (m.result === 'win') s.wins++; else if (m.result === 'loss') s.losses++; else if (m.result === 'abandon') s.abandons++;
    s.kills += m.kills; s.deaths += m.deaths; s.assists += m.assists; s.hs += m.hs; s.mvps += m.mvps; s.dmg += m.dmg;
    s.bestKills = Math.max(s.bestKills, m.kills);
    this.touch(p);
    const entry = { r: m.result, mode: m.mode, map: m.map, k: m.kills, d: m.deaths, a: m.assists, hs: m.hs, sc: m.score, xp, coins, rk: rankDelta };
    this.backend.addMatch(code, entry).catch((e) => console.warn('[store] maç geçmişi yazılamadı', e.message));
    return {
      xp, coins, levelUps, level: after, rankDelta, rankUp: C.rankOf(p.rank_points).id !== rankBefore ? C.rankOf(p.rank_points).name : null,
      profile: publicView(p), entry
    };
  }

  async history(code, n) {
    n = Math.min(20, n || 10);
    // short cache: the profile screen asks often and every ask was a DB request (dropped on a new match)
    this.histCache = this.histCache || new Map();
    const c = this.histCache.get(code);
    if (c && Date.now() - c.t < 15000 && c.n >= n) return c.list.slice(0, n);
    try {
      const list = await this.backend.history(code, n);
      if (this.histCache.size > 5000) this.histCache.clear();
      this.histCache.set(code, { t: Date.now(), n, list });
      return list;
    }
    catch (e) { console.warn('[store] geçmiş okunamadı', e.message); return []; }
  }

  /** automatic cheat suspicion: kept in memory for the admin page and written as a report */
  flag(f) {
    this.flags = this.flags || [];
    this.flags.unshift(Object.assign({ at: new Date().toISOString() }, f));
    if (this.flags.length > 300) this.flags.length = 300;
    console.warn('[anticheat] şüpheli:', f.name, f.code || '(misafir)', f.why);
    return this.report({ reporter: 'sistem', target: f.code || '', targetName: f.name, reason: 'Otomatik: ' + f.why, room: f.room });
  }

  report(r) {
    const row = {
      reporter: String(r.reporter || '').slice(0, 64), target: String(r.target || '').slice(0, 16), target_name: String(r.targetName || '').slice(0, 24),
      reason: String(r.reason || '').slice(0, 120), room: String(r.room || '').slice(0, 12)
    };
    return this.backend.addReport(row).catch((e) => console.warn('[store] şikayet yazılamadı', e.message));
  }

  /** Store requirement (Google Play / App Store): players can delete their account in-app. */
  async deleteAccount(code, token) {
    const p = await this.get(code).catch(() => null);
    if (!p || p.token_hash !== sha(token)) return { ok: false, err: 'Yetkisiz' };
    this.cache.delete(code); this.dirty.delete(code);
    try { await this.backend.remove(code); } catch { return { ok: false, err: 'Silinemedi, tekrar dene' }; }
    try { await this.ban(code, DELETED, 0); } catch (e) { console.warn('[store] silinen kod işaretlenemedi', e.message); }
    if (this.histCache) this.histCache.delete(code);
    return { ok: true };
  }

  /**
   * Hook for real-money coin packs once store billing is live: call ONLY after the purchase
   * receipt has been validated server-side with Google Play / App Store.
   */
  grantCoins(code, amount, reason) {
    const p = this.cache.get(code);
    // ready for coin packs: only sane whole amounts, and each purchase id credited once
    if (!p || !Number.isSafeInteger(amount) || amount <= 0 || amount > 50000) return false;
    if (reason) {
      this.granted = this.granted || new Set();
      if (this.granted.has(reason)) return false;
      this.granted.add(reason);
    }
    p.coins = okInt(p.coins) + amount;
    this.touch(p);
    console.log('[store] coin verildi', code, amount, reason || '');
    return true;
  }

  async close() { clearInterval(this.saveTimer); await this.flushDirty(); if (this.backend.flushNow) this.backend.flushNow(); }
}

module.exports = { Store, publicView, sha };
