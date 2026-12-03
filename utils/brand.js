'use strict';

/**
 * Outbound branding.
 *
 * main.js is the upstream obfuscated build and still prints the original
 * product name in menus and captions. Rather than editing obfuscated code (which
 * would risk breaking its functions), every message the bot sends is normalised
 * here, on the way out.
 */

const REMOTE_REPO = process.env.REPO_URL || 'https://github.com/rockbhai0880-ctrl/michiko-md';
const REPO_TEXT = REMOTE_REPO.replace(/^https?:\/\/(www\.)?/, '');

// Order matters: longest / most specific first.
const PAIRS = [
  ['github.com/shefzy-tech/michiko-md', REPO_TEXT],
  ['shefzy-tech/michiko-md', REPO_TEXT.replace(/^github\.com\//, '')],
  ['MichikoBot/3.0 (shefzytech@gmail.com)', 'MsixBot/3.0'],
  ['MichikoBot/3.0', 'MsixBot/3.0'],
  ['MichikoBot/1.0', 'MsixBot/1.0'],
  ['MICHIKO MD', 'MSIX MD'],
  ['Michiko MD', 'Msix MD'],
  ['michiko md', 'msix md'],
  ['Michiko', 'Msix'],
  ['Mr Shefzy', 'Msix']
];

function rebrandText(value) {
  if (typeof value !== 'string' || !value) return value;
  let out = value;
  for (const [from, to] of PAIRS) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  return out;
}

/** Rewrites the human-readable parts of a Baileys message content object. */
function rebrandContent(content) {
  if (!content || typeof content !== 'object') return content;
  if (typeof content.text === 'string') content.text = rebrandText(content.text);
  if (typeof content.caption === 'string') content.caption = rebrandText(content.caption);
  if (typeof content.footer === 'string') content.footer = rebrandText(content.footer);
  return content;
}

module.exports = { rebrandText, rebrandContent };
