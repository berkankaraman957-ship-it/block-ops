'use strict';
/**
 * Statistical cheat detection. Movement / wallhack / rate cheats are blocked by the server outright;
 * an aimbot that only aims at enemies that are really on screen can't be blocked, but it leaves traces:
 *  - reaction: time from the moment the shooter's side could first see an enemy to the first hit on it,
 *    minus the shooter's own round trip. Humans need 150 ms and more; a lock-on bot needs almost none.
 *  - headshot share of kills and hit share of shots, far above what people manage over a whole match.
 * A match that crosses a threshold is FLAGGED (an automatic report for a human to look at); nobody is
 * banned automatically: the numbers can be wrong for one lucky match.
 */
const MIN_REACTIONS = 10;
const REACTION_MS = 90;        // median reaction (ping removed) below this: inhuman
const HS_MIN_KILLS = 15, HS_SHARE = 0.8;
const ACC_MIN_SHOTS = 80, ACC_SHARE = 0.85;

function stats(p) { return p.ac || (p.ac = { shots: 0, hits: 0, heads: 0, reacts: [], reacted: new Set() }); }

/** an accepted shot (a shotgun blast counts once) */
function onShot(p, w, summary) {
  if (p.isBot || w.melee || w.grenade) return;
  const a = stats(p);
  a.shots++;
  if (summary.dealt > 0) a.hits++;
  if (summary.head) a.heads++;
}

/** first damaging hit by p on enemy v since v came into the view of p's side at `seenAt` */
function onHit(p, v, seenAt, now) {
  if (p.isBot || !seenAt) return;
  const a = stats(p), key = v.id + ':' + seenAt;
  if (a.reacted.has(key)) return;
  a.reacted.add(key);
  if (a.reacted.size > 400) a.reacted.clear();
  const rtt = p.inLagCur != null ? p.inLagCur : (p.srvRtt || 0);
  const rt = now - seenAt - rtt;
  if (now - seenAt < 1500 && a.reacts.length < 200) a.reacts.push(rt);
}

function median(xs) { const s = xs.slice().sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; }

/** at the end of a match: null, or why this player's match looks like a cheat */
function verdict(p) {
  const a = p.ac;
  if (!a || p.isBot) return null;
  const why = [];
  const med = a.reacts.length >= MIN_REACTIONS ? median(a.reacts) : null;
  if (med != null && med < REACTION_MS) why.push(`tepki ${Math.round(med)} ms (${a.reacts.length} örnek)`);
  if (p.kills >= HS_MIN_KILLS && p.headshots / p.kills > HS_SHARE) why.push(`kafa ${Math.round(100 * p.headshots / p.kills)}% (${p.kills} leş)`);
  if (a.shots >= ACC_MIN_SHOTS && a.hits / a.shots > ACC_SHARE) why.push(`isabet ${Math.round(100 * a.hits / a.shots)}% (${a.shots} atış)`);
  if (!why.length) return null;
  return { why: why.join(', '), shots: a.shots, hits: a.hits, kills: p.kills, hs: p.headshots, reactMed: med };
}

module.exports = { onShot, onHit, verdict, REACTION_MS };
