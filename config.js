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

  // ── Safety limits (memory and WhatsApp ban protection) ─────────────────
  // These do not change any menu command. They only protect the account and
  // the small server.
  limits: {
    // V8 heap cap for the bot process. The free host has 308 MB in total, so
    // the heap is capped and cleaned early instead of growing until the host
    // kills the process.
    nodeHeapMb: Number(env('NODE_HEAP_MB', '180')),
    // Smallest gap between two outgoing messages (plus a little random jitter)
    // so the bot never fires a burst that looks automated.
    sendMinGapMs: Number(env('SEND_MIN_GAP_MS', '700')),
    // Hard limit of outgoing messages in any 60 s. Extra sends wait their turn.
    sendMaxPerMinute: Number(env('SEND_MAX_PER_MINUTE', '20')),
    // Link previews are generated locally; the HQ version costs memory and CPU.
    highQualityLinkPreview: env('LINK_PREVIEW_HQ', 'false') === 'true',
    // Reading and reacting to every status looks automated and is a common ban
    // reason. Off unless you really want it.
    statusAutoReact: env('STATUS_AUTOREACT', 'false') === 'true',
    // A socket can stay "open" but stop delivering messages. After this many
    // minutes with no message at all, the bot reconnects once. Quiet hours
    // (local time) are skipped, and there is a hard limit per hour.
    silenceReconnectMin: Number(env('SILENCE_RECONNECT_MIN', '45')),
    silenceMaxPerHour: Number(env('SILENCE_RECONNECT_MAX', '3')),
    quietFromHour: Number(env('QUIET_HOURS_FROM', '1')),
    quietToHour: Number(env('QUIET_HOURS_TO', '6'))
  },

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
