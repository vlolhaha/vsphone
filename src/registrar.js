'use strict';

const { chromium } = require('playwright');
const { solveAliyunPuzzle, attachImageCollector } = require('./aliyun-captcha');
const { VSPhoneApiClient } = require('./api-client');

const SEL = {
  email: 'input[placeholder="Please enter your email address"]',
  code: 'input[placeholder="Please enter the verification code"]',
  password: 'input[placeholder="Please enter your login password"]',
  invite: 'input[placeholder="Please enter the invitation code"]',
  getCode: '#get-captcha-code',
  submit: 'button.submit-button',
  tos: '.tos label.el-checkbox',
  tosInput: 'input[type="checkbox"].el-checkbox__original',
  captchaWindow: '#aliyunCaptcha-window-popup',
  captchaMask: '#aliyunCaptcha-mask',
};

const API = {
  checkEmail: '/api/user/checkEmail',
  smsSend: '/api/sms/smsSend',
  login: '/api/user/login',
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** VSPhone tra code 1014 khi tan so qua nhanh (rate-limit). */
function isRateLimited(res) {
  if (!res) return false;
  return res.code === 1014 || res.code === 500 || /too frequent/i.test(String(res.msg || ''));
}

class VSPhoneRegistrar {
  constructor(cfg, log = console.log) {
    this.cfg = cfg;
    this.log = log;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.relaunchCount = 0;
    this.recycleCount = 0;
    this.lastRelaunchAt = null;
    if (!this._api) {
      this._api = new VSPhoneApiClient(
        {
          apiBase: cfg.apiBase,
          appVersion: cfg.appVersion,
          locale: cfg.locale || 'en',
          userId: cfg.apiUserId ?? '0',
        },
        log,
      );
    }
  }

  /** Hybrid mac dinh bat; dat hybrid:false trong config de quay lai full-browser. */
  get hybridEnabled() {
    return this.cfg.hybrid !== false;
  }

  /** Tao context/page chinh (dung lai khi can "lam sach" memory sau moi account). */
  async _newMainContext() {
    this.context = await this.browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      timezoneId: 'Asia/Ho_Chi_Minh',
    });
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    this.page = await this.context.newPage();
    this.imageBuffers = { back: null, shadow: null, backAt: 0, shadowAt: 0 };
    attachImageCollector(this.page, this.imageBuffers, !!this.cfg.debug, this.log);
    return this.page;
  }

  async launch() {
    this.browser = await chromium.launch({
      headless: !!this.cfg.headless,
      ...(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : {}),
      slowMo: this.cfg.slowMo || 0,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-shm-usage',   // tranh crash do /dev/shm nho trong Docker
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
      ],
    });
    return this._newMainContext();
  }

  /**
   * Dong context/page chinh va mo lai context moi (KHONG dong browser).
   * Giai phong bo nho tich luy sau moi lan dang ky -> tranh OOM sau hang chuc account.
   */
  async recyclePage() {
    if (!this.isHealthy()) return this.ensureAlive(this.log);
    const old = this.context;
    this.context = null;
    this.page = null;
    if (old) {
      try { await old.close(); } catch (_) { /* ignore */ }
    }
    await this._newMainContext();
    this.recycleCount = (this.recycleCount || 0) + 1;
    return this.page;
  }

  /** Browser/page con song khong? That bai thi producer se goi ensureAlive(). */
  isHealthy() {
    const connected = this.browser && typeof this.browser.isConnected === 'function'
      ? this.browser.isConnected()
      : !!this.browser;
    return !!(connected && this.page && !this.page.isClosed());
  }

  /**
   * Dong browser hien tai va mo lai Chromium moi (ke ca khi van healthy).
   * Dung cho restart dinh ky / phuc hoi sau chuoi loi captcha lien tuc.
   */
  async relaunch(log = this.log, reason = 'manual') {
    if (this._launchPromise) return this._launchPromise;
    this._launchPromise = (async () => {
      const old = this.browser;
      this.browser = null;
      this.context = null;
      this.page = null;
      if (old) {
        try { await old.close(); } catch (_) { /* ignore */ }
      }
      log(`[browser] Dang khoi dong lai Chromium (${reason})...`);
      await this.launch();
      this.relaunchCount = (this.relaunchCount || 0) + 1;
      this.lastRelaunchAt = new Date().toISOString();
      log('[browser] Da khoi dong lai Chromium');
      return true;
    })();
    try {
      return await this._launchPromise;
    } finally {
      this._launchPromise = null;
    }
  }

  /**
   * Tu khoi dong lai Chromium khi browser/page da bi dong (VD: crash do OOM).
   * Tra ve true neu phai launch lai. Co lock de 2 luong (producer/warmup)
   * khong cung launch mot luc.
   */
  async ensureAlive(log = this.log) {
    if (this.isHealthy()) return false;
    if (this._launchPromise) return this._launchPromise;
    this._launchPromise = (async () => {
      const old = this.browser;
      this.browser = null;
      this.context = null;
      this.page = null;
      if (old) {
        try { await old.close(); } catch (_) { /* da crash thi khong close duoc */ }
      }
      log('[browser] Chromium khong con song - dang khoi dong lai...');
      await this.launch();
      this.relaunchCount = (this.relaunchCount || 0) + 1;
      this.lastRelaunchAt = new Date().toISOString();
      log('[browser] Da khoi dong lai Chromium');
      return true;
    })();
    try {
      return await this._launchPromise;
    } finally {
      this._launchPromise = null;
    }
  }

  async close() {
    try {
      if (this.browser) await this.browser.close();
    } catch (_) {
      /* ignore */
    }
  }

  /** Dong browser va xoa reference de lan sau launch lai tu dau (dung cho restart). */
  async reset() {
    await this.close();
    this.browser = null;
    this.context = null;
    this.page = null;
    this.imageBuffers = null;
    this.pendingBuffInvite = '';
    this.submittingLogin = false;
    this._launchPromise = null;
    this.relaunchCount = 0;
    this.recycleCount = 0;
    this.lastRelaunchAt = null;
  }

  /**
   * Mo them 1 cua so browser (context rieng) de chay song song.
   * Moi cua so co 1 popup captcha rieng -> nguoi dung xoay vong keo slider.
   */
  async newSession() {
    if (!this.browser) await this.launch();
    const context = await this.browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      timezoneId: 'Asia/Ho_Chi_Minh',
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    const page = await context.newPage();
    const session = Object.create(VSPhoneRegistrar.prototype);
    session.cfg = this.cfg;
    session.log = this.log;
    session.browser = this.browser;
    session.context = context;
    session.page = page;
    session.imageBuffers = { back: null, shadow: null, backAt: 0, shadowAt: 0 };
    attachImageCollector(page, session.imageBuffers, !!this.cfg.debug, this.log);
    return session;
  }

  /**
   * Session "nhe" dung cho warmup multi-login: headless, viewport nho,
   * chan tai image/font/media, khong can captcha solver.
   */
  async newLightSession(log = console.log) {
    // browser co the bi crash giua chung - khong chi khi chua ton tai.
    await this.ensureAlive(log);
    const context = await this.browser.newContext({
      viewport: { width: 640, height: 480 },
      locale: 'en-US',
      timezoneId: 'Asia/Ho_Chi_Minh',
      serviceWorkers: 'block',
    });
    await context.route(/\.(png|jpe?g|gif|webp|avif|svg|woff2?|ttf|otf|mp4|mp3)(\?|$)/i, (route) =>
      route.abort(),
    );
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    const page = await context.newPage();
    const session = Object.create(VSPhoneRegistrar.prototype);
    session.cfg = { ...this.cfg, headless: true, debug: false };
    session.log = log;
    session.browser = this.browser;
    session.context = context;
    session.page = page;
    session.imageBuffers = null;
    return session;
  }

  /** Dong rieng context cua 1 session (khong dong cua browser chinh). */
  async closeContext() {
    try {
      if (this.context) await this.context.close();
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * Dang nhap bang email/mat khau co san (khong can ma xac thuc).
   * Flow that cua VSPhone: CHECK_EMAIL -> (email ton tai) LOGIN -> submit /api/user/login.
   */
  /**
   * Override `channel` trong /api/user/login (header + body) tai thoi diem request.
   * getChannel() duoc goi khi request xay ra -> /buff co the chim lua mot dang ky
   * dang chay cua producer bang cach gan invite muon hon luc submit.
   */
  async injectLoginChannel(page, getChannel) {
    const pattern = '**/api/user/login';
    await page.unroute(pattern).catch(() => {});
    await page.route(pattern, async (route) => {
      const channel = getChannel();
      if (!channel) return route.continue();
      const req = route.request();
      const headers = { ...req.headers(), channel };
      let postData = req.postData() || '';
      try {
        const json = JSON.parse(postData);
        if (json && typeof json === 'object') {
          json.channel = channel;
          postData = JSON.stringify(json);
          headers['content-length'] = String(Buffer.byteLength(postData));
        }
      } catch (_) {
        /* body khong phai JSON thi giu nguyen */
      }
      await route.continue({ headers, postData });
    });
  }

  /**
   * Hybrid login: goi truc tiep /api/user/login, KHONG can browser.
   * Tra ve token/userId ngay tu response (site cung luu vao localStorage).
   */
  async loginExistingHybrid({ email, password }, { channel = '' } = {}) {
    const res = await this._api.login({ email, password, channel });
    if (res.code !== 200) {
      throw new Error(`login that bai: ${JSON.stringify(res)}`);
    }
    const data = res.data || {};
    const token = data.token || res.token || null;
    const userId = data.userId || res.userId || null;
    if (!token) throw new Error(`login that bai: khong co token trong response (${JSON.stringify(res).slice(0, 300)})`);
    return { token, userId: userId ? String(userId) : null, apiCode: res.code };
  }

  async loginExisting({ email, password }, { timeoutMs = 120000, channel = '' } = {}) {
    if (this.hybridEnabled) {
      return this.loginExistingHybrid({ email, password }, { channel });
    }
    const page = this.page;
    // Ma moi cua VSPhone chinh la field `channel` trong /api/user/login (header + body).
    // Khong dung ?channel= / localStorage: site se hieu la DANG KY MOI va bat nhap
    // verification code. Tai day ta inject channel thang vao request login cua account co san.
    if (channel) await this.injectLoginChannel(page, () => channel);
    await page.goto(this.cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.evaluate(() => {
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch (_) {
        /* ignore */
      }
    });
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector(SEL.email, { timeout: 30000 });
    await this.typeInto(SEL.email, email, 20);
    await this.ensureTosChecked();

    // Buoc 1: submit email -> checkEmail. Email da ton tai => form chuyen sang LOGIN.
    const checkPromise = this.waitForApi(API.checkEmail, 30000).catch(() => null);
    await page.click(SEL.submit);
    const check = await checkPromise;
    if (check && check.code === 200 && check.data === true) {
      throw new Error('email chua ton tai tren VSPhone - khong the login');
    }

    // Buoc 2: dien mat khau ( xuat hien sau khi checkEmail xac nhan email ton tai ).
    await page.waitForSelector(SEL.password, { state: 'visible', timeout: 30000 });
    await this.typeInto(SEL.password, password, 20);
    await this.ensureTosChecked();

    // Buoc 3: submit -> /api/user/login (site tu md5 mat khau, loginType=0).
    const loginPromise = this.waitForApi(API.login, timeoutMs).catch(() => null);
    await page.click(SEL.submit);
    const res = await loginPromise;

    let token = null;
    let userId = null;
    const deadline = Date.now() + Math.min(timeoutMs, 120000);
    while (Date.now() < deadline) {
      token = await page.evaluate(() => localStorage.getItem('token')).catch(() => null);
      userId = await page.evaluate(() => localStorage.getItem('userId')).catch(() => null);
      if (token) break;
      const pageError = await this.readPageError();
      if (pageError) throw new Error(`login that bai: ${pageError}`);
      await sleep(1000);
    }
    if (!token) throw new Error('login that bai: khong thay token trong localStorage');
    return { token, userId: userId ? String(userId) : null, apiCode: res ? res.code : null };
  }

  /** Logout phia client: xoa token/session roi quay ve trang login. */
  async logout() {
    const page = this.page;
    // Hybrid login khong mo page -> logout khong can lam gi.
    if (!page || page.isClosed()) return;
    await page
      .evaluate(() => {
        try {
          localStorage.clear();
          sessionStorage.clear();
        } catch (_) {
          /* ignore */
        }
      })
      .catch(() => {});
    try {
      await page.context().clearCookies();
    } catch (_) {
      /* ignore */
    }
    await page.goto(this.cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }

  /** Cho doi mot response API khop pattern (tra ve {code,msg,data}). */
  waitForApi(path, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timeout ${timeoutMs}ms cho ${path}`));
      }, timeoutMs);
      const onResponse = async (res) => {
        if (!res.url().includes(path)) return;
        try {
          // bo qua preflight CORS / request khong phai API that
          const method = res.request().method();
          if (method === 'OPTIONS') return;
          const text = await res.text();
          if (this.cfg && this.cfg.debug) {
            this.log(`[api] ${method} ${res.status()} ${res.url()} :: ${text.slice(0, 300)}`);
          }
          const json = JSON.parse(text);
          if (!json || typeof json !== 'object') return;
          cleanup();
          resolve(json);
        } catch (err) {
          // body rong hoac khong phai JSON -> bo qua, tiep tuc cho
          if (this.cfg && this.cfg.debug) {
            this.log(`[api] bo qua response khong phai JSON (${err.message})`);
          }
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.page.off('response', onResponse);
      };
      this.page.on('response', onResponse);
    });
  }

  /** Doc toast/loi dang hien tren trang (dung khi login that bai). */
  async readPageError() {
    return this.page
      .evaluate(() => {
        const selectors = [
          '.el-message--error',
          '.el-message',
          '.el-form-item__error',
          '.el-notification',
          '[class*="toast"]',
        ];
        for (const sel of selectors) {
          const el = [...document.querySelectorAll(sel)].find(
            (e) => e.offsetParent !== null && (e.innerText || '').trim(),
          );
          if (el) return el.innerText.trim().replace(/\s+/g, ' ').slice(0, 300);
        }
        return '';
      })
      .catch(() => '');
  }

  /** Go tung ky tu (Vue/Element UI doi khi bo qua su kien go phim cua fill). */
  async typeInto(selector, value, delay = 45) {
    const page = this.page;
    await page.waitForSelector(selector, { state: 'visible', timeout: 15000 });
    await page.click(selector, { clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.type(selector, value, { delay });
  }

  async dumpInputs(label = 'form') {
    if (!this.cfg.debug) return;
    try {
      const inputs = await this.page.evaluate(() =>
        [...document.querySelectorAll('input')].map((i) => ({
          ph: i.placeholder,
          value: i.value,
          visible: i.offsetParent !== null,
          type: i.type,
        })),
      );
      this.log(`[${label}] ${JSON.stringify(inputs)}`);
    } catch (_) {
      /* ignore */
    }
  }

  async ensureTosChecked() {
    const page = this.page;
    try {
      await page.waitForSelector(SEL.tosInput, { state: 'attached', timeout: 10000 });
      const checked = await page.$eval(SEL.tosInput, (el) => el.checked);
      if (!checked) {
        await page.click(SEL.tos);
        await sleep(300);
      }
    } catch (err) {
      this.log(`[tos] khong tim thay checkbox: ${err.message}`);
    }
  }

  /** Buoc 1: kiem tra email da ton tai hay chua (khong can captcha). */
  async checkEmail(email) {
    await this.page.goto(this.cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await this.page.waitForSelector(SEL.email, { timeout: 30000 });
    await this.page.fill(SEL.email, email);
    await this.ensureTosChecked();
    const p = this.waitForApi(API.checkEmail, 30000);
    await this.page.click(SEL.submit);
    const res = await p;
    if (res.code !== 200) throw new Error(`checkEmail loi: ${JSON.stringify(res)}`);
    return res.data === true; // true => email chua ton tai => can dang ky moi
  }

  /**
   * Mo popup captcha Aliyun.
   * Luu y: SDK Aliyun can thoi gian load, bam "Get code" som se bi loi
   * "Failed to load the captcha component" -> tool doi chieu cho popup xuat hien.
   */
  async openCaptcha({ attempts = 4 } = {}) {
    const page = this.page;
    const log = this.log;

    // cho SDK tao xong DOM cua captcha
    try {
      await page.waitForSelector(SEL.captchaWindow, { state: 'attached', timeout: 25000 });
    } catch (_) {
      log('[captcha] SDK Aliyun chua san sang, van thu tiep');
    }

    for (let i = 1; i <= attempts; i++) {
      // dong hop thoai loi neu co
      try {
        const okBtn = page.locator('.el-message-box__btns .el-button').last();
        if (await okBtn.count()) {
          await okBtn.click({ timeout: 2000 });
          await sleep(300);
        }
      } catch (_) {
        /* ignore */
      }

      await page.click(SEL.getCode, { timeout: 10000 }).catch((e) => log(`[captcha] click loi: ${e.message}`));
      await sleep(2500);

      const state = await page
        .evaluate(
          (sel) => {
            const w = document.querySelector(sel.captchaWindow);
            return { exists: !!w, hidden: w ? w.className.includes('aliyunCaptcha-hidden') : null };
          },
          { captchaWindow: SEL.captchaWindow },
        )
        .catch(() => ({ exists: false, hidden: null }));

      if (state.exists && !state.hidden) {
        log(`[captcha] popup captcha da mo (lan ${i})`);
        return true;
      }
      log(`[captcha] popup chua mo, thu lai (lan ${i})`);
    }
    throw new Error('Khong mo duoc popup captcha Aliyun');
  }

  /** 1 lan goi checkEmail (khong retry). Tra {code, data}. */
  async checkEmailOnce(email, { url = this.cfg.loginUrl } = {}) {
    const page = this.page;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector(SEL.email, { timeout: 30000 });
    await page.fill(SEL.email, email);
    await this.ensureTosChecked();
    const pCheck = this.waitForApi(API.checkEmail, 30000);
    await page.click(SEL.submit);
    return pCheck;
  }

  /**
   * Kiem tra email co ton tai hay khong, tu retry khi VSPhone tra code 1014
   * ("Your operations are too frequent").
   */
  async checkEmail(email, { retries = 5, baseDelayMs = 60000, url = this.cfg.loginUrl } = {}) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      const res = await this.checkEmailOnce(email, { url });
      if (res && res.code === 200) return res.data === true;
      if (isRateLimited(res)) {
        const wait = baseDelayMs * attempt;
        this.log(`[rate-limit] server chan tan so (code ${res.code}), nghi ${Math.round(wait / 1000)}s roi thu lai (${attempt}/${retries})`);
        await sleep(wait);
        continue;
      }
      throw new Error(`checkEmail loi: ${JSON.stringify(res)}`);
    }
    throw new Error('VSPhone chan tan so lien tuc (code 1014) - dung lai lau hon');
  }

  /**
   * Dang ky 1 tai khoan.
   * - email: dia chi se dung
   * - password: mat khau (6-20 ky tu)
   * - mailbox: provider co waitForCode()
   */
  /**
   * Gui ma xac thuc bang browser ngan han (chi luc can captcha Aliyun).
   *
   * Request /api/sms/smsSend duoc chinh page that gui (route.fetch), khong goi lai
   * tu Node: VSPhone kiem tra chu ky/session cua captchaVerifyParam, goi lai tu API
   * thuần de bi "Signature verification failed" (code 2019).
   * checkEmail va login van dung API thuàn; browser dong ngay sau khi co response.
   */
  async requestSmsCode({ email, channel = '' }) {
    const log = this.log;
    const pattern = '**/api/sms/smsSend';
    await this.ensureAlive(log);
    const session = await this.newSession();
    const page = session.page;
    let resolveResult = null;
    let result = null;

    await page.route(pattern, async (route) => {
      let json = null;
      try {
        // Cho SDK Aliyun chot verifyParam truoc khi gui 1 doanh. 2019 da duoc
        // ghi nhan la do goi som sau khi slider "PASSED".
        const settleMs = Math.max(0, Number(this.cfg.smsSendDelayMs) || 250);
        if (settleMs) await sleep(settleMs);
        // Gi nguyen headers/body/cookie cua browser de server verify captcha hop le.
        const response = await route.fetch({ timeout: 60000 });
        const text = await response.text();
        try { json = JSON.parse(text); } catch (_) { /* xu ly ben duoi */ }
        if (!json || typeof json !== 'object') {
          json = { code: 0, msg: 'smsSend tra response rong/khong hop le', raw: String(text).slice(0, 200) };
          log(`[api] ${json.msg}: ${json.raw}`);
        }
        await route.fulfill({ response, body: text });
      } catch (err) {
        log(`[api] smsSend that bai: ${err.message}`);
        json = { code: 500, msg: err.message };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(json),
        }).catch(() => {});
      }
      result = json;
      if (resolveResult) resolveResult(json);
    });

    const registerUrl = channel
      ? `${this.cfg.loginUrl}${this.cfg.loginUrl.includes('?') ? '&' : '?'}channel=${encodeURIComponent(channel)}`
      : this.cfg.loginUrl;

    try {
      await page.goto(registerUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector(SEL.email, { timeout: 30000 });
      await session.typeInto(SEL.email, email, 20);
      await session.ensureTosChecked();
      await page.click(SEL.submit);
      // Khong bat buoc phai thay nut "Get code": SDK co tu mo popup hoac da san sang.
      // openCaptcha() se tu click nut neu co va kiem tra popup that.
      await page.waitForSelector(SEL.getCode, { timeout: 20000 }).catch(() => {
        log('[captcha] khong thay #get-captcha-code, thu mo popup truc tiep');
      });

      const timeoutMs = Math.max(30000, Number(this.cfg.captchaTimeoutMs) || 120000);
      for (let attempt = 1; attempt <= 3; attempt++) {
        result = null;
        const resultPromise = new Promise((resolve) => { resolveResult = resolve; });
        const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs));

        await session.openCaptcha();
        log(`[*] Hybrid: dang giai captcha de gui ma (lan ${attempt}/3)...`);
        try {
          await solveAliyunPuzzle(page, session.imageBuffers, log, {
            maxAttempts: 3,
            powDelay: this.cfg.powDelay ?? 6000,
            saveDebug: !!this.cfg.saveDebug,
          });
        } catch (err) {
          log(`[!] Hybrid solver loi: ${err.message}`);
        }

        const res = await Promise.race([resultPromise, timeoutPromise]);
        if (res) {
          log(`[*] Hybrid smsSend: code=${res.code} isRegister=${res.isRegister}`);
          return res;
        }
        log(`[captcha] chua bat duoc response smsSend (lan ${attempt}), thu lai...`);
      }
      throw new Error('Khong gui duoc ma xac thuc sau 3 lan (khong bat duoc response smsSend)');
    } finally {
      await page.unroute(pattern).catch(() => {});
      await session.closeContext();
    }
  }

  /** Dang ky bang API thuan; browser chi mo luc can giai captcha. */
  async registerOneHybrid({ email, password, mailbox, channel = '' }) {
    const log = this.log;
    const api = this._api;
    const activeChannel = this.pendingBuffInvite || channel;
    log(`[*] Hybrid dang ky: ${email}${activeChannel ? ` (invite/channel=${activeChannel})` : ''}`);

    const isNew = await api.checkEmail(email);
    if (!isNew) throw new Error('Email da ton tai tren VSPhone');

    let sms = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Chinh browser gui /api/sms/smsSend ngay sau khi solve captcha de chu ky hop le.
      sms = await this.requestSmsCode({ email, channel: activeChannel });
      // 1013 = server da gui ma truoc do, khong can gui lai: van co the chon ma trong hop thu.
      if (sms && (sms.code === 200 || sms.code === 1013)) {
        if (sms.code === 1013) log('[api] smsSend 1013: ma da duoc gui, chon ma tu hop thu');
        break;
      }
      if (isRateLimited(sms)) {
        const wait = 60000 * attempt;
        log(`[api] smsSend bi chan tan so, nghi ${Math.round(wait / 1000)}s roi lay captcha moi`);
        await sleep(wait);
        continue;
      }
      throw new Error(`smsSend loi: ${JSON.stringify(sms)}`);
    }
    if (!sms || (sms.code !== 200 && sms.code !== 1013)) {
      throw new Error('Khong gui duoc ma xac thuc sau 3 lan');
    }
    log(`[*] Hybrid da gui ma xac thuc (isRegister=${sms.isRegister})`);

    const code = await mailbox.waitForCode({ timeoutMs: this.cfg.mailTimeoutMs });

    this.submittingLogin = true;
    let loginRes;
    try {
      loginRes = await api.login({ email, password, verifyCode: code, channel: activeChannel });
    } finally {
      this.submittingLogin = false;
    }
    if (loginRes.code !== 200) {
      throw new Error(`Dang nhap that bai: ${JSON.stringify(loginRes)}`);
    }

    const data = loginRes.data || {};
    const token = data.token || loginRes.token || null;
    const userId = data.userId || loginRes.userId || null;
    if (!token) {
      throw new Error(`Dang nhap that bai: khong co token trong response (${JSON.stringify(loginRes).slice(0, 300)})`);
    }

    const claimedBy = this.pendingBuffInvite || '';
    if (claimedBy) this.pendingBuffInvite = '';

    log(`[+] Hybrid dang ky thanh cong: ${email}`);
    return {
      email,
      password,
      token,
      userId: userId ? String(userId) : null,
      // Luong hybrid khong doc localStorage, nhung giu shape de tuong thich.
      localStorage: { token, userId: userId ? String(userId) : null },
      createdAt: new Date().toISOString(),
      ...(claimedBy ? { _buffInvite: claimedBy } : {}),
    };
  }

  async registerOne({ email, password, mailbox, channel = '' }) {
    if (this.hybridEnabled) {
      return this.registerOneHybrid({ email, password, mailbox, channel });
    }
    const page = this.page;
    const log = this.log;

    log(`[*] Dang ky: ${email}${channel ? ` (invite/channel=${channel})` : ''}`);

    // pendingBuffInvite co the duoc gan BAO GIO TRUOC LUC SUBMIT (khi /buff goi
    // trong luc producer dang tao account) -> override channel ngay tren request.
    await this.injectLoginChannel(page, () => this.pendingBuffInvite || channel);

    // VSPhone chi CONG INVITE khi dang ky account MOI voi ?channel=<code>:
    // App se luu channel vao localStorage, chuyen form sang che do REGISTER roi
    // gui channel trong header + body cua /api/user/login (loginType=0).
    const registerUrl = channel
      ? `${this.cfg.loginUrl}${this.cfg.loginUrl.includes('?') ? '&' : '?'}channel=${encodeURIComponent(channel)}`
      : this.cfg.loginUrl;

    // --- buoc 1: check email (co retry khi bi rate-limit)
    // Khi co ?channel= thi site da o che do REGISTER: click submit KHONG goi
    // /api/user/checkEmail ma hien luon form xac thuc -> bo qua buoc check.
    if (channel) {
      await page.goto(registerUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector(SEL.email, { timeout: 30000 });
      await page.fill(SEL.email, email);
      await this.ensureTosChecked();
    } else {
      const isNew = await this.checkEmail(email, { url: registerUrl });
      if (!isNew) throw new Error('Email da ton tai tren VSPhone');
    }

    // --- buoc 2: form dang ky xuat hien
    await page.waitForSelector(SEL.getCode, { timeout: 20000 });

    // --- buoc 3: bam "Get code" -> Aliyun slider captcha
    let sms = null;
    const autoSolve = this.cfg.autoCaptcha !== false;

    for (let attempt = 1; attempt <= 3; attempt++) {
      const pSms = this.waitForApi(API.smsSend, this.cfg.captchaTimeoutMs);
      await this.openCaptcha();

      if (autoSolve) {
        log(`[*] Dang tu dong giai captcha Aliyun bang solver tu vlolhaha/vmos (lan ${attempt}/3)...`);
        try {
          const solved = await solveAliyunPuzzle(page, this.imageBuffers, log, {
            maxAttempts: 3,
            powDelay: this.cfg.powDelay ?? 6000,
            saveDebug: !!this.cfg.saveDebug,
          });
          if (!solved.success) {
            log(`[!] Auto-solver chua giai duoc: ${solved.reason || 'that bai'}`);
          }
        } catch (solveErr) {
          log(`[!] Loi trong qua trinh auto solve: ${solveErr.message}`);
        }
      } else {
        log('[*] Che do thu cong: hay keo slider de gui ma...');
      }

      sms = await pSms.catch((e) => {
        log(`[captcha] Cho smsSend timeout/loi: ${e.message}`);
        return null;
      });

      if (sms && sms.code === 200) break;
      if (isRateLimited(sms)) {
        const wait = 60000 * attempt;
        log(`[rate-limit] chan tan so khi gui ma, nghi ${Math.round(wait / 1000)}s roi mo lai captcha`);
        await sleep(wait);
        continue;
      }
      log(`[captcha] Lan ${attempt} chua nhan duoc ma hop le, thu lai...`);
    }
    if (!sms || sms.code !== 200) throw new Error('Khong gui duoc ma xac thuc sau 3 lan giai captcha');
    log(`[*] Da gui ma xac thuc (isRegister=${sms.isRegister})`);

    // --- buoc 4: lay ma 6 so tu mailbox
    const code = await mailbox.waitForCode({ timeoutMs: this.cfg.mailTimeoutMs });
    await this.typeInto(SEL.code, code);
    await this.typeInto(SEL.password, password);
    await this.ensureTosChecked();
    await this.dumpInputs('form');

    // --- buoc 5: submit -> login
    // Luu y: response cua /api/user/login co the bi mat body do browser
    // navigate ngay sau khi server tra ve -> khong doi JSON, doi token trong
    // localStorage giong cach bot vmos lam.
    this.submittingLogin = true;
    try {
      await page.click(SEL.submit);
    } finally {
      this.submittingLogin = false;
    }

    let token = null;
    let userId = null;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      token = await page.evaluate(() => localStorage.getItem('token')).catch(() => null);
      userId = await page.evaluate(() => localStorage.getItem('userId')).catch(() => null);
      if (token) break;
      const pageError = await this.readPageError();
      if (pageError) throw new Error(`Dang nhap that bai: ${pageError}`);
      await sleep(1000);
    }

    if (!token) {
      const pageError = await this.readPageError();
      throw new Error(
        `Dang nhap that bai: khong thay token trong localStorage${pageError ? ` (${pageError})` : ''}`,
      );
    }

    // Neu /buff da chim lua dang ky nay, gan invite code vao account de producer
    // biet can luu vao bang buff va tra lai cho request dang doi.
    const claimedBy = this.pendingBuffInvite || '';
    if (claimedBy) this.pendingBuffInvite = '';

    // dump TOAN BO localStorage de tra ve qua API (khong luu gi ca)
    const localStorage_ = await page
      .evaluate(() => {
        const out = {};
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          const v = localStorage.getItem(k);
          // thu parse JSON, neu loi thi giu nguyen string
          try { out[k] = JSON.parse(v); } catch (_) { out[k] = v; }
        }
        return out;
      })
      .catch(() => ({}));

    if (!userId) {
      // fallback: lay tu localStorage_ neu co
      userId = localStorage_.userId
        || (Array.isArray(localStorage_.users) && localStorage_.users[0]?.userId
            ? String(localStorage_.users[0].userId) : null)
        || null;
    }

    log(`[+] Dang ky thanh cong: ${email} (localStorage keys: ${Object.keys(localStorage_).join(', ')})`);
    return {
      email,
      password,
      token: token || null,
      userId: userId ? String(userId) : null,
      localStorage: localStorage_,
      createdAt: new Date().toISOString(),
      // Set khi /buff chim lua dang ky cua producer (không đưa vào pool chính).
      ...(claimedBy ? { _buffInvite: claimedBy } : {}),
    };
  }
}

module.exports = { VSPhoneRegistrar, SEL, API, sleep, isRateLimited };
