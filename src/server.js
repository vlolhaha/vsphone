'use strict';

/**
 * vsphone-register — Pool API server
 *
 * 1) Producer DON LUONG (bat dau cung server):
 *    tao tai khoan bang inboxkitten -> luu PostgreSQL -> nghi 15s -> lap lai.
 *
 * 2) API:
 *    GET/POST /register  (hoac /account, /pool/account)
 *      Header: x-api-key: <key>   hoac   ?apikey=<key>
 *      ?format=raw  -> tra thang chuoi "email|password"
 *
 *    GET/POST /buff?invite=<code>
 *      Dang ky account MOI voi ?channel=<invite> -> VSPhone cong invite that.
 *      Neu producer dang tao account cho pool, account do bi chiem luat cho buff.
 *      Account luu vao BANG BUFF va danh dau da dung cho invite do.
 *      (Che do --buff-mode=login chi login account co san, KHONG cong invite.)
 *
 *    Lay tai khoan CU NHEST co tuoi >= 5p va con han >= 5p (tuoi <= 25p),
 *    tra ve dang `email|password`, XOA NGAY account do khoi DB.
 *    Account con han < 5p (25p-30p) KHONG lay, de den 30p bi cleanup xoa.
 *    Pool gioi han toi da 50 account; producer chi tao tiep khi so luong < 50.
 *    Moc thoi gian lay tu NOW() cua PostgreSQL (khong dung dong ho local).
 *
 *    GET /health -> trang thai producer + so luong pool + cau hinh gioi han.
 *
 * 3) Flag --multi-login (mac dinh tat):
 *    moi account vua duoc API lay se dua vao hang doi; cac browser headless
 *    nhe (it context, chan image/font) login -> logout -> login lai trong
 *    vong 3p de sinh multi-progress.
 */

const logbus = require('./logbus');
logbus.install();

const http = require('http');
const fs = require('fs');
const path = require('path');
const { VSPhoneRegistrar } = require('./registrar');
const { AccountDB } = require('./db');
const { AccountProducer } = require('./producer');
const { createMailbox } = require('./mailbox');
const { parseArgs, sleep, genPassword } = require('./util');
const { renderDashboard } = require('./dashboard');
const { claimOne: claimTrialOne, parseAccountLine } = require('./trial-claim');
const { VSPhoneApiClient } = require('./api-client');
const { readInviteTime, inviteTimeDelta } = require('./invite-time');

const ROOT = path.resolve(__dirname, '..');
const args = parseArgs(process.argv);

function loadConfig() {
  const file = path.join(ROOT, 'config.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

function parseQuery(url) {
  const idx = url.indexOf('?');
  if (idx === -1) return {};
  return Object.fromEntries(new URLSearchParams(url.slice(idx + 1)));
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function isFalse(value) {
  return value === false || value === 'false' || value === '0' || value === 'no';
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function withTimeout(promise, timeoutMs) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

async function main() {
  const cfg = loadConfig();
  const serverCfg = cfg.server || {};

  const port = Number(args.port ?? serverCfg.port ?? process.env.PORT ?? 3000);
  // API key: uu tien bien moi truong (Railway) — API_KEY hoac API_KEYS (cach bang phay).
  // Khi co env key thi BO QUA key hardcode trong config.json (tranh key mac dinh chay tren production).
  const envKeysRaw = process.env.API_KEY || process.env.API_KEYS || '';
  const envKeys = envKeysRaw.split(',').map((k) => k.trim()).filter(Boolean);
  const apiKeys = new Set(
    envKeys.length > 0 ? envKeys : (serverCfg.apiKeys || []).filter(Boolean),
  );
  if (apiKeys.size === 0) {
    console.error('[server] CANH BAO: chua co apiKey — moi request deu bi tu choi (dat API_KEY trong Railway)');
  } else {
    console.log(`[server] apiKey: ${apiKeys.size} key (${envKeys.length ? 'tu env' : 'tu config'})`);
  }

  // ---- pool: tuoi toi thieu / toi da / han con lai (GIAY) ----
  // Mac dinh: phai du 5p tuoi MOI duoc lay, con han phai >= 5p, qua 30p bi xoa.
  // Account con han < 5p (tuoi 25p-30p) KHONG bi lay, de den 30p roi bi cleanup.
  const minAge = Math.max(0, Number(args['pool-min'] ?? serverCfg.pool?.minAgeSeconds ?? 300));
  const maxAge = Math.max(minAge, Number(args['pool-max'] ?? serverCfg.pool?.maxAgeSeconds ?? 1800));
  const minRemaining = Math.max(0, Number(args['pool-min-remaining'] ?? serverCfg.pool?.minRemainingSeconds ?? 300));
  const takeMaxAge = Math.max(minAge, maxAge - minRemaining);
  // Gioi han cứng so account trong pool (producer dung khi da dat gioi han).
  const maxAccounts = Math.max(1, Number(args['pool-max-accounts'] ?? serverCfg.pool?.maxAccounts ?? 50));
  const poolPolicy = { minAgeSeconds: minAge, maxAgeSeconds: maxAge, minRemainingSeconds: minRemaining };

  // ---- producer (1 luong) ----
  const producerEnabled =
    args['no-producer'] !== undefined && !isFalse(args['no-producer'])
      ? false
      : args.producer !== undefined
        ? !isFalse(args.producer)
        : (serverCfg.producer?.enabled ?? true);
  const producerDelay = Number(args['producer-delay'] ?? serverCfg.producer?.delayMs ?? cfg.delayMs ?? 7000);
  const producerJitter = Number(args['producer-jitter'] ?? serverCfg.producer?.jitterMs ?? 0);
  const mailboxProvider = args.provider || process.env.MAIL_PROVIDER || serverCfg.producer?.mailbox?.provider || 'inboxkitten';
  const restartEveryMs = Math.max(0, Number(
    args['restart-every-ms'] ??
    (args['restart-every-minutes'] != null ? Number(args['restart-every-minutes']) * 60000 : null) ??
    serverCfg.producer?.restartEveryMs ??
    (serverCfg.producer?.restartEveryMinutes != null ? Number(serverCfg.producer.restartEveryMinutes) * 60000 : null) ??
    process.env.BROWSER_RESTART_EVERY_MS ??
    (process.env.BROWSER_RESTART_EVERY_MINUTES != null ? Number(process.env.BROWSER_RESTART_EVERY_MINUTES) * 60000 : null) ??
    7200000
  ) || 0);
  const restartAfterFailures = Math.max(0, Number(
    args['restart-after-failures'] ??
    serverCfg.producer?.restartAfterFailures ??
    process.env.BROWSER_RESTART_AFTER_FAILURES ??
    5
  ) || 0);

  // ---- multi-login warmup (flag, mac dinh tat) ----
  const multiLogin = args['multi-login'] !== undefined
    ? !isFalse(args['multi-login'])
    : !!(serverCfg.multiLogin?.enabled ?? false);
  // Luon 1 worker — khong cho phep nhieu luong login (bo flag --login-workers).
  const loginWorkers = 1;
  const loginWindowMs = Number(args['login-window'] ?? serverCfg.multiLogin?.windowMs ?? 180000);
  let shuttingDown = false;

  // Trang thai restart cho dashboard (/restart + /health).
  const restartState = {
    count: 0,
    lastAt: null,
    lastReason: null,
    restarting: false,
    lastError: null,
  };

  function isAuthorized(req, query) {
    const key = req.headers['x-api-key'] || query.apikey || query.apiKey || '';
    return apiKeys.size === 0 || apiKeys.has(key);
  }
  let workers = [];

  // ---- buff: /buff?invite=... dung account rieng trong bang buff (khong dung /register) ----
  const buffCfg = serverCfg.buff || {};
  const buffEnabled = args.buff !== undefined
    ? !isFalse(args.buff)
    : args['no-buff'] !== undefined
      ? false
      : buffCfg.enabled !== false;
  const buffTtlDays = Math.max(1, Number(args['buff-ttl-days'] ?? buffCfg.ttlDays ?? 7) || 7);
  const buffMaxAttempts = Math.max(1, Number(args['buff-attempts'] ?? buffCfg.maxAttempts ?? 1) || 1);
  // register: dang ky account MOI voi channel=invite (cach duy nhat VSPhone cong invite).
  // login: chi login account co san (de test, KHONG cong invite).
  const buffMode = String(args['buff-mode'] || buffCfg.mode || 'register').toLowerCase();
  const buffTimeoutMs = Math.max(60000, Number(args['buff-timeout'] ?? buffCfg.timeoutMs ?? 240000) || 240000);

  // ---- PostgreSQL ----
  const dbCfg = {
    ...(cfg.database || {}),
    connectionString:
      args['db-url'] || cfg.database?.connectionString || process.env.DATABASE_URL || '',
    table: args['db-table'] || cfg.database?.table || 'vsphone_pool',
    buffTable: args['buff-table'] || buffCfg.table || cfg.database?.buffTable || 'vsphone_buff',
    buffUseTable: args['buff-use-table'] || buffCfg.useTable || cfg.database?.buffUseTable || 'vsphone_buff_use',
    buffTtlDays,
  };
  const db = new AccountDB(dbCfg, console.log);
  await db.connect();

  // ---- browser cho producer (headless bat buoc) ----
  const regCfg = {
    ...cfg,
    headless: true,
    autoCaptcha: cfg.autoCaptcha ?? true,
    mailbox: {
      ...(cfg.mailbox || {}),
      provider: mailboxProvider,
      domain: process.env.CF_MAIL_DOMAIN || cfg.mailbox?.domain || '',
    },
  };
  async function createRegistrar() {
    const r = new VSPhoneRegistrar(regCfg, console.log);
    // Hybrid khong giu browser suot ngay: browser chi duoc launch khi can captcha
    // (hoac khi chay che do full-browser). Warmup/login bang mat khau dung API thuan.
    if (!r.hybridEnabled) await r.launch();
    return r;
  }
  let registrar = await createRegistrar();

  function createProducer() {
    const p = new AccountProducer({
      registrar,
      db,
      mailboxCfg: { ...regCfg.mailbox },
      delayMs: producerDelay,
      jitterMs: producerJitter,
      passwordLength: cfg.passwordLength || 12,
      maxAccounts,
      maxAgeSeconds: maxAge,
      buffTtlDays,
      restartEveryMs,
      restartAfterFailures,
      log: console.log,
    });
    // Producer vua dang ky xong account bi /buff chim lua -> tra thang cho request.
    p.onBuffClaim = (account, invite) => {
      if (!buffWaiter || buffWaiter.invite !== invite) return;
      const waiter = buffWaiter;
      buffWaiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve({
        ok: true,
        invite,
        email: account.email,
        password: account.password || '',
        passwd: account.password || '',
        userId: account.userId || '',
        userid: account.userId || '',
        token: account.token || '',
        mode: 'register',
        reusedProducer: true,
        apiCode: null,
        attempt: 1,
      });
    };
    return p;
  }
  let producer = createProducer();
  // ---- hang doi warmup: login -> logout -> login lai trong vong 3p ----
  const warmupQueue = [];
  function enqueueWarmup(account) {
    if (!multiLogin) return;
    warmupQueue.push({
      account: { email: account.email, password: account.password },
      expiresAt: Date.now() + loginWindowMs,
    });
    console.log(`[warmup] xep hang ${account.email} (han ${Math.round(loginWindowMs / 1000)}s, hang doi: ${warmupQueue.length})`);
  }

  // Tang generation khi restart de worker cu tu ket thuc, worker moi chay tiep.
  let workerGeneration = 0;
  async function loginWorker(id, generation) {
    console.log(`[warmup] worker ${id} san sang (gen ${generation})`);
    while (!shuttingDown && generation === workerGeneration) {
      const job = warmupQueue.shift();
      if (!job) {
        await sleep(1000);
        continue;
      }
      if (Date.now() > job.expiresAt) {
        console.log(`[warmup] worker ${id}: bo qua ${job.account.email} (qua han 3p)`);
        continue;
      }
      let session = null;
      try {
        const loginTarget = registrar.hybridEnabled
          ? registrar
          : (session = await registrar.newLightSession(console.log));
        const timeoutMs = Math.min(120000, Math.max(1000, job.expiresAt - Date.now()));
        const first = await loginTarget.loginExisting(job.account, { timeoutMs });
        console.log(`[warmup] worker ${id}: login 1 ${job.account.email} ok (code=${first.apiCode})`);
        await loginTarget.logout();
        const second = await loginTarget.loginExisting(job.account, { timeoutMs });
        console.log(`[warmup] worker ${id}: login 2 ${job.account.email} ok (code=${second.apiCode}) — multi-progress`);
      } catch (err) {
        console.error(`[warmup] worker ${id} loi (${job.account.email}): ${err.message}`);
      } finally {
        if (session) await session.closeContext();
      }
    }
    console.log(`[warmup] worker ${id} da dung (gen ${generation})`);
  }

  function startWorkers() {
    if (!multiLogin) return [];
    return Array.from({ length: loginWorkers }, (_, i) => loginWorker(i + 1, workerGeneration));
  }

  // ---- buff worker ----
  // Xep hang de khong mo qua nhieu dang ky/login cung luc.
  let buffChain = Promise.resolve();
  let buffWaiter = null; // { invite, resolve, timer } — request /buff dang doi producer

  /** Chim lua dang ky cua producer neu no chua submit /api/user/login. */
  function claimProducerRegistration(invite) {
    if (!producerEnabled || !producer.running || !producer.registering) return Promise.resolve(null);
    if (registrar.submittingLogin) return Promise.resolve(null); // qua muon de doi channel
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (buffWaiter && buffWaiter.invite === invite) buffWaiter = null;
        registrar.pendingBuffInvite = '';
        resolve(null);
      }, buffTimeoutMs);
      buffWaiter = { invite, resolve, timer };
      registrar.pendingBuffInvite = invite;
      console.log(`[buff] invite=${invite} dang cho account producer dang tao (chiem luat)`);
    });
  }

  /** Che do login account co san — KHONG cong invite, chi de test. */
  async function doBuffLogin(invite) {
    let lastError = 'khong con account buff san sang (con han hoac chua duoc buff cho invite nay)';
    for (let attempt = 1; attempt <= buffMaxAttempts; attempt++) {
      let session = null;
      let picked = null;
      try {
        picked = await db.takeForBuff({ ttlDays: buffTtlDays, inviteCode: invite });
        if (!picked) break;
        const loginTarget = registrar.hybridEnabled
          ? registrar
          : (session = await registrar.newLightSession(console.log));
        const res = await loginTarget.loginExisting(
          { email: picked.email, password: picked.password },
          { channel: invite, timeoutMs: 120000 },
        );
        console.log(`[buff] invite=${invite} ${picked.email} login ok (code=${res.apiCode}, lan ${attempt})`);
        return {
          ok: true,
          invite,
          email: picked.email,
          password: picked.password || '',
          passwd: picked.password || '',
          userId: picked.userId || res.userId || '',
          userid: picked.userId || res.userId || '',
          token: res.token || picked.token || '',
          mode: 'login',
          apiCode: res ? res.apiCode : null,
          attempt,
        };
      } catch (err) {
        lastError = err.message;
        console.error(`[buff] invite=${invite} that bai (lan ${attempt}): ${err.message}`);
        if (picked && picked.id) {
          try {
            await db.releaseBuffUse(picked.id, invite);
          } catch (releaseErr) {
            console.error(`[buff] khong huy reservation duoc: ${releaseErr.message}`);
          }
        }
      } finally {
        if (session) await session.closeContext();
      }
    }
    return { ok: false, invite, error: lastError };
  }

  /**
   * Doc invite time cua account inviter (email|password) de do truoc/sau buff.
   * Chi tra email + so phut/gio, khong bao gio tra password/token.
   */
  async function readInviterInviteTime(inviter) {
    const client = new VSPhoneApiClient({}, console.log);
    const login = await client.login({ email: inviter.email, password: inviter.password, loginType: 1 });
    if (login.code !== 200 || !login.data?.token) {
      throw new Error(`inviter login loi (${login.code}): ${login.msg || ''}`.trim());
    }
    const headers = { Token: login.data.token, userId: String(login.data.userId) };
    return { email: inviter.email, ...(await readInviteTime(client, headers)) };
  }

  /** Gan ket qua do invite truoc/sau vao response buff. */
  async function attachInviterMeasure(result, inviter, before, beforeError) {
    if (!inviter) return result;
    result.inviter = {
      email: inviter.email,
      before: before || null,
      after: null,
      delta: null,
      error: beforeError || null,
    };
    if (!before) return result;
    try {
      const after = await readInviterInviteTime(inviter);
      result.inviter.after = after;
      result.inviter.delta = inviteTimeDelta(before.raw, after.raw);
    } catch (err) {
      result.inviter.error = err.message;
    }
    return result;
  }

  /** Che do DANG KY account moi voi channel=invite — VSPhone moi cong invite that. */
  async function doBuffRegister(invite, { inviter = null } = {}) {
    let inviterBefore = null;
    let inviterError = null;
    if (inviter) {
      try {
        inviterBefore = await readInviterInviteTime(inviter);
        console.log(`[buff] inviter=${inviter.email} invite truoc: my=${inviterBefore.myGetMinutes}p`);
      } catch (err) {
        inviterError = err.message;
        console.warn(`[buff] khong doc duoc invite time cua inviter: ${err.message}`);
      }
    }

    const reused = await claimProducerRegistration(invite);
    if (reused) return attachInviterMeasure(reused, inviter, inviterBefore, inviterError);

    let lastError = '';
    for (let attempt = 1; attempt <= buffMaxAttempts; attempt++) {
      let session = null;
      try {
        if (!registrar.hybridEnabled) await registrar.ensureAlive(console.log);
        const mailbox = createMailbox({ ...regCfg.mailbox }, console.log);
        await mailbox.create();
        const password = genPassword(cfg.passwordLength || 12);
        // Hybrid tu mo page ngan han luc can captcha; khong can session o day.
        if (!registrar.hybridEnabled) session = await registrar.newSession();
        const account = await registrar.registerOne({
          email: mailbox.address,
          password,
          mailbox,
          channel: invite,
        });
        await db.save(account, { target: 'buff' });
        await db.markBuffUsed(account.email, invite);
        console.log(`[buff] invite=${invite} dang ky moi ${account.email} thanh cong (lan ${attempt})`);
        const result = {
          ok: true,
          invite,
          email: account.email,
          password: account.password || '',
          passwd: account.password || '',
          userId: account.userId || '',
          userid: account.userId || '',
          token: account.token || '',
          mode: 'register',
          apiCode: null,
          attempt,
        };
        return attachInviterMeasure(result, inviter, inviterBefore, inviterError);
      } catch (err) {
        lastError = err.message;
        console.error(`[buff] invite=${invite} dang ky that bai (lan ${attempt}): ${err.message}`);
      } finally {
        if (session) await session.closeContext();
      }
    }
    return { ok: false, invite, error: lastError };
  }

  async function doBuff(invite, opts = {}) {
    return buffMode === 'login' ? doBuffLogin(invite, opts) : doBuffRegister(invite, opts);
  }

  function queueBuff(invite, opts = {}) {
    const job = buffChain.then(() => doBuff(invite, opts), () => doBuff(invite, opts));
    buffChain = job.catch(() => {});
    return job;
  }

  /** Dung toan bo (producer / warmup / buff queue / browser) roi chay lai tu dau. */
  async function restartAll(reason) {
    if (restartState.restarting) {
      return { ok: false, error: 'mot lan restart dang chay' };
    }
    restartState.restarting = true;
    const startedAt = Date.now();
    const label = String(reason || 'manual').slice(0, 120);
    console.log(`[restart] bat dau (ly do: ${label})`);
    try {
      // 1) Gui lenh dung producer. Khong resolve ngay: con doi step dang chay.
      producer.stop();

      // 2) Dung warmup worker cu (generation khong con khop -> tu thoat).
      workerGeneration += 1;

      // 3) Huy request /buff dang cho producer.
      if (buffWaiter) {
        clearTimeout(buffWaiter.timer);
        buffWaiter.resolve(null);
        buffWaiter = null;
      }
      registrar.pendingBuffInvite = '';

      // 4) Dong browser NGAY de moi thao tac page/context dang chay bi abort.
      //    Luu y: phai lam truoc waitUntilStopped, neu khong step cu the tiep tuc
      //    va luu account sau khi dashboard da bao "hoan tat".
      const oldRegistrar = registrar;
      try {
        await oldRegistrar.reset();
      } catch (err) {
        console.warn(`[restart] khong dong duoc browser cu: ${err.message}`);
      }

      // 5) Doi vong lap cu ket thuc that su (step dang chay cung phai thoat).
      const stopped = await withTimeout(producer.waitUntilStopped(), 180000);
      if (!stopped) console.warn('[restart] producer khong kip dung sau 180s, van tiep tuc');

      // 6) Xoa hang doi va reset chuoi buff.
      warmupQueue.length = 0;
      buffChain = Promise.resolve();

      // 7) Tao lai registrar + producer va khoi dong lai tu dau.
      registrar = await createRegistrar();
      producer = createProducer();
      if (producerEnabled) {
        producer.runForever().catch((err) => console.error('[producer] fatal:', err.message));
      }
      workers = startWorkers();

      restartState.count += 1;
      restartState.lastAt = new Date().toISOString();
      restartState.lastReason = label;
      restartState.lastError = null;
      console.log(`[restart] hoan tat trong ${Date.now() - startedAt}ms (lan ${restartState.count})`);
      return {
        ok: true,
        count: restartState.count,
        lastAt: restartState.lastAt,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      restartState.lastError = err.message;
      console.error(`[restart] loi: ${err.message}`);
      return { ok: false, error: err.message };
    } finally {
      restartState.restarting = false;
    }
  }

  // ---- HTTP server ----
  const server = http.createServer(async (req, res) => {
    const url = req.url || '/';
    const query = parseQuery(url);
    const pathname = url.split('?')[0];

    try {
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      if (pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard.html') {
        return sendHtml(res, 200, renderDashboard());
      }

      if (pathname === '/logs') {
        if (!isAuthorized(req, query)) {
          return send(res, 401, { ok: false, error: 'invalid api key' });
        }
        return send(res, 200, { ok: true, lines: logbus.tail(query.lines) });
      }

      if (pathname === '/restart') {
        if (req.method !== 'POST') {
          return send(res, 405, { ok: false, error: 'POST /restart de restart' });
        }
        if (!isAuthorized(req, query)) {
          return send(res, 401, { ok: false, error: 'invalid api key' });
        }
        let body = {};
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString('utf8');
          if (raw) body = JSON.parse(raw);
        } catch (_) { /* body khong bat buoc */ }
        const result = await restartAll(body.reason || query.reason || 'dashboard');
        return send(res, result.ok ? 200 : 503, result);
      }

      if (pathname === '/health' || pathname === '/ping') {
        return send(res, 200, {
          ok: true,
          restart: { ...restartState },
          producer: producerEnabled
            ? {
                running: producer.running,
                created: producer.created,
                failed: producer.failed,
                consecutiveFailures: producer.consecutiveFailures || 0,
                maxAccounts: producer.maxAccounts,
                skipped: producer.skipped,
                lastSkipAt: producer.lastSkipAt || null,
                lastSuccessAt: producer.lastSuccessAt || null,
                lastError: producer.lastError || null,
                lastErrorAt: producer.lastErrorAt || null,
                browserRestarts: producer.browserRestarts || 0,
                lastBrowserRestartAt: producer.lastBrowserRestartAt ? new Date(producer.lastBrowserRestartAt).toISOString() : null,
                restartEveryMs: producer.restartEveryMs || 0,
                restartAfterFailures: producer.restartAfterFailures || 0,
              }
            : 'off',
          warmup: { enabled: multiLogin, queued: warmupQueue.length },
          buff: buffEnabled
            ? { enabled: true, ttlDays: buffTtlDays, ...(await db.buffStats({ ttlDays: buffTtlDays })) }
            : { enabled: false },
          browser: {
            mode: registrar.hybridEnabled ? 'hybrid-on-captcha' : 'full-browser',
            healthy: typeof registrar.isHealthy === 'function' ? registrar.isHealthy() : null,
            relaunches: registrar.relaunchCount || 0,
            recycles: registrar.recycleCount || 0,
            lastRelaunchAt: registrar.lastRelaunchAt || null,
            rssMb: Math.round(process.memoryUsage().rss / 1048576),
          },
          pool: {
            ...(await db.stats(poolPolicy)),
            maxAccounts,
            takeMaxAgeSeconds: takeMaxAge,
          },
        });
      }

      // /buff: dung account rieng trong bang buff (KHONG doc public.vsphone_pool).
      if (pathname === '/buff') {
        if (!buffEnabled) {
          return send(res, 503, { ok: false, error: 'buff bi tat (--no-buff / server.buff.enabled=false)' });
        }
        if (!isAuthorized(req, query)) {
          return send(res, 401, { ok: false, error: 'invalid api key' });
        }
        const invite = String(query.invite || query.code || '').trim();
        if (!invite) {
          return send(res, 400, { ok: false, error: 'thieu invite (vd: /buff?invite=ABC)' });
        }
        // Tuy chon: inviter=email|password de do invite time truoc/sau khi buff.
        const inviter = parseAccountLine(query.inviter || '');
        const result = await queueBuff(invite, { inviter });
        if (!result.ok) {
          return send(res, 503, { ok: false, invite, error: result.error });
        }
        return send(res, 200, result);
      }

      // /trial: claim new-user trial VSPhone (11-12h) + share link cho account co san.
      if (pathname === '/trial') {
        if (req.method !== 'POST') {
          return send(res, 405, { ok: false, error: 'POST /trial {account:"email|password"}' });
        }
        if (!isAuthorized(req, query)) {
          return send(res, 401, { ok: false, error: 'invalid api key' });
        }
        let body = {};
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString('utf8');
          if (raw) body = JSON.parse(raw);
        } catch (_) {
          return send(res, 400, { ok: false, error: 'body phai la JSON' });
        }
        const account = parseAccountLine(body.account || `${body.email || ''}|${body.password || ''}`);
        if (!account) return send(res, 400, { ok: false, error: 'thieu account (email|password)' });
        const row = await claimTrialOne(account, {
          country: String(body.countryCode || query.countryCode || 'HK'),
          minHours: body.minHours === undefined ? 11 : Number(body.minHours),
          minTotalHours: body.minTotalHours === undefined ? 0 : Number(body.minTotalHours),
          force: Boolean(body.force),
          shareHours: body.shareHours === undefined ? 12 : Number(body.shareHours),
          shareOnly: Boolean(body.shareOnly),
          info: Boolean(body.info),
          captcha: body.captchaVerifyParam || query.captchaVerifyParam,
          equipmentId: body.equipmentId,
          padCode: body.padCode,
          waitAttempts: Number(body.waitAttempts || 6),
          waitDelayMs: Number(body.waitDelayMs || 8000),
          attempts: Number(body.attempts || 1),
          retryDelayMs: body.retryDelayMs === undefined ? 15000 : Number(body.retryDelayMs),
        });
        return send(res, 200, row);
      }

      if (!['/register', '/account', '/pool/account'].includes(pathname)) {
        return send(res, 404, { ok: false, error: 'not found' });
      }

      if (!isAuthorized(req, query)) {
        return send(res, 401, { ok: false, error: 'invalid api key' });
      }

      const account = await db.takeOne(poolPolicy);
      if (!account) {
        return send(res, 503, {
          ok: false,
          error: `chua co account san sang (can tuoi >=${minAge}s va con han >=${minRemaining}s; se lay cu nhat)`,
          pool: { ...(await db.stats(poolPolicy)), maxAccounts, takeMaxAgeSeconds: takeMaxAge },
        });
      }

      enqueueWarmup(account);
      const token = account.token || '';
      const userId = account.userId || '';
      const pair = `${account.email}|${account.password}|${userId}|${token}`;
      if (query.format === 'raw' || query.raw === '1') {
        return sendText(res, 200, pair + '\n');
      }
      return send(res, 200, {
        ok: true,
        account: pair,
        email: account.email,
        password: account.password,
        passwd: account.password,
        userId,
        userid: userId,
        token,
        createdAt: account.createdAt,
      });
    } catch (err) {
      console.error('[server] loi:', err.message);
      return send(res, 500, { ok: false, error: err.message });
    }
  });

  server.listen(port, () => {
    console.log(`[server] lang nghe port ${port}`);
    console.log(`[server] dashboard: / (hoac /dashboard) — xem status/log, nut Restart tu dau`);
    console.log(`[server] GET/POST /register | ?apikey=<key> | x-api-key header | ?format=raw`);
    console.log(`[server] pool: toi da ${maxAccounts} account; lay CU NHEST co tuoi >=${minAge}s va con han >=${minRemaining}s (tuoi <=${takeMaxAge}s); xoa >${maxAge}s`);
    const restartDesc = restartEveryMs > 0 || restartAfterFailures > 0
      ? `restart browser moi ${Math.round(restartEveryMs / 60000)}p/sau ${restartAfterFailures} loi lien tiep`
      : 'restart browser tat';
    console.log(`[server] che do: ${registrar.hybridEnabled ? 'hybrid (API thuan, browser chi luc captcha)' : 'full-browser'}`);
    console.log(`[server] producer: ${producerEnabled ? `bat (inboxkitten, nghi ${producerDelay}ms, dung khi pool day ${maxAccounts}, ${restartDesc})` : 'tat (--no-producer)'}`);
    console.log(`[server] multi-login: ${multiLogin ? `bat (${loginWorkers} worker, han ${loginWindowMs}ms)` : 'tat (them --multi-login de bat)'}`);
    console.log(`[server] buff: ${buffEnabled ? `bat (/buff?invite=..., che do ${buffMode}, bang ${dbCfg.buffTable}, han ${buffTtlDays} ngay, khong cap; uu tien dung account producer dang tao)` : 'tat'}`);
  });

  // Dinh ky don dep account qua lu ngay ca khi khong co request nao.
  const cleanupTimer = setInterval(() => {
    db.cleanupStale(maxAge).catch((err) => console.error('[db] cleanup loi:', err.message));
  }, 60000);
  cleanupTimer.unref();

  if (producerEnabled) {
    producer.runForever().catch((err) => console.error('[producer] fatal:', err.message));
  }
  workers = startWorkers();

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[server] dang tat...');
    producer.stop();
    clearInterval(cleanupTimer);
    server.close();
    registrar.close()
      .then(() => db.close())
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
