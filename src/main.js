// Best Inventory — интерфейс. Данные и синхронизация — в Rust (src-tauri), здесь только отображение.
import './styles/app.css';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import {
  createElement, Plus, Search, RefreshCw, Settings2, Minus, Square, Copy, X, Folder, Package, ChevronRight,
  ChevronDown, ChevronLeft, ImagePlus, Camera, Trash2, FolderInput, CalendarClock, LayoutGrid, List, PanelLeft,
  House, ArrowUp, Star, Download, Boxes, Check, WandSparkles, CheckCheck, ClipboardPaste, Upload, SlidersHorizontal,
} from 'lucide';
import { recognize, aiError, lmstudioModels, openrouterFreeVision } from './ai.js';
import { DEFAULT_PROMPT } from './recognize-core.js';
import { checkForUpdates, versionLabel, APP_VERSION, autoCheck, setAutoCheck } from './updater.js';

const ICONS = {
  Plus, Search, RefreshCw, Settings2, Minus, Square, Copy, X, Folder, Package, ChevronRight, ChevronDown, ChevronLeft,
  ImagePlus, Camera, Trash2, FolderInput, CalendarClock, LayoutGrid, List, PanelLeft, House, ArrowUp, Star, Download,
  Boxes, Check, WandSparkles, CheckCheck, ClipboardPaste, Upload, SlidersHorizontal,
};

const isTauri = '__TAURI_INTERNALS__' in window;
const isAndroid = /Android/i.test(navigator.userAgent);
const PHOTO_BASE = /Windows|Android/i.test(navigator.userAgent) ? 'http://photo.localhost' : 'photo://localhost';
const purl = (kind, hash) => `${PHOTO_BASE}/${kind}/${hash}`;
const collator = new Intl.Collator(['uk', 'ru', 'en'], { numeric: true, sensitivity: 'base' });
// Узкий экран — телефон вертикально: карточка вещи открывается поверх списка.
const narrowMq = matchMedia('(max-width: 759px) and (orientation: portrait), (max-width: 599px)');
// Боковая панель выезжает поверх (узкий экран или телефон боком), а не стоит колонкой.
const sideMq = matchMedia('(max-width: 759px) and (orientation: portrait), (max-width: 599px), (orientation: landscape) and (max-height: 520px) and (min-width: 600px) and (max-width: 900px)');
const TAG_COLORS = ['#5aa9ff', '#51cf66', '#fcc419', '#ff6b6b', '#cc5de8', '#ff922b', '#22b8cf', '#94d82d', '#f06595', '#9a9ba3'];

// ---------- Мелочи ----------

/** Иконки строятся один раз, дальше копируются: в длинном списке это заметно быстрее. */
const iconCache = new Map();
function icon(name, size = 18) {
  const key = `${name}/${size}`;
  let svg = iconCache.get(key);
  if (!svg) {
    svg = createElement(ICONS[name]);
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);
    iconCache.set(key, svg);
  }
  return svg.cloneNode(true);
}

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'value') n.value = v;
    else if (k === 'style') n.style.cssText = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c.nodeType ? c : String(c));
  return n;
}

/** Заменяет содержимое узла; вложенные массивы раскрываются, пустые значения пропускаются. */
function put(node, ...kids) {
  node.replaceChildren(...kids.flat(Infinity).filter((c) => c != null && c !== false));
}

const $ = (id) => document.getElementById(id);
const lsGet = (k, d) => { try { const v = localStorage.getItem('bi.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem('bi.' + k, JSON.stringify(v)); } catch { /* без памяти браузера */ } };

function toast(msg, kind = 'ok', ms = 3500) {
  const t = el('div', { class: `toast ${kind}` }, msg);
  $('toasts').append(t);
  setTimeout(() => t.remove(), ms);
}

const pad = (n) => String(n).padStart(2, '0');
function fmtDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || '');
  return m ? `${m[3]}.${m[2]}.${m[1]}` : d;
}
function fmtTime(ms) {
  const d = new Date(ms);
  const today = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === today.toDateString() ? hm : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm}`;
}
const fmtQty = (q) => (Number.isInteger(q) ? String(q) : String(+q.toFixed(3)).replace('.', ','));

/** Срок годности: сколько дней осталось и как это показать. */
function expInfo(d) {
  if (!d) return null;
  const t = Date.parse(d + 'T00:00:00');
  if (Number.isNaN(t)) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const days = Math.round((t - today) / 864e5);
  if (days < 0) return { days, cls: 'bad', text: `просрочено ${-days} дн.` };
  if (days === 0) return { days, cls: 'bad', text: 'истекает сегодня' };
  if (days <= 30) return { days, cls: 'soon', text: `осталось ${days} дн.` };
  return { days, cls: '', text: `до ${fmtDate(d)}` };
}

// ---------- Состояние ----------

const S = {
  items: new Map(),
  kids: new Map(),
  tags: new Map(),
  view: { mode: 'place', place: null, tag: null }, // mode: place | all | expiring | tag
  q: '',
  sel: null,
  cur: null, // открытая в правой панели вещь (полная)
  photoIdx: 0,
  layout: lsGet('layout', 'list'),
  open: new Set(lsGet('open', [])),
  sync: null,
  // Распознавание фото: поставщик, ключи (хранятся только на этом устройстве), «сразу после нового фото».
  ai: { provider: 'gemini', keys: {}, models: {}, lmstudio_url: '', prompt: '', auto: true },
};
// Выделение нескольких вещей (Ctrl, Shift, удержание на телефоне) и перенос «вырезать → вставить».
S.picked = new Set(); // выбранные вещи
S.pickMode = false; // режим выбора на телефоне: касание отмечает, а не открывает
S.anchor = null; // откуда считать диапазон для Shift
S.clip = null; // задача переноса: { ids } — ждёт «Вставить» в открытом месте
S.listIds = [];
S.listFlat = false;
S.listTitle = '';
const PLACEHOLDER = 'Новая вещь';
// Поля карточки, которые можно скрыть в настройках (на этом устройстве).
const OPTIONAL_FIELDS = [
  ['qty', 'Количество'], ['expires', 'Срок годности'], ['bought', 'Куплено'],
  ['warranty', 'Гарантия до'], ['price', 'Цена'], ['barcode', 'Штрихкод'],
];
let hiddenFields = new Set(lsGet('hiddenFields', []));
const shown = (key) => !hiddenFields.has(key);
// Поставщики распознавания: название, подсказка в поле ключа, пояснение в настройках.
// model — модель по умолчанию, если её можно сменить; noKey — ключ не нужен (LM Studio).
const AI = {
  gemini: {
    name: 'Gemini', placeholder: 'Ключ Gemini API',
    hint: 'Gemini (gemini-3.5-flash, Google). Бесплатно — до 5 распознаваний в минуту. Ключ — aistudio.google.com → Get API key.',
  },
  claude: {
    name: 'Claude', placeholder: 'sk-ant-…',
    hint: 'Claude (claude-opus-5-5, Anthropic), платно по запросам. Ключ — console.anthropic.com → API Keys.',
  },
  openrouter: {
    name: 'OpenRouter', placeholder: 'sk-or-…', model: 'google/gemma-4-31b-it:free',
    hint: 'OpenRouter — много моделей по одному ключу. Бесплатные — с «:free» в конце, у них дневной лимит запросов; в подсказках поля модели — только бесплатные, которые понимают фото. Ключ — openrouter.ai → Keys.',
  },
  groq: {
    name: 'Groq', placeholder: 'gsk_…', model: 'qwen/qwen3.8-27b',
    hint: 'Groq — быстрые открытые модели, есть бесплатный план с поминутным и дневным лимитом. Фото понимает qwen/qwen3.8-27b, до 3 фото за раз. Ключ — console.groq.com → API Keys.',
  },
  lmstudio: {
    name: 'LM Studio', noKey: true, model: '',
    hint: 'LM Studio на ПК: фото не уходят из вашей сети, лимитов нет. Скачайте в LM Studio модель, которая понимает фото (значок Vision: Qwen3-VL, Gemma 3/4 и подобные), и запустите сервер: Developer → Start Server. Для телефона включите там «Serve on Local Network» и впишите адрес ПК, например http://192.168.1.10:1234. «Проверить» загрузит список моделей.',
  },
};
const AI_NAMES = Object.fromEntries(Object.entries(AI).map(([k, v]) => [k, v.name]));
const aiKeyOf = () => S.ai.keys?.[S.ai.provider] || '';
const aiModelOf = (p = S.ai.provider) => S.ai.models?.[p] || AI[p].model || '';
/** Можно ли распознавать: есть ключ, а для LM Studio — выбрана модель. */
const aiReady = (p = S.ai.provider) => (AI[p].noKey ? !!aiModelOf(p) : !!S.ai.keys?.[p]);

const kidsOf = (id) => S.kids.get(id || '') || [];
const isContainer = (id) => kidsOf(id).length > 0;

function pathOf(id) {
  const out = [];
  let cur = S.items.get(id)?.parent_id;
  let guard = 0;
  while (cur && S.items.has(cur) && guard++ < 200) {
    out.unshift(S.items.get(cur));
    cur = S.items.get(cur).parent_id;
  }
  return out;
}
function pathText(id) {
  let t = S.paths?.get(id);
  if (t == null) {
    t = pathOf(id).map((i) => i.name).join(' › ') || 'Дом';
    S.paths?.set(id, t);
  }
  return t;
}

function descendants(id) {
  const out = new Set();
  const stack = [id];
  while (stack.length) {
    const x = stack.pop();
    for (const k of kidsOf(x)) if (!out.has(k)) { out.add(k); stack.push(k); }
  }
  return out;
}

async function refresh() {
  const snap = await invoke('snapshot');
  S.items = new Map(snap.items.map((i) => [i.id, i]));
  S.tags = new Map(snap.tags.sort((a, b) => collator.compare(a.name, b.name)).map((t) => [t.id, t]));
  S.kids = new Map();
  for (const it of snap.items) {
    const p = it.parent_id && S.items.has(it.parent_id) ? it.parent_id : '';
    if (!S.kids.has(p)) S.kids.set(p, []);
    S.kids.get(p).push(it.id);
  }
  for (const list of S.kids.values()) list.sort(byName);
  // Заготовки для поиска и списков: считаются раз на обновление данных, а не на каждую букву.
  S.hay = new Map(snap.items.map((i) => [i.id, `${i.name}\n${i.note}\n${i.barcode}`.toLowerCase()]));
  S.paths = new Map();
  S.allSorted = null;
  if (S.view.place && !S.items.has(S.view.place)) S.view.place = null;
  if (S.view.tag && !S.tags.has(S.view.tag)) S.view = { mode: 'place', place: null, tag: null };
  renderTop();
  renderSide();
  renderList();
  if (S.filtersOpen) renderFilters();
}
const byName = (a, b) => collator.compare(S.items.get(a).name, S.items.get(b).name);
/** Места (то, во что что-то вложено) — первыми. */
const byKind = (a, b) => (isContainer(b) - isContainer(a)) || byName(a, b);

// ---------- Верхняя строка ----------

let searchInput;
let searchTimer = null;
/** Поиск запускается, когда пауза в наборе: не на каждую букву. */
function applySearch(now = false) {
  clearTimeout(searchTimer);
  const run = () => {
    if (S.q === searchInput.value) return;
    S.q = searchInput.value;
    renderList({ top: true });
  };
  if (now) run(); else searchTimer = setTimeout(run, isAndroid ? 250 : 120);
}
// Поиск свёрнут в иконку; по нажатию разворачивается строка ввода.
// Пустая строка сворачивается обратно, когда из неё уходят.
let searchBox;
function openSearch(select = false) {
  searchBox.classList.remove('collapsed');
  searchInput.focus();
  if (select) searchInput.select();
}
function collapseSearch() {
  if (!searchInput.value) searchBox.classList.add('collapsed');
}
function clearSearch() {
  searchInput.value = '';
  applySearch(true);
  searchInput.blur();
  collapseSearch();
}
function renderTop() {
  const bar = $('topbar');
  if (!bar.firstChild) {
    searchInput = el('input', {
      type: 'search', placeholder: 'Поиск: название, заметка, штрихкод', spellcheck: 'false', enterkeyhint: 'search',
      onInput: () => applySearch(),
      onKeydown: (e) => {
        if (e.key === 'Enter') { applySearch(true); if (isAndroid) searchInput.blur(); }
        if (e.key === 'Escape') clearSearch();
      },
      // Задержка: чтобы успело сработать нажатие на крестик.
      onBlur: () => setTimeout(collapseSearch, 150),
    });
    searchBox = el('div', { class: 'search collapsed' },
      el('button', { class: 'search-ico', title: 'Поиск (Ctrl+F)', onClick: () => openSearch() }, icon('Search', 18)),
      searchInput,
      el('button', { class: 'search-x', title: 'Очистить поиск (Esc)', onClick: clearSearch }, icon('X', 16)));
    bar.append(
      el('button', { class: 'tbtn', title: 'Левая панель', onClick: toggleSide }, icon('PanelLeft')),
      el('div', { class: 'brand' }, 'Best Inventory'),
      searchBox,
      el('button', { class: 'tbtn filter-btn', id: 'filter-btn', title: 'Фильтры поиска', onClick: toggleFilters }),
      el('div', { class: 'spacer' }),
      el('button', { class: 'tbtn primary', title: 'Добавить вещь (Ctrl+N)', onClick: () => newItem() }, icon('Plus'), el('span', { class: 't' }, 'Добавить')),
      el('button', { class: 'tbtn sync-btn', id: 'sync-btn', title: 'Синхронизировать', onClick: syncNow }, icon('RefreshCw', 18)),
      el('button', { class: 'tbtn', title: 'Настройки', onClick: openSettings }, icon('Settings2')),
    );
    setupWindowFrame(bar);
  }
  renderSyncButton();
  renderFilterButton();
}

// Синхронизация — по кнопке и при запуске. Иконка крутится, пока идёт обмен
// (не меньше секунды, чтобы нажатие было заметно, даже если соседей нет).
let syncAsked = 0;
let spinUntil = 0;
function syncNow() {
  syncAsked = Date.now();
  spinUntil = syncAsked + 1000;
  renderSyncButton();
  setTimeout(renderSyncButton, 1050);
  invoke('sync_now').catch((e) => toast(String(e), 'err'));
}

function renderSyncButton() {
  const st = S.sync;
  const b = $('sync-btn');
  if (!b || !st) return;
  const online = st.peers.filter((p) => p.online && p.same);
  b.classList.toggle('busy', st.busy || Date.now() < spinUntil);
  b.classList.toggle('ok', online.length > 0);
  b.title = (st.busy ? 'Идёт синхронизация. ' : 'Синхронизировать. ')
    + (online.length ? `В сети: ${online.map((p) => p.name).join(', ')}` : 'Устройств с этим ключом в сети не видно');
  // Итог синхронизации, запущенной кнопкой.
  if (syncAsked && !st.busy && st.last_round && st.last_round >= syncAsked) {
    const asked = syncAsked;
    syncAsked = 0;
    const ok = st.peers.filter((p) => p.same && p.last_ok && p.last_ok >= asked);
    const bad = st.peers.filter((p) => p.same && p.error && !ok.includes(p));
    if (ok.length) toast(`Синхронизировано: ${ok.map((p) => p.name).join(', ')}`, 'ok');
    else if (bad.length) toast(`Не удалось: ${bad.map((p) => `${p.name || p.addr} — ${p.error}`).join('; ')}`, 'err', 7000);
    else toast('Устройств с этим ключом в сети не найдено.', 'warn', 5000);
  }
}

function toggleSide() {
  if (sideMq.matches) document.body.classList.toggle('side-open');
  else {
    document.body.classList.toggle('side-hidden');
    lsSet('sideHidden', document.body.classList.contains('side-hidden'));
  }
}

function setupWindowFrame(bar) {
  if (!isTauri || isAndroid) return;
  const win = getCurrentWindow();
  const winBtn = (cls, title, name, onClick) => el('button', { class: `win-btn ${cls}`, title, tabindex: '-1', onClick }, icon(name, 16));
  bar.append(el('div', { class: 'win-controls' },
    winBtn('min', 'Свернуть', 'Minus', () => win.minimize()),
    winBtn('max', 'Развернуть', 'Square', () => win.toggleMaximize()),
    winBtn('close', 'Закрыть', 'X', () => win.close())));
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, label, .search')) return;
    if (e.detail === 2) win.toggleMaximize();
    else win.startDragging();
  });
}

// ---------- Левая панель ----------

// Куда возвращает «Назад»: предыдущие места и разделы (своя история, без истории браузера).
const navStack = [];

function go(view, push = true) {
  if (push) {
    navStack.push(S.view);
    if (navStack.length > 100) navStack.shift();
  }
  S.view = { mode: 'place', place: null, tag: null, ...view };
  if (S.q) { S.q = ''; searchInput.value = ''; collapseSearch(); }
  // Телефон вертикально: карточка лежит поверх списка — переход к месту её закрывает.
  if (narrowMq.matches) closeDetail();
  // Переход к месту или разделу выходит из поиска по фильтрам.
  if (filterCount() || S.f.sort !== 'name' || S.filtersOpen) { S.f = { ...F0 }; S.filtersOpen = false; renderFilters(); }
  document.body.classList.remove('side-open');
  renderSide();
  renderList({ top: true });
}

function renderSide() {
  const side = $('sidebar');
  const scroll = side.scrollTop;
  const v = S.view;
  const all = S.items.size;
  let expCount = 0;
  for (const it of S.items.values()) { const e = expInfo(it.expires); if (e && e.cls) expCount++; }
  const nav = (active, ic, name, count, onClick, extra) => el('button', { class: 'nav' + (active ? ' active' : ''), onClick },
    extra, ic, el('span', { class: 'n' }, name), count != null ? el('span', { class: 'c' }, count) : null);

  const tree = [];
  const walk = (id, depth) => {
    const conts = kidsOf(id).filter(isContainer);
    for (const c of conts) {
      const it = S.items.get(c);
      const sub = kidsOf(c).filter(isContainer).length > 0;
      const opened = S.open.has(c);
      const chev = el('span', { class: 'chev' }, sub ? icon(opened ? 'ChevronDown' : 'ChevronRight', 14) : null);
      chev.addEventListener('click', (e) => {
        e.stopPropagation();
        if (opened) S.open.delete(c); else S.open.add(c);
        lsSet('open', [...S.open]);
        renderSide();
      });
      const b = nav(v.mode === 'place' && v.place === c && !S.q, icon('Folder', 16), it.name, kidsOf(c).length, () => { go({ place: c }); select(c, { silentNarrow: true }); }, chev);
      b.style.paddingLeft = `${10 + depth * 14}px`;
      tree.push(b);
      if (sub && opened) walk(c, depth + 1);
    }
  };
  walk('', 0);

  put(side, 
    el('div', { class: 'section-label' }, 'Обзор'),
    nav(v.mode === 'place' && !v.place && !S.q, icon('House', 16), 'Дом', kidsOf('').length, () => go({})),
    nav(v.mode === 'all' && !S.q, icon('Boxes', 16), 'Все вещи', all, () => go({ mode: 'all' })),
    nav(v.mode === 'expiring' && !S.q, icon('CalendarClock', 16), 'Срок годности', expCount || null, () => go({ mode: 'expiring' })),
    tree.length ? el('div', { class: 'section-label' }, 'Места') : null,
    tree,
    S.tags.size ? el('div', { class: 'section-label' }, 'Теги') : null,
    [...S.tags.values()].map((t) => {
      let n = 0;
      for (const it of S.items.values()) if (it.tags.includes(t.id)) n++;
      return nav(v.mode === 'tag' && v.tag === t.id && !S.q, el('span', { class: 'swatch', style: `background:${t.color || '#9a9ba3'}` }), t.name, n, () => go({ mode: 'tag', tag: t.id }));
    }),
  );
  side.scrollTop = scroll;
}

// ---------- Расширенный поиск: фильтры ----------

const F0 = { scope: 'all', place: null, kind: 'any', exp: 'any', photo: 'any', tags: [], sort: 'name' };
S.f = { ...F0 };
S.filtersOpen = false;

/** Сколько фильтров включено (сортировка не считается). */
function filterCount() {
  const f = S.f;
  return (f.scope === 'here' ? 1 : 0) + (f.kind !== 'any' ? 1 : 0) + (f.exp !== 'any' ? 1 : 0)
    + (f.photo !== 'any' ? 1 : 0) + (f.tags.length ? 1 : 0);
}
// Поиск — есть текст запроса, включён фильтр или выбран другой порядок (тогда — все вещи по порядку).
const searching = () => !!S.q.trim() || filterCount() > 0 || S.f.sort !== 'name';

function resetFilters() {
  S.f = { ...F0 };
  renderFilters();
  renderList({ top: true });
}

/** Подходит ли вещь под фильтры (без текста запроса). */
function passFilters(it, here) {
  const f = S.f;
  if (here && !here.has(it.id)) return false;
  const cont = isContainer(it.id);
  if (f.kind === 'item' && cont) return false;
  if (f.kind === 'place' && !cont) return false;
  if (f.photo === 'yes' && !it.thumb) return false;
  if (f.photo === 'no' && it.thumb) return false;
  if (f.exp !== 'any') {
    const e = expInfo(it.expires);
    if (f.exp === 'none' && e) return false;
    if (f.exp === 'has' && !e) return false;
    if (f.exp === 'bad' && e?.cls !== 'bad') return false;
    if (f.exp === 'soon' && !(e && e.days >= 0 && e.days <= 30)) return false;
  }
  if (f.tags.length && !f.tags.some((t) => it.tags.includes(t))) return false;
  return true;
}

/** Порядок результатов: по названию (совпадения в названии выше), по сроку или недавние. */
function sortHits(hits, q) {
  const s = S.f.sort;
  if (s === 'exp') {
    hits.sort((a, b) => {
      const ea = S.items.get(a).expires || '9999';
      const eb = S.items.get(b).expires || '9999';
      return ea.localeCompare(eb) || byName(a, b);
    });
  } else if (s === 'upd') {
    hits.sort((a, b) => S.items.get(b).upd - S.items.get(a).upd);
  } else if (q) {
    const inName = new Map(hits.map((id) => [id, S.items.get(id).name.toLowerCase().includes(q)]));
    hits.sort((a, b) => (inName.get(b) - inName.get(a)) || byName(a, b));
  } else hits.sort(byName);
  return hits;
}

/** Поиск по тексту и фильтрам. */
function searchList() {
  const q = S.q.trim().toLowerCase();
  const words = q ? q.split(/\s+/) : [];
  const here = S.f.scope === 'here' && S.f.place ? descendants(S.f.place) : null;
  const hits = [];
  for (const it of S.items.values()) {
    if (words.length) {
      const hay = S.hay.get(it.id);
      if (!words.every((w) => hay.includes(w))) continue;
    }
    if (passFilters(it, here)) hits.push(it.id);
  }
  const parts = [];
  if (q) parts.push(`«${S.q.trim()}»`);
  const n = filterCount();
  if (n) parts.push(`фильтры: ${n}`);
  if (S.f.sort !== 'name') parts.push(S.f.sort === 'exp' ? 'по сроку' : 'недавние');
  return { ids: sortHits(hits, q), flat: true, title: `Поиск: ${parts.join(', ')}` };
}

/** Кнопка фильтров у поиска: число включённых фильтров. */
function renderFilterButton() {
  const b = $('filter-btn');
  if (!b) return;
  const n = filterCount();
  b.classList.toggle('active', S.filtersOpen);
  b.classList.toggle('on', n > 0);
  put(b, icon('SlidersHorizontal', 18), n ? el('span', { class: 'badge' }, n) : null);
}

function toggleFilters() {
  S.filtersOpen = !S.filtersOpen;
  // Открыли фильтры в месте — «в этом месте» относится к нему.
  if (S.filtersOpen && S.f.scope === 'all' && S.view.mode === 'place') S.f.place = S.view.place;
  renderFilters();
}

/** Панель фильтров над списком. */
function renderFilters() {
  const box = $('filters');
  renderFilterButton();
  if (!box) return;
  box.hidden = !S.filtersOpen;
  if (!S.filtersOpen) return;
  const f = S.f;
  const set = (patch) => { Object.assign(S.f, patch); renderFilters(); renderList({ top: true }); };
  const seg = (key, options) => el('div', { class: 'seg' }, options.map(([v, label]) => el('button', {
    class: 'seg-btn' + (f[key] === v ? ' on' : ''), onClick: () => set({ [key]: v }),
  }, label)));
  const herePlace = f.place && S.items.get(f.place);
  const row = (label, ...kids) => el('div', { class: 'frow' }, el('span', { class: 'flabel' }, label), ...kids);
  put(box,
    row('Где', seg('scope', [['all', 'Везде'], ...(herePlace ? [['here', `В «${herePlace.name}»`]] : [])])),
    row('Что', seg('kind', [['any', 'Всё'], ['item', 'Вещи'], ['place', 'Места']])),
    row('Срок', seg('exp', [['any', 'Любой'], ['bad', 'Просрочено'], ['soon', '≤ 30 дней'], ['has', 'Есть срок'], ['none', 'Без срока']])),
    row('Фото', seg('photo', [['any', 'Любые'], ['yes', 'С фото'], ['no', 'Без фото']])),
    S.tags.size ? row('Теги', el('div', { class: 'chips' }, [...S.tags.values()].map((t) => el('button', {
      class: 'chip' + (f.tags.includes(t.id) ? ' on' : ''),
      onClick: () => set({ tags: f.tags.includes(t.id) ? f.tags.filter((x) => x !== t.id) : [...f.tags, t.id] }),
    }, el('span', { class: 'swatch', style: `background:${t.color}` }), t.name)))) : null,
    row('Порядок', seg('sort', [['name', 'По названию'], ['exp', 'По сроку'], ['upd', 'Недавние']])),
    el('div', { class: 'frow' },
      el('span', { class: 'flabel' }),
      el('button', { class: 'btn small', disabled: !filterCount() && f.sort === 'name', onClick: resetFilters }, 'Сбросить'),
      el('button', { class: 'btn small', onClick: toggleFilters }, 'Скрыть')));
}

// ---------- Список ----------

function currentList() {
  if (searching()) return searchList();
  const v = S.view;
  if (v.mode === 'all') {
    S.allSorted ??= [...S.items.keys()].sort(byName);
    return { ids: S.allSorted, flat: true, title: 'Все вещи' };
  }
  if (v.mode === 'expiring') {
    const ids = [...S.items.values()].filter((i) => expInfo(i.expires)).sort((a, b) => a.expires.localeCompare(b.expires)).map((i) => i.id);
    return { ids, flat: true, title: 'Срок годности' };
  }
  if (v.mode === 'tag') {
    const ids = [...S.items.values()].filter((i) => i.tags.includes(v.tag)).map((i) => i.id).sort(byName);
    return { ids, flat: true, title: `Тег: ${S.tags.get(v.tag)?.name || ''}` };
  }
  return { ids: [...kidsOf(v.place)].sort(byKind), flat: false };
}

// Строки списка создаются порциями по мере прокрутки: на телефоне тысяча строк сразу — это секунды.
const CHUNK = 60;
let listMore = null; // дорисовать следующую порцию, если низ списка близко
let rowEls = new Map();

/** Перерисовывает список. top — прокрутить в начало (новый поиск или другое место). */
function renderList(opts = {}) {
  const { ids, flat, title } = currentList();
  S.listIds = ids;
  S.listFlat = flat;
  S.listTitle = title;
  // Выбранное, которого больше нет в этом списке, — снять.
  if (S.picked.size) {
    const here = new Set(ids);
    for (const id of S.picked) if (!here.has(id)) S.picked.delete(id);
    if (!S.picked.size) S.pickMode = false;
  }
  renderHead();
  renderClip();
  const v = S.view;

  const list = $('list');
  const scroll = opts.top ? 0 : list.scrollTop;
  listMore = null;
  rowEls = new Map();
  if (!ids.length) {
    put(list, el('div', { class: 'empty' },
      searching() ? 'Ничего не найдено. Измените запрос или фильтры.'
        : S.items.size === 0 ? 'Пока пусто. Нажмите «Добавить» или перенесите вещи из Home Organizer: Настройки → Импорт.'
          : v.mode === 'expiring' ? 'Ни у одной вещи не указан срок годности.'
            : 'Здесь ничего нет. «Добавить» положит новую вещь сюда.'));
    return;
  }
  const grid = S.layout === 'grid';
  const box = grid ? el('div', { class: 'grid' }) : document.createDocumentFragment();
  const sentinel = el('div', { class: 'more' });
  let done = 0;
  const more = (n) => {
    const frag = document.createDocumentFragment();
    for (const id of ids.slice(done, done + n)) {
      const node = grid ? tile(id, flat) : row(id, flat);
      rowEls.set(id, node);
      frag.append(node);
    }
    done = Math.min(ids.length, done + n);
    (grid ? box : list).insertBefore(frag, grid ? null : sentinel);
    if (done >= ids.length) { sentinel.remove(); listMore = null; }
  };
  if (grid) put(list, box, sentinel);
  else put(list, sentinel);
  more(CHUNK);
  // Вернуть прежнюю прокрутку: дорисовываем, пока не хватит высоты.
  while (scroll && done < ids.length && list.scrollHeight < scroll + list.clientHeight * 2) more(CHUNK);
  list.scrollTop = scroll;
  if (done < ids.length) {
    listMore = () => {
      while (listMore && list.scrollTop + list.clientHeight * 2 > list.scrollHeight) more(CHUNK);
    };
  }
}

/** Шапка списка: путь и вид — или, если что-то выбрано, панель выбора с кнопкой переноса. */
function renderHead() {
  const head = $('listhead');
  const v = S.view;
  const flat = S.listFlat;
  if (S.picked.size) {
    put(head,
      el('button', { class: 'tbtn', title: 'Снять выбор (Esc)', onClick: clearPicks }, icon('X')),
      el('div', { class: 'crumbs' }, el('span', { class: 'crumb last' }, `Выбрано: ${S.picked.size}`)),
      el('button', { class: 'tbtn', title: 'Выбрать всё в списке (Ctrl+A)', onClick: pickAll }, icon('CheckCheck'), el('span', { class: 't' }, 'Все')),
      el('button', { class: 'tbtn primary', title: 'Перенести выбранное: откройте место и нажмите «Вставить»', onClick: () => startMove([...S.picked]) },
        icon('FolderInput'), el('span', { class: 't' }, 'Перенести')));
    head.classList.add('picking');
    return;
  }
  head.classList.remove('picking');
  const crumbs = el('div', { class: 'crumbs' });
  if (flat) crumbs.append(el('span', { class: 'crumb last' }, S.listTitle));
  else {
    const chain = v.place ? [...pathOf(v.place), S.items.get(v.place)] : [];
    crumbs.append(el('button', { class: 'crumb' + (chain.length ? '' : ' last'), onClick: () => go({}) }, 'Дом'));
    chain.forEach((it, i) => {
      crumbs.append(icon('ChevronRight', 14), el('button', {
        class: 'crumb' + (i === chain.length - 1 ? ' last' : ''),
        onClick: () => { go({ place: it.id }); select(it.id, { silentNarrow: true }); },
      }, it.name));
    });
    crumbs.querySelectorAll('svg').forEach((x) => x.classList.add('crumb-sep'));
  }
  const setLayout = (l) => { S.layout = l; lsSet('layout', l); renderList(); };
  put(head,
    !flat && v.place ? el('button', { class: 'tbtn', title: 'На уровень выше', onClick: () => {
      const up = S.items.get(v.place)?.parent_id;
      go({ place: up && S.items.has(up) ? up : null });
    } }, icon('ArrowUp')) : null,
    crumbs,
    el('span', { class: 'count' }, `${S.listIds.length}`),
    el('button', { class: 'tbtn' + (S.layout === 'list' ? ' active' : ''), title: 'Списком', onClick: () => setLayout('list') }, icon('List')),
    el('button', { class: 'tbtn' + (S.layout === 'grid' ? ' active' : ''), title: 'Плиткой', onClick: () => setLayout('grid') }, icon('LayoutGrid')),
  );
}

// ---------- Выбор нескольких вещей и перенос ----------

/** Перерисовать то, что зависит от выбора: отметки в списке и шапку. */
function updatePicks() {
  if (!S.picked.size) S.pickMode = false;
  markSelected();
  renderHead();
}
function togglePick(id) {
  if (S.picked.has(id)) S.picked.delete(id); else S.picked.add(id);
  S.anchor = id;
  updatePicks();
}
/** Shift: всё от якоря до этой вещи (по порядку в списке). */
function rangePick(id, add) {
  const ids = S.listIds;
  const from = ids.indexOf(S.anchor ?? id);
  const to = ids.indexOf(id);
  if (to < 0) return;
  const [lo, hi] = from < 0 ? [to, to] : [Math.min(from, to), Math.max(from, to)];
  if (!add) S.picked.clear();
  for (const x of ids.slice(lo, hi + 1)) S.picked.add(x);
  updatePicks();
}
function pickAll() {
  for (const id of S.listIds) S.picked.add(id);
  updatePicks();
}
function clearPicks() {
  S.picked.clear();
  S.pickMode = false;
  updatePicks();
}

let suppressClick = false;
/** Щелчок по строке: Ctrl — отметить, Shift — диапазон, в режиме выбора — отметить, иначе открыть. */
function onRowClick(e, id) {
  if (suppressClick) { suppressClick = false; return; }
  const mod = e.ctrlKey || e.metaKey;
  // Первый Ctrl/Shift-щелчок берёт в выбор и открытую сейчас вещь, как в проводнике.
  if ((mod || e.shiftKey) && !S.picked.size && S.sel && S.sel !== id && S.listIds.includes(S.sel)) {
    S.picked.add(S.sel);
    S.anchor ??= S.sel;
  }
  if (e.shiftKey) { rangePick(id, mod); return; }
  if (mod) { togglePick(id); return; }
  if (S.pickMode) { togglePick(id); return; }
  if (S.picked.size) clearPicks();
  S.anchor = id;
  pick(id, S.listFlat);
}

/** Строки списка: щелчки и удержание пальцем — один обработчик на весь список. */
function bindListPointer() {
  const list = $('list');
  const rowOf = (e) => e.target.closest?.('[data-id]');
  list.addEventListener('click', (e) => {
    const r = rowOf(e);
    if (r) onRowClick(e, r.dataset.id);
  });
  // Shift-щелчок не выделяет текст.
  list.addEventListener('mousedown', (e) => { if (e.shiftKey && rowOf(e)) e.preventDefault(); });
  let timer = null;
  let start = null;
  list.addEventListener('pointerdown', (e) => {
    suppressClick = false;
    if (e.pointerType === 'mouse') return;
    const r = rowOf(e);
    if (!r) return;
    start = { x: e.clientX, y: e.clientY };
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      suppressClick = true; // касание, которое придёт следом, уже отработано
      S.pickMode = true;
      const id = r.dataset.id;
      if (!S.picked.has(id)) S.picked.add(id);
      S.anchor = id;
      updatePicks();
      navigator.vibrate?.(25);
    }, 450);
  });
  list.addEventListener('pointermove', (e) => {
    if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) { clearTimeout(timer); timer = null; }
  });
  for (const t of ['pointerup', 'pointercancel']) list.addEventListener(t, () => { clearTimeout(timer); timer = null; });
  // Удержание на телефоне вызывает меню браузера — оно не нужно.
  list.addEventListener('contextmenu', (e) => { if (rowOf(e) && e.pointerType !== 'mouse') e.preventDefault(); });
}

/** Начать перенос: вещи «вырезаны», внизу появляется задача «Вставить». */
function startMove(ids) {
  ids = ids.filter((id) => S.items.has(id));
  if (!ids.length) return;
  S.clip = { ids };
  S.picked.clear();
  S.pickMode = false;
  updatePicks();
  renderClip();
  if (narrowMq.matches) closeDetail();
  toast('Откройте место и нажмите «Вставить». Отменить — правой кнопкой мыши или удержанием на задаче.', 'info', 5000);
}

function cancelMove() {
  S.clip = null;
  renderClip();
}

/** Куда вставлять: открытое место (null — «Дом»). undefined — сейчас не место (поиск, теги, все вещи). */
function pasteTarget() {
  if (S.q || S.view.mode !== 'place') return undefined;
  return S.view.place || null;
}

async function pasteHere() {
  const clip = S.clip;
  const dest = pasteTarget();
  if (!clip || dest === undefined) return;
  let moved = 0;
  const errors = [];
  for (const id of clip.ids) {
    const it = S.items.get(id);
    if (!it || (it.parent_id || null) === dest) continue;
    try {
      await invoke('move_item', { id, parentId: dest });
      moved++;
      if (S.cur?.id === id) S.cur.parent_id = dest;
    } catch (e) { errors.push(`${it.name}: ${e}`); }
  }
  S.clip = null;
  await refresh();
  if (S.cur && clip.ids.includes(S.cur.id)) renderDetail();
  const where = dest ? S.items.get(dest)?.name : 'Дом';
  if (errors.length) toast(`Не перенесено: ${errors.join('; ')}`, 'err', 8000);
  if (moved) toast(`Перенесено в «${where}»: ${moved}`);
  else if (!errors.length) toast('Всё уже лежит здесь.', 'info');
}

/** Задача переноса внизу экрана: «Вставить сюда» и отмена (крестик, правая кнопка мыши, удержание). */
function renderClip() {
  let box = $('clip');
  const clip = S.clip;
  if (clip) clip.ids = clip.ids.filter((id) => S.items.has(id));
  if (!clip || !clip.ids.length) { S.clip = null; box?.remove(); return; }
  if (!box) {
    box = el('div', { id: 'clip', class: 'clip', title: 'Правая кнопка мыши или удержание — отменить перенос' });
    box.addEventListener('contextmenu', (e) => { e.preventDefault(); cancelMove(); });
    document.body.append(box);
  }
  const dest = pasteTarget();
  // Нельзя положить вещь в неё саму или во что-то, что лежит внутри неё.
  let inside = false;
  if (dest) for (const id of clip.ids) if (id === dest || descendants(id).has(dest)) { inside = true; break; }
  const names = clip.ids.slice(0, 2).map((id) => S.items.get(id).name).join(', ') + (clip.ids.length > 2 ? ` и ещё ${clip.ids.length - 2}` : '');
  const where = dest === undefined ? null : dest ? S.items.get(dest)?.name : 'Дом';
  put(box,
    el('div', { class: 'clip-info' }, icon('FolderInput', 18),
      el('div', { class: 'clip-text' },
        el('div', { class: 'clip-title' }, `Перенос: ${clip.ids.length}`),
        el('div', { class: 'clip-names' }, names))),
    el('button', {
      class: 'btn primary', disabled: dest === undefined || inside,
      title: dest === undefined ? 'Откройте место, куда переложить' : inside ? 'Нельзя положить вещь в неё саму' : `Вставить в «${where}»`,
      onClick: pasteHere,
    }, icon('ClipboardPaste', 16), dest === undefined ? 'Откройте место' : inside ? 'Сюда нельзя' : `Вставить в «${where}»`),
    el('button', { class: 'tbtn', title: 'Отменить перенос', onClick: cancelMove }, icon('X')));
}

/** Выделение в списке без перерисовки всего списка. */
function markSelected() {
  for (const [id, node] of rowEls) {
    node.classList.toggle('sel', id === S.sel);
    node.classList.toggle('picked', S.picked.has(id));
  }
}

function thumbEl(it, cls, size = 20) {
  const box = el('div', { class: cls });
  if (it.thumb) box.append(el('img', { src: purl('thumb', it.thumb), loading: 'lazy', alt: '', draggable: 'false' }));
  else box.append(icon(isContainer(it.id) ? 'Folder' : 'Package', size));
  return box;
}

function row(id, flat) {
  const it = S.items.get(id);
  const exp = expInfo(it.expires);
  const n = kidsOf(id).length;
  return el('div', {
    class: `row${S.sel === id ? ' sel' : ''}${S.picked.has(id) ? ' picked' : ''}${exp?.cls ? ' stripe-' + exp.cls : ''}`,
    'data-id': id,
  },
  thumbEl(it, 'thumb'),
  el('div', { class: 'body' },
    el('div', { class: 'name' }, it.name),
    flat ? el('div', { class: 'path' }, pathText(id)) : null),
  el('div', { class: 'meta' },
    it.tags.length ? el('span', { class: 'tagdots' }, it.tags.map((t) => S.tags.get(t)).filter(Boolean).map((t) => el('span', { class: 'swatch', style: `background:${t.color}`, title: t.name }))) : null,
    exp ? el('span', { class: exp.cls ? 'exp-' + exp.cls : '' }, exp.text) : null,
    it.qty !== 1 ? el('span', {}, `× ${fmtQty(it.qty)}${it.unit ? ' ' + it.unit : ''}`) : null,
    n ? el('span', { title: 'Внутри' }, `${n}`) : null,
    n ? icon('ChevronRight', 16) : null));
}

function tile(id, flat) {
  const it = S.items.get(id);
  const exp = expInfo(it.expires);
  const n = kidsOf(id).length;
  return el('div', {
    class: `tile${S.sel === id ? ' sel' : ''}${S.picked.has(id) ? ' picked' : ''}${exp?.cls ? ' stripe-' + exp.cls : ''}`,
    title: flat ? `${pathText(id)} › ${it.name}` : it.name,
    'data-id': id,
  },
  thumbEl(it, 'img', 32),
  el('div', { class: 'cap' }, n ? icon('Folder', 14) : null, el('span', { class: 'n' }, it.name),
    n ? el('span', { class: 'c' }, n) : it.qty !== 1 ? el('span', { class: 'c' }, `×${fmtQty(it.qty)}`) : null));
}

/** Нажатие на вещь в списке: место открывается (и показывается справа), вещь — показывается справа. */
function pick(id, flat) {
  if (!flat && isContainer(id)) {
    go({ place: id });
    select(id, { silentNarrow: true });
  } else select(id);
}

// ---------- Правая панель ----------

let saveTimer = null;
let saveChain = Promise.resolve();
let stateEl = null;
const setState = (t) => { if (stateEl) stateEl.textContent = t; };

function scheduleSave() {
  clearTimeout(saveTimer);
  setState('…');
  saveTimer = setTimeout(saveNow, 600);
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const c = S.cur;
  if (!c) return saveChain;
  if (!c.name.trim()) { setState('Введите название'); return saveChain; }
  saveChain = saveChain.then(async () => {
    try {
      const id = await invoke('save_item', {
        item: {
          id: c.id, parent_id: c.parent_id, name: c.name, note: c.note, qty: Number(c.qty) || 0, unit: c.unit,
          price: c.price === '' || c.price == null ? null : Number(c.price), barcode: c.barcode,
          expires: c.expires, bought: c.bought, warranty: c.warranty, tags: c.tags,
        },
      });
      if (!c.id) { c.id = id; if (S.cur === c) S.sel = id; }
      if (S.cur === c) setState('Сохранено');
      await refresh();
    } catch (e) {
      setState('');
      toast(String(e), 'err', 6000);
    }
  });
  return saveChain;
}

async function flushSave() {
  if (saveTimer) await saveNow();
  else await saveChain;
}

async function select(id, opts = {}) {
  await flushSave();
  try {
    const full = await invoke('get_item', { id });
    S.sel = id;
    S.cur = full;
    S.photoIdx = 0;
  } catch (e) {
    toast(String(e), 'err');
    return;
  }
  markSelected();
  renderDetail();
  if (narrowMq.matches && !opts.silentNarrow) document.body.classList.add('detail-open');
}

async function newItem() {
  await flushSave();
  const v = S.view;
  S.sel = null;
  S.cur = {
    id: null, parent_id: v.mode === 'place' ? v.place : null, name: '', note: '', qty: 1, unit: '', price: null,
    barcode: '', expires: '', bought: '', warranty: '', tags: v.mode === 'tag' ? [v.tag] : [], photos: [],
  };
  S.photoIdx = 0;
  markSelected();
  renderDetail();
  document.body.classList.add('detail-open');
  $('detail').querySelector('.inp.big')?.focus();
}

function closeDetail() {
  document.body.classList.remove('detail-open');
}

function renderDetail() {
  const d = $('detail');
  const c = S.cur;
  if (!c) {
    stateEl = null;
    put(d, 
      el('div', { class: 'dhead' }, el('div', { class: 'section-label' }, 'Вещь')),
      el('div', { class: 'dempty' }, 'Выберите вещь в списке, чтобы увидеть и изменить её. Новая вещь — кнопка «Добавить» или Ctrl+N.'));
    return;
  }
  const field = (label, key, attrs = {}, wide = false) => {
    const inp = el(attrs.tag || 'input', {
      class: 'inp' + (attrs.big ? ' big' : ''), type: attrs.type || 'text', value: c[key] ?? '',
      step: attrs.step, inputmode: attrs.inputmode, placeholder: attrs.placeholder, rows: attrs.rows,
      onInput: (e) => { c[key] = e.target.value; scheduleSave(); if (attrs.onChange) attrs.onChange(); },
    });
    if (attrs.tag === 'textarea') inp.removeAttribute('type');
    return el('div', { class: 'f' + (wide ? ' wide' : '') }, el('label', {}, label), inp, attrs.hint || null);
  };

  const photos = c.photos || [];
  stateEl = el('span', { class: 'state' }, c.id ? '' : 'Новая');
  const cont = c.id && isContainer(c.id);
  const head = el('div', { class: 'dhead' },
    el('button', { class: 'tbtn only-narrow', title: 'Назад к списку', onClick: closeDetail }, icon('ChevronLeft')),
    el('div', { class: 'section-label' }, cont ? 'Место' : 'Вещь'),
    stateEl,
    el('div', { class: 'spacer' }),
    photos.length ? el('button', {
      class: 'tbtn', disabled: c.busyAi, title: 'Заполнить название, срок годности и остальное по фото',
      onClick: () => runRecognize(c, true),
    }, icon('WandSparkles'), el('span', { class: 't' }, c.busyAi ? 'Распознаю…' : 'Распознать')) : null,
    c.id ? el('button', { class: 'tbtn', title: 'Дублировать: копия рядом, с теми же полями, тегами и фото', onClick: () => duplicateItem(c) }, icon('Copy')) : null,
    c.id ? el('button', { class: 'tbtn', title: 'Перенести: откройте место и нажмите «Вставить»', onClick: () => startMove([c.id]) }, icon('FolderInput')) : null,
    c.id ? el('button', { class: 'tbtn', title: 'Удалить', onClick: confirmDelete }, icon('Trash2')) : null,
    el('button', { class: 'tbtn', title: 'Закрыть', onClick: () => { flushSave(); S.cur = null; S.sel = null; closeDetail(); renderDetail(); markSelected(); } }, icon('X')));

  // Фото.
  if (S.photoIdx >= photos.length) S.photoIdx = 0;
  const fileInput = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onChange: (e) => addPhotos(e.target.files) });
  const camInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true, onChange: (e) => addPhotos(e.target.files) });
  const main = photos.length
    ? el('div', { class: 'photo-main', title: 'Открыть во весь экран', onClick: () => openLightbox(S.photoIdx) },
      el('img', { src: purl('full', photos[S.photoIdx].hash), alt: '' }))
    : el('div', { class: 'photo-main none' }, icon('ImagePlus', 28), 'Фото нет');
  const strip = el('div', { class: 'strip' },
    photos.map((p, i) => el('button', { class: i === S.photoIdx ? 'cur' : '', title: i === 0 ? 'Главное фото' : '', onClick: () => { S.photoIdx = i; renderDetail(); } },
      el('img', { src: purl('thumb', p.hash), alt: '', loading: 'lazy' }))),
    isAndroid ? el('button', { class: 'add', title: 'Снять камерой (несколько фото подряд)', onClick: () => openCamera(() => camInput.click()) }, icon('Camera', 20)) : null,
    el('button', { class: 'add', title: 'Добавить фото из файла', onClick: () => fileInput.click() }, icon('ImagePlus', 20)),
    fileInput, camInput);

  // Срок годности с подсказкой.
  const exp = expInfo(c.expires);
  const expHint = el('div', { class: 'hint' + (exp?.cls ? ' ' + exp.cls : '') }, exp && exp.cls ? exp.text : '');

  // Место.
  const chain = c.parent_id && S.items.has(c.parent_id) ? [...pathOf(c.parent_id), S.items.get(c.parent_id)] : [];
  const placeCrumbs = el('div', { class: 'crumbs' }, el('button', { class: 'crumb', onClick: () => go({}) }, 'Дом'),
    chain.map((it) => [icon('ChevronRight', 14), el('button', { class: 'crumb', onClick: () => go({ place: it.id }) }, it.name)]));
  placeCrumbs.querySelectorAll('svg').forEach((s) => s.classList.add('crumb-sep'));

  // Теги: показаны только выбранные; «+» открывает поле с подсказками из существующих тегов.
  // Подсказку выбирают нажатием или стрелками + Enter; Enter по введённому тексту берёт тег
  // с точно таким названием, а если его нет — создаёт новый.
  const chips = el('div', { class: 'chips' });
  const tagEditor = el('div', { class: 'tag-editor' });
  const setTags = (ids) => {
    c.tags = ids;
    renderChips();
    if (c.name.trim()) saveNow();
  };
  const renderChips = () => {
    const mine = c.tags.map((id) => S.tags.get(id)).filter(Boolean);
    put(chips,
      mine.map((t) => el('span', { class: 'chip on' },
        el('span', { class: 'swatch', style: `background:${t.color}` }), t.name,
        el('button', { class: 'chip-x', title: `Убрать тег «${t.name}»`, onClick: () => setTags(c.tags.filter((x) => x !== t.id)) }, icon('X', 12)))),
      mine.length ? null : el('span', { class: 'hint' }, 'Тегов нет'));
  };
  const openTagInput = () => {
    if (tagEditor.firstChild) { tagEditor.querySelector('input').focus(); return; }
    let hi = -1; // подсказка, выбранная стрелками (-1 — никакая)
    let matches = [];
    const input = el('input', { class: 'inp', placeholder: 'Тег: начните вводить', spellcheck: 'false', autocomplete: 'off', enterkeyhint: 'done' });
    const list = el('div', { class: 'tag-suggest' });
    const close = () => put(tagEditor);
    const add = async (t) => {
      if (!c.tags.includes(t.id)) setTags([...c.tags, t.id]);
      input.value = '';
      draw();
      input.focus();
    };
    const create = async (name) => {
      try {
        const color = TAG_COLORS[S.tags.size % TAG_COLORS.length];
        const id = await invoke('create_tag', { name, color });
        await refresh();
        if (!c.tags.includes(id)) setTags([...c.tags, id]);
        input.value = '';
        draw();
        input.focus();
        toast(`Новый тег «${name}»`, 'info');
      } catch (err) { toast(String(err), 'err'); }
    };
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      matches = [...S.tags.values()]
        .filter((t) => !c.tags.includes(t.id) && (!q || t.name.toLowerCase().includes(q)))
        .sort((a, b) => (b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)) || collator.compare(a.name, b.name));
      const exact = q && [...S.tags.values()].some((t) => t.name.toLowerCase() === q);
      hi = Math.min(hi, matches.length - 1);
      put(list,
        matches.map((t, i) => el('button', {
          class: 'tag-opt' + (i === hi ? ' hi' : ''),
          // mousedown, а не click: иначе поле успеет потерять фокус и закрыться.
          onMousedown: (e) => { e.preventDefault(); add(t); },
        }, el('span', { class: 'swatch', style: `background:${t.color}` }), t.name)),
        q && !exact ? el('button', {
          class: 'tag-opt new' + (hi < 0 ? ' hi' : ''),
          onMousedown: (e) => { e.preventDefault(); create(input.value.trim()); },
        }, icon('Plus', 14), `Создать тег «${input.value.trim()}»`) : null,
        !matches.length && !q ? el('div', { class: 'tag-empty' }, S.tags.size ? 'Все теги уже выбраны. Введите новый.' : 'Тегов пока нет. Введите название и нажмите Enter.') : null);
    };
    input.addEventListener('input', () => { hi = -1; draw(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); hi = Math.min(hi + 1, matches.length - 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); hi = Math.max(hi - 1, 0); draw(); }
      else if (e.key === 'Escape') { e.stopPropagation(); close(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        const q = input.value.trim();
        const exact = [...S.tags.values()].find((t) => t.name.toLowerCase() === q.toLowerCase());
        if (hi >= 0 && matches[hi]) add(matches[hi]);
        else if (exact) add(exact);
        else if (q) create(q);
      }
    });
    input.addEventListener('blur', () => setTimeout(() => { if (!tagEditor.contains(document.activeElement)) close(); }, 150));
    put(tagEditor, input, list);
    draw();
    input.focus();
  };
  renderChips();
  const tagsField = el('div', { class: 'tagline' }, chips,
    el('button', { class: 'tbtn tag-add', title: 'Добавить тег', onClick: openTagInput }, icon('Plus', 18)));

  const inside = c.id ? kidsOf(c.id).length : 0;
  put(d, 
    head, main, strip,
    el('div', { class: 'form' },
      field('Название', 'name', { big: true, placeholder: 'Что это?' }, true),
      shown('qty') && el('div', { class: 'f' }, el('label', {}, 'Количество'),
        el('div', { class: 'pair' },
          el('input', { class: 'inp', type: 'number', step: 'any', inputmode: 'decimal', value: c.qty, onInput: (e) => { c.qty = e.target.value; scheduleSave(); } }),
          el('input', { class: 'inp', placeholder: 'шт.', value: c.unit, onInput: (e) => { c.unit = e.target.value; scheduleSave(); } }))),
      shown('expires') && field('Срок годности', 'expires', { type: 'date', hint: expHint, onChange: () => { const e2 = expInfo(c.expires); expHint.textContent = e2?.cls ? e2.text : ''; expHint.className = 'hint' + (e2?.cls ? ' ' + e2.cls : ''); } }),
      shown('bought') && field('Куплено', 'bought', { type: 'date' }),
      shown('warranty') && field('Гарантия до', 'warranty', { type: 'date' }),
      shown('price') && field('Цена', 'price', { type: 'number', step: 'any', inputmode: 'decimal' }),
      shown('barcode') && field('Штрихкод', 'barcode', { inputmode: 'numeric' }),
      el('div', { class: 'f wide' }, el('label', {}, 'Где лежит'),
        el('div', { class: 'place' }, placeCrumbs, c.id ? el('button', { class: 'btn small', onClick: () => startMove([c.id]) }, 'Перенести') : null)),
      el('div', { class: 'f wide' }, el('label', {}, 'Теги'), tagsField, tagEditor),
      field('Заметка', 'note', { tag: 'textarea', rows: 3 }, true),
      inside ? el('div', { class: 'f wide' }, el('label', {}, `Внутри: ${inside}`),
        el('div', { class: 'pair' },
          el('button', { class: 'btn small', onClick: () => { go({ place: c.id }); closeDetail(); } }, 'Открыть'),
          el('button', { class: 'btn small', onClick: () => { go({ place: c.id }); newItem(); } }, icon('Plus', 14), 'Положить сюда')))
        : c.id ? el('div', { class: 'f wide' }, el('button', { class: 'btn small', style: 'align-self:flex-start', onClick: () => { go({ place: c.id }); newItem(); } }, icon('Plus', 14), 'Положить внутрь')) : null,
    ));
}

// ---------- Фото ----------

/** Уменьшает фото до 2048 px по длинной стороне (с учётом поворота камеры) и отдаёт JPEG в base64. */
async function prepareImage(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.88));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Копия открытой вещи рядом с ней; копия сразу открывается для правки. */
async function duplicateItem(c) {
  if (!c?.id) return;
  await flushSave();
  try {
    const id = await invoke('duplicate_item', { id: c.id });
    await refresh();
    await select(id);
    toast('Создана копия — её можно менять', 'ok');
  } catch (e) { toast(String(e), 'err'); }
}

/** opts.auto = false — не распознавать сразу (камера распознаёт один раз после съёмки). */
async function addPhotos(fileList, opts = {}) {
  const files = [...(fileList || [])];
  const c = S.cur;
  if (!files.length || !c) return;
  const unnamed = !c.name.trim() || c.name === PLACEHOLDER;
  if (!c.id) {
    // Фото раньше названия: вещь сохраняется сразу, название впишет распознавание или вы.
    if (!c.name.trim()) c.name = PLACEHOLDER;
    await saveNow();
    if (!c.id) return;
  }
  let added = 0;
  for (const f of files) {
    try {
      const data = await prepareImage(f);
      const row = await invoke('add_photo', { itemId: c.id, data });
      c.photos.push(row);
      added++;
    } catch (e) {
      toast(`${f.name}: ${e}`, 'err', 6000);
    }
  }
  if (added) {
    S.photoIdx = c.photos.length - 1;
    if (S.cur === c) renderDetail();
    await refresh();
    // Новая вещь без названия или без срока — сразу распознаём, если это включено.
    if (opts.auto !== false && S.ai.auto && aiReady() && (unnamed || !c.expires)) runRecognize(c, false);
  }
}

/** Примеры названий для модели: соседи по месту, затем любые другие. Задают язык и стиль. */
function nameExamples(c) {
  const out = [];
  const add = (id) => {
    const n = S.items.get(id)?.name;
    if (id !== c.id && n && n !== PLACEHOLDER && !out.includes(n) && out.length < 20) out.push(n);
  };
  for (const id of kidsOf(c.parent_id)) if (!isContainer(id)) add(id);
  for (const id of S.items.keys()) { if (out.length >= 20) break; if (!isContainer(id)) add(id); }
  return out;
}

/**
 * Распознаёт вещь по её фото и вписывает результат.
 * По кнопке (explicit) название и срок заменяются; автоматически — заполняется только пустое.
 */
async function runRecognize(c, explicit) {
  if (!aiReady()) {
    toast(AI[S.ai.provider].noKey
      ? `Выберите модель ${AI_NAMES[S.ai.provider]}: Настройки → Распознавание фото.`
      : `Для распознавания нужен ключ ${AI_NAMES[S.ai.provider]}: Настройки → Распознавание фото.`, 'warn', 6000);
    if (explicit) openSettings();
    return;
  }
  if (!c.photos.length || c.busyAi) return;
  c.busyAi = true;
  if (S.cur === c) renderDetail();
  try {
    const r = await recognize({
      provider: S.ai.provider,
      key: aiKeyOf(),
      model: aiModelOf(),
      lmstudioUrl: S.ai.lmstudio_url,
      prompt: S.ai.prompt,
      urls: c.photos.map((p) => purl('full', p.hash)),
      onWait: (status, sec) => { if (S.cur === c) setState(status === 429 ? `лимит, жду ${sec} с` : `сервер занят, жду ${sec} с`); },
      examples: nameExamples(c),
      tags: [...S.tags.values()].map((t) => t.name),
      place: c.parent_id && S.items.has(c.parent_id) ? [...pathOf(c.parent_id), S.items.get(c.parent_id)].map((i) => i.name).join(' › ') : '',
    });
    const done = [];
    const unnamed = !c.name.trim() || c.name === PLACEHOLDER;
    if (r.name && (explicit || unnamed) && r.name !== c.name) { c.name = r.name; done.push('название'); }
    if (r.expires && (explicit || !c.expires) && r.expires !== c.expires) { c.expires = r.expires; done.push('срок годности'); }
    if (r.barcode && !c.barcode) { c.barcode = r.barcode; done.push('штрихкод'); }
    if (r.qty > 1 && Number(c.qty) === 1) { c.qty = r.qty; if (r.unit && !c.unit) c.unit = r.unit; done.push('количество'); }
    if (r.note && !c.note.trim()) { c.note = r.note; done.push('заметка'); }
    const tagIds = new Map([...S.tags.values()].map((t) => [t.name.toLowerCase(), t.id]));
    const newTags = r.tags.map((n) => tagIds.get(n.toLowerCase())).filter((id) => id && !c.tags.includes(id));
    if (newTags.length) { c.tags = [...c.tags, ...newTags]; done.push('теги'); }
    c.busyAi = false;
    if (done.length) await saveNow();
    const dateNote = r.expires_text ? ` Срок на упаковке: «${r.expires_text}»${r.expires ? ` → ${fmtDate(r.expires)}` : ''}.` : '';
    toast(done.length ? `Распознано: ${done.join(', ')}.${dateNote}` : `Нечего менять: распознанное совпадает с карточкой.${dateNote}`, done.length ? 'ok' : 'info', 7000);
  } catch (e) {
    toast(aiError(e), 'err', 8000);
  } finally {
    c.busyAi = false;
    if (S.cur === c) renderDetail();
  }
}

/**
 * Просмотр фото во весь экран. Колесо — масштаб под курсором, два пальца — масштаб,
 * перетаскивание — сдвиг увеличенного фото. Нажатие на фото или пустое место — закрыть.
 * Стрелки по краям, клавиши ←/→ и свайп (без увеличения) — соседнее фото.
 */
function openLightbox(idx) {
  const c = S.cur;
  if (!c || !c.photos.length) return;
  let i = idx;
  const img = el('img', { alt: '', draggable: 'false' });
  const stage = el('div', { class: 'lb-stage' }, img);
  const counter = el('div', { class: 'lb-count' });
  const primaryBtn = el('button', { class: 'lb-btn', title: 'Сделать главным фото вещи' }, icon('Star'), el('span', {}, 'Главное'));

  // Масштаб: точка (u, v) фото на экране — base + t + s·(u, v); origin трансформации — левый верхний угол.
  let s = 1;
  let tx = 0;
  let ty = 0;
  let base = null; // положение фото без масштаба внутри stage: {x, y, w, h}
  const MAX = 8;
  const measure = () => {
    const prev = img.style.transform;
    img.style.transform = 'none';
    const r = img.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    base = { x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height, sw: sr.width, sh: sr.height, sl: sr.left, st: sr.top };
    img.style.transform = prev;
  };
  // Увеличенное фото не уезжает от краёв; меньше экрана — по центру.
  const clamp = () => {
    if (s <= 1) { s = 1; tx = 0; ty = 0; return; }
    const w = base.w * s;
    const h = base.h * s;
    tx = w <= base.sw ? (base.sw - w) / 2 - base.x : Math.min(-base.x, Math.max(base.sw - w - base.x, tx));
    ty = h <= base.sh ? (base.sh - h) / 2 - base.y : Math.min(-base.y, Math.max(base.sh - h - base.y, ty));
  };
  const apply = () => {
    clamp();
    img.style.transform = s === 1 ? 'none' : `translate(${tx}px, ${ty}px) scale(${s})`;
    box.classList.toggle('zoomed', s > 1);
  };
  /** Масштаб ns с неподвижной точкой (cx, cy) в координатах экрана. */
  const zoomAt = (cx, cy, ns) => {
    if (!base) measure();
    ns = Math.min(MAX, Math.max(1, ns));
    const px = cx - base.sl - base.x;
    const py = cy - base.st - base.y;
    const u = (px - tx) / s;
    const v = (py - ty) / s;
    s = ns;
    tx = px - s * u;
    ty = py - s * v;
    apply();
  };

  const show = () => {
    s = 1; tx = 0; ty = 0; base = null;
    img.style.transform = 'none';
    box.classList.remove('zoomed');
    img.src = purl('full', c.photos[i].hash);
    counter.textContent = c.photos.length > 1 ? `${i + 1} / ${c.photos.length}` : '';
    primaryBtn.disabled = i === 0;
    primaryBtn.title = i === 0 ? 'Это главное фото' : 'Сделать главным фото вещи';
  };
  img.addEventListener('load', () => { base = null; });
  const step = (dx) => { if (c.photos.length > 1) { i = (i + dx + c.photos.length) % c.photos.length; show(); } };
  const close = () => {
    box.remove();
    // На телефоне после касания браузер ещё досылает «щелчок» в то место экрана — он не должен
    // попасть в карточку под просмотром (поле названия, миниатюру, строку списка).
    const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
    for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) document.addEventListener(t, swallow, true);
    setTimeout(() => { for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) document.removeEventListener(t, swallow, true); }, 400);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    S.photoIdx = Math.min(i, c.photos.length - 1);
    renderDetail();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    if (e.key === 'ArrowLeft') step(-1);
    if (e.key === 'ArrowRight') step(1);
  };
  const onResize = () => { base = null; s = 1; apply(); };

  primaryBtn.addEventListener('click', async () => {
    await invoke('make_primary', { id: c.photos[i].id });
    const [p] = c.photos.splice(i, 1);
    c.photos.unshift(p);
    i = 0;
    show();
    refresh();
    toast('Главное фото изменено', 'info');
  });
  const delBtn = el('button', { class: 'lb-btn danger', title: 'Удалить это фото', onClick: async () => {
    await invoke('delete_photo', { id: c.photos[i].id });
    c.photos.splice(i, 1);
    refresh();
    if (!c.photos.length) { close(); return; }
    i = Math.min(i, c.photos.length - 1);
    show();
  } }, icon('Trash2'), el('span', {}, 'Удалить'));
  const closeBtn = el('button', { class: 'lb-btn', title: 'Закрыть (Esc)', onClick: close }, icon('X'), el('span', {}, 'Закрыть'));

  const box = el('div', { class: 'lightbox overlay-top' },
    stage,
    c.photos.length > 1 ? el('button', { class: 'lb-nav prev', title: 'Предыдущее (←)', onClick: () => step(-1) }, icon('ChevronLeft', 32)) : null,
    c.photos.length > 1 ? el('button', { class: 'lb-nav next', title: 'Следующее (→)', onClick: () => step(1) }, icon('ChevronRight', 32)) : null,
    // «Удалить» — верхней, подальше от «Закрыть», чтобы не нажать случайно.
    el('div', { class: 'lb-tools' }, counter, delBtn, primaryBtn, closeBtn));

  // Колесо: масштаб под курсором.
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const k = Math.exp(-(e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY) * 0.0018);
    zoomAt(e.clientX, e.clientY, s * k);
  }, { passive: false });

  // Указатели: мышь и пальцы.
  const pts = new Map();
  let moved = false;
  let tapClose = false;
  let pinch = null; // {d, mx, my}
  let downAt = null; // {x, y} первого касания
  const mid = () => {
    const [a, b] = [...pts.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  };
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    try { stage.setPointerCapture(e.pointerId); } catch { /* указатель уже отпущен */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) { moved = false; tapClose = false; downAt = { x: e.clientX, y: e.clientY }; }
    if (pts.size === 2) { pinch = mid(); moved = true; }
  });
  stage.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 8) moved = true;
    if (pts.size >= 2 && pinch) {
      const m = mid();
      tx += m.mx - pinch.mx;
      ty += m.my - pinch.my;
      zoomAt(m.mx, m.my, s * (m.d / (pinch.d || 1)));
      pinch = m;
    } else if (pts.size === 1 && s > 1) {
      tx += dx;
      ty += dy;
      apply();
    }
  });
  const up = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size > 0) return;
    const start = downAt;
    downAt = null;
    if (e.type === 'pointercancel' || !start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    // Свайп по неувеличенному фото — соседнее.
    if (moved && s === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) { step(dx < 0 ? 1 : -1); return; }
    // Закрываем по «щелчку», который придёт следом: тогда он достанется просмотру, а не тому, что под ним.
    if (!moved) tapClose = true;
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('click', () => { if (tapClose) close(); });

  box.closeOverlay = close;
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  document.body.append(box);
  show();
}

// ---------- Камера ----------

/**
 * Съёмка прямо в программе: снимок → «Подтвердить и снять ещё», «Подтвердить и закончить»
 * или «Переснять». Подтверждённые фото сразу добавляются к вещи. Распознавание — один раз,
 * когда съёмка закончена. Если камера недоступна, открывается системная (одно фото).
 */
async function openCamera(fallback) {
  const c = S.cur;
  if (!c) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 2048 }, height: { ideal: 1536 } },
      audio: false,
    });
  } catch (e) {
    if (e?.name === 'NotAllowedError') toast('Нет доступа к камере: разрешите его программе в настройках Android. Пока открою системную камеру.', 'warn', 7000);
    fallback();
    return;
  }
  let added = 0;
  let shot = null; // снимок, ждущий подтверждения (Blob)
  const unnamed = !c.name.trim() || c.name === PLACEHOLDER;
  const video = el('video', { autoplay: true, playsinline: true, muted: true });
  video.srcObject = stream;
  const still = el('img', { class: 'cam-still', alt: '' });
  const count = el('div', { class: 'cam-count' });
  const shutter = el('button', { class: 'cam-shutter', title: 'Снять', onClick: () => take() });
  const keepBtn = el('button', { class: 'btn primary', onClick: () => confirm(true) }, icon('Check', 16), 'Подтвердить и снять ещё');
  const doneBtn = el('button', { class: 'btn', onClick: () => confirm(false) }, 'Подтвердить и закончить');
  const retakeBtn = el('button', { class: 'btn', onClick: () => retake() }, 'Переснять');
  const review = el('div', { class: 'cam-review' }, retakeBtn, doneBtn, keepBtn);
  const closeBtn = el('button', { class: 'tbtn cam-close', title: 'Закончить съёмку', onClick: () => close() }, icon('X', 22));
  const box = el('div', { class: 'camera overlay-top' }, video, still, count, closeBtn, shutter, review);

  const drawCount = () => { count.textContent = added ? `Добавлено фото: ${added}` : ''; };
  const showReview = (on) => {
    box.classList.toggle('reviewing', on);
    if (!on && still.src) { URL.revokeObjectURL(still.src); still.removeAttribute('src'); }
  };
  async function take() {
    if (!video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    shot = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
    if (!shot) return;
    still.src = URL.createObjectURL(shot);
    showReview(true);
  }
  function retake() { shot = null; showReview(false); }
  async function confirm(more) {
    if (!shot) return;
    const file = new File([shot], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' });
    shot = null;
    keepBtn.disabled = doneBtn.disabled = retakeBtn.disabled = true;
    await addPhotos([file], { auto: false });
    keepBtn.disabled = doneBtn.disabled = retakeBtn.disabled = false;
    added++;
    drawCount();
    showReview(false);
    if (!more) close();
  }
  function close() {
    stream.getTracks().forEach((t) => t.stop());
    showReview(false);
    box.remove();
    // Распознаём один раз — по всем новым фото.
    if (added && S.cur === c && S.ai.auto && aiReady() && (unnamed || !c.expires)) runRecognize(c, false);
  }
  box.closeOverlay = close;
  document.body.append(box);
  drawCount();
}

// ---------- Окна ----------

function dialog(title, body, actions = [], cls = '') {
  const close = () => { ov.remove(); };
  // Нажатие мимо окна закрывает его — по щелчку целиком (и нажали, и отпустили на фоне):
  // если закрыть раньше, на телефоне досланный щелчок попадёт в интерфейс под окном.
  let downOnBg = false;
  const ov = el('div', {
    class: 'overlay overlay-top',
    onPointerdown: (e) => { downOnBg = e.target === ov; },
    onClick: (e) => { if (downOnBg && e.target === ov) close(); },
  },
    el('div', { class: `dialog ${cls}` },
      el('div', { class: 'dlg-head' }, el('div', { class: 'dlg-title' }, title), el('button', { class: 'tbtn', title: 'Закрыть', onClick: close }, icon('X'))),
      el('div', { class: 'dlg-body' }, body),
      actions.length ? el('div', { class: 'dlg-actions' }, actions) : null));
  ov.closeOverlay = close;
  document.body.append(ov);
  return { close, root: ov };
}

/** Окно с выбором из нескольких кнопок; закрытие крестиком или «Назад» — null. */
function choiceDialog({ title, text, buttons }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; dlg.close(); resolve(v); };
    const dlg = dialog(title, el('div', { class: 'dialog-text' }, text),
      buttons.map((b) => el('button', { class: 'btn' + (b.primary ? ' primary' : ''), onClick: () => finish(b.value) }, b.label)), 'narrow');
    const close = dlg.root.closeOverlay;
    dlg.root.closeOverlay = () => { close(); if (!done) { done = true; resolve(null); } };
    const obs = new MutationObserver(() => { if (!dlg.root.isConnected) { obs.disconnect(); if (!done) { done = true; resolve(null); } } });
    obs.observe(document.body, { childList: true });
  });
}
const updateUi = { toast, choice: choiceDialog, isAndroid };

function confirmDelete() {
  const c = S.cur;
  if (!c?.id) return;
  const inside = descendants(c.id).size;
  const dlg = dialog('Удалить',
    el('div', {}, `Удалить «${c.name}»?`, inside ? ` Вместе с ней удалится всё, что лежит внутри: ${inside}.` : '',
      el('div', { class: 'hint', style: 'margin-top:6px' }, 'Удаление попадёт и на другие устройства при синхронизации.')),
    [
      el('button', { class: 'btn', onClick: () => dlg.close() }, 'Отмена'),
      el('button', { class: 'btn primary danger', onClick: async () => {
        dlg.close();
        try {
          const n = await invoke('delete_item', { id: c.id });
          S.cur = null; S.sel = null;
          closeDetail();
          renderDetail();
          await refresh();
          toast(n > 1 ? `Удалено: ${c.name} и ещё ${n - 1}` : `Удалено: ${c.name}`);
        } catch (e) { toast(String(e), 'err'); }
      } }, 'Удалить'),
    ], 'narrow');
}

// ---------- Настройки и синхронизация ----------

let settingsDlg = null;
function openSettings() {
  if (settingsDlg) return;
  const nameInput = el('input', { class: 'inp', value: S.sync?.name || '', onChange: async () => { await invoke('set_device_name', { name: nameInput.value }); pollStatus(); } });
  const keyBox = el('div', { class: 'key' });
  const keyEdit = el('div', { class: 'kv', hidden: true });
  const keyInput = el('input', { class: 'inp mono', placeholder: 'XXXX-XXXX-XXXX', spellcheck: 'false' });
  keyEdit.append(keyInput, el('button', { class: 'btn primary small', onClick: async () => {
    try { await invoke('set_library_key', { key: keyInput.value }); keyEdit.hidden = true; toast('Ключ библиотеки изменён'); pollStatus(); } catch (e) { toast(String(e), 'err'); }
  } }, 'Применить'));
  const addrInput = el('input', { class: 'inp', placeholder: '192.168.1.10', inputmode: 'url' });
  const peersBox = el('div');
  const addrsBox = el('div', { class: 'hint mono' });
  const importHint = el('div', { class: 'hint' }, 'Excel — таблица Find My Stuff или Best Inventory: вещи раскладываются по местам из столбца «Местоположение» («Кухня > Шкаф»), с тегами, сроками и фото из ячеек; что уже лежит там под тем же названием, повторно не добавляется. Экспорт сохраняет все вещи в таблицу Excel — все поля и все фото; её можно открыть в Excel или загрузить обратно.'
    + (isAndroid ? '' : ' Home Organizer — архив ce_com.miquelcms.homeorganizer.tar из резервной копии телефона или папка приложения.'));
  const tagsBox = el('div');
  const aiKey = el('input', { class: 'inp mono', type: 'password', spellcheck: 'false', autocomplete: 'off' });
  const aiUrl = el('input', { class: 'inp mono', spellcheck: 'false', autocomplete: 'off', list: 'ai-url-list' });
  const aiModel = el('input', { class: 'inp mono', spellcheck: 'false', autocomplete: 'off', list: 'ai-model-list' });
  const urlList = el('datalist', { id: 'ai-url-list' });
  const modelList = el('datalist', { id: 'ai-model-list' });
  const aiAuto = el('input', { class: 'check', type: 'checkbox' });
  aiAuto.checked = S.ai.auto;
  const aiSeg = el('div', { class: 'seg' });
  const aiFields = el('div');
  const aiHint = el('div', { class: 'hint' });
  const modelCache = {};
  const fillModels = (ids) => put(modelList, ids.map((id) => el('option', { value: id })));
  /** Подсказки для поля модели: бесплатные модели OpenRouter с фото, модели Groq, загруженные в LM Studio. */
  const loadModels = async (pr, quiet) => {
    try {
      if (pr === 'openrouter') modelCache[pr] ??= await openrouterFreeVision();
      else if (pr === 'groq') modelCache[pr] = ['qwen/qwen3.8-27b'];
      else if (pr === 'lmstudio') {
        modelCache[pr] = await lmstudioModels(aiUrl.value.trim());
        const n = modelCache[pr].length;
        if (!quiet) toast(n ? `LM Studio отвечает, моделей: ${n}. Выберите ту, что понимает фото.` : 'LM Studio отвечает, но моделей нет: скачайте модель с пометкой Vision.', n ? 'ok' : 'warn', 6000);
        if (!aiModel.value && n === 1) aiModel.value = modelCache[pr][0];
      }
      if (S.ai.provider === pr) fillModels(modelCache[pr] || []);
    } catch (e) {
      if (!quiet) toast(String(e?.message || e), 'err', 9000);
    }
  };
  const drawAi = () => {
    const pr = S.ai.provider;
    const meta = AI[pr];
    aiKey.value = aiKeyOf();
    aiKey.placeholder = meta.placeholder || '';
    aiModel.value = S.ai.models?.[pr] || '';
    aiModel.placeholder = meta.model ? `${meta.model} (по умолчанию)` : 'Модель с пометкой Vision';
    aiUrl.value = S.ai.lmstudio_url || '';
    aiUrl.placeholder = isAndroid ? 'http://адрес-ПК:1234' : 'http://localhost:1234';
    // Подсказки адреса: устройства из синхронизации — LM Studio обычно на одном из них.
    put(urlList, (S.sync?.peers || []).filter((p) => p.addr).map((p) => el('option', { value: `http://${p.addr.split(':')[0]}:1234` }, p.name)));
    fillModels(modelCache[pr] || []);
    put(aiSeg, Object.keys(AI).map((k) => el('button', {
      class: 'seg-btn' + (pr === k ? ' on' : ''),
      title: aiReady(k) ? 'Настроено' : AI[k].noKey ? 'Модель не выбрана' : 'Ключ не введён',
      onClick: () => { saveFields(); S.ai.provider = k; drawAi(); saveAi(true); },
    }, AI[k].name + (aiReady(k) ? ' ·' : ''))));
    const save = el('button', { class: 'btn small', onClick: () => saveAi() }, 'Сохранить');
    const hasModel = meta.model !== undefined;
    put(aiFields,
      meta.noKey ? el('div', { class: 'kv' }, aiUrl, el('button', { class: 'btn small', onClick: () => loadModels('lmstudio', false) }, 'Проверить')) : null,
      meta.noKey ? null : el('div', { class: 'kv' }, aiKey, hasModel ? null : save),
      hasModel ? el('div', { class: 'kv' }, aiModel, save) : null,
      urlList, modelList);
    aiHint.textContent = `${meta.hint} По фото заполняются название, срок годности, штрихкод и теги. Ключи и модели хранятся только на этом устройстве; « ·» — уже настроено.`;
    if (pr === 'openrouter' || pr === 'groq' || (pr === 'lmstudio' && S.ai.lmstudio_url)) loadModels(pr, true);
  };
  /** Переносит поля формы в S.ai для текущего поставщика. */
  const saveFields = () => {
    const pr = S.ai.provider;
    S.ai = {
      ...S.ai,
      keys: AI[pr].noKey ? S.ai.keys : { ...S.ai.keys, [pr]: aiKey.value.trim() },
      models: AI[pr].model === undefined ? S.ai.models : { ...S.ai.models, [pr]: aiModel.value.trim() },
      lmstudio_url: AI[pr].noKey ? aiUrl.value.trim() : S.ai.lmstudio_url,
      auto: aiAuto.checked,
    };
  };
  const saveAi = async (quiet = false) => {
    if (quiet !== true) saveFields();
    try {
      await invoke('set_ai', { settings: S.ai });
      drawAi();
      if (quiet !== true) {
        toast(aiReady() ? 'Настройки распознавания сохранены'
          : AI[S.ai.provider].noKey ? 'Сохранено, но модель не выбрана' : 'Ключ распознавания удалён', 'info');
      }
    } catch (e) { toast(String(e), 'err'); }
  };
  aiAuto.addEventListener('change', () => saveAi());

  // Инструкция для модели: своя или стандартная. Совпадает со стандартной — храним пусто,
  // чтобы улучшения стандартной в новых версиях доходили и до вас.
  const promptBox = el('textarea', { class: 'inp mono prompt-box', rows: 12, spellcheck: 'false' });
  const promptState = el('span', { class: 'hint' });
  const drawPrompt = () => {
    promptBox.value = S.ai.prompt || DEFAULT_PROMPT;
    promptState.textContent = S.ai.prompt ? 'Сейчас: свой промпт' : 'Сейчас: стандартный промпт';
  };
  const savePrompt = async (text) => {
    const t = text.trim();
    S.ai = { ...S.ai, prompt: t === DEFAULT_PROMPT.trim() ? '' : t };
    try {
      await invoke('set_ai', { settings: S.ai });
      drawPrompt();
      toast(S.ai.prompt ? 'Свой промпт сохранён' : 'Стандартный промпт', 'info');
    } catch (e) { toast(String(e), 'err'); }
  };
  drawPrompt();
  const promptBlock = el('details', { class: 'prompt' },
    el('summary', {}, 'Промпт — инструкция для модели'),
    promptBox,
    el('div', { class: 'kv wrap' },
      el('button', { class: 'btn small', onClick: () => savePrompt(promptBox.value) }, 'Сохранить промпт'),
      el('button', { class: 'btn small', onClick: () => savePrompt('') }, 'Вернуть стандартный'),
      promptState),
    el('div', { class: 'hint' }, 'Что и как распознавать: стиль названий, правила для сроков, что писать в заметку. '
      + 'К запросу программа сама добавляет сегодняшнюю дату, место вещи, примеры ваших названий и список тегов, '
      + 'а ответ всегда приходит в одном виде (название, срок, штрихкод, количество, теги, заметка). '
      + 'Действует для всех сервисов; хранится только на этом устройстве.'));
  drawAi();

  const drawStatus = () => {
    const st = S.sync;
    if (!st) return;
    keyBox.textContent = st.key;
    if (document.activeElement !== nameInput) nameInput.value = st.name;
    addrsBox.textContent = st.addrs.length ? `Адрес этого устройства: ${st.addrs.join(', ')}` : 'Нет подключения к сети';
    const rows = st.peers.map((p) => {
      let s, cls = 's';
      if (!p.same) s = 'Другая библиотека: чтобы объединить, введите здесь ключ того устройства';
      else if (p.error) { s = p.error; cls = 's bad'; }
      else if (p.last_ok) s = `Синхронизировано в ${fmtTime(p.last_ok)}${p.online ? '' : ' · сейчас не в сети'}`;
      else s = p.online ? 'В сети, ждёт синхронизации' : 'Не в сети';
      return el('div', { class: 'peer' },
        el('span', { class: 'dot' + (p.online ? (p.same ? ' on' : ' other') : '') }),
        el('div', { class: 'info' }, el('div', { class: 'n' }, `${p.name || 'Без имени'} `, el('span', { class: 'hint mono' }, p.addr)), el('div', { class: cls }, s)),
        el('button', { class: 'tbtn', title: 'Забыть устройство', onClick: async () => { await invoke('remove_peer', { addr: p.addr, dev: p.dev }); pollStatus(); } }, icon('X', 16)));
    });
    const orphanManual = st.manual.filter((a) => !st.peers.some((p) => p.addr === a)).map((a) => el('div', { class: 'peer' },
      el('span', { class: 'dot' }), el('div', { class: 'info' }, el('div', { class: 'n mono' }, a), el('div', { class: 's' }, 'Добавлено вручную, ответа пока нет')),
      el('button', { class: 'tbtn', title: 'Убрать адрес', onClick: async () => { await invoke('remove_peer', { addr: a, dev: null }); pollStatus(); } }, icon('X', 16))));
    put(peersBox, ...(rows.length || orphanManual.length ? [...rows, ...orphanManual]
      : [el('div', { class: 'hint' }, st.discovery
        ? 'Пока никого. Запустите Best Inventory на другом устройстве в той же Wi-Fi-сети и введите там этот же ключ.'
        : 'Поиск устройств в сети недоступен (порт 47809 занят). Добавьте устройство по адресу.')]));
  };

  const drawTags = () => {
    put(tagsBox, ...(S.tags.size ? [...S.tags.values()].map((t) => {
      const name = el('input', { class: 'inp', value: t.name });
      const color = el('input', { type: 'color', value: t.color || '#5aa9ff', style: 'width:32px;height:30px;padding:0;border:1px solid var(--border-raised);background:var(--field)' });
      const save = async (del = false) => {
        try { await invoke('update_tag', { id: t.id, name: name.value, color: color.value, delete: del }); await refresh(); drawTags(); if (S.cur) renderDetail(); } catch (e) { toast(String(e), 'err'); }
      };
      name.addEventListener('change', () => save());
      color.addEventListener('change', () => save());
      return el('div', { class: 'kv' }, color, name, el('button', { class: 'tbtn', title: 'Удалить тег', onClick: () => save(true) }, icon('Trash2', 16)));
    }) : [el('div', { class: 'hint' }, 'Тегов пока нет. Новый тег создаётся в карточке вещи.')]));
  };

  const importBtn = el('button', { class: 'btn', onClick: () => runImport(false) }, 'Архив .tar…');
  const importDirBtn = el('button', { class: 'btn', onClick: () => runImport(true) }, 'Из папки…');
  const runImport = async (dir) => {
    const path = await openDialog(dir ? { directory: true } : { filters: [{ name: 'Резервная копия Home Organizer', extensions: ['tar'] }], multiple: false });
    if (!path) return;
    busyIo(true);
    const un = await listen('import-progress', (e) => { importHint.textContent = e.payload; });
    try {
      const r = await invoke('import_homeorganizer', { path });
      importHint.textContent = `Готово: вещей ${r.items}, тегов ${r.tags}, фото ${r.photos}.` +
        (r.skipped ? ` Уже были: ${r.skipped}.` : '') + (r.missing_photos ? ` Фото не найдено в копии: ${r.missing_photos}.` : '');
      toast(`Импортировано вещей: ${r.items}`);
      await refresh();
    } catch (e) {
      importHint.textContent = String(e);
      toast(String(e), 'err', 6000);
    } finally {
      un();
      busyIo(false);
    }
  };

  // Excel: импорт (Find My Stuff или Best Inventory) и экспорт всех вещей — на ПК и на телефоне.
  const xlsxBtn = el('button', { class: 'btn', onClick: () => runXlsxImport() }, icon('Download', 16), 'Импорт из Excel…');
  const exportBtn = el('button', { class: 'btn', onClick: () => runExport() }, icon('Upload', 16), 'Экспорт в Excel…');
  const exportPhotos = el('input', { class: 'check', type: 'checkbox' });
  exportPhotos.checked = lsGet('exportPhotos', true);
  exportPhotos.addEventListener('change', () => lsSet('exportPhotos', exportPhotos.checked));
  const ioButtons = () => [xlsxBtn, exportBtn, importBtn, importDirBtn];
  const busyIo = (on) => { for (const b of ioButtons()) b.disabled = on; };
  const runXlsxImport = async () => {
    const path = await openDialog({ filters: [{ name: 'Таблица Excel', extensions: ['xlsx'] }], multiple: false });
    if (!path) return;
    busyIo(true);
    const un = await listen('import-progress', (e) => { importHint.textContent = e.payload; });
    try {
      const r = await invoke('import_xlsx', { path });
      importHint.textContent = `Готово: вещей ${r.items}, новых мест ${r.places}, тегов ${r.tags}, фото ${r.photos}.`
        + (r.skipped ? ` Уже были, пропущены: ${r.skipped}.` : '');
      toast(`Импортировано вещей: ${r.items}`);
      await refresh();
    } catch (e) {
      importHint.textContent = String(e);
      toast(String(e), 'err', 7000);
    } finally {
      un();
      busyIo(false);
    }
  };
  const runExport = async () => {
    const d = new Date();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    let path = await saveDialog({ defaultPath: `best-inventory-${stamp}.xlsx`, filters: [{ name: 'Таблица Excel', extensions: ['xlsx'] }] });
    if (!path) return;
    if (!isAndroid && !/\.xlsx$/i.test(path)) path += '.xlsx';
    busyIo(true);
    const un = await listen('export-progress', (e) => { importHint.textContent = e.payload; });
    try {
      const n = await invoke('export_xlsx', { path, photos: exportPhotos.checked });
      importHint.textContent = `Сохранено вещей: ${n}.`;
      toast(`Экспорт готов: ${n} вещей`);
    } catch (e) {
      importHint.textContent = String(e);
      toast(String(e), 'err', 7000);
    } finally {
      un();
      busyIo(false);
    }
  };

  const fieldsBox = el('div', { class: 'checks' }, OPTIONAL_FIELDS.map(([key, label]) => {
    const cb = el('input', { class: 'check', type: 'checkbox' });
    cb.checked = shown(key);
    cb.addEventListener('change', () => {
      if (cb.checked) hiddenFields.delete(key); else hiddenFields.add(key);
      lsSet('hiddenFields', [...hiddenFields]);
      renderDetail();
    });
    return el('label', { class: 'check-row' }, cb, label);
  }));

  const updCb = el('input', { class: 'check', type: 'checkbox' });
  updCb.checked = autoCheck();
  updCb.addEventListener('change', () => setAutoCheck(updCb.checked));
  const statusCb = el('input', { class: 'check', type: 'checkbox' });
  statusCb.checked = lsGet('hideStatusBar', false);
  statusCb.addEventListener('change', () => { lsSet('hideStatusBar', statusCb.checked); applyStatusBar(); });

  const body = el('div', { class: 'settings' },
        el('div', { class: 'block' },
          el('div', { class: 'section-label' }, 'Это устройство'),
          nameInput,
          addrsBox),
        el('div', { class: 'block' },
          el('div', { class: 'section-label' }, 'Ключ библиотеки'),
          el('div', { class: 'kv' }, keyBox,
            el('button', { class: 'tbtn', title: 'Скопировать', onClick: () => { navigator.clipboard?.writeText(S.sync?.key || ''); toast('Ключ скопирован', 'info'); } }, icon('Copy', 16))),
          el('div', { class: 'kv' },
            el('button', { class: 'btn small', onClick: () => { keyEdit.hidden = !keyEdit.hidden; keyInput.focus(); } }, 'Ввести ключ другого устройства')),
          keyEdit,
          el('div', { class: 'hint' }, 'Устройства с одинаковым ключом в одной сети синхронизируются при запуске программы и по кнопке ⟳ вверху. Ключ не передаётся по сети: им подписываются запросы.')),
        el('div', { class: 'block' },
          el('div', { class: 'section-label' }, 'Устройства'),
          peersBox,
          el('div', { class: 'kv', style: 'margin-top:8px' }, addrInput,
            el('button', { class: 'btn small', onClick: async () => {
              try { await invoke('add_peer', { addr: addrInput.value }); addrInput.value = ''; pollStatus(); } catch (e) { toast(String(e), 'err'); }
            } }, 'Добавить по адресу')),
          el('div', { class: 'hint' }, 'Если устройства не видят друг друга (гостевая сеть, запрет широковещания), добавьте адрес вручную. Windows при первом запуске спросит разрешение для сети — разрешите для частных сетей.')),
    el('div', { class: 'block' },
      el('div', { class: 'section-label' }, 'Импорт и экспорт'),
      el('div', { class: 'kv wrap' }, xlsxBtn, exportBtn),
      el('label', { class: 'kv check-row' }, exportPhotos, 'Экспорт с фото (все фото каждой вещи)'),
      isAndroid ? null : el('div', { class: 'kv wrap' }, el('span', { class: 'kv-label' }, 'Home Organizer:'), importBtn, importDirBtn),
      importHint),
    el('div', { class: 'block' },
      el('div', { class: 'section-label' }, 'Распознавание фото'),
      aiSeg,
      aiFields,
      el('label', { class: 'kv check-row' }, aiAuto, 'Распознавать сразу после нового фото, если нет названия или срока'),
      aiHint,
      promptBlock),
    el('div', { class: 'block' }, el('div', { class: 'section-label' }, 'Поля карточки'), fieldsBox,
      el('div', { class: 'hint' }, 'Снятые поля не показываются в карточке на этом устройстве; записанные в них значения сохраняются.')),
    el('div', { class: 'block' }, el('div', { class: 'section-label' }, 'Обновления'),
      el('div', { class: 'kv' }, el('span', { class: 'mono' }, `Версия ${versionLabel(APP_VERSION)}`),
        el('button', { class: 'btn small', onClick: () => checkForUpdates(updateUi, { manual: true }) }, icon('RefreshCw', 14), 'Проверить обновления')),
      el('label', { class: 'kv check-row' }, updCb, 'Проверять при запуске (не чаще раза в сутки)'),
      el('div', { class: 'hint' }, `Новые версии выходят на GitHub: github.com/Ovolsan/Best-Inventory. Программа только сообщает о них и открывает загрузку ${isAndroid ? 'APK' : 'установщика'}; данные при обновлении сохраняются.`)),
    isAndroid ? el('div', { class: 'block' }, el('div', { class: 'section-label' }, 'Экран'),
      el('label', { class: 'kv check-row' }, statusCb, 'Скрывать строку состояния'),
      el('div', { class: 'hint' }, 'Часы и значки скрыты, пока открыта программа; показать их — свайп сверху вниз. Программа занимает и место под камерой.')) : null,
    el('div', { class: 'block' }, el('div', { class: 'section-label' }, 'Теги'), tagsBox));

  const dlg = dialog('Настройки', body, [
    el('button', { class: 'btn', onClick: syncNow }, icon('RefreshCw', 16), 'Синхронизировать сейчас'),
    el('button', { class: 'btn primary', onClick: () => dlg.close() }, 'Готово'),
  ], 'full');
  const origClose = dlg.root.closeOverlay;
  dlg.root.closeOverlay = () => { origClose(); };
  const obs = new MutationObserver(() => { if (!dlg.root.isConnected) { settingsDlg = null; obs.disconnect(); } });
  obs.observe(document.body, { childList: true });
  settingsDlg = { drawStatus };
  drawStatus();
  drawTags();
  pollStatus();
}

async function pollStatus() {
  try {
    S.sync = await invoke('sync_status');
    renderSyncButton();
    settingsDlg?.drawStatus();
  } catch { /* программа закрывается */ }
}

// ---------- Запуск ----------

/** Android: скрыть или показать строку состояния по настройке (мост из MainActivity.kt). */
function applyStatusBar() {
  try { window.BiAndroid?.setStatusBarHidden(!!lsGet('hideStatusBar', false)); } catch { /* старая сборка без моста */ }
}

/**
 * Один шаг «Назад»: закрывает верхнее окно, карточку, выбор, поиск, боковую панель, затем
 * возвращает к прошлому месту или разделу, затем поднимает на уровень выше.
 * false — назад некуда: на Android программа тогда сворачивается.
 */
function backAction() {
  const ov = topOverlay();
  if (ov) { ov.closeOverlay?.(); return true; }
  if (document.querySelector('.tag-editor input')) { put(document.querySelector('.tag-editor')); return true; }
  if (document.body.classList.contains('detail-open') && narrowMq.matches) { closeDetail(); return true; }
  if (document.body.classList.contains('side-open')) { document.body.classList.remove('side-open'); return true; }
  if (S.picked.size) { clearPicks(); return true; }
  if (S.filtersOpen) { toggleFilters(); return true; }
  if (filterCount() || S.f.sort !== 'name') { resetFilters(); return true; }
  if (S.q) { clearSearch(); return true; }
  if (navStack.length) { go(navStack.pop(), false); return true; }
  const v = S.view;
  if (v.mode !== 'place') { go({}, false); return true; }
  if (v.place) {
    const up = S.items.get(v.place)?.parent_id;
    go({ place: up && S.items.has(up) ? up : null }, false);
    return true;
  }
  return false;
}

/** Вернуть фокус окну и списку после «Назад»: колесо мыши сразу листает список. */
function refocus() {
  if (!isTauri || isAndroid) return;
  getCurrentWebview().setFocus().catch(() => {});
  const a = document.activeElement;
  if (!a || a === document.body) $('list').focus({ preventScroll: true });
}

function topOverlay() {
  const all = document.querySelectorAll('.overlay-top');
  return all[all.length - 1];
}

async function start() {
  if (!isTauri) {
    document.body.textContent = 'Best Inventory работает как программа: запустите npm run tauri dev.';
    return;
  }
  if (lsGet('sideHidden', false)) document.body.classList.add('side-hidden');
  if (isAndroid) applyStatusBar();
  renderDetail();
  try { S.ai = await invoke('get_ai'); } catch { /* без настроек распознавания */ }
  await refresh();
  pollStatus();
  // Проверка обновлений при запуске — не чаще раза в сутки, молча при ошибке.
  setTimeout(() => checkForUpdates(updateUi), 3000);

  let dataTimer = null;
  await listen('data-changed', () => {
    clearTimeout(dataTimer);
    dataTimer = setTimeout(async () => {
      await refresh();
      // Открытую вещь обновляем, только если её сейчас не редактируют.
      const c = S.cur;
      const editing = saveTimer || $('detail').contains(document.activeElement);
      if (c?.id && !editing) {
        try { S.cur = await invoke('get_item', { id: c.id }); renderDetail(); } catch { S.cur = null; S.sel = null; renderDetail(); }
      }
    }, 300);
  });
  await listen('sync-status', (e) => { S.sync = e.payload; renderSyncButton(); settingsDlg?.drawStatus(); });

  // «Назад» (кнопка Android, мышь, Alt+←): сначала закрывает окно поверх, потом поднимается по местам.
  // «Назад»: кнопка Android (через MainActivity.kt) и боковая кнопка мыши на ПК.
  window.biBack = backAction;

  // Android: клавиатура (свайп по пробелу) двигает курсор «стрелками». Стрелка у края текста, которую
  // поле уже не использует, WebView считает переходом к соседней кнопке — фокус уходит из поля,
  // клавиатура закрывается и печатать (в том числе после смены языка) нельзя. Оставляем такие стрелки полю.
  if (isAndroid) {
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      if (!(t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)) return;
      if (t instanceof HTMLInputElement && !['text', 'search', 'password', 'url', 'email', 'tel', ''].includes(t.type)) return;
      const len = t.value.length;
      const atStart = t.selectionStart === 0 && t.selectionEnd === 0;
      const atEnd = t.selectionStart === len && t.selectionEnd === len;
      const single = t instanceof HTMLInputElement;
      if ((e.key === 'ArrowLeft' && atStart) || (e.key === 'ArrowRight' && atEnd)
        || (e.key === 'ArrowUp' && (single || atStart)) || (e.key === 'ArrowDown' && (single || atEnd))) {
        e.preventDefault();
      }
    }, true);
  }

  $('list').addEventListener('scroll', () => listMore?.(), { passive: true });
  bindListPointer();

  // Боковые кнопки мыши «Назад»/«Вперёд» (Windows): обрабатываем сами. Иначе WebView2 переходит
  // по истории своими силами и забирает фокус у окна — колесо не крутит список до щелчка.
  if (!isAndroid) {
    const side = (e) => e.button === 3 || e.button === 4;
    window.addEventListener('mousedown', (e) => { if (side(e)) e.preventDefault(); });
    window.addEventListener('mouseup', (e) => {
      if (!side(e)) return;
      e.preventDefault();
      if (e.button === 3) { backAction(); refocus(); }
    });
  }

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); openSearch(true); }
    else if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); newItem(); }
    else if (mod && e.key.toLowerCase() === 'a' && !e.target.closest?.('input, textarea') && !topOverlay()) { e.preventDefault(); pickAll(); }
    else if (e.key === 'Escape') {
      const ov = topOverlay();
      if (ov) ov.closeOverlay?.();
      else if (S.picked.size) clearPicks();
      else if (document.body.classList.contains('detail-open')) closeDetail();
    }
  });
  window.addEventListener('beforeunload', () => { if (saveTimer) saveNow(); });
}

start().catch((e) => toast(String(e), 'err', 10000));
