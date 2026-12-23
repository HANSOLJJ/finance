// 금액 계산(calc.js) 테스트 — 부채·통화·세금·수익률처럼 화면 숫자의 바탕이 되는 함수를 확인한다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadApp } from './app-context.js';

function app(rows = [], extra = {}) {
  const a = loadApp({ overrides: { render() {}, toast() {} } });
  a.set('globalThis.input', { rows, extra });
  a.run(`
    state = Object.assign(defaultState(), { usdKrwRate: 1000 }, input.extra);
    state.holdings = input.rows.map((r) => newHolding(r.category, r));
  `);
  return a;
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test('입력 문자열을 숫자로 읽고 콤마 형식으로 되돌린다', () => {
  const a = app();
  assert.equal(a.run("num(' 1,234.5 ')"), 1234.5);
  assert.equal(a.run("num('abc')"), 0);
  assert.equal(a.run("fmtNumInput('1234567.')"), '1,234,567.');
  assert.equal(a.run("fmtNumInput('-1234.50')"), '-1,234.50');
});

test('부채는 자산 합계에서 빠지고 세 축의 합이 총자산과 같다', () => {
  const a = app([
    { category: '현금', price: '100' },
    { category: '현금', price: '2', exposure: '달러(노출)' },
    { category: '해외주식', quantity: '3', priceUSD: '10' },
    { category: '금', quantity: '2', price: '50' },
    { category: '부채', price: '700' },
  ]);
  assert.equal(a.run('grandTotal()'), 100 + 2000 + 30000 + 100);
  assert.equal(a.run('debtTotal()'), 700);
  assert.equal(a.run('verifyTotals().ok'), true);
});

test('양도세는 손익을 합친 뒤 공제하고, 표시용 공제액은 이익을 넘지 않는다', () => {
  const us = (qty, priceUSD, avgPriceUSD) => ({
    category: '해외주식',
    quantity: String(qty),
    priceUSD: String(priceUSD),
    avgPriceUSD: String(avgPriceUSD),
  });
  const tax = (rows) => app(rows).get('computeTaxByCategory()[0]');
  // 이익 500만 − 손실 100만 = 400만, 공제 250만 → 과표 150만
  const gain = tax([us(100, 100, 50), us(100, 10, 20)]);
  assert.equal(gain.taxableBase, 1_500_000);
  near(gain.tax, 330_000);
  assert.equal(gain.deduction, 2_500_000);
  assert.equal(tax([us(10, 110, 100)]).deduction, 100_000);
  assert.equal(tax([us(10, 90, 100)]).deduction, 0);
});

test('TWR 은 입출금 효과를 빼고, MDD 는 고점 대비 낙폭을 잡는다', () => {
  const a = app([], {
    history: [
      { id: 'a', date: '2026-01-01', total: 1000, totalUSD: 100 },
      { id: 'b', date: '2026-02-01', total: 1500, totalUSD: 150 },
      { id: 'c', date: '2026-03-01', total: 1200, totalUSD: 120 },
    ],
    cashflows: [{ id: 'f', date: '2026-01-15', amount: 500, memo: '' }],
  });
  const twr = a.get('computeTWRSeries()');
  near(twr[1].r, 0);
  near(twr[2].cum, -0.2);
  near(a.run('computeRiskStats().mdd'), 0.2);
});

test('트리맵은 입력 경로가 달라도 같은 종목을 한 타일로 합친다', () => {
  const row = (name, ticker, symbol, _atype = '주식') => ({
    ...{ id: name, name, _name: name, ticker, symbol, _atype },
    ...{ category: '국내주식', quantity: '1', price: '10', _value: 10 },
  });
  const a = app();
  a.set('globalThis.rows', [
    row('삼성전자', '005930.KS', '005930'),
    row('삼성전자(동기화)', '005930', '005930'),
    row('접미사만', '005930.KS', ''),
    row('비트코인', 'bitcoin', 'BTC', '암호화폐'),
    row('BTC', '', 'BTC', '암호화폐'),
    row('금 A', '', '', '금'),
    row('금 B', '', '', '금'),
  ]);
  const values = a.get('mergeHoldingItems(rows).map((x) => x._value)');
  assert.deepEqual(values.sort(), [10, 10, 20, 30]);
});
