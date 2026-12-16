// Twitch login that renews itself.
//
// "Connect with Twitch" uses the Device Code Grant flow
// (https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#device-code-grant-flow):
const { request } = require('./util');

const SCOPES = ['user:read:chat', 'user:write:chat', 'moderator:read:chatters'];
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';

async function post(url, params) {
  const r = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  let body = {};
  try { body = await r.json(); } catch { /* empty */ }
  return { ok: r.ok, status: r.status, body };
}

async function startDeviceLogin(clientId, scopes = SCOPES) {
  if (!clientId) throw new Error('Set the Twitch Client ID in Settings first');
  const r = await post('https://id.twitch.tv/oauth2/device', { client_id: clientId, scopes: scopes.join(' ') });
  if (!r.ok) {
    const m = r.body.message || `status ${r.status}`;
    throw new Error(/client/i.test(m) ? `Twitch rejected the Client ID (${m}). Check it in Settings` : `Could not start Twitch login: ${m}`);
  }
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri } = r.body;
  let interval = Math.max(1, r.body.interval || 5) * 1000;
  const deadline = Date.now() + (r.body.expires_in || 1800) * 1000;
  let cancelled = false;

  const poll = async () => {
    while (!cancelled) {
      await new Promise((res) => setTimeout(res, interval));
      if (cancelled) break;
      if (Date.now() > deadline) throw new Error('The login code expired. Press Connect with Twitch again');
      const t = await post(TOKEN_URL, {
        client_id: clientId,
        scopes: scopes.join(' '),
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
      });
      if (t.ok) return tokensFrom(t.body, clientId);
      const m = String(t.body.message || '');
      if (/authorization_pending/i.test(m)) continue;
      if (/slow_down/i.test(m)) { interval += 5000; continue; }
      if (/denied/i.test(m)) throw new Error('Login was declined on Twitch');
      throw new Error(`Twitch login failed: ${m || `status ${t.status}`}`);
    }
    throw new Error('Cancelled');
  };

  return { userCode, verificationUri, poll, cancel: () => { cancelled = true; } };
}

function tokensFrom(body, clientId) {
  return {
    clientId,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + (body.expires_in || 3600) * 1000,
    scopes: body.scope || []
  };
}

class TwitchAuth {
  constructor(tokens, { onChange = () => {} } = {}) {
    this.t = { ...tokens };
    this.onChange = onChange;
    this.refreshing = null;
    this.dead = false;
  }

  static fromToken(token) {
    return new TwitchAuth({ accessToken: String(token).replace(/^oauth:/i, '').trim(), refreshToken: null, expiresAt: null });
  }

  get token() { return this.t.accessToken; }
  get canRefresh() { return !!(this.t.refreshToken && this.t.clientId); }
  get secrets() { return [this.t.accessToken, this.t.refreshToken].filter(Boolean); }

  msUntilRefresh() {
    return this.t.expiresAt ? Math.max(0, this.t.expiresAt - Date.now() - 5 * 60 * 1000) : null;
  }

  refresh() {
    if (!this.canRefresh) return Promise.reject(new Error('Twitch token expired. Paste a new one, or use Connect with Twitch so it renews itself'));
    if (this.dead) return Promise.reject(new Error('Twitch login expired. Press Connect with Twitch again'));
    this.refreshing ||= (async () => {
      try {
        const r = await post(TOKEN_URL, { client_id: this.t.clientId, grant_type: 'refresh_token', refresh_token: this.t.refreshToken });
        if (!r.ok) {
          if (r.status === 400 || r.status === 401) this.dead = true;
          throw new Error(this.dead ? 'Twitch login expired. Press Connect with Twitch again' : `Could not renew the Twitch token (status ${r.status})`);
        }
        this.t = tokensFrom(r.body, this.t.clientId);
        this.onChange({ ...this.t });
        return this.t.accessToken;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }
}

module.exports = { TwitchAuth, startDeviceLogin, SCOPES };
