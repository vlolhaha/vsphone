'use strict';

/** Test provider mail tu host (Cloudflare Email Worker) + parse ma 6 so. */

const assert = require('assert');
const { pickCode, mailText, decodeQuotedPrintable, CloudflareMailbox } = require('../src/mailbox');

function ok(name, fn) {
  fn();
  console.log('OK ', name);
}

// Raw MIME giong mail that cua VSPhone: header chua "otp-token:otp-token; t=<10 so>"
// tung lam pickCode doc nham timestamp thay vi ma trong body.
const RAW = [
  'Received: from out34-32.sg.b.dm.aliyun.com (8.219.34.32)',
  'DKIM-Signature: v=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net;',
  '\th=Subject:To:From:Date:otp-token:otp-token; t=1797645728; x=1798250528;',
  '\tb=MEV5evEwHWEecrobdNDn7AWVtCgWNJH2OTr6+7qy7zXiHvQ4ivqCLovA7mC85HD1zuqvUPZmy',
  'Subject: VSPhone platform',
  'To: test@hquaml.de5.net',
  '',
  '------=_Part_3938_1409351606.1797645727202',
  'Content-Type: text/html; charset=UTF-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '<html><body><h2>[VSPhone] Login Verification Code</h2>',
  '<p>Your verification code is:</p><div>970813</div>',
  '<p>This code is valid for 5 minutes.</p></body></html>',
].join('\r\n');

ok('pickCode bo qua timestamp trong header otp-token', () => {
  assert.strictEqual(pickCode(mailText(RAW)), '970813');
});

ok('pickCode chi nhan 6 so dung rieng', () => {
  assert.strictEqual(pickCode('otp-token:otp-token; t=1797645728'), null);
  assert.strictEqual(pickCode('order 1234567 ma 654321'), '654321');
});

ok('mailText decode quoted-printable + html', () => {
  const text = mailText('Subject: x\r\n\r\ncode=3D 123456 v=\r\n=C3=A0');
  assert.ok(text.includes('123456'));
});

ok('decodeQuotedPrintable giai =XX', () => {
  assert.strictEqual(decodeQuotedPrintable('a=3Db=0A'), 'a=b\n');
});

ok('CloudflareMailbox nhan domain cau hinh', () => {
  const mb = new CloudflareMailbox({ domain: 'hquaml.de5.net', log: () => {} });
  assert.strictEqual(mb.address, null);
  assert.strictEqual(mb.domain, 'hquaml.de5.net');
});
