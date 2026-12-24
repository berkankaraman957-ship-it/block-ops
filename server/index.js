'use strict';
/*
 * BLOCK OPS: TACTICAL DRIFT — game server entry
 * HTTP static hosting (no framework needed) + Socket.io realtime layer + room/lobby management.
 *
 *   PORT=3000 node server/index.js
 *   CORS_ORIGIN="https://other-site.example"   (extra sites allowed to connect; this site and the
 *                                              mobile apps are always allowed)
 */
const http = require('http');
const crypto = require('crypto');
/** socket input → string: only real strings / numbers (an object like {toString: 1} made String() throw) */
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const { filter: profanity } = require('./profanity');
const fs = require('fs');
const path = require('path');
const Room = require('./Room');
const S = require('../shared/shared.js');
const { Store } = require('./store');

const PORT = parseInt(process.env.PORT || '3000', 10);
const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');
const MAX_ROOMS = parseInt(process.env.MAX_ROOMS || '200', 10);
if (process.env.BLOCKOPS_FAST === '1') {
  // Test mode: shorter phases so automated tests can run whole matches quickly.
  Object.assign(S.CONFIG.ROUND, { WARMUP: 2, FREEZE: 1, POST: 1, GAMEOVER: 2, LIVE: 60 });
}
const store = new Store();
// Which web pages may open a game connection — see server/origin.js
const originAllowed = require('./origin').makeOriginCheck(process.env.CORS_ORIGIN);

// ---------------------------------------------------------------------------
// Socket.io (production) — falls back to a tiny ws-based shim ONLY when
// BLOCKOPS_DEV_SHIM=1 is set (offline CI / sandbox testing).
// ---------------------------------------------------------------------------
let createIO, clientBundlePath;
// socket.io's package "exports" map blocks deep require() paths, so locate client-dist
// relative to the package's main entry (…/socket.io/dist/index.js → …/socket.io/client-dist).
function socketIoClientBundle() {
  const main = require.resolve('socket.io');
  let dir = path.dirname(main);
  for (let i = 0; i < 4; i++) {
    const f = path.join(dir, 'client-dist', 'socket.io.min.js');
    if (fs.existsSync(f)) return f;
    dir = path.dirname(dir);
  }
  throw new Error('socket.io client bundle not found');
}
try {
  const { Server } = require('socket.io');
  createIO = (server) => new Server(server, {
    cors: { origin: (origin, cb) => cb(null, true), methods: ['GET', 'POST'] },   // real check in allowRequest
    allowRequest: (req, cb) => cb(null, originAllowed(req.headers.origin, req.headers.host)),
    transports: ['websocket', 'polling'],
    pingInterval: 5000,
    pingTimeout: 10000,
    perMessageDeflate: false,
    maxHttpBufferSize: 64 * 1024
  });
  clientBundlePath = socketIoClientBundle();
} catch (e) {
  if (process.env.BLOCKOPS_DEV_SHIM !== '1') {
    console.error('socket.io yüklenemedi. Önce "npm install" çalıştırın.', e.message);
    process.exit(1);
  }
  const shim = require('../scripts/devshim/shim-server.js');
  createIO = (server) => shim.createServer(server);
  clientBundlePath = path.join(ROOT, 'scripts', 'devshim', 'shim-client.js');
  console.warn('[dev] Socket.io DEV SHIM kullanılıyor (sadece test amaçlı).');
}

// ---------------------------------------------------------------------------
// Build id: hash of every client file. Clients poll /version and show an
// "update available" button as soon as a new deploy is live.
// ---------------------------------------------------------------------------
function hashDir(dir, h) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) hashDir(f, h);
    else { h.update(e.name); h.update(fs.readFileSync(f)); }
  }
  return h;
}
const BUILD_ID = hashDir(SHARED_DIR, hashDir(PUBLIC_DIR, crypto.createHash('sha1'))).digest('hex').slice(0, 12);
const BUILD_TIME = new Date().toISOString();

// ---------------------------------------------------------------------------
// Static file server
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8'
};

// Hardening headers for every page / file we serve.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "media-src 'self' data: blob:; connect-src 'self' https: wss: ws:; worker-src 'self'; object-src 'none'; base-uri 'self'; " +
  "frame-ancestors 'none'; form-action 'self'";
function secHeaders(req, h) {
  h['X-Content-Type-Options'] = 'nosniff';
  h['Referrer-Policy'] = 'no-referrer';
  h['X-Frame-Options'] = 'DENY';
  h['Content-Security-Policy'] = CSP;
  if (req && req.headers['x-forwarded-proto'] === 'https') h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}

function sendFile(res, file, cache, req) {
  // fs.stat THROWS (instead of calling back) for paths containing NUL: that used to kill the whole server
  if (typeof file !== 'string' || file.includes('\0')) { res.writeHead(400); res.end(); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, secHeaders(req, { 'Content-Type': 'text/plain' })); res.end('404'); return; }
    // Always revalidate (ETag): updates reach players immediately, unchanged files cost a tiny 304.
    const etag = '"' + BUILD_ID + '-' + st.size.toString(36) + '-' + Math.floor(st.mtimeMs).toString(36) + '"';
    if (req && req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }); res.end(); return; }
    res.writeHead(200, secHeaders(req, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      ETag: etag
    }));
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
}

function safeJoin(base, reqPath) {
  const p = path.normalize(path.join(base, reqPath));
  return p === base || p.startsWith(base + path.sep) ? p : null;
}

const server = http.createServer((req, res) => {
  // one bad request must never take every match down with it
  try { handleHttp(req, res); }
  catch (e) {
    console.error('[http] istek hatası', e && e.message);
    try { if (!res.headersSent) res.writeHead(500); res.end(); } catch { /* ignore */ }
  }
});
function handleHttp(req, res) {
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); res.end(); return; }
  if (url.includes('\0')) { res.writeHead(400); res.end(); return; }
  if (url === '/health') {
    // public: only coarse status, never the database error text (that goes to the logs)
    const dbOk = store.backend.name === 'supabase' ? store.dbOk !== false : (store.problem ? false : undefined);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, version: S.CONFIG.VERSION, db: store.backend.name, dbOk, rooms: rooms.size, players: [...rooms.values()].reduce((a, r) => a + r.humanCount(), 0) }));
    return;
  }
  if (url === '/version') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ build: BUILD_ID, version: S.CONFIG.VERSION, time: BUILD_TIME }));
    return;
  }
  if (url === '/favicon.ico') return sendFile(res, path.join(PUBLIC_DIR, 'icons', 'icon-48.png'), true, req);
  if (url === '/vendor/socket.io.min.js') return sendFile(res, clientBundlePath, true, req);
  if (url.startsWith('/shared/')) {
    const f = safeJoin(SHARED_DIR, url.slice('/shared/'.length));
    return f ? sendFile(res, f, false, req) : (res.writeHead(403), res.end());
  }
  if (url === '/' || url === '') url = '/index.html';
  const f = safeJoin(PUBLIC_DIR, url);
  if (!f) { res.writeHead(403); res.end(); return; }
  sendFile(res, f, !url.endsWith('.html'), req);
}

// ---------------------------------------------------------------------------
// Lobby / rooms
// ---------------------------------------------------------------------------
const io = createIO(server);
const rooms = new Map();

function cleanRoomCode(code) {
  return str(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}
const { nameOrEmpty, INVISIBLE_RE, IGNORABLE_RE } = require('./names');
function cleanName(name) { return nameOrEmpty(name) || 'Oyuncu' + Math.floor(Math.random() * 900 + 100); }
function newRoomCode() {
  let c;
  do { c = Math.random().toString(36).slice(2, 7).toUpperCase(); } while (rooms.has(c));
  return c;
}
function roomOpts(data) {
  const mode = S.MODES[data.mode] ? data.mode : 'comp';
  return {
    map: S.MAPS[data.map] ? data.map : S.MAP_ORDER[Math.floor(Math.random() * S.MAP_ORDER.length)],
    // ranked always uses the hardest bots
    difficulty: mode === 'ranked' ? 'hard' : (S.DIFFICULTY[data.difficulty] ? data.difficulty : 'medium'),
    mode, store
  };
}
// ---- per-network limits (one script must not be able to fill the server)
const MAX_CONN_PER_IP = +process.env.MAX_CONN_PER_IP || 12;
const MAX_ROOMS_PER_IP = +process.env.MAX_ROOMS_PER_IP || 3;
const connPerIp = new Map();
// Behind a proxy (Render → Cloudflare in front) the client address comes from X-Forwarded-For, read
// from the end past our trusted proxies (server/clientip.js). TRUST_PROXY=0 ignores the header
// (direct exposure / local play — there the header would be the client's own invention).
const { clientIp, trusted: trustedIp } = require('./clientip');
const BEHIND_PROXY = process.env.TRUST_PROXY != null ? process.env.TRUST_PROXY === '1' : !!process.env.RENDER;
let xffSeen = 0;
function ipOf(socketOrReq) {
  const h = (socketOrReq.handshake || socketOrReq).headers || {};
  const direct = (socketOrReq.handshake ? socketOrReq.handshake.address : (socketOrReq.socket && socketOrReq.socket.remoteAddress)) || '?';
  if (!BEHIND_PROXY) return direct;
  const xff = h['x-forwarded-for'];
  if (xffSeen < 3 && xff) {   // shape only, never addresses
    xffSeen++;
    const chain = String(xff).split(',').map((x) => x.trim());
    console.log('[net] x-forwarded-for entries:', chain.length, '· trusted proxies:', chain.filter((x) => trustedIp(x)).length);
  }
  return clientIp(direct, xff);
}
// new accounts per network: 6 per 10 minutes (sockets are free, so a per-socket limit meant nothing)
const newAcctByIp = new Map();
function accountCreator(ip) {
  return () => {
    const now = Date.now();
    const e = newAcctByIp.get(ip) || { n: 0, t: now };
    if (now - e.t > 600000) { e.n = 0; e.t = now; }
    if (e.n >= 6) return false;
    e.n++; newAcctByIp.set(ip, e);
    if (newAcctByIp.size > 20000) newAcctByIp.clear();
    return true;
  };
}
const REPORT_SALT = process.env.BLOCK_SALT || process.env.SUPABASE_SERVICE_KEY || crypto.randomBytes(16).toString('hex');
// reports survive reconnects: (reporter, target) once a day, 10 per network per 10 minutes
const reportedRecently = new Map();
const reportsByIp = new Map();
function roomsOwnedBy(ip) { let n = 0; for (const r of rooms.values()) if (r.ownerIp === ip) n++; return n; }

function getRoom(code, data, ip) {
  if (code && rooms.has(code)) return rooms.get(code);
  if (rooms.size >= MAX_ROOMS) return null;
  // private rooms may use at most 60 % of the server, so public matchmaking always has room
  if (code && [...rooms.values()].filter((r) => r.isPrivate).length >= Math.floor(MAX_ROOMS * 0.6)) return null;
  if (ip && roomsOwnedBy(ip) >= MAX_ROOMS_PER_IP) return 'limit';
  const id = code || newRoomCode();
  const room = new Room(io, id, (r) => {
    // destroy shortly after last human leaves (allows quick reconnects)
    // (kept a little longer while a dropped player may still come back)
    const check = () => {
      if (r.humanCount() !== 0 || rooms.get(r.id) !== r) return;
      if (r.leavers && r.leavers.size) { setTimeout(check, 5000); return; }
      r.destroy(); rooms.delete(r.id); console.log('[room] closed', r.id);
    };
    setTimeout(check, 15000);
  }, roomOpts(data || {}));
  room.ownerIp = ip || null;
  room.createdFresh = true;
  rooms.set(id, room);
  console.log('[room] created', id, room.mode.id, room.mapId, room.diff.id);
  return room;
}
function quickMatchRoom(data, ip) {
  let best = null;
  for (const r of rooms.values()) {
    const humans = r.humanCount() + (r.leavers ? r.leavers.size : 0);   // a dropped player's seat is still theirs
    if (r.isPrivate || humans >= r.perTeam * 2 || r.phase === 'gameover') continue;
    if (r.mode.ranked && r.matchRunning()) continue;   // nobody drops into a ranked match half way
    if (r.mode.id !== (S.MODES[data.mode] ? data.mode : 'comp')) continue;
    if (r.mode.id !== 'ranked' && data.difficulty && r.diff.id !== data.difficulty) continue;
    if (!best || humans > best.humanCount()) best = r;
  }
  return best || getRoom(null, data, ip);
}

// Simple per-socket rate limiter
function limiter(max, perMs) {
  let count = 0, start = Date.now();
  return () => {
    const now = Date.now();
    if (now - start > perMs) { start = now; count = 0; }
    return ++count <= max;
  };
}

// ---------------------------------------------------------------------------
// Friends & presence. No database needed: every device has a permanent friend code
// (generated client-side, stored in localStorage). The server only knows who is online
// right now (lobby sockets) and which room they're playing in.
// ---------------------------------------------------------------------------
const presence = new Map();   // code -> { sid, name, room, since }
// Parties: a leader + friends who follow the leader into matches automatically
const parties = new Map();    // partyId -> { id, leader, members: Set<code> }
const partyOf = new Map();    // code -> partyId
const partyInvites = new Map(); // partyId -> Map<code, expiresAt>  (only invited codes may join)
let partyCounter = 1;
const cleanCode = (c) => str(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
function presenceOf(code, asker) {
  const pr = presence.get(code);
  if (!pr) return { code, online: false };
  // only someone the player has in THEIR friend list learns which room they are in (no stalking
  // a stranger into their private room); and nobody learns anything without a verified account
  if (!asker || !pr.friends || !pr.friends.has(asker)) return { code, online: true, name: pr.name, room: null };
  const r = pr.room && rooms.get(pr.room);
  return { code, online: true, name: pr.name, room: r ? r.id : null, map: r ? r.map.name : null, players: r ? r.humanCount() : 0 };
}
// friend requests / invites: per (sender, target) cool-down, and the target's own block list
const lastPing = new Map();
function canPing(from, to, kind, ms) {
  const pr = presence.get(to);
  if (pr && pr.blocked && pr.blocked.has(from)) return false;
  const k = kind + from + '>' + to, now = Date.now();
  if (now - (lastPing.get(k) || 0) < ms) return false;
  lastPing.set(k, now);
  if (lastPing.size > 50000) lastPing.clear();
  return true;
}
function sendToCode(code, ev, data) {
  const pr = presence.get(code);
  if (!pr) return false;
  const sock = io.sockets && io.sockets.sockets ? io.sockets.sockets.get(pr.sid) : null;
  if (sock) { sock.emit(ev, data); return true; }
  return false;
}

function partyState(pt) {
  return { id: pt.id, leader: pt.leader, members: [...pt.members].map((c) => { const pr = presence.get(c); return { code: c, name: pr ? pr.name : c, online: !!pr }; }) };
}
function partyBroadcast(pt) { const st = partyState(pt); for (const c of pt.members) sendToCode(c, 'party:update', st); }
function leaveParty(code) {
  const id = partyOf.get(code);
  if (!id) return;
  partyOf.delete(code);
  const pt = parties.get(id);
  if (!pt) return;
  pt.members.delete(code);
  sendToCode(code, 'party:update', null);
  if (pt.members.size <= 1) { for (const c of pt.members) { partyOf.delete(c); sendToCode(c, 'party:update', null); } parties.delete(id); partyInvites.delete(id); return; }
  if (pt.leader === code) pt.leader = [...pt.members][0];
  partyBroadcast(pt);
}
/** keep the account's cosmetics in sync in every room it is playing in */
function refreshEquip(code, profile) {
  for (const r of rooms.values()) for (const p of r.players.values()) if (p.acct === code) { p.equip = Object.assign({}, profile.equipped); }
}

io.use((socket, next) => {
  const ip = ipOf(socket);
  const n = connPerIp.get(ip) || 0;
  if (n >= MAX_CONN_PER_IP) return next(new Error('Bu ağdan çok fazla bağlantı var'));
  connPerIp.set(ip, n + 1);
  socket.once('disconnect', () => { const m = (connPerIp.get(ip) || 1) - 1; if (m > 0) connPerIp.set(ip, m); else connPerIp.delete(ip); });
  next();
});

io.on('connection', (socket) => {
  const ip = ipOf(socket);
  let room = null;
  let player = null;
  let myCode = null;          // set on the lobby socket via 'hello'
  let gameCode = null;        // set on the game socket via join
  let acct = null;            // authenticated account code (lobby or game socket)
  let lobbyPin = null;   // keeps a logged-in lobby account in the store cache while connected
  const pinLobby = (code) => { if (lobbyPin === code) return; store.unpin(lobbyPin); store.pin(code); lobbyPin = code; };
  const inputLimit = limiter(120, 1000);
  const actionLimit = limiter(60, 1000);
  const shotLimit = limiter(40, 1000);
  const voiceLimit = limiter(40, 1000);
  const teamSigLimit = limiter(3, 1000);
  const chatLimit = limiter(4, 3000);

  const joinLimit = limiter(8, 60000);   // refused joins could be repeated (each one an account lookup) without end
  socket.on('join', async (data, ack) => {
    if (typeof ack !== 'function') return;
    if (player || socket._joining) return ack({ ok: false, err: 'Zaten bir odadasın' });
    if (!joinLimit()) return ack({ ok: false, err: 'Çok sık deneme — birkaç saniye bekle' });
    socket._joining = true;
    data = data || {};
    // optional account login for persistent progress (never blocks playing if the DB is down)
    let profile = null;
    const askedName = nameOrEmpty(data.name);
    const nameRejected = !!str(data.name || '').trim() && !askedName;
    if (data.code && data.token) {
      // a refused / empty name never overwrites the account's name
      const a = await store.auth(cleanCode(data.code), data.token, askedName, accountCreator(ip)).catch(() => null);
      if (a && a.ok) { acct = cleanCode(data.code); profile = a.profile; }
    }
    socket._joining = false;
    if (socket.disconnected) return;   // left while we were loading the account
    if (data.mode === 'ranked' && !acct) return ack({ ok: false, err: 'Dereceli için hesap gerekli (sunucuya bağlanılamadı, tekrar dene)' });
    const code = cleanRoomCode(data.room);
    // ranked is matchmade only: a private ranked room let a player farm rank against an empty side
    if (code && data.mode === 'ranked' && !rooms.has(code)) return ack({ ok: false, err: 'Dereceli maçlar sadece hızlı eşleşmeyle oynanır' });
    // The newest connection of an account wins: an old (often half-open, dropped Wi-Fi) one is closed
    // instead of locking the player out — but only once the new join has passed every check.
    // If the old one is playing a running match, the new one takes over that match (grace period).
    let current = null;   // [room, player] of this account's live connection
    if (acct) for (const x of rooms.values()) for (const q of x.players.values()) if (q.acct === acct && q.socket) current = [x, q];
    let back = null;
    if (acct) for (const x of rooms.values()) if (x.hasLeaver(acct)) { back = x; break; }
    if (!back && current && current[0].matchRunning() && current[1].lockedTeam) back = current[0];
    const r = back || (code ? getRoom(code, data, ip) : quickMatchRoom(data, ip));
    if (r === 'limit') return ack({ ok: false, err: 'Bu ağdan çok fazla oda açıldı, birini kapatıp tekrar dene' });
    if (!r) return ack({ ok: false, err: 'Sunucu dolu' });
    const fresh = r.createdFresh; r.createdFresh = false;
    if (code && fresh) r.isPrivate = true;           // only the creator makes a room private
    // a refused join must not leave the room it just created behind: nobody would ever leave it,
    // so its close timer never ran and orphans filled the server up
    const bail = (err) => {
      if (fresh && r.humanCount() === 0 && rooms.get(r.id) === r) { r.destroy(); rooms.delete(r.id); }
      return ack({ ok: false, err });
    };
    if (r.mode.ranked && !acct) return bail('Dereceli için hesap gerekli');
    const returning = r === back;   // their own seat is waiting
    const seats = r.humanCount() + (r.leavers ? r.leavers.size : 0) - (current && current[0] === r ? 1 : 0);
    if (!returning && seats >= r.perTeam * 2) return bail(`Oda dolu (${r.perTeam * 2}/${r.perTeam * 2})`);
    // a running ranked match takes nobody new (quick match skips those already; a room code must too)
    if (r.mode.ranked && !fresh && r.matchRunning() && !returning) return bail('Bu dereceli maç başladı, hızlı eşleşmeyle yeni bir maça gir');
    if (current) {
      const [x, q] = current, old = q.socket;
      if (old.data) old.data.replaced = true;
      x.removePlayer(q.id);   // in a running match → grace period entry, restored right below
      old.emit('msg', { text: 'Bu hesapla başka bir yerden bağlanıldı' });
      old.disconnect(true);
    }
    room = r;
    player = room.addHuman(socket, askedName || (profile && nameOrEmpty(profile.name)) || cleanName(''), acct && room.hasLeaver(acct) ? 'SPEC' : null);
    if (acct) store.pin(acct);
    if (acct && profile) player.acct = acct;
    const rejoined = acct ? room.restoreLeaver(player, acct) : false;
    if (profile) {
      player.acct = acct;
      player.equip = Object.assign({}, profile.equipped);
      player.level = profile.level;
      player.rankId = profile.rank.id;
    }
    // bots only for the player who just opened the room, before its match starts
    // (not in ranked: the server fills ranked sides evenly itself when the match starts)
    if (data.bots && fresh && !room.matchRunning() && !room.mode.ranked) {
      const n = Math.max(0, Math.min(9, data.bots | 0));
      for (let i = 0; i < n; i++) room.addBot();
    }
    // presence / party only for a VERIFIED account: a bare friend code (public) let anyone
    // drag someone's whole party into their room
    gameCode = acct || null;
    if (gameCode && presence.has(gameCode)) presence.get(gameCode).room = room.id;
    ack({ ok: true, ...room.initPayload(player), account: !!profile, nameRejected, rejoined });
    room.broadcastMsg(`${player.name} odaya katıldı`);
    // party leader joined a match → bring the party along
    const pid = gameCode && partyOf.get(gameCode);
    const pt = pid && parties.get(pid);
    if (pt && pt.leader === gameCode) for (const c of pt.members) if (c !== gameCode) sendToCode(c, 'party:follow', { room: room.id, mode: room.mode.id, map: room.map.name, leader: player.name });
  });
  socket.on('vote', (mapId) => { if (player && actionLimit()) room.onVote(player, str(mapId || '')); });

  // ---- accounts / progression / cosmetics store
  const authLimit = limiter(6, 60000);
  socket.on('auth', async (data, ack) => {
    if (typeof ack !== 'function' || !data || !actionLimit()) return;
    if (!authLimit()) return ack({ ok: false, err: 'db' });
    const code = cleanCode(data.code);
    // a refused name is never written to the account (it used to become a new random name every visit)
    const nm = nameOrEmpty(data.name);
    const res = await store.auth(code, data.token, nm, accountCreator(ip)).catch(() => ({ ok: false, err: 'db' }));
    if (str(data.name).trim() && !nm) res.nameRejected = true;
    if (res.ok) { acct = code; pinLobby(code); }
    ack(res);
  });
  const needAcct = (ack) => { if (typeof ack !== 'function') return false; if (!acct || !store.cached(acct)) { ack({ ok: false, err: 'Önce hesaba bağlan' }); return false; } return true; };
  socket.on('store:buy', (data, ack) => {
    if (!needAcct(ack) || !actionLimit()) return;
    const res = data && data.kind === 'agent' ? store.buyAgent(acct, str(data.id || '')) : store.buySkin(acct, str((data && data.id) || ''));
    ack(res);
  });
  socket.on('store:equip', (data, ack) => {
    if (!needAcct(ack) || !actionLimit() || !data) return;
    const res = store.equip(acct, str(data.weapon || ''), str(data.id || ''), S.WEAPONS);
    if (res.ok) refreshEquip(acct, res.profile);
    ack(res);
  });
  socket.on('profile:get', (x, ack) => { if (needAcct(ack)) ack({ ok: true, profile: store.view(acct) }); });
  socket.on('profile:history', async (x, ack) => {
    if (!needAcct(ack) || !actionLimit()) return;
    ack({ ok: true, list: await store.history(acct, 10) });
  });
  const deleteLimit = limiter(3, 60000);
  socket.on('account:delete', async (data, ack) => {
    if (typeof ack !== 'function' || !data || !actionLimit()) return;
    if (!deleteLimit()) return ack({ ok: false, err: 'db' });   // each try is a database lookup
    const code = cleanCode(data.code);
    const res = await store.deleteAccount(code, str(data.token || ''));
    if (res.ok && acct === code) acct = null;
    ack(res);
  });
  // ---- report a player (stored for moderation)
  const reportLimit = limiter(5, 60000);
  socket.on('report', (data) => {
    if (!player || !data || !reportLimit()) return;
    const target = room.players.get(str(data.id || ''));
    if (!target || target === player || target.isBot) return;
    const REASONS = ['Hile şüphesi', 'Küfür / hakaret', 'Takım arkadaşına zarar', 'Uygunsuz isim', 'Oyunu sabote etme'];
    const reason = REASONS.includes(str(data.reason)) ? str(data.reason) : 'Diğer';
    // guests: a keyed hash of the network, comparable between reports without storing the address
    const reporter = acct || 'misafir:' + crypto.createHmac('sha256', REPORT_SALT).update(ip).digest('base64url').slice(0, 16);
    const key = reporter + '|' + (target.acct || target.name) ;
    const now = Date.now();
    if (reportedRecently.has(key) && now - reportedRecently.get(key) < 86400000) { socket.emit('msg', { text: 'Bu oyuncuyu zaten bildirdin' }); return; }
    // per network as well: reconnecting reset the per-socket limit
    const ipE = reportsByIp.get(ip) || { n: 0, t: now };
    if (now - ipE.t > 600000) { ipE.n = 0; ipE.t = now; }
    if (ipE.n >= 10) { socket.emit('msg', { text: 'Çok fazla bildirim gönderdin, biraz sonra tekrar dene' }); return; }
    ipE.n++; reportsByIp.set(ip, ipE);
    reportedRecently.set(key, now);
    if (reportedRecently.size > 50000) reportedRecently.clear();
    if (reportsByIp.size > 20000) reportsByIp.clear();
    store.report({ reporter, target: target.acct || '', targetName: target.name, reason, room: room.id });
    socket.emit('msg', { text: `${target.name} bildirildi. Teşekkürler — moderasyon inceleyecek.` });
  });

  socket.on('input', (arr) => { if (player && inputLimit()) room.onInputs(player, arr); });
  socket.on('shoot', (msg) => { if (player && shotLimit()) room.onShoot(player, msg); });
  socket.on('reload', () => { if (player && actionLimit()) room.onReload(player); });
  socket.on('switch', (slot) => { if (player && actionLimit() && player.alive) room.switchSlot(player, slot); });
  socket.on('scope', (lvl) => { if (player && actionLimit()) room.onScope(player, lvl); });
  socket.on('buy', (item) => { if (player && actionLimit()) room.onBuy(player, item); });
  socket.on('team', (team) => {
    if (!player || !actionLimit()) return;
    if (team === player.team) return;
    if (room.teamLocked(player, team)) { socket.emit('msg', { text: team === 'SPEC' ? 'Maç sürerken izleyiciye geçilemez' : 'Maç sürerken karşı takıma geçilemez (devre arasında taraflar zaten değişir)' }); return; }
    // no stacking a side: joining it may not make it bigger than the other by more than one
    if ((team === 'T' || team === 'CT') && !room.mode.respawn) {
      const other = team === 'T' ? 'CT' : 'T';
      const mine = player.team === other ? 1 : 0;   // switching sides also takes one away from the other
      const full = room.teamCount(team) >= room.perTeam;     // full: a bot gives its seat, sizes stay the same
      if (!full && room.teamCount(team) + 1 > room.teamCount(other) - mine + 1) {
        socket.emit('msg', { text: 'Takımlar dengesiz olur — diğer takıma geç ya da önce ona bot ekle' }); return;
      }
    }
    const oldTeam = player.team;
    if (!room.assignTeam(player, team)) { socket.emit('msg', { text: 'Takım dolu' }); return; }
    // tell the old team to hang up their voice links with this player (no listening in from the other side)
    if (oldTeam !== player.team) for (const s2 of room.teamSockets(oldTeam, player.id)) s2.emit('rtc', { from: player.id, name: player.name, sig: { type: 'bye' } });
  });
  socket.on('addBot', (team) => {
    if (!player || !actionLimit()) return;
    if (room.mode.ranked) { socket.emit('msg', { text: 'Dereceli maçta botları sunucu dengeli şekilde ekler' }); return; }
    // no stacking one side: a bot may only go to the side that is not already bigger
    if (team === 'T' || team === 'CT') {
      const other = team === 'T' ? 'CT' : 'T';
      if (room.teamCount(team) > room.teamCount(other)) { socket.emit('msg', { text: 'Takımlar dengesiz olur — önce diğer takıma bot ekle' }); return; }
    }
    if (!room.addBot(team)) socket.emit('msg', { text: 'Takım dolu, bot eklenemedi' });
  });
  socket.on('kickBots', () => {
    if (!player || !actionLimit()) return;
    // kicking the enemy bots mid-match would hand out free round wins, XP, coins and rank points
    if (room.mode.ranked) { socket.emit('msg', { text: 'Dereceli maçta botlar atılamaz' }); return; }
    if (room.matchRunning()) { socket.emit('msg', { text: 'Botlar sadece ısınma sırasında atılabilir' }); return; }
    room.kickBots();
  });
  let lastChat = '';
  socket.on('chat', (text) => {
    if (!player || !actionLimit()) return;
    const isTeam = text && typeof text === 'object' && text.team;
    const raw = text && typeof text === 'object' ? text.m : text;
    let t = str(raw || '').replace(/[<>]/g, '').replace(INVISIBLE_RE, '').replace(IGNORABLE_RE, '');
    t = [...t].slice(0, 120).join('').trim();
    if (!t) return;
    if (!chatLimit() || t === lastChat) { socket.emit('msg', { text: 'Çok hızlı yazıyorsun' }); return; }
    lastChat = t;
    const msg = { i: player.id, n: player.name, t: player.team, m: profanity(t).clean, tm: isTeam ? 1 : 0 };
    // dead players / spectators only reach other dead players / spectators while a round is live
    const ghost = !player.alive && room.phase === 'live' && !room.mode.respawn;
    const targets = isTeam ? room.teamSockets(player.team, player.id) : [...room.players.values()].filter((q) => q.socket && q.id !== player.id).map((q) => q.socket);
    socket.emit('chat', msg);
    for (const s2 of targets) {
      if (ghost) { const q = room.players.get(s2.id) || [...room.players.values()].find((x) => x.socket === s2); if (q && q.alive) continue; }
      s2.emit('chat', msg);
    }
  });
  // ---- presence / friends (lobby socket)
  const helloLimit = limiter(10, 60000);
  socket.on('hello', async (data) => {
    const code = cleanCode(data && data.code);
    if (code.length < 6 || !helloLimit()) return;
    // Friend codes are public: without the secret token anyone could pose as someone else and
    // receive their invites / party. A DB outage ('db') must not break friends, so only a
    // definite mismatch is rejected.
    const helloName = nameOrEmpty(data && data.name);
    const a = await store.auth(code, str((data && data.token) || ''), helloName, accountCreator(ip)).catch(() => ({ ok: false, err: 'db' }));
    if (!a.ok && a.err === 'limit') { socket.emit('party:error', 'Arkadaş sistemi: bu ağdan kısa sürede çok fazla yeni hesap açıldı, birkaç dakika sonra tekrar dene'); return; }
    if (!a.ok && a.err !== 'db') { socket.emit('party:error', 'Arkadaş sistemi: hesap anahtarı doğrulanamadı'); return; }
    if (socket.disconnected) return;
    if (a.ok) { acct = code; pinLobby(code); }
    if (myCode && myCode !== code && presence.get(myCode) && presence.get(myCode).sid === socket.id) { presence.delete(myCode); leaveParty(myCode); }
    myCode = code;
    const prev = presence.get(code);
    const codes = (arr) => new Set((Array.isArray(arr) ? arr : []).slice(0, 200).map(cleanCode).filter((c) => c.length >= 6));
    const accName = a && a.ok && a.profile ? nameOrEmpty(a.profile.name) : '';
    presence.set(code, { sid: socket.id, name: helloName || accName || 'Oyuncu', room: prev ? prev.room : null, since: Date.now(),
      friends: codes(data.friends), blocked: codes(data.blocked) });
  });
  socket.on('friends:status', (codes, ack) => {
    if (typeof ack !== 'function' || !Array.isArray(codes) || !actionLimit()) return;
    if (!myCode) return ack([]);
    ack(codes.slice(0, 100).map((c) => presenceOf(cleanCode(c), myCode)));
  });
  const lookupLimit = limiter(10, 60000);
  socket.on('friends:exists', (code, ack) => {
    if (typeof ack !== 'function') return;
    if (!myCode || !lookupLimit()) return ack(true);   // not logged in / too many lookups: no DB request (and don't block adding)
    code = cleanCode(code);
    if (code.length < 6) return ack(false);
    store.get(code).then((p) => ack(!!p), () => ack(true));   // database down: don't block adding
  });
  socket.on('friends:list', (data) => {   // the client keeps its friend / block lists up to date here
    const pr = myCode && presence.get(myCode);
    if (!pr || pr.sid !== socket.id || !actionLimit() || !data) return;
    const codes = (arr) => new Set((Array.isArray(arr) ? arr : []).slice(0, 200).map(cleanCode).filter((c) => c.length >= 6));
    pr.friends = codes(data.friends); pr.blocked = codes(data.blocked);
  });
  socket.on('friends:request', (code) => {
    code = cleanCode(code);
    if (!myCode || !actionLimit() || code === myCode || !canPing(myCode, code, 'r', 60000)) return;
    const me = presence.get(myCode);
    sendToCode(code, 'friends:request', { code: myCode, name: me ? me.name : '' });
  });
  socket.on('friends:invite', (data) => {
    const code = cleanCode(data && data.code), roomCode = cleanRoomCode(data && data.room);
    if (!myCode || !actionLimit() || !roomCode || !canPing(myCode, code, 'i', 15000)) return;
    const me = presence.get(myCode);
    const r = rooms.get(roomCode);
    sendToCode(code, 'friends:invite', { code: myCode, name: me ? me.name : '', room: roomCode, map: r ? r.map.name : '' });
  });

  // ---- parties (lobby socket)
  socket.on('party:invite', (code) => {
    code = cleanCode(code);
    if (!myCode || !actionLimit() || code === myCode || !presence.has(code) || !canPing(myCode, code, 'p', 15000)) return;
    let pid = partyOf.get(myCode);
    if (!pid) {
      pid = 'P' + (partyCounter++);
      parties.set(pid, { id: pid, leader: myCode, members: new Set([myCode]) });
      partyOf.set(myCode, pid);
      partyBroadcast(parties.get(pid));
    }
    const pt = parties.get(pid);
    if (pt.members.size >= 5) { socket.emit('party:error', 'Parti dolu (5/5)'); return; }
    const me = presence.get(myCode);
    if (!partyInvites.has(pid)) partyInvites.set(pid, new Map());
    const inv = partyInvites.get(pid), now = Date.now();
    for (const [c, exp] of inv) if (exp < now) inv.delete(c);
    if (inv.size < 20) inv.set(code, now + 5 * 60 * 1000);
    sendToCode(code, 'party:invite', { party: pid, code: myCode, name: me ? me.name : '' });
  });
  socket.on('party:accept', (pid) => {
    pid = str(pid || '');
    const pt = parties.get(pid);
    if (!myCode || !pt || !actionLimit()) return;
    const inv = partyInvites.get(pid);
    const exp = inv && inv.get(myCode);
    if (!exp || exp < Date.now()) { socket.emit('party:error', 'Davetin süresi dolmuş'); return; }
    if (pt.members.size >= 5) { socket.emit('party:error', 'Parti dolu'); return; }
    inv.delete(myCode);
    if (partyOf.get(myCode) && partyOf.get(myCode) !== pid) leaveParty(myCode);
    pt.members.add(myCode);
    partyOf.set(myCode, pid);
    partyBroadcast(pt);
  });
  socket.on('party:leave', () => { if (myCode && actionLimit()) leaveParty(myCode); });

  // ---- weapons on the ground
  socket.on('drop', () => { if (player && actionLimit()) room.onDropWeapon(player); });
  socket.on('pickup', (id) => { if (player && actionLimit()) room.onPickup(player, id | 0); });

  // ---- voice chat signalling (WebRTC, team only) + talking indicator
  socket.on('rtc', (msg) => {
    if (!player || !msg || !voiceLimit() || (player.team !== 'T' && player.team !== 'CT')) return;
    const sig = msg.sig;
    if (!sig || typeof sig !== 'object' || !['hello', 'bye', 'offer', 'answer', 'ice'].includes(sig.type)) return;
    if (JSON.stringify(sig).length > 8192) return;   // SDP/ICE are small; 60 KB "signals" were an amplifier
    if (msg.to === 'team' && !teamSigLimit()) return;
    const payload = { from: player.id, name: player.name, sig };
    if (msg.to === 'team') { for (const s2 of room.teamSockets(player.team, player.id)) s2.emit('rtc', payload); return; }
    const target = room.players.get(msg.to);
    if (target && target.socket && target.team === player.team) target.socket.emit('rtc', payload);
  });
  socket.on('talk', (on) => {
    if (!player || !actionLimit()) return;
    for (const s2 of room.teamSockets(player.team, player.id)) s2.emit('talk', { i: player.id, n: player.name, on: !!on });
  });

  const syncLimit = limiter(20, 1000);
  socket.on('tsync', (clientTime, ack) => {
    if (typeof ack !== 'function' || !syncLimit()) return;
    ack(room ? room.now() : 0, clientTime);
  });
  // The server measures each player's latency itself (ack round trip): it bounds lag compensation
  // and is what the scoreboard shows. A client-reported ping is only used until the first sample.
  const pingTimer = setInterval(() => {
    if (!player || typeof socket.timeout !== 'function') return;
    const t0 = Date.now();
    socket.timeout(3000).emit('sp', (err) => {
      if (err || !player) return;   // no answer (old client) = no sample, never a fake 3000 ms
      const rtt = Date.now() - t0;
      if (player.srvRtt == null) { player.srvRtt = rtt; player.srvJit = 0; }
      else { player.srvJit = player.srvJit * 0.8 + Math.abs(rtt - player.srvRtt) * 0.2; player.srvRtt = player.srvRtt * 0.7 + rtt * 0.3; }
      player.ping = Math.round(Math.min(999, player.srvRtt));
    });
  }, 2000);
  socket.on('pingrep', (ms) => { if (player && player.srvRtt == null && Number.isFinite(ms)) player.ping = Math.round(Math.min(999, Math.max(0, ms))); });
  socket.on('disconnect', () => {
    clearInterval(pingTimer);
    store.unpin(lobbyPin); lobbyPin = null;
    if (myCode && presence.get(myCode) && presence.get(myCode).sid === socket.id) { presence.delete(myCode); leaveParty(myCode); }
    const replaced = !!(socket.data && socket.data.replaced);   // the same account connected again elsewhere
    if (!replaced && gameCode && presence.has(gameCode) && presence.get(gameCode).room === (room && room.id)) presence.get(gameCode).room = null;
    if (room && player) {
      const name = player.name;
      if (player.acct) store.unpin(player.acct);
      room.removePlayer(player.id);
      if (!replaced) room.broadcastMsg(`${name} oyundan ayrıldı`);
    }
    room = null; player = null;
  });
});

server.listen(PORT, () => {
  console.log(`BLOCK OPS server listening on http://localhost:${PORT}  (build ${BUILD_ID})`);
  // Print LAN addresses so friends on the same Wi-Fi can join
  const nets = require('os').networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) console.log(`  Aynı Wi-Fi'deki arkadaşlar için: http://${n.address}:${PORT}`);
    }
  }
});

function shutdown() {
  console.log('Kapatılıyor...');
  for (const r of rooms.values()) {
    // a deploy/restart is not the players' fault: give everyone a normal result instead of an abandon
    for (const p of r.players.values()) p.recorded = true;
    for (const e of (r.leavers || new Map()).values()) { clearTimeout(e.timer); e.p.recorded = true; }   // nor for the ones just reconnecting
    if (r.leavers) r.leavers.clear();
    r.destroy();
  }
  io.close();
  store.close().finally(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5000).unref();
}
// last line of defence: log and keep serving the other matches instead of dying
process.on('uncaughtException', (e) => console.error('[fatal yakalandı]', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('[promise hatası]', e && e.stack || e));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { server, rooms, store };
