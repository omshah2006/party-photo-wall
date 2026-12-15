const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const QRCode = require('qrcode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dns = require('dns');
const https = require('https');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const DB_FILE = path.join(UPLOAD_DIR, 'photos.json');
const ADMIN_KEY = process.env.ADMIN_KEY || crypto.randomBytes(4).toString('hex');
const MAX_MB = 30;
const EVENT_TITLE = (process.env.EVENT_TITLE || 'Photo Wall').trim();

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- tiny JSON "database" ----------
let photos = [];
try {
  photos = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch {
  photos = [];
}
function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(photos, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- live updates (Server-Sent Events) ----------
const clients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- helpers ----------
function lanAddress() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return 'localhost';
}
const LAN_URL = `http://${lanAddress()}:${PORT}`;
let PUBLIC_URL = (process.env.PUBLIC_URL || LAN_URL).replace(/\/$/, '');

// ---------- public tunnel (works on any Wi-Fi or cellular) ----------
// Two modes:
//  • Your own domain: set TUNNEL_TOKEN (from the Cloudflare dashboard) and PUBLIC_URL=https://your.domain.
//    The address never changes; cloudflared reconnects to it after sleep or Wi-Fi drops.
//  • Otherwise: a free Cloudflare quick tunnel with a random trycloudflare.com address. Those are deleted
//    if the laptop sleeps or loses its connection, so we health-check the link from the outside and open
//    a fresh one (the link on the wall follows) when it dies.
// Disable both with LOCAL_ONLY=1.
const TUNNEL_TOKEN = process.env.TUNNEL_TOKEN;
const EXE = process.platform === 'win32' ? '.exe' : '';
const CLOUDFLARED = [
  process.env.CLOUDFLARED,
  path.join(__dirname, 'bin', 'cloudflared' + EXE),
  ...(process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'cloudflared' + EXE)),
  '/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared',
].find((p) => p && fs.existsSync(p));
const INSTANCE = crypto.randomBytes(8).toString('hex');
const resolver = new dns.promises.Resolver();
resolver.setServers(['1.1.1.1', '8.8.8.8']); // avoid the OS caching "not found" for a brand-new link

let cf = null, tunnelReadyAt = 0, failures = 0, stopping = false;

function startTunnel() {
  if (process.env.LOCAL_ONLY || stopping) return;
  if (process.env.PUBLIC_URL && !TUNNEL_TOKEN) return; // using some other way to reach this laptop
  if (TUNNEL_TOKEN && !process.env.PUBLIC_URL) {
    console.log('  ⚠️  TUNNEL_TOKEN is set but PUBLIC_URL isn’t — add PUBLIC_URL=https://your.domain to .env\n');
    return;
  }
  if (!CLOUDFLARED) {
    console.log('  ⚠️  cloudflared not found — guests must be on the same Wi-Fi as this laptop.\n     Install it to get a public link: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/\n');
    return;
  }
  console.log(TUNNEL_TOKEN ? `  Connecting ${process.env.PUBLIC_URL}…` : '  Starting public link…');
  // The token goes in via the environment, not the command line, so it doesn't show up in `ps`
  const args = TUNNEL_TOKEN ? ['tunnel', '--no-autoupdate', 'run'] : ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`];
  const env = TUNNEL_TOKEN ? { ...process.env, TUNNEL_TOKEN } : process.env;
  const proc = spawn(CLOUDFLARED, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
  cf = proc;
  let found = false;
  const onData = (buf) => {
    if (found) return;
    const text = String(buf);
    let url = null;
    if (TUNNEL_TOKEN) {
      if (/Registered tunnel connection/i.test(text)) url = process.env.PUBLIC_URL.replace(/\/$/, '');
      else if (/not valid|Unauthorized|invalid token|failed to unmarshal/i.test(text)) console.log('  ⚠️  Cloudflare rejected TUNNEL_TOKEN — copy it again from the dashboard.');
    } else {
      url = (text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/) || [])[0];
    }
    if (!url) return;
    found = true;
    PUBLIC_URL = url;
    tunnelReadyAt = Date.now();
    failures = 0;
    broadcast('info', { url: PUBLIC_URL });
    console.log(`\n  ✅ Public link ready — guests upload at:  ${PUBLIC_URL}`);
    if (!TUNNEL_TOKEN) console.log('     (The wall now shows this link. It can take ~30s before it works.)\n');
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', (code) => {
    if (cf !== proc) return;
    cf = null;
    tunnelReadyAt = 0;
    if (!TUNNEL_TOKEN) { PUBLIC_URL = LAN_URL; broadcast('info', { url: PUBLIC_URL }); } // a custom domain stays the same
    if (stopping) return;
    console.log(`  ⚠️  Public link stopped (cloudflared exited ${code}). Restarting in 5s…`);
    setTimeout(startTunnel, 5000);
  });
}

function restartTunnel(reason) {
  if (!cf) return;
  console.log(`  🔄 ${reason} — getting a fresh public link…`);
  const old = cf;
  cf = null; // so its exit handler doesn't also restart
  tunnelReadyAt = 0;
  old.kill('SIGKILL'); // a hung cloudflared may ignore a polite SIGTERM
  startTunnel();
}

function tunnelWorks(url) {
  return new Promise((resolve) => {
    const lookup = (host, opts, cb) => resolver.resolve4(host).then(
      (a) => (opts && opts.all ? cb(null, a.map((address) => ({ address, family: 4 }))) : cb(null, a[0], 4)),
      (err) => cb(err),
    );
    const req = https.get(`${url}/api/health`, { timeout: 15000, lookup }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve(res.statusCode === 200 && body.includes(INSTANCE)));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

// Every minute, make sure guests can actually reach us through the public link.
setInterval(async () => {
  if (!cf || !tunnelReadyAt || Date.now() - tunnelReadyAt < 60000) return; // give a new link time to go live
  if (await tunnelWorks(PUBLIC_URL)) { failures = 0; return; }
  if (++failures >= 3) restartTunnel('Public link stopped responding');
}, 60000);

// If the laptop slept, the old link is almost certainly gone — replace it right away.
let lastTick = Date.now();
setInterval(() => {
  const gap = Date.now() - lastTick;
  lastTick = Date.now();
  if (gap > 60000) restartTunnel(`Laptop was asleep for ${Math.round(gap / 60000)} min`);
}, 10000);

// Keep the Mac (and the projector display) awake while the server runs.
if (process.platform === 'darwin') {
  spawn('caffeinate', ['-dimsu', '-w', String(process.pid)], { stdio: 'ignore', detached: true }).unref();
}

function shutdown() {
  stopping = true;
  if (cf) cf.kill('SIGKILL');
  process.exit(0);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const publicPhoto = (p) => ({ id: p.id, url: `/photos/${p.file}`, name: p.name, caption: p.caption, at: p.at });

function requireAdmin(req, res, next) {
  if (req.query.key === ADMIN_KEY || req.get('x-admin-key') === ADMIN_KEY) return next();
  res.status(401).send('Wrong or missing admin key.');
}

// ---------- uploads ----------
const ALLOWED = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/heic': '.heic', 'image/heif': '.heif',
};
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const ext = ALLOWED[file.mimetype] || '.jpg';
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, Boolean(ALLOWED[file.mimetype])),
});

// ---------- app ----------
const app = express();
app.disable('x-powered-by');

// The guest page and the wall show EVENT_TITLE; it's filled in wherever the HTML says {{TITLE}}.
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (file) => (req, res) => fs.readFile(path.join(__dirname, 'public', file), 'utf8', (err, html) => {
  if (err) return res.sendStatus(500);
  res.type('html').send(html.replaceAll('{{TITLE}}', escapeHtml(EVENT_TITLE)));
});
app.get('/', page('upload.html'));
app.get('/wall', page('wall.html'));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use('/photos', (req, res, next) => (req.path.endsWith('.json') || req.path.includes('.tmp') ? res.sendStatus(404) : next()));
app.use('/photos', express.static(UPLOAD_DIR, { maxAge: '7d', index: false }));

app.get('/api/photos', (req, res) => res.json(photos.map(publicPhoto)));

app.get('/api/health', (req, res) => res.type('text').send(INSTANCE));

app.get('/api/info', (req, res) => res.json({ url: PUBLIC_URL, count: photos.length }));

app.get('/qr.svg', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const svg = await QRCode.toString(PUBLIC_URL, { type: 'svg', margin: 1, color: { dark: '#111', light: '#fff' } });
  res.type('image/svg+xml').send(svg);
});

app.post('/api/upload', (req, res) => {
  upload.single('photo')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `Photo is over ${MAX_MB} MB.` : 'Upload failed.';
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'That file type isn’t supported — please pick a photo.' });

    const photo = {
      id: crypto.randomUUID(),
      file: req.file.filename,
      originalName: clean(req.file.originalname, 200),
      name: clean(req.body.name, 40),
      caption: clean(req.body.caption, 120),
      at: new Date().toISOString(),
    };
    photos.push(photo);
    save();
    broadcast('photo', publicPhoto(photo));
    res.json({ ok: true, photo: publicPhoto(photo) });
  });
});

app.get('/events', (req, res) => {
  // Exact content type (no "; charset") so cloudflared streams instead of buffering
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

// ---------- admin ----------
app.get('/api/admin/check', requireAdmin, (req, res) => res.json({ ok: true }));

app.delete('/api/admin/photos/:id', requireAdmin, (req, res) => {
  const idx = photos.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [photo] = photos.splice(idx, 1);
  save();
  fs.rm(path.join(UPLOAD_DIR, photo.file), { force: true }, () => {});
  broadcast('remove', { id: photo.id });
  res.json({ ok: true });
});

app.get('/api/admin/download', requireAdmin, (req, res) => {
  const stamp = new Date().toISOString().slice(0, 10);
  res.attachment(`party-photos-${stamp}.zip`);
  const zip = archiver('zip', { store: true }); // photos are already compressed
  zip.on('error', (e) => res.destroy(e));
  zip.pipe(res);

  const csv = ['file,caption,uploaded_at,original_name'];
  photos.forEach((p, i) => {
    const when = new Date(p.at).toTimeString().slice(0, 8).replace(/:/g, '');
    const zipName = `${String(i + 1).padStart(4, '0')}-${when}${path.extname(p.file)}`;
    zip.file(path.join(UPLOAD_DIR, p.file), { name: `photos/${zipName}` });
    const q = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
    csv.push([zipName, p.caption, p.at, p.originalName].map(q).join(','));
  });
  zip.append(csv.join('\n'), { name: 'photos.csv' });
  zip.finalize();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎉 ${EVENT_TITLE} is running!\n`);
  console.log(`  Guests upload at:   ${PUBLIC_URL}${PUBLIC_URL === LAN_URL ? '   (same Wi-Fi only)' : ''}`);
  console.log(`  Projector wall:     http://localhost:${PORT}/wall`);
  console.log(`  Admin / download:   http://localhost:${PORT}/admin?key=${ADMIN_KEY}`);
  if (/^(pick-a-secret|change-me)$/.test(ADMIN_KEY)) console.log('\n  ⚠️  ADMIN_KEY is still the example value — change it in .env so guests can’t delete photos.');
  if (!process.env.ADMIN_KEY) console.log('\n  (Set ADMIN_KEY=yourkey to keep the admin key the same between restarts.)');
  console.log(`\n  ${photos.length} photo(s) already saved in ./uploads\n`);
  startTunnel();
});
