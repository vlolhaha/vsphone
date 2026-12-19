'use strict';

/**
 * Cac nguon "gio" cua VSPhone va cach cong chung lai.
 *
 * Ba nguon KHAC NHAU, dung nham:
 *  - trial new-user : freeTime (PHUT) trong /api/newUserGuide/getNewUserGuideConfig_V2.
 *    720 phut = 12 gio. Day la nguon "12h" that su.
 *  - invite         : 3 gio / friend hop le, toi da 3 friend (9 gio) moi NGAY.
 *    Khong the du 12h bang invite trong 1 ngay.
 *  - share link     : chi la HAN CUA LINK (1h/3h/6h/12h/1d/3d/7d), khong cong gio
 *    vao may. Link 12h khong co nghia la tai khoan duoc +12h.
 */

const INVITE_MINUTES_PER_FRIEND = 180; // 3 gio
const INVITE_MAX_FRIENDS_PER_DAY = 3;
const INVITE_MAX_MINUTES_PER_DAY = INVITE_MINUTES_PER_FRIEND * INVITE_MAX_FRIENDS_PER_DAY; // 540 = 9h
// Preset han share link trong dialog chia se (cloud.vsphone.com).
const SHARE_PRESET_HOURS = [1, 3, 6, 12, 24, 72, 168];
const TRIAL_TARGET_HOURS = 12;

/** Phut -> gio, lam tron 2 chu so (360 -> 6, 720 -> 12). */
function minutesToHours(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round((n / 60) * 100) / 100;
}

/** Response /api/configure/inviteNewTime -> phut + gio. */
function parseInviteTime(data) {
  const d = data || {};
  const youGetMinutes = Number(d.youGetTime) || 0;
  const myGetMinutes = Number(d.myGetTime) || 0;
  return {
    youGetMinutes,
    myGetMinutes,
    youGetHours: minutesToHours(youGetMinutes),
    myGetHours: minutesToHours(myGetMinutes),
  };
}

/** Gio tu invite cho N friend, cap theo gioi han 3 friend/ngay. */
function inviteRewardMinutes(friends, perFriend = INVITE_MINUTES_PER_FRIEND, maxFriends = INVITE_MAX_FRIENDS_PER_DAY) {
  const n = Math.max(0, Math.min(Number(friends) || 0, Number(maxFriends) || 0));
  return n * (Number(perFriend) || 0);
}

/**
 * Tong hop cac nguon gio de biet con thieu bao nhieu den 12h.
 * inviteMinutes lay tu inviteNewTime.myGetTime (gio da nhan tu invite).
 */
function planBuffHours({ trialMinutes = 0, inviteMinutes = 0, shareHours = 0 } = {}) {
  const trialHours = minutesToHours(trialMinutes);
  const inviteHours = minutesToHours(inviteMinutes);
  const totalHours = Math.round((trialHours + inviteHours) * 100) / 100;
  const share = Number(shareHours) > 0 ? Number(shareHours) : 0;
  return {
    trialHours,
    inviteHours,
    shareHours: share,
    totalHours,
    reaches12h: totalHours >= TRIAL_TARGET_HOURS,
    missingHours: Math.max(0, Math.round((TRIAL_TARGET_HOURS - totalHours) * 100) / 100),
    sources: {
      trial: trialHours > 0,
      invite: inviteHours > 0,
      share: share > 0,
    },
  };
}

/** Chenh lech invite time truoc/sau khi buff (phut + gio). */
function inviteTimeDelta(before, after) {
  const b = parseInviteTime(before);
  const a = parseInviteTime(after);
  const youGetMinutes = a.youGetMinutes - b.youGetMinutes;
  const myGetMinutes = a.myGetMinutes - b.myGetMinutes;
  // Giu dau am (neu mat gio) thay vi ep ve 0 nhu minutesToHours.
  const toHours = (m) => Math.round((m / 60) * 100) / 100;
  return {
    youGetMinutes,
    myGetMinutes,
    youGetHours: toHours(youGetMinutes),
    myGetHours: toHours(myGetMinutes),
  };
}

/** Doc invite time cua 1 account da login (headers Token/userId). */
async function readInviteTime(client, headers) {
  const res = await client.request('/api/configure/inviteNewTime', { headers });
  if (res.code !== 200) throw new Error(`inviteNewTime loi (${res.code}): ${res.msg || ''}`.trim());
  return { ...parseInviteTime(res.data), raw: res.data };
}

module.exports = {
  INVITE_MINUTES_PER_FRIEND,
  INVITE_MAX_FRIENDS_PER_DAY,
  INVITE_MAX_MINUTES_PER_DAY,
  SHARE_PRESET_HOURS,
  TRIAL_TARGET_HOURS,
  minutesToHours,
  parseInviteTime,
  inviteRewardMinutes,
  planBuffHours,
  inviteTimeDelta,
  readInviteTime,
};
