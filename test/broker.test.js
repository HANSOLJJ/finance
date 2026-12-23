// 증권사 동기화 diff(broker.js) 테스트 — 행의 소유권 규칙(남의 행·수동 행·실패한 소스를 건드리지 않음)을 확인한다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadApp } from './app-context.js';

const source = (id, category, holdings = [], extra = {}) => ({
  id,
  label: id,
  category,
  cashCategory: category,
  ok: true,
  holdings: holdings.map(([symbol, quantity]) => ({
    symbol,
    name: symbol,
    quantity,
    avgPrice: 100000,
    price: 100000,
    currency: 'KRW',
  })),
  cash: null,
  ...extra,
});
const failed = (id) => ({ ...source(id, ''), ok: false, error: '장애' });
const krw = (amount) => ({ cash: { amount, currency: 'KRW' } });

// rows 를 보유 목록으로 두고 sources 를 동기화한 뒤 diff 건수와 적용 결과를 돌려준다.
function sync(rows, sources) {
  const app = loadApp({ overrides: { render() {}, toast() {} } });
  app.set('globalThis.input', { rows, sources });
  app.run(`
    state = defaultState();
    state.holdings = input.rows.map((r) => newHolding(r.category, r));
    var diff = computeBrokerDiff(state.holdings, input.sources);
    applyBrokerDiff(diff);
  `);
  return {
    counts: app.get(`({
      updates: diff.updates.filter((u) => u.changes.length).length,
      adds: diff.adds.length,
      removes: diff.removes.length,
      cash: diff.cashChanges.length,
    })`),
    rows: app.get('state.holdings'),
  };
}
const byId = (r, id) => r.rows.find((h) => h.id === id);

test('같은 종목이라도 다른 계좌가 소유한 행은 가져가지 않는다', () => {
  const r = sync(
    [
      {
        id: 'a',
        category: '국내주식',
        symbol: '005930',
        quantity: '5',
        source: 'c1:kr',
      },
    ],
    [source('c2:kr', '국내주식', [['005930', 3]]), failed('c1:kr')],
  );
  assert.equal(r.counts.adds, 1);
  assert.equal(byId(r, 'a').quantity, '5');
  assert.equal(byId(r, 'a').source, 'c1:kr');
});

test('연결이 통째로 실패하면 그 연결의 행은 주인 없는 행으로 보지 않는다', () => {
  const rows = [
    {
      id: 'a',
      category: '국내주식',
      symbol: '005930',
      quantity: '5',
      source: 'c1:kr',
    },
    {
      id: 'cash',
      category: '국내주식',
      quantity: '1',
      price: '70000',
      source: 'c1:kr:cash',
    },
  ];
  const r = sync(rows, [
    failed('c1:?'),
    source('c2:kr', '국내주식', [['005930', 3]], krw(50000)),
  ]);
  assert.deepEqual(r.counts, { updates: 0, adds: 1, removes: 0, cash: 1 });
  assert.equal(byId(r, 'a').quantity, '5');
  assert.equal(byId(r, 'cash').price, '70000');
});

test('수동 행과 삭제된 연결의 행은 이어받아 중복을 만들지 않는다', () => {
  const r = sync(
    [
      {
        id: 'm',
        category: '국내주식',
        ticker: '005930.KS',
        quantity: '5',
        memo: '유지',
      },
      {
        id: 'o',
        category: '국내주식',
        symbol: '000660',
        quantity: '2',
        source: 'old:kr',
      },
      {
        id: 'cash',
        category: '국내주식',
        quantity: '1',
        price: '70000',
        source: 'old:kr:cash',
      },
    ],
    [
      source(
        'new:kr',
        '국내주식',
        [
          ['005930', 6],
          ['000660', 2],
        ],
        krw(90000),
      ),
    ],
  );
  assert.equal(r.rows.length, 3);
  assert.equal(byId(r, 'm').quantity, '6');
  assert.equal(byId(r, 'm').memo, '유지');
  assert.equal(byId(r, 'o').source, 'new:kr');
  assert.equal(byId(r, 'cash').price, '90000');
  assert.equal(byId(r, 'cash').source, 'new:kr:cash');
});

test('계좌의 카테고리를 바꾸면 행과 예수금이 새 카테고리로 옮겨진다', () => {
  const r = sync(
    [
      {
        id: 'a',
        category: '연금저축펀드',
        symbol: '360750',
        quantity: '5',
        exposure: '달러(노출)',
        source: 'c1:01',
      },
      {
        id: 'cash',
        category: '연금저축펀드',
        quantity: '1',
        price: '50000',
        assetType: '현금',
        source: 'c1:01:cash',
      },
    ],
    [source('c1:01', 'ISA', [['360750', 5]], krw(50000))],
  );
  assert.deepEqual(r.counts, { updates: 1, adds: 0, removes: 0, cash: 1 });
  assert.equal(byId(r, 'a').category, 'ISA');
  assert.equal(byId(r, 'a').exposure, '달러(노출)');
  assert.equal(byId(r, 'cash').category, 'ISA');
  assert.equal(byId(r, 'cash').assetType, '현금');
});

test('삭제는 그 소스가 만든 행에만 하고, 실패한 소스는 건너뛴다', () => {
  const rows = [
    {
      id: 'mine',
      category: '국내주식',
      symbol: '005930',
      quantity: '5',
      source: 'c1:kr',
    },
    { id: 'manual', category: '국내주식', symbol: '000660', quantity: '2' },
  ];
  const sold = sync(rows, [source('c1:kr', '국내주식')]);
  assert.deepEqual(
    sold.rows.map((h) => h.id),
    ['manual'],
  );
  const down = sync(rows, [failed('c1:kr')]);
  assert.equal(down.rows.length, 2);
});
