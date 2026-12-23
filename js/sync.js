// ============================================================================
// 서버 자동 저장 — state 변경을 PUT /api/portfolio 로 업로드한다.
// 트리거는 "변경"이다. 모든 편집 핸들러가 부르는 saveState()(state.js)가
// scheduleServerSave()를 호출하고, 마지막 변경 후 2초 조용하면 업로드 1회로
// 묶인다(디바운스 — 주기 타이머가 아니라 타이핑 연타를 합치는 장치).
// 시세 갱신·JSON 복원처럼 완료 시점이 명확한 곳은 flushServerSave()로 즉시 저장.
// 부트(서버 로드)가 성공하기 전에는 syncEnabled=false 로 잠가, 빈 state 가
// 서버 데이터를 덮는 사고를 막는다 (잠금 해제는 main.js bootstrap 이 수행).
// 저장할 때는 마지막으로 읽은 리비전을 함께 보낸다. 그 사이 다른 기기가 저장했으면 서버가 409 로
// 거부하고, 이 화면에 수정한 내용이 없으면 최신본으로 갈아끼우고 있으면 저장을 잠근 채 배너로 알린다.
// 인증은 Cloudflare Access 가 엣지에서 전담 — 누구의 데이터로 저장될지는 로그인이 결정.
// 로드 순서 constants→state→calc→render→charts→data-io→fetch→sync→broker→main 중
// 여덟 번째 — state.js 의 state, data-io.js 의 toast 에 의존한다.
// ============================================================================

// 자동 저장 잠금 — 서버 로드(200/404)가 확인되기 전까지 false. main.js 가 해제한다.
let syncEnabled = false;
// 저장본 리비전 헤더 이름 (server/routes/portfolio.js 와 같은 이름)과 마지막으로 읽은 리비전.
// 저장본이 없는 신규 사용자는 0 이다.
const REV_HEADER = 'X-Portfolio-Rev';
let _serverRev = 0;
// 서버 저장본과 같다고 확인된 시점의 state 요약 — 이것과 같으면 업로드를 건너뛴다.
let _savedKey = null;
let _savedDataKey = null;
// 디바운스 타이머와 현재 저장 상태 ('idle' | 'saving' | 'saved' | 'error' | 'conflict').
let _saveTimer = null;
let _syncState = 'idle';
// 업로드·재조회를 한 줄로 세우는 체인 — 겹쳐 실행되면 먼저 보낸 요청이 리비전을 올려 뒤 요청이 409 가 된다.
// 응답이 오지 않는 요청 하나가 뒤 저장을 계속 막지 않도록 제한 시간을 둔다.
let _syncChain = Promise.resolve();
const SYNC_TIMEOUT_MS = 20000;
// 이 탭의 식별자 — 저장 응답만 유실된 경우(서버엔 저장됨) 409 를 받고 내 저장본임을 알아보는 데 쓴다.
const _tabId = uid();

// 저장할 때마다 바뀌는 기록용 필드와, 데이터가 아니라 화면 상태인 필드.
const SYNC_META_KEYS = ['lastUpdated', 'lastServerSaveAt', 'savedBy'];
const VIEW_KEYS = ['activeTab', 'collapsed', 'historyChartMode', 'viewScope'];
function stateKeyWithout(s, keys) {
  return JSON.stringify(s, function (key, value) {
    return this === s && keys.includes(key) ? undefined : value;
  });
}
// 화면 상태까지 포함한 요약(업로드할 게 있는지)과, 데이터만의 요약(잃으면 안 되는 수정이 있는지).
const syncKey = (s = state) => stateKeyWithout(s, SYNC_META_KEYS);
const dataKey = (s = state) =>
  stateKeyWithout(s, [...SYNC_META_KEYS, ...VIEW_KEYS]);

// 현재 state 가 서버 리비전 rev 와 같다고 기록한다 — 부트·재조회 직후 main.js 와 이 파일이 부른다.
function markSynced(rev) {
  _serverRev = rev;
  _savedKey = syncKey();
  _savedDataKey = dataKey();
}

// 아직 서버에 확정되지 않은 데이터 수정이 있는지 (탭·접기 같은 화면 상태는 제외).
function hasUnsavedData() {
  return syncEnabled && dataKey() !== _savedDataKey;
}

// 변경 발생 시 saveState()가 부르는 예약 함수 — 마지막 변경 후 2초 조용하면 업로드.
// 연달아 불리면 타이머가 계속 뒤로 밀리므로 타이핑 중에는 통신이 일어나지 않는다.
function scheduleServerSave() {
  if (!syncEnabled) return;
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    flushServerSave();
  }, 2000);
}

// 밀린 변경을 즉시 업로드한다. 진행 중인 업로드가 있으면 끝난 뒤에 이어서 실행한다.
function flushServerSave() {
  clearTimeout(_saveTimer);
  _syncChain = _syncChain.then(uploadState);
  return _syncChain;
}

// 업로드 1회. 서버 저장본과 내용이 같으면 통신 없이 끝낸다.
// 성공 시 lastServerSaveAt 을 갱신하고, 실패해도 state 는 유지되므로 다음
// 변경(또는 인디케이터 클릭)에서 자연히 재시도된다.
async function uploadState() {
  if (!syncEnabled) return;
  // 비교 기준은 보내는 순간의 내용이다 — 응답을 기다리는 동안 생긴 수정을 저장된 것으로 착각하지 않게.
  const key = syncKey();
  const data = dataKey();
  if (key === _savedKey) return;
  _syncState = 'saving';
  updateSyncIndicator();
  try {
    state.savedBy = _tabId;
    const res = await fetch('/api/portfolio', {
      method: 'PUT',
      headers: { [REV_HEADER]: String(_serverRev) },
      body: JSON.stringify(state),
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    });
    if (res.status === 409) {
      await resolveConflict();
    } else {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      _serverRev = (await res.json()).rev;
      _savedKey = key;
      _savedDataKey = data;
      state.lastServerSaveAt = new Date().toISOString();
      _syncState = 'saved';
      if (syncKey() !== key) scheduleServerSave();
    }
  } catch (err) {
    console.error('[Sync] 자동 저장 실패:', err);
    _syncState = 'error';
  }
  updateSyncIndicator();
}

// 서버의 현재 저장본(현재 스키마로 보정된 state)과 리비전을 읽는다. 저장본이 없으면 null.
async function fetchServerState() {
  const res = await fetch('/api/portfolio', {
    cache: 'no-store',
    signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  if (!data || !Array.isArray(data.holdings))
    throw new Error('저장본의 형식이 올바르지 않습니다');
  return {
    state: migrateState({ ...defaultState(), ...data }),
    rev: Number(res.headers.get(REV_HEADER)),
  };
}

// 서버 저장본으로 화면을 갈아끼운다. 보고 있던 탭·접기 상태는 이 화면의 것을 유지하고,
// 데이터가 그대로면(다른 기기가 화면 상태만 저장) 다시 그리지도 알리지도 않는다.
function adoptServerState(latest) {
  const before = dataKey();
  const view = Object.fromEntries(VIEW_KEYS.map((k) => [k, state[k]]));
  state = Object.assign(latest.state, view);
  markSynced(latest.rev);
  _syncState = 'saved';
  if (dataKey() === before) return;
  render();
  updateFxBadge();
  toast('🔄 다른 기기에서 저장한 최신 데이터를 불러왔습니다');
}

// 저장이 409 로 거부됐을 때의 처리.
// - 마지막 저장본이 이 탭의 것이거나(저장은 됐는데 응답만 유실) 다른 기기가 화면 상태만 바꿨으면
//   잃을 데이터가 없으므로 리비전만 맞춰 다시 보낸다.
// - 이 화면에 수정한 내용이 없으면 최신본을 받는다.
// - 양쪽 다 데이터를 수정했으면 어느 쪽도 버리지 않고 저장을 잠근 뒤 배너로 알린다.
async function resolveConflict() {
  const latest = await fetchServerState();
  if (
    latest &&
    (latest.state.savedBy === _tabId || dataKey(latest.state) === _savedDataKey)
  ) {
    _serverRev = latest.rev;
    scheduleServerSave();
  } else if (latest && !hasUnsavedData()) {
    adoptServerState(latest);
  } else {
    syncEnabled = false;
    _syncState = 'conflict';
    const banner = document.getElementById('conflictBanner');
    if (banner) banner.style.display = 'block';
  }
}

// 오래 열어 둔 화면으로 돌아왔을 때 다른 기기의 새 저장본이 있으면 받아 온다.
// 수정 중인 내용이 있거나, 편집 창이 열려 있거나, 시세 갱신이 도는 중이면 건드리지 않는다
// (저장 시점의 409 검사가 뒤를 받친다).
async function refreshIfStale() {
  const busy = () =>
    !syncEnabled ||
    hasUnsavedData() ||
    document.querySelector('.memo-modal-backdrop') ||
    document.getElementById('refreshAllBtn')?.disabled;
  if (busy()) return;
  try {
    const latest = await fetchServerState();
    if (!latest || latest.rev === _serverRev || busy()) return;
    adoptServerState(latest);
    updateSyncIndicator();
  } catch (err) {
    // 확인에 실패해도 저장 시점에 다시 검사하므로 알림 없이 넘어간다
    console.warn('[Sync] 최신 저장본 확인 실패:', err);
  }
}

// 화면 복귀 확인 예약 — visibilitychange 와 focus 가 연달아 와도 한 번만 조회한다.
let _staleCheckQueued = false;
function queueStaleCheck() {
  if (_staleCheckQueued) return;
  _staleCheckQueued = true;
  _syncChain = _syncChain.then(refreshIfStale).then(() => {
    _staleCheckQueued = false;
  });
}

// 수동 즉시 저장 — 설정 탭 버튼과 헤더 인디케이터 클릭용. 결과를 토스트로 알린다.
async function savePortfolio() {
  if (!syncEnabled) {
    alert(
      _syncState === 'conflict'
        ? '다른 기기에서 먼저 저장한 내용이 있어 저장을 멈췄습니다.\n화면 위쪽 안내를 확인하세요.'
        : '서버 연결이 안 된 상태라 저장할 수 없습니다.\n새로고침 후 다시 시도하세요.',
    );
    return;
  }
  await flushServerSave();
  if (_syncState === 'error')
    alert('서버 저장 실패 — 네트워크 상태를 확인하세요.');
  else if (_syncState !== 'conflict' && !hasUnsavedData())
    toast('☁️ 서버에 저장됨');
}

// 헤더(#syncIndicator)와 설정 탭(#syncStatus)의 동기화 상태 표시를 갱신한다.
// 색상 구분은 css 의 .sync-indicator.ok / .err 클래스가 담당한다.
function updateSyncIndicator() {
  let text, cls;
  if (!syncEnabled) {
    text =
      _syncState === 'conflict'
        ? '🔒 저장 멈춤 — 새로고침 필요'
        : '🔒 서버 연결 안 됨';
    cls = 'err';
  } else if (_syncState === 'saving') {
    text = '☁️ 저장 중…';
    cls = '';
  } else if (_syncState === 'error') {
    text = '⚠️ 저장 실패 — 클릭해 재시도';
    cls = 'err';
  } else if (state.lastServerSaveAt) {
    const t = new Date(state.lastServerSaveAt).toLocaleTimeString('ko-KR', {
      hour: '2-digit',
      minute: '2-digit',
    });
    text = '☁️ 저장됨 ' + t;
    cls = 'ok';
  } else {
    text = '☁️ 자동 저장 대기';
    cls = '';
  }
  const el = document.getElementById('syncIndicator');
  if (el) {
    el.textContent = text;
    el.className = 'sync-indicator ' + cls;
  }
  const st = document.getElementById('syncStatus');
  if (st) {
    st.textContent = state.lastServerSaveAt
      ? '마지막 서버 저장: ' +
        new Date(state.lastServerSaveAt).toLocaleString('ko-KR')
      : '아직 서버에 저장된 내용이 없습니다 — 값을 수정하면 자동 저장됩니다';
  }
}

// 탭 전환·창 최소화 시 밀린 변경을 즉시 플러시하고, 돌아왔을 때는 최신본인지 확인한다.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushServerSave();
  else queueStaleCheck();
});
// 창을 계속 띄워 둔 채 다른 기기를 쓰다 돌아오면 visibilitychange 가 없으므로 focus 도 본다.
window.addEventListener('focus', queueStaleCheck);

// 저장되지 않은 수정이 남은 채 탭을 닫으면 브라우저의 확인 창을 띄우고 업로드를 시작한다.
// (모바일 브라우저는 이 이벤트를 보내지 않을 수 있다 — 그 경우는 위의 hidden 플러시가 담당)
window.addEventListener('beforeunload', (e) => {
  if (!hasUnsavedData()) return;
  flushServerSave();
  e.preventDefault();
});

// 인라인 onclick 에서 접근할 수 있도록 전역 노출.
window.savePortfolio = savePortfolio;
