const { Cooldowns, SendQueue, request, randInt, escapeRe, spelled } = require('./util');
const { EventSub } = require('./eventsub');

const LOGIN_RE = /^[a-z0-9_]{3,25}$/;
const RECENT_MS = 10 * 60 * 1000;
const ALIASES = { 'op.gg': 'opgg' };
const MAX_MSG = 500; // Twitch chat message limit
const SCOPES = ['user:read:chat', 'user:write:chat'];
const RUNES_Q = [/\b(what|which|wat|wut|wht)\b[^.!?;]*\brunes?\b/, /\brunes?\b[^.!?;]*\?/];

class TwitchBot {
  constructor(bot) {
    this.bot = bot;
    this.cooldowns = new Cooldowns();
    this.recent = new Map();
    this.commands = this.buildCommands();
    this.compile();
  }

  compile() {
    const set = (a) => new Set((a || []).map((x) => String(x).toLowerCase()));
    this.owners = set(this.s.twitchOwners);
    this.admins = set(this.s.twitchAdmins);
    this.bots = set(this.s.twitchBots);
    this.corrections = (this.s.corrections || [])
      .filter((c) => c.misspellings?.length)
      .map((c) => ({
        word: c.word,
        re: new RegExp(`(?<![a-z0-9])(?:${c.misspellings.map((m) => escapeRe(m.toLowerCase())).join('|')})(?![a-z0-9])`)
      }));
  }

  get s() { return this.bot.settings; }
  get auth() { return this.bot.keys.twitchAuth; }
  get token() { return this.auth.token; }

  async validate(retried = false) {
    const v = await request('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${this.token}` } });
    if (v.status === 401) {
      if (!retried && this.auth.canRefresh) {
        await this.auth.refresh();
        return this.validate(true);
      }
      throw new Error(this.auth.canRefresh ? 'Twitch login expired. Press Connect with Twitch again' : 'Twitch token is invalid or expired. Get a new one, then Stop and Go Live again');
    }
    if (!v.ok) throw new Error(`Twitch token check failed (${v.status})`);
    return v.json();
  }

  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    const ms = this.auth.msUntilRefresh();
    if (ms === null || !this.auth.canRefresh) return;
    this.refreshTimer = setTimeout(async () => {
      try {
        await this.auth.refresh();
        this.bot.log('info', 'twitch', 'Twitch token renewed');
        this.scheduleRefresh();
      } catch (e) {
        this.bot.log('error', 'twitch', e.message);
        this.bot.setStatus('twitch', 'error', e.message);
        // Not a dead login (e.g. network down): try again in a minute.
        if (!this.auth.dead) this.refreshTimer = setTimeout(() => this.scheduleRefresh(), 60000);
      }
    }, Math.min(ms, 2 ** 31 - 1));
  }

  async start() {
    const info = await this.validate();
    this.clientId = this.auth.t.clientId || info.client_id;
    this.login = info.login;
    this.scopes = info.scopes || [];
    const missing = SCOPES.filter((x) => !this.scopes.includes(x));
    if (missing.length) throw new Error(`Twitch token is missing the ${missing.map((x) => `"${x}"`).join(' and ')} scope. Use Connect with Twitch, or make a new token with ${SCOPES.join(' + ')}`);
    if (!this.auth.canRefresh && info.expires_in && info.expires_in < 6 * 3600) {
      this.bot.log('warn', 'twitch', `This pasted token expires in about ${Math.max(1, Math.round(info.expires_in / 3600))} h. Use Connect with Twitch so it renews itself`);
    }
    if (!this.auth.t.expiresAt && info.expires_in) this.auth.t.expiresAt = Date.now() + info.expires_in * 1000;
    this.scheduleRefresh();
    this.channel = this.s.twitchChannel.toLowerCase().replace(/^#/, '').trim();

    const users = await this.helix(`users?login=${encodeURIComponent(this.channel)}&login=${encodeURIComponent(this.login)}`);
    this.broadcasterId = users.data.find((u) => u.login === this.channel)?.id;
    this.botId = users.data.find((u) => u.login === this.login)?.id;
    if (!this.broadcasterId) throw new Error(`Twitch channel "${this.channel}" not found. Check Settings`);

    this.queue = new SendQueue((t) => this.send(t).catch((e) => this.warnOnce('send', `Could not send a chat reply: ${e.message}`)), {
      onDrop: () => this.warnOnce('drop', 'Chat is busy; skipped some replies to stay under the Twitch rate limit')
    });

    this.events = new EventSub({ subscribe: (sessionId) => this.subscribe(sessionId) });
    this.events.on('notification', (type, e) => this.onEvent(type, e));
    this.events.on('connected', () => this.bot.setStatus('twitch', 'on', `#${this.channel} as ${this.login}`));
    this.events.on('disconnected', (why) => this.bot.setStatus('twitch', 'error', `Disconnected: ${why}`));
    this.events.on('warn', (m) => this.bot.log('warn', 'twitch', m));
    this.events.on('revoked', (type, status) => {
      this.bot.log('error', 'twitch', `Twitch stopped sending ${type} (${status}). Stop and Go Live again`);
      this.bot.setStatus('twitch', 'error', `Subscription revoked: ${status}`);
    });
    await this.events.start();

    this.bot.log('info', 'twitch', `Joined #${this.channel} as ${this.login}`);
  }

  async subscribe(sessionId) {
    const sub = (type, condition) => this.helix('eventsub/subscriptions', {
      method: 'POST',
      body: { type, version: '1', condition, transport: { method: 'websocket', session_id: sessionId } }
    });
    await sub('channel.chat.message', { broadcaster_user_id: this.broadcasterId, user_id: this.botId });
    // Live status is a nice-to-have on top of polling; don't fail Go Live over it.
    for (const type of ['stream.online', 'stream.offline']) {
      await sub(type, { broadcaster_user_id: this.broadcasterId }).catch((e) => this.bot.log('warn', 'twitch', `Could not subscribe to ${type}: ${e.message}`));
    }
  }

  onEvent(type, e) {
    if (type === 'channel.chat.message') {
      if (e.chatter_user_id === this.botId) return;
      if (e.source_broadcaster_user_id && e.source_broadcaster_user_id !== this.broadcasterId) return;
      const badges = new Set((e.badges || []).map((b) => b.set_id));
      const tags = {
        username: e.chatter_user_login,
        'user-id': e.chatter_user_id,
        'display-name': e.chatter_user_name,
        mod: badges.has('moderator') || badges.has('broadcaster')
      };
      this.onMessage(tags, e.message?.text || '').catch((err) => this.bot.log('error', 'twitch', err.message));
    } else if (type === 'stream.online') {
      this.bot.streamChanged?.(true);
    } else if (type === 'stream.offline') {
      this.bot.streamChanged?.(false);
    }
  }

  async send(text) {
    const r = await this.helix('chat/messages', {
      method: 'POST',
      body: { broadcaster_id: this.broadcasterId, sender_id: this.botId, message: text }
    });
    const res = r.data?.[0];
    if (res && !res.is_sent) this.warnOnce('notsent', `Twitch did not send a reply: ${res.drop_reason?.message || 'unknown reason'}`);
  }

  warnOnce(key, text, everyMs = 60000) {
    this.lastWarn ||= {};
    const now = Date.now();
    if (now - (this.lastWarn[key] || 0) > everyMs) this.bot.log('warn', 'twitch', text);
    this.lastWarn[key] = now;
  }

  async resolveUser(login) {
    const known = this.bot.store.idOf(login);
    if (known) return known;
    const r = await this.helix(`users?login=${encodeURIComponent(login)}`);
    const u = r.data?.[0];
    if (!u) return null;
    this.bot.store.remember(u.id, u.login);
    return u.id;
  }

  async stop() {
    clearTimeout(this.refreshTimer);
    this.queue?.clear();
    this.events?.stop();
  }

  async helix(path, { method = 'GET', body } = {}, retried = false) {
    const headers = { 'Client-Id': this.clientId, Authorization: `Bearer ${this.token}` };
    if (body) headers['Content-Type'] = 'application/json';
    const r = await request(`https://api.twitch.tv/helix/${path}`, { method, headers, body: body && JSON.stringify(body) });
    if (r.status === 401) {
      // Token expired early or was revoked: renew once and retry.
      if (!retried && this.auth.canRefresh) {
        await this.auth.refresh();
        this.scheduleRefresh();
        return this.helix(path, { method, body }, true);
      }
      throw new Error('Twitch API rejected the token (expired?)');
    }
    if (!r.ok) {
      let detail = '';
      try { detail = (await r.json()).message || ''; } catch { /* no body */ }
      throw new Error(`Twitch API ${r.status}${detail ? `: ${detail}` : ''}`);
    }
    return r.status === 204 ? {} : r.json();
  }

  async isLive() {
    const r = await this.helix(`streams?user_login=${this.channel}`);
    return r.data.length > 0;
  }

  async chatters() {
    if (this.broadcasterId && this.botId && this.scopes.includes('moderator:read:chatters')) {
      try {
        const list = [];
        let cursor = '';
        do {
          const r = await this.helix(`chat/chatters?broadcaster_id=${this.broadcasterId}&moderator_id=${this.botId}&first=1000${cursor ? `&after=${cursor}` : ''}`);
          list.push(...r.data.map((c) => ({ id: c.user_id, login: c.user_login })));
          cursor = r.pagination?.cursor || '';
        } while (cursor);
        return list;
      } catch (e) {
        if (!this.warnedChatters) this.bot.log('warn', 'twitch', `Chatter list unavailable (${e.message}); rewarding recent chatters instead`);
        this.warnedChatters = true;
      }
    }
    return [...this.recent].map(([id, { login }]) => ({ id, login }));
  }

  pruneRecent() {
    const cutoff = Date.now() - RECENT_MS;
    for (const [id, { t }] of this.recent) if (t < cutoff) this.recent.delete(id);
  }

  async awardCoins() {
    this.pruneRecent();
    const per = this.s.coinsPerMinute;
    if (!per) return 0;
    const store = this.bot.store;
    const list = (await this.chatters()).filter(({ login }) => {
      const u = login.toLowerCase();
      return u !== this.login && !this.bots.has(u);
    });
    for (const { id, login } of list) {
      store.remember(id, login); // also hands over any old login-keyed balance
      store.addCoins(id, per);
    }
    return list.length;
  }

  say(text) {
    const t = String(text || '');
    return this.queue.push(t.length > MAX_MSG ? `${t.slice(0, MAX_MSG - 1)}…` : t);
  }

  permission(tags) {
    const u = tags.username;
    if (this.owners.has(u)) return 0;
    if (u === this.channel) return 1;
    if (this.admins.has(u)) return 2;
    if (tags.mod) return 3;
    return 5;
  }

  coinWord(n) { return n === 1 ? this.s.currencySingular : this.s.currencyPlural; }

  async onMessage(tags, raw) {
    const user = tags.username;
    const userId = tags['user-id'];
    if (!userId) return; // Twitch always sends it for chat messages
    const display = tags['display-name'] || user;
    this.recent.set(userId, { login: user, t: Date.now() });
    this.bot.store.remember(userId, user);

    const perm = this.permission(tags);
    const text = raw.trim();
    const ctx = { user, userId, display, perm, reply: (t) => this.say(t) };
    const fired = [];
    const prefix = this.s.twitchPrefix || '!';

    if (text.startsWith(prefix)) {
      const [name, ...args] = text.slice(prefix.length).trim().split(/\s+/);
      const key = (name || '').toLowerCase();
      const id = ALIASES[key] || key; // !op.gg shares !opgg's command and cooldown
      const cmd = this.commands[id];
      if (cmd && this.allowed(id, cmd, ctx)) {
        await cmd.run({ ...ctx, args });
        fired.push(`!${key}`);
      }
    } else if (this.isRunesQuestion(raw) && this.allowed('runes?', { perm: 5, cooldown: 30, shared: true }, ctx)) {
      this.say(this.bot.runesMessage());
      fired.push('runes?');
    }

    const lower = raw.toLowerCase();
    for (const c of this.corrections) {
      if (c.re.test(lower)) {
        const { mine, total } = this.bot.store.count(c.word, userId);
        const key = `spell:${c.word}`;
        if (this.cooldowns.active(key, 60, false, userId) || this.cooldowns.active('spell', 5, true, userId)) continue;
        this.cooldowns.hit(key, false, userId);
        this.cooldowns.hit('spell', true, userId);
        this.say(`@${display} ${this.s.streamerName}'s name is spelled "${spelled(c.word)}" (${mine} times by ${display}, ${total} times total)`);
        fired.push(`spell:${c.word}`);
      }
    }

    if (fired.length) this.bot.log('chat', 'twitch', `${display}: ${raw}  →  ${fired.join(', ')}`);
  }

  allowed(name, cmd, ctx) {
    if (cmd.perm < ctx.perm) return false;
    if (ctx.perm > 3 && this.cooldowns.active(name, cmd.cooldown, cmd.shared !== false, ctx.userId)) return false;
    this.cooldowns.hit(name, cmd.shared !== false, ctx.userId);
    return true;
  }

  isRunesQuestion(text) {
    const t = text.toLowerCase();
    return RUNES_Q.some((re) => re.test(t));
  }

  buildCommands() {
    const store = () => this.bot.store;
    const clean = (n) => (n || '').replace(/^@/, '').toLowerCase();
    const validName = (n) => LOGIN_RE.test(n);
    const int = (v) => (/^-?\d+$/.test(v || '') ? Number(v) : null);

    return {
      coins: {
        perm: 5, cooldown: 10, shared: false,
        run: async ({ user, userId, perm, args, reply }) => {
          const target = clean(args[0]);
          if (!target || target === user) return reply(`@${user}, you have ${store().balance(userId)} ${this.s.currencyPlural}`);
          if (perm > 3) return;
          if (!validName(target)) return reply(`@${user}, "${target}" isn't a valid Twitch username`);
          const id = await this.resolveUser(target);
          if (!id) return reply(`@${user}, there's no Twitch user named ${target}`);
          reply(`@${user}, ${target} has ${store().balance(id)} ${this.s.currencyPlural}`);
        }
      },
      daily: {
        perm: 5, cooldown: 0,
        run: ({ user, userId, reply }) => {
          if (store().usedDaily(userId)) return;
          const amount = randInt(10, 30);
          const total = store().addCoins(userId, amount);
          store().markDaily(userId);
          reply(`@${user}, you gained ${amount} ${this.coinWord(amount)} for a total of ${total}`);
        }
      },
      give: {
        perm: 5, cooldown: 5, shared: false,
        run: async ({ user, userId, args, reply }) => {
          const target = clean(args[0]);
          const amount = int(args[1]);
          if (!target || amount === null) return reply(`@${user}, usage: !give <user> <amount>`);
          if (!validName(target)) return reply(`@${user}, "${target}" isn't a valid Twitch username`);
          if (this.bots.has(target) || target === this.login) return reply(`@${user}, bots don't need ${this.s.currencyPlural}`);
          if (amount <= 0) return reply(`@${user}, don't be that guy`);
          if (target === user) return reply(`@${user}, you can't give ${this.s.currencyPlural} to yourself`);
          if (store().balance(userId) < amount) return reply(`@${user}, you don't have enough ${this.s.currencyPlural}`);
          const id = await this.resolveUser(target);
          if (!id) return reply(`@${user}, there's no Twitch user named ${target}`);
          if (id === userId) return reply(`@${user}, you can't give ${this.s.currencyPlural} to yourself`);
          if (store().balance(userId) < amount) return reply(`@${user}, you don't have enough ${this.s.currencyPlural}`);
          const total = store().transfer(userId, id, amount);
          reply(`@${target}, ${user} transferred ${amount} ${this.coinWord(amount)} to you for a total of ${total}`);
        }
      },
      add: {
        perm: 1, cooldown: 0,
        run: async ({ user, userId, args, reply }) => {
          let target = user, amount;
          if (args.length >= 2) { target = clean(args[0]); amount = int(args[1]); } else amount = int(args[0]);
          if (amount === null || !target) return reply(`@${user}, usage: !add [user] <amount>`);
          if (!validName(target)) return reply(`@${user}, "${target}" isn't a valid Twitch username`);
          if (Math.abs(amount) > 1e9) return reply(`@${user}, that amount is too large`);
          const id = target === user ? userId : await this.resolveUser(target);
          if (!id) return reply(`@${user}, there's no Twitch user named ${target}`);
          const total = store().addCoins(id, amount);
          reply(`@${target}, ${user} gave you ${amount} ${this.coinWord(amount)} for a total of ${total}`);
        }
      },
      top: {
        perm: 5, cooldown: 30,
        run: ({ user, perm, args, reply }) => {
          const n = args[0] ? int(args[0]) : 5;
          if (n === null || n < 1) return reply(`@${user}, please specify a number >= 1`);
          if (n > 5 && perm > 3) return reply(`@${user}, please specify a number from 1-5`);
          const list = store().top(n).map(([name, v]) => `${name}: ${v}`);
          reply(`@${user}, the top ${n} are: ${list.join(', ') || 'nobody yet'}`);
        }
      },
      runes: { perm: 5, cooldown: 30, run: ({ reply }) => reply(this.bot.runesMessage()) },
      opgg: { perm: 5, cooldown: 30, run: async ({ args, reply }) => reply(await this.bot.accountMessage(args.join(' '))) },
      social: { perm: 5, cooldown: 30, run: ({ reply }) => reply(this.s.socialMessage) }
    };
  }
}

module.exports = { TwitchBot };
