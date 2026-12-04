'use strict';
// Мінімальний клієнт Upstash Redis через REST (без залежностей).
function cfg() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  return { url, token };
}
function configured() { const c = cfg(); return !!(c.url && c.token); }

async function call(path, body) {
  const { url, token } = cfg();
  const r = await fetch(url + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Redis: ' + (j && j.error ? j.error : r.status));
  return j;
}
async function cmd(args) {
  const j = await call('', args);
  if (j.error) throw new Error('Redis: ' + j.error);
  return j.result;
}
async function pipe(cmds) {
  const arr = await call('/pipeline', cmds);
  return arr.map(function (x) {
    if (x.error) throw new Error('Redis: ' + x.error);
    return x.result;
  });
}
module.exports = { cmd, pipe, configured };
