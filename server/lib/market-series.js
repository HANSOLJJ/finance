// 채점표 리포트 국면 탭의 시장 지표 시계열 — 하루 한 번 원천을 받아 data/market-series.json 에 쌓는다.
// 원천: FRED(금리·회사채 스프레드, 키 없는 fredgraph.csv), vast.ai(GPU 임대 호가), OpenRouter(모델 정가), GetDeploying(GPU 주간 중간값, CC BY 4.0).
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

async function getText(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA },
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

// 원천 하나가 실패해도 나머지는 받는다. 실패한 원천은 errors 에 적고, 외부 선은 직전 시계열을 그대로 쓴다.
export async function refresh({ file, calc, now = new Date(), get = getText }) {
  const today = now.toISOString().slice(0, 10);
  const prev = readJson(file);
  const errors = [];
  const tryGet = async (label, url) => {
    try {
      return await get(url);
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

  const fred = {};
  for (const [, series] of calc.FRED_SERIES)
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

// UTC 날짜가 바뀌면 새로 받는다. 실패한 원천이 있으면 한 시간 뒤 다시 받는다.
export function needsRefresh(cur, now = new Date()) {
  if (!cur || !Array.isArray(cur.daily) || !cur.daily.length) return true;
  const today = now.toISOString().slice(0, 10);
  if (cur.daily[cur.daily.length - 1].date !== today) return true;
  const age = now.getTime() - Date.parse(cur.updated_at || 0);
  return Boolean(cur.errors && cur.errors.length) && age > HOUR_MS;
}

export function startMarketSeries({ file, harnessDir }) {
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
  const tick = async () => {
    if (running || !needsRefresh(readJson(file))) return;
    running = true;
    try {
      const out = await refresh({ file, calc });
      console.log(
        `[market-series] ${out.updated_at} 갱신, 실패 ${out.errors.length}건${out.errors.length ? ` (${out.errors.join('; ')})` : ''}`,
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
