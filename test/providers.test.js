// 증권사 어댑터(providers.js)와 응답 정규화(brokers.js) 테스트 — fetch 를 가짜 응답으로 바꿔 토큰 재발급 판단과 오류 문구를 확인한다
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  normalizeBithumb,
  normalizeKis,
  normalizeKwDomestic,
  normalizeKwUs,
} from '../server/lib/brokers.js';
import { PROVIDERS } from '../server/lib/providers.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// 한투 어댑터를 가짜 응답으로 부른다. balances 는 잔고 조회가 차례로 돌려줄 응답 목록.
function kis({ cached, balances }) {
  let token = cached;
  let issued = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/oauth2/tokenP')) {
      issued++;
      return Response.json({ access_token: `new${issued}` });
    }
    return balances.shift();
  };
  const ctx = {
    creds: { appkey: 'k', appsecret: 's', cano: '00000000' },
    email: 'test@x.com',
    connId: 'c1',
    db: { getToken: () => token, putToken: (_e, _c, t) => (token = t) },
  };
  return {
    run: () => PROVIDERS.kis.fetchAccount(ctx, '01'),
    issued: () => issued,
  };
}
const okBalance = () => Response.json({ rt_cd: '0', output1: [], output2: [] });

test('증권사가 HTML 을 돌려주면 HTTP 상태를 보여주고 토큰을 재발급하지 않는다', async () => {
  const app = kis({
    cached: 'old',
    balances: [new Response('<html>점검 중</html>', { status: 503 })],
  });
  await assert.rejects(app.run(), /HTTP 503/);
  assert.equal(app.issued(), 0);
});

test('토큰 오류와 HTTP 401 은 재발급 후 다시 조회한다', async () => {
  for (const bad of [
    Response.json({ rt_cd: '1', msg1: '기간이 만료된 token 입니다.' }),
    new Response('<html></html>', { status: 401 }),
  ]) {
    const app = kis({ cached: 'old', balances: [bad, okBalance()] });
    assert.deepEqual((await app.run()).holdings, []);
    assert.equal(app.issued(), 1);
  }
});

test('토큰과 무관한 오류는 재발급하지 않고 그대로 보여준다', async () => {
  const app = kis({
    cached: 'old',
    balances: [Response.json({ rt_cd: '1', msg1: '초당 거래건수 초과' })],
  });
  await assert.rejects(app.run(), /초당 거래건수 초과/);
  assert.equal(app.issued(), 0);
});

test('빗썸 오류는 상태 코드와 원인 이름을 함께 보여준다', async () => {
  globalThis.fetch = async () =>
    Response.json(
      { error: { name: 'invalid_access_key', message: '잘못된 키' } },
      { status: 401 },
    );
  await assert.rejects(
    PROVIDERS.bithumb.fetchAccount({ creds: { key: 'k', secret: 's' } }),
    /HTTP 401 invalid_access_key: 잘못된 키/,
  );
});

test('각 사 응답을 공통 형식으로 바꾼다', () => {
  assert.deepEqual(
    normalizeKis(
      [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          pchs_avg_pric: '70000.5',
          prpr: '71000',
        },
        { pdno: '000660', hldg_qty: '0' },
      ],
      [{ prvs_rcdl_excc_amt: '1,234' }],
    ),
    {
      holdings: [
        {
          symbol: '005930',
          name: '삼성전자',
          quantity: 10,
          avgPrice: 70000.5,
          price: 71000,
          currency: 'KRW',
        },
      ],
      cash: { amount: 1234, currency: 'KRW' },
    },
  );
  const kr = normalizeKwDomestic(
    {
      acnt_evlt_remn_indv_tot: [
        {
          stk_cd: 'A000660',
          stk_nm: 'SK하이닉스',
          rmnd_qty: '000000000000003',
          pur_pric: '000000000100000',
          cur_prc: '000000000200000',
        },
      ],
    },
    { d2_entra: '000000000005000' },
  );
  assert.equal(kr.holdings[0].symbol, '000660');
  assert.equal(kr.holdings[0].quantity, 3);
  assert.equal(kr.cash.amount, 5000);
  const us = normalizeKwUs(
    { result_list: [{ stk_cd: 'aapl', poss_qty: '2', now_pric: '190.5' }] },
    { d2_usd_fx_entr: '12.34' },
  );
  assert.equal(us.holdings[0].symbol, 'AAPL');
  assert.deepEqual(us.cash, { amount: 12.34, currency: 'USD' });
  const coin = normalizeBithumb([
    { currency: 'KRW', balance: '1000', locked: '500' },
    { currency: 'btc', balance: '0.1', locked: '0.2', avg_buy_price: '5' },
  ]);
  assert.equal(coin.cash.amount, 1500);
  assert.equal(coin.holdings[0].symbol, 'BTC');
  assert.ok(Math.abs(coin.holdings[0].quantity - 0.3) < 1e-9);
});
