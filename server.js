import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys';

const app = express();
const PORT = process.env.PORT || 3001;
const API_KEY = process.env.WHATSAPP_API_KEY || 'change-this-secret-key';
const AUTH_DIR = process.env.AUTH_DIR || path.join(process.cwd(), 'auth_info_baileys');

app.use(cors());
app.use(express.json());

// Runtime state
const runtime = {
  socket: null,
  status: 'disconnected', // disconnected | connecting | qr | open
  qr: null,
  qrDataUrl: null,
  pairingCodePending: false,
  connectAttempt: 0,
  user: null
};

function requireApiKey(req, res, next) {
  const provided = req.headers['x-api-key'] || req.query.key;
  if (!API_KEY || provided !== API_KEY) {
    return res.status(401).json({ success: false, error: 'Unauthorized: invalid API key' });
  }
  next();
}

function clearAuthDir() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('Failed to clear auth dir:', err);
  }
}

function hasLinkedCreds() {
  try {
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    // Unfinished pairing check
    if (creds.me && !creds.account) {
      clearAuthDir();
      return false;
    }
    return Boolean(creds.account);
  } catch {
    return false;
  }
}

function normalizePhone(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  digits = digits.replace(/^0+/, '');
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

async function connectWhatsApp({ forPairing = false } = {}) {
  const attempt = ++runtime.connectAttempt;
  runtime.status = 'connecting';
  runtime.qr = null;
  runtime.qrDataUrl = null;

  if (runtime.socket) {
    try {
      runtime.socket.end(undefined);
    } catch {}
    runtime.socket = null;
  }

  // Wipe incomplete pairing state if needed
  const credsPath = path.join(AUTH_DIR, 'creds.json');
  if (fs.existsSync(credsPath)) {
    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      if (creds.me && !creds.account) {
        clearAuthDir();
      }
    } catch {}
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  if (attempt !== runtime.connectAttempt) return null;

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.macOS('Chrome'),
    ...(forPairing ? { qrTimeout: 60000 } : {})
  });

  runtime.socket = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    if (attempt !== runtime.connectAttempt) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr && !runtime.pairingCodePending) {
      runtime.qr = qr;
      runtime.status = 'qr';
      try {
        runtime.qrDataUrl = await QRCode.toDataURL(qr);
      } catch {
        runtime.qrDataUrl = null;
      }
    }

    if (connection === 'open') {
      runtime.status = 'open';
      runtime.qr = null;
      runtime.qrDataUrl = null;
      runtime.pairingCodePending = false;
      runtime.user = {
        id: sock.user?.id || '',
        name: sock.user?.name || ''
      };
      console.log('WhatsApp connected:', runtime.user.id);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      runtime.status = 'disconnected';
      runtime.socket = null;
      runtime.user = null;

      if (loggedOut) {
        console.log('WhatsApp logged out — clearing auth state');
        clearAuthDir();
      } else {
        console.log('WhatsApp connection closed, reconnecting in 5s...');
        setTimeout(() => {
          if (attempt === runtime.connectAttempt) {
            connectWhatsApp().catch((e) => console.error('Reconnect error:', e));
          }
        }, 5000);
      }
    }
  });

  return sock;
}

// Health check (for Render + keep-alive pings)
app.get('/health', (req, res) => {
  res.json({ ok: true, status: runtime.status });
});

// Status endpoint
app.get('/whatsapp/status', requireApiKey, (req, res) => {
  res.json({
    status: runtime.status,
    qrDataUrl: runtime.qrDataUrl,
    user: runtime.user
  });
});

// Start QR connection
app.post('/whatsapp/connect', requireApiKey, async (req, res) => {
  try {
    runtime.pairingCodePending = false;
    await connectWhatsApp({ forPairing: false });
    res.json({ success: true, status: runtime.status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Request pairing code
app.post('/whatsapp/pair', requireApiKey, async (req, res) => {
  try {
    const cleanPhone = normalizePhone(req.body?.phone);
    if (!cleanPhone || cleanPhone.length < 11) {
      return res.status(400).json({ success: false, error: 'Enter valid phone number with country code' });
    }

    clearAuthDir();
    runtime.pairingCodePending = true;
    const sock = await connectWhatsApp({ forPairing: true });

    // Wait for initial QR event before requesting pairing code
    const code = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        runtime.pairingCodePending = false;
        reject(new Error('Timed out waiting for socket readiness'));
      }, 20000);

      const handler = async (update) => {
        if (update.qr) {
          sock.ev.off('connection.update', handler);
          clearTimeout(timeout);
          try {
            const pairingCode = await sock.requestPairingCode(cleanPhone);
            resolve(pairingCode);
          } catch (err) {
            runtime.pairingCodePending = false;
            reject(err);
          }
        }
      };

      sock.ev.on('connection.update', handler);
    });

    res.json({ success: true, pairingCode: code });
  } catch (err) {
    runtime.pairingCodePending = false;
    res.status(500).json({ success: false, error: err.message });
  }
});

// Disconnect & clear session
app.post('/whatsapp/disconnect', requireApiKey, async (req, res) => {
  try {
    runtime.connectAttempt++;
    if (runtime.socket) {
      try {
        await runtime.socket.logout();
      } catch {}
      try {
        runtime.socket.end(undefined);
      } catch {}
      runtime.socket = null;
    }
    clearAuthDir();
    runtime.status = 'disconnected';
    runtime.qr = null;
    runtime.qrDataUrl = null;
    runtime.user = null;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Send WhatsApp text message
app.post('/whatsapp/send', requireApiKey, async (req, res) => {
  try {
    if (!runtime.socket || runtime.status !== 'open') {
      return res.status(503).json({
        success: false,
        status: runtime.status,
        error: `WhatsApp is not connected (status: ${runtime.status})`
      });
    }

    const cleanNumber = normalizePhone(req.body?.phone);
    const message = String(req.body?.message || '').trim();
    if (!cleanNumber || !message) {
      return res.status(400).json({ success: false, error: 'phone and message are required' });
    }

    const jid = `${cleanNumber}@s.whatsapp.net`;
    await runtime.socket.sendMessage(jid, { text: message });

    res.json({ success: true, to: cleanNumber });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Simple Admin Link UI (visit /link?key=YOUR_API_KEY)
app.get('/link', requireApiKey, (req, res) => {
  const key = encodeURIComponent(req.query.key || '');
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Harisumiran WhatsApp Link</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f8fafc; display: flex; justify-content: center; padding: 32px 16px; }
    .card { background: #fff; border-radius: 16px; padding: 24px; max-width: 420px; width: 100%; box-shadow: 0 10px 30px rgba(0,0,0,.08); text-align: center; }
    button { background: #7a1426; color: #fff; border: 0; padding: 10px 16px; border-radius: 10px; font-weight: 600; cursor: pointer; margin: 6px; }
    button.sec { background: #e2e8f0; color: #0f172a; }
    input { width: 100%; padding: 10px; border: 1px solid #cbd5e1; border-radius: 10px; margin: 8px 0; box-sizing: border-box; }
    img { max-width: 240px; border: 1px solid #e2e8f0; border-radius: 12px; margin: 12px auto; display: block; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Harisumiran WhatsApp Link</h2>
    <p id="status">Loading...</p>
    <div id="qrBox"></div>
    <button onclick="connectQR()">Generate QR</button>
    <button class="sec" onclick="disconnectWA()">Disconnect</button>
    <hr style="margin:16px 0;border:0;border-top:1px solid #e2e8f0" />
    <input id="phone" placeholder="10-digit mobile or 91XXXXXXXXXX" />
    <button onclick="pairPhone()">Get Pairing Code</button>
    <p id="pairOut" style="font-size:20px;font-weight:700;letter-spacing:2px;"></p>
  </div>
  <script>
    const key = "${key}";
    async function poll() {
      const r = await fetch('/whatsapp/status?key=' + key);
      const d = await r.json();
      document.getElementById('status').innerText = 'Status: ' + d.status + (d.user?.id ? ' (' + d.user.id.split(':')[0] + ')' : '');
      document.getElementById('qrBox').innerHTML = d.qrDataUrl ? '<img src="' + d.qrDataUrl + '" />' : '';
    }
    async function connectQR() {
      await fetch('/whatsapp/connect?key=' + key, { method: 'POST' });
      setTimeout(poll, 1200);
    }
    async function disconnectWA() {
      await fetch('/whatsapp/disconnect?key=' + key, { method: 'POST' });
      setTimeout(poll, 800);
    }
    async function pairPhone() {
      const phone = document.getElementById('phone').value;
      document.getElementById('pairOut').innerText = 'Generating...';
      const r = await fetch('/whatsapp/pair?key=' + key, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone })
      });
      const d = await r.json();
      document.getElementById('pairOut').innerText = d.pairingCode || d.error || 'Failed';
    }
    poll();
    setInterval(poll, 3000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`WhatsApp server listening on port ${PORT}`);
  if (hasLinkedCreds()) {
    console.log('Existing WhatsApp session found — auto-connecting...');
    connectWhatsApp().catch((e) => console.error('Boot connect error:', e));
  }
});
