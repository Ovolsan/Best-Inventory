// Проверка обновлений (как в HTML Note): сравнивает версию программы с последним выпуском на GitHub
// и предлагает скачать установщик (Windows) или APK (Android). Сама ничего не скачивает и не ставит.
import pkg from '../package.json';
import { openUrl } from '@tauri-apps/plugin-opener';

const REPO = 'Ovolsan/Best-Inventory';
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const DAY = 24 * 60 * 60 * 1000;
const CHECKED_KEY = 'bi.update-checked';
const SKIP_KEY = 'bi.update-skip';
export const AUTO_KEY = 'bi.update-auto';

// Метка выпуска, если в один день выходит второй выпуск («20261206-2»): номер версии программы
// (2026.12.6) у них общий, а сравнивать с GitHub нужно точную метку.
export const APP_VERSION = pkg.releaseTag || pkg.version;

/**
 * Версия как список чисел. «2026.12.6», метка выпуска «20261206» и «20261206-2»
 * (второй выпуск за день) дают [2026, 12, 6] и [2026, 12, 6, 2].
 */
function parts(v) {
  const s = String(v).trim().replace(/^v/i, '');
  const date = s.match(/^(\d{4})(\d{2})(\d{2})(?:-(\d+))?$/);
  if (date) return date.slice(1).filter((x) => x != null).map(Number);
  return s.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
}
function newer(a, b) {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}
/** «2026.12.6» → «20261206», как подписаны выпуски на GitHub. */
export const versionLabel = (v) => {
  const p = parts(v);
  if (p.length < 3 || p[0] < 2000) return v;
  const base = `${p[0]}${String(p[1]).padStart(2, '0')}${String(p[2]).padStart(2, '0')}`;
  return p[3] ? `${base}-${p[3]}` : base;
};

const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, v); } catch { /* без запоминания */ } };
export const autoCheck = () => read(AUTO_KEY) !== '0';
export const setAutoCheck = (on) => write(AUTO_KEY, on ? '1' : '0');

/**
 * ui — { toast, choice, isAndroid }: choice({ title, text, buttons }) → значение нажатой кнопки или null.
 * manual — по кнопке: сообщает и «обновлений нет», и об ошибке, и показывает пропущенную версию.
 * Без manual (при запуске) — не чаще раза в сутки и молча, если что-то не так.
 */
export async function checkForUpdates(ui, { manual = false } = {}) {
  const { toast, choice, isAndroid } = ui;
  if (!manual) {
    if (!autoCheck()) return;
    if (Date.now() - Number(read(CHECKED_KEY) || 0) < DAY) return;
  }
  let release;
  try {
    const res = await fetch(API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub ответил ${res.status}`);
    release = await res.json();
  } catch (e) {
    if (manual) toast(`Не удалось проверить обновления: ${e.message || e}`, 'err', 6000);
    return;
  }
  write(CHECKED_KEY, String(Date.now()));

  const latest = release.tag_name;
  if (!latest || !newer(latest, APP_VERSION)) {
    if (manual) toast(`У вас последняя версия: ${versionLabel(APP_VERSION)}.`, 'ok', 3500);
    return;
  }
  if (!manual && read(SKIP_KEY) === latest) return;

  const file = (release.assets || []).find((a) => (isAndroid ? /\.apk$/i : /setup\.exe$/i).test(a.name));
  // Описание выпуска без разметки Markdown: заголовки, жирный, `код`, ссылки → просто текст.
  const notes = (release.body || '').trim()
    .replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/^- /gm, '• ')
    .split('\n').slice(0, 12).join('\n');
  const picked = await choice({
    title: 'Доступно обновление Best Inventory',
    text: `Новая версия: ${versionLabel(latest)}. У вас: ${versionLabel(APP_VERSION)}.${notes ? `\n\n${notes}` : ''}`,
    buttons: [
      { label: 'Пропустить эту версию', value: 'skip' },
      { label: 'Позже', value: 'later' },
      { label: file ? (isAndroid ? 'Скачать APK' : 'Скачать установщик') : 'Открыть страницу выпуска', value: 'get', primary: true },
    ],
  });
  if (picked === 'skip') write(SKIP_KEY, latest);
  if (picked === 'get') {
    const url = file ? file.browser_download_url : release.html_url;
    // Открываем только адреса GitHub: ничего другого проверке обновлений не нужно.
    if (!/^https:\/\/github\.com\//.test(url)) { toast(`Неожиданный адрес: ${url}`, 'err'); return; }
    try { await openUrl(url); } catch (e) { toast(`Не удалось открыть браузер: ${e}`, 'err', 6000); return; }
    toast(isAndroid
      ? 'Когда APK скачается, откройте его: новая версия встанет поверх, данные сохранятся.'
      : 'Когда установщик скачается, закройте Best Inventory и запустите его: данные сохранятся.', 'info', 9000);
  }
}
