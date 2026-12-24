'use strict';
/**
 * The player's real address behind proxies. X-Forwarded-For is a list every proxy APPENDS to, so the
 * client can write anything at the front. Walk it from the END and skip proxies we trust (Cloudflare's
 * published ranges, private / loopback addresses): the first address that is not one of ours is the
 * client as seen by the first trusted proxy. Render runs behind Cloudflare, so its own appended entry
 * is usually a Cloudflare edge — taking simply the last value would make thousands of players "one IP".
 */
const CF4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14',
  '172.64.0.0/13', '131.0.72.0/22'];
const CF6 = ['2400:cb00', '2606:4700', '2803:f800', '2405:b500', '2405:8100', '2a06:98c', '2a06:98d', '2a06:98e', '2a06:98f', '2c0f:f248'];
const PRIV4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16'];

function v4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return null;
  return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
}
function inCidr(n, cidr) {
  const [base, bits] = cidr.split('/');
  const b = v4(base), mask = bits === '0' ? 0 : (~0 << (32 - +bits)) >>> 0;
  return ((n & mask) >>> 0) === ((b & mask) >>> 0);
}
function norm(ip) {
  let s = String(ip || '').trim().toLowerCase();
  if (s.startsWith('[')) s = s.slice(1, s.indexOf(']'));
  if (s.startsWith('::ffff:') && v4(s.slice(7)) != null) s = s.slice(7);
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  return s;
}
function trusted(ip) {
  const n = v4(ip);
  if (n != null) return CF4.some((c) => inCidr(n, c)) || PRIV4.some((c) => inCidr(n, c));
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return true;
  return CF6.some((p) => ip.startsWith(p));
}
/** real client address from the direct peer + X-Forwarded-For (only used when behind a proxy) */
function clientIp(direct, xff) {
  const chain = String(xff || '').split(',').map(norm).filter(Boolean);
  const all = chain.concat([norm(direct)]);
  for (let i = all.length - 1; i >= 0; i--) if (!trusted(all[i])) return all[i];
  return all[0] || norm(direct) || '?';
}
/**
 * The key per-network limits use: an IPv4 address as is, an IPv6 address as its /64 (one home or
 * server usually gets a whole /64, so per-address limits could be dodged by changing the address).
 */
function netKey(ip) {
  const s = norm(ip);
  if (!s.includes(':')) return s;
  let parts = s.split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const full = head.concat(new Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail).slice(0, 8);
  if (full.length < 4) return s;
  parts = full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16));
  return parts.join(':') + '::/64';
}
module.exports = { clientIp, trusted, netKey };
