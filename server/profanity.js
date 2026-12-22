'use strict';
/*
 * Small chat / name profanity filter (Turkish + English).
 * Words are matched after normalising case, Turkish letters, leetspeak and stretched letters,
 * with word boundaries chosen per entry so ordinary words ("götürmek", "sikke", "amca",
 * "class", "Scunthorpe") are left alone. Offending words are masked with *, never dropped,
 * so the rest of a message still reads.
 */

// [pattern, where]: 'word' = whole word only, 'start' = word starts with it, 'any' = anywhere
const TERMS = [
  // Turkish
  ['amk', 'word'], ['aq', 'word'], ['amq', 'word'], ['mk', 'word'], ['amina', 'start'], ['aminakoy', 'any'],
  ['amcik', 'start'], ['orospu', 'start'], ['orosbu', 'start'], ['ororspu', 'start'], ['oc', 'word'], ['pic', 'word'], ['pici', 'word'],
  ['sik', 'word'], ['siki', 'word'], ['sikim', 'start'], ['sikik', 'start'], ['sikerim', 'start'], ['siktir', 'start'], ['sikis', 'start'],
  ['sikt', 'start'], ['sokuk', 'start'], ['yarak', 'start'], ['yarrak', 'start'], ['yarra', 'start'], ['got', 'word'], ['gotu', 'word'],
  ['gotveren', 'start'], ['gotos', 'start'], ['ibne', 'start'], ['pezevenk', 'start'], ['kahpe', 'start'], ['yavsak', 'start'],
  ['gavat', 'start'], ['pust', 'word'], ['kaltak', 'start'], ['surtuk', 'start'], ['dalyarak', 'start'], ['taşşak', 'start'], ['tassak', 'start'],
  ['ananı', 'word'], ['anani', 'word'], ['ananin', 'word'], ['bacini', 'word'], ['siksok', 'any'],
  // English
  ['fuck', 'any'], ['fck', 'word'], ['fuk', 'word'], ['shit', 'start'], ['bitch', 'start'], ['cunt', 'start'], ['whore', 'start'],
  ['slut', 'start'], ['asshole', 'start'], ['dick', 'word'], ['dickhead', 'start'], ['pussy', 'start'], ['nigger', 'start'],
  ['nigga', 'start'], ['faggot', 'start'], ['fag', 'word'], ['retard', 'start'], ['motherfucker', 'start'], ['bastard', 'start']
];

const TR = { 'ı': 'i', 'İ': 'i', 'ş': 's', 'Ş': 's', 'ğ': 'g', 'Ğ': 'g', 'ü': 'u', 'Ü': 'u', 'ö': 'o', 'Ö': 'o', 'ç': 'c', 'Ç': 'c', 'â': 'a', 'î': 'i', 'û': 'u' };
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '€': 'e' };

/** normalise one character (returns '' for separators inside a word like "s.i.k") */
function normChar(c) {
  if (TR[c]) return TR[c];
  const l = c.toLowerCase();
  if (LEET[l] !== undefined) return LEET[l];
  return l;
}

function compile() {
  return TERMS.map(([w, where]) => {
    const n = [...w].map(normChar).join('');
    // letters may be stretched ("siiiik": 3+ copies); exactly two stays literal so "shiitake" is fine
    const body = [...n].map((ch) => { const e = ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); return `${e}(?:${e}{2,})?`; }).join('');
    const src = where === 'word' ? `(^|[^a-z])(${body})(?![a-z])` : where === 'start' ? `(^|[^a-z])(${body}[a-z]*)` : `()([a-z]*${body}[a-z]*)`;
    return new RegExp(src, 'g');
  });
}
const RES = compile();

/**
 * Returns {clean, flagged}. Masking works on a normalised copy whose characters line up
 * one-to-one with the original string, so the original letters around a match stay intact.
 */
/**
 * "f u c k", "s.i.k" — runs of 3+ single letters split by spaces / dots / dashes are glued
 * together for a second pass. Returns the glued text and, for each of its characters, the
 * index in the original.
 */
function glueSpaced(norm) {
  const out = [], idx = [];
  const isL = (c) => c !== undefined && /[a-z0-9]/.test(c);
  const isSep = (c) => c === ' ' || c === '.' || c === '-' || c === '_' || c === '*' || c === ',';
  let i = 0;
  while (i < norm.length) {
    // try to read a run: L sep L sep L ... where every L stands alone
    if (isL(norm[i]) && !isL(norm[i - 1]) && !isL(norm[i + 1])) {
      const run = [i]; let j = i + 1;
      while (isSep(norm[j])) {
        let k = j; while (isSep(norm[k])) k++;
        if (k - j > 2 || !isL(norm[k]) || isL(norm[k + 1])) break;
        run.push(k); j = k + 1;
      }
      if (run.length >= 3) {
        out.push(' '); idx.push(-1);
        for (const r of run) { out.push(norm[r]); idx.push(r); }
        out.push(' '); idx.push(-1);
        i = j; continue;
      }
    }
    out.push(norm[i]); idx.push(i); i++;
  }
  return { text: out.join(''), idx };
}

function scan(text, onHit) {
  let hit = false;
  for (const re of RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const start = m.index + m[1].length, end = start + m[2].length;
      onHit(start, end); hit = true;
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return hit;
}

function filter(text) {
  const src = String(text || '');
  const chars = [...src];
  const norm = chars.map((c) => { const n = normChar(c); return n.length === 1 ? n : '_'; }).join('');
  if (norm.length !== chars.length) return { clean: src, flagged: false };   // defensive: never mis-align
  const mask = new Array(chars.length).fill(false);
  let flagged = scan(norm, (a, b) => { for (let i = a; i < b; i++) mask[i] = true; });
  const glued = glueSpaced(norm);
  if (glued.text !== norm) {
    flagged = scan(glued.text, (a, b) => {
      const from = glued.idx.slice(a, b).filter((x) => x >= 0);
      if (from.length) for (let i = Math.min(...from); i <= Math.max(...from); i++) mask[i] = true;
    }) || flagged;
  }
  if (!flagged) return { clean: src, flagged: false };
  return { clean: chars.map((c, i) => (mask[i] && c.trim() ? '*' : c)).join(''), flagged: true };
}

module.exports = { filter };
