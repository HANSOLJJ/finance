// 시세·지표 수집(fetch.js)과 스냅샷(data-io.js) 테스트 — 외부 응답이 비정상일 때 잘못된 값을 저장하지 않는지 확인한다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadApp } from './app-context.js';

const json = (body, ok = true) => ({
  ok,
  status: ok ? 200 : 500,
  json: async () => body,
  text: async () => JSON.stringify(body),
});
const chart = (meta) => ({ chart: { result: [{ meta }] } });

// routes: [주소에 포함된 문자열, 응답 본문 | 함수] 목록. 어디에도 걸리지 않으면 통신 실패로 처리한다.
function appWith(routes, extra = {}) {
  const calls = [];
  const el = () => ({
    classList: { add() {}, remove() {}, toggle() {} },
    textContent: '',
  });
  const app = loadApp({
    fetch: async (url) => {
      const target = decodeURIComponent(url);
      calls.push(target);
      const hit = routes.find(([part]) => target.includes(part));
      if (!hit) throw new Error('network down');
      return json(typeof hit[1] === 'function' ? hit[1](target) : hit[1]);
    },
    overrides: { render() {}, toast() {}, ...extra },
  });
  const els = {};
  app.ctx.document.getElementById = (id) => (els[id] ??= el());
  app.ctx.setTimeout = (fn) => setTimeout(fn, 0);
  return { ...app, calls, els };
}
const setHoldings = (app, list) => {
  app.run('state = defaultState()');
  app.set('state.holdings', list);
};
const stock = (category, extra) => ({
  id: 's',
  category,
  ticker: 'X',
  quantity: '1',
  price: '100',
  priceUSD: '10',
  exposure: '원화',
  source: '',
  ...extra,
});

test('자체 프록시가 실패해도 공개 프록시로 나가지 않는다', async () => {
  const app = appWith([]);
  await assert.rejects(app.run("fetchViaProxy('https://example.com/a')"));
  assert.equal(app.calls.length, 1);
  assert.ok(app.calls[0].startsWith('/api/proxy?url='));
});

test('통화가 카테고리와 다르거나 값이 비정상이면 시세를 저장하지 않는다', async () => {
  for (const [category, meta] of [
    ['국내주식', { regularMarketPrice: 150, currency: 'USD' }],
    ['해외주식', { regularMarketPrice: 5000, currency: 'JPY' }],
    ['국내주식', { regularMarketPrice: 'N/A', currency: 'KRW' }],
    ['국내주식', { regularMarketPrice: -1, currency: 'KRW' }],
  ]) {
    const app = appWith([['finance.yahoo.com', chart(meta)]]);
    setHoldings(app, [stock(category)]);
    const r = await app.run("fetchStockPrice('s')");
    assert.equal(r.ok, false);
    assert.equal(app.run('state.holdings[0].price'), '100');
    assert.equal(app.run('state.holdings[0].priceUSD'), '10');
  }
  const app = appWith([
    [
      'finance.yahoo.com',
      chart({ regularMarketPrice: 71000, currency: 'KRW' }),
    ],
  ]);
  setHoldings(app, [stock('국내주식')]);
  await app.run("fetchStockPrice('s')");
  assert.equal(app.run('state.holdings[0].price'), '71000');
});

test('CPI 는 재작년부터 받아 최신 발표치가 작년이어도 전년 대비를 계산한다', async () => {
  const app = appWith([
    [
      'api.bls.gov',
      {
        status: 'REQUEST_SUCCEEDED',
        Results: {
          series: [
            {
              data: [
                { year: '2026', period: 'M12', value: '-' },
                { year: '2026', period: 'M11', value: '330' },
                { year: '2025', period: 'M11', value: '320' },
              ],
            },
          ],
        },
      },
    ],
  ]);
  const cpi = await app.run('fetchUSCPI()');
  assert.equal(cpi.label, '2026-11');
  assert.ok(Math.abs(cpi.yoyPct - (330 / 320 - 1)) < 1e-9);
  const year = new Date().getFullYear();
  assert.ok(app.calls[0].includes(`startyear=${year - 2}`));
});

test('벤치마크 응답이 비면 null 을 저장하지 않고, 예전에 저장된 null 은 다시 채운다', async () => {
  const history = [{ id: 'a', date: '2026-12-01', total: 1, spx: null }];
  const empty = appWith([['finance.yahoo.com', chart({})]]);
  empty.run('state = defaultState()');
  empty.set('state.history', history);
  await empty.run('applyBenchmarksToHistory()');
  assert.equal(empty.run('state.history[0].ndx'), undefined);

  const ok = appWith([
    [
      'finance.yahoo.com',
      {
        chart: {
          result: [
            {
              timestamp: [Date.parse('2026-11-30T12:00:00Z') / 1000],
              indicators: { quote: [{ close: [6000] }] },
            },
          ],
        },
      },
    ],
  ]);
  ok.run('state = defaultState()');
  ok.set('state.history', history);
  await ok.run('applyBenchmarksToHistory()');
  assert.equal(ok.run('state.history[0].spx'), 6000);
  assert.equal(ok.run('state.history[0].ndx'), 6000);
});

test('시세를 하나도 못 받으면 오늘 스냅샷을 찍지 않는다', async () => {
  let snaps = 0;
  const app = appWith([], { snapshot: () => snaps++ });
  setHoldings(app, [stock('국내주식')]);
  await app.run('refreshAllPrices()');
  assert.equal(snaps, 0);
  assert.equal(app.els.refreshAllBtn.disabled, false);
});

test('같은 날 다시 찍은 스냅샷은 메모와 id 를 이어받고, 통신 중 수정한 값을 반영한다', async () => {
  const app = appWith([]);
  setHoldings(app, [stock('현금', { price: '100' })]);
  await app.run('snapshot()');
  const id = app.run('state.history[0].id');
  app.run("state.history[0].memo = '리밸런싱'");
  const pending = app.run('snapshot()');
  app.run("state.holdings[0].price = '500'");
  await pending;
  assert.equal(app.run('state.history.length'), 1);
  assert.equal(app.run('state.history[0].memo'), '리밸런싱');
  assert.equal(app.run('state.history[0].id'), id);
  assert.equal(app.run('state.history[0].total'), 500);
});
