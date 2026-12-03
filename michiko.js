'use strict';

/**
 * Compatibility wrapper around the obfuscated AI module (michiko-core.js).
 *
 * Why this exists: main.js is the upstream obfuscated build and must keep
 * working untouched. It imports { handleMichiko, isMichikoTrigger } from here.
 * This wrapper adds the new "msix" trigger word and re-exports everything the
 * core module did, so no obfuscated code has to be edited.
 */

const core = require('./michiko-core');

const TRIGGER = /^(michiko|msix)(\s|$)/i;

function isMichikoTrigger(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!TRIGGER.test(trimmed)) return false;
  if (trimmed.includes('🤖 *Michiko*')) return false;
  return true;
}

function handleMichiko(sock, message, text, ...rest) {
  // The core only understands its original trigger; normalise before calling.
  const normalised = String(text || '').replace(/^msix(\s|$)/i, 'michiko$1');
  return core.handleMichiko(sock, message, normalised, ...rest);
}

module.exports = { ...core, isMichikoTrigger, handleMichiko };
