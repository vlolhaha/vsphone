'use strict';

const { fetch: undiciFetch, ProxyAgent } = require('undici');

/**
 * Tiny HTTP client with a cookie jar and optional ProxyAgent dispatcher.
 * All Roblox subdomains share one jar so .ROBLOSECURITY survives the flow.
 */
class HttpClient {
  constructor(options = {}) {
    this.userAgent = options.userAgent || '';
    this.acceptLanguage = options.acceptLanguage || 'en-US';
    this.timeoutMs = options.timeoutMs || 30000;
    this.proxy = options.proxy || '';
    this.fetchImpl = options.fetchImpl || undiciFetch;
    this.cookies = new Map();
    this.dispatcher = this.proxy ? new ProxyAgent(this.proxy) : undefined;
  }

  cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  setCookie(name, value) {
    this.cookies.set(name, value);
  }

  _absorbSetCookie(res) {
    let list = [];
    if (typeof res.headers.getSetCookie === 'function') {
      list = res.headers.getSetCookie();
    } else {
      const single = res.headers.get('set-cookie');
      if (single) list = [single];
    }
    for (const raw of list) {
      const first = String(raw).split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!value || /^expires$/i.test(name)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(method, url, options = {}) {
    const headers = Object.assign({
      'user-agent': this.userAgent,
      'accept': 'application/json, text/plain, */*',
      'accept-language': this.acceptLanguage,
    }, options.headers || {});

    if (this.cookies.size && !headers.cookie) headers.cookie = this.cookieHeader();

    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (this.proxy) init.dispatcher = this.dispatcher;

    if (options.json !== undefined) {
      headers['content-type'] = 'application/json;charset=UTF-8';
      init.body = JSON.stringify(options.json);
    } else if (options.body !== undefined) {
      init.body = options.body;
    }

    const res = await this.fetchImpl(url, init);
    this._absorbSetCookie(res);

    const headerObj = {};
    res.headers.forEach((value, key) => {
      headerObj[key.toLowerCase()] = value;
    });

    const text = await res.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch (_) { /* not json */ }
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: headerObj,
      text,
      json,
      url: res.url || url,
    };
  }

  close() {
    if (this.dispatcher && typeof this.dispatcher.close === 'function') {
      this.dispatcher.close().catch(() => {});
    }
  }
}

module.exports = { HttpClient };
