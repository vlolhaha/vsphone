'use strict';

/** Test nho cho trial-claim: freeTime -> gio, parse account, share URL, args. Chay: node test/trial.test.js */

const assert = require('assert');
const { hoursFromFreeTime, parseAccountLine, shareUrl, parseArgs, classifyClaimCode, shouldReuseShare } = require('../src/trial-claim');

for (const [input, expected] of [[720, 12], [660, 11], [360, 6], [0, 0], [null, 0], ['720', 12]]) {
  const got = hoursFromFreeTime(input);
  assert.strictEqual(got, expected, `hoursFromFreeTime(${input}) expected=${expected} got=${got}`);
  console.log(`OK  freeTime ${input} -> ${got}h`);
}

for (const [input, expected] of [
  ['a@b.c|pass', { email: 'a@b.c', password: 'pass' }],
  [' a@b.c | p ', { email: 'a@b.c', password: 'p' }],
  ['a@b.c', null],
  ['# comment', null],
  ['', null],
]) {
  assert.deepStrictEqual(parseAccountLine(input), expected, `parseAccountLine(${JSON.stringify(input)})`);
  console.log(`OK  parseAccountLine ${JSON.stringify(input)}`);
}

assert.strictEqual(shareUrl('tok'), 'https://cloud.vsphone.com/screen/share/tok');
assert.strictEqual(shareUrl('a b', 'https://x/s/'), 'https://x/s/a%20b');
console.log('OK  shareUrl');

assert.deepStrictEqual(parseArgs(['--account', 'a|b', '--force', '--min-hours', '11']), {
  account: 'a|b',
  force: true,
  'min-hours': '11',
});
console.log('OK  parseArgs');

for (const [code, expected] of [[3316, 'busy'], [1084, 'not_eligible'], [200, null], [500, null]]) {
  assert.strictEqual(classifyClaimCode(code), expected, `classifyClaimCode(${code})`);
  console.log(`OK  classifyClaimCode ${code} -> ${expected}`);
}

const NOW = 1_800_000_000_000;
const share = (expireTime) => ({ shareToken: 'tok', expireTime });
assert.strictEqual(shouldReuseShare(share(NOW + 13 * 3600e3), 12, NOW), true);
assert.strictEqual(shouldReuseShare(share(NOW + 1 * 3600e3), 12, NOW), false);
assert.strictEqual(shouldReuseShare(share(null), 12, NOW), true);
assert.strictEqual(shouldReuseShare(null, 12, NOW), false);
console.log('OK  shouldReuseShare');

console.log('tat ca test deu pass');
