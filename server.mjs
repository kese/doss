// doss.im sky — zero-dependency HTTP server + PostgreSQL (pg Pool) + SSE
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

// BIGINT(int8)와 COUNT(*)를 숫자로 받는다(기본값은 문자열).
pg.types.setTypeParser(20, (value) => Number(value));

// ---------- config (environment only) ----------
const DATABASE_URL = process.env.DATABASE_URL || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const IP_SALT = process.env.IP_SALT || '';
const WISHES_PER_DAY = Number(process.env.WISHES_PER_DAY || 5);
const QUOTA_RESET_AT = Number(process.env.QUOTA_RESET_AT || 0);

for (const [name, value] of [['DATABASE_URL', DATABASE_URL], ['WEBHOOK_SECRET', WEBHOOK_SECRET], ['IP_SALT', IP_SALT]]) {
  if (!value) {
    console.error(`missing required environment variable: ${name}`);
    process.exit(1);
  }
}

// ---------- db ----------
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wishes (
  id         SERIAL PRIMARY KEY,
  src        TEXT NOT NULL,
  message_id TEXT NOT NULL,
  channel    TEXT,
  video_id   TEXT,
  author     TEXT,
  author_id  TEXT,
  text       TEXT NOT NULL,
  priv       BOOLEAN NOT NULL DEFAULT false,
  ip         TEXT,
  cid        TEXT,
  ts         BIGINT NOT NULL,
  x          DOUBLE PRECISION NOT NULL,
  y          DOUBLE PRECISION NOT NULL,
  z          DOUBLE PRECISION NOT NULL,
  bright     INTEGER NOT NULL DEFAULT 0,
  UNIQUE(src, message_id)
);
CREATE INDEX IF NOT EXISTS idx_wishes_ts ON wishes(ts);
CREATE INDEX IF NOT EXISTS idx_wishes_id ON wishes(id);
CREATE TABLE IF NOT EXISTS votes (
  star INTEGER NOT NULL,
  ip   TEXT NOT NULL,
  ts   BIGINT NOT NULL,
  PRIMARY KEY (star, ip)
);
`;

async function initSchema() {
  for (let attempt = 1; attempt <= 30; attempt++) {
    try {
      await pool.query(SCHEMA);
      return;
    } catch (err) {
      if (attempt === 30) throw err;
      console.error(`db not ready (attempt ${attempt}): ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// ---------- access log + app-level auto-block ----------
const ACCESS_LOG = process.env.ACCESS_LOG || '/app/logs/access.log';
const BLOCK_FILE = process.env.BLOCK_FILE || '/app/logs/ip-blocks.json';
const SCAN_RE = /(wp-admin|wp-login|\/\.env|\/\.git\/|phpmyadmin|\/\.\.\/|\/etc\/passwd|union\s+select|wrangler\.toml|vercel\.json|serviceaccount\/token|\.aws|\.ssh|\.s3cfg|\.zsh_history)/i;
const ABUSE_WINDOW_MS = 60 * 60 * 1000;
const FOURXX_LIMIT = 150;
const SCAN_LIMIT = 2;
const BLOCK_MS = 8 * 3600 * 1000;
const MAX_BLOCK_MS = 7 * 24 * 3600 * 1000;

function clientIp(req) {
  // Cloudflare Tunnel 이 강제로 채우는 CF-Connecting-IP 만 신뢰한다.
  // X-Forwarded-For 는 클라이언트가 임의로 넣을 수 있어 위조 가능하므로 사용하지 않는다.
  const raw = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '';
  return String(raw).replace(/^::ffff:/, '');
}

function loadBlocks() {
  try {
    const data = JSON.parse(fs.readFileSync(BLOCK_FILE, 'utf8'));
    const now = Date.now();
    return new Map(Object.entries(data).filter(([, v]) => v && v.until > now));
  } catch { return new Map(); }
}

const blockedIp = loadBlocks();
const abuse = new Map();   // ip -> { hits: [ts], scans: [ts] }

function saveBlocks() {
  try {
    fs.mkdirSync(path.dirname(BLOCK_FILE), { recursive: true });
    fs.writeFileSync(BLOCK_FILE, JSON.stringify(Object.fromEntries(blockedIp)));
  } catch {}
}

function logLine(obj) {
  try {
    fs.mkdirSync(path.dirname(ACCESS_LOG), { recursive: true });
    fs.appendFile(ACCESS_LOG, JSON.stringify(obj) + '\n', () => {});
  } catch {}
}

const BLOCK_COUNTS = BLOCK_FILE.replace(/\.json$/, '') + '-counts.json';
function loadBlockCounts() {
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(BLOCK_COUNTS, 'utf8')))); } catch { return new Map(); }
}
const blockCounts = loadBlockCounts(); // ip -> { n, last }
function saveBlockCounts() {
  try { fs.writeFileSync(BLOCK_COUNTS, JSON.stringify(Object.fromEntries(blockCounts))); } catch {}
}
const WEEK_MS = 30 * 24 * 3600 * 1000;

// 만료된 차단/오래된 집계를 주기적으로 정리해 메모리와 상태 파일이 무한히 커지지 않게 한다.
setInterval(() => {
  const now = Date.now();
  for (const [ip, v] of blockedIp) {
    if (!v.perm && v.until <= now) blockedIp.delete(ip);
  }
  const cut = now - ABUSE_WINDOW_MS;
  for (const [ip, a] of abuse) {
    a.hits = a.hits.filter((t) => t > cut);
    a.scans = a.scans.filter((t) => t > cut);
    if (!a.hits.length && !a.scans.length) abuse.delete(ip);
  }
  for (const [ip, c] of blockCounts) {
    if (!c || now - (c.last || 0) > WEEK_MS) blockCounts.delete(ip);
  }
  saveBlocks();
  saveBlockCounts();
}, 10 * 60 * 1000).unref();

function escalateMs(ip) {
  const nowMs = Date.now();
  const prev = blockCounts.get(ip);
  const prior = prev && nowMs - prev.last < WEEK_MS ? prev.n : 0;
  blockCounts.set(ip, { n: prior + 1, last: nowMs });
  saveBlockCounts();
  if (prior === 0) return BLOCK_MS;
  if (prior === 1) return 24 * 3600 * 1000;
  return 0; // 3번째 차단부터 영구(기한 없음)
}
const PERM_UNTIL = 4102444800000; // 2100-01-01 (영구 차단 표시용)

function noteAbuse(ip, status, pathName) {
  if (!ip || ip === '127.0.0.1' || ip === '::1') return;
  const now = Date.now();
  // 이미 차단 중인 IP의 요청은 다시 집계하지 않는다(차단 중 스캔이 재차단을 연쇄 유발하는 것 방지).
  const cur = blockedIp.get(ip);
  if (cur && cur.until > now) return;
  let a = abuse.get(ip);
  if (!a) { a = { hits: [], scans: [] }; abuse.set(ip, a); }
  const cut = now - ABUSE_WINDOW_MS;
  a.hits = a.hits.filter((t) => t > cut);
  a.scans = a.scans.filter((t) => t > cut);
  if (status === 400 || status === 403 || status === 404) a.hits.push(now);
  if (SCAN_RE.test(pathName)) a.scans.push(now);
  if (a.hits.length >= FOURXX_LIMIT || a.scans.length >= SCAN_LIMIT) {
    const ms = escalateMs(ip);
    const perm = ms === 0;
    const until = perm ? PERM_UNTIL : now + ms;
    const reason = a.scans.length >= SCAN_LIMIT ? 'scans' : '4xx';
    blockedIp.set(ip, { until, sec: perm ? 0 : Math.round(ms / 1000), perm: perm || undefined, reason });
    abuse.delete(ip);
    saveBlocks();
    logLine({ t: Math.floor(now / 1000), ev: 'block', ip, sec: perm ? 0 : Math.round(ms / 1000), perm: perm || undefined, reason });
  }
}

// ---------- helpers ----------
function ipOf(req) {
  const raw = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '';
  return crypto.createHash('sha256').update(IP_SALT + raw).digest('hex').slice(0, 32);
}

function dayStartKST() {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear(), m = kst.getUTCMonth(), d = kst.getUTCDate();
  return Date.UTC(y, m, d) - 9 * 3600 * 1000;
}

function quotaSince() {
  return Math.max(dayStartKST(), QUOTA_RESET_AT);
}

function hash01(i) {
  let x = (Math.imul(i, 2654435761) ^ 0x9e3779b9) >>> 0;
  x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0;
  x ^= x >>> 13; x = Math.imul(x, 3266489917) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function place(id, yaw, pitch) {
  if (typeof yaw === 'number' && typeof pitch === 'number' && isFinite(yaw) && isFinite(pitch)) {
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

// 소원으로 보기 어려운 채팅(한 글자, 자모/이모지/기호만, 명령어)은 저장하지 않는다.
const GREETING_ONLY = new Set([
  '안녕', '안녕하세요', '안녕하세용', '안녕하십니까', '하이', '하잉', 'ㅎㅇ',
  '반가워', '반가워요', '반갑습니다', '헬로', '헬로우', 'hello', 'hi', '히',
]);
const REACTION_ONLY = new Set([
  '우와', '와', '오', '오오', '와우', '우왕', '대박', '헐', '네', '네네',
  '굿', '굿굿', '멋져', '멋지다', '레전드', '대박이다',
]);


// YouTube 채팅 이모지 shortcode(:red_heart:)를 유니코드로 바꾼다.
const EMOJI_CODES = {
  folded_hands: '🙏',
  red_heart: '❤️',
  four_leaf_clover: '🍀',
  sparkles: '✨',
  green_heart: '💚',
  pink_heart: '🩷',
  star: '⭐',
  two_hearts: '💕',
  sparkler: '🎇',
  heart_suit: '♥️',
  shooting_star: '🌠',
  dizzy: '💫',
  glowing_star: '🌟',
  white_heart: '🤍',
  light_blue_heart: '🩵',
  smiling_face_with_heart_eyes: '😍',
  blue_heart: '💙',
  sparkling_heart: '💖',
  loudly_crying_face: '😭',
  heart_hands: '🫶',
  purple_heart: '💜',
  elbowcough: '🤧',
  growing_heart: '💗',
  yellow_heart: '💛',
  clapping_hands: '👏',
  face_holding_back_tears: '🥹',
  thanksdoc: '🩺',
  milky_way: '🌌',
  orange_heart: '🧡',
  grinning_face: '😀',
  smiling_face_with_hearts: '🥰',
  pleading_face: '🥺',
  beating_heart: '💓',
  yougotthis: '💪',
  thinking_face: '🤔',
  washhands: '🧼',
  goodvibes: '✌️',
  comet: '☄️',
  thumbs_up: '👍',
  virtualhug: '🫂',
  revolving_hearts: '💞',
  heart_exclamation: '❣️',
  fire: '🔥',
  smiling_face_with_smiling_eyes: '😊',
  cow: '🐮',
  grinning_squinting_face: '😆',
  shamrock: '☘️',
  see_no_evil_monkey: '🙈',
  smiling_face: '🙂',
  yt: '▶️',
  heart_with_arrow: '💘',
  star_struck: '🤩',
  red_envelope: '🧧',
  smiling_face_with_tear: '🥲',
  soccer_ball: '⚽',
  nazar_amulet: '🧿',
  heart_on_fire: '❤️‍🔥',
  grinning_face_with_smiling_eyes: '😁',
  panda: '🐼',
  dog: '🐶',
  pile_of_poo: '💩',
  kiwi_fruit: '🥝',
  waving_hand: '👋',
  stayhome: '🏠',
  hundred_points: '💯',
  face_blowing_a_kiss: '😘',
  party_popper: '🎉',
  warning: '⚠️',
  double_exclamation_mark: '‼️',
  brown_heart: '🤎',
  tiger: '🐯',
  mending_heart: '❤️‍🩹',
  eyes: '👀',
  wing: '🪽',
  grinning_face_with_big_eyes: '😃',
  blueberries: '🫐',
  christmas_tree: '🎄',
  beaming_face_with_smiling_eyes: '😁',
  chillwcat: '😺',
  socialdist: '🧍',
  woman_bowing: '🙇‍♀️',
  face_with_tears_of_joy: '😂',
  money_with_wings: '💸',
  black_heart: '🖤',
  money_bag: '💰',
  snowflake: '❄️',
  money_mouth_face: '🤑',
  fleur_de_lis: '⚜️',
  partying_face: '🥳',
  smiling_face_with_halo: '😇',
  kiss: '💋',
  man_genie: '🧞‍♂️',
  sunflower: '🌻',
  heart_with_ribbon: '💝',
  fireworks: '🎆',
  hand_with_index_finger_and_thumb_crossed: '🫰',
  baby: '👶',
  shelterin: '⛺',
  radioactive: '☢️',
  slightly_smiling_face: '🙂',
  smiling_cat_with_heart_eyes: '😻',
  palm_down_hand: '🫳',
  confetti_ball: '🎊',
  rainbow: '🌈',
  hugging_face: '🤗',
  raising_hands: '🙌',
  globe_showing_asia_australia: '🌏',
  pirate_flag: '🏴‍☠️',
  lotus: '🪷',
  wind_chime: '🎐',
  upside_down_face: '🙃',
  flexed_biceps: '💪',
  weary_cat: '🙀',
  crossed_fingers: '🤞',
  light_bulb: '💡',
  squinting_face_with_tongue: '😝',
  peach: '🍑',
  red_question_mark: '❓',
  crescent_moon: '🌙',
  person_gesturing_ok: '🙆'
};

function normalizeEmoji(text) {
  return String(text ?? '')
    .replace(/:([a-z0-9_]{2,40}):/g, (match, code) => {
      if (EMOJI_CODES[code]) return EMOJI_CODES[code];
      // 이름 형태(밑줄 포함 또는 3자 이상)의 알 수 없는 코드는 제거하고, 시간(12:30) 같은 값은 둔다.
      if (code.includes('_') || code.length >= 3) return '';
      return match;
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// 욕설·비하·혐오·정치 발언은 소원 별하늘에 남기지 않는다(규칙 기반, LLM 미사용).
const BANNED_PATTERNS = [
  /(?<!수)시발(?!표)/, /씨발/, /씨팔/, /시팔/, /ㅅㅂ/, /ㅆㅂ/, /좆/, /좃/, /지랄/, /병신/, /븅신/,
  /개새끼/, /미친놈/, /미친년/, /닥쳐/, /꺼져/, /뒤져/, /창녀/, /걸레/, /염병/, /썅/, /좆같/, /개같/, /좃같/,
  /\bfuck\w*\b/i, /\bshit\w*\b/i, /\bbitch\w*\b/i, /\basshole\b/i, /\bcunt\b/i, /\bpussy\b/i,
  /\bfaggot\b/i, /\bnigg(?:er|a)\b/i, /\bslut\b/i, /\bwhore\b/i, /\bbastard\b/i, /\bretard\w*\b/i,
  /짱깨/, /짱개/, /조센징/, /짱꼴라/, /니그로/, /검둥이/, /김치녀/, /김치남/, /일베/,
  /빨갱이/, /좌빨/, /우빨/, /국짐/, /틀딱/, /급식충/, /맘충/, /된장녀/, /개저씨/, /(?<![가-힣])홍어(?![가-힣])/,
  /정신병자/, /벙어리/, /절름발이/,
  /이재명/, /윤석열/, /문재인/, /박근혜/, /김정은/, /트럼프/, /바이든/,
  /탄핵/, /민주당/, /국민의힘/, /정의당/, /개혁신당/, /좌파/, /우파/,
  /(?<![가-힣])대선(?![가-힣])/, /(?<![가-힣])총선(?![가-힣])/, /국회의원/,
];

function isWishLike(text) {
  const s = String(text ?? '').trim();
  if (s.length < 2) return false;
  // 한글/영문이 하나도 없으면 숫자·이모지·기호만 있는 채팅으로 본다.
  if (!/[가-힣A-Za-z]/.test(s)) return false;
  if (/^[!/]/.test(s)) return false;
  const normalized = s.toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
  if (GREETING_ONLY.has(normalized)) return false;
  if (REACTION_ONLY.has(normalized)) return false;
  for (const pattern of BANNED_PATTERNS) {
    if (pattern.test(s)) return false;
  }
  return true;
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

// ---------- queries ----------
async function insertWish(row) {
  const inserted = await pool.query(
    `INSERT INTO wishes (src,message_id,channel,video_id,author,author_id,text,priv,ip,cid,ts,x,y,z)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,0,0)
     ON CONFLICT (src, message_id) DO NOTHING
     RETURNING id`,
    [
      row.src, row.message_id, row.channel ?? null, row.video_id ?? null,
      row.author ?? null, row.author_id ?? null, row.text, !!row.priv,
      row.ip ?? null, row.cid ?? null, row.ts ?? Date.now(),
    ],
  );
  if (inserted.rowCount === 0) return null;
  const id = inserted.rows[0].id;
  const p = place(id, row.yaw, row.pitch);
  await pool.query('UPDATE wishes SET x=$1, y=$2, z=$3 WHERE id=$4', [p.x, p.y, p.z, id]);
  return { id, ...p };
}

const starRow = (r, ip) => [
  r.id, +Number(r.x).toFixed(4), +Number(r.y).toFixed(4), +Number(r.z).toFixed(4),
  r.bright, r.priv ? 1 : 0, r.priv && r.ip === ip ? 1 : 0,
];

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

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json; charset=utf-8' };

// ---------- hardening ----------
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://wcs.pstatic.net; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://wcs.pstatic.net https://wcs.naver.net; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
};

const RATE_LIMIT_PER_MIN = 240;
const rateBuckets = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || bucket.reset <= now) {
    bucket = { count: 0, reset: now + 60000 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_PER_MIN;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (bucket.reset <= now) rateBuckets.delete(key);
  }
}, 60000).unref();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const isHead = req.method === 'HEAD';
  const method = isHead ? 'GET' : req.method;

  for (const name of Object.keys(SECURITY_HEADERS)) res.setHeader(name, SECURITY_HEADERS[name]);
  if (isHead) {
    const end = res.end.bind(res);
    res.end = () => end();
  }

  const startedAt = Date.now();
  const rawIp = clientIp(req);
  res.on('finish', () => {
    noteAbuse(rawIp, res.statusCode, p);
    logLine({ t: Math.floor(startedAt / 1000), ip: rawIp, m: req.method, p: p.slice(0, 120), s: res.statusCode, ms: Date.now() - startedAt });
  });

  try {
    const blockedUntil = blockedIp.get(rawIp)?.until || 0;
    if (blockedUntil > Date.now() && p !== '/healthz') {
      const sec = blockedIp.get(rawIp)?.perm ? 86400 : Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000));
      res.setHeader('retry-after', String(sec));
      return json(res, 429, { error: 'blocked', retryAfter: sec });
    }

    if (p.startsWith('/api/') && isRateLimited(ipOf(req))) {
      res.setHeader('retry-after', '60');
      return json(res, 429, { error: 'rate_limited' });
    }

    if (method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      return res.end(html);
    }

    if (method === 'GET' && p === '/healthz') {
      const c = await pool.query('SELECT COUNT(*) AS c FROM wishes');
      return json(res, 200, { ok: true, stars: Number(c.rows[0].c) });
    }

    if (method === 'GET' && p === '/api/stars') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 40000), 60000);
      const ip = ipOf(req);
      const maxRow = await pool.query('SELECT COALESCE(MAX(id),0) AS m FROM wishes');
      const max = Number(maxRow.rows[0].m);
      const rows = (await pool.query(
        'SELECT id,src,priv,ip,cid,x,y,z,bright FROM wishes WHERE id <= $1 ORDER BY id DESC LIMIT $2',
        [max, limit],
      )).rows.reverse();
      const total = Number((await pool.query('SELECT COUNT(*) AS c FROM wishes')).rows[0].c);
      const used = Number((await pool.query(
        "SELECT COUNT(*) AS c FROM wishes WHERE src='web' AND ip=$1 AND ts>=$2",
        [ip, quotaSince()],
      )).rows[0].c);
      return json(res, 200, {
        total,
        cursor: max,
        stars: rows.map((r) => starRow(r, ip)),
        remaining: Math.max(0, WISHES_PER_DAY - used),
      });
    }

    if (method === 'GET' && p === '/api/recent') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 6), 20);
      const rows = (await pool.query('SELECT id,priv,text,ts FROM wishes ORDER BY id DESC LIMIT $1', [limit])).rows;
      const items = rows.map((r) => ({ id: r.id, priv: r.priv ? 1 : 0, ts: Number(r.ts), text: r.priv ? null : r.text }));
      return json(res, 200, { items });
    }

    if (method === 'GET' && p.startsWith('/api/star/')) {
      const id = Number(p.slice('/api/star/'.length));
      const found = await pool.query('SELECT * FROM wishes WHERE id=$1', [id]);
      const r = found.rows[0];
      if (!r) return json(res, 404, { error: 'not found' });
      const ip = ipOf(req);
      const mine = r.ip === ip;
      if (r.priv && !mine) return json(res, 200, { id, priv: 1, mine: 0 });
      const voted = (await pool.query('SELECT 1 AS v FROM votes WHERE star=$1 AND ip=$2', [id, ip])).rowCount > 0;
      return json(res, 200, {
        id, priv: r.priv ? 1 : 0, mine: mine ? 1 : 0, text: r.text,
        author: r.author || null, bright: r.bright, voted,
      });
    }

    if (method === 'POST' && p === '/api/wish') {
      const ip = ipOf(req);
      const body = JSON.parse((await readBody(req, 8192)) || '{}');
      const text = normalizeEmoji(clean(body.text, 140));
      if (!text) return json(res, 400, { error: 'empty' });
      if (!isWishLike(text)) return json(res, 400, { error: 'blocked' });
      const since = quotaSince();
      const used = Number((await pool.query(
        "SELECT COUNT(*) AS c FROM wishes WHERE src='web' AND ip=$1 AND ts>=$2",
        [ip, since],
      )).rows[0].c);
      if (used >= WISHES_PER_DAY) return json(res, 429, { error: 'limit', remaining: 0 });
      const cid = clean(body.cid, 64) || null;
      const out = await insertWish({
        src: 'web', message_id: 'w-' + crypto.randomUUID(),
        text, priv: body.priv ? 1 : 0, ip, cid, ts: Date.now(),
        yaw: Number(body.yaw), pitch: Number(body.pitch),
      });
      if (!out) return json(res, 500, { error: 'insert' });
      const total = Number((await pool.query('SELECT COUNT(*) AS c FROM wishes')).rows[0].c);
      const payload = { id: out.id, x: out.x, y: out.y, z: out.z, bright: 0, priv: body.priv ? 1 : 0, mine: 1, total };
      broadcast('star', { ...payload, mine: 0, text: body.priv ? null : text });
      return json(res, 201, { ...payload, remaining: Math.max(0, WISHES_PER_DAY - used - 1) });
    }

    if (method === 'POST' && p === '/api/brighten') {
      const ip = ipOf(req);
      const body = JSON.parse((await readBody(req, 4096)) || '{}');
      const id = Number(body.id);
      const found = await pool.query('SELECT * FROM wishes WHERE id=$1', [id]);
      const r = found.rows[0];
      if (!r) return json(res, 404, { error: 'not found' });
      if (r.ip === ip) return json(res, 200, { id, bright: r.bright, on: false, self: true });
      const had = (await pool.query('SELECT 1 AS v FROM votes WHERE star=$1 AND ip=$2', [id, ip])).rowCount > 0;
      const want = body.on;
      if (want === true) {
        if (!had) await pool.query('INSERT INTO votes (star,ip,ts) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, ip, Date.now()]);
      } else if (want === false) {
        if (had) await pool.query('DELETE FROM votes WHERE star=$1 AND ip=$2', [id, ip]);
      } else if (had) {
        await pool.query('DELETE FROM votes WHERE star=$1 AND ip=$2', [id, ip]);
      } else {
        await pool.query('INSERT INTO votes (star,ip,ts) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, ip, Date.now()]);
      }
      const n = Number((await pool.query('SELECT COUNT(*) AS c FROM votes WHERE star=$1', [id])).rows[0].c);
      await pool.query('UPDATE wishes SET bright=$1 WHERE id=$2', [n, id]);
      broadcast('bright', { id, bright: n });
      return json(res, 200, { id, bright: n, on: !had });
    }

    if (method === 'POST' && p === '/webhook') {
      const given = String(req.headers['x-webhook-secret'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      const a = Buffer.from(given);
      const b = Buffer.from(WEBHOOK_SECRET);
      const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      if (!ok) return json(res, 401, { error: 'unauthorized' });

      const raw = await readBody(req, 4 << 20);
      let body;
      try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'bad json' }); }
      const list = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : []);
      let accepted = 0, dupes = 0, skipped = 0;
      const fresh = [];
      for (const e of list) {
        const text = normalizeEmoji(clean(e.message_text ?? e.text, 300));
        if (!text || !isWishLike(text)) { skipped++; continue; }
        const mid = clean(e.message_id ?? e.id, 120) || ('yt-' + crypto.randomUUID());
        const ts = e.timestamp_usec ? Math.round(Number(e.timestamp_usec) / 1000) : Date.now();
        const out = await insertWish({
          src: 'yt', message_id: mid, channel: e.channel ?? null, video_id: e.video_id ?? null,
          author: clean(e.author_name, 60), author_id: clean(e.author_channel_id, 80),
          text, priv: 0, ts,
        });
        if (out) { accepted++; fresh.push({ ...out, text, bright: 0, priv: 0, mine: 0 }); }
        else dupes++;
      }
      if (fresh.length) {
        const total = Number((await pool.query('SELECT COUNT(*) AS c FROM wishes')).rows[0].c);
        broadcast('bulk', { stars: fresh, total });
      }
      return json(res, 200, { ok: true, accepted, dupes, skipped });
    }

    if (method === 'GET' && p === '/api/stream') {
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
    if (method === 'GET') {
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

await initSchema();
server.listen(PORT, HOST, () => {
  console.log(`sky listening on http://${HOST}:${PORT}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => pool.end().finally(() => process.exit(0)));
  });
}
