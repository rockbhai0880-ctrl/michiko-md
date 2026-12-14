'use strict';

/**
 * Entry point: owns the WhatsApp connection and exposes it to the web panel.
 *
 * Session resolution order:
 *   1. SESSION_ID env  (portable, for moving a paired session between hosts)
 *   2. database/session creds on disk (what the panel writes after pairing)
 *   3. no session -> wait for the panel (QR code) or a pair code request
 */

// Hosts such as KataBump start this file directly (their "JS FILE" setting),
// so index.js hands over to the supervisor and becomes only its parent. The
// supervisor is the process that owns the bot: it starts it, restarts it when
// it dies, and answers the panel's Start bot / Stop bot buttons. Without this
// hand-over a host that runs index.js gets no auto restart at all.
if (require.main === module && process.env.MSIX_SUPERVISED !== '1') {
  const { spawn } = require('child_process');
  const supervisor = spawn(
    process.execPath,
    [require('path').join(__dirname, 'web', 'supervisor.js')],
    { cwd: __dirname, env: { ...process.env, MSIX_SUPERVISED: '1' }, stdio: 'inherit' }
  );
  supervisor.on('error', (error) => {
    console.error(`[Msix MD] Could not start the supervisor: ${error.message}`);
    process.exit(1);
  });
  supervisor.on('exit', (code, signal) => process.exit(signal ? 0 : code || 0));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      try {
        supervisor.kill(signal);
      } catch {
        /* already gone */
      }
    });
  }
  return;
}

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const chalk = require('chalk');
const zlib = require('zlib');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  jidDecode,
  DisconnectReason
} = require('@whiskeysockets/baileys');

const config = require('./config');
const state = require('./web/state');
const handleMessage = require('./main');
const { smsg } = require('./utils/smsg');
const study = require('./plugins/study');
const { rebrandContent } = require('./utils/brand');

const SESSION_DIR = path.join(__dirname, 'database', 'session');
const FRESH_PAIR_FLAG = path.join(__dirname, 'database', '.fresh_pair');

fs.mkdirSync(SESSION_DIR, { recursive: true });

const silent = pino({ level: 'silent' });

function getSessionId() {
  const fromEnv = process.env.SESSION_ID && process.env.SESSION_ID.trim();
  if (fromEnv) return fromEnv;
  if (config.SESSION_ID && config.SESSION_ID.trim()) return config.SESSION_ID.trim();
  return null;
}

async function loadSessionFromId(sessionId) {
  if (!sessionId) return false;
  try {
    const raw = Buffer.from(sessionId, 'base64');

    // New format: gzipped bundle of every session file.
    try {
      const bundle = JSON.parse(zlib.gunzipSync(raw).toString('utf-8'));
      if (bundle && typeof bundle === 'object' && bundle['creds.json']) {
        let written = 0;
        for (const [name, content] of Object.entries(bundle)) {
          if (typeof content === 'string' && name.endsWith('.json')) {
            fs.writeFileSync(path.join(SESSION_DIR, name), content, 'utf-8');
            written++;
          }
        }
        state.log(`Session restored from SESSION_ID (${written} files)`, 'success');
        return true;
      }
    } catch {
      /* not a gzip bundle, try the older format */
    }

    // Old format: plain creds JSON (+ optional keys map).
    const parsed = JSON.parse(raw.toString('utf-8'));
    fs.writeFileSync(path.join(SESSION_DIR, 'creds.json'), JSON.stringify(parsed, null, 2), 'utf-8');
    if (parsed.keys && typeof parsed.keys === 'object') {
      for (const [name, value] of Object.entries(parsed.keys)) {
        fs.writeFileSync(path.join(SESSION_DIR, `${name}.json`), JSON.stringify(value, null, 2), 'utf-8');
      }
    }
    state.log('Session restored from SESSION_ID (legacy format)', 'warning');
    return true;
  } catch (error) {
    state.log(`SESSION_ID could not be read: ${error.message}`, 'error');
    return false;
  }
}

function hasExistingSession() {
  const credsFile = path.join(SESSION_DIR, 'creds.json');
  if (!fs.existsSync(credsFile)) return false;
  try {
    const creds = JSON.parse(fs.readFileSync(credsFile, 'utf-8'));
    return !!(creds && (creds.registered || creds.me));
  } catch {
    return false;
  }
}

function clearSessionFiles() {
  try {
    for (const file of fs.readdirSync(SESSION_DIR)) {
      try {
        fs.unlinkSync(path.join(SESSION_DIR, file));
      } catch {
        /* ignore */
      }
    }
    if (fs.existsSync(FRESH_PAIR_FLAG)) fs.unlinkSync(FRESH_PAIR_FLAG);
  } catch {
    /* ignore */
  }
}

class WhatsAppBot {
  constructor() {
    this.sock = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.hasSentOnlineMessage = false;
    this.hasAutoJoined = false;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = Infinity;
    this.heartbeatInterval = null;
    this.watchdogInterval = null;
    this.groupSettings = new Map();
    this.badMacCount = 0;
    this.badMacTimer = null;
    this.sessionResetCooldown = false;
    this.pairingNumber = null;
    // A pair code is requested once per socket: asking twice makes the first
    // code dead, and a dead code is what WhatsApp calls "couldn't link device".
    this.pairCodeRequested = false;
    this.stopped = false;
    this.reconnectTimer = null;
    // Silence tracking: a link that says "open" can still deliver nothing.
    this.openedAt = 0;
    this.lastFrameAt = 0;
    this.silenceReconnects = [];
  }

  log(message, level = 'info') {
    state.log(message, level);
    const colors = { success: chalk.green, error: chalk.red, warning: chalk.yellow, info: chalk.blue };
    console.log(chalk.magenta(`[${config.botName}]`), (colors[level] || chalk.white)(message));
  }

  handleSessionError() {
    this.badMacCount++;
    if (this.badMacTimer) clearTimeout(this.badMacTimer);
    if (this.badMacCount >= 2 && !this.sessionResetCooldown) {
      this.sessionResetCooldown = true;
      this.log('Signal session reset — pausing 5s', 'warning');
      setTimeout(() => {
        this.sessionResetCooldown = false;
        this.badMacCount = 0;
        this.log('Session reset cooldown lifted', 'info');
      }, 5000);
    }
    this.badMacTimer = setTimeout(() => {
      this.badMacCount = 0;
    }, 10000);
  }

  decodeJid(jid) {
    if (!jid) return jid;
    if (/:\d+@/gi.test(jid)) {
      const decoded = jidDecode(jid) || {};
      if (decoded.user && decoded.server) return `${decoded.user}@${decoded.server}`;
    }
    return jid;
  }

  /**
   * Rewrites the display name in everything main.js sends. The upstream build
   * is obfuscated, so branding is normalised on the way out instead of by
   * editing code that must keep working.
   *
   * The same wrapper paces outgoing messages. WhatsApp bans accounts that send
   * in fast bursts, so every send waits for a small gap and a per-minute cap.
   * The text, the content and the commands stay exactly the same.
   */
  patchOutgoing(sock) {
    const original = sock.sendMessage.bind(sock);
    const minGap = Math.max(0, Number(config.limits.sendMinGapMs) || 700);
    const maxPerMinute = Math.max(1, Number(config.limits.sendMaxPerMinute) || 20);
    const recentStarts = [];
    let lastStart = 0;
    let slotChain = Promise.resolve();

    // Waits for the next free slot, then hands the turn on. Only the waiting is
    // queued, so a slow upload never holds back other replies.
    const waitForSlot = () => {
      const turn = slotChain.then(async () => {
        for (;;) {
          const now = Date.now();
          while (recentStarts.length && now - recentStarts[0] > 60000) recentStarts.shift();
          const jitter = Math.floor(Math.random() * 300);
          const gapWait = Math.max(0, lastStart + minGap + jitter - now);
          const capWait = recentStarts.length >= maxPerMinute ? 60000 - (now - recentStarts[0]) + 50 : 0;
          const wait = Math.max(gapWait, capWait);
          if (wait <= 0) break;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        lastStart = Date.now();
        recentStarts.push(lastStart);
      });
      slotChain = turn.catch(() => {});
      return turn;
    };

    sock.sendMessage = (jid, content, options) =>
      waitForSlot().then(() => original(jid, rebrandContent(content), options));
  }

  async sendOnlineMessage() {
    try {
      if (!this.sock || !this.sock.user) return;
      const me = this.decodeJid(this.sock.user.id);
      const selfJid = `${me.split('@')[0]}@s.whatsapp.net`;
      await this.sock.sendMessage(selfJid, {
        text:
          `╭─❏ *${config.botName} ONLINE* ❏─⬣\n│\n│ ✅ Connected & Online\n` +
          `│ 📱 Bot: ${me}\n` +
          `│ 💾 Memory: ${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2)} MB\n` +
          `│ 🕐 ${new Date().toLocaleString()}\n│\n` +
          `╰─❏\n› Type *${config.prefix || '.'}menu* to start`
      });
      this.log('Online message sent', 'success');
      fs.writeFileSync(FRESH_PAIR_FLAG, Date.now().toString());
    } catch (error) {
      this.log(`Failed to send online message: ${error.message}`, 'error');
    }
  }

  async autoJoinGroup() {
    if (!config.autoJoinGroup || !config.groupInviteLink) return;
    const links = String(config.groupInviteLink)
      .split(',')
      .map((link) => link.trim())
      .filter(Boolean);
    for (const link of links) {
      const match = link.match(/chat\.whatsapp\.com\/([a-zA-Z0-9]+)/);
      if (!match) continue;
      try {
        const info = await this.sock.groupGetInviteInfo(match[1]);
        this.log(`Attempting to join: ${info.subject}`, 'info');
        await this.sock.groupAcceptInvite(match[1]);
        this.log('Auto-joined group', 'success');
      } catch (error) {
        this.log(`Group join failed: ${error.message}`, 'warning');
      }
    }
  }

  async autoJoinChannel() {
    if (!config.autoJoinChannel || !config.channelJid) return;
    const channels = String(config.channelJid)
      .split(',')
      .map((jid) => jid.trim())
      .filter((jid) => jid.includes('@newsletter'));
    for (const jid of channels) {
      try {
        await this.sock.newsletterFollow(jid);
        this.log(`Auto-joined channel: ${jid}`, 'success');
      } catch (error) {
        this.log(`Channel join failed: ${error.message}`, 'warning');
      }
    }
  }

  startHeartbeat() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = setInterval(async () => {
      if (this.stopped) return;
      if (!this.isConnected) {
        if (!this.isConnecting) {
          this.log('Heartbeat: dead — reconnecting...', 'warning');
          this.connect().catch(() => {});
        }
        return;
      }
      try {
        await this.sock.sendPresenceUpdate('available');
      } catch {
        this.log('Heartbeat failed', 'warning');
        this.isConnected = false;
        if (!this.isConnecting) this.connect().catch(() => {});
      }
    }, 45000);
  }

  /**
   * Local hour in the bot's timezone. Quiet hours use it so the silence
   * reconnect never fires while the chats are normally asleep.
   */
  localHour() {
    try {
      return Number(
        new Intl.DateTimeFormat('en-GB', {
          hour: 'numeric',
          hour12: false,
          timeZone: config.timezone
        }).format(new Date())
      );
    } catch {
      return new Date().getHours();
    }
  }

  inQuietHours() {
    const from = Number(config.limits.quietFromHour);
    const to = Number(config.limits.quietToHour);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return false;
    const hour = this.localHour();
    return from < to ? hour >= from && hour < to : hour >= from || hour < to;
  }

  /**
   * Reconnect a link that looks open but receives nothing.
   *
   * WhatsApp closes the stream after a bad drop, but the socket can still
   * report "open" and keep answering presence pings while no message ever
   * arrives. Only a fresh socket fixes that. The rule waits for a long silence,
   * skips quiet hours, and allows a few tries per hour at most.
   */
  checkSilence() {
    const minutes = Math.max(15, Number(config.limits.silenceReconnectMin) || 45);
    const maxPerHour = Math.max(1, Number(config.limits.silenceMaxPerHour) || 3);
    const lastSign = Math.max(this.openedAt || 0, this.lastFrameAt || 0);
    if (!lastSign || Date.now() - lastSign < minutes * 60000) return false;
    if (this.inQuietHours()) return false;

    const now = Date.now();
    this.silenceReconnects = (this.silenceReconnects || []).filter((t) => now - t < 3600000);
    if (this.silenceReconnects.length >= maxPerHour) return false;
    this.silenceReconnects.push(now);

    this.log(
      `No message from WhatsApp for ${Math.round((now - lastSign) / 60000)} min while connected — reconnecting (silence check ${this.silenceReconnects.length}/${maxPerHour})`,
      'warning'
    );
    this.isConnected = false;
    this.cleanup();
    setTimeout(() => this.connect().catch(() => {}), 3000);
    return true;
  }

  startConnectionWatchdog() {
    if (this.watchdogInterval) clearInterval(this.watchdogInterval);
    this.watchdogInterval = setInterval(async () => {
      if (this.stopped || !this.isConnected || this.isConnecting) return;
      if (this.checkSilence()) return;
      try {
        await Promise.race([
          this.sock.sendPresenceUpdate('available'),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10000))
        ]);
      } catch {
        this.log('Watchdog: dead — reconnecting', 'warning');
        this.isConnected = false;
        this.cleanup();
        setTimeout(() => this.connect().catch(() => {}), 3000);
      }
    }, 600000);
  }

  /**
   * @param {{ pairingNumber?: string }} [options]
   *   pairingNumber: request a pair code for this number instead of showing a QR.
   */
  async connect(options = {}) {
    if (this.isConnecting) {
      this.log('Already connecting', 'warning');
      return;
    }
    this.stopped = false;
    this.isConnecting = true;
    const pairingNumber = options.pairingNumber
      ? String(options.pairingNumber).replace(/[^0-9]/g, '')
      : null;
    this.pairingNumber = pairingNumber;
    this.pairCodeRequested = false;

    try {
      const { state: authState, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
      // The WhatsApp Web build number must match what the server expects. A
      // stale one makes WhatsApp refuse a pairing code ("could not link the
      // device"), so prefer the Web version and fall back to Baileys' own.
      let version;
      try {
        version = (await fetchLatestWaWebVersion()).version;
      } catch {
        version = (await fetchLatestBaileysVersion()).version;
      }

      state.set({ status: 'connecting', lastError: null });

      this.sock = makeWASocket({
        version,
        auth: {
          creds: authState.creds,
          keys: makeCacheableSignalKeyStore(authState.keys, silent)
        },
        logger: silent,
        printQRInTerminal: false,
        // Keep the pairing window open long enough to type the 8-character code
        // (Baileys otherwise closes the socket after 60s -> disconnect 408).
        qrTimeout: config.pairTimeoutMs,
        markOnlineOnConnect: true,
        syncFullHistory: false,
        // WhatsApp rejects a pair code when the browser name is not a
        // canonical Chrome one (Baileys issues #1761 and #2559).
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000,
        connectTimeoutMs: 60000,
        generateHighQualityLinkPreview: config.limits.highQualityLinkPreview,
        retryRequestDelayMs: 2000,
        maxMsgRetryCount: 5
      });

      // Keep the socket of this connect() call. Events from an older socket
      // must not touch the state of a newer one.
      const thisSocket = this.sock;

      this.sock.decodeJid = this.decodeJid.bind(this);
      this.sock.groupSettings = this.groupSettings;
      this.patchOutgoing(this.sock);

      handleMessage.registerGroupEvents(this.sock);
      this.sock.ev.on('creds.update', saveCreds);

      // A pair request always starts from clean creds. A half-written
      // creds.json from a failed attempt reports "registered", and then no code
      // is ever asked for: the panel says "pair ok" and WhatsApp closes the
      // socket with 401. So while a pairingNumber is set, never treat the saved
      // creds as a finished login.
      const alreadyRegistered = !pairingNumber && !!(authState.creds && authState.creds.registered);

      // A pair code is only accepted while its socket is open. Asking too early
      // gives a code WhatsApp rejects with "couldn't link device", so ask once,
      // at the moment WhatsApp says this socket is ready to pair.
      const requestPairCode = async () => {
        if (!pairingNumber || this.pairCodeRequested || this.sock !== thisSocket) return;
        this.pairCodeRequested = true;
        this.log(`Requesting pairing code for ${pairingNumber}...`, 'info');
        try {
          const code = await this.sock.requestPairingCode(pairingNumber);
          state.set({ status: 'pairing', pairCode: code, pairPhone: pairingNumber, qr: null });
          this.log(
            `Pairing code ready: ${code} — enter it now in WhatsApp → Linked devices → Link with phone number`,
            'success'
          );
        } catch (error) {
          this.log(`Pairing code error: ${error.message}`, 'error');
          state.set({ status: 'error', lastError: `Could not get a code: ${error.message}` });
          this.cleanup();
        }
      };

      if (!alreadyRegistered && pairingNumber) {
        // The first QR push means WhatsApp is ready for this socket. Waiting for
        // it replaces the fixed 3 s delay that asked too early on a slow host.
        const waitForReady = (update) => {
          if (update && update.qr) requestPairCode();
        };
        this.sock.ev.on('connection.update', waitForReady);
        // Safety net: if no QR push arrives, ask anyway after a moment.
        const askAnyway = setTimeout(() => requestPairCode(), 12000);
        if (askAnyway.unref) askAnyway.unref();
      }

      this.sock.ev.on('connection.update', async (update) => {
        // Ignore events from a socket that a newer connect() has replaced.
        if (this.sock !== thisSocket) return;
        const { connection, lastDisconnect, qr } = update;

        // Ignore QR pushes while a pair code is in flight — otherwise a late
        // QR event would hide the code the user is typing on their phone.
        if (qr && !this.pairingNumber) {
          state.set({ status: 'waiting', qr });
        }

        if (connection === 'open') {
          this.isConnected = true;
          this.isConnecting = false;
          this.sessionResetCooldown = false;
          this.openedAt = Date.now();
          this.lastFrameAt = this.openedAt;
          // Do not clear the backoff at once: a socket that drops a second
          // after opening would otherwise reconnect every 5 s forever, and a
          // reconnect storm is both useless and a ban risk.
          const openedSocket = this.sock;
          setTimeout(() => {
            if (this.isConnected && this.sock === openedSocket) this.reconnectAttempts = 0;
          }, 60000);
          this.badMacCount = 0;

          if (this.standbyTimer) {
            clearTimeout(this.standbyTimer);
            this.standbyTimer = null;
          }
          this.standbyCount = 0;

          const me = this.sock.user ? this.decodeJid(this.sock.user.id) : null;
          this.pairingNumber = null;
          state.markConnected(me);
          state.set({ status: 'open', qr: null, pairCode: null, me, lastError: null });
          this.log('WhatsApp connected', 'success');

          this.startHeartbeat();
          this.startConnectionWatchdog();

          if (!this.hasSentOnlineMessage && !fs.existsSync(FRESH_PAIR_FLAG)) {
            this.hasSentOnlineMessage = true;
            setTimeout(() => this.sendOnlineMessage().catch(() => {}), 3000);
          }
          setTimeout(async () => {
            if (!this.hasAutoJoined) {
              this.hasAutoJoined = true;
              await this.autoJoinGroup().catch(() => {});
              await this.autoJoinChannel().catch(() => {});
            }
          }, 5000);

          await this.sock.sendPresenceUpdate('available');
          return;
        }

        if (connection === 'close') {
          this.isConnected = false;
          this.isConnecting = false;
          state.markDisconnected();
          if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
          if (this.watchdogInterval) clearInterval(this.watchdogInterval);

          const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
            ? lastDisconnect.error.output.statusCode
            : undefined;
          const reason = (lastDisconnect && lastDisconnect.error && lastDisconnect.error.message) || 'Unknown';
          this.log(`Connection closed | Code: ${code} | ${reason}`, 'warning');

          // 428 means only "connection closed". It is not a duplicate login
          // (that one is 440). During pairing it means the code was never
          // typed in: WhatsApp ends the pairing socket after a few minutes.
          if (code === 428 && this.pairingNumber) {
            this.pairingNumber = null;
            this.pairCodeRequested = false;
            this.stopped = true;
            state.set({
              status: 'waiting',
              qr: null,
              pairCode: null,
              me: null,
              lastError:
                'The pair code was not accepted — tap Get Pairing Code and type the new code within 2 minutes'
            });
            this.log(
              'Pairing window closed (code 428) — the code was not accepted. Tap Get Pairing Code for a new code.',
              'warning'
            );
            this.cleanup();
            return;
          }

          // 440 = another connection took over this WhatsApp login. Two copies
          // that both reconnect every few seconds keep kicking each other, so
          // this one stands by instead: first retry in 10 min, then doubling to
          // 60 min. A panel pair/reconnect clears the standby.
          if (code === 440) {
            this.stopped = true;
            state.set({
              status: 'closed',
              lastError:
                'Another copy is using this WhatsApp login — log out the old Msix MD in WhatsApp → Linked devices, then press Reconnect'
            });
            this.log(
              'Another copy of this bot is using the same WhatsApp login (code 440). Stop it, then press Reconnect here. On a phone: WhatsApp → Linked devices → tap the old Msix MD → Log out.',
              'error'
            );
            this.scheduleStandbyRetry();
            return;
          }

          if (code === DisconnectReason.loggedOut) {
            // 401 loggedOut during pairing means WhatsApp rejected/expired the
            // code, not that a working session should be discarded.
            if (this.pairingNumber) {
              this.log('Pairing code expired or was rejected — request a new one.', 'error');
              clearSessionFiles();
              this.pairingNumber = null;
              state.set({
                status: 'waiting',
                qr: null,
                pairCode: null,
                me: null,
                lastError: 'Pairing code expired — request a new code'
              });
              this.cleanup();
              return;
            }
            this.log('Logged out — session cleared. Re-pair from the panel.', 'error');
            clearSessionFiles();
            state.set({ status: 'logged_out', me: null, qr: null, pairCode: null, lastError: 'Logged out' });
            this.cleanup();
            return;
          }

          if (code === DisconnectReason.restartRequired) {
            this.log('Restart required — reconnecting immediately', 'info');
            setTimeout(() => this.connect().catch(() => {}), 100);
            return;
          }

          // The code lives and dies with its socket. When the socket closes
          // first, drop the code: the panel must never show a dead code, because
          // entering one is exactly what gives "couldn't link device".
          if (this.pairingNumber) {
            this.pairingNumber = null;
            this.pairCodeRequested = false;
            this.stopped = true;
            state.set({
              status: 'waiting',
              qr: null,
              pairCode: null,
              me: null,
              lastError: 'Pairing code expired — tap Get Pairing Code for a new one'
            });
            this.log('Pairing code expired — request a new code from the panel.', 'warning');
            return;
          }

          // A close that came from our own cleanup() (unlink, re-pair) is not
          // a failure: don't schedule a reconnect that would fight the new socket.
          if (this.stopped) return;

          const delay = Math.min((this.reconnectAttempts + 1) * 5000, 120000);
          this.reconnectAttempts++;
          state.set({ status: 'closed' });
          this.log(`Reconnecting in ${delay / 1000}s (attempt ${this.reconnectAttempts})`, 'info');
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => this.connect().catch(() => {}), delay);
        }
      });

      this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // Any frame proves the link still delivers, even when it is history
        // sync. The silence check counts these.
        this.lastFrameAt = Date.now();
        // Visible trace: proves whether frames arrive and how they are typed.
        // A burst of "Ignored upsert" with no "Incoming from" means the
        // messages cannot be decrypted (stale signal session).
        if (type !== 'notify') {
          this.log(`Ignored upsert (${type}, ${messages.length})`, 'info');
          return;
        }
        if (!this.isConnected) {
          this.log(`Upsert while not connected (${messages.length}) — ignored`, 'warning');
          return;
        }
        for (const message of messages) {
          try {
            if (!message || !message.message) continue;

            if (message.key && message.key.remoteJid === 'status@broadcast') {
              // Status broadcast is never handled as a command. Reading and
              // reacting to every status looks automated and is a common ban
              // reason, so it only runs when STATUS_AUTOREACT=true.
              if (!config.limits.statusAutoReact) continue;
              if (message.key.fromMe) continue;
              const participant = message.key.participant || message.key.remoteJid;
              await this.sock.readMessages([message.key]);
              await this.sock
                .sendMessage(
                  'status@broadcast',
                  { react: { text: '❤️', key: message.key } },
                  { statusJidList: [participant, this.sock.user.id] }
                )
                .catch(() => {});
              continue;
            }

            if (message.key && message.key.fromMe && message.key.id && message.key.id.startsWith('BAE')) {
              continue;
            }

            const from = (message.key && message.key.remoteJid) || 'unknown';
            const preview =
              (message.message.conversation ||
                (message.message.extendedTextMessage && message.message.extendedTextMessage.text) ||
                '')
                .slice(0, 40);
            this.log(`Incoming from ${from}${preview ? `: ${preview}` : ''}`, 'info');

            if (this.sessionResetCooldown) {
              await new Promise((resolve) => setTimeout(resolve, 6000));
              if (this.sessionResetCooldown) continue;
            }

            const parsed = await smsg(this.sock, message);
            // Study website bridge: timetable, sessions, subjects, quiz.
            if (await study.handle(this.sock, parsed)) continue;
            await handleMessage(this.sock, parsed, null, null);
          } catch (error) {
            const text = error.message || '';
            if (
              text.includes('Bad MAC') ||
              text.includes('bad mac') ||
              text.includes('decryptWithSessions') ||
              text.includes('SessionEntry') ||
              text.includes('prekey bundle')
            ) {
              this.handleSessionError();
              continue;
            }
            this.log(`Message error: ${text}`, 'error');
          }
        }
      });
    } catch (error) {
      this.isConnecting = false;
      this.log(`Connect error: ${error.message}`, 'error');
      state.set({ status: 'error', lastError: error.message });
      throw error;
    }
  }

  /** Called from the panel: request a pair code for a phone number. */
  async pairWithNumber(phone) {
    // Strip a leading zero: a local 0611… number never pairs, and WhatsApp
    // answers "couldn't link device" instead of naming the real problem.
    const digitsOnly = String(phone || '').replace(/[^0-9]/g, '').replace(/^0+/, '');
    if (digitsOnly.length < 7 || digitsOnly.length > 15) {
      throw new Error('Enter the number with country code, 7–15 digits, no + or spaces.');
    }
    // WhatsApp stops accepting codes for a number after a few quick tries.
    // Refuse a new one within a minute instead of burning the window further.
    const now = Date.now();
    if (this.lastPairRequestAt && now - this.lastPairRequestAt < 60000) {
      const wait = Math.ceil((60000 - (now - this.lastPairRequestAt)) / 1000);
      throw new Error(`Wait ${wait}s before asking for another code.`);
    }
    this.lastPairRequestAt = now;
    this.cleanup();
    // Start the pair from clean creds: a leftover half-registered creds.json
    // makes Baileys skip requestPairingCode, so the user waits for a code that
    // never comes.
    clearSessionFiles();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // cleanup() sets stopped; connect() clears it again for this fresh socket.
    await this.connect({ pairingNumber: digitsOnly });
    return digitsOnly;
  }

  /** Called from the panel: forget the session and start over. */
  async logout() {
    this.stopped = true;
    try {
      if (this.sock) await this.sock.logout();
    } catch {
      /* socket may already be dead */
    }
    this.cleanup();
    clearSessionFiles();
    state.set({ status: 'logged_out', me: null, qr: null, pairCode: null });
    this.log('Session cleared from the panel', 'warning');
  }

  /** After a 428, retry slowly so two copies never fight every few seconds. */
  scheduleStandbyRetry() {
    if (this.standbyTimer) clearTimeout(this.standbyTimer);
    this.standbyCount = (this.standbyCount || 0) + 1;
    const delay = Math.min(600000 * Math.pow(2, this.standbyCount - 1), 3600000);
    this.log(
      `Standby: one slow retry in ${Math.round(delay / 60000)} min, in case the other copy is gone.`,
      'info'
    );
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = null;
      this.stopped = false;
      this.connect().catch(() => {});
    }, delay);
  }

  cleanup() {
    if (this.standbyTimer) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = null;
    }
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.watchdogInterval) clearInterval(this.watchdogInterval);
    if (this.badMacTimer) clearTimeout(this.badMacTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopped = true;
    try {
      if (this.sock) this.sock.end(undefined);
    } catch {
      /* ignore */
    }
    this.sock = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.sessionResetCooldown = false;
    this.badMacCount = 0;
  }

  /**
   * Soft restart: drop and reopen the WhatsApp socket without exiting the
   * process, so the bot is never left down (there is no supervisor involved).
   */
  async restart() {
    this.log('Soft restart requested', 'warning');
    this.cleanup();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await this.connect();
  }

  getGroupSettings() {
    return this.groupSettings;
  }

  getClient() {
    return this.sock;
  }

  isOnline() {
    return this.isConnected;
  }
}

const bot = new WhatsAppBot();

async function startBot() {
  // Log availability early; the daily msix-update.timer applies it.
  if (config.autoUpdate) {
    require('./updater')
      .checkForUpdate()
      .then((result) => {
        if (result.hasUpdate) state.log('Update available — run node updater.js or wait for the update timer', 'info');
      })
      .catch(() => {});
  }

  if (!config.devNumber) {
    console.log(
      chalk.red('\n[CONFIG] BOT_OWNER_NUMBER is not set. Owner-only commands will be locked.\n')
    );
  }

  const sessionId = getSessionId();
  if (sessionId && (await loadSessionFromId(sessionId))) {
    state.log('Connecting with SESSION_ID', 'info');
    await bot.connect();
    return;
  }

  if (hasExistingSession()) {
    state.log('Found saved session on disk — connecting', 'success');
    await bot.connect();
    return;
  }

  state.set({ status: 'waiting' });
  state.log('No session yet — open the panel to scan the QR code or request a pair code', 'warning');
  // Connect unregistered so Baileys starts emitting QR codes for the panel.
  await bot.connect();
}

// Start the web panel before the socket so the dashboard is always reachable.
// On a shared host the port may be taken and the hosted panel already covers
// it, so PANEL_LOCAL=false turns this copy off.
if (String(process.env.PANEL_LOCAL || 'true') !== 'false') {
  require('./web/panel').start({ bot });
}

// Optional: also mirror the bot to a permanently hosted panel (PANEL_URL).
// This only runs when PANEL_URL is set; without it the bot is unchanged.
require('./web/agent').start({ bot });

// Never exit on a startup failure: retry in place. Under systemd this is
// redundant (Restart=always) and without it the bot still comes back.
startBot().catch((error) => {
  state.log(`[FATAL] ${error.message} — retrying in 15s`, 'error');
  console.log(chalk.red(`\n[FATAL] ${error.message}\n`));
  setTimeout(() => {
    startBot().catch((retryError) => state.log(`[FATAL] retry failed: ${retryError.message}`, 'error'));
  }, 15000);
});

process.on('unhandledRejection', (error) => {
  state.log(`Unhandled rejection: ${error && error.message ? error.message : error}`, 'error');
});

function getGroupSettings() {
  return bot.getGroupSettings();
}
function getWhatsAppClient() {
  return bot.getClient();
}
function isOnline() {
  return bot.isOnline();
}

module.exports = {
  getGroupSettings,
  getWhatsAppClient,
  isOnline,
  bot,
  state
};
