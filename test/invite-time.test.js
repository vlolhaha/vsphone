'use strict';

/** Test cho invite-time + tong hop nguon gio (trial / invite / share). Chay: node test/invite-time.test.js */

const assert = require('assert');
const {
  INVITE_MAX_MINUTES_PER_DAY,
  SHARE_PRESET_HOURS,
  minutesToHours,
  parseInviteTime,
  inviteRewardMinutes,
  planBuffHours,
  inviteTimeDelta,
} = require('../src/invite-time');
const { shouldReuseShare } = require('../src/trial-claim');

for (const [input, expected] of [[720, 12], [660, 11], [540, 9], [360, 6], [90, 1.5], [0, 0], [null, 0], ['720', 12]]) {
  const got = minutesToHours(input);
  assert.strictEqual(got, expected, `minutesToHours(${input}) expected=${expected} got=${got}`);
  console.log(`OK  minutesToHours ${input} -> ${got}h`);
}

assert.strictEqual(INVITE_MAX_MINUTES_PER_DAY, 540, 'invite toi da 9h/ngay');
assert.ok(INVITE_MAX_MINUTES_PER_DAY < 720, 'invite 1 ngay khong the du 12h');
assert.ok(SHARE_PRESET_HOURS.includes(12), 'share co preset 12h');
console.log('OK  invite toi da 9h/ngay < 12h; share preset co 12h');

assert.deepStrictEqual(parseInviteTime({ youGetTime: 0, myGetTime: 360 }), {
  youGetMinutes: 0,
  myGetMinutes: 360,
  youGetHours: 0,
  myGetHours: 6,
});
assert.deepStrictEqual(parseInviteTime(null), {
  youGetMinutes: 0,
  myGetMinutes: 0,
  youGetHours: 0,
  myGetHours: 0,
});
console.log('OK  parseInviteTime');

assert.strictEqual(inviteRewardMinutes(1), 180);
assert.strictEqual(inviteRewardMinutes(3), 540);
assert.strictEqual(inviteRewardMinutes(4), 540, 'qua 3 friend/ngay thi khong cong them');
assert.strictEqual(inviteRewardMinutes(-1), 0);
console.log('OK  inviteRewardMinutes (3h/friend, cap 3 friend = 9h)');

const trial12 = planBuffHours({ trialMinutes: 720, shareHours: 12 });
assert.deepStrictEqual(trial12, {
  trialHours: 12,
  inviteHours: 0,
  shareHours: 12,
  totalHours: 12,
  reaches12h: true,
  missingHours: 0,
  sources: { trial: true, invite: false, share: true },
});
const combo = planBuffHours({ trialMinutes: 540, inviteMinutes: 180 });
assert.strictEqual(combo.totalHours, 12);
assert.strictEqual(combo.reaches12h, true);
const trial11 = planBuffHours({ trialMinutes: 660 });
assert.strictEqual(trial11.totalHours, 11);
assert.strictEqual(trial11.reaches12h, false);
assert.strictEqual(trial11.missingHours, 1);
const empty = planBuffHours({});
assert.strictEqual(empty.totalHours, 0);
assert.strictEqual(empty.missingHours, 12);
console.log('OK  planBuffHours (trial 12h; trial 9h + invite 3h = 12h; trial 11h thieu 1h)');

assert.deepStrictEqual(inviteTimeDelta({ youGetTime: 0, myGetTime: 300 }, { youGetTime: 0, myGetTime: 480 }), {
  youGetMinutes: 0,
  myGetMinutes: 180,
  youGetHours: 0,
  myGetHours: 3,
});
assert.deepStrictEqual(inviteTimeDelta({ youGetTime: 60, myGetTime: 0 }, { youGetTime: 0, myGetTime: 0 }), {
  youGetMinutes: -60,
  myGetMinutes: 0,
  youGetHours: -1,
  myGetHours: 0,
});
console.log('OK  inviteTimeDelta (+180p = +3h)');

const now = Date.UTC(2026, 0, 1);
assert.strictEqual(shouldReuseShare({ shareToken: 't', expireTime: now + 13 * 3600e3 }, 12, now), true);
assert.strictEqual(shouldReuseShare({ shareToken: 't', expireTime: now + 6 * 3600e3 }, 12, now), false);
assert.strictEqual(
  shouldReuseShare({ shareToken: 't', shareExpirationTime: new Date(now + 13 * 3600e3).toISOString() }, 12, now),
  true,
);
assert.strictEqual(
  shouldReuseShare({ shareToken: 't', shareExpirationTime: new Date(now + 1 * 3600e3).toISOString() }, 12, now),
  false,
);
assert.strictEqual(shouldReuseShare(null, 12, now), false);
console.log('OK  shouldReuseShare (expireTime + shareExpirationTime)');

console.log('tat ca test deu pass');
