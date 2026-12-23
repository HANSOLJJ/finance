// 자동 저장(sync.js) 테스트 — 저장 중 편집, 오래된 탭, 응답 유실에서 데이터를 잃지 않는지 확인한다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadApp } from './app-context.js';

// 리비전 검사를 하는 가짜 서버. onPut 으로 응답 직전에 끼어들거나 응답을 유실시킬 수 있다.
function fakeServer(initial) {
  const srv = { json: JSON.stringify(initial), rev: 100, puts: 0, onPut: null };
  const reply = (status, text = '', rev = null) => ({
    ok: status === 200,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
    headers: { get: () => (rev === null ? null : String(rev)) },
  });
  srv.save = (json) => {
    srv.json = json;
    srv.rev++;
  };
  srv.fetch = async (url, opts = {}) => {
    if (opts.method !== 'PUT') return reply(200, srv.json, srv.rev);
    srv.puts++;
    if (Number(opts.headers['X-Portfolio-Rev']) !== srv.rev) return reply(409);
    srv.save(opts.body);
    await srv.onPut?.();
    return reply(200, JSON.stringify({ ok: true, rev: srv.rev }));
  };
  srv.edit = (fn) => {
    const s = JSON.parse(srv.json);
    fn(s);
    srv.save(JSON.stringify({ ...s, savedBy: 'other-device' }));
  };
  srv.saved = () => JSON.parse(srv.json);
  return srv;
}

// 저장본을 읽어 부트를 마친 상태의 탭 하나.
async function openTab(srv) {
  const calls = { render: 0, toast: 0 };
  const app = loadApp({
    fetch: srv.fetch,
    overrides: {
      render: () => calls.render++,
      toast: () => calls.toast++,
      updateFxBadge() {},
    },
  });
  await app.run(`(async () => {
    const latest = await fetchServerState();
    state = latest.state;
    syncEnabled = true;
    markSynced(latest.rev);
  })()`);
  return { ...app, calls };
}

const START = { holdings: [{ id: 'h1', category: '현금', price: '100' }] };
const priceOf = (s) => s.holdings[0].price;

test('수정이 없으면 저장 요청을 보내지 않는다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  await tab.run('saveState(); flushServerSave()');
  assert.equal(srv.puts, 0);
});

test('업로드 응답을 기다리는 동안 바뀐 내용은 다음 저장에 올라간다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.onPut = () => {
    srv.onPut = null;
    tab.run("state.holdings[0].price = '300'");
  };
  await tab.run("state.holdings[0].price = '200'; flushServerSave()");
  assert.equal(priceOf(srv.saved()), '200');
  assert.equal(tab.run('hasUnsavedData()'), true);
  await tab.run('flushServerSave()');
  assert.equal(priceOf(srv.saved()), '300');
  assert.equal(tab.run('hasUnsavedData()'), false);
});

test('동시에 두 번 플러시해도 스스로 충돌하지 않는다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  await tab.run(
    "state.holdings[0].price = '200'; flushServerSave(); flushServerSave()",
  );
  assert.equal(srv.puts, 1);
  assert.equal(tab.run('_syncState'), 'saved');
});

test('오래된 탭이 화면만 바꾸면 최신본을 받고 덮어쓰지 않는다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.edit((s) => (s.holdings[0].price = '999'));
  await tab.run("state.activeTab = 'history'; flushServerSave()");
  assert.equal(priceOf(srv.saved()), '999');
  assert.equal(priceOf(tab.get('state')), '999');
  assert.equal(tab.run('state.activeTab'), 'history');
  assert.equal(tab.run('syncEnabled'), true);
  assert.equal(tab.calls.toast, 1);
});

test('양쪽에서 데이터를 수정했으면 저장을 잠그고 둘 다 남긴다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.edit((s) => (s.holdings[0].price = '999'));
  await tab.run("state.holdings[0].price = '200'; flushServerSave()");
  assert.equal(priceOf(srv.saved()), '999');
  assert.equal(priceOf(tab.get('state')), '200');
  assert.equal(tab.run('syncEnabled'), false);
  assert.equal(tab.run('_syncState'), 'conflict');
});

test('다른 기기가 화면 상태만 저장했으면 내 수정이 그대로 올라간다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.edit((s) => (s.activeTab = 'settings'));
  await tab.run("state.holdings[0].price = '200'; flushServerSave()");
  assert.equal(tab.run('syncEnabled'), true);
  await tab.run('flushServerSave()');
  assert.equal(priceOf(srv.saved()), '200');
});

test('저장은 됐는데 응답이 유실되면 다음 저장에서 이어 간다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.onPut = () => {
    srv.onPut = null;
    throw new Error('network lost');
  };
  await tab.run("state.holdings[0].price = '200'; flushServerSave()");
  assert.equal(tab.run('_syncState'), 'error');
  await tab.run("state.holdings[0].price = '300'; flushServerSave()");
  assert.equal(tab.run('syncEnabled'), true);
  await tab.run('flushServerSave()');
  assert.equal(priceOf(srv.saved()), '300');
});

test('화면으로 돌아오면 다른 기기의 새 저장본을 받는다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.edit((s) => (s.holdings[0].price = '999'));
  tab.emit('visibilitychange');
  tab.emit('focus');
  await tab.run('_syncChain');
  assert.equal(priceOf(tab.get('state')), '999');
  assert.equal(tab.calls.render, 1);
});

test('저장 안 된 수정이 있으면 화면 복귀 때 덮어쓰지 않고, 닫을 때 확인을 띄운다', async () => {
  const srv = fakeServer(START);
  const tab = await openTab(srv);
  srv.edit((s) => (s.holdings[0].price = '999'));
  tab.run("state.holdings[0].price = '200'");
  tab.emit('focus');
  await tab.run('_syncChain');
  assert.equal(priceOf(tab.get('state')), '200');

  let prevented = false;
  tab.emit('beforeunload', { preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  await tab.run('_syncChain');
});
