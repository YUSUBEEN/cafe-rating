'use strict';

/* ---------- 작은 도구들 ---------- */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const today = () => {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
};
const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
const fmt = n => n.toFixed(1);
const DAEJEON_CITY_HALL = { lat: 36.3504, lng: 127.3845 };
const KEY_STORAGE = 'cafe-rating:kakao-key';

/* ---------- 데이터 (메모리 + Firebase) ---------- */
const store = { cafes: new Map(), menus: new Map(), logs: new Map() };

async function loadStore() {
  for (const n of DB.STORES) store[n] = new Map((await DB.getAll(n)).map(o => [o.id, o]));
}

const menusOfCafe = cafeId => [...store.menus.values()]
  .filter(m => m.cafeId === cafeId)
  .sort((a, b) => a.createdAt - b.createdAt);

const logsOfMenu = menuId => [...store.logs.values()]
  .filter(l => l.menuId === menuId)
  .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);

// 메뉴 점수 = 그 메뉴 기록들의 평균, count = 먹은 횟수
function menuStat(menuId) {
  const ls = logsOfMenu(menuId);
  return ls.length ? { avg: avg(ls.map(l => l.rating)), count: ls.length } : { avg: null, count: 0 };
}

// 카페 점수 = 메뉴별 평균들의 평균 (한 메뉴만 여러 번 먹어도 쏠리지 않게)
function cafeStat(cafeId) {
  const ms = menusOfCafe(cafeId).map(m => menuStat(m.id)).filter(s => s.count);
  if (!ms.length) return null;
  return { avg: avg(ms.map(s => s.avg)), menus: ms.length, count: ms.reduce((a, s) => a + s.count, 0) };
}

async function ensureCafe(id) {
  if (store.cafes.has(id)) return;
  const found = state.found.get(id);
  if (!found) throw new Error('카페 정보를 찾을 수 없어요');
  const cafe = { ...found, createdAt: Date.now() };
  store.cafes.set(id, cafe);
  await DB.put('cafes', cafe);
}

async function addMenu(cafeId, name) {
  name = name.trim();
  if (!name) return null;
  const dup = menusOfCafe(cafeId).find(m => m.name.toLowerCase() === name.toLowerCase());
  if (dup) return dup;
  await ensureCafe(cafeId);
  const menu = { id: uid(), cafeId, name, createdAt: Date.now() };
  store.menus.set(menu.id, menu);
  await DB.put('menus', menu);
  return menu;
}

async function saveLog(log) {
  store.logs.set(log.id, log);
  await DB.put('logs', log);
}

async function deleteLog(id) {
  store.logs.delete(id);
  await DB.batch([{ store: 'logs', del: id }]);
}

async function deleteMenu(menuId) {
  const menu = store.menus.get(menuId);
  const ops = logsOfMenu(menuId).map(l => (store.logs.delete(l.id), { store: 'logs', del: l.id }));
  store.menus.delete(menuId);
  ops.push({ store: 'menus', del: menuId });
  // 메뉴가 하나도 안 남으면 카페 기록도 정리
  if (menu && !menusOfCafe(menu.cafeId).length && store.cafes.has(menu.cafeId)) {
    state.found.set(menu.cafeId, store.cafes.get(menu.cafeId));
    store.cafes.delete(menu.cafeId);
    ops.push({ store: 'cafes', del: menu.cafeId });
  }
  await DB.batch(ops);
}

/* ---------- 화면 상태 ---------- */
const state = {
  map: null,
  ps: null,
  found: new Map(),     // 검색으로 찾은 (아직 기록 없는) 카페들
  overlays: new Map(),  // cafeId -> CustomOverlay
  onlyMine: false,
  cafeId: null,         // 지금 시트에 열린 카페
  openMenus: new Set(), // 펼쳐진 메뉴들
  me: null,
};

const cafeInfo = id => store.cafes.get(id) || state.found.get(id);

function normPlace(p) {
  return {
    id: String(p.id),
    name: p.place_name,
    address: p.road_address_name || p.address_name || '',
    lat: Number(p.y),
    lng: Number(p.x),
    url: p.place_url || '',
    phone: p.phone || '',
    category: (p.category_name || '').split(' > ').slice(-1)[0],
    distance: p.distance ? Number(p.distance) : null,
  };
}

/* ---------- 별 그리기 ---------- */
function starsHTML(v, cls = '') {
  let h = '';
  for (let i = 1; i <= 5; i++) {
    const f = Math.max(0, Math.min(1, v - (i - 1))) * 100;
    h += `<span class="s" style="--f:${f}%">★</span>`;
  }
  return `<span class="stars ${cls}">${h}</span>`;
}

/* ---------- 지도 ---------- */
function loadKakao(key) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 10000);
    const s = document.createElement('script');
    s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(key)}&libraries=services&autoload=false`;
    s.onload = () => {
      if (!window.kakao?.maps?.load) { clearTimeout(timer); return reject(new Error('sdk')); }
      kakao.maps.load(() => { clearTimeout(timer); resolve(); });
    };
    s.onerror = () => { clearTimeout(timer); reject(new Error('network')); };
    document.head.appendChild(s);
  });
}

function upsertOverlay(id) {
  if (!state.map) return;
  const cafe = cafeInfo(id);
  if (!cafe) return;
  const st = cafeStat(id);
  state.overlays.get(id)?.setMap(null);

  const el = document.createElement('div');
  el.className = st ? 'pin rated' : 'pin';
  if (id === state.cafeId) el.classList.add('selected');
  el.innerHTML = st
    ? `<div class="pin-bubble"><span class="pin-star">★</span>${fmt(st.avg)}</div><div class="pin-name">${esc(cafe.name)}</div>`
    : `<div class="pin-dot"></div>`;
  el.addEventListener('click', e => { e.stopPropagation(); openCafe(id); });

  const ov = new kakao.maps.CustomOverlay({
    position: new kakao.maps.LatLng(cafe.lat, cafe.lng),
    content: el,
    yAnchor: st ? 1 : 0.5,
    clickable: true,
    zIndex: st ? 3 : 1,
  });
  state.overlays.set(id, ov);
  ov.setMap(state.onlyMine && !st ? null : state.map);
}

function removeOverlay(id) {
  state.overlays.get(id)?.setMap(null);
  state.overlays.delete(id);
}

function applyFilter() {
  for (const [id, ov] of state.overlays) ov.setMap(state.onlyMine && !cafeStat(id) ? null : state.map);
  $('#filterBtn').classList.toggle('on', state.onlyMine);
}

function searchHere() {
  if (!state.ps) return;
  if (state.map.getLevel() > 6) return toast('지도를 조금 더 확대한 뒤 찾아주세요');
  for (const id of [...state.overlays.keys()]) if (!store.cafes.has(id) && id !== state.cafeId) removeOverlay(id);
  for (const id of [...state.found.keys()]) if (id !== state.cafeId) state.found.delete(id);

  let n = 0;
  const { Status } = kakao.maps.services;
  $('#searchHereBtn').classList.add('loading');
  state.ps.categorySearch('CE7', (data, status, pg) => {
    if (status === Status.OK) {
      for (const p of data) {
        const c = normPlace(p);
        if (!store.cafes.has(c.id)) state.found.set(c.id, c);
        upsertOverlay(c.id);
        n++;
      }
      if (pg.hasNextPage) return pg.nextPage();
      toast(n >= 45 ? `카페 ${n}곳 (최대치예요. 더 확대하면 더 정확해요)` : `카페 ${n}곳을 찾았어요`);
    } else if (status === Status.ZERO_RESULT) {
      toast('이 지역엔 카페가 없어요');
    } else {
      toast('검색에 실패했어요');
    }
    $('#searchHereBtn').classList.remove('loading');
  }, { bounds: state.map.getBounds() });
}

function keywordSearch(q) {
  if (!state.ps || !q.trim()) return;
  const { Status, SortBy } = kakao.maps.services;
  state.ps.keywordSearch(q.trim(), (data, status) => {
    if (status !== Status.OK) return toast(status === Status.ZERO_RESULT ? '검색 결과가 없어요' : '검색에 실패했어요');
    const list = data.map(normPlace);
    list.forEach(c => { if (!store.cafes.has(c.id)) state.found.set(c.id, c); });
    renderResults(q, list);
  }, { location: state.map.getCenter(), sort: SortBy.DISTANCE });
}

function locate(initial = false) {
  const start = () => { if (initial) searchHere(); };
  if (!navigator.geolocation) { toast('이 기기에선 위치를 쓸 수 없어요'); return start(); }
  navigator.geolocation.getCurrentPosition(pos => {
    const ll = new kakao.maps.LatLng(pos.coords.latitude, pos.coords.longitude);
    state.map.setLevel(4);
    state.map.setCenter(ll);
    if (!state.me) {
      const el = document.createElement('div');
      el.className = 'me';
      state.me = new kakao.maps.CustomOverlay({ position: ll, content: el, zIndex: 5 });
      state.me.setMap(state.map);
    } else {
      state.me.setPosition(ll);
    }
    start();
  }, () => {
    toast(initial ? '위치를 못 가져와서 대전시청에서 시작할게요' : '설정에서 위치 권한을 허용해 주세요');
    start();
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
}

function focusCafe(id) {
  const c = cafeInfo(id);
  if (!c || !state.map) return;
  if (state.map.getLevel() > 4) state.map.setLevel(3);
  state.map.setCenter(new kakao.maps.LatLng(c.lat, c.lng));
  // 아래 시트에 가리지 않게 핀을 위쪽으로
  const h = $('#sheet').offsetHeight || 0;
  state.map.panBy(0, Math.round(h / 2));
}

/* ---------- 아래 시트 ---------- */
const sheet = () => $('#sheet');

function showSheet() { sheet().classList.remove('hidden'); }

function closeSheet() {
  const prev = state.cafeId;
  state.cafeId = null;
  sheet().classList.add('hidden');
  if (prev) upsertOverlay(prev);
}

function openCafe(id, { focus = true } = {}) {
  const prev = state.cafeId;
  if (prev !== id) state.openMenus.clear();
  state.cafeId = id;
  if (prev && prev !== id) upsertOverlay(prev);
  upsertOverlay(id);
  renderCafe();
  showSheet();
  if (focus) focusCafe(id);
}

function renderCafe() {
  const id = state.cafeId;
  const c = cafeInfo(id);
  if (!c) return closeSheet();
  const st = cafeStat(id);
  const menus = menusOfCafe(id);

  $('#sheetBody').innerHTML = `
    <div class="sheet-head">
      <div class="sheet-title">
        <h2>${esc(c.name)}</h2>
        <p class="sub">${esc(c.category)}${c.category && c.address ? ' · ' : ''}${esc(c.address)}</p>
      </div>
      <button class="round-btn sm" data-act="close" aria-label="닫기">✕</button>
    </div>
    <div class="cafe-meta">
      ${st
        ? `${starsHTML(st.avg)}<b>${fmt(st.avg)}</b><span class="muted">메뉴 ${st.menus}개 · ${st.count}번 기록</span>`
        : `<span class="muted">아직 기록이 없어요. 먹은 메뉴를 추가해 보세요.</span>`}
      ${c.url ? `<a class="ext" href="${esc(c.url)}" target="_blank" rel="noopener">카카오맵 ↗</a>` : ''}
    </div>
    ${menus.length ? `<ul class="menus">${menus.map(menuRow).join('')}</ul>` : ''}
    <form class="add-menu" data-form="add-menu">
      <input name="name" placeholder="먹은 메뉴 (예: 아인슈페너)" autocomplete="off" enterkeyhint="done" required>
      <button class="btn primary">추가</button>
    </form>`;
}

function menuRow(m) {
  const s = menuStat(m.id);
  const open = state.openMenus.has(m.id);
  return `
    <li class="menu ${open ? 'open' : ''}">
      <button class="menu-row" data-act="toggle" data-id="${m.id}">
        <span class="menu-name">${esc(m.name)}</span>
        <span class="menu-score">${s.count
          ? `<span class="star-ic">★</span>${fmt(s.avg)}<span class="cnt">(${s.count})</span>`
          : `<span class="muted">기록 없음</span>`}</span>
        <span class="chev">›</span>
      </button>
      ${open ? `
        <div class="logs">
          ${logsOfMenu(m.id).map(logRow).join('')}
          <div class="menu-actions">
            <button class="btn primary" data-act="new-log" data-id="${m.id}">＋ 또 먹었어요</button>
            <button class="btn ghost danger" data-act="del-menu" data-id="${m.id}">메뉴 삭제</button>
          </div>
        </div>` : ''}
    </li>`;
}

function logRow(l) {
  return `
    <button class="log" data-act="edit-log" data-id="${l.id}">
      <span class="log-top">${starsHTML(l.rating, 'sm')}<b>${fmt(l.rating)}</b><span class="log-date">${esc(l.date)}</span></span>
      ${l.memo ? `<span class="log-memo">${esc(l.memo)}</span>` : ''}
    </button>`;
}

function renderResults(q, list) {
  state.cafeId = null;
  $('#sheetBody').innerHTML = `
    <div class="sheet-head">
      <div class="sheet-title"><h2>"${esc(q)}" 검색 결과</h2><p class="sub">가까운 순</p></div>
      <button class="round-btn sm" data-act="close" aria-label="닫기">✕</button>
    </div>
    <ul class="results">
      ${list.map(c => {
        const st = cafeStat(c.id);
        const dist = c.distance == null ? '' : c.distance < 1000 ? `${c.distance}m` : `${(c.distance / 1000).toFixed(1)}km`;
        return `
          <li><button class="result" data-act="pick" data-id="${esc(c.id)}">
            <span class="r-name">${esc(c.name)}${st ? ` <span class="r-star">★${fmt(st.avg)}</span>` : ''}</span>
            <span class="sub">${esc(c.category)} · ${esc(c.address)}${dist ? ` · ${dist}` : ''}</span>
          </button></li>`;
      }).join('')}
    </ul>`;
  showSheet();
}

async function onSheetClick(e) {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const { act, id } = t.dataset;
  if (act === 'close') return closeSheet();
  if (act === 'pick') return openCafe(id);
  if (act === 'toggle') {
    state.openMenus.has(id) ? state.openMenus.delete(id) : state.openMenus.add(id);
    return renderCafe();
  }
  if (act === 'new-log') return openLogModal({ menuId: id });
  if (act === 'edit-log') return openLogModal({ logId: id });
  if (act === 'del-menu') {
    const m = store.menus.get(id);
    const n = logsOfMenu(id).length;
    if (!confirm(`"${m.name}" 메뉴와 기록 ${n}개를 지울까요?`)) return;
    const cafeId = m.cafeId;
    await deleteMenu(id);
    state.openMenus.delete(id);
    upsertOverlay(cafeId);
    renderCafe();
  }
}

async function onSheetSubmit(e) {
  const form = e.target.closest('[data-form="add-menu"]');
  if (!form) return;
  e.preventDefault();
  const input = form.elements.name;
  const name = input.value;
  input.blur();
  try {
    const menu = await addMenu(state.cafeId, name);
    if (!menu) return;
    state.openMenus.add(menu.id);
    renderCafe();
    openLogModal({ menuId: menu.id });
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- 모달 ---------- */
function showModal(html) {
  $('#modalCard').innerHTML = html;
  $('#modal').classList.remove('hidden');
}
function closeModal() {
  $('#modal').classList.add('hidden');
  $('#modalCard').innerHTML = '';
}

function mountRating(el, initial, onChange) {
  let value = initial;
  const draw = () => {
    el.innerHTML = starsHTML(value, 'lg');
    onChange(value);
  };
  const pick = ev => {
    const r = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width, ev.clientX - r.left));
    value = Math.max(0.5, Math.ceil((x / r.width) * 10) / 2);
    draw();
  };
  el.addEventListener('pointerdown', ev => { el.setPointerCapture(ev.pointerId); pick(ev); });
  el.addEventListener('pointermove', ev => { if (el.hasPointerCapture(ev.pointerId)) pick(ev); });
  draw();
  return () => value;
}

function openLogModal({ menuId, logId }) {
  const log = logId ? store.logs.get(logId) : null;
  const menu = store.menus.get(log ? log.menuId : menuId);
  if (!menu) return;
  const prevCount = logsOfMenu(menu.id).length;

  showModal(`
    <h3>${esc(menu.name)}</h3>
    <p class="sub">${log ? '기록 수정' : prevCount ? `${prevCount + 1}번째 기록` : '첫 기록'}</p>
    <div class="rate-wrap">
      <div class="rate-input" id="rateInput" aria-label="별점"></div>
      <div class="rate-val" id="rateVal"></div>
    </div>
    <label class="field">날짜<input type="date" id="logDate" value="${esc(log ? log.date : today())}" max="${today()}"></label>
    <label class="field">메모<textarea id="logMemo" rows="4" placeholder="산미, 단맛, 양, 다음엔 시럽 빼기...">${esc(log?.memo || '')}</textarea></label>
    <div class="modal-actions">
      ${log ? '<button class="btn ghost danger" id="logDel">삭제</button>' : ''}
      <span class="spacer"></span>
      <button class="btn ghost" id="logCancel">취소</button>
      <button class="btn primary" id="logSave">저장</button>
    </div>`);

  const getRating = mountRating($('#rateInput'), log ? log.rating : 0, v => {
    $('#rateVal').textContent = v ? fmt(v) : '탭해서 별점 선택';
  });

  $('#logCancel').onclick = closeModal;
  $('#logSave').onclick = async () => {
    const rating = getRating();
    if (!rating) return toast('별점을 골라주세요');
    await saveLog({
      id: log?.id || uid(),
      menuId: menu.id,
      cafeId: menu.cafeId,
      rating,
      memo: $('#logMemo').value.trim(),
      date: $('#logDate').value || today(),
      createdAt: log?.createdAt || Date.now(),
    });
    closeModal();
    state.openMenus.add(menu.id);
    upsertOverlay(menu.cafeId);
    if (state.cafeId === menu.cafeId) renderCafe();
    toast(log ? '수정했어요' : '기록했어요 ★');
  };
  if (log) {
    $('#logDel').onclick = async () => {
      if (!confirm('이 기록을 지울까요?')) return;
      await deleteLog(log.id);
      closeModal();
      upsertOverlay(menu.cafeId);
      renderCafe();
    };
  }
}

/* ---------- 내 기록 · 설정 ---------- */
function openSettings() {
  const rated = [...store.cafes.values()]
    .map(c => ({ c, st: cafeStat(c.id) }))
    .filter(x => x.st)
    .sort((a, b) => b.st.avg - a.st.avg || b.st.count - a.st.count);
  const totalLogs = store.logs.size;

  showModal(`
    <div class="sheet-head">
      <div class="sheet-title"><h3>내 카페 기록</h3><p class="sub">카페 ${rated.length}곳 · 메뉴 ${store.menus.size}개 · 기록 ${totalLogs}번</p></div>
      <button class="round-btn sm" id="setClose" aria-label="닫기">✕</button>
    </div>
    ${rated.length ? `<ul class="results">${rated.map(({ c, st }) => `
      <li><button class="result" data-cafe="${esc(c.id)}">
        <span class="r-name">${esc(c.name)} <span class="r-star">★${fmt(st.avg)}</span></span>
        <span class="sub">메뉴 ${st.menus}개 · ${st.count}번 · ${esc(c.address)}</span>
      </button></li>`).join('')}</ul>`
      : '<p class="muted pad">아직 기록이 없어요.</p>'}
    <h4>계정</h4>
    <p class="sub">${esc(DB.who()?.email || '')} 로 로그인됨 · 기록은 내 계정에 저장돼요.</p>
    <div class="modal-actions">
      <button class="btn ghost" id="logoutBtn">로그아웃</button>
    </div>
    <h4>백업</h4>
    <p class="sub">기록은 Firebase에 저장돼요. 혹시 모르니 가끔 내보내서 파일로도 보관해 두세요.</p>
    <div class="modal-actions">
      <button class="btn" id="exportBtn">내보내기</button>
      <label class="btn">가져오기<input type="file" id="importInput" accept="application/json,.json" hidden></label>
    </div>
    <h4>카카오 키</h4>
    <div class="modal-actions">
      <button class="btn ghost" id="resetKey">이 기기에 저장된 키 지우기</button>
    </div>`);

  $('#setClose').onclick = closeModal;
  $('#modalCard').querySelectorAll('[data-cafe]').forEach(b => b.onclick = () => {
    closeModal();
    openCafe(b.dataset.cafe);
  });
  $('#logoutBtn').onclick = async () => {
    if (!confirm('로그아웃할까요?')) return;
    await DB.signOut();
    location.reload();
  };
  $('#exportBtn').onclick = exportData;
  $('#importInput').onchange = e => importData(e.target.files[0]);
  $('#resetKey').onclick = () => {
    try { localStorage.removeItem(KEY_STORAGE); } catch {}
    toast('지웠어요. 다시 열면 키를 물어봐요');
  };
}

async function exportData() {
  const dump = {
    app: 'cafe-rating', version: 1, exportedAt: new Date().toISOString(),
    cafes: [...store.cafes.values()], menus: [...store.menus.values()], logs: [...store.logs.values()],
  };
  const name = `cafe-rating-${today()}.json`;
  const file = new File([JSON.stringify(dump, null, 2)], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function importData(file) {
  if (!file) return;
  try {
    const dump = JSON.parse(await file.text());
    if (dump.app !== 'cafe-rating' || !Array.isArray(dump.logs)) throw new Error();
    if (!confirm(`카페 ${dump.cafes.length}곳 · 기록 ${dump.logs.length}개로 지금 기록을 덮어쓸까요?`)) return;
    await DB.replaceAll(dump);
    await loadStore();
    for (const id of [...state.overlays.keys()]) removeOverlay(id);
    for (const id of store.cafes.keys()) upsertOverlay(id);
    for (const id of state.found.keys()) upsertOverlay(id);
    closeModal();
    closeSheet();
    toast('가져왔어요');
  } catch {
    toast('백업 파일을 읽지 못했어요');
  }
}

/* ---------- 토스트 · 첫 설정 ---------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2400);
}

function showSetup(reason) {
  const el = $('#setup');
  el.innerHTML = `
    <div class="setup-card">
      <h2>☕ 카페별점 시작하기</h2>
      ${reason ? `<p class="warn">${esc(reason)}</p>` : ''}
      <ol>
        <li><a href="https://developers.kakao.com" target="_blank" rel="noopener">developers.kakao.com</a>에서 앱을 만들어요</li>
        <li>앱 설정 → 플랫폼 → Web에 이 주소를 등록해요:<br><code>${esc(location.origin)}</code></li>
        <li>카카오맵 사용 설정을 켜요</li>
        <li>앱 키 중 <b>JavaScript 키</b>를 아래에 붙여넣어요</li>
      </ol>
      <form id="keyForm">
        <input id="keyInput" placeholder="JavaScript 키" autocomplete="off" autocapitalize="off" spellcheck="false" required>
        <button class="btn primary">시작</button>
      </form>
    </div>`;
  el.classList.remove('hidden');
  $('#keyForm').onsubmit = e => {
    e.preventDefault();
    try { localStorage.setItem(KEY_STORAGE, $('#keyInput').value.trim()); } catch {}
    location.reload();
  };
}

function getKey() {
  if (window.CONFIG?.KAKAO_JS_KEY) return window.CONFIG.KAKAO_JS_KEY;
  try { return localStorage.getItem(KEY_STORAGE) || ''; } catch { return ''; }
}

/* ---------- 로그인 · 예전 기록 옮기기 ---------- */
function showFirebaseSetup(reason) {
  const el = $('#setup');
  el.innerHTML = `
    <div class="setup-card">
      <h2>☕ Firebase 설정이 필요해요</h2>
      ${reason ? `<p class="warn">${esc(reason)}</p>` : ''}
      <p>Firebase 콘솔에서 웹 앱을 등록하고 나온 <code>firebaseConfig</code> 값을
      <code>config.js</code>의 <code>FIREBASE</code> 안에 붙여넣어 주세요. 자세한 순서는 README.md에 있어요.</p>
    </div>`;
  el.classList.remove('hidden');
}

function showLogin() {
  const el = $('#setup');
  return new Promise(resolve => {
    const draw = msg => {
      el.innerHTML = `
        <div class="setup-card">
          <h2>☕ 카페별점</h2>
          <p>구글 계정으로 로그인하면 기록이 안전하게 저장되고, 어느 기기에서든 이어서 볼 수 있어요.</p>
          ${msg ? `<p class="warn">${esc(msg)}</p>` : ''}
          <button class="btn primary" id="googleBtn">Google로 로그인</button>
        </div>`;
      $('#googleBtn').onclick = async () => {
        try {
          await DB.signIn();
          el.classList.add('hidden');
          resolve();
        } catch (e) {
          console.error(e);
          if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return;
          draw(e.code === 'auth/unauthorized-domain'
            ? '이 주소가 Firebase 승인된 도메인에 없어요. Authentication → 설정 → 승인된 도메인에 추가해 주세요.'
            : '로그인하지 못했어요. 다시 시도해 주세요.');
        }
      };
    };
    el.classList.remove('hidden');
    draw();
  });
}

// 클라우드가 비어 있고 이 기기에 예전(IndexedDB) 기록이 있으면 한 번 옮길지 물어봐요
async function maybeMigrate() {
  if (store.logs.size || store.cafes.size) return;
  let legacy;
  try { legacy = await DB.readLegacy(); } catch { return; }
  if (!legacy) return;
  if (!confirm(`이 기기에 저장된 기록(카페 ${legacy.cafes.length}곳 · 기록 ${legacy.logs.length}개)을 내 계정으로 옮길까요?`)) return;
  try {
    await DB.replaceAll(legacy);
    await loadStore();
    toast('내 계정으로 옮겼어요');
  } catch (e) {
    console.error(e);
    toast('옮기지 못했어요. 인터넷 연결을 확인하고 다시 열어 주세요');
  }
}

/* ---------- 시작 ---------- */
async function init() {
  $('#sheet').addEventListener('click', onSheetClick);
  $('#sheet').addEventListener('submit', onSheetSubmit);
  $('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
  $('#settingsBtn').onclick = openSettings;
  $('#filterBtn').onclick = () => { state.onlyMine = !state.onlyMine; applyFilter(); };
  $('#searchHereBtn').onclick = searchHere;
  $('#locateBtn').onclick = () => locate(false);
  $('#searchForm').onsubmit = e => {
    e.preventDefault();
    $('#searchInput').blur();
    keywordSearch($('#searchInput').value);
  };

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.storage?.persist?.().catch(() => {});

  // 구글 로그인 → 내 기록 불러오기
  const fbConfig = window.CONFIG?.FIREBASE;
  if (!fbConfig?.apiKey) return showFirebaseSetup();
  DB.onError = () => toast('저장에 실패했어요. 인터넷 연결을 확인해 주세요');
  let me;
  try {
    me = await DB.start(fbConfig);
  } catch (e) {
    console.error(e);
    return showFirebaseSetup('Firebase에 연결하지 못했어요. config.js의 FIREBASE 값을 확인해 주세요.');
  }
  if (!me) await showLogin();
  try {
    await loadStore();
  } catch (e) {
    console.error(e);
    toast('기록을 불러오지 못했어요. 인터넷 연결과 Firestore 규칙을 확인해 주세요');
  }
  await maybeMigrate();

  const key = getKey();
  if (!key) return showSetup();
  try {
    await loadKakao(key);
  } catch {
    return showSetup('지도를 불러오지 못했어요. 키가 맞는지, 위 주소를 Web 플랫폼에 등록했는지 확인해 주세요.');
  }

  state.map = new kakao.maps.Map($('#map'), {
    center: new kakao.maps.LatLng(DAEJEON_CITY_HALL.lat, DAEJEON_CITY_HALL.lng),
    level: 4,
  });
  state.ps = new kakao.maps.services.Places();
  kakao.maps.event.addListener(state.map, 'click', closeSheet);

  for (const id of store.cafes.keys()) upsertOverlay(id);
  locate(true);
}

init();
