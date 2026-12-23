// 프론트 클래식 스크립트(js/*.js)를 브라우저 없이 vm 에 순서대로 올려 테스트에서 부르게 해 주는 로더
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const JS_DIR = path.resolve(import.meta.dirname, '..', 'js');
// main.js 는 로드 즉시 부트를 시작하므로 뺀다.
const FILES = [
  'constants',
  'state',
  'calc',
  'render',
  'charts',
  'data-io',
  'fetch',
  'sync',
  'broker',
];

// 화면 요소는 만들지 않는다 — getElementById 가 null 이면 조용히 넘어가는 코드만 테스트 대상이다.
// 화면을 그리는 함수(render·toast 등)는 테스트가 overrides 로 바꿔 끼운다.
export function loadApp({ fetch, overrides = {} } = {}) {
  const listeners = {};
  const target = () => ({
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
  });
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortSignal,
    URL,
    URLSearchParams,
    fetch:
      fetch ??
      (() => Promise.reject(new Error('테스트에서 허용하지 않은 통신'))),
    document: {
      ...target(),
      visibilityState: 'visible',
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    alert() {},
    confirm: () => true,
  });
  ctx.window = Object.assign(ctx, target());
  for (const name of FILES) {
    const file = path.join(JS_DIR, `${name}.js`);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
  // 최상위 let/const(state 등)는 컨텍스트 속성이 아니라서 스크립트로만 읽고 쓸 수 있다.
  const run = (code) => vm.runInContext(code, ctx);
  for (const [name, fn] of Object.entries(overrides)) ctx[name] = fn;
  return {
    ctx,
    run,
    // vm 안에서 만든 객체는 프로토타입이 달라 deepEqual 이 실패하므로 JSON 으로 옮겨 비교한다.
    get: (code) => JSON.parse(JSON.stringify(run(code)) ?? 'null'),
    set(name, value) {
      ctx.__value = JSON.stringify(value);
      run(`${name} = JSON.parse(__value)`);
    },
    emit: (type, event) => (listeners[type] ?? []).forEach((fn) => fn(event)),
  };
}
