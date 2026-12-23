'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { GistStock } = require('../src/gist-store');
const { createApiServer } = require('../src/api');

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
    headers: { getSetCookie: () => [], forEach: () => {} },
  };
}

function fakeGithub() {
  const state = {
    id: 'gist_api',
    files: { 'accounts.txt': { content: '#hết hàng\n', raw_url: 'https://raw.test/accounts.txt' } },
  };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (url === 'https://api.github.com/gists' && method === 'POST') {
      return jsonResponse(201, { id: state.id, files: state.files });
    }
    if (url.startsWith('https://api.github.com/gists/')) {
      if (method === 'GET') return jsonResponse(200, { id: state.id, files: state.files });
      if (method === 'PATCH') {
        const files = JSON.parse(init.body || '{}').files || {};
        for (const [name, patch] of Object.entries(files)) {
          if (!patch || !String(patch.content || '').trim()) {
            return jsonResponse(422, { message: 'Validation Failed' });
          }
          state.files[name] = { content: String(patch.content), raw_url: 'https://raw.test/' + name };
        }
        return jsonResponse(200, { id: state.id, files: state.files });
      }
    }
    return jsonResponse(404, { message: 'not found' });
  };
  return { fetchImpl, state };
}

async function run() {
  const { fetchImpl, state } = fakeGithub();
  const stateFile = path.join(os.tmpdir(), `roblox-api-test-${process.pid}.json`);
  try { fs.unlinkSync(stateFile); } catch (_) { /* absent */ }

  const store = await new GistStock({
    token: 't',
    gistId: '',
    filename: 'accounts.txt',
    outOfStockText: '#hết hàng',
    stateFile,
  }, { fetchImpl }).init();

  await store.push([{ username: 'one', password: 'pw1', cookies: '.ROBLOSECURITY=a' }]);

  const server = createApiServer({
    config: { server: { apiKeys: ['secret'] }, count: 1 },
    store,
    generate: async () => ({ ok: 0, failed: 0 }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-api-key': 'secret' };

  {
    const res = await fetch(base + '/api/account', { headers });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.username, 'one');
    assert.strictEqual(body.remaining, 0);
  }
  assert.strictEqual(state.files['accounts.txt'].content, '#hết hàng\n');

  {
    const res = await fetch(base + '/api/account', { headers });
    assert.strictEqual(res.status, 404);
    const body = await res.json();
    assert.strictEqual(body.error, 'hết hàng');
  }

  {
    const res = await fetch(base + '/api/stock', { headers });
    assert.strictEqual((await res.json()).count, 0);
  }

  {
    const res = await fetch(base + '/api/accounts', {
      method: 'POST',
      headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
      body: JSON.stringify({ accounts: [
        { username: 'two', password: 'pw2', cookies: '.ROBLOSECURITY=b' },
        'three|pw3|.ROBLOSECURITY=c',
      ] }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await res.json()).added, 2);
  }

  {
    const res = await fetch(base + '/api/account?format=raw', { headers });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await res.text(), 'two|pw2|.ROBLOSECURITY=b');
  }

  {
    const res = await fetch(base + '/api/account');
    assert.strictEqual(res.status, 401);
  }

  await new Promise((resolve) => server.close(resolve));
  console.log('ok  api dispensing, sold-out marker, restock and auth');
  console.log('all tests passed');
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
