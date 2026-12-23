'use strict';

const fs = require('fs');
const path = require('path');
const { parseAccountLine, serializeAccount } = require('./util');

const API_BASE = 'https://api.github.com';

/** FIFO mutex. Serializes read-modify-write so two callers cannot take the same account. */
class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }

  async run(fn) {
    let release;
    const next = new Promise((resolve) => { release = resolve; });
    const previous = this.tail;
    this.tail = next;
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** GitHub Gist backed stock list. One line = username|password|cookies. */
class GistStock {
  constructor(config = {}, options = {}) {
    const gistCfg = config.gist || config;
    this.token = gistCfg.token || process.env.GITHUB_TOKEN || process.env.GIST_TOKEN || '';
    this.owner = gistCfg.owner || process.env.GITHUB_USER || process.env.GIST_OWNER || '';
    this.gistId = gistCfg.gistId || process.env.GIST_ID || '';
    this.filename = gistCfg.filename || 'accounts.txt';
    this.description = gistCfg.description || 'roblox stock';
    this.sentinel = gistCfg.outOfStockText || '#hết hàng';
    this.stateFile = path.resolve(gistCfg.stateFile || './state.json');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.apiBase = process.env.GITHUB_API_BASE || API_BASE;
    this.mutex = new Mutex();
  }

  async init() {
    if (!this.token) throw new Error('GITHUB_TOKEN / gist.token is required');
    this._loadState();
    if (this.gistId) {
      try {
        await this._api('GET', `/gists/${this.gistId}`);
      } catch (err) {
        if (err.status === 404) this.gistId = '';
        else throw err;
      }
    }
    if (!this.gistId) await this._createGist();
    await this.ensureSentinel();
    return this;
  }

  _loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!this.gistId && data.gistId) this.gistId = data.gistId;
      if (!this.owner && data.owner) this.owner = data.owner;
      if (data.filename && !this.filename) this.filename = data.filename;
    } catch (_) { /* ignore corrupt state */ }
  }

  _saveState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      gistId: this.gistId,
      owner: this.owner,
      filename: this.filename,
    }, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  async _api(method, apiPath, body) {
    const headers = {
      'user-agent': 'roblox-stock/1.0',
      'authorization': `Bearer ${this.token}`,
      'accept': 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'cache-control': 'no-cache',
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await this.fetchImpl(this.apiBase + apiPath, init);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!res.ok) {
      const err = new Error(`GitHub API ${method} ${apiPath} failed (${res.status}): ${(data && data.message) || text}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async _createGist() {
    const data = await this._api('POST', '/gists', {
      description: this.description,
      public: false,
      files: { [this.filename]: { content: this.sentinel + '\n' } },
    });
    this.gistId = data.id;
    this._saveState();
    return data;
  }

  async _read() {
    const gist = await this._api('GET', `/gists/${this.gistId}`);
    const file = gist && gist.files && gist.files[this.filename];
    if (!file) return '';
    if (typeof file.content === 'string') return file.content;
    if (file.raw_url) {
      const res = await this.fetchImpl(file.raw_url + '?cb=' + Date.now(), {
        headers: { 'cache-control': 'no-cache' },
      });
      if (!res.ok) throw new Error(`raw gist read failed (${res.status})`);
      return await res.text();
    }
    throw new Error(`gist file ${this.filename} has no readable content`);
  }

  /** Never send empty content to GitHub: a 422 would leave the gist unusable. */
  async _write(content) {
    const raw = String(content == null ? '' : content);
    const safe = raw.trim() ? raw : this.sentinel + '\n';
    await this._api('PATCH', `/gists/${this.gistId}`, {
      files: { [this.filename]: { content: safe } },
    });
    return safe;
  }

  parseLines(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  }

  async ensureSentinel() {
    return this.mutex.run(async () => {
      const text = await this._read();
      if (this.parseLines(text).length) return false;
      const expected = this.sentinel + '\n';
      if (text === expected) return false;
      await this._write(expected);
      return true;
    });
  }

  async raw() {
    return this._read();
  }

  async count() {
    return this.parseLines(await this._read()).length;
  }

  async inStock() {
    return (await this.count()) > 0;
  }

  /** Append accounts. Existing usernames are skipped so retries cannot double-seed. */
  async push(accounts) {
    const list = Array.isArray(accounts) ? accounts : [accounts];
    return this.mutex.run(async () => {
      const text = await this._read();
      const lines = this.parseLines(text);
      const seen = new Set(lines.map((line) => parseAccountLine(line)?.username).filter(Boolean));
      let added = 0;
      for (const acc of list) {
        const line = typeof acc === 'string' ? acc.trim() : serializeAccount(acc);
        if (!line || line.startsWith('#')) continue;
        const parsed = parseAccountLine(line);
        if (parsed && seen.has(parsed.username)) continue;
        lines.push(line);
        if (parsed) seen.add(parsed.username);
        added++;
      }
      if (added) await this._write(lines.join('\n') + '\n');
      else await this.ensureSentinelUnlocked();
      return { added, count: lines.length };
    });
  }

  async ensureSentinelUnlocked() {
    const text = await this._read();
    if (this.parseLines(text).length) return false;
    const expected = this.sentinel + '\n';
    if (text === expected) return false;
    await this._write(expected);
    return true;
  }

  /** Atomically remove and return one account, or null when stock is empty. */
  async take() {
    return this.mutex.run(async () => {
      const text = await this._read();
      const lines = this.parseLines(text);
      if (!lines.length) {
        const expected = this.sentinel + '\n';
        if (text !== expected) await this._write(expected);
        return null;
      }

      const line = lines.shift();
      // Last line consumed: write the marker, never an empty file.
      const next = lines.length ? lines.join('\n') + '\n' : this.sentinel + '\n';
      await this._write(next);
      return parseAccountLine(line);
    });
  }

  async takeMany(limit = 1) {
    const n = Math.max(0, Math.min(1000, Number(limit) || 0));
    const out = [];
    for (let i = 0; i < n; i++) {
      const acc = await this.take();
      if (!acc) break;
      out.push(acc);
    }
    return out;
  }

  async clear() {
    return this.mutex.run(async () => this._write(this.sentinel + '\n'));
  }
}

module.exports = { GistStock, Mutex };
