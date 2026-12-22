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
  ['amcik', 'start'], ['orospu', 'start'], ['orosbu', 'start'], ['ororspu', 'start'], ['oç', 'word'], ['piç', 'word'], ['piçi', 'word'],
  ['sik', 'word'], ['siki', 'word'], ['sikim', 'start'], ['sikik', 'start'], ['sikerim', 'start'], ['siktir', 'start'], ['sikis', 'start'],
  ['sikt', 'start'], ['sokuk', 'start'], ['yarak', 'start'], ['yarrak', 'start'], ['yarra', 'start'], ['göt', 'word'], ['götü', 'word'], ['götlek', 'start'],
  ['götveren', 'start'], ['götos', 'start'], ['ibne', 'start'], ['pezevenk', 'start'], ['kahpe', 'start'], ['yavsak', 'start'],
  ['gavat', 'start'], ['pust', 'word'], ['kaltak', 'start'], ['surtuk', 'start'], ['dalyarak', 'start'], ['taşşak', 'start'], ['tassak', 'start'],
  ['ananı', 'word'], ['anani', 'word'], ['ananin', 'word'], ['bacini', 'word'], ['siksok', 'any'],
  // English
  ['fuck', 'any'], ['fck', 'word'], ['fuk', 'word'], ['shit', 'start'], ['bitch', 'start'], ['cunt', 'start'], ['whore', 'start'],
  ['slut', 'start'], ['asshole', 'start'], ['dick', 'word'], ['dickhead', 'start'], ['pussy', 'start'], ['nigger', 'start'],
  ['nigga', 'start'], ['faggot', 'start'], ['fag', 'word'], ['retard', 'start'], ['motherfucker', 'start'], ['bastard', 'start']
];

// ı and ö stay distinct: "sıkı / sıkıştım" (tight / stuck) are not "sik…", English "got" is not "göt"
const TR = { 'İ': 'i', 'ş': 's', 'Ş': 's', 'ğ': 'g', 'Ğ': 'g', 'ü': 'u', 'Ü': 'u', 'Ö': 'ö', 'Ç': 'ç', 'â': 'a', 'î': 'i', 'û': 'u' };
const KEEP = new Set(['ı', 'ö', 'ç']);   // 'ç' too: English "pic" is not "piç"
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '€': 'e' };
// Cyrillic / Greek look-alikes → Latin
const HOMO = {
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'і': 'i', 'ї': 'i', 'ј': 'j', 'ѕ': 's', 'ԛ': 'q', 'ԝ': 'w',
  'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ς': 's', 'σ': 's', 'μ': 'u'
};
const L = 'a-zıöç';                 // what counts as a letter for word boundaries
const IS_L = new RegExp(`[${L}0-9]`);
// whole words that contain a term but are fine
const ALLOW = new Set(['shiitake', 'shiitakes', 'scunthorpe', 'cocktail', 'sikke', 'sikkeler', 'amca', 'amcam', 'amcan']);

/** normalise one character → '' (dropped, e.g. a combining accent) or 1+ plain characters */
function normChar(c) {
  if (KEEP.has(c)) return c;
  if (TR[c]) return TR[c];
  let l = c.toLowerCase();
  if (KEEP.has(l)) return l;
  if (TR[l]) return TR[l];
  if (HOMO[l]) return HOMO[l];
  if (LEET[l] !== undefined) return LEET[l];
  l = l.normalize('NFKD').replace(/\p{M}/gu, '');   // é → e, ｆ → f, f́ → f, bare accents → ''
  return HOMO[l] || l;
}

function compile() {
  return TERMS.map(([w, where]) => {
    const n = [...w].map(normChar).join('');
    // letters may be stretched ("orrospu", "fuuuck")
    const body = [...n].map((ch) => `${ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}+`).join('');
    const src = where === 'word' ? `(^|[^${L}])(${body})(?![${L}])` : where === 'start' ? `(^|[^${L}])(${body}[${L}]*)` : `()([${L}]*${body}[${L}]*)`;
    return new RegExp(src, 'g');
  });
}
const RES = compile();

/** normalised text plus, for each of its characters, the index of the source character */
function normalise(chars) {
  const out = [], idx = [];
  chars.forEach((c, i) => { for (const n of normChar(c)) { out.push(n); idx.push(i); } });
  return { text: out.join(''), idx };
}

/**
 * "f u c k", "s.i.k", "s/i/k" — runs of 3+ single letters split by separators are glued
 * together for a second pass.
 */
const SEP = new Set([' ', '.', '-', '_', '*', ',', '/', '\\', '|', '+', '~', '^', ':', ';', '\'', '"', '`']);
function glueSpaced(t) {
  const out = [], idx = [];
  const isL = (c) => c !== undefined && IS_L.test(c);
  let i = 0;
  while (i < t.length) {
    if (isL(t[i]) && !isL(t[i - 1]) && !isL(t[i + 1])) {
      const run = [i]; let j = i + 1;
      while (SEP.has(t[j])) {
        let k = j; while (SEP.has(t[k])) k++;
        if (k - j > 2 || !isL(t[k]) || isL(t[k + 1])) break;
        run.push(k); j = k + 1;
      }
      if (run.length >= 3) {
        out.push(' '); idx.push(-1);
        for (const r of run) { out.push(t[r]); idx.push(r); }
        out.push(' '); idx.push(-1);
        i = j; continue;
      }
    }
    out.push(t[i]); idx.push(i); i++;
  }
  return { text: out.join(''), idx };
}

function wordAround(t, a, b) {
  while (a > 0 && IS_L.test(t[a - 1])) a--;
  while (b < t.length && IS_L.test(t[b])) b++;
  return t.slice(a, b);
}

function scan(text, onHit) {
  let hit = false;
  for (const re of RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const start = m.index + m[1].length, end = start + m[2].length;
      if (m[0].length === 0) re.lastIndex++;
      if (ALLOW.has(wordAround(text, start, end))) continue;
      onHit(start, end); hit = true;
    }
  }
  return hit;
}

/** Returns {clean, flagged}; offending source characters are replaced by * */
function filter(text) {
  const src = String(text || '');
  const chars = [...src];
  const norm = normalise(chars);
  const mask = new Array(chars.length).fill(false);
  const markNorm = (a, b) => { for (let i = a; i < b; i++) mask[norm.idx[i]] = true; };
  let flagged = scan(norm.text, markNorm);
  const glued = glueSpaced(norm.text);
  if (glued.text !== norm.text) {
    flagged = scan(glued.text, (a, b) => {
      const from = glued.idx.slice(a, b).filter((x) => x >= 0);
      if (from.length) markNorm(Math.min(...from), Math.max(...from) + 1);
    }) || flagged;
  }
  if (!flagged) return { clean: src, flagged: false };
  // a dropped character (combining accent) right after a masked one goes too
  for (let i = 1; i < chars.length; i++) if (!mask[i] && mask[i - 1] && normChar(chars[i]) === '') { mask[i] = true; chars[i] = ''; }
  return { clean: chars.map((c, i) => (mask[i] && c.trim() ? '*' : c)).join(''), flagged: true };
}

module.exports = { filter };
