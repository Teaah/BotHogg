// League of Legends: find which of the streamer's accounts is in a live game and read its runes.
// Uses current Riot APIs (account-v1 by Riot ID + spectator-v5 by PUUID) and Data Dragon rune names.

const { request } = require('./util');

const SHARDS = {
  5001: 'Health Scaling', 5002: 'Armor', 5003: 'Magic Resist', 5005: 'Attack Speed',
  5007: 'Ability Haste', 5008: 'Adaptive Force', 5010: 'Move Speed', 5011: 'Health',
  5013: 'Tenacity and Slow Resist'
};
const REGION = {
  na1: 'americas', br1: 'americas', la1: 'americas', la2: 'americas',
  euw1: 'europe', eun1: 'europe', tr1: 'europe', ru: 'europe',
  kr: 'asia', jp1: 'asia', oc1: 'sea'
};

const ARENA_QUEUES = new Set([1700, 1710]);
const isArena = (game) => game?.gameMode === 'CHERRY' || ARENA_QUEUES.has(game?.gameQueueConfigId);

const OPGG = {
  na1: 'na', br1: 'br', la1: 'lan', la2: 'las', euw1: 'euw', eun1: 'eune',
  tr1: 'tr', ru: 'ru', kr: 'kr', jp1: 'jp', oc1: 'oce'
};

class League {
  constructor(bot) {
    this.bot = bot;
    this.accounts = [];
    this.current = null;
    this.trees = new Map();
    this.runes = new Map();
    this.champions = new Map();
    this.keyDead = false;
  }

  get platform() { return this.bot.settings.riotPlatform || 'na1'; }

  // One Riot API call. 404 means "not found / not in a game" and returns null.
  // On 429 (rate limited) every Riot call pauses for as long as Riot asks (Retry-After).
  async riot(url) {
    if (Date.now() < (this.backoffUntil || 0)) {
      const e = new Error('Riot rate limit reached; pausing Riot requests for a bit'); // constant text, so it's logged once
      e.status = 429;
      throw e;
    }
    const r = await request(url, { headers: { 'X-Riot-Token': this.bot.keys.riotKey.trim() } });
    if (r.status === 404) return null;
    if (r.status === 429) {
      const wait = Math.min(600, Number(r.headers?.get?.('retry-after')) || 60);
      this.backoffUntil = Date.now() + wait * 1000;
    }
    if (!r.ok) {
      const e = new Error(`Riot API returned ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return r.json();
  }

  async start() {
    const versions = await (await request('https://ddragon.leagueoflegends.com/api/versions.json')).json();
    const data = await (await request(`https://ddragon.leagueoflegends.com/cdn/${versions[0]}/data/en_US/runesReforged.json`)).json();
    for (const tree of data) {
      this.trees.set(tree.id, tree.name);
      for (const slot of tree.slots) for (const r of slot.runes) this.runes.set(r.id, r.name);
    }
    try {
      const champs = await (await request(`https://ddragon.leagueoflegends.com/cdn/${versions[0]}/data/en_US/champion.json`)).json();
      for (const c of Object.values(champs.data)) this.champions.set(Number(c.key), c.name);
    } catch { /* champion names are a nice-to-have */ }

    const region = REGION[this.platform] || 'americas';
    for (const riotId of this.bot.settings.leagueAccounts) {
      const [name, tag] = riotId.split('#').map((s) => (s || '').trim());
      if (!name || !tag) { this.bot.log('warn', 'league', `"${riotId}" needs a #TAG, skipped`); continue; }
      try {
        const acc = await this.riot(`https://${region}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`);
        if (!acc) this.bot.log('warn', 'league', `Riot ID "${riotId}" not found`);
        else this.accounts.push({ riotId: `${acc.gameName}#${acc.tagLine}`, puuid: acc.puuid });
      } catch (e) {
        if (e.status === 401 || e.status === 403) throw new Error('Riot API key is invalid or expired (development keys expire every 24 hours)');
        this.bot.log('warn', 'league', `Could not look up "${riotId}": ${e.message}`);
      }
    }
    if (!this.accounts.length) throw new Error('No League accounts could be found; check the Riot IDs in Settings');
    this.bot.log('info', 'league', `Watching ${this.accounts.length} account(s): ${this.accounts.map((a) => a.riotId).join(', ')}`);
  }

  async poll() {
    if (this.keyDead) return;
    const before = this.current?.riotId || null;
    let found = null;
    try {
      for (const acc of this.accounts) {
        const game = await this.riot(`https://${this.platform}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${acc.puuid}`);
        const p = game?.participants?.find((x) => x.puuid === acc.puuid);
        if (!p) continue;
        const arena = isArena(game);
        found = {
          riotId: acc.riotId,
          arena,
          champion: this.champions.get(p.championId) || null,
          runes: !arena && p.perks ? this.decode(p.perks) : null
        };
        break;
      }
    } catch (e) {
      this.current = null; // don't keep answering !runes with an old game
      if (e.status === 401 || e.status === 403) {
        this.keyDead = true;
        this.bot.setStatus('league', 'error', 'Riot key expired');
        throw new Error('Riot API key expired or was revoked. !runes is off until you Stop and Go Live with a new key');
      }
      throw e;
    }
    this.current = found;
    const after = found?.riotId || null;
    if (after !== before) {
      this.bot.log('info', 'league', after ? `In ${found.arena ? 'an Arena game' : 'game'} on ${after}${found.champion ? ` (${found.champion})` : ''}` : 'No longer in a game');
    }
  }

  decode(perks) {
    const ids = perks.perkIds || [];
    const n = (id) => this.runes.get(id) || `#${id}`;
    return {
      mainTree: this.trees.get(perks.perkStyle) || '?',
      main: ids.slice(0, 4).map(n),
      subTree: this.trees.get(perks.perkSubStyle) || '?',
      sub: ids.slice(4, 6).map(n),
      shards: ids.slice(6, 9).map((id) => SHARDS[id] || `#${id}`)
    };
  }

  // Pick an account: one matching `query` (name or Name#TAG), else the one in a game, else the first listed.
  findAccount(query) {
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      return this.accounts.find((a) => a.riotId.toLowerCase() === q)
        || this.accounts.find((a) => a.riotId.split('#')[0].toLowerCase() === q)
        || this.accounts.find((a) => a.riotId.split('#')[0].toLowerCase().includes(q)) // "godhogg"
        || null;
    }
    const playing = this.current && this.accounts.find((a) => a.riotId === this.current.riotId);
    return playing || this.accounts[0] || null;
  }

  // League ranked entries for an account (Solo/Duo, Flex, Arena), cached for 5 minutes.
  async ranks(acc) {
    this.rankCache ||= new Map();
    const hit = this.rankCache.get(acc.puuid);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.entries;
    let entries;
    try {
      entries = (await this.riot(`https://${this.platform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${acc.puuid}`)) || [];
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        this.keyDead = true;
        this.bot.setStatus('league', 'error', 'Riot key expired');
      }
      throw e;
    }
    this.rankCache.set(acc.puuid, { at: Date.now(), entries });
    return entries;
  }

  formatRanks(entries) {
    const title = (s) => String(s).toLowerCase().replace(/(^|[\s_])\w/g, (m) => m.toUpperCase()).replace(/_/g, ' ');
    const APEX = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);
    const find = (q) => entries.find((e) => e.queueType === q);

    const sr = (e) => {
      if (!e?.tier) return null;
      const div = APEX.has(e.tier) || !e.rank ? '' : ` ${e.rank}`;
      const games = (e.wins || 0) + (e.losses || 0);
      const wr = games ? ` (${Math.round((e.wins / games) * 100)}%)` : '';
      return `${title(e.tier)}${div} ${e.leaguePoints ?? 0} LP${wr}`;
    };

    const arena = (e) => {
      const tier = e?.ratedTier || e?.tier;
      if (!tier || tier === 'NONE') return null;
      const points = e.ratedRating ?? e.leaguePoints;
      return `${title(tier)}${Number.isFinite(points) ? ` (${points})` : ''}`;
    };

    const parts = [
      ['Solo/Duo', sr(find('RANKED_SOLO_5x5'))],
      ['Flex', sr(find('RANKED_FLEX_SR'))],
      ['Arena', arena(find('CHERRY'))]
    ].filter(([, text]) => text).map(([label, text]) => `${label} ${text}`);
    return parts.join(', ') || 'unranked';
  }

  opgg(riotId) {
    const [n, t] = riotId.split('#');
    return `https://op.gg/lol/summoners/${OPGG[this.platform] || 'na'}/${encodeURIComponent(n)}-${encodeURIComponent(t)}`;
  }
}

module.exports = { League };
