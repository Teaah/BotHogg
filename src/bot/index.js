// Bot orchestrator. Keys are passed in at start() and held only in memory until stop().
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { Store } = require('./store');
const { Scheduler, lastOccurrence } = require('./util');
const { TwitchBot } = require('./twitch');
const { League } = require('./league');

class Bot extends EventEmitter {
  constructor({ dataFile }) {
    super();
    this.dataFile = dataFile;
    this.running = false;
    this.status = { twitch: 'off', league: 'off', live: false, detail: {} };
  }

  secrets() {
    const k = this.keys || {};
    return [...Object.values(k).filter((v) => typeof v === 'string'), ...(k.twitchAuth?.secrets || [])];
  }

  log(level, source, text) {
    let msg = String(text);
    for (const secret of this.secrets()) {
      if (secret && secret.length > 6) msg = msg.split(secret).join('••••');
    }
    this.emit('log', { time: new Date().toISOString(), level, source, text: msg });
  }

  setStatus(service, state, detail = '') {
    this.status[service] = state;
    this.status.detail[service] = detail;
    this.emit('status', { ...this.status, detail: { ...this.status.detail } });
  }

  setLive(live) {
    this.status.live = live;
    this.emit('status', { ...this.status, detail: { ...this.status.detail } });
  }

  async start(keys, settings) {
    if (this.running) throw new Error('Already running');
    this.keys = { ...keys };
    this.settings = settings;
    this.store = new Store(this.dataFile, {
      onError: (e) => this.log('error', 'bot', `Could not save coin data: ${e.message}`)
    });
    const r = this.store.recovery;
    if (r) {
      const kept = `The damaged file was kept as ${path.basename(r.corruptCopy)}`;
      this.log('error', 'bot', r.restoredFrom
        ? `data.json was damaged; restored balances from backups/${r.restoredFrom}. ${kept}`
        : `data.json was damaged and no backup could be read; starting with empty data. ${kept}`);
    }
    this.sched = new Scheduler((name, e) => this.log('error', 'task', `${name}: ${e.message}`));
    this.running = true;

    const has = (k) => typeof this.keys[k] === 'string' && this.keys[k].trim().length > 0;
    const startService = async (name, create) => {
      this.setStatus(name, 'connecting');
      try {
        const svc = create();
        await svc.start();
        this[name] = svc;
        this.setStatus(name, 'on', name === 'twitch' ? `#${svc.channel} as ${svc.login}` : `${svc.accounts.length} accounts`);
      } catch (e) {
        this.setStatus(name, 'error', e.message);
        this.log('error', name, e.message);
      }
    };

    if (has('riotKey') && settings.leagueEnabled) await startService('league', () => new League(this));
    if (this.keys.twitchAuth) await startService('twitch', () => new TwitchBot(this));

    if (!this.twitch) {
      const reason = this.status.detail.twitch;
      await this.stop();
      throw new Error(`Twitch could not start${reason ? `: ${reason}` : '. Check the token and the log.'}`);
    }

    this.scheduleTasks();
    this.log('info', 'bot', 'Bot is live');
  }

  scheduleTasks() {
    const s = this.settings;
    const sch = this.sched;

    if (this.twitch) {
      if (this.store.catchUpDaily(lastOccurrence(s.dailyResetTime))) this.log('info', 'twitch', '!daily claims reset (missed while the bot was off)');

      // Hourly check Twitch asks for. validate() renews an expired token itself when it can.
      sch.every('token check', 3600, 3600, async () => {
        try {
          await this.twitch.validate();
          if (this.status.twitch === 'error' && /token|login/i.test(this.status.detail.twitch || '')) this.setStatus('twitch', 'on', `#${this.twitch.channel} as ${this.twitch.login}`);
        } catch (e) {
          this.setStatus('twitch', 'error', e.message);
          throw e;
        }
      });

      let liveFailures = 0;
      sch.every('live check', 60, 2, async () => {
        let live;
        try {
          live = await this.twitch.isLive();
          liveFailures = 0;
        } catch (e) {
          if (++liveFailures === 3 && this.status.live) {
            this.setLive(false);
            this.log('warn', 'twitch', 'Cannot reach Twitch to check if the stream is live; treating it as offline');
          }
          throw e;
        }
        this.streamChanged(live);
      });
      sch.every('coins', 60, 60, async () => {
        if (!this.status.live) return;
        const n = await this.twitch.awardCoins();
        if (n) this.log('info', 'twitch', `Gave ${n} chatter(s) ${s.coinsPerMinute} ${s.coinsPerMinute === 1 ? s.currencySingular : s.currencyPlural}`);
      });
      sch.daily('daily reset', s.dailyResetTime, () => { this.store.resetDaily(); this.log('info', 'twitch', '!daily claims reset'); });
      if (s.socialEveryMinutes > 0) {
        const every = s.socialEveryMinutes * 60;
        sch.every('social', every, every, () => { if (this.status.live) this.twitch.say(s.socialMessage); });
      }
    }

    if (this.league) sch.every('runes', 60, 3, () => this.league.poll());

    sch.daily('backup', s.backupTime, () => this.backup());
    // If the PC was off at backup time, don't go a whole day without one.
    if (!fs.existsSync(this.backupPath())) {
      try { this.backup(); } catch (e) { this.log('error', 'bot', `Backup failed: ${e.message}`); }
    }
  }

  backupPath(d = new Date()) {
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return path.join(path.dirname(this.dataFile), 'backups', `data-${stamp}.json`);
  }

  streamChanged(live) {
    if (!this.running || live === this.status.live) return;
    this.setLive(live);
    this.log('info', 'twitch', `${this.settings.streamerName} ${live ? 'started' : 'stopped'} streaming`);
  }

  // Copy data.json to backups/data-YYYY-MM-DD.json, keeping the newest `keep`.
  backup(keep = 14) {
    this.store.flush();
    const file = this.backupPath();
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(this.dataFile, file);
    const old = fs.readdirSync(dir).filter((f) => /^data-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(0, -keep);
    for (const f of old) fs.unlinkSync(path.join(dir, f));
    this.log('info', 'bot', `Backup saved: backups/${path.basename(file)}`);
    return file;
  }

  runesMessage() {
    if (!this.league) return `Runes aren't available right now. Check ${this.settings.streamerName}'s op.gg (accounts in the Twitch description).`;
    if (this.league.keyDead) return `Runes aren't available right now (Riot key expired). Check ${this.settings.streamerName}'s op.gg (accounts in the Twitch description).`;
    const g = this.league.current;
    if (!g) return `Can't find an active game. You can look at ${this.settings.streamerName}'s op.gg to see the runes of past games (accounts in the Twitch description)`;
    const as = g.champion ? ` as ${g.champion}` : '';
    if (g.arena) return `${this.settings.streamerName} is playing Arena${as} on ${g.riotId}. Arena has no runes; augments are picked during the match.`;
    const r = g.runes;
    if (!r) return `${this.settings.streamerName} is in a game${as} on ${g.riotId}, but the runes aren't visible yet.`;
    return `${g.riotId}'s runes${g.champion ? ` on ${g.champion}` : ''} are Primary: ${r.mainTree} [${r.main.join(' > ')}], Secondary: ${r.subTree} [${r.sub.join(' > ')}], Rune Shards: [${r.shards.join(' > ')}]`;
  }

  async accountMessage(query) {
    const name = this.settings.streamerName;
    const link = this.settings.accountsLink;
    const others = `The other accounts are in the Twitch description${link ? ` or here: ${link}` : ''}`;
    if (!this.league || this.league.keyDead) return `You can find the links to ${name}'s accounts in the Twitch description${link ? ` or here: ${link}` : ''}`;

    const acc = this.league.findAccount(query);
    if (!acc) return `I don't know that account. Try one of: ${this.league.accounts.map((a) => a.riotId.split('#')[0]).join(', ')}`;

    let ranks = null;
    try {
      ranks = this.league.formatRanks(await this.league.ranks(acc));
    } catch (e) {
      this.log('warn', 'league', `Rank lookup failed: ${e.message}`);
    }
    const playing = this.league.current?.riotId === acc.riotId;
    const head = playing ? `${name} is currently playing on` : `${acc.riotId}:`;
    // The space before "." keeps the period out of the link when chat makes it clickable.
    return `${head} ${this.league.opgg(acc.riotId)} .${ranks ? ` Ranks: ${ranks}.` : ''} ${others}`;
  }

  async stop() {
    this.sched?.clear();
    await this.twitch?.stop();
    try { this.store?.flush(); } catch (e) { this.log('error', 'bot', `Could not save data: ${e.message}`); }
    this.twitch = this.league = null;
    this.keys = null; // drop secrets from memory
    this.running = false;
    for (const s of ['twitch', 'league']) this.setStatus(s, 'off');
    this.setLive(false);
    this.log('info', 'bot', 'Bot stopped');
  }
}

module.exports = { Bot };
