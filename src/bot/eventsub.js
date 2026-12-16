const { EventEmitter } = require('events');
const WebSocket = require('ws');

const URL = 'wss://eventsub.wss.twitch.tv/ws';

class EventSub extends EventEmitter {
  constructor({ subscribe, url = URL }) {
    super();
    this.subscribe = subscribe;
    this.url = url;
    this.ws = null;
    this.stopped = false;
    this.retry = 0;
    this.seen = new Set();
  }

  start() {
    return new Promise((resolve, reject) => {
      this.firstResult = { resolve, reject };
      this.connect(this.url, false);
    });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.watchdog);
    clearTimeout(this.retryTimer);
    for (const ws of [this.ws, this.old]) { try { ws?.close(1000); } catch { /* closed */ } }
    this.ws = this.old = null;
  }

  connect(url, isReconnect) {
    if (this.stopped) return;
    const ws = new WebSocket(url);
    ws.on('message', (raw) => this.onRaw(ws, raw, isReconnect));
    ws.on('error', (e) => this.emit('warn', `EventSub connection error: ${e.message}`));
    ws.on('close', (code) => this.onClose(ws, code));
    if (!isReconnect) this.ws = ws;
    else this.pending = ws;
  }

  // No message at all within the keepalive window (plus slack) means the socket is dead.
  armWatchdog(seconds) {
    clearTimeout(this.watchdog);
    this.keepalive = seconds || this.keepalive || 10;
    this.watchdog = setTimeout(() => {
      this.emit('warn', 'EventSub went quiet; reconnecting');
      try { this.ws?.terminate(); } catch { /* closed */ }
    }, (this.keepalive + 5) * 1000);
  }

  async onRaw(ws, raw, isReconnect) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const type = msg.metadata?.message_type;
    const id = msg.metadata?.message_id;
    if (ws === this.ws || ws === this.pending) this.armWatchdog();

    if (id) {
      if (this.seen.has(id)) return;
      this.seen.add(id);
      if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-250));
    }

    if (type === 'session_welcome') {
      this.armWatchdog(msg.payload.session.keepalive_timeout_seconds);
      if (isReconnect) {
        this.old = this.ws;
        this.ws = ws;
        this.pending = null;
        try { this.old?.close(1000); } catch { /* closed */ }
        this.old = null;
        this.emit('connected');
        return;
      }
      try {
        await this.subscribe(msg.payload.session.id);
        this.retry = 0;
        this.emit('connected');
        this.firstResult?.resolve();
      } catch (e) {
        if (this.firstResult) { this.firstResult.reject(e); this.stop(); }
        else { this.emit('warn', `EventSub subscribe failed: ${e.message}`); try { ws.terminate(); } catch { /* closed */ } }
      }
      this.firstResult = null;
    } else if (type === 'session_reconnect') {
      this.connect(msg.payload.session.reconnect_url, true);
    } else if (type === 'notification') {
      this.emit('notification', msg.payload.subscription.type, msg.payload.event);
    } else if (type === 'revocation') {
      this.emit('revoked', msg.payload.subscription.type, msg.payload.subscription.status);
    }
  }

  onClose(ws, code) {
    if (ws === this.old || ws === this.pending) return;
    if (ws !== this.ws || this.stopped) return;
    clearTimeout(this.watchdog);
    this.ws = null;
    if (this.firstResult) {
      this.firstResult.reject(new Error(`Could not connect to Twitch EventSub (code ${code})`));
      this.firstResult = null;
      this.stopped = true;
      return;
    }
    // Backoff
    const delay = Math.min(60, 2 ** this.retry++) * 1000;
    this.emit('disconnected', `connection closed (code ${code}); retrying in ${delay / 1000}s`);
    this.retryTimer = setTimeout(() => this.connect(this.url, false), delay);
  }
}

module.exports = { EventSub };
