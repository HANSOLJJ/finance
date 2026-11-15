// 채점표 리포트 국면 탭의 시장 지표 시계열 — 하루 한 번 원천을 받아 data/market-series.json 에 쌓는다.
// 원천: FRED(금리·회사채 스프레드, 키 없는 fredgraph.csv), vast.ai(GPU 임대 호가), OpenRouter(모델 정가), GetDeploying(GPU 주간 중간값, CC BY 4.0),
// 한국은행 ECOS(D램 수출물가지수, ECOS_API_KEY 가 있을 때만).
// 게시가 제한된 원천(BondTerminal 회사채, DRAMeXchange D램 현물)은 data/market-private.json 에 따로 쌓고 로그인한 사람에게만 낸다.
// 키(ECOS_API_KEY·BONDTERMINAL_API_KEY)는 ~/.finance/env 에 둔다. 없으면 그 원천만 건너뛰고 실패로 세지 않는다.
// 계산 정의(GPU 가중 중간값·토큰 모델 고르기·시계열 묶음)는 옆 폴더 stock-report-harness 의
// scripts/scorecard/assets/market_live.js 하나다 — 리포트 차트가 쓰는 같은 파일을 불러 쓴다. 여기서는 받기·저장·일정만 한다.
// 하네스를 git pull 해 그 파일이 바뀌면 pm2 restart finance 로 다시 불러온다.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HOUR_MS = 3600 * 1000;
// 요청 식별자는 일반 이름만 쓴다(개인정보·도메인을 싣지 않는다). 브라우저인 척하지 않는다.
const UA = 'finance-market-series/1';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 쓰는 도중 서버가 읽어도 반쪽 파일을 내보내지 않게 임시 파일에 쓰고 이름을 바꾼다.
function writeAtomic(file, obj) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

async function getText(url, headers = {}) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, ...headers },
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

export function loadCalc(harnessDir) {
  return require(
    path.join(harnessDir, 'scripts', 'scorecard', 'assets', 'market_live.js'),
  );
}

// 원천마다 실패를 errors 에 적고 null 을 돌려주는 받기 도구. 오류 문구에 주소를 싣지 않는다(키가 주소에 들어가는 원천이 있다).
function fetchers(get, errors) {
  const tryGet = async (label, url, headers) => {
    try {
      return await get(url, headers);
    } catch (err) {
      errors.push(`${label}: ${err.message}`);
      return null;
    }
  };
  const tryJson = (label, body) => {
    if (body === null) return null;
    try {
      return JSON.parse(body);
    } catch {
      errors.push(`${label}: JSON 이 아니다`);
      return null;
    }
  };
  return { tryGet, tryJson };
}

// 원천 하나가 실패해도 나머지는 받는다. 실패한 원천은 errors 에 적고, 외부 선은 직전 시계열을 그대로 쓴다.
export async function refresh({
  file,
  calc,
  now = new Date(),
  get = getText,
  env = process.env,
}) {
  const today = now.toISOString().slice(0, 10);
  const prev = readJson(file);
  const errors = [];
  const { tryGet, tryJson } = fetchers(get, errors);

  const fred = {};
  // FRED_FETCH 는 표 지표와 "금리 한눈에" 차트의 회사채 금리 계열을 합친 목록이다(없는 옛 계산 파일이면 표 지표만).
  for (const series of calc.FRED_FETCH || calc.FRED_SERIES.map((p) => p[1]))
    fred[series] = await tryGet(
      `FRED ${series}`,
      calc.fredCsvUrl(series, calc.FRED_START, today),
    );
  const getdeploying = {};
  const offers = {};
  for (const gpu of calc.GPU_TYPES) {
    getdeploying[gpu] = await tryGet(
      `GetDeploying ${gpu}`,
      calc.getDeployingUrl(gpu),
    );
    const bundle = tryJson(
      `vast.ai ${gpu}`,
      await tryGet(`vast.ai ${gpu}`, calc.vastUrl(gpu)),
    );
    if (bundle) offers[gpu] = bundle.offers || [];
  }
  const listing = tryJson(
    'OpenRouter',
    await tryGet('OpenRouter', calc.OPENROUTER_URL),
  );
  const models = listing ? listing.data || [] : null;
  const ecos = env.ECOS_API_KEY
    ? tryJson(
        'ECOS',
        await tryGet('ECOS', calc.ecosUrl(env.ECOS_API_KEY, today)),
      )
    : null;

  const daily = calc.mergeDaily(
    (prev && prev.daily) || [],
    calc.dailyPoint(offers, models, today),
  );
  const out = {
    ...calc.assemble({
      fred,
      getdeploying,
      daily,
      models,
      ecos,
      today,
      now: now.toISOString(),
      errors,
      previous: prev,
    }),
    daily,
  };
  writeAtomic(file, out);
  return out;
}

// 로그인한 사람에게만 내보내는 시계열. 회사채는 받을 때마다 통째로 새로 받고, D램 현물은 날마다 한 점씩 쌓는다.
export async function refreshPrivate({
  file,
  calc,
  now = new Date(),
  get = getText,
  env = process.env,
}) {
  const today = now.toISOString().slice(0, 10);
  const prev = readJson(file);
  const errors = [];
  const { tryGet, tryJson } = fetchers(get, errors);

  const bonds = {};
  if (env.BONDTERMINAL_API_KEY) {
    const auth = { Authorization: `Bearer ${env.BONDTERMINAL_API_KEY}` };
    for (const b of calc.BONDS)
      bonds[b.isin] = tryJson(
        `BondTerminal ${b.isin}`,
        await tryGet(
          `BondTerminal ${b.isin}`,
          calc.bondHistoryUrl(b.isin, today),
          auth,
        ),
      );
  }
  const html = await tryGet('DRAMeXchange', calc.DRAMX_URL);
  const point = html === null ? null : calc.parseDramx(html);
  if (html !== null && !point)
    errors.push('DRAMeXchange: 표에서 DDR5 값을 찾지 못했다');
  const dram = calc.addPoint((prev && prev.dram) || [], point);

  const out = {
    ...calc.assemblePrivate({
      bonds,
      dram,
      now: now.toISOString(),
      errors,
      previous: prev,
    }),
    dram,
    fetched_on: today,
  };
  writeAtomic(file, out);
  return out;
}

// UTC 날짜가 바뀌면 새로 받는다. 실패한 원천이 있으면 한 시간 뒤 다시 받는다.
// 키를 새로 넣었는데 그 원천의 시계열이 아직 없으면 날짜를 기다리지 않고 받는다(점검이 한 시간마다라 키가 틀려도 한 시간에 한 번이다).
export function needsRefresh(cur, now = new Date(), env = process.env) {
  if (!cur || !Array.isArray(cur.daily) || !cur.daily.length) return true;
  const today = now.toISOString().slice(0, 10);
  if (cur.daily[cur.daily.length - 1].date !== today) return true;
  if (env.ECOS_API_KEY && !(cur.series || {}).dram_export_index) return true;
  // 계산 파일에 새 차트(금리 한눈에)가 생겼는데 아직 받지 않았으면 날짜를 기다리지 않는다.
  if (!(cur.series || {}).yields) return true;
  const age = now.getTime() - Date.parse(cur.updated_at || 0);
  return Boolean(cur.errors && cur.errors.length) && age > HOUR_MS;
}

// 비공개 묶음은 쌓는 일별 칸이 없어 받은 날(fetched_on)로 판단한다. 규칙은 needsRefresh 와 같다.
export function needsPrivateRefresh(cur, now = new Date(), env = process.env) {
  if (!cur || cur.fetched_on !== now.toISOString().slice(0, 10)) return true;
  const hasBonds = Object.keys(cur.series || {}).some((k) =>
    k.startsWith('bond:'),
  );
  if (env.BONDTERMINAL_API_KEY && !hasBonds) return true;
  const age = now.getTime() - Date.parse(cur.updated_at || 0);
  return Boolean(cur.errors && cur.errors.length) && age > HOUR_MS;
}

export function startMarketSeries({ file, privateFile, harnessDir }) {
  let calc;
  try {
    calc = loadCalc(harnessDir);
  } catch (err) {
    // 하네스가 옆에 없으면 시계열만 끈다 — 포트폴리오 서버는 그대로 돈다.
    console.error(
      `[market-series] 계산 파일을 불러오지 못했다: ${err.message}`,
    );
    return () => {};
  }
  let running = false;
  const log = (name, out) =>
    console.log(
      `[${name}] ${out.updated_at} 갱신, 실패 ${out.errors.length}건${out.errors.length ? ` (${out.errors.join('; ')})` : ''}`,
    );
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (needsRefresh(readJson(file)))
        log('market-series', await refresh({ file, calc }));
      if (privateFile && needsPrivateRefresh(readJson(privateFile)))
        log(
          'market-private',
          await refreshPrivate({ file: privateFile, calc }),
        );
    } catch (err) {
      console.error(`[market-series] ${err.stack || err.message}`);
    } finally {
      running = false;
    }
  };
  tick();
  const id = setInterval(tick, HOUR_MS);
  id.unref();
  return () => clearInterval(id);
}
