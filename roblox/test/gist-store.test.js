'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { GistStock } = require('../src/gist-store');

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
    id: 'gist_123',
    files: { 'accounts.txt': { content: '#hết hàng\n', raw_url: 'https://raw.test/accounts.txt' } },
    patches: 0,
  };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (url === 'https://api.github.com/gists' && method === 'POST') {
      return jsonResponse(201, { id: state.id, files: state.files });
    }
    if (url.startsWith('https://api.github.com/gists/')) {
      if (method === 'GET') return jsonResponse(200, { id: state.id, files: state.files });
      if (method === 'PATCH') {
        const body = JSON.parse(init.body || '{}');
        for (const [name, patch] of Object.entries(body.files || {})) {
          if (patch === null) {
            delete state.files[name];
            continue;
          }
          const content = patch && patch.content;
          if (!content || !String(content).trim()) {
            return jsonResponse(422, { message: 'Validation Failed: files cannot be empty' });
          }
          state.files[name] = { content: String(content), raw_url: 'https://raw.test/' + name };
        }
        state.patches++;
        return jsonResponse(200, { id: state.id, files: state.files });
      }
    }
    return jsonResponse(404, { message: 'not found' });
  };
  return { fetchImpl, state };
}

function makeStock(fetchImpl) {
  const stateFile = path.join(os.tmpdir(), `roblox-gist-test-${process.pid}.json`);
  try { fs.unlinkSync(stateFile); } catch (_) { /* absent */ }
  return new GistStock({
    token: 'test-token',
    gistId: '',
    filename: 'accounts.txt',
    outOfStockText: '#hết hàng',
    stateFile,
  }, { fetchImpl });
}

const acc = (n) => ({ username: `user${n}`, password: `pass${n}`, cookies: `.ROBLOSECURITY=tok${n}` });

async function run() {
  {
    const { fetchImpl, state } = fakeGithub();
    const stock = await makeStock(fetchImpl).init();
    assert.strictEqual(stock.gistId, 'gist_123');
    assert.strictEqual(state.files['accounts.txt'].content, '#hết hàng\n');
    console.log('ok  init seeds sentinel');
  }

  {
    const { fetchImpl, state } = fakeGithub();
    const stock = await makeStock(fetchImpl).init();
    await stock.push([acc(1), acc(2)]);
    assert.strictEqual(await stock.count(), 2);

    const first = await stock.take();
    assert.strictEqual(first.username, 'user1');
    assert.strictEqual(await stock.count(), 1);

    const second = await stock.take();
    assert.strictEqual(second.username, 'user2');
    assert.strictEqual(state.files['accounts.txt'].content, '#hết hàng\n');

    const empty = await stock.take();
    assert.strictEqual(empty, null);
    assert.strictEqual(state.files['accounts.txt'].content, '#hết hàng\n');
    console.log('ok  take removes accounts and writes sentinel on the last one');
  }

  {
    const { fetchImpl, state } = fakeGithub();
    const stock = await makeStock(fetchImpl).init();
    const accounts = [acc(1), acc(2), acc(3), acc(4), acc(5)];
    await stock.push(accounts);
    const taken = await Promise.all(Array.from({ length: 5 }, () => stock.take()));
    const names = taken.map((a) => a && a.username).sort();
    assert.deepStrictEqual(names, ['user1', 'user2', 'user3', 'user4', 'user5']);
    assert.strictEqual(await stock.count(), 0);
    assert.strictEqual(state.files['accounts.txt'].content, '#hết hàng\n');
    console.log('ok  concurrent take never serves the same account twice');
  }

  {
    const { fetchImpl, state } = fakeGithub();
    const stock = await makeStock(fetchImpl).init();
    await stock.push([acc(9)]);
    await stock.take();
    assert.strictEqual(state.files['accounts.txt'].content, '#hết hàng\n');
    await stock.push([acc(10)]);
    const text = state.files['accounts.txt'].content;
    assert.ok(!text.includes('#hết hàng'), 'sentinel must be replaced, not left above new stock');
    assert.strictEqual(text, 'user10|pass10|.ROBLOSECURITY=tok10\n');
    console.log('ok  push after sellout replaces the sentinel');
  }

  console.log('all tests passed');
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
