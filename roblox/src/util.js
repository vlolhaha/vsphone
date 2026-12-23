'use strict';

const crypto = require('crypto');

function sleep(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, n));
}

function randInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function pick(arr) {
  if (!Array.isArray(arr) || !arr.length) return null;
  return arr[Math.floor(Math.random() * arr.length)];
}

const ADJECTIVES = [
  'Amber', 'Ashen', 'Azure', 'Bitter', 'Bright', 'Calm', 'Cobalt', 'Crimson',
  'Distant', 'Dusk', 'Ember', 'Faded', 'Fierce', 'Frost', 'Gilded', 'Hollow',
  'Ivory', 'Jade', 'Lone', 'Lucid', 'Misty', 'Noble', 'Obsidian', 'Pale',
  'Quiet', 'Rapid', 'Rust', 'Shadow', 'Silver', 'Solar', 'Still', 'Storm',
  'Sullen', 'Swift', 'Velvet', 'Verdant', 'Wandering', 'Wild', 'Winter', 'Wraith',
];

const NOUNS = [
  'Badger', 'Brook', 'Canyon', 'Comet', 'Crow', 'Dawn', 'Dove', 'Falcon',
  'Fern', 'Finch', 'Flame', 'Forest', 'Fox', 'Glacier', 'Harbor', 'Hawk',
  'Heron', 'Lake', 'Lantern', 'Lynx', 'Maple', 'Meteor', 'Otter', 'Owl',
  'Pine', 'Raven', 'Ridge', 'River', 'Rook', 'Sparrow', 'Spruce', 'Stone',
  'Thistle', 'Tiger', 'Vale', 'Willow', 'Wolf', 'Wren',
];

function randomUsername() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = pick(ADJECTIVES) + pick(NOUNS) + String(randInt(1000, 99999));
    if (name.length >= 3 && name.length <= 20) return name;
  }
  return 'User' + crypto.randomBytes(6).toString('hex').slice(0, 12);
}

function randomPassword(length = 16) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*';
  const all = upper + lower + digits + symbols;
  const chars = [
    upper[randInt(0, upper.length - 1)],
    lower[randInt(0, lower.length - 1)],
    digits[randInt(0, digits.length - 1)],
    symbols[randInt(0, symbols.length - 1)],
  ];
  while (chars.length < length) chars.push(all[randInt(0, all.length - 1)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randInt(0, i);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

function unescapeHtml(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

function parseProxy(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || /^socks5/i.test(s)) return s;
  const parts = s.split(':');
  if (parts.length >= 4) {
    const user = encodeURIComponent(parts[2]);
    const pass = encodeURIComponent(parts.slice(3).join(':'));
    return `http://${user}:${pass}@${parts[0]}:${parts[1]}`;
  }
  if (parts.length >= 2) return `http://${parts[0]}:${parts[1]}`;
  return `http://${s}`;
}

function parseListEnv(value) {
  return String(value || '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      flags._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = (eq === -1 ? token.slice(2) : token.slice(2, eq)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (eq !== -1) {
      flags[key] = token.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function log(...args) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}]`, ...args);
}

function parseAccountLine(line) {
  const parts = String(line).split('|');
  if (parts.length < 3) return null;
  return {
    username: parts[0],
    password: parts[1],
    cookies: parts.slice(2).join('|'),
  };
}

function serializeAccount(acc) {
  return [acc.username, acc.password, acc.cookies || ''].join('|');
}

module.exports = {
  sleep,
  randInt,
  pick,
  randomUsername,
  randomPassword,
  unescapeHtml,
  parseProxy,
  parseListEnv,
  parseFlags,
  log,
  parseAccountLine,
  serializeAccount,
};
