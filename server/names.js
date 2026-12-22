'use strict';
/* Player names: invisible / impersonation tricks out, offensive names refused. */
const { filter: profanity, plain: plainText } = require('./profanity');
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

// control characters, zero-width and text-direction marks: used for impersonation / invisible names
// (also blank-looking letters: Hangul fillers, Braille blank, Mongolian vowel separator, variation selectors)
// eslint-disable-next-line no-control-regex, no-misleading-character-class -- stripping these is the point
const INVISIBLE_RE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u115f\\u1160\\u17b4\\u17b5\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\u2800\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0]', 'g');
// everything Unicode calls "default ignorable" (tags U+E00xx, variation selectors, fillers…) + invisible music symbols
const IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\u{1D173}-\u{1D17A}\u{E0000}-\u{E007F}]/gu;
// "BOT …" is reserved for bots: BOT, B0T, ΒΟΤ, ʙᴏᴛ, [BOT], B O T, BOT|… (a name like "807" or "Botan" is fine)
function botPrefixLen(n) {
  const chars = [...n];
  const letters = /[a-z0-9ıöç]/;
  let i = 0;
  while (i < chars.length && !letters.test(plainText(chars[i]))) i++;          // leading [ ( * …
  const word = [];
  for (let j = i; j < chars.length && word.length < 6; j++) {
    const c = plainText(chars[j]);
    if (letters.test(c)) word.push([c, j]);
    else if (!/[\s.|·:]/.test(chars[j]) && !/[\])}>]/.test(chars[j])) break;
    // a separator after "b o t" ends the prefix
    if (word.length === 3 && !letters.test(c)) break;
  }
  const hasLetter = word.slice(0, 3).some(([c]) => /[a-z]/.test(c));
  const w3 = word.slice(0, 3).map(([c]) => (hasLetter ? ({ 0: 'o', 8: 'b', 7: 't' }[c] || c) : c)).join('');
  if (w3 !== 'bot') return 0;
  const end = word[2][1] + 1;
  if (end < chars.length && !/[\s.|·:\])}>]/.test(chars[end])) return 0;   // "Botan", "Bots4life", "Bot_Avcisi"
  return chars.slice(0, end).join('').length;
}
/** a usable player name, or '' when nothing presentable is left */
function nameOrEmpty(name) {
  let n = str(name || '').normalize('NFKC')
    .replace(INVISIBLE_RE, '').replace(IGNORABLE_RE, '')   // invisible / direction tricks
    .replace(/[<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim();
  for (let k = 0; k < 4; k++) { const l = botPrefixLen(n); if (!l) break; n = n.slice(l).replace(/^[\s._\-|·:\])}>]+/, '').trim(); }
  n = [...n].slice(0, 16).join('').trim();   // by code point: never half an emoji
  if (!/[\p{L}\p{N}]/u.test(n)) n = '';     // only symbols / blanks left
  if (profanity(n).flagged) n = '';         // offensive names are refused
  return n;
}

module.exports = { nameOrEmpty, INVISIBLE_RE, IGNORABLE_RE };
