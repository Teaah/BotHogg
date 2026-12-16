// Electron main process: window, settings, encrypted Twitch login / key storage, bot lifecycle.
const { app, BrowserWindow, ipcMain, safeStorage, shell, powerMonitor, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { Bot } = require('../bot');
const { mergeSettings } = require('../bot/defaults');
const { TwitchAuth, startDeviceLogin } = require('../bot/twitchauth');
const { request } = require('../bot/util');

let win = null;
let bot = null;
let twitchLogin; // { clientId, accessToken, refreshToken, expiresAt, login } from Connect with Twitch
let pendingLogin = null;
let sleepBlocker = null; // keeps Windows from sleeping while the bot runs

const dataDir = () => app.getPath('userData');
const settingsFile = () => path.join(dataDir(), 'settings.json');
const keysFile = () => path.join(dataDir(), 'keys.bin');
const dataFile = () => path.join(dataDir(), 'data.json');
const twitchFile = () => path.join(dataDir(), 'twitch.bin');
const logDir = () => path.join(dataDir(), 'logs');

// ---------- Log files ----------
// Every activity-log line is also appended to logs/bot-YYYY-MM-DD.log (last 14 days kept), so a
// problem during a stream can be looked into afterwards. Lines arrive already redacted by Bot.log.
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function writeLog(entry) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    fs.appendFileSync(path.join(logDir(), `bot-${localDate()}.log`), `${entry.time} ${entry.level.toUpperCase().padEnd(5)} [${entry.source}] ${entry.text}\n`);
  } catch { /* logging must never break the bot */ }
}

function pruneLogs(keep = 14) {
  try {
    const old = fs.readdirSync(logDir()).filter((f) => /^bot-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort().slice(0, -keep);
    for (const f of old) fs.unlinkSync(path.join(logDir(), f));
  } catch { /* no logs yet */ }
}

// Log from the app itself (outside the bot): file + activity panel, with secrets redacted when a bot is running.
function appLog(level, text) {
  if (bot) return bot.log(level, 'app', text);
  const entry = { time: new Date().toISOString(), level, source: 'app', text: String(text) };
  writeLog(entry);
  send('log', entry);
}

// An unexpected error anywhere in the main process is logged instead of killing the bot mid-stream.
process.on('uncaughtException', (e) => appLog('error', `Unexpected error: ${e?.stack || e}`));
process.on('unhandledRejection', (e) => appLog('error', `Unhandled error: ${e?.stack || e}`));

function loadSettings() {
  if (!fs.existsSync(settingsFile())) return mergeSettings(null);
  try {
    return mergeSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')));
  } catch (e) {
    appLog('error', `settings.json could not be read (${e.message}); using defaults until you save Settings`);
    return mergeSettings(null);
  }
}

// Write via a temp file and rename, so a crash mid-write can't leave a half-written file.
function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

// ---------- Encrypted storage (Windows DPAPI through Electron safeStorage) ----------

async function canEncrypt() {
  try { return await safeStorage.isAsyncEncryptionAvailable(); } catch { return false; }
}

// Encrypt `value` as JSON into `file`, or delete the file when value is null.
async function saveEncrypted(file, value) {
  if (value == null) { if (fs.existsSync(file)) fs.unlinkSync(file); return; }
  if (!(await canEncrypt())) return;
  writeFileAtomic(file, await safeStorage.encryptStringAsync(JSON.stringify(value)));
}

// Decrypt a JSON file written by saveEncrypted. null if missing or unreadable.
// If Windows rotated the key, the file is re-encrypted with the new one.
async function loadEncrypted(file) {
  if (!fs.existsSync(file) || !(await canEncrypt())) return null;
  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(fs.readFileSync(file));
    const value = JSON.parse(result);
    if (shouldReEncrypt) await saveEncrypted(file, value).catch(() => {});
    return value;
  } catch {
    return null;
  }
}

const loadSavedKeys = () => loadEncrypted(keysFile());

// The Twitch login (with its refresh token) is kept encrypted with the Windows account, so the
// bot can renew its token on its own. Without encryption it lasts until the app closes.
async function loadTwitchLogin() {
  if (twitchLogin === undefined) twitchLogin = await loadEncrypted(twitchFile());
  return twitchLogin;
}

async function saveTwitchLogin() {
  try {
    await saveEncrypted(twitchFile(), twitchLogin);
  } catch (e) {
    appLog('warn', `Could not save the Twitch login: ${e.message}`);
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 760,
    minHeight: 560,
    title: 'King Bothogg',
    autoHideMenuBar: true,
    backgroundColor: '#141418',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // If the window's page crashes, reload it. The bot runs in this process and keeps going.
  win.webContents.on('render-process-gone', (_e, d) => {
    appLog('error', `The window crashed (${d.reason}); reloading it. The bot kept running.`);
    if (!win.isDestroyed()) win.reload();
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

ipcMain.handle('init', async () => ({
  settings: loadSettings(),
  savedKeys: await loadSavedKeys(),
  twitch: (await loadTwitchLogin()) ? { login: twitchLogin.login } : null,
  canEncrypt: await canEncrypt(),
  version: app.getVersion(),
  dataDir: dataDir(),
  running: !!bot?.running,
  status: bot?.status || null
}));

ipcMain.handle('settings:save', (_e, settings) => {
  const merged = mergeSettings(settings);
  writeFileAtomic(settingsFile(), JSON.stringify(merged, null, 2));
  return merged;
});

ipcMain.handle('bot:start', async (_e, { keys, remember }) => {
  if (bot?.running) return { ok: false, error: 'Already running' };
  const clean = {
    twitchToken: String(keys?.twitchToken || ''),
    riotKey: String(keys?.riotKey || '')
  };
  // Prefer the self-renewing login; fall back to a pasted token.
  let twitchAuth = null;
  if (await loadTwitchLogin()) {
    twitchAuth = new TwitchAuth(twitchLogin, {
      onChange: (t) => { twitchLogin = { ...twitchLogin, ...t }; saveTwitchLogin(); }
    });
  } else if (clean.twitchToken.trim()) {
    twitchAuth = TwitchAuth.fromToken(clean.twitchToken);
  }
  if (!twitchAuth) return { ok: false, error: 'Connect with Twitch first (or paste a token).' };

  bot = new Bot({ dataFile: dataFile() });
  bot.on('log', (entry) => { writeLog(entry); send('log', entry); });
  bot.on('status', (s) => send('status', s));
  try {
    await bot.start({ twitchAuth, riotKey: clean.riotKey }, loadSettings());
  } catch (e) {
    bot = null;
    return { ok: false, error: e.message };
  }
  // A sleeping PC means a dead bot mid-stream, so keep Windows awake (the screen may still turn off).
  if (sleepBlocker === null) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  // Only remember keys that actually worked.
  try {
    await saveEncrypted(keysFile(), remember ? clean : null);
  } catch (e) {
    return { ok: true, warning: `Bot is running, but the keys could not be saved: ${e.message}` };
  }
  return { ok: true };
});

async function stopBot() {
  if (sleepBlocker !== null) { powerSaveBlocker.stop(sleepBlocker); sleepBlocker = null; }
  if (bot) { const b = bot; await b.stop().catch((e) => appLog('error', `Stop failed: ${e.message}`)); bot = null; }
}

ipcMain.handle('bot:stop', async () => {
  await stopBot();
  return { ok: true };
});

ipcMain.handle('keys:forget', () => {
  try {
    if (fs.existsSync(keysFile())) fs.unlinkSync(keysFile());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('twitch:connect', async () => {
  if (bot?.running) return { ok: false, error: 'Stop the bot before changing the Twitch login.' };
  pendingLogin?.cancel();
  const clientId = loadSettings().twitchClientId.trim();
  let login;
  try {
    login = await startDeviceLogin(clientId);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  pendingLogin = login;
  shell.openExternal(login.verificationUri);
  login.poll().then(async (tokens) => {
    if (pendingLogin !== login) return;
    pendingLogin = null;
    const v = await request('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${tokens.accessToken}` } });
    const info = v.ok ? await v.json() : {};
    twitchLogin = { ...tokens, login: info.login || '?' };
    await saveTwitchLogin();
    send('twitch:auth', { login: twitchLogin.login });
  }).catch((e) => {
    if (pendingLogin === login) pendingLogin = null;
    if (e.message !== 'Cancelled') send('twitch:auth', { error: e.message });
  });
  return { ok: true, userCode: login.userCode, verificationUri: login.verificationUri };
});

ipcMain.handle('twitch:cancel', () => {
  pendingLogin?.cancel();
  pendingLogin = null;
  return { ok: true };
});

ipcMain.handle('twitch:disconnect', async () => {
  if (bot?.running) return { ok: false, error: 'Stop the bot before disconnecting Twitch.' };
  twitchLogin = null;
  await saveTwitchLogin();
  return { ok: true };
});

ipcMain.handle('data:open', () => shell.openPath(dataDir()));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(() => {
    pruneLogs();
    createWindow();
    // Sleep is blocked while running, but a forced sleep (lid closed, power button) can still happen.
    powerMonitor.on('suspend', () => { if (bot) appLog('warn', 'The PC is going to sleep; the bot will reconnect when it wakes'); });
    powerMonitor.on('resume', () => { if (bot) appLog('info', 'The PC woke up; reconnecting'); });
  });
}

let quitting = false;
app.on('before-quit', async (e) => {
  if (bot?.running && !quitting) {
    e.preventDefault();
    quitting = true;
    await stopBot();
    app.quit();
  }
});
app.on('window-all-closed', () => app.quit());
