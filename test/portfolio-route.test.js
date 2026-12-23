// /api/portfolio 저장·조회와 리비전 충돌 검사 테스트 (실제 SQLite 파일 사용)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { openDb } from '../server/lib/db.js';
import portfolioRoutes from '../server/routes/portfolio.js';

let dir, db, server, url;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-test-'));
  db = openDb(path.join(dir, 'test.db'), crypto.randomBytes(32));
  const app = express();
  app.use(express.text({ type: () => true, limit: '5mb' }));
  app.use('/api/portfolio', portfolioRoutes(db));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/api/portfolio`;
});
after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true });
});

// 테스트마다 다른 사용자로 접속해 서로의 저장본에 영향을 주지 않게 한다.
let n = 0;
beforeEach(() => {
  process.env.DEV_EMAIL = `user${++n}@example.com`;
});

const body = (name) => JSON.stringify({ holdings: [{ name }] });
const put = (json, rev) =>
  fetch(url, {
    method: 'PUT',
    body: json,
    headers: rev === undefined ? {} : { 'X-Portfolio-Rev': String(rev) },
  });

test('저장본이 없으면 404, 리비전 0 으로 첫 저장이 된다', async () => {
  assert.equal((await fetch(url)).status, 404);
  const res = await put(body('a'), 0);
  assert.equal(res.status, 200);
  const { rev } = await res.json();
  const got = await fetch(url);
  assert.equal(got.headers.get('X-Portfolio-Rev'), String(rev));
  assert.equal(await got.text(), body('a'));
});

test('응답으로 받은 리비전을 이어 쓰면 연속 저장이 된다', async () => {
  let rev = 0;
  for (const name of ['a', 'b', 'c']) {
    const res = await put(body(name), rev);
    assert.equal(res.status, 200);
    const next = (await res.json()).rev;
    assert.ok(next > rev);
    rev = next;
  }
});

test('뒤처진 리비전은 409 로 거부되고 저장본은 그대로다', async () => {
  const { rev } = await (await put(body('a'), 0)).json();
  await put(body('phone'), rev);
  assert.equal((await put(body('stale tab'), rev)).status, 409);
  assert.equal((await put(body('no header'))).status, 409);
  assert.equal((await put(body('bad header'), 'abc')).status, 409);
  assert.equal(await (await fetch(url)).text(), body('phone'));
});

test('리비전 * 는 검사 없이 덮어쓴다', async () => {
  await put(body('a'), 0);
  assert.equal((await put(body('forced'), '*')).status, 200);
  assert.equal(await (await fetch(url)).text(), body('forced'));
});

test('날짜 버전에는 리비전 헤더가 없다', async () => {
  const { version } = await (await put(body('a'), 0)).json();
  const res = await fetch(`${url}?version=${version}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Portfolio-Rev'), null);
});

test('holdings 배열이 없는 본문은 400', async () => {
  assert.equal((await put('{}', 0)).status, 400);
  assert.equal((await put('not json', 0)).status, 400);
});
