'use strict';
/**
 * Which web pages may open a game connection: this site itself, the Capacitor mobile apps,
 * local development / LAN addresses and anything listed in CORS_ORIGIN. Non-browser clients
 * send no Origin and are allowed (they could fake one anyway); the point is that a random
 * website can't run its own client on our players' browsers.
 */
const APP_ORIGINS = ['capacitor://localhost', 'ionic://localhost', 'https://localhost', 'http://localhost'];
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isPrivateIp(hostname) {
  const m = IPV4.exec(hostname);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  return o[0] === 10 || o[0] === 127 || (o[0] === 192 && o[1] === 168) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31);
}

function makeOriginCheck(extra) {
  const EXTRA = (extra || '').split(',').map((s) => s.trim()).filter(Boolean);
  return function originAllowed(origin, host) {
    if (!origin) return true;
    if (EXTRA.includes('*') || EXTRA.includes(origin) || APP_ORIGINS.includes(origin)) return true;
    let u;
    try { u = new URL(origin); } catch { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (host && u.host === host) return true;                       // same site
    if (u.hostname === 'localhost' || u.hostname === '[::1]') return true; // local development
    return isPrivateIp(u.hostname);                                 // LAN play
  };
}

module.exports = { makeOriginCheck, isPrivateIp };
