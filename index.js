'use strict';

const express = require('express');
const { Client } = require('discord.js-selfbot-v13');
const fs   = require('fs');
const path = require('path');
const https = require('https');

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

/* ─── DOSYA DEPOLAMA ─────────────────────────────────── */

const DATA_FILE = path.join(__dirname, 'data.json');

function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch {
    return {
      accounts: [],
      messages: [],
      targetChannels: [],
      delay: 3,
      typing: true,
      prefix: '',
      loop: true
    };
  }
}

function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

let data = loadData();

/* Captcha login state — e-posta -> { email, password, captcha_rqtoken, captcha_sitekey, ticket } */
const loginCaptchaStates = new Map();

/* ─── CLIENT HAVUZU ──────────────────────────────────── */

const clients = new Map();

function buildClient(token) {
  return new Promise(function(resolve, reject) {
    const c = new Client({ checkUpdate: false });
    const t = setTimeout(function() {
      try { c.destroy(); } catch(e) {}
      reject(new Error('Baglanti zaman asimi'));
    }, 20000);
    c.once('ready', function() { clearTimeout(t); resolve(c); });
    c.once('error', function(e) { clearTimeout(t); reject(e); });
    c.login(token).catch(function(e) { clearTimeout(t); reject(new Error('Gecersiz token')); });
  });
}

async function ensureClient(acc) {
  let c = clients.get(acc.id);
  if (c && c.isReady()) return c;
  c = await buildClient(acc.token);
  clients.set(acc.id, c);
  return c;
}

/* ─── DISCORD AUTH API (e-posta/sifre -> token) ─────── */

function discordPost(urlPath, body, extraHeaders) {
  extraHeaders = extraHeaders || {};
  return new Promise(function(resolve, reject) {
    const payload = JSON.stringify(body);

    const superProps = Buffer.from(JSON.stringify({
      os: 'Windows',
      browser: 'Chrome',
      device: '',
      system_locale: 'tr-TR',
      browser_user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.142 Safari/537.36',
      browser_version: '125.0.6422.142',
      os_version: '10',
      referrer: '',
      referring_domain: '',
      referrer_current: '',
      referring_domain_current: '',
      release_channel: 'stable',
      client_build_number: 310698,
      client_event_source: null
    })).toString('base64');

    const options = {
      hostname: 'discord.com',
      path: '/api/v9' + urlPath,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Accept': '*/*',
        'Accept-Language': 'tr,en-US;q=0.9,en;q=0.8',
        'Origin': 'https://discord.com',
        'Referer': 'https://discord.com/login',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.142 Safari/537.36',
        'sec-ch-ua': '"Google Chrome";v="125", "Chromium";v="125", "Not.A/Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'X-Discord-Locale': 'tr',
        'X-Discord-Timezone': 'Europe/Istanbul',
        'X-Super-Properties': superProps
      }, extraHeaders)
    };

    const req = https.request(options, function(res) {
      let raw = '';
      res.on('data', function(d) { raw += d; });
      res.on('end', function() {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch(e) { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function loginWithPassword(email, password, captchaKey, captchaRqToken) {
  const body = {
    login: email,
    password: password,
    undelete: false,
    captcha_key: captchaKey || null,
    captcha_rqtoken: captchaRqToken || undefined,
    login_source: null,
    gift_code_sku_id: null
  };
  if (!body.captcha_key) delete body.captcha_rqtoken;

  const r = await discordPost('/auth/login', body);
  console.log('[AUTH] HTTP ' + r.status + ' ->', JSON.stringify(r.body).slice(0, 200));

  if (r.body && r.body.token) return { token: r.body.token, mfa: false };
  if (r.body && r.body.mfa)   return { mfa: true, ticket: r.body.ticket };

  // Captcha gerekli — state kaydet, frontend'e haber ver
  if (r.body && r.body.captcha_key && r.body.captcha_rqtoken && r.body.captcha_sitekey) {
    return {
      captcha: true,
      captcha_rqtoken: r.body.captcha_rqtoken,
      captcha_sitekey: r.body.captcha_sitekey
    };
  }

  const msg = (r.body && r.body.message)
    ? r.body.message
    : (r.body && r.body.errors ? JSON.stringify(r.body.errors) : 'HTTP ' + r.status + ' - Giris basarisiz');
  throw new Error(msg);
}

async function loginWithMfa(ticket, code) {
  const r = await discordPost('/auth/mfa/totp', { code: code, ticket: ticket });
  if (r.body && r.body.token) return r.body.token;
  throw new Error((r.body && r.body.message) ? r.body.message : '2FA kodu hatali');
}

/* ─── LOG & YARDIMCI ─────────────────────────────────── */

let logs     = [];
let running  = false;
let stopFlag = false;

function log(msg, type) {
  type = type || 'info';
  const e = { time: new Date().toLocaleTimeString('tr-TR'), msg: msg, type: type };
  logs.unshift(e);
  if (logs.length > 300) logs.pop();
  console.log('[' + e.time + '] [' + type.toUpperCase() + '] ' + msg);
}

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

/* ─── DONGU ──────────────────────────────────────────── */

async function sendLoop() {
  running  = true;
  stopFlag = false;
  log('Dongu baslatildi', 'success');

  let msgIndex = 0;
  let accIndex = 0;

  while (!stopFlag) {
    const msgs     = data.messages.filter(function(m) { return m.trim(); });
    const channels = data.targetChannels;
    const accs     = data.accounts;

    if (!msgs.length || !channels.length || !accs.length) {
      log('Mesaj, kanal veya hesap eksik — bekleniyor...', 'warn');
      await sleep(4000);
      continue;
    }

    const msg = msgs[msgIndex % msgs.length];
    msgIndex++;

    const acc = accs[accIndex % accs.length];
    accIndex++;

    let client;
    try {
      client = await ensureClient(acc);
    } catch(err) {
      log('[' + acc.username + '] Baglanamadi: ' + err.message, 'error');
      await sleep(5000);
      continue;
    }

    for (let i = 0; i < channels.length; i++) {
      const channelId = channels[i];
      if (stopFlag) break;

      const cycleStart = Date.now();

      try {
        const channel = await client.channels.fetch(channelId).catch(function() { return null; });
        if (!channel) { log('Kanal bulunamadi: ' + channelId, 'error'); continue; }

        if (data.typing) {
          await channel.sendTyping();
          const typingMs = Math.min(msg.length * 55 + 400, 4000);
          await sleep(typingMs);
        }

        if (stopFlag) break;

        const prefix   = data.prefix || '';
        const finalMsg = prefix + msg;
        await channel.send(finalMsg);

        const preview = finalMsg.length > 70 ? finalMsg.slice(0, 70) + '...' : finalMsg;
        log('[' + acc.username + '] -> #' + (channel.name || channelId) + ': ' + preview, 'success');
      } catch(err) {
        log('[' + acc.username + '] Hata (' + channelId + '): ' + err.message, 'error');
        if (err.code === 429 || (err.message && err.message.includes('rate'))) {
          log('Rate limit! 30s bekleniyor...', 'warn');
          await sleep(30000);
          continue;
        }
      }

      if (stopFlag) break;

      const targetMs = Math.max(500, (data.delay || 3) * 1000);
      const elapsed  = Date.now() - cycleStart;
      const wait     = Math.max(0, targetMs - elapsed);
      if (wait > 0) await sleep(wait);
    }

    if (stopFlag) break;
    if (!data.loop) { log('Tek tur tamamlandi.', 'info'); break; }
  }

  running  = false;
  stopFlag = false;
  log('Dongu durdu', 'warn');
}

/* ─── API ROUTES ─────────────────────────────────────── */

// Token ile dogrudan giris
app.post('/api/accounts/token', async function(req, res) {
  const token = (req.body.token || '').trim();
  if (!token) return res.status(400).json({ error: 'Token bos olamaz' });

  try {
    const client = await buildClient(token);
    const user   = client.user;
    const acc    = { id: user.id, username: user.tag, email: req.body.email || '', token: token };

    data.accounts = data.accounts.filter(function(a) { return a.id !== acc.id; });
    data.accounts.push(acc);
    saveData();
    clients.set(acc.id, client);
    log('Token ile hesap eklendi: ' + acc.username, 'success');
    return res.json({ ok: true, username: acc.username, id: acc.id });
  } catch(err) {
    return res.status(400).json({ error: 'Gecersiz token: ' + err.message });
  }
});

// E-posta/sifre ile giris
app.post('/api/accounts/login', async function(req, res) {
  const email    = req.body.email;
  const password = req.body.password;
  if (!email || !password) return res.status(400).json({ error: 'E-posta ve sifre gerekli' });

  try {
    const result = await loginWithPassword(email, password);

    if (result.captcha) {
      // Captcha gerekiyor — state kaydet ve frontend'e bilgi ver
      loginCaptchaStates.set(email, {
        email: email, password: password,
        captcha_rqtoken: result.captcha_rqtoken,
        captcha_sitekey: result.captcha_sitekey
      });
      return res.json({
        captcha: true,
        email: email,
        sitekey: result.captcha_sitekey,
        rqtoken: result.captcha_rqtoken
      });
    }

    if (result.mfa) {
      // 2FA gerekiyor — state kaydet
      loginCaptchaStates.set(email, {
        email: email, password: password,
        mfa_ticket: result.ticket
      });
      return res.json({ mfa: true, ticket: result.ticket, email: email });
    }

    const client = await buildClient(result.token);
    const user   = client.user;
    const acc    = { id: user.id, username: user.tag, email: email, token: result.token };

    data.accounts = data.accounts.filter(function(a) { return a.id !== acc.id; });
    data.accounts.push(acc);
    saveData();
    clients.set(acc.id, client);
    loginCaptchaStates.delete(email);
    log('Hesap eklendi: ' + acc.username, 'success');
    return res.json({ ok: true, username: acc.username, id: acc.id });
  } catch(err) {
    log('Giris hatasi: ' + err.message, 'error');
    return res.status(400).json({ error: err.message });
  }
});

// 2FA dogrulama
app.post('/api/accounts/mfa', async function(req, res) {
  const ticket = req.body.ticket;
  const code   = req.body.code;
  const email  = req.body.email || '';
  if (!ticket || !code) return res.status(400).json({ error: 'Ticket ve kod gerekli' });

  try {
    const token  = await loginWithMfa(ticket, code);
    const client = await buildClient(token);
    const user   = client.user;
    const acc    = { id: user.id, username: user.tag, email: email, token: token };

    data.accounts = data.accounts.filter(function(a) { return a.id !== acc.id; });
    data.accounts.push(acc);
    saveData();
    clients.set(acc.id, client);
    loginCaptchaStates.delete(email);
    log('2FA ile hesap eklendi: ' + acc.username, 'success');
    return res.json({ ok: true, username: acc.username, id: acc.id });
  } catch(err) {
    return res.status(400).json({ error: err.message });
  }
});

// Captcha cözuldu tekrar dene
app.post('/api/accounts/captcha', async function(req, res) {
  const email       = req.body.email;
  const captchaKey  = req.body.captcha_key;
  if (!email || !captchaKey) return res.status(400).json({ error: 'E-posta ve captcha key gerekli' });

  const st = loginCaptchaStates.get(email);
  if (!st) return res.status(400).json({ error: 'Giris bilgileri bulunamadi, yeniden deneyin' });

  try {
    const result = await loginWithPassword(
      st.email, st.password, captchaKey, st.captcha_rqtoken
    );

    if (result.captcha) {
      // Tekrar captcha — muhtemelen yanlis cevap
      loginCaptchaStates.set(email, Object.assign(st, {
        captcha_rqtoken: result.captcha_rqtoken,
        captcha_sitekey: result.captcha_sitekey
      }));
      return res.status(400).json({
        error: 'Captcha yanlis cozuldu, tekrar deneyin',
        captcha: true,
        sitekey: result.captcha_sitekey
      });
    }

    if (result.mfa) {
      loginCaptchaStates.set(email, Object.assign(st, { mfa_ticket: result.ticket }));
      return res.json({ mfa: true, ticket: result.ticket, email: email });
    }

    const client = await buildClient(result.token);
    const user   = client.user;
    const acc    = { id: user.id, username: user.tag, email: email, token: result.token };

    data.accounts = data.accounts.filter(function(a) { return a.id !== acc.id; });
    data.accounts.push(acc);
    saveData();
    clients.set(acc.id, client);
    loginCaptchaStates.delete(email);
    log('Captcha + hesap eklendi: ' + acc.username, 'success');
    return res.json({ ok: true, username: acc.username, id: acc.id });
  } catch(err) {
    return res.status(400).json({ error: err.message });
  }
});

// Hesap sil
app.delete('/api/accounts/:id', function(req, res) {
  const id = req.params.id;
  const c  = clients.get(id);
  if (c) { try { c.destroy(); } catch(e) {} clients.delete(id); }
  data.accounts = data.accounts.filter(function(a) { return a.id !== id; });
  saveData();
  return res.json({ ok: true });
});

// Hesap listesi
app.get('/api/accounts', function(req, res) {
  return res.json(data.accounts.map(function(a) {
    const c = clients.get(a.id);
    return { id: a.id, username: a.username, email: a.email, online: !!(c && c.isReady()) };
  }));
});

// Sunucular
app.get('/api/guilds', async function(req, res) {
  const acc = data.accounts[0];
  if (!acc) return res.status(400).json({ error: 'Hesap yok' });
  try {
    const client = await ensureClient(acc);
    const guilds = client.guilds.cache.map(function(g) { return { id: g.id, name: g.name }; });
    return res.json(guilds);
  } catch(err) {
    return res.status(400).json({ error: err.message });
  }
});

// Kanallar
app.get('/api/channels/:guildId', async function(req, res) {
  const acc = data.accounts[0];
  if (!acc) return res.status(400).json({ error: 'Hesap yok' });
  try {
    const client = await ensureClient(acc);
    const guild  = await client.guilds.fetch(req.params.guildId);
    await guild.channels.fetch();
    const TEXT = ['GUILD_TEXT','GUILD_NEWS','GUILD_PUBLIC_THREAD','GUILD_PRIVATE_THREAD', 0, 5, 11, 12];
    const channels = guild.channels.cache
      .filter(function(c) { return TEXT.includes(c.type); })
      .map(function(c) { return { id: c.id, name: c.name, parentName: c.parent ? c.parent.name : '' }; })
      .sort(function(a, b) {
        return a.parentName.localeCompare(b.parentName) || a.name.localeCompare(b.name);
      });
    return res.json(channels);
  } catch(err) {
    return res.status(400).json({ error: err.message });
  }
});

// Konfigurasyon kaydet
app.post('/api/config', function(req, res) {
  if (req.body.messages       !== undefined) data.messages       = req.body.messages;
  if (req.body.targetChannels !== undefined) data.targetChannels = req.body.targetChannels;
  if (req.body.delay          !== undefined) data.delay          = Number(req.body.delay);
  if (req.body.typing         !== undefined) data.typing         = Boolean(req.body.typing);
  if (req.body.prefix         !== undefined) data.prefix         = String(req.body.prefix);
  if (req.body.loop           !== undefined) data.loop           = Boolean(req.body.loop);
  saveData();
  return res.json({ ok: true });
});

app.get('/api/config', function(req, res) { return res.json(data); });

// Basla / Durdur
app.post('/api/start', async function(req, res) {
  if (running) return res.status(400).json({ error: 'Zaten calisiyor' });
  if (!data.accounts.length) return res.status(400).json({ error: 'Hesap eklenmemis' });
  sendLoop();
  return res.json({ ok: true });
});

app.post('/api/stop', function(req, res) {
  stopFlag = true;
  return res.json({ ok: true });
});

// Durum
app.get('/api/status', function(req, res) {
  return res.json({
    running: running,
    accounts: data.accounts.map(function(a) {
      const c = clients.get(a.id);
      return { id: a.id, username: a.username, online: !!(c && c.isReady()) };
    }),
    logs: logs.slice(0, 60)
  });
});

/* ─── SUNUCU BASLAT ──────────────────────────────────── */

const PORT = process.env.PORT || 3000;
app.listen(PORT, function() {
  console.log('\n Discord Tool v2 -> http://localhost:' + PORT + '\n');

  // Kaydedilmis hesaplari otomatik bagla
  data.accounts.forEach(function(acc) {
    buildClient(acc.token)
      .then(function(c) { clients.set(acc.id, c); log('Oturum acildi: ' + acc.username, 'success'); })
      .catch(function(e) { log(acc.username + ' baglanamadi: ' + e.message, 'warn'); });
  });
});
