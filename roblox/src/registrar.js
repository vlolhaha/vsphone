'use strict';

const crypto = require('crypto');
const { HttpClient } = require('./http-client');
const { CaptchaSolver } = require('./captcha');
const {
  randomUsername,
  randomPassword,
  unescapeHtml,
  parseProxy,
  sleep,
  log,
} = require('./util');

const SIGNUP_URL = 'https://auth.roblox.com/v2/signup';
const HOME_URL = 'https://www.roblox.com/home';
const CHALLENGE_CONTINUE_URL = 'https://apis.roblox.com/challenge/v1/continue';
const CAPTCHA_METADATA_URL = 'https://apis.roblox.com/captcha/v1/metadata';
const NONCE_URL = 'https://apis.roblox.com/hba-service/v1/getServerNonce';

const DEFAULT_AGREEMENT_IDS = [
  '306cc852-3717-4996-93e7-086daafd42f6',
  '2ba6b930-4ba8-4085-9e8c-24b919701f15',
];

const BROWSER_HEADERS = {
  'sec-ch-ua-platform': '"Windows"',
  'sec-ch-ua': '"Not A(Brand";v="8", "Chromium";v="131", "Google Chrome";v="131"',
  'sec-ch-ua-mobile': '?0',
  'sec-fetch-site': 'same-site',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
};

let publicKeyCache = '';

function buildSai(nonce) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const clientPublicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const clientEpochTimestamp = Math.floor(Date.now() / 1000);
  const signedPayload = `${clientPublicKey}|${clientEpochTimestamp}|${nonce}`;
  const saiSignature = crypto.sign('sha256', Buffer.from(signedPayload), privateKey).toString('base64');
  return {
    clientPublicKey,
    clientEpochTimestamp,
    serverNonce: String(nonce),
    saiSignature,
  };
}

async function getCsrf(client) {
  try {
    const home = await client.request('GET', HOME_URL);
    const match = home.text.match(/<meta\s+name=["']csrf-token["']\s+data-token=["']([^"']+)["']/i);
    if (match) return unescapeHtml(match[1]);
    if (home.headers['x-csrf-token']) return home.headers['x-csrf-token'];
  } catch (_) { /* fall through to POST probe */ }

  const probe = await client.request('POST', SIGNUP_URL, { json: {} });
  if (probe.headers['x-csrf-token']) return probe.headers['x-csrf-token'];
  throw new Error('cannot obtain CSRF token from roblox.com');
}

async function getApiCsrf(client) {
  try {
    const probe = await client.request('POST', CHALLENGE_CONTINUE_URL, { json: {} });
    if (probe.headers['x-csrf-token']) return probe.headers['x-csrf-token'];
  } catch (_) { /* ignore */ }
  return null;
}

async function getPublicKey(client, fallback) {
  if (publicKeyCache) return publicKeyCache;
  try {
    const res = await client.request('GET', CAPTCHA_METADATA_URL);
    const keys = res.json && res.json.funCaptchaPublicKeys;
    if (keys) {
      publicKeyCache = keys.ACTION_TYPE_WEB_SIGNUP
        || keys.ActionTypeWebSignup
        || keys.ACTION_TYPE_WEB_LOGIN
        || Object.values(keys)[0]
        || '';
    }
  } catch (_) { /* use fallback */ }
  if (!publicKeyCache) publicKeyCache = fallback;
  return publicKeyCache;
}

function decodeChallenge(res) {
  const id = res.headers['rblx-challenge-id'] || res.headers['rblx-challengeid'];
  const metaHeader = res.headers['rblx-challenge-metadata'] || res.headers['rblx-challengemetadata'];
  if (id && metaHeader) {
    let meta = {};
    try { meta = JSON.parse(Buffer.from(metaHeader, 'base64').toString('utf8')); } catch (_) { /* empty */ }
    const challengeType = res.headers['rblx-challenge-type'] || 'captcha';
    if (!meta.dataExchangeBlob) {
      const err = new Error(
        `roblox ${challengeType} challenge has no dataExchangeBlob ` +
        `(mode=${meta.mode || 'unknown'}): no solvable captcha was issued for this session/IP`
      );
      err.challengeType = challengeType;
      err.metadata = meta;
      throw err;
    }
    return {
      id,
      meta,
      blob: meta.dataExchangeBlob,
      unifiedCaptchaId: meta.unifiedCaptchaId || id,
      actionType: meta.actionType || 'Signup',
      challengeType,
    };
  }

  const errors = res.json && res.json.errors;
  if (Array.isArray(errors) && errors.length) {
    const field = errors[0].fieldData;
    if (typeof field === 'string' && field.includes(',')) {
      const parts = field.split(',');
      const captchaId = parts[0].trim();
      return {
        id: captchaId,
        meta: {},
        blob: parts.slice(1).join(',').trim(),
        unifiedCaptchaId: captchaId,
        actionType: 'Signup',
        challengeType: res.headers['rblx-challenge-type'] || 'captcha',
      };
    }
  }
  return null;
}

async function getServerNonce(client, csrf) {
  for (const method of ['GET', 'POST']) {
    try {
      const res = await client.request(method, NONCE_URL, {
        json: method === 'POST' ? {} : undefined,
        headers: Object.assign({}, BROWSER_HEADERS, {
          origin: 'https://www.roblox.com',
          referer: 'https://www.roblox.com/',
          'x-csrf-token': csrf,
        }),
      });
      if (res.json) {
        if (typeof res.json === 'string') return res.json;
        if (res.json.nonce) return res.json.nonce;
        if (res.json.value) return res.json.value;
      }
    } catch (_) { /* try other method */ }
  }
  return null;
}

/**
 * Create one Roblox account through the HTTP signup flow.
 * Returns { username, password, cookies }.
 */
async function registerOne(config = {}, solverOverride) {
  const regCfg = config.register || {};
  const captchaCfg = config.captcha || {};
  const proxyRaw = pickProxy(config.proxies);
  const proxy = parseProxy(proxyRaw);

  const client = new HttpClient({
    userAgent: regCfg.userAgent || '',
    proxy,
    timeoutMs: regCfg.requestTimeoutMs || 30000,
  });
  const solver = solverOverride || new CaptchaSolver(captchaCfg);

  const maxAttempts = Math.max(1, Number(regCfg.maxAttempts) || 3);
  let lastError = null;

  try {
    for (let tryNo = 1; tryNo <= maxAttempts; tryNo++) {
      const username = randomUsername();
      const password = randomPassword(16);
      try {
        const account = await attemptRegister({
          client,
          solver,
          config,
          regCfg,
          captchaCfg,
          proxyRaw,
          username,
          password,
        });
        return account;
      } catch (err) {
        lastError = err;
        if (tryNo < maxAttempts) {
          log(`register retry ${tryNo}/${maxAttempts}: ${err.message}`);
          await sleep(Number(regCfg.retryDelayMs) || 5000);
        }
      }
    }
    throw lastError || new Error('registration failed');
  } finally {
    client.close();
  }
}

function pickProxy(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return list[Math.floor(Math.random() * list.length)];
}

async function attemptRegister({ client, solver, config, regCfg, captchaCfg, proxyRaw, username, password }) {
  const csrf = await getCsrf(client);
  const originHeaders = Object.assign({}, BROWSER_HEADERS, {
    origin: 'https://www.roblox.com',
    referer: 'https://www.roblox.com/',
    'x-csrf-token': csrf,
  });

  const basePayload = {
    username,
    password,
    birthday: regCfg.birthday || '2000-01-01T00:00:00.000Z',
    gender: Number(regCfg.gender) === 2 ? 2 : 1,
    isTosAgreementBoxChecked: true,
    agreementIds: Array.isArray(regCfg.agreementIds) && regCfg.agreementIds.length
      ? regCfg.agreementIds
      : DEFAULT_AGREEMENT_IDS,
    captchaProvider: 'PROVIDER_ARKOSE_LABS',
    locale: 'en-US',
  };

  if (regCfg.useSai !== false) {
    const nonce = await getServerNonce(client, csrf);
    if (nonce) basePayload.secureAuthenticationIntent = buildSai(nonce);
  }

  const first = await client.request('POST', SIGNUP_URL, {
    json: basePayload,
    headers: originHeaders,
  });

  if (first.ok) return toAccount(client, username, password);

  const challenge = decodeChallenge(first);
  if (!challenge || !challenge.blob) {
    throw new Error(`signup challenge missing (HTTP ${first.status}): ${first.text.slice(0, 300)}`);
  }

  const publicKey = await getPublicKey(client, captchaCfg.publicKey);
  const token = await solver.solve({
    blob: challenge.blob,
    publicKey,
    proxy: proxyRaw,
    userAgent: regCfg.userAgent || '',
    cookies: client.cookieHeader(),
  });
  if (!token) throw new Error('captcha solver returned empty token');

  const solvedMeta = Object.assign({}, challenge.meta, {
    unifiedCaptchaId: challenge.unifiedCaptchaId,
    captchaToken: token,
    actionType: challenge.actionType,
  });

  const apiCsrf = await getApiCsrf(client);
  const continued = await client.request('POST', CHALLENGE_CONTINUE_URL, {
    json: {
      challengeId: challenge.id,
      challengeMetadata: JSON.stringify(solvedMeta),
      challengeType: challenge.challengeType || 'captcha',
    },
    headers: Object.assign({}, BROWSER_HEADERS, {
      origin: 'https://www.roblox.com',
      referer: 'https://www.roblox.com/',
      'x-csrf-token': apiCsrf || csrf,
    }),
  });
  if (!continued.ok) {
    throw new Error(`challenge continue failed (HTTP ${continued.status}): ${continued.text.slice(0, 300)}`);
  }

  const finalPayload = Object.assign({}, basePayload, {
    captchaId: challenge.id,
    captchaToken: token,
  });

  const metadataB64 = Buffer.from(JSON.stringify(solvedMeta)).toString('base64');
  const final = await client.request('POST', SIGNUP_URL, {
    json: finalPayload,
    headers: Object.assign({}, originHeaders, {
      'rblx-challenge-id': challenge.id,
      'rblx-challenge-type': challenge.challengeType || 'captcha',
      'rblx-challenge-metadata': metadataB64,
      'x-retry-attempt': '1',
    }),
  });

  if (!final.ok) {
    throw new Error(`final signup failed (HTTP ${final.status}): ${final.text.slice(0, 300)}`);
  }
  return toAccount(client, username, password);
}

function toAccount(client, username, password) {
  const cookies = client.cookieHeader();
  if (!cookies) throw new Error('signup succeeded but no cookies were captured');
  return { username, password, cookies };
}

module.exports = {
  registerOne,
  buildSai,
  decodeChallenge,
  getPublicKey,
  resetPublicKeyCache: () => { publicKeyCache = ''; },
};
