// Persistent bot data (balances, daily claims, correction counters). No secrets here.
//
// Everything is keyed by the viewer's permanent Twitch user ID, so renaming an account keeps its coins.
// `users` remembers the latest login for each ID (for !top and name lookups).
const fs = require('fs');
const path = require('path');

const VERSION = 2;
const BACKUP_RE = /^data-\d{4}-\d{2}-\d{2}\.json$/;

const readJson = (file) => {
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a data file');
  return v;
};

class Store {
  // onError(e) is called if a background save fails (e.g. disk full), instead of crashing.
  constructor(file, { onError = () => {} } = {}) {
    this.file = file;
    this.onError = onError;
    this.recovery = null; // set when data.json was unreadable: { corruptCopy, restoredFrom }
    this.data = {
      version: VERSION,
      currency: { amount: {}, usedDaily: {}, lastDailyReset: null },
      counters: {},
      users: {}
    };
    const loaded = this.load();
    if (loaded) {
      const d = this.data;
      d.currency.amount = loaded.currency?.amount || {};
      d.currency.usedDaily = loaded.currency?.usedDaily || {};
      d.currency.lastDailyReset = loaded.currency?.lastDailyReset || null;
      d.counters = loaded.counters || {};
      d.users = loaded.users || {};
    }
    this.byLogin = new Map(Object.entries(this.data.users).map(([id, login]) => [login, id]));
    this.timer = null;
    if (this.recovery) this.flush(); // replace the broken file right away
  }

  // Read data.json. If it exists but can't be read, never start from empty and overwrite it:
  // keep the broken file aside and fall back to the newest readable daily backup.
  load() {
    if (!fs.existsSync(this.file)) return null;
    try {
      return readJson(this.file);
    } catch {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const corruptCopy = this.file.replace(/\.json$/, '') + `.corrupt-${stamp}.json`;
      try { fs.renameSync(this.file, corruptCopy); } catch { /* leave it in place */ }
      const dir = path.join(path.dirname(this.file), 'backups');
      const backups = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => BACKUP_RE.test(f)).sort().reverse() : [];
      for (const name of backups) {
        try {
          const data = readJson(path.join(dir, name));
          this.recovery = { corruptCopy, restoredFrom: name };
          return data;
        } catch { /* try an older one */ }
      }
      this.recovery = { corruptCopy, restoredFrom: null };
      return null;
    }
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try { this.flush(); } catch (e) { this.onError(e); }
    }, 500);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  // ---------- Users ----------

  // Record (or update, after a rename) the login for a user ID.
  // Call it whenever an ID and login are seen together.
  remember(id, login) {
    id = String(id);
    login = String(login).toLowerCase();
    const old = this.data.users[id];
    if (old === login) return;
    if (old && this.byLogin.get(old) === id) this.byLogin.delete(old);
    this.data.users[id] = login;
    this.byLogin.set(login, id);
    this.save();
  }

  idOf(login) { return this.byLogin.get(String(login).toLowerCase()) || null; }
  loginOf(id) { return this.data.users[String(id)] || String(id); }

  // ---------- Coins ----------

  balance(id) { return this.data.currency.amount[String(id)] || 0; }

  addCoins(id, n) {
    const key = String(id);
    const value = Math.max(0, this.balance(key) + Math.trunc(n));
    this.data.currency.amount[key] = value;
    this.save();
    return value;
  }

  transfer(fromId, toId, n) {
    this.addCoins(fromId, -n);
    return this.addCoins(toId, n);
  }

  usedDaily(id) { return !!this.data.currency.usedDaily[String(id)]; }
  markDaily(id) { this.data.currency.usedDaily[String(id)] = true; this.save(); }

  resetDaily(at = new Date()) {
    this.data.currency.usedDaily = {};
    this.data.currency.lastDailyReset = at.toISOString();
    this.save();
  }

  catchUpDaily(lastScheduled) {
    if (!lastScheduled) return false;
    const last = Date.parse(this.data.currency.lastDailyReset || '') || 0;
    if (last >= lastScheduled.getTime()) return false;
    // First run with no record: just start tracking without wiping claims.
    if (!last && !Object.keys(this.data.currency.usedDaily).length) {
      this.data.currency.lastDailyReset = lastScheduled.toISOString();
      this.save();
      return false;
    }
    this.resetDaily(lastScheduled);
    return true;
  }

  top(n) {
    return Object.entries(this.data.currency.amount)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([id, v]) => [this.loginOf(id), v]);
  }

  count(word, id) {
    const w = word.toLowerCase();
    const map = (this.data.counters[w] ||= {});
    const key = String(id);
    map[key] = (map[key] || 0) + 1;
    this.save();
    return { mine: map[key], total: Object.values(map).reduce((a, b) => a + b, 0) };
  }
}

module.exports = { Store };
