const DEFAULT_SETTINGS = {
  // Streamer / economy
  streamerName: 'Erick',
  currencySingular: 'nidcoin',
  currencyPlural: 'nidcoins',

  // Twitch
  twitchChannel: 'KingNidhogg',
  twitchClientId: '',
  twitchPrefix: '!',
  twitchOwners: [],
  twitchAdmins: [],
  twitchBots: ['nightbot', 'streamelements', 'moobot', 'streamlabs', 'fossabot'],
  coinsPerMinute: 1,
  dailyResetTime: '23:59:59',
  socialEveryMinutes: 45,
  socialMessage: "If you're enjoying the content, make sure to keep updated at: https://discord.gg/kingnidhogg and https://x.com/kingnidhogg , or engage with my youtube at: https://www.youtube.com/@KingNidhogg",

  // Data
  backupTime: '00:32:20', // daily copy of data.json into the backups folder

  //Riot Games
  leagueEnabled: true,
  riotPlatform: 'na1',
  // Riot IDs need a #TAG now. The tags below are guesses — check them on op.gg.
  leagueAccounts: [
    'KiNG Nidhogg#NA1', 'KiNG Godhogg#NA1', 'KiNG Eggnog#NA1',
    'Lord Nidhogg#NA1', 'Lord Godhogg#NA1', 'Lord Eggnog#NA1',
    'General Nidhogg#NA1', 'General Godhogg#NA1', 'General Eggnog#NA1'
  ],
  accountsLink: '', // optional link to the full account list, added to !opgg replies
  // Name-correction auto-responses
  corrections: [
    { word: 'Erick', misspellings: ['eric', 'erik'] },
    {
      word: 'Nidhogg',
      misspellings: [
        'niddhog', 'niddhod', 'nidhodd', 'nidd hog', 'nidd hod',
        'nid hogg', 'nid hodd', 'nidhog', 'nidhod', 'nid hog', 'nid hod'
      ]
    }
  ]
};
function mergeSettings(saved) {
  const s = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (saved && typeof saved === 'object') {
    for (const [k, v] of Object.entries(saved)) {
      if (k in s && v !== null && v !== undefined) {
        const def = DEFAULT_SETTINGS[k];
        if (Array.isArray(def) ? Array.isArray(v) : typeof v === typeof def) s[k] = v;
      }
    }
  }
  const num = (v, min, fallback) => (Number.isFinite(Number(v)) ? Math.max(min, Math.trunc(Number(v))) : fallback);
  s.coinsPerMinute = num(s.coinsPerMinute, 0, 1); // 0 turns minute coins off
  s.socialEveryMinutes = num(s.socialEveryMinutes, 0, 45); // 0 turns auto-post off
  if (s.socialEveryMinutes > 0) s.socialEveryMinutes = Math.max(5, s.socialEveryMinutes);
  for (const k of ['twitchOwners', 'twitchAdmins', 'twitchBots', 'leagueAccounts']) {
    s[k] = s[k].map((x) => String(x).trim()).filter(Boolean);
  }
  s.corrections = s.corrections.filter((c) => c && c.word).map((c) => ({ word: String(c.word), misspellings: (Array.isArray(c.misspellings) ? c.misspellings : []).map(String).filter(Boolean) }));
  return s;
}

module.exports = { DEFAULT_SETTINGS, mergeSettings };
