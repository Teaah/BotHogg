// Window script: tabs, settings form, Go Live / Connect with Twitch, status lights and the activity log.
// Talks to the main process only through the `bothogg` bridge from preload.js.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

let settings = null;
let running = false;
let twitchUser = null; // login name when connected through Connect with Twitch

// ---------- Tabs ----------
$$('.tab').forEach((btn) => btn.addEventListener('click', () => {
  $$('.tab').forEach((b) => b.classList.toggle('active', b === btn));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`));
}));

// ---------- Show / hide secrets ----------
$$('.eye').forEach((btn) => btn.addEventListener('click', () => {
  const input = btn.previousElementSibling;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? 'Hide' : 'Show';
}));

// ---------- Settings form ----------
const FIELDS = [
  { section: 'Streamer & currency' },
  { key: 'streamerName', label: "Streamer's name", type: 'text', hint: 'Used in bot messages, e.g. "Erick is currently playing on…"' },
  { row: [
    { key: 'currencySingular', label: 'Currency (one)', type: 'text' },
    { key: 'currencyPlural', label: 'Currency (many)', type: 'text' }
  ] },

  { section: 'Twitch' },
  { row: [
    { key: 'twitchChannel', label: 'Channel to join', type: 'text', hint: 'Without the #' },
    { key: 'twitchPrefix', label: 'Command prefix', type: 'text' }
  ] },
  { key: 'twitchClientId', label: 'Client ID (for Connect with Twitch)', type: 'text', hint: 'From your app at dev.twitch.tv/console/apps, registered as a Public client. Setup steps are in the README.' },
  { key: 'twitchOwners', label: 'Owners (full control)', type: 'list', hint: 'Twitch usernames, one per line' },
  { key: 'twitchAdmins', label: 'Admins', type: 'list', hint: 'Twitch usernames, one per line. Channel mods count as mods automatically.' },
  { key: 'twitchBots', label: 'Bot accounts that never get coins', type: 'list' },
  { row: [
    { key: 'coinsPerMinute', label: 'Coins per minute watched', type: 'number', hint: '0 turns this off' },
    { key: 'dailyResetTime', label: '!daily resets at', type: 'time' }
  ] },
  { key: 'socialMessage', label: 'Social links message (!social)', type: 'textarea' },
  { key: 'socialEveryMinutes', label: 'Auto-post social links every N minutes (while live)', type: 'number', hint: 'Minimum 5. 0 turns auto-posting off' },

  { section: 'Data' },
  { key: 'backupTime', label: 'Daily backup at', type: 'time', hint: 'Copies data.json into the backups folder (keeps the last 14 days)' },

  { section: 'League of Legends' },
  { key: 'leagueEnabled', label: 'Enable !runes / !opgg (needs a Riot key at Go Live)', type: 'bool' },
  { key: 'riotPlatform', label: 'Server', type: 'select', options: ['na1', 'euw1', 'eun1', 'kr', 'br1', 'la1', 'la2', 'oc1', 'tr1', 'ru', 'jp1'] },
  { key: 'leagueAccounts', label: 'Accounts to watch (Riot IDs)', type: 'list', hint: 'One per line, as Name#TAG. The #NA1 tags here are guesses; check them on op.gg.' },
  { key: 'accountsLink', label: 'Link to the full account list', type: 'text' },

  { section: 'Name corrections' },
  { key: 'corrections', label: 'Correct spelling | misspellings', type: 'corrections', hint: 'One per line: Word | wrong1, wrong2, …  The bot replies with the correct spelling and counts each mistake.' }
];

const get = (obj, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
const set = (obj, path, v) => {
  const keys = path.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => (o[k] ||= {}), obj);
  target[last] = v;
};

function toText(field, value) {
  if (field.type === 'list') return (value || []).join('\n');
  if (field.type === 'corrections') return (value || []).map((c) => `${c.word} | ${c.misspellings.join(', ')}`).join('\n');
  return value ?? '';
}

function fromText(field, el) {
  if (field.type === 'bool') return el.checked;
  if (field.type === 'number') return Math.max(0, Math.trunc(Number(el.value) || 0));
  const v = el.value;
  if (field.type === 'list') return v.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  if (field.type === 'corrections') {
    return v.split('\n').map((l) => l.split('|')).filter((p) => p[0].trim())
      .map(([word, list]) => ({ word: word.trim(), misspellings: (list || '').split(',').map((s) => s.trim()).filter(Boolean) }));
  }
  if (field.type === 'time') return v.length === 5 ? `${v}:00` : v;
  return v.trim();
}

function renderField(f) {
  const id = `f-${f.key.replace(/\./g, '-')}`;
  const value = get(settings, f.key);
  const wrap = document.createElement('label');
  wrap.className = f.type === 'bool' ? 'check' : 'field';
  let input;
  if (f.type === 'bool') {
    input = Object.assign(document.createElement('input'), { type: 'checkbox', id, checked: !!value });
    const span = document.createElement('span');
    span.textContent = f.label;
    wrap.append(input, span);
  } else {
    const span = document.createElement('span');
    span.textContent = f.label;
    if (f.type === 'select') {
      input = document.createElement('select');
      for (const o of f.options) input.append(new Option(o, o, false, o === value));
    } else if (['list', 'textarea', 'corrections'].includes(f.type)) {
      input = document.createElement('textarea');
      input.rows = f.type === 'corrections' ? 6 : f.type === 'textarea' ? 3 : 2;
      input.value = toText(f, value);
      input.spellcheck = false;
    } else {
      input = document.createElement('input');
      input.type = f.type === 'time' ? 'time' : f.type === 'number' ? 'number' : 'text';
      if (f.type === 'time') input.step = 1;
      if (f.type === 'number') { input.min = 0; input.step = 1; }
      input.value = toText(f, value);
    }
    input.id = id;
    wrap.append(span, input);
  }
  if (f.hint) {
    const h = document.createElement('small');
    h.className = 'hint';
    h.textContent = f.hint;
    wrap.append(h);
  }
  return wrap;
}

function renderSettings() {
  const form = $('#settingsForm');
  form.textContent = '';
  let fs = null;
  for (const f of FIELDS) {
    if (f.section) {
      fs = document.createElement('fieldset');
      const lg = document.createElement('legend');
      lg.textContent = f.section;
      fs.append(lg);
      form.append(fs);
    } else if (f.row) {
      const row = document.createElement('div');
      row.className = 'row2';
      f.row.forEach((sub) => row.append(renderField(sub)));
      fs.append(row);
    } else if (!f.key) {
      const h = document.createElement('p');
      h.className = 'hint muted';
      h.textContent = f.hint;
      fs.append(h);
    } else {
      fs.append(renderField(f));
    }
  }
}

function collectSettings() {
  const out = JSON.parse(JSON.stringify(settings));
  const all = FIELDS.flatMap((f) => f.row || (f.key ? [f] : []));
  for (const f of all) set(out, f.key, fromText(f, document.getElementById(`f-${f.key.replace(/\./g, '-')}`)));
  return out;
}

function flash(msg) {
  const el = $('#settingsMsg');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { el.hidden = true; }, 4000);
}

// Run an IPC call, turning a thrown error into { ok: false, error }.
async function safe(call) {
  try { return await call(); } catch (e) { return { ok: false, error: e?.message || String(e) }; }
}

$('#saveSettings').addEventListener('click', async () => {
  try {
    settings = await bothogg.saveSettings(collectSettings());
  } catch (e) {
    flash(`Could not save settings: ${e?.message || e}`);
    return;
  }
  renderSettings();
  flash(running ? 'Saved. Press Stop, then Go Live, to apply.' : 'Settings saved.');
});
$('#openData').addEventListener('click', () => bothogg.openData());

// ---------- Go Live ----------
const keyInputs = ['twitchToken', 'riotKey'].map((id) => document.getElementById(id));

function setRunning(on) {
  running = on;
  $('#goBtn').classList.toggle('running', on);
  $('#goLabel').textContent = on ? 'Stop bot' : 'Go Live';
  keyInputs.forEach((i) => { i.disabled = on; });
  $('#remember').disabled = on;
  $('#twitchConnect').disabled = on;
  $('#twitchDisconnect').disabled = on;
}

// ---------- Connect with Twitch ----------
function showTwitch(login) {
  twitchUser = login || null;
  $('#twitchConnected').hidden = !twitchUser;
  $('#twitchDisconnected').hidden = !!twitchUser;
  $('#twitchLogin').textContent = twitchUser || '';
  $('#twitchCode').hidden = true;
  $('#twitchConnect').hidden = false;
}

function showError(msg) {
  $('#startError').textContent = msg;
  $('#startError').hidden = !msg;
}

$('#twitchConnect').addEventListener('click', async () => {
  showError('');
  $('#twitchConnect').disabled = true;
  const r = await safe(() => bothogg.twitchConnect());
  $('#twitchConnect').disabled = false;
  if (!r.ok) return showError(r.error);
  $('#twitchUserCode').textContent = r.userCode;
  $('#twitchVerify').href = r.verificationUri;
  $('#twitchCode').hidden = false;
  $('#twitchConnect').hidden = true;
});

$('#twitchCancel').addEventListener('click', async () => {
  await safe(() => bothogg.twitchCancel());
  showTwitch(null);
});

$('#twitchDisconnect').addEventListener('click', async () => {
  const r = await safe(() => bothogg.twitchDisconnect());
  if (!r.ok) return showError(r.error);
  showTwitch(null);
});

$('#keysForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#goBtn');
  const err = $('#startError');
  err.hidden = true;
  btn.disabled = true;

  if (running) {
    $('#goLabel').textContent = 'Stopping…';
    await safe(() => bothogg.stop());
    setRunning(false);
    btn.disabled = false;
    return;
  }

  const keys = { twitchToken: twitchUser ? '' : keyInputs[0].value, riotKey: keyInputs[1].value };
  if (!twitchUser && !keys.twitchToken.trim()) {
    err.textContent = 'Press Connect with Twitch first (or paste a token).';
    err.hidden = false;
    btn.disabled = false;
    return;
  }
  $('#goLabel').textContent = 'Connecting…';
  const remember = $('#remember').checked;
  const r = await safe(() => bothogg.start(keys, remember));
  btn.disabled = false;
  if (r.ok) {
    setRunning(true);
    if (r.warning) { err.textContent = r.warning; err.hidden = false; }
    $('#forgetBtn').hidden = !remember;
    if (!remember) keyInputs.forEach((i) => { i.value = ''; }); // don't leave keys sitting in the form
  } else {
    setRunning(false);
    err.textContent = r.error;
    err.hidden = false;
  }
});

$('#forgetBtn').addEventListener('click', async () => {
  const r = await safe(() => bothogg.forgetKeys());
  if (!r.ok) { $('#startError').textContent = `Could not delete saved keys: ${r.error}`; $('#startError').hidden = false; return; }
  $('#remember').checked = false;
  $('#forgetBtn').hidden = true;
  if (!running) keyInputs.forEach((i) => { i.value = ''; });
});

// ---------- Status lights ----------
const LABEL = { off: 'off', connecting: 'connecting…', on: 'connected', error: 'error' };
function renderStatus(s) {
  for (const el of $$('.light')) {
    const svc = el.dataset.svc;
    el.className = 'light';
    if (svc === 'live') { if (s.live) el.classList.add('live'); }
    else if (s[svc] && s[svc] !== 'off') el.classList.add(s[svc]);
  }
  const box = $('#statusDetail');
  box.textContent = '';
  for (const svc of ['twitch', 'league']) {
    if (!s[svc] || s[svc] === 'off') continue;
    const d = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = `${svc[0].toUpperCase()}${svc.slice(1)}: `;
    d.append(b, `${LABEL[s[svc]]}${s.detail?.[svc] ? ` (${s.detail[svc]})` : ''}`);
    box.append(d);
  }
  if (s.live) {
    const d = document.createElement('div');
    d.textContent = '🔴 Stream is live';
    box.append(d);
  }
}

// ---------- Activity log ----------
const MAX_LOG = 500;
function addLog(entry) {
  const log = $('#log');
  log.querySelector('.empty')?.remove();
  const li = document.createElement('li');
  li.className = entry.level;
  li.dataset.level = entry.level;
  if (entry.level === 'chat' && !$('#showChat').checked) li.hidden = true;
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = new Date(entry.time).toLocaleTimeString();
  const src = document.createElement('span');
  src.className = `src ${entry.source}`;
  src.textContent = entry.source;
  li.append(t, src, ' ', entry.text);
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(li);
  while (log.children.length > MAX_LOG) log.firstChild.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
}
$('#clearLog').addEventListener('click', () => { $('#log').textContent = ''; });
$('#showChat').addEventListener('change', (e) => {
  $$('#log li[data-level="chat"]').forEach((li) => { li.hidden = !e.target.checked; });
});

// ---------- Boot ----------
(async () => {
  const init = await bothogg.init();
  settings = init.settings;
  if (init.version) $('#appVersion').textContent = `v${init.version}`;
  renderSettings();

  if (!init.canEncrypt) {
    $('#rememberWrap').hidden = true;
  } else if (init.savedKeys) {
    keyInputs[0].value = init.savedKeys.twitchToken || '';
    keyInputs[1].value = init.savedKeys.riotKey || '';
    $('#remember').checked = true;
    $('#forgetBtn').hidden = false;
  }
  if (init.running) setRunning(true);
  if (init.status) renderStatus(init.status);

  showTwitch(init.twitch?.login);
  bothogg.onTwitchAuth((a) => {
    if (a.error) { showTwitch(null); showError(a.error); } else { showTwitch(a.login); showError(''); }
  });
  bothogg.onLog(addLog);
  bothogg.onStatus(renderStatus);
})();
