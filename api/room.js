'use strict';
const crypto = require('crypto');
const redis = require('./_redis');
const bank = require('./_bank');

const TTL = 21600;          // кімната живе 6 годин після останньої дії
const MAX_PLAYERS = 12;
const ONLINE_MS = 20000;    // гравець «онлайн», якщо опитував сервер за останні 20 с
const LEVELS = ['easy', 'fun', 'bold', 'love'];
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const rk = function (c) { return 'room:' + c; };
const sk = function (c) { return 'seen:' + c; };
const lk = function (c) { return 'lock:' + c; };

class HttpError extends Error {
  constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra || {}; }
}
const bad = function (msg, status, extra) { return new HttpError(status || 400, msg, extra); };

const newId = function () { return crypto.randomBytes(6).toString('hex'); };
function newCode() {
  const b = crypto.randomBytes(4);
  let s = '';
  for (let i = 0; i < 4; i++) s += ALPHA[b[i] % ALPHA.length];
  return s;
}
const cleanCode = function (c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4); };
const cleanName = function (n) { return String(n || '').replace(/\s+/g, ' ').trim().slice(0, 20); };
const G = function (g) { return g === 'f' ? 'f' : 'm'; };
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function parseSeen(flat) {
  const out = {};
  if (Array.isArray(flat)) for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = Number(flat[i + 1]);
  return out;
}
function onlineMap(st, seen) {
  const now = Date.now(), m = {};
  st.players.forEach(function (p) { m[p.id] = now - (seen[p.id] || 0) < ONLINE_MS; });
  return m;
}
function publicState(st) {
  return {
    code: st.code, v: st.v, level: st.level, mode: bank.modeOf(st), hostId: st.hostId, phase: st.phase,
    current: st.current, card: st.card, note: st.note,
    players: st.players.map(function (p) { return { id: p.id, name: p.name, g: p.g, score: p.score, turns: p.turns }; }),
  };
}
function send(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(body));
}

/* Блокування кімнати на час зміни стану, щоб два телефони не затерли один одного. */
const RELEASE = "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
async function withRoom(code, fn) {
  const token = newId();
  let got = false;
  for (let i = 0; i < 12 && !got; i++) {
    const r = await redis.cmd(['SET', lk(code), token, 'NX', 'PX', '4000']);
    if (r === 'OK') got = true; else await sleep(120);
  }
  if (!got) throw bad('Сервер зайнятий, спробуйте ще раз.', 503);
  try {
    const raw = await redis.cmd(['GET', rk(code)]);
    if (!raw) throw bad('Кімнату не знайдено.', 404, { gone: true });
    const st = JSON.parse(raw);
    const result = (await fn(st)) || {};
    if (result.del) {
      await redis.pipe([['DEL', rk(code)], ['DEL', sk(code)]]);
      return { st: st, result: result, deleted: true };
    }
    if (!result.noop) {
      st.v += 1;
      await redis.pipe([['SET', rk(code), JSON.stringify(st), 'EX', String(TTL)], ['EXPIRE', sk(code), String(TTL)]]);
    }
    return { st: st, result: result };
  } finally {
    try { await redis.cmd(['EVAL', RELEASE, '1', lk(code), token]); } catch (e) { /* блокування саме спливе */ }
  }
}

function removePlayer(st, id) {
  const i = st.players.findIndex(function (p) { return p.id === id; });
  if (i === -1) return;
  st.players.splice(i, 1);
  if (st.hostId === id) st.hostId = st.players.length ? st.players[0].id : null;
  if (st.last === id) st.last = null;
  if (st.current === id) {
    st.current = null; st.card = null;
    if (st.phase === 'choose' || st.phase === 'card') st.phase = 'turn';
  }
  if (st.players.length < 2 && st.phase !== 'lobby') {
    st.phase = 'lobby'; st.current = null; st.card = null;
  }
}
const needHost = function (st, me) { if (st.hostId !== me.id) throw bad('Це може зробити лише ведучий.', 403); };

const handlers = {
  join: function (st, b) {
    const name = cleanName(b.name);
    if (!name) throw bad('Введіть ім’я.');
    if (st.players.length >= MAX_PLAYERS) throw bad('У кімнаті вже ' + MAX_PLAYERS + ' гравців.');
    if (st.players.some(function (p) { return p.name.toLowerCase() === name.toLowerCase(); })) {
      throw bad('Гравець із таким іменем уже є. Додайте літеру або прізвисько.');
    }
    const min = st.players.length ? Math.min.apply(null, st.players.map(function (p) { return p.turns; })) : 0;
    const p = { id: newId(), name: name, g: G(b.g), score: 0, turns: min };
    st.players.push(p);
    return { extra: { pid: p.id } };
  },
  setLevel: function (st, b, me) {
    needHost(st, me);
    if (LEVELS.indexOf(b.level) === -1) throw bad('Невідомий рівень.');
    st.level = b.level;
  },
  setMode: function (st, b, me) {
    needHost(st, me);
    if (bank.MODES.indexOf(b.mode) === -1) throw bad('Невідомий режим.');
    st.mode = b.mode;
  },
  setGender: function (st, b, me) { me.g = G(b.g); },
  start: function (st, b, me) {
    needHost(st, me);
    if (st.players.length < 2) throw bad('Потрібно щонайменше двоє гравців.');
    st.players.forEach(function (p) { p.score = 0; p.turns = 0; });
    st.phase = 'turn'; st.current = null; st.last = null; st.card = null; st.note = ''; st.used = {};
  },
  spin: function (st, b, me, seen) {
    if (st.phase !== 'turn') return { noop: true };
    const now = Date.now();
    const online = st.players.filter(function (p) { return now - (seen[p.id] || 0) < ONLINE_MS; });
    const pool0 = online.length ? online : st.players;
    let min = Infinity;
    pool0.forEach(function (p) { if (p.turns < min) min = p.turns; });
    let pool = pool0.filter(function (p) { return p.turns === min && p.id !== st.last; });
    if (!pool.length) pool = pool0.filter(function (p) { return p.id !== st.last; });
    if (!pool.length) pool = pool0;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    st.current = pick.id; st.last = pick.id; st.phase = 'choose'; st.card = null; st.note = '';
  },
  choose: function (st, b, me) {
    if (st.phase !== 'choose') return { noop: true };
    if (st.current !== me.id) throw bad('Зараз не ваша черга.', 403);
    if (b.kind !== 'truth' && b.kind !== 'dare') throw bad('Оберіть правду або дію.');
    const others = st.players.filter(function (p) { return p.id !== me.id; });
    const oth = others[Math.floor(Math.random() * others.length)];
    st.card = { kind: b.kind, text: bank.make(st, b.kind, me, oth) };
    st.phase = 'card';
  },
  verdict: function (st, b) {
    if (st.phase !== 'card') return { noop: true };
    const cur = st.players.find(function (p) { return p.id === st.current; });
    const delta = b.result === 'done' ? 1 : -1;
    if (cur) {
      cur.score += delta; cur.turns += 1;
      st.note = cur.name + (delta > 0 ? ': +1 бал' : ': −1 бал');
    }
    st.phase = 'turn'; st.card = null;
  },
  kick: function (st, b, me) {
    needHost(st, me);
    if (b.target === me.id) throw bad('Себе вилучити не можна. Натисніть «Вийти».');
    removePlayer(st, String(b.target || ''));
  },
  leave: function (st, b, me) {
    removePlayer(st, me.id);
    if (!st.players.length) return { del: true };
  },
  reset: function (st, b, me) {
    needHost(st, me);
    st.players.forEach(function (p) { p.score = 0; p.turns = 0; });
    st.phase = 'turn'; st.current = null; st.last = null; st.card = null; st.note = ''; st.used = {};
  },
  lobby: function (st, b, me) {
    needHost(st, me);
    st.phase = 'lobby'; st.current = null; st.card = null; st.note = '';
  },
};

async function create(b, res) {
  const name = cleanName(b.name);
  if (!name) throw bad('Введіть ім’я.');
  const pid = newId();
  for (let i = 0; i < 8; i++) {
    const code = newCode();
    const st = {
      code: code, v: 1, level: LEVELS.indexOf(b.level) !== -1 ? b.level : 'easy', mode: 'school', hostId: pid,
      phase: 'lobby', current: null, last: null, card: null, note: '', used: {},
      players: [{ id: pid, name: name, g: G(b.g), score: 0, turns: 0 }],
    };
    const r = await redis.cmd(['SET', rk(code), JSON.stringify(st), 'NX', 'EX', String(TTL)]);
    if (r === 'OK') return send(res, 200, { code: code, pid: pid, state: publicState(st) });
  }
  throw bad('Не вдалося створити кімнату. Спробуйте ще раз.', 503);
}

async function act(req, res) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(b.action || '');
  if (action === 'create') return create(b, res);
  if (!Object.prototype.hasOwnProperty.call(handlers, action)) throw bad('Невідома дія.');
  const code = cleanCode(b.code);
  if (code.length !== 4) throw bad('Невірний код кімнати.');
  const pid = String(b.pid || '');
  const seen = action === 'spin' ? parseSeen(await redis.cmd(['HGETALL', sk(code)])) : {};
  const out = await withRoom(code, async function (st) {
    let me = null;
    if (action !== 'join') {
      me = st.players.find(function (p) { return p.id === pid; });
      if (!me) throw bad('Вас немає в цій кімнаті.', 403, { gone: true });
    }
    return handlers[action](st, b, me, seen);
  });
  if (out.deleted) return send(res, 200, { gone: true });
  const body = { state: publicState(out.st) };
  if (out.result.extra) Object.assign(body, out.result.extra);
  return send(res, 200, body);
}

async function poll(req, res) {
  const code = cleanCode(req.query.code);
  const pid = String(req.query.pid || '');
  const v = Number(req.query.v);
  if (code.length !== 4 || !/^[a-f0-9]{12}$/.test(pid)) throw bad('Невірний запит.');
  const r = await redis.pipe([['GET', rk(code)], ['HSET', sk(code), pid, String(Date.now())], ['HGETALL', sk(code)]]);
  if (!r[0]) throw bad('Кімнату не знайдено.', 404, { gone: true });
  const st = JSON.parse(r[0]);
  if (!st.players.some(function (p) { return p.id === pid; })) return send(res, 200, { gone: true });
  const online = onlineMap(st, parseSeen(r[2]));
  if (st.v === v) return send(res, 200, { unchanged: true, online: online });
  return send(res, 200, { state: publicState(st), online: online });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!redis.configured()) {
      return send(res, 500, { error: 'Не підключено базу Upstash Redis. Див. README.' });
    }
    if (req.method === 'GET') return await poll(req, res);
    if (req.method === 'POST') return await act(req, res);
    return send(res, 405, { error: 'Метод не підтримується.' });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, Object.assign({ error: e.message }, e.extra));
    console.error(e);
    return send(res, 500, { error: 'Помилка сервера. Спробуйте ще раз.' });
  }
};
