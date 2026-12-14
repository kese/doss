// doss.im sky — zero-dependency Node server (node:sqlite + SSE)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

// ---------- config ----------
const cfgPath = path.join(ROOT, 'config.json');
let cfg;
if (fs.existsSync(cfgPath)) {
  cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
} else {
  cfg = {
    webhookSecret: crypto.randomBytes(24).toString('hex'),
    ipSalt: crypto.randomBytes(16).toString('hex'),
    wishesPerDay: 5,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

// ---------- db ----------
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'sky.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA auto_vacuum = INCREMENTAL;
CREATE TABLE IF NOT EXISTS wishes (
  id         INTEGER PRIMARY KEY,
  src        TEXT NOT NULL,
  message_id TEXT NOT NULL,
  channel    TEXT,
  video_id   TEXT,
  author     TEXT,
  author_id  TEXT,
  text       TEXT NOT NULL,
  priv       INTEGER NOT NULL DEFAULT 0,
  ip         TEXT,
  cid        TEXT,
  ts         INTEGER NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
  bright     INTEGER NOT NULL DEFAULT 0,
  UNIQUE(src, message_id)
);
CREATE INDEX IF NOT EXISTS idx_wishes_ts ON wishes(ts);
CREATE TABLE IF NOT EXISTS votes (
  star INTEGER NOT NULL,
  ip   TEXT NOT NULL,
  ts   INTEGER NOT NULL,
  PRIMARY KEY (star, ip)
);
`);

const q = {
  insertWish: db.prepare(`INSERT OR IGNORE INTO wishes
    (src,message_id,channel,video_id,author,author_id,text,priv,ip,cid,ts,x,y,z)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
  byId: db.prepare('SELECT * FROM wishes WHERE id = ?'),
  after: db.prepare('SELECT id,src,priv,ip,cid,x,y,z,bright FROM wishes WHERE id > ? ORDER BY id LIMIT ?'),
  newest: db.prepare('SELECT id,src,priv,ip,cid,x,y,z,bright FROM wishes WHERE id <= ? ORDER BY id DESC LIMIT ?'),
  recent: db.prepare('SELECT id,priv,text,ts FROM wishes ORDER BY id DESC LIMIT ?'),
  maxId: db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM wishes'),
  count: db.prepare('SELECT COUNT(*) AS c FROM wishes'),
  countToday: db.prepare(`SELECT COUNT(*) AS c FROM wishes WHERE src='web' AND ip=? AND ts>=?`),
  vote: db.prepare('INSERT OR IGNORE INTO votes (star,ip,ts) VALUES (?,?,?)'),
  unvote: db.prepare('DELETE FROM votes WHERE star=? AND ip=?'),
  votesOf: db.prepare('SELECT COUNT(*) AS c FROM votes WHERE star=?'),
  hasVote: db.prepare('SELECT 1 AS v FROM votes WHERE star=? AND ip=?'),
  setBright: db.prepare('UPDATE wishes SET bright=? WHERE id=?'),
  setPos: db.prepare('UPDATE wishes SET x=?,y=?,z=? WHERE id=?'),
};

// ---------- helpers ----------
function ipOf(req) {
  const raw =
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket.remoteAddress ||
    '';
  return crypto.createHash('sha256').update(cfg.ipSalt + raw).digest('hex').slice(0, 32);
}

function dayStartKST() {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear(), m = kst.getUTCMonth(), d = kst.getUTCDate();
  return Date.UTC(y, m, d) - 9 * 3600 * 1000;
}

function hash01(i) {
  let x = (Math.imul(i, 2654435761) ^ 0x9e3779b9) >>> 0;
  x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0;
  x ^= x >>> 13; x = Math.imul(x, 3266489917) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function place(id, yaw, pitch) {
  if (typeof yaw === "number" && typeof pitch === "number" && isFinite(yaw) && isFinite(pitch)) {
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const f = [Math.sin(yaw) * cp, sp, Math.cos(yaw) * cp];
    const r = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const u = [-Math.sin(yaw) * sp, cp, -Math.cos(yaw) * sp];
    const a = (Math.random() - 0.5) * 0.8;
    const b = (Math.random() - 0.5) * 0.55;
    let vx = f[0] + r[0] * a + u[0] * b;
    let vy = f[1] + r[1] * a + u[1] * b;
    let vz = f[2] + r[2] * a + u[2] * b;
    const L = Math.hypot(vx, vy, vz) || 1;
    const R = 0.95 + Math.random() * 0.4;
    return { x: (vx / L) * R, y: (vy / L) * R, z: (vz / L) * R };
  }
  const a1 = hash01(id * 2 + 1);
  const a2 = hash01(id * 2 + 2);
  const a3 = hash01(id * 3 + 7);
  const y = 1 - 2 * a1;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const th = 2 * Math.PI * a2;
  const R = 0.72 + 0.88 * a3;
  return { x: Math.cos(th) * r * R, y: y * R, z: Math.sin(th) * r * R };
}

function clean(s, max = 300) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- sse ----------
const clients = new Set();
function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(frame); } catch { clients.delete(res); }
  }
}
setInterval(() => {
  for (const res of clients) { try { res.write(': ping\n\n'); } catch { clients.delete(res); } }
}, 20000).unref();

// ---------- insert ----------

function insertWish(row) {
  const info = q.insertWish.run(
    row.src, row.message_id, row.channel ?? null, row.video_id ?? null,
    row.author ?? null, row.author_id ?? null, row.text, row.priv ? 1 : 0,
    row.ip ?? null, row.cid ?? null, row.ts ?? Date.now(), 0, 0, 0
  );
  if (info.changes === 0) return null;
  const id = Number(info.lastInsertRowid);
  const p = place(id, row.yaw, row.pitch);
  q.setPos.run(p.x, p.y, p.z, id);
  return { id, ...p };
}


// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      return res.end(html);
    }

    if (req.method === 'GET' && p === '/healthz') return json(res, 200, { ok: true, stars: q.count.get().c });

    if (req.method === 'GET' && p === '/api/stars') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 40000), 60000);
      const ip = ipOf(req);
      const max = Number(q.maxId.get().m);
      const rows = q.newest.all(max, limit).reverse();
      const stars = rows.map((r) => [
        r.id, +r.x.toFixed(4), +r.y.toFixed(4), +r.z.toFixed(4),
        r.bright, r.priv, r.priv && r.ip === ip ? 1 : 0,
      ]);
      const since2 = Math.max(dayStartKST(), Number(cfg.quotaResetAt) || 0);
      const used = q.countToday.get(ip, since2).c;
      return json(res, 200, { total: q.count.get().c, cursor: max, stars, remaining: Math.max(0, cfg.wishesPerDay - used) });
    }

    if (req.method === 'GET' && p === '/api/recent') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 6), 20);
      const items = q.recent.all(limit).map((r) => ({ id: r.id, priv: r.priv, ts: r.ts, text: r.priv ? null : r.text }));
      return json(res, 200, { items });
    }

    if (req.method === 'GET' && p.startsWith('/api/star/')) {
      const id = Number(p.slice('/api/star/'.length));
      const r = q.byId.get(id);
      if (!r) return json(res, 404, { error: 'not found' });
      const ip = ipOf(req);
      const mine = r.ip === ip;
      if (r.priv && !mine) return json(res, 200, { id, priv: 1, mine: 0 });
      return json(res, 200, { id, priv: r.priv, mine: mine ? 1 : 0, text: r.text, author: r.author || null, bright: r.bright, voted: !!q.hasVote.get(id, ip) });
    }

    if (req.method === 'POST' && p === '/api/wish') {
      const ip = ipOf(req);
      const body = JSON.parse(await readBody(req, 8192) || '{}');
      const text = clean(body.text, 140);
      if (!text) return json(res, 400, { error: 'empty' });
      const since = Math.max(dayStartKST(), Number(cfg.quotaResetAt) || 0);
      const used = q.countToday.get(ip, since).c;
      if (used >= cfg.wishesPerDay) return json(res, 429, { error: 'limit', remaining: 0 });
      const cid = clean(body.cid, 64) || null;
      const out = insertWish({
        src: 'web', message_id: 'w-' + crypto.randomUUID(),
        text, priv: body.priv ? 1 : 0, ip, cid, ts: Date.now(),
        yaw: Number(body.yaw), pitch: Number(body.pitch),
      });
      if (!out) return json(res, 500, { error: 'insert' });
      const payload = { id: out.id, x: out.x, y: out.y, z: out.z, bright: 0, priv: body.priv ? 1 : 0, mine: 1, total: q.count.get().c };
      broadcast('star', { ...payload, mine: 0, text: body.priv ? null : text });
      return json(res, 201, { ...payload, remaining: Math.max(0, cfg.wishesPerDay - used - 1) });
    }

    if (req.method === 'POST' && p === '/api/brighten') {
      const ip = ipOf(req);
      const body = JSON.parse(await readBody(req, 4096) || '{}');
      const id = Number(body.id);
      const r = q.byId.get(id);
      if (!r) return json(res, 404, { error: 'not found' });
      if (r.ip === ip) return json(res, 200, { id, bright: r.bright, on: false, self: true });
      const had = !!q.hasVote.get(id, ip);
      const want = body.on;
      if (want === true) { if (!had) q.vote.run(id, ip, Date.now()); }
      else if (want === false) { if (had) q.unvote.run(id, ip); }
      else if (had) q.unvote.run(id, ip); else q.vote.run(id, ip, Date.now());
      const n = q.votesOf.get(id).c;
      q.setBright.run(n, id);
      broadcast('bright', { id, bright: n });
      return json(res, 200, { id, bright: n, on: !had });
    }

    if (req.method === 'POST' && p === '/webhook') {
      const given = String(req.headers['x-webhook-secret'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      const a = Buffer.from(given);
      const b = Buffer.from(cfg.webhookSecret);
      const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      if (!ok) return json(res, 401, { error: 'unauthorized' });

      const raw = await readBody(req, 4 << 20);
      let body;
      try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'bad json' }); }
      const list = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : []);
      let accepted = 0, dupes = 0, skipped = 0;
      const fresh = [];
      for (const e of list) {
        const text = clean(e.message_text ?? e.text, 300);
        if (!text) { skipped++; continue; }
        const mid = clean(e.message_id ?? e.id, 120) || ('yt-' + crypto.randomUUID());
        const ts = e.timestamp_usec ? Math.round(Number(e.timestamp_usec) / 1000) : Date.now();
        const out = insertWish({
          src: 'yt', message_id: mid, channel: e.channel ?? null, video_id: e.video_id ?? null,
          author: clean(e.author_name, 60), author_id: clean(e.author_channel_id, 80),
          text, priv: 0, ts,
        });
        if (out) { accepted++; fresh.push({ ...out, text, bright: 0, priv: 0, mine: 0 }); }
        else dupes++;
      }
      if (fresh.length) broadcast('bulk', { stars: fresh, total: q.count.get().c });
      return json(res, 200, { ok: true, accepted, dupes, skipped });
    }

    if (req.method === 'GET' && p === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    // static
    if (req.method === 'GET') {
      const rel = p.replace(/^\/+/, '');
      const file = path.join(ROOT, 'public', rel);
      if (file.startsWith(path.join(ROOT, 'public')) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const ext = path.extname(file);
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'public, max-age=3600' });
        return res.end(fs.readFileSync(file));
      }
    }

    json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    try { json(res, 500, { error: 'server' }); } catch {}
  }
});

server.listen(PORT, HOST, () => {
  console.log(`sky listening on http://${HOST}:${PORT}`);
  console.log(`secret file: ${cfgPath}`);
});
