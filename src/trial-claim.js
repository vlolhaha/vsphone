#!/usr/bin/env node
'use strict';

/**
 * Claim VSPhone new-user trial (11-12h) cho account có sẵn + tạo link share.
 *
 *   node src/trial-claim.js --account "email|password"
 *   node src/trial-claim.js --file accounts.txt --min-hours 11 --share-hours 12
 *
 * freeTime của VSPhone tính bằng PHÚT (720 = 12h). Nếu freeTime < --min-hours thì
 * bỏ qua không claim (tránh phí trial), trừ khi --force.
 */

const fs = require('fs');
const { VSPhoneApiClient } = require('./api-client');

const SHARE_BASE = process.env.VS_SHARE_BASE || 'https://cloud.vsphone.com/screen/share/';
const DEFAULT_COUNTRY = 'HK';

/**
 * Ma loi VSPhone khi claim trial:
 *  - 3316: "Too many people are claiming" - pool trial dang qua tai (retry sau duoc)
 *  - 1084: "Old user claim failed" - account khong du dieu kien trial new-user
 */
const CLAIM_BUSY_CODES = new Set([3316]);
const CLAIM_NOT_ELIGIBLE_CODES = new Set([1084]);

function classifyClaimCode(code) {
  if (CLAIM_BUSY_CODES.has(Number(code))) return 'busy';
  if (CLAIM_NOT_ELIGIBLE_CODES.has(Number(code))) return 'not_eligible';
  return null;
}

function trialError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** freeTime (phút) -> giờ. */
function hoursFromFreeTime(freeTime) {
  const n = Number(freeTime);
  return Number.isFinite(n) && n > 0 ? n / 60 : 0;
}

/** "email|password" -> {email,password}; bỏ dòng trống/comment. */
function parseAccountLine(line) {
  const raw = String(line || '').trim();
  if (!raw || raw.startsWith('#')) return null;
  const i = raw.indexOf('|');
  if (i <= 0) return null;
  const email = raw.slice(0, i).trim();
  const password = raw.slice(i + 1).trim();
  return email && password ? { email, password } : null;
}

function shareUrl(shareToken, base = SHARE_BASE) {
  return String(base).replace(/\/?$/, '/') + encodeURIComponent(shareToken);
}

/**
 * Có nên dùng lại share đã tạo? Chỉ khi share cũ còn hạn DÀI HƠN hạn mình cần
 * (tránh trả link 1h trong khi user xin 12h). Không rõ expireTime thì dùng lại.
 */
function shouldReuseShare(existing, hours, now = Date.now()) {
  if (!existing || !existing.shareToken) return false;
  const expire = Number(existing.expireTime);
  if (!Number.isFinite(expire) || expire <= 0) return true;
  return expire > now + Math.max(0, Number(hours) || 0) * 3600 * 1000;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

/** Login có sẵn account + claim trial + share link. */
class VsTrial {
  constructor({ apiBase, appVersion, country = DEFAULT_COUNTRY, log = console.log } = {}) {
    this.client = new VSPhoneApiClient({ apiBase, appVersion }, log);
    this.country = country;
    this.auth = null;
    this.log = log;
  }

  headers() {
    return { Token: this.auth.token, userId: String(this.auth.userId) };
  }

  async login({ email, password }) {
    const res = await this.client.login({ email, password, loginType: 1 });
    if (res.code !== 200 || !res.data?.token) {
      throw new Error(`login lỗi (${res.code ?? '?'}): ${res.msg || ''}`.trim());
    }
    this.auth = { token: res.data.token, userId: res.data.userId };
    this.log(`🔑 Login OK: userId=${this.auth.userId}`);
    return this.auth;
  }

  async guideConfig() {
    const res = await this.client.request('/api/newUserGuide/getNewUserGuideConfig_V2', { headers: this.headers() });
    if (res.code !== 200) throw new Error(`getNewUserGuideConfig_V2 lỗi (${res.code}): ${res.msg || ''}`.trim());
    return res.data || {};
  }

  async claim({ guideId, captchaVerifyParam } = {}) {
    const query = { guideId: String(guideId) };
    if (this.country) query.countryCode = this.country;
    if (captchaVerifyParam) query.captchaVerifyParam = String(captchaVerifyParam);
    return this.client.request('/api/newUserGuide/getNewUserReceiveEquipment', { query, headers: this.headers() });
  }

  /** [{ equipmentId, padCode, ... }] */
  async listPads() {
    const res = await this.client.request('/api/userEquipment/list', {
      query: { supplierType: '-1', queryAuthorizedEquipments: 'true' },
      headers: this.headers(),
    });
    if (res.code !== 200 || !Array.isArray(res.data)) throw new Error(`userEquipment/list lỗi (${res.code}): ${res.msg || ''}`.trim());
    return res.data.flatMap((g) => g.userPads || []);
  }

  async getShare(equipmentId) {
    const res = await this.client.request('/api/padManage/getShareByEquipmentId', {
      query: { equipmentId },
      headers: this.headers(),
    });
    return res.code === 200 ? (res.data || null) : null;
  }

  async createShare({ equipmentId, padCode, hours = 12 }) {
    const expireTime = Date.now() + Math.max(1, Number(hours) || 12) * 3600 * 1000;
    const res = await this.client.request('/api/padManage/getShareUUID', {
      query: { equipmentId, padCode, expireTime },
      headers: this.headers(),
    });
    if (res.code !== 200 || !(res.data && res.data.shareToken)) {
      throw new Error(`getShareUUID lỗi (${res.code}): ${res.msg || ''}`.trim());
    }
    return { ...res.data, expireTime };
  }

  async waitForPad({ equipmentId, padCode, attempts = 6, delayMs = 8000 } = {}) {
    for (let i = 1; i <= attempts; i++) {
      const pads = await this.listPads().catch(() => []);
      const pad = pads.find((p) => (equipmentId && String(p.equipmentId) === String(equipmentId)) || (padCode && p.padCode === padCode)) || pads[0];
      if (pad) return pad;
      if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
    return null;
  }
}

async function claimOne(account, opts = {}) {
  const row = { email: account.email };
  const log = opts.quiet ? () => {} : console.log;
  const attempts = Math.max(1, Number(opts.attempts) || 1);
  const retryDelayMs = Math.max(0, Number(opts.retryDelayMs ?? 15000));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const t = new VsTrial({ apiBase: opts.apiBase, appVersion: opts.appVersion, country: opts.country, log });
      await t.login(account);
      const cfg = await t.guideConfig();
      row.freeTime = cfg.freeTime ?? null;
      row.trialHours = hoursFromFreeTime(cfg.freeTime);
      row.guideId = cfg.guideId ?? null;
      if (!cfg.guideId) {
        throw trialError('no_trial', 'no_trial: guideId null (hết tồn kho trial hoặc account không đủ điều kiện)');
      }
      if (!opts.force && opts.minHours > 0 && row.trialHours < opts.minHours) {
        throw trialError('below_min', `trial ${row.trialHours}h < min ${opts.minHours}h - bỏ qua (dùng --force để claim)`);
      }
      const claim = await t.claim({ guideId: cfg.guideId, captchaVerifyParam: opts.captcha });
      row.claim = { code: claim.code, msg: claim.msg };
      if (claim.code !== 200) {
        const status = classifyClaimCode(claim.code) || 'claim_failed';
        throw trialError(status, `claim lỗi (${claim.code}): ${claim.msg || ''}`.trim());
      }

      if (opts.shareHours > 0) {
        const pad = await t.waitForPad({ equipmentId: opts.equipmentId, padCode: opts.padCode, attempts: opts.waitAttempts, delayMs: opts.waitDelayMs });
        if (!pad) throw trialError('share_failed', 'claim OK nhưng không thấy máy trong danh sách để share');
        const existing = await t.getShare(pad.equipmentId).catch(() => null);
        const share = shouldReuseShare(existing, opts.shareHours)
          ? { ...existing, reused: true }
          : await t.createShare({ equipmentId: pad.equipmentId, padCode: pad.padCode, hours: opts.shareHours });
        row.share = {
          reused: Boolean(share.reused),
          equipmentId: pad.equipmentId,
          padCode: pad.padCode,
          shareToken: share.shareToken,
          shareUrl: shareUrl(share.shareToken),
        };
      }
      row.ok = true;
      row.attempt = attempt;
      return row;
    } catch (e) {
      row.ok = false;
      row.status = e.status || 'error';
      row.error = e.message;
      row.attempt = attempt;
      const retryable = row.status === 'no_trial' || row.status === 'busy';
      if (retryable && attempt < attempts) {
        log(`↻ ${row.email} [${row.status}] thử lại ${attempt + 1}/${attempts} sau ${Math.round(retryDelayMs / 1000)}s`);
        await new Promise((r) => setTimeout(r, retryDelayMs));
        continue;
      }
      return row;
    }
  }
  return row;
}

function loadAccounts(args) {
  const lines = [];
  if (args.account) lines.push(...[].concat(args.account));
  if (args.file) {
    for (const line of fs.readFileSync(args.file, 'utf8').split(/\r?\n/)) lines.push(line);
  }
  return lines.map(parseAccountLine).filter(Boolean);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Dùng:
  node src/trial-claim.js --account "email|password"
  node src/trial-claim.js --file accounts.txt [--min-hours 11] [--share-hours 12]

Flags:
  --account, --file        account nguồn (lặp lại --account được)
  --country CODE           countryCode khi claim (mặc định ${DEFAULT_COUNTRY})
  --min-hours N            chỉ claim khi freeTime >= N giờ (mặc định 11, 0 = luôn claim)
  --force                  claim dù freeTime thấp hơn --min-hours
  --share-hours N          tạo share link hạn N giờ (mặc định 12, 0 = không share)
  --captcha PARAM          captchaVerifyParam nếu VSPhone yêu cầu captcha
  --equipment-id, --pad-code  chọn máy cụ thể để share
  --attempts N             thử lại khi hết trial tạm thời / pool 3316 quá tải (mặc định 1)
  --retry-delay MS         nghỉ giữa các lần thử (mặc định 15000)
  --api-base URL           API base (mặc định api.vsphone.com/vsphone)
  --json                   in mỗi account 1 dòng JSON
  --quiet                  bớt log`);
    return;
  }

  const accounts = loadAccounts(args);
  if (!accounts.length) throw new Error('chưa có account: dùng --account "email|password" hoặc --file accounts.txt');

  const opts = {
    apiBase: args['api-base'],
    appVersion: args['app-version'],
    country: args.country || DEFAULT_COUNTRY,
    minHours: args['min-hours'] === undefined ? 11 : Number(args['min-hours']),
    force: Boolean(args.force),
    shareHours: args['share-hours'] === undefined ? 12 : Number(args['share-hours']),
    captcha: args.captcha,
    equipmentId: args['equipment-id'],
    padCode: args['pad-code'],
    waitAttempts: Number(args['wait-attempts'] || 6),
    waitDelayMs: Number(args['wait-delay'] || 8000),
    attempts: Number(args.attempts || 1),
    retryDelayMs: args['retry-delay'] === undefined ? 15000 : Number(args['retry-delay']),
    quiet: Boolean(args.quiet),
    json: Boolean(args.json),
  };

  const results = [];
  for (const account of accounts) {
    const row = await claimOne(account, opts);
    results.push(row);
    if (opts.json) {
      console.log(JSON.stringify(row));
    } else {
      const hours = row.trialHours ? `${row.trialHours}h` : '?';
      if (row.ok) {
        console.log(`✅ ${row.email} trial=${hours}${row.share ? ` share=${row.share.shareUrl}` : ''}`);
      } else {
        console.log(`❌ ${row.email} trial=${hours} [${row.status}] ${row.error}`);
      }
    }
  }

  if (opts.json) {
    const ok = results.filter((r) => r.ok).length;
    console.log(JSON.stringify({ ok, total: results.length }));
  }
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Lỗi:', e.message);
    process.exit(1);
  });
}

module.exports = {
  VsTrial,
  claimOne,
  hoursFromFreeTime,
  parseAccountLine,
  shareUrl,
  parseArgs,
  classifyClaimCode,
  shouldReuseShare,
  CLAIM_BUSY_CODES,
  CLAIM_NOT_ELIGIBLE_CODES,
};
