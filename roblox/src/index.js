'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GistStock } = require('./gist-store');
const { registerOne } = require('./registrar');
const { createApiServer } = require('./api');
const { parseFlags, parseListEnv, sleep, log, randomUsername, randomPassword } = require('./util');

function boolFlag(value, fallback = false) {
  if (value === undefined) return fallback;
  if (value === true || value === false) return value;
  return !/^(0|false|no|off)$/i.test(String(value));
}

function loadConfig(flags) {
  const configPath = flags.config ? path.resolve(flags.config) : path.join(__dirname, '..', 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  config.gist = config.gist || {};
  config.server = config.server || {};
  config.captcha = config.captcha || {};
  config.register = config.register || {};

  if (process.env.GITHUB_TOKEN) config.gist.token = process.env.GITHUB_TOKEN;
  if (process.env.GITHUB_USER) config.gist.owner = process.env.GITHUB_USER;
  if (process.env.GIST_ID) config.gist.gistId = process.env.GIST_ID;
  if (process.env.CAPTCHA_KEY) config.captcha.apiKey = process.env.CAPTCHA_KEY;
  if (process.env.CAPTCHA_API_URL) config.captcha.apiUrl = process.env.CAPTCHA_API_URL;
  if (process.env.API_KEYS !== undefined) config.server.apiKeys = parseListEnv(process.env.API_KEYS);
  if (process.env.PORT) config.server.port = Number(process.env.PORT);
  if (process.env.COUNT) config.count = Number(process.env.COUNT);
  if (process.env.PROXIES) config.proxies = parseListEnv(process.env.PROXIES).map((p) => p.trim());

  if (flags.count !== undefined) config.count = Number(flags.count);
  if (flags.parallel !== undefined) config.parallel = Number(flags.parallel);
  if (flags.delay !== undefined) config.delayMs = Number(flags.delay);
  if (flags.port !== undefined) config.server.port = Number(flags.port);
  if (flags.token) config.gist.token = String(flags.token);
  if (flags.gistId) config.gist.gistId = String(flags.gistId);
  if (flags.owner) config.gist.owner = String(flags.owner);
  if (flags.captchaKey) config.captcha.apiKey = String(flags.captchaKey);
  if (flags.proxy) config.proxies = [String(flags.proxy)];
  if (flags.simulate !== undefined) config.simulate = boolFlag(flags.simulate, false);
  if (flags.manual !== undefined && boolFlag(flags.manual, false)) config.captcha.mode = 'manual';
  if (flags.public !== undefined && boolFlag(flags.public, false)) config.gist.public = true;

  return config;
}

function fakeAccount() {
  return {
    username: randomUsername(),
    password: randomPassword(16),
    cookies: `.ROBLOSECURITY=fake_${crypto.randomBytes(16).toString('hex')}; RBXSource=test`,
  };
}

function makeGenerator(config, store) {
  return async function generate(count) {
    const total = Math.max(0, Number(count) || 0);
    const parallel = Math.max(1, Number(config.parallel) || 1);
    const queue = Array.from({ length: total }, (_, i) => i);
    let ok = 0;
    let failed = 0;

    async function worker() {
      while (queue.length) {
        const index = queue.shift();
        try {
          const account = config.simulate
            ? fakeAccount()
            : await registerOne(config);
          await store.push(account);
          ok++;
          log(`[${ok + failed}/${total}] saved ${account.username}`);
        } catch (err) {
          failed++;
          log(`[${ok + failed}/${total}] failed: ${err.message}`);
        }
        if (queue.length) {
          const delay = (Number(config.delayMs) || 0)
            + Math.random() * (Number(config.jitterMs) || 0);
          if (delay > 0) await sleep(delay);
        }
      }
    }

    const workers = Array.from({ length: Math.min(parallel, Math.max(1, total)) }, () => worker());
    await Promise.all(workers);
    return { ok, failed };
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = parseFlags(argv);
  const command = flags._[0] || 'all';
  const config = loadConfig(flags);
  const store = await new GistStock(config).init();
  const generate = makeGenerator(config, store);

  log(`gist ready: ${store.gistId} (file ${store.filename})`);

  switch (command) {
    case 'generate': {
      const result = await generate(Number(config.count) || 0);
      log(`done. saved=${result.ok} failed=${result.failed} stock=${await store.count()}`);
      break;
    }
    case 'serve':
    case 'all': {
      if (command === 'all') {
        await generate(Number(config.count) || 0);
      }
      const server = createApiServer({ config, store, generate });
      const port = Number(config.server.port) || 3000;
      const host = config.server.host || '0.0.0.0';
      server.listen(port, host, () => log(`api listening on http://${host}:${port}`));
      process.on('SIGINT', () => server.close(() => process.exit(0)));
      break;
    }
    case 'stock': {
      const count = await store.count();
      log(`stock: ${count}`);
      process.stdout.write(await store.raw());
      break;
    }
    case 'clear': {
      await store.clear();
      log('stock cleared');
      break;
    }
    default:
      log(`unknown command: ${command}`);
      log('usage: node src/index.js <generate|serve|all|stock|clear> [--count N] [--port N] [--simulate]');
      process.exitCode = 1;
  }
}

main().catch((err) => {
  log('fatal:', err.stack || err.message);
  process.exitCode = 1;
});
