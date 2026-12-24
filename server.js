'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 80);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'entries.json');
const BACKUP_FILE = path.join(DATA_DIR, 'entries.bak.json');
const PUBLIC_DIR = __dirname;
const ACCESS_PASSWORD = (process.env.ACCESS_PASSWORD || '').trim();
const TOKEN_SECRET =
  process.env.TOKEN_SECRET ||
  crypto.createHash('sha256').update(`shengli:${ACCESS_PASSWORD}`).digest();

const STATIC_ALLOWLIST = new Set([
  '/index.html',
  '/styles.css',
  '/algorithm.js',
  '/app.js',
  '/manifest.webmanifest',
  '/sw.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png'
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

// ---------------- 数据持久化（原子写入 + 自动备份） ----------------
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function isValidDateStr(str) {
  if (typeof str !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function sanitizeEntries(list) {
  if (!Array.isArray(list)) return [];
  const map = new Map();
  for (const raw of list) {
    if (!raw || !isValidDateStr(raw.startDate)) continue;
    const startDate = raw.startDate.trim();
    let endDate = null;
    if (raw.endDate && isValidDateStr(raw.endDate) && raw.endDate.trim() >= startDate) {
      endDate = raw.endDate.trim();
    }
    const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 100) : '';
    map.set(startDate, { id: startDate, startDate, endDate, note });
  }
  return Array.from(map.values()).sort((a, b) => a.startDate.localeCompare(b.startDate));
}

function readStore() {
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) {
    return { version: 1, updatedAt: null, entries: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const entries = sanitizeEntries(Array.isArray(raw) ? raw : raw.entries);
    return {
      version: 1,
      updatedAt: raw.updatedAt || null,
      entries
    };
  } catch (err) {
    // 若主文件意外损坏，尝试从备份恢复
    if (fs.existsSync(BACKUP_FILE)) {
      try {
        const bak = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
        const entries = sanitizeEntries(Array.isArray(bak) ? bak : bak.entries);
        return { version: 1, updatedAt: bak.updatedAt || null, entries };
      } catch {
        // fall through
      }
    }
    console.error('[store] Failed to read entries.json:', err.message);
    return { version: 1, updatedAt: null, entries: [] };
  }
}

function writeStore(entries) {
  ensureDataDir();
  const clean = sanitizeEntries(entries);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: clean
  };
  const json = JSON.stringify(payload, null, 2);

  // 先留一份旧备份
  if (fs.existsSync(DATA_FILE)) {
    try {
      fs.copyFileSync(DATA_FILE, BACKUP_FILE);
    } catch {
      // 忽略备份失败以免阻塞保存
    }
  }

  // 写临时文件后原子 rename，防止断电损坏
  const tmpFile = `${DATA_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmpFile, json, 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
  return payload;
}

// ---------------- 可选口令鉴权 ----------------
function signToken() {
  const payload = Buffer.from(JSON.stringify({ ok: true, iat: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!ACCESS_PASSWORD) return true;
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAuthorized(req) {
  if (!ACCESS_PASSWORD) return true;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return verifyToken(auth.slice(7).trim());
  }
  return false;
}

function safeComparePassword(input) {
  if (typeof input !== 'string') return false;
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(ACCESS_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------- HTTP 辅助 ----------------
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const normalized = pathname === '/' ? '/index.html' : pathname;
  if (!STATIC_ALLOWLIST.has(normalized)) {
    sendJson(res, 404, { error: 'Not Found' });
    return;
  }

  const filePath = path.join(PUBLIC_DIR, normalized);
  if (!fs.existsSync(filePath)) {
    sendJson(res, 404, { error: 'Not Found' });
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = { 'Content-Type': mime };
  if (normalized === '/sw.js') {
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
  } else if (normalized === '/manifest.webmanifest' || normalized === '/index.html') {
    headers['Cache-Control'] = 'no-cache';
  } else {
    headers['Cache-Control'] = 'public, max-age=3600';
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

// ---------------- 路由 ----------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // 健康检查（无需鉴权）
    if (pathname === '/api/health' && method === 'GET') {
      const store = readStore();
      sendJson(res, 200, {
        ok: true,
        authRequired: Boolean(ACCESS_PASSWORD),
        count: store.entries.length,
        updatedAt: store.updatedAt
      });
      return;
    }

    // 口令登录
    if (pathname === '/api/auth/login' && method === 'POST') {
      if (!ACCESS_PASSWORD) {
        sendJson(res, 200, { ok: true, token: null, authRequired: false });
        return;
      }
      const body = await readJsonBody(req);
      if (!safeComparePassword(body.password || '')) {
        sendJson(res, 401, { error: '口令不正确' });
        return;
      }
      sendJson(res, 200, { ok: true, token: signToken(), authRequired: true });
      return;
    }

    // 受保护的数据 API
    if (pathname.startsWith('/api/entries')) {
      if (!isAuthorized(req)) {
        sendJson(res, 401, { error: '需要输入访问口令', authRequired: true });
        return;
      }

      // 获取全部记录
      if (pathname === '/api/entries' && method === 'GET') {
        const store = readStore();
        sendJson(res, 200, store);
        return;
      }

      // 全量覆盖保存（导入/迁移/清空）
      if (pathname === '/api/entries' && method === 'PUT') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.entries)) {
          sendJson(res, 400, { error: 'entries 必须是数组' });
          return;
        }
        const saved = writeStore(body.entries);
        sendJson(res, 200, saved);
        return;
      }

      // 新增或更新单条记录
      if (pathname === '/api/entries' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!body || !isValidDateStr(body.startDate)) {
          sendJson(res, 400, { error: 'startDate 格式无效（应为 YYYY-MM-DD）' });
          return;
        }
        if (body.endDate && (!isValidDateStr(body.endDate) || body.endDate < body.startDate)) {
          sendJson(res, 400, { error: '结束日期无效或早于开始日期' });
          return;
        }
        const store = readStore();
        let list = store.entries;
        if (body.originalStartDate && isValidDateStr(body.originalStartDate)) {
          list = list.filter((e) => e.startDate !== body.originalStartDate);
        }
        list = list.filter((e) => e.startDate !== body.startDate);
        list.push({
          id: body.startDate,
          startDate: body.startDate,
          endDate: body.endDate || null,
          note: typeof body.note === 'string' ? body.note.trim().slice(0, 100) : ''
        });
        const saved = writeStore(list);
        sendJson(res, 200, saved);
        return;
      }

      // 删除单条记录
      const delMatch = /^\/api\/entries\/(\d{4}-\d{2}-\d{2})$/.exec(pathname);
      if (delMatch && method === 'DELETE') {
        const targetDate = delMatch[1];
        const store = readStore();
        const filtered = store.entries.filter((e) => e.startDate !== targetDate);
        const saved = writeStore(filtered);
        sendJson(res, 200, saved);
        return;
      }

      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    // 静态文件
    if (method === 'GET' || method === 'HEAD') {
      serveStatic(req, res, pathname);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    if (err.message === 'INVALID_JSON') {
      sendJson(res, 400, { error: '请求 JSON 格式错误' });
    } else if (err.message === 'PAYLOAD_TOO_LARGE') {
      sendJson(res, 413, { error: '请求体过大' });
    } else {
      console.error('[server] Error:', err);
      sendJson(res, 500, { error: '服务器内部错误' });
    }
  }
});

ensureDataDir();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[晴周期] Server running on http://0.0.0.0:${PORT}`);
  console.log(`[晴周期] Data file: ${DATA_FILE}`);
  console.log(`[晴周期] Password protection: ${ACCESS_PASSWORD ? 'ENABLED' : 'disabled'}`);
});
