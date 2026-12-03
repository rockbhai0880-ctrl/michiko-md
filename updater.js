'use strict';

/**
 * Auto-update for YOUR fork — not the upstream author's repo.
 *
 * The original updater downloaded github.com/shefzy-tech/michiko-md and copied
 * it over this folder, which could overwrite your own code. This one only does
 * a fast-forward `git pull` from the repo you configure, refuses to run when
 * the working tree has local changes (so nothing uncommitted is ever lost),
 * leaves .env and database/ alone, and then restarts the service.
 *
 * Enable it with AUTO_UPDATE=true in .env. It is also runnable directly:
 *   node updater.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const APP_DIR = __dirname;
const VERSION_FILE = path.join(APP_DIR, 'version.json');

const REPO = process.env.UPDATE_REPO || 'rockbhai0880-ctrl/michiko-md';
const BRANCH = process.env.UPDATE_BRANCH || 'main';
const UNIT = process.env.UPDATE_UNIT || 'msix';
const REMOTE = process.env.UPDATE_REMOTE || 'origin';
const enabled = String(process.env.AUTO_UPDATE || 'false') === 'true';

const LOCK_FILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'];

function getLocalVersion() {
  try {
    return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf-8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    cwd: APP_DIR,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  }).trim();
}

function isGitRepo() {
  try {
    git(['rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

function hasLocalChanges() {
  try {
    return git(['status', '--porcelain']) !== '';
  } catch {
    return true;
  }
}

function hasRemote() {
  try {
    return git(['remote']).split('\n').includes(REMOTE);
  } catch {
    return false;
  }
}

/** @returns {{hasUpdate: boolean, local: string, remote?: string, disabled?: boolean, reason?: string, error?: string}} */
async function checkForUpdate() {
  const local = getLocalVersion();
  if (!enabled) return { hasUpdate: false, local, disabled: true };
  if (!isGitRepo()) return { hasUpdate: false, local, disabled: true, reason: 'not a git checkout' };
  if (!hasRemote()) return { hasUpdate: false, local, reason: `no "${REMOTE}" remote` };

  try {
    git(['fetch', '--quiet', REMOTE, BRANCH]);
    const head = git(['rev-parse', 'HEAD']);
    const remote = git(['rev-parse', `${REMOTE}/${BRANCH}`]);
    return { hasUpdate: head !== remote, local, remote, repo: REPO, branch: BRANCH };
  } catch (error) {
    return { hasUpdate: false, local, error: error.message };
  }
}

function restartService() {
  const which = spawnSync('sh', ['-lc', 'command -v systemctl'], { encoding: 'utf-8' });
  if (which.status === 0 && which.stdout.trim()) {
    const result = spawnSync('systemctl', ['restart', UNIT], { encoding: 'utf-8' });
    if (result.status === 0) return 'systemd';
  }

  // No systemd: start a detached replacement so the bot does not stay down.
  const child = spawn(process.execPath, [path.join(APP_DIR, 'index.js')], {
    cwd: APP_DIR,
    detached: true,
    stdio: 'inherit',
    env: process.env
  });
  child.unref();
  return 'spawn';
}

/**
 * Pulls a fast-forward update and optionally restarts.
 * @param {{restart?: boolean}} [options]
 */
async function performUpdate(options = {}) {
  const shouldRestart = options.restart !== false;
  if (!enabled) return { success: false, disabled: true };
  if (!isGitRepo()) return { success: false, reason: 'not a git checkout' };
  if (!hasRemote()) return { success: false, reason: `no "${REMOTE}" remote` };
  if (hasLocalChanges()) {
    // Your edits win: never overwrite uncommitted work.
    return { success: false, reason: 'local changes present — update skipped' };
  }

  try {
    const before = git(['rev-parse', 'HEAD']);
    git(['fetch', '--quiet', REMOTE, BRANCH]);
    git(['merge', '--ff-only', `${REMOTE}/${BRANCH}`]);
    const after = git(['rev-parse', 'HEAD']);
    const changed = before !== after;

    let depsInstalled = false;
    if (changed) {
      const diff = git(['diff', '--name-only', before, after]).split('\n');
      if (diff.some((file) => LOCK_FILES.includes(file))) {
        spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
          cwd: APP_DIR,
          stdio: 'inherit'
        });
        depsInstalled = true;
      }
    }

    let restarted = null;
    if (changed && shouldRestart) restarted = restartService();

    return {
      success: true,
      changed,
      depsInstalled,
      restarted,
      local: getLocalVersion(),
      reason: changed ? null : 'already up to date'
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

module.exports = { checkForUpdate, performUpdate, getLocalVersion };

// `node updater.js` — used by deploy/msix-update.service and by hand.
if (require.main === module) {
  (async () => {
    const result = await performUpdate({ restart: true });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.success ? 0 : 1;
  })();
}
