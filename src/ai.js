// Распознавание вещи по фото в окне программы (одинаково на Windows и Android).
// Ключ API пользователь вписывает в настройках; он хранится только на этом устройстве.
// Поставщик — Gemini (Google), Claude (Anthropic), OpenRouter, Groq или LM Studio на ПК, выбирается в настройках.
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI, ApiError as GeminiError } from '@google/genai';
import { invoke } from '@tauri-apps/api/core';
import { askClaude, askGemini, askOpenAI, ApiHttpError, OPENAI_COMPAT, MAX_SIDE, MAX_PHOTOS, GEMINI_OPTIONS } from './recognize-core.js';

/** Фото из хранилища программы → JPEG base64 не больше MAX_SIDE по длинной стороне. */
async function loadForModel(url) {
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  const jpeg = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
  const bytes = new Uint8Array(await jpeg.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Понятное сообщение об ошибке для интерфейса. */
export function aiError(e) {
  const where = 'настройках → Распознавание фото';
  if (e instanceof GeminiError) {
    const m = String(e.message);
    if (e.status === 400 && /api key/i.test(m)) return `Ключ Gemini не подошёл. Проверьте его в ${where}.`;
    if (e.status === 401 || e.status === 403) return `У ключа Gemini нет доступа к модели. Проверьте ключ в ${where}.`;
    if (e.status === 429) return 'Исчерпан лимит Gemini (на бесплатном тарифе — 5 распознаваний в минуту). Подождите минуту.';
    if (e.status === 503) return 'Gemini сейчас перегружен. Попробуйте через минуту.';
    return `Gemini ответил ошибкой ${e.status}.`;
  }
  if (e instanceof ApiHttpError) {
    const name = OPENAI_COMPAT[e.provider]?.name || e.provider;
    const m = String(e.message);
    if (e.provider === 'lmstudio' && /image|vision|multimodal/i.test(m)) return `Модель в LM Studio не понимает фото. Выберите модель с пометкой Vision (например, Qwen VL или Gemma). ${m}`;
    if (e.status === 401) return `Ключ ${name} не подошёл. Проверьте его в ${where}.`;
    if (e.status === 402) return `${name} требует оплату для этой модели. Выберите бесплатную модель (у OpenRouter — с «:free» в конце) или пополните баланс. ${m}`;
    if (e.status === 403) return `У ключа ${name} нет доступа к модели. ${m}`;
    if (e.status === 404) return `${name}: модель не найдена. Проверьте название модели в ${where}. ${m}`;
    if (e.status === 413) return `${name}: фото слишком большие для этой модели. ${m}`;
    if (e.status === 429) return `Исчерпан лимит запросов ${name}. Подождите или выберите другую модель. ${m}`;
    if (e.status >= 500) return `${name} сейчас перегружен. Попробуйте через минуту.`;
    return m;
  }
  if (e instanceof Anthropic.AuthenticationError) return `Ключ Claude не подошёл. Проверьте его в ${where}.`;
  if (e instanceof Anthropic.PermissionDeniedError) return 'У ключа Claude нет доступа к модели. Проверьте ключ в консоли Anthropic.';
  if (e instanceof Anthropic.RateLimitError) return 'Слишком много запросов к Claude подряд. Подождите минуту.';
  if (e instanceof Anthropic.APIConnectionError) return 'Нет связи с сервером распознавания. Проверьте интернет.';
  if (e instanceof Anthropic.APIError) return `Claude ответил ошибкой ${e.status ?? ''}: ${e.message}`;
  if (e instanceof TypeError && /fetch/i.test(String(e.message))) return 'Нет связи с сервером распознавания. Проверьте интернет.';
  return String(e?.message || e);
}

/**
 * @param {object} p
 * @param {'gemini'|'claude'|'openrouter'|'groq'|'lmstudio'} p.provider
 * @param {string} p.key       ключ API выбранного поставщика
 * @param {string} [p.model]   модель (OpenRouter, Groq, LM Studio); пусто — по умолчанию
 * @param {string} [p.lmstudioUrl] адрес LM Studio
 * @param {string[]} p.urls    адреса фото (до 4 первых)
 * @param {string[]} p.examples примеры названий из инвентаря
 * @param {string[]} p.tags    имена существующих тегов
 * @param {string} p.place     где лежит вещь
 * @param {string} [p.prompt]  своя инструкция для модели; пусто — стандартная
 * @param {(status:number, seconds:number)=>void} [p.onWait] сервер занят — ждём и повторяем
 */
export async function recognize({ provider, key, model, lmstudioUrl, urls, examples, tags, place, onWait, prompt }) {
  const data = await Promise.all(urls.slice(0, MAX_PHOTOS).map(loadForModel));
  const images = data.map((d) => ({ media_type: 'image/jpeg', data: d }));
  if (provider === 'claude') {
    const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 1 });
    return askClaude({ client, images, examples, tags, place, prompt });
  }
  if (provider === 'lmstudio') {
    const post = async (body) => invoke('lmstudio', { base: lmstudioUrl || '', path: '/v1/chat/completions', body })
      .then((r) => ({ status: r.status, text: r.body }));
    return askOpenAI({ provider, key: '', model, post, images, examples, tags, place, onWait, prompt });
  }
  if (OPENAI_COMPAT[provider]) return askOpenAI({ provider, key, model, images, examples, tags, place, onWait, prompt });
  const ai = new GoogleGenAI({ apiKey: key, ...GEMINI_OPTIONS });
  return askGemini({ ai, images, examples, tags, place, onWait, prompt });
}

/** Модели, загруженные в LM Studio (id для поля «Модель»). Бросает ошибку, если сервер не отвечает. */
export async function lmstudioModels(base) {
  const r = await invoke('lmstudio', { base: base || '', path: '/v1/models', body: null });
  if (r.status !== 200) throw new Error(`LM Studio ответил ${r.status}: ${r.body.slice(0, 200)}`);
  return (JSON.parse(r.body).data || []).map((m) => m.id).filter((id) => !/embed/i.test(id));
}

/** Бесплатные модели OpenRouter, которые понимают фото (список публичный, ключ не нужен). */
export async function openrouterFreeVision() {
  const r = await fetch('https://openrouter.ai/api/v1/models');
  const { data } = await r.json();
  return data
    .filter((m) => (m.architecture?.input_modalities || []).includes('image') && (m.architecture?.output_modalities || ['text']).includes('text'))
    .filter((m) => Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0 && m.id.endsWith(':free'))
    .map((m) => m.id);
}
