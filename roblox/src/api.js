'use strict';

const http = require('http');
const { log } = require('./util');

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const body = String(text);
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readBody(req, limitBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createApiServer({ config = {}, store, generate }) {
  const serverCfg = config.server || config;
  const keys = Array.isArray(serverCfg.apiKeys)
    ? serverCfg.apiKeys.filter(Boolean)
    : [];

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const route = url.pathname.replace(/\/$/, '') || '/';
      const method = req.method || 'GET';

      if (route === '/health' && method === 'GET') {
        const count = await store.count();
        return sendJson(res, 200, {
          ok: true,
          stock: count,
          inStock: count > 0,
          gistId: store.gistId,
          file: store.filename,
        });
      }

      if (keys.length && !keys.includes(req.headers['x-api-key'])) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      }

      if (route === '/api/account' && method === 'GET') {
        const account = await store.take();
        if (!account) {
          return sendJson(res, 404, { ok: false, error: 'hết hàng', remaining: 0 });
        }
        if (url.searchParams.get('format') === 'raw') {
          return sendText(res, 200, `${account.username}|${account.password}|${account.cookies}`);
        }
        const remaining = await store.count();
        return sendJson(res, 200, {
          ok: true,
          username: account.username,
          password: account.password,
          cookies: account.cookies,
          account: `${account.username}|${account.password}|${account.cookies}`,
          remaining,
        });
      }

      if (route === '/api/stock' && method === 'GET') {
        const count = await store.count();
        return sendJson(res, 200, {
          ok: true,
          count,
          inStock: count > 0,
          outOfStockText: store.sentinel,
        });
      }

      if (route === '/api/accounts' && method === 'POST') {
        const raw = await readBody(req);
        let accounts;
        try {
          const parsed = JSON.parse(raw);
          accounts = Array.isArray(parsed) ? parsed : (parsed.accounts || []);
        } catch (_) {
          accounts = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        }
        const result = await store.push(accounts);
        return sendJson(res, 200, Object.assign({ ok: true }, result));
      }

      if (route === '/api/generate' && method === 'POST') {
        const raw = await readBody(req);
        let requested = null;
        if (raw) {
          try { requested = JSON.parse(raw).count; } catch (_) { /* ignore */ }
        }
        const count = Math.max(1, Math.min(1000, Number(requested) || Number(config.count) || 1));
        if (typeof generate !== 'function') {
          return sendJson(res, 503, { ok: false, error: 'generator is not available in this process' });
        }
        generate(count).catch((err) => log('background generate error:', err.message));
        return sendJson(res, 202, { ok: true, started: count });
      }

      if (route === '/' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          endpoints: [
            'GET /health',
            'GET /api/account',
            'GET /api/account?format=raw',
            'GET /api/stock',
            'POST /api/accounts',
            'POST /api/generate',
          ],
        });
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      log('api error:', err.message);
      if (!res.headersSent) return sendJson(res, 500, { ok: false, error: err.message });
      res.end();
    }
  });
}

module.exports = { createApiServer };
