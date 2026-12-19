'use strict';

/**
 * Producer DON LUONG: tao tai khoan -> luu PostgreSQL -> nghi 15s -> tao tiep.
 * Mac dinh dung inboxkitten de lay ma xac thuc.
 */

const { createMailbox } = require('./mailbox');
const { genPassword, sleep } = require('./util');

class AccountProducer {
  constructor({
    registrar,
    db,
    mailboxCfg = {},
    delayMs = 15000,
    jitterMs = 0,
    passwordLength = 12,
    maxAccounts = 50,
    maxAgeSeconds = 777600,
    buffTtlDays = 7,
    restartEveryMs = 0,
    restartAfterFailures = 0,
    log = console.log,
  } = {}) {
    this.registrar = registrar;
    this.db = db;
    this.mailboxCfg = {
      ...mailboxCfg,
      provider: mailboxCfg.provider || 'inboxkitten',
    };
    this.delayMs = Math.max(0, Number(delayMs) || 0);
    this.jitterMs = Math.max(0, Number(jitterMs) || 0);
    this.passwordLength = passwordLength;
    this.maxAccounts = Math.max(1, Number(maxAccounts) || 50);
    this.maxAgeSeconds = Math.max(1, Number(maxAgeSeconds) || 777600);
    this.buffTtlDays = Math.max(1, Number(buffTtlDays) || 7);
    this.restartEveryMs = Math.max(0, Number(restartEveryMs) || 0);
    this.restartAfterFailures = Math.max(0, Number(restartAfterFailures) || 0);
    this.log = log;
    this.running = false;
    this.created = 0;
    this.failed = 0;
    this.skipped = 0;
    this.createdForBuff = 0;
    this.movedToBuff = 0;
    this.movedFromBuff = 0;
    this.consecutiveFailures = 0;
    this.lastSkipAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
    this.lastBrowserRestartAt = null;
    this.browserRestarts = 0;
    this.onAccount = null;
    // /buff co the chim lua dang ky dang chay: account se di vao bang buff thay vi pool.
    this.onBuffClaim = null;
    this.registering = false;
    // Dashboard restart can doi vong lap cu ket thuc truoc khi bat vong moi.
    this._stoppedPromise = null;
    this._resolveStopped = null;
  }

  /** Promise resolved sau khi vong lap VA step dang chay ket thuc that su. */
  waitUntilStopped(timeoutMs = 180000) {
    if (!this._stoppedPromise) return Promise.resolve(true);
    return Promise.race([
      this._stoppedPromise,
      new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
  }

  /** Nghi nhung van kiem tra stop() moi 250ms de restart khong doi het delay. */
  async sleepWhileRunning(ms) {
    const deadline = Date.now() + Math.max(0, ms);
    while (this.running && Date.now() < deadline) {
      await sleep(Math.min(250, deadline - Date.now()));
    }
  }

  /**
   * Tao 1 tai khoan va luu vao DB.
   * target='main' -> bang /register; target='buff' -> bang rieng cho /buff.
   */
  async step(index = 0, target = 'main') {
    const mailbox = createMailbox({ ...this.mailboxCfg }, this.log);
    let email = mailbox.address || '(chua co email)';
    this.registering = true;
    try {
      // Chromium co the crash (OOM / /dev/shm nho) trong luc server chay lien tuc.
      // Kiem tra va launch lai truoc moi lan tao tai khoan de khong fail hang loat.
      // Hybrid chi can browser luc giai captcha (trong registerOne); khong launch som.
      if (
        this.registrar
        && !this.registrar.hybridEnabled
        && typeof this.registrar.ensureAlive === 'function'
      ) {
        await this.registrar.ensureAlive(this.log);
      }
      const created = await mailbox.create();
      email = created.address || email;
      const password = genPassword(this.passwordLength);
      const account = await this.registrar.registerOne({ email, password, mailbox });

      // Restart co can goi stop() trong luc dang dang nhap bang API thuan
      // (khong bi dong browser). Khong luu account cua generation cu.
      // (_stoppedPromise !== null nghia la step duoc goi tu runForever that.)
      if (this._stoppedPromise && !this.running) {
        this.log(`[producer] #${index + 1} bo qua ${email} vi producer dang dung`);
        return null;
      }

      // /buff da chim lua dang ky nay truoc luc submit -> luu vao bang buff,
      // danh dau da dung cho invite va tra lai cho request dang doi.
      if (account && account._buffInvite) {
        const invite = account._buffInvite;
        await this.db.save(account, { target: 'buff' });
        if (typeof this.db.markBuffUsed === 'function') {
          await this.db.markBuffUsed(account.email, invite);
        }
        this.createdForBuff++;
        if (typeof this.onBuffClaim === 'function') {
          try {
            await this.onBuffClaim(account, invite);
          } catch (claimErr) {
            this.log(`[producer] khong tra duoc account cho /buff: ${claimErr.message}`);
          }
        }
        this.log(`[producer] #${index + 1} ${email} bi /buff chim lua (invite=${invite}) -> bang buff`);
        return account;
      }

      await this.db.save(account, { target });
      this.created++;
      if (target === 'buff') this.createdForBuff++;
      this.consecutiveFailures = 0;
      this.lastSuccessAt = new Date().toISOString();
      this.lastError = null;
      this.lastErrorAt = null;
      this.log(`[producer] #${index + 1} xong ${email} -> ${target === 'buff' ? 'buff' : 'pool'} | tong thanh cong: ${this.created}`);
      if (this.onAccount) {
        try {
          await this.onAccount(account);
        } catch (_) {
          /* callback khong duoc lam producer dung lai */
        }
      }
      return account;
    } catch (err) {
      if (this._stoppedPromise && !this.running) {
        // Loi do restart chu dong dong browser / abort request -> khong tinh la failure.
        this.log(`[producer] #${index + 1} bi ngat vi dang dung: ${err.message}`);
        return null;
      }
      this.failed++;
      this.consecutiveFailures++;
      this.lastError = err.message;
      this.lastErrorAt = new Date().toISOString();
      this.log(`[producer] #${index + 1} that bai (${email}): ${err.message} (lien tiep: ${this.consecutiveFailures})`);
      return null;
    } finally {
      this.registering = false;
      // Provider co ket noi song (VD WebSocket mail) phai dong, neu khong
      // event loop khong bao gio rong -> process treo sau khi xong.
      if (typeof mailbox.close === 'function') {
        await mailbox.close().catch(() => {});
      }
      // OOM defense: dong context/page cu, mo context moi sau MOI account.
      // Browser duoc giu lai nen warmup worker khong bi anh huong.
      if (
        this.registrar
        && !this.registrar.hybridEnabled
        && typeof this.registrar.recyclePage === 'function'
      ) {
        try {
          await this.registrar.recyclePage();
        } catch (err) {
          this.log(`[producer] khong recycle duoc page: ${err.message}`);
        }
      }
    }
  }

  /**
   * Dieu chuyen 2 chieu giua pool chinh va bang buff (truoc moi lan tao account):
   * - pool chinh qua han -> sang buff (khong xoa)
   * - pool chinh con cho trong -> keo account buff con han ve pool chinh
   */
  async reconcileTables() {
    if (!this.db) return;
    if (typeof this.db.moveExpiredToBuff === 'function') {
      try {
        const n = await this.db.moveExpiredToBuff(this.maxAgeSeconds);
        if (n) {
          this.movedToBuff += n;
          this.log(`[producer] da chuyen ${n} account qua han sang buff`);
        }
      } catch (err) {
        this.log(`[producer] khong chuyen duoc account sang buff: ${err.message}`);
      }
    }
    if (typeof this.db.replenishFromBuff === 'function') {
      try {
        const n = await this.db.replenishFromBuff(this.maxAccounts, this.buffTtlDays);
        if (n) {
          this.movedFromBuff += n;
          this.log(`[producer] da keo ${n} account tu buff sang pool chinh`);
        }
      } catch (err) {
        this.log(`[producer] khong keo duoc account tu buff: ${err.message}`);
      }
    }
  }

  /** So account hien co trong pool chinh (khong tinh account dang duoc tao / bang buff). */
  async poolSize() {
    if (!this.db || typeof this.db.count !== 'function') return 0;
    try {
      return Number(await this.db.count()) || 0;
    } catch (err) {
      this.log(`[producer] khong doc duoc so luong pool: ${err.message}`);
      return 0;
    }
  }

  /**
   * Khoi dong lai browser dinh ky hoac sau chuoi loi lien tiep (VD captcha fail lien tuc).
   * Chi thuc hien khi registrar ho tro relaunch va dang o diem an toan giua cac step.
   */
  async maybeRestartBrowser() {
    if (!this.registrar || typeof this.registrar.relaunch !== 'function') return false;
    // Hybrid co the chua bao gio mo browser -> khong khoi dong chi de restart.
    if (
      this.registrar.hybridEnabled
      && typeof this.registrar.isHealthy === 'function'
      && !this.registrar.isHealthy()
    ) return false;
    let reason = null;
    if (this.restartEveryMs > 0 && this.lastBrowserRestartAt) {
      const age = Date.now() - this.lastBrowserRestartAt;
      if (age >= this.restartEveryMs) {
        reason = `dinh ky ${Math.round(age / 60000)}p >= ${Math.round(this.restartEveryMs / 60000)}p`;
      }
    }
    if (!reason && this.restartAfterFailures > 0 && this.consecutiveFailures >= this.restartAfterFailures) {
      reason = `${this.consecutiveFailures} loi lien tiep`;
      // Cho 1 lan thu lai sau restart thay vi restart lien tuc.
      this.consecutiveFailures = 0;
    }
    if (!reason) return false;
    this.log(`[producer] restart browser: ${reason}`);
    await this.registrar.relaunch(this.log, reason);
    this.lastBrowserRestartAt = Date.now();
    this.browserRestarts++;
    return true;
  }

  /** Chay vo han cho den khi goi stop(). Pool chi duoc co toi da maxAccounts. */
  async runForever() {
    if (this.running || this._stoppedPromise) return;
    this.running = true;
    this._stoppedPromise = new Promise((resolve) => { this._resolveStopped = resolve; });
    this.lastBrowserRestartAt = Date.now();
    let index = 0;
    const restartInfo = [];
    if (this.restartEveryMs > 0) restartInfo.push(`moi ${Math.round(this.restartEveryMs / 60000)}p`);
    if (this.restartAfterFailures > 0) restartInfo.push(`sau ${this.restartAfterFailures} loi lien tiep`);
    this.log(`[producer] bat dau (provider=${this.mailboxCfg.provider}, delay=${this.delayMs}ms, jitter=${this.jitterMs}ms, gioi han pool=${this.maxAccounts}, pool day -> ghi vao buff (han ${this.buffTtlDays} ngay), restart browser: ${restartInfo.join(', ') || 'tat'})`);
    try {
      while (this.running) {
        // Chuyen qua han -> buff, va keo buff con han ve pool khi con cho.
        await this.reconcileTables();
        const total = await this.poolSize();
        const target = total >= this.maxAccounts ? 'buff' : 'main';
        if (target === 'buff') {
          this.skipped++;
          this.lastSkipAt = new Date().toISOString();
          this.log(`[producer] pool day ${total}/${this.maxAccounts} - tao account moi vao bang buff`);
        }
        try {
          await this.maybeRestartBrowser();
        } catch (err) {
          this.log(`[producer] khong restart duoc browser: ${err.message}`);
        }
        await this.step(index++, target);
        if (!this.running) break;
        const wait = this.delayMs + Math.floor(Math.random() * this.jitterMs);
        if (wait > 0) {
          this.log(`[producer] nghi ${Math.round(wait / 1000)}s truoc tai khoan tiep theo...`);
          await this.sleepWhileRunning(wait);
        }
      }
    } finally {
      this.log('[producer] da dung');
      if (this._resolveStopped) {
        this._resolveStopped(true);
        this._resolveStopped = null;
      }
      this._stoppedPromise = null;
    }
  }

  stop() {
    // Khong resolve _stoppedPromise o day: phai doi step dang chay ket thuc that su.
    this.running = false;
  }
}

module.exports = { AccountProducer };
