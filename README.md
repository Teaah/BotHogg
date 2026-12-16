# King Bothogg

The Twitch chat bot for King Nidhogg's stream, as a small Windows app. It runs the nidcoin economy, posts
League runes and ranks, and keeps chat honest about how to spell Erick and Nidhogg.

This started as a rebuild of [M4rethyu/king-bothogg-rework](https://github.com/M4rethyu/king-bothogg-rework),
which stopped working when Twitch and Riot retired the APIs it used.

## Download

Grab the latest `King-Bothogg-x.y.z-portable.exe` from [Releases](../../releases/latest). There's nothing to
install, just run it. The exe isn't code-signed, so Windows SmartScreen will probably complain the first time.
Click "More info", then "Run anyway".

## Setup

You'll need a separate Twitch account for the bot. It ignores messages from the account it's logged in as,
so you can't test it by chatting as yourself.

1. Register an app at [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps). Pick "Chat Bot" as the
   category and set Client Type to Public. The form wants a redirect URL; `http://localhost` is fine since it
   isn't used. Paste the app's Client ID into Settings > Twitch > Client ID.
2. Still in Settings, set the channel, owners and admins, then save.
3. On the Go Live tab, click Connect with Twitch. Log in as the bot account at twitch.tv/activate and enter the
   code the app shows you. You only do this once; the app keeps the login renewed after that.
4. For `!runes` and ranks, list the League accounts in Settings as Riot IDs (like `KiNG Nidhogg#NA1`) and
   paste a Riot API key on Go Live. Then hit Go Live.

Mod the bot in your channel (`/mod yourbot`). That gets it past followers-only and slow mode, and lets lurkers
earn coins instead of only people who chat.

For League features you'll want a personal Riot key from [developer.riotgames.com](https://developer.riotgames.com).
The development key works for testing but expires every 24 hours.

## Commands

| Command | Who can use it | What it does |
|---|---|---|
| `!coins [user]` | anyone (mods for other people) | Shows a balance |
| `!daily` | anyone | 10 to 30 coins, once a day |
| `!give <user> <amount>` | anyone | Sends coins to someone else |
| `!add [user] <amount>` | broadcaster and owners | Adds or takes away coins |
| `!top [n]` | anyone (mods for more than 5) | Leaderboard |
| `!runes` | anyone | Runes for the current game |
| `!opgg [account]` | anyone | op.gg link with Solo/Duo, Flex and Arena ranks. `!op.gg` works too |
| `!social` | anyone | Social links |

It also answers "what runes?" in chat, and corrects misspellings of Erick and Nidhogg. It only corrects each
person once a minute, but it still counts every mistake.

While the stream is live, chatters get a coin every minute and the social links go out every 45 minutes. Both
can be changed or turned off in Settings.

## Where your data lives

Everything is stored in `%APPDATA%\king-bothogg`, not in this folder:

- `settings.json`: your settings
- `data.json`: coin balances, daily claims and spelling counts
- `backups/`: a copy of `data.json` from each of the last 14 days
- `logs/`: the activity log, one file per day
- `twitch.bin` and `keys.bin`: the Twitch login and saved Riot key, encrypted with your Windows account

Coins are tied to each viewer's Twitch account ID rather than their name, so they survive name changes.

## Good to know

The app keeps your PC from going to sleep while the bot is running. The screen can still turn off. If the PC
sleeps anyway, the bot reconnects when it wakes up.

If `data.json` ever gets corrupted (say, a power cut mid-save), the app restores the most recent backup
and keeps the broken file next to it so nothing is thrown away. Anything else that goes wrong shows up in the
Activity panel and the log files rather than taking the bot down.

## Development

You'll need Node.js 22.12 or newer on Windows.

```
npm install
npm start        # run the app
npm run lint
npm run dist     # build the portable exe into dist/
```

Run it with `npm start` rather than `electron .`. VS Code's terminal sets `ELECTRON_RUN_AS_NODE`, which stops
the window from opening, and the start script clears it.

The code is split into three parts:

- `src/main/` is the Electron side: the window, saving settings, the encrypted login, and the Twitch login flow.
- `src/bot/` is the bot itself, in plain Node. `twitch.js` has the commands, `eventsub.js` handles the chat
  connection, `league.js` talks to Riot, and `store.js` saves the coin data.
- `src/renderer/` is the window you see.
