// 소급 추가와 백업 복원(data-io.js) 테스트 — 금액 단위가 어긋나거나 잘못된 파일이 현재 데이터를 덮지 않는지 확인한다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadApp } from './app-context.js';

function app() {
  const alerts = [];
  const a = loadApp({
    overrides: {
      render() {},
      toast() {},
      updateFxBadge() {},
      flushServerSave() {},
      alert: (m) => alerts.push(m),
    },
  });
  a.run('state = defaultState(); state.usdKrwRate = 1400; syncEnabled = true');
  a.run('state.holdings = []');
  return { ...a, alerts };
}
const backfill = (exposure, category = '현금') => ({
  category,
  name: 'x',
  account: '',
  amount: 1400000,
  exposure,
  liquidity: 'liquid',
});

test('소급 추가한 금액은 통화노출과 관계없이 현재 자산에도 같은 원화로 잡힌다', () => {
  for (const [exposure, category] of [
    ['원화', '현금'],
    ['달러(노출)', '현금'],
    ['달러(노출)', '국내주식'],
    ['달러헤지', '금'],
  ]) {
    const a = app();
    a.set('state.history', [{ id: 's', date: '2026-01-01', total: 0 }]);
    a.set('globalThis.data', backfill(exposure, category));
    a.run('applyHistoricalAsset(data)');
    assert.equal(a.run('grandTotal()'), 1400000);
    assert.equal(a.run('state.history[0].total'), 1400000);
    assert.equal(
      a.run('state.history[0].usd || 0'),
      exposure === '달러(노출)' ? 1400000 : 0,
    );
  }
});

test('형식이 잘못된 백업은 거부하고 현재 데이터를 그대로 둔다', () => {
  for (const bad of [
    'null',
    '{"holdings":{},"catTargets":{}}',
    '{"holdings":[null],"catTargets":{}}',
    '{"holdings":[],"catTargets":{},"history":{}}',
    '{"holdings":[],"catTargets":{},"history":[{"total":1}]}',
  ]) {
    const a = app();
    a.run("state.holdings = [newHolding('현금', { price: '7' })]");
    a.set('globalThis.text', bad);
    a.run("applyImportedJSON(text, 'b.json')");
    assert.equal(a.alerts.length, 1, bad);
    assert.equal(a.run('grandTotal()'), 7, bad);
  }
});

test('저장이 잠겨 있으면 복원을 시작하지 않는다', () => {
  const a = app();
  a.run('syncEnabled = false');
  a.run(`applyImportedJSON('{"holdings":[],"catTargets":{}}', 'b.json')`);
  assert.match(a.alerts[0], /새로고침/);
});

test('구버전 백업의 빈 이력과 id 없는 항목을 보정해 복원한다', () => {
  const a = app();
  a.set(
    'globalThis.text',
    JSON.stringify({
      holdings: [{ category: '현금', price: '5' }],
      catTargets: {},
      history: null,
      collapsed: null,
    }),
  );
  a.run("applyImportedJSON(text, 'b.json')");
  assert.deepEqual(a.alerts, []);
  assert.ok(a.run('state.holdings[0].id'));
  assert.deepEqual(a.get('state.history'), []);
  assert.deepEqual(a.get('state.collapsed'), {});
});
