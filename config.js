'use strict';

/**
 * Own configuration — replaces the original packed config.js.
 *
 * Every value that used to be hardcoded to the original author is now read
 * from the environment (see .env.example). Nothing here grants ownership to
 * anyone but the number in BOT_OWNER_NUMBER.
 */

require('dotenv').config();

const chalk = require('chalk');
const moment = require('moment-timezone');

const env = (key, fallback = '') => {
  const value = process.env[key];
  return value === undefined || value === '' ? fallback : value;
};

const digits = (value) => String(value || '').replace(/[^0-9]/g, '');
// Default owner so a fresh clone is owned by you even before .env exists.
// BOT_OWNER_NUMBER in .env overrides it.
const ownerNumber = digits(env('BOT_OWNER_NUMBER', '255611292342'));

const config = {
  // ── Identity ────────────────────────────────────────────────────────────
  botName: env('BOT_NAME', 'Msix MD'),
  botVersion: env('BOT_VERSION', '3.0.0'),
  botOwner: ownerNumber,
  botOwnerNumber: ownerNumber,
  // This is the value main.js gates owner-only commands on.
  devNumber: ownerNumber,
  // Telegram owner id is only used by the optional telegram bridge.
  OwnerId: digits(env('TELEGRAM_OWNER_ID')),

  // ── Session ─────────────────────────────────────────────────────────────
  SESSION_NAME: env('SESSION_NAME', 'msix_session'),
  sessionName: env('SESSION_NAME', 'msix_session'),
  SESSION_ID: env('SESSION_ID'),

  // ── Branding ────────────────────────────────────────────────────────────
  stickerPackname: env('STICKER_PACKNAME', 'MSIX BOT INC.'),
  stickerAuthor: env('STICKER_AUTHOR', 'Msix MD'),
  hostName: env('HOST_NAME', 'Oracle Cloud'),

  // ── Behaviour ───────────────────────────────────────────────────────────
  timezone: env('TIMEZONE', 'Africa/Lagos'),
  prefix: env('BOT_PREFIX', '.'),
  mode: env('BOT_MODE', 'public'),

  // ── Pairing, uptime and updates ───────────────────────────────────────
  // How long a pair code stays valid (3 minutes is plenty).
  pairTimeoutMs: Number(env('PAIR_TIMEOUT_MS', '180000')),
  autoUpdate: env('AUTO_UPDATE', 'false') === 'true',
  updateRepo: env('UPDATE_REPO', 'rockbhai0880-ctrl/michiko-md'),
  updateBranch: env('UPDATE_BRANCH', 'main'),
  updateUnit: env('UPDATE_UNIT', 'msix'),

  // ── Study website bridge (see STUDY-INTEGRATION.md) ───────────────────
  study: {
    enabled: env('STUDY_ENABLED', 'false') === 'true',
    apiUrl: env('STUDY_API_URL'),
    apiKey: env('STUDY_API_KEY'),
    timeoutMs: Number(env('STUDY_TIMEOUT_MS', '8000')),
    cacheMs: Number(env('STUDY_CACHE_MS', '60000'))
  },

  // Auto-join used to add every install to the original author's group and
  // channels. Off unless you set your own links.
  autoJoinGroup: env('AUTO_JOIN_GROUP', 'false') === 'true',
  autoJoinChannel: env('AUTO_JOIN_CHANNEL', 'false') === 'true',
  groupInviteLink: env('GROUP_INVITE_LINK'),
  channelJid: env('CHANNEL_JID'),

  // ── Optional third-party API keys ───────────────────────────────────────
  // Empty means "feature disabled". Bring your own; the originals were shared
  // by the upstream project and would be rate-limited or revoked.
  telegramBotToken: env('TELEGRAM_BOT_TOKEN'),
  imgbbApiKey: env('IMGBB_API_KEY'),
  removeBgApiKey: env('REMOVEBG_API_KEY'),
  weatherApiKey: env('OPENWEATHER_API_KEY'),
  omdbApiKey: env('OMDB_API_KEY'),
  pixabayApiKey: env('PIXABAY_API_KEY'),
  auddApiKey: env('AUDD_API_KEY'),
  googleApiKey: env('GOOGLE_API_KEY'),
  geminiApiKey: env('GEMINI_API_KEY'),
  deepseekApiKey: env('DEEPSEEK_API_KEY'),
  groqApiKey: env('GROQ_API_KEY'),
  togetherApiKey: env('TOGETHER_API_KEY'),
  youtubeApiKey: env('YOUTUBE_API_KEY'),
  footballApiKey: env('FOOTBALL_API_KEY'),
  newsdataApiKey: env('NEWSDATA_API_KEY'),

  // ── Console helpers kept for compatibility with main.js ─────────────────
  colors: {
    success: chalk.green,
    error: chalk.red,
    info: chalk.blue,
    warning: chalk.yellow,
    debug: chalk.magenta
  },

  logger: (type, message, data = null) => {
    const color = config.colors[type] || chalk.white;
    const timestamp = moment().tz(config.timezone).format('YYYY-MM-DD HH:mm:ss');
    console.log(color(`[${timestamp}] [${String(type).toUpperCase()}]`), chalk.white(message));
    if (data) {
      console.log(chalk.gray(JSON.stringify(data, null, 2)));
    }
  }
};

module.exports = config;
