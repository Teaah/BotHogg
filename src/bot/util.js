// Small shared helpers.

// Per-command cooldowns, shared by everyone or per user.
class Cooldowns {
  constructor() { this.last = new Map(); }
  key(name, shared, user) { return shared ? name : `${name}:${user}`; }
  active(name, seconds, shared, user) {
    if (!seconds) return false;
    const t = this.last.get(this.key(name, shared, user)) || 0;
    return Date.now() - t < seconds * 1000;
  }
  hit(name, shared, user) { this.last.set(this.key(name, shared, user), Date.now()); }
}

function parseTime(hhmmss) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(hhmmss || '').trim());
  if (!m) return null;
  const t = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  return t[0] < 24 && t[1] < 60 && t[2] < 60 ? t : null;
}

// The most recent moment (at or before now) that the clock showed hhmmss.
function lastOccurrence(hhmmss, now = new Date()) {
  const t = parseTime(hhmmss);
  if (!t) return null;
  const d = new Date(now);
  d.setHours(t[0], t[1], t[2], 0);
  if (d > now) d.setDate(d.getDate() - 1);
  return d;
}

class Scheduler {
  constructor(onError) { this.handles = []; this.onError = onError; this.stopped = false; this.lastError = new Map(); }
  wrap(name, fn) {
    return async () => {
      if (this.stopped) return;
      try {
        await fn();
        this.lastError.delete(name);
      } catch (e) {
        if (this.stopped) return;
        if (this.lastError.get(name) !== e.message) this.onError(name, e);
        this.lastError.set(name, e.message);
      }
    };
  }
  every(name, seconds, initialSeconds, fn) {
    const run = this.wrap(name, fn);
    const t = setTimeout(() => {
      run();
      this.handles.push({ i: setInterval(run, seconds * 1000) });
    }, initialSeconds * 1000);
    this.handles.push({ t });
  }
  // Run fn once a day at hh:mm:ss local time. Checks the wall clock every `checkMs` instead of
  // relying on one long timer, so it still fires after the PC sleeps, the clock changes or
  // daylight saving shifts. A run missed during sleep happens right after waking.
  daily(name, hhmmss, fn, { checkMs = 15000, now = () => new Date() } = {}) {
    const t = parseTime(hhmmss);
    if (!t) { this.onError(name, new Error(`invalid time "${hhmmss}"`)); return; }
    const run = this.wrap(name, fn);
    const nextAfter = (from) => {
      const next = new Date(from);
      next.setHours(t[0], t[1], t[2], 0);
      if (next <= from) next.setDate(next.getDate() + 1);
      return next.getTime();
    };
    let due = nextAfter(now());
    let running = false;
    const i = setInterval(async () => {
      const current = now();
      if (running || current.getTime() < due) return;
      running = true;
      due = nextAfter(current);
      try { await run(); } finally { running = false; }
    }, checkMs);
    this.handles.push({ i });
  }
  clear() {
    this.stopped = true;
    for (const h of this.handles) { if (h.t) clearTimeout(h.t); if (h.i) clearInterval(h.i); }
    this.handles = [];
  }
}

class SendQueue {
  constructor(send, { intervalMs = 1600, maxBacklog = 8, onDrop = () => {} } = {}) {
    this.send = send;
    this.intervalMs = intervalMs;
    this.maxBacklog = maxBacklog;
    this.onDrop = onDrop;
    this.queue = [];
    this.timer = null;
    this.lastSent = 0;
  }
  push(text) {
    if (!text) return false;
    if (this.queue.length >= this.maxBacklog) { this.onDrop(text); return false; }
    this.queue.push(text);
    this.pump();
    return true;
  }
  pump() {
    if (this.timer || !this.queue.length) return;
    const wait = Math.max(0, this.lastSent + this.intervalMs - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      const text = this.queue.shift();
      this.lastSent = Date.now();
      Promise.resolve().then(() => this.send(text)).catch(() => {});
      this.pump();
    }, wait);
  }
  clear() { clearTimeout(this.timer); this.timer = null; this.queue = []; }
}

// fetch() with a timeout, so a server that never answers can't stall the bot.
async function request(url, opts = {}, timeoutMs = 15000) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error(`${new URL(url).host} did not respond in ${timeoutMs / 1000}s`);
    throw new Error(`Could not reach ${new URL(url).host}: ${e.cause?.code || e.message}`);
  }
}

const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const spelled = (word) => word.toUpperCase().split('').join('-');

module.exports = { Cooldowns, Scheduler, SendQueue, parseTime, lastOccurrence, request, randInt, escapeRe, spelled };
