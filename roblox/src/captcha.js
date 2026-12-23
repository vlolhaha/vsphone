'use strict';

const readline = require('readline');
const { sleep, log } = require('./util');

/**
 * FunCaptcha/Arkose solver. Default mode uses a 2captcha-compatible
 * createTask/getTaskResult endpoint; "manual" prints the blob and waits
 * for a token typed into the terminal.
 */
class CaptchaSolver {
  constructor(config = {}) {
    this.config = config;
    this.mode = config.mode || 'service';
    this.apiUrl = String(config.apiUrl || 'https://api.2captcha.com').replace(/\/$/, '');
    this.apiKey = config.apiKey || process.env.CAPTCHA_KEY || '';
    this.taskType = config.taskType || 'FunCaptchaTaskProxyless';
    this.websiteUrl = config.websiteUrl || 'https://www.roblox.com/';
    this.arkoselabsSubdomain = config.funcaptchaApiJSSubdomain || 'https://roblox-api.arkoselabs.com/';
    this.timeoutMs = Number(config.timeoutMs) || 180000;
    this.pollIntervalMs = Number(config.pollIntervalMs) || 2000;
  }

  async solve(context = {}) {
    if (this.mode === 'manual') return this._manual(context);
    return this._service(context);
  }

  async _service({ blob, publicKey, proxy, userAgent, cookies }) {
    if (!this.apiKey) throw new Error('CAPTCHA_KEY / captcha.apiKey is required in service mode');

    const task = {
      type: this.taskType,
      websiteURL: this.websiteUrl,
      websitePublicKey: publicKey,
      funcaptchaApiJSSubdomain: this.arkoselabsSubdomain,
      data: JSON.stringify({ blob }),
      userAgent: userAgent || '',
    };
    if (cookies) task.websiteCookies = cookies;

    if (this.taskType !== 'FunCaptchaTaskProxyless' && proxy) {
      const parsed = normalizedProxyParts(proxy);
      Object.assign(task, {
        proxyType: parsed.protocol === 'socks5' ? 'socks5' : 'http',
        proxyAddress: parsed.hostname,
        proxyPort: Number(parsed.port) || 80,
        proxyLogin: parsed.username || undefined,
        proxyPassword: parsed.password || undefined,
      });
    }

    const created = await this._post('/createTask', {
      clientKey: this.apiKey,
      task,
    });
    const taskId = created.taskId || created.task?.taskId;
    if (!taskId) throw new Error(`captcha createTask failed: ${JSON.stringify(created)}`);

    const deadline = Date.now() + this.timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      await sleep(this.pollIntervalMs);
      last = await this._post('/getTaskResult', {
        clientKey: this.apiKey,
        taskId,
      });
      if (last.status === 'ready' || last.status === 'ready_report') {
        const token = last.solution && (last.solution.token || last.solution.gRecaptchaResponse);
        if (!token) throw new Error(`captcha solved but no token: ${JSON.stringify(last)}`);
        return token;
      }
      if (last.errorId && Number(last.errorId) !== 0) {
        throw new Error(`captcha solver error ${last.errorId}: ${last.errorCode || last.errorDescription || ''}`);
      }
      if (last.status === 'failed') throw new Error(`captcha task failed: ${JSON.stringify(last)}`);
    }
    throw new Error(`captcha solve timeout after ${this.timeoutMs}ms: ${JSON.stringify(last)}`);
  }

  async _manual({ blob, publicKey }) {
    log('--- captcha manual mode ---');
    log('publicKey:', publicKey);
    log('blob:', String(blob).slice(0, 240));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const token = await new Promise((resolve) => {
        rl.question('paste captcha token: ', (answer) => resolve(String(answer || '').trim()));
      });
      if (!token) throw new Error('empty captcha token');
      return token;
    } finally {
      rl.close();
    }
  }

  async _post(path, body) {
    const res = await fetch(this.apiUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
    if (!res.ok) throw new Error(`captcha API ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
    return data;
  }
}

function normalizedProxyParts(proxy) {
  let url = String(proxy || '');
  if (!/^[a-z]+:\/\//i.test(url)) url = 'http://' + url;
  const u = new URL(url);
  return {
    protocol: u.protocol.replace(':', ''),
    hostname: u.hostname,
    port: u.port,
    username: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
  };
}

module.exports = { CaptchaSolver };
