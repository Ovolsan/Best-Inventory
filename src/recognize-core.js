// Запрос к модели для распознавания вещи по фото: Gemini (Google), Claude (Anthropic),
// OpenRouter, Groq или LM Studio на ПК.
// Без браузерных API: этот же модуль использует проверка tools/test-recognize.mjs (Node) —
// одинаковые запрос и разбор ответа в программе и в проверке.
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

export const GEMINI_MODEL = 'gemini-3.5-flash';
/** Параметры клиента GoogleGenAI: часть моделей доступна только в v1beta. */
export const GEMINI_OPTIONS = { apiVersion: 'v1beta' };
export const CLAUDE_MODEL = 'claude-opus-5-5';
/** Длинная сторона картинки для модели: больше не даёт выигрыша, только тратит токены. */
export const MAX_SIDE = 1568;
export const MAX_PHOTOS = 4;

const Result = z.object({
  name: z.string().describe('Короткое название вещи, как в списке инвентаря. Пусто, если не понятно, что это.'),
  expires: z.string().describe('Срок годности ГГГГ-ММ-ДД. Пусто, если на фото его нет.'),
  expires_text: z.string().describe('Дата или срок ровно как напечатаны на упаковке. Пусто, если нет.'),
  qty: z.number().describe('Сколько одинаковых штук видно на фото; 1, если одна.'),
  unit: z.string().describe('Единица количества, если важна (шт., уп.). Обычно пусто.'),
  barcode: z.string().describe('Цифры штрихкода, если они читаются полностью. Иначе пусто.'),
  tags: z.array(z.string()).describe('Подходящие теги только из предложенного списка.'),
  note: z.string().describe('Одна короткая полезная деталь с упаковки (вес, объём, модель). Пусто, если нечего добавить.'),
});

/** То же, но терпимо к пропущенным полям: так отвечают модели без строгой JSON-схемы. */
const Loose = z.object({
  name: z.string().catch(''),
  expires: z.string().catch(''),
  expires_text: z.string().catch(''),
  qty: z.coerce.number().catch(1),
  unit: z.string().catch(''),
  barcode: z.coerce.string().catch(''),
  tags: z.array(z.string()).catch([]),
  note: z.string().catch(''),
});

/** JSON из ответа: без рассуждений <think>…</think> и без обёртки ```json. */
function jsonOf(text) {
  const t = String(text).replace(/<think>[\s\S]*?<\/think>/g, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('Модель ответила не в том формате. Попробуйте ещё раз или другую модель.');
  return t.slice(a, b + 1);
}

/** Стандартная инструкция для модели. Пользователь может заменить её своей в настройках. */
export const DEFAULT_PROMPT = `Ты помогаешь вести домашний инвентарь. По фотографиям одной вещи определи, что это, и прочитай с упаковки срок годности.

Название: короткое и узнаваемое, как человек подписал бы коробку: вид вещи, марка и размер, если они важны («Рисова крупа 500 г», «Кабель HDMI 2 м», «Аспирин 100 мг»). Пиши на том же языке и в том же стиле, что и примеры названий из этого инвентаря, которые даны в запросе.

Срок годности:
- «годен до» / «вжити до» / «best before» / «exp» с полной датой — бери её;
- только месяц и год — последний день этого месяца;
- дата изготовления и срок хранения («изготовлено 03.2026, хранить 12 месяцев») — посчитай дату окончания;
- если даты нет или её не прочитать уверенно — оставь пусто и ничего не выдумывай.
Числа вроде 12/03/26 читай как день/месяц/год, если на упаковке не указано иное.

Если на фото несколько разных вещей, описывай главную, ту, что крупнее и в центре.`;
/** Своя инструкция, если задана, иначе стандартная. */
const systemOf = (prompt) => (prompt && prompt.trim()) || DEFAULT_PROMPT;

function contextText({ examples, tags, place }) {
  const today = new Date().toISOString().slice(0, 10);
  return [
    `Сегодня ${today}.`,
    place ? `Вещь лежит здесь: ${place}.` : '',
    examples.length ? `Примеры названий из этого инвентаря: ${examples.map((n) => `«${n}»`).join(', ')}.` : '',
    tags.length ? `Теги, из которых можно выбирать: ${tags.map((n) => `«${n}»`).join(', ')}.` : 'Тегов пока нет — оставь список тегов пустым.',
  ].filter(Boolean).join('\n');
}

/** Без фото модель «угадывает» по примерам названий — такой запрос не отправляем. */
function needImages(images) {
  if (!images?.length) throw new Error('Нет фото для распознавания.');
}

/** Проверяет и чистит ответ модели. */
function finish(text, tags, usage) {
  const r = Loose.parse(JSON.parse(jsonOf(text)));
  if (r.expires && !/^\d{4}-\d{2}-\d{2}$/.test(r.expires)) r.expires = '';
  if (r.barcode) r.barcode = r.barcode.replace(/\D/g, '');
  const allowed = new Set(tags.map((t) => t.toLowerCase()));
  r.tags = r.tags.filter((t) => allowed.has(t.toLowerCase()));
  r.usage = usage;
  return r;
}

/**
 * Общие параметры функций ask*:
 * images   — фото в base64: [{ data, media_type }], используются первые MAX_PHOTOS;
 * examples — примеры названий из инвентаря (задают язык и стиль);
 * tags     — имена существующих тегов;
 * place    — где лежит вещь.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Повторяет запрос, когда сервер перегружен (503) или исчерпан поминутный лимит (429):
 * на бесплатном тарифе Gemini это 5 запросов в минуту на модель.
 */
async function withRetry(fn, onWait) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const status = e?.status;
      if (attempt >= 3 || (status !== 503 && status !== 429)) throw e;
      const hinted = /retry in ([\d.]+)s/i.exec(String(e?.message))?.[1];
      const wait = Math.min(60, hinted ? Number(hinted) + 1 : 4 * 2 ** attempt);
      onWait?.(status, wait);
      await sleep(wait * 1000);
    }
  }
}

/** Gemini через официальный SDK Google (@google/genai). `ai` — экземпляр GoogleGenAI. */
export async function askGemini({ ai, model = GEMINI_MODEL, images, examples, tags, place, onWait, prompt }) {
  needImages(images);
  const response = await withRetry(() => ai.models.generateContent({
    model,
    contents: [{
      role: 'user',
      parts: [
        ...images.slice(0, MAX_PHOTOS).map((img) => ({ inlineData: { mimeType: img.media_type, data: img.data } })),
        { text: contextText({ examples, tags, place }) },
      ],
    }],
    config: {
      systemInstruction: systemOf(prompt),
      responseMimeType: 'application/json',
      responseJsonSchema: z.toJSONSchema(Result),
    },
  }), onWait);
  const text = response.text;
  if (!text) {
    const reason = response.promptFeedback?.blockReason || response.candidates?.[0]?.finishReason || 'пустой ответ';
    throw new Error(`Gemini не ответил (${reason}).`);
  }
  const u = response.usageMetadata || {};
  return finish(text, tags, { input_tokens: u.promptTokenCount || 0, output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) });
}

/** Claude через официальный SDK Anthropic. `client` — экземпляр Anthropic. */
export async function askClaude({ client, images, examples, tags, place, prompt }) {
  needImages(images);
  const response = await client.beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    // Если модель откажется отвечать по соображениям безопасности, сервер сам повторит запрос на запасной модели.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: zodOutputFormat(Result) },
    system: systemOf(prompt),
    messages: [{
      role: 'user',
      content: [
        ...images.slice(0, MAX_PHOTOS).map((img) => ({ type: 'image', source: { type: 'base64', ...img } })),
        { type: 'text', text: contextText({ examples, tags, place }) },
      ],
    }],
  });
  if (response.stop_reason === 'refusal') throw new Error('Модель отказалась распознавать это фото.');
  if (response.stop_reason === 'max_tokens') throw new Error('Ответ распознавания оборвался. Попробуйте ещё раз.');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return finish(text, tags, response.usage);
}

/**
 * Поставщики с API в формате OpenAI (/v1/chat/completions).
 * maxPhotos — сколько фото принимает модель в одном запросе.
 */
export const OPENAI_COMPAT = {
  openrouter: {
    name: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'google/gemma-4-31b-it:free',
    maxPhotos: 4,
    headers: { 'X-Title': 'Best Inventory' },
  },
  groq: {
    name: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'qwen/qwen3.8-27b',
    maxPhotos: 3,
    headers: {},
  },
  lmstudio: {
    name: 'LM Studio',
    url: '/v1/chat/completions',
    model: '',
    maxPhotos: 2,
    headers: {},
  },
};

/** Ошибка HTTP от поставщика: `status` — код (по нему withRetry решает, повторять ли), `provider` — чей. */
export class ApiHttpError extends Error {
  constructor(provider, status, message) {
    super(message);
    this.name = 'ApiHttpError';
    this.provider = provider;
    this.status = status;
  }
}

/** Обычный POST из окна программы или из Node: оба сервера (OpenRouter, Groq) разрешают такие запросы. */
export const fetchPost = (url) => async (body, headers) => {
  const res = await fetch(url, { method: 'POST', headers, body });
  return { status: res.status, text: await res.text() };
};

/** Текст ошибки из тела ответа в формате OpenAI: {"error":{"message":…}} или {"message":…}. */
function errorText(text) {
  try {
    const j = JSON.parse(text);
    const m = j.error?.message ?? j.error ?? j.message ?? j.detail;
    return typeof m === 'string' ? m : JSON.stringify(m);
  } catch {
    return text;
  }
}

/** Пояснение формата для моделей без строгой JSON-схемы. */
const JSON_HINT = 'Ответь только одним JSON-объектом без пояснений и без ```, с полями: '
  + 'name (строка), expires (ГГГГ-ММ-ДД или ""), expires_text (строка), qty (число), unit (строка), '
  + 'barcode (строка из цифр или ""), tags (массив строк), note (строка).';

/**
 * Модель через API в формате OpenAI: OpenRouter, Groq или LM Studio.
 * provider — ключ OPENAI_COMPAT; post(body, headers) → {status, text} — как отправить запрос
 * (для LM Studio программа отправляет его через Rust, иначе — fetchPost).
 * Если модель не умеет строгую JSON-схему, запрос повторяется с режимом json_object, затем без режима.
 */
export async function askOpenAI({ provider, key, model, post, images, examples, tags, place, onWait, prompt }) {
  needImages(images);
  const p = OPENAI_COMPAT[provider];
  model = model || p.model;
  if (!model) throw new Error(`Не выбрана модель ${p.name}: Настройки → Распознавание фото.`);
  post = post || fetchPost(p.url);
  const { $schema, ...schema } = z.toJSONSchema(Result);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', ...p.headers };
  if (key) headers.Authorization = `Bearer ${key}`;
  const pics = images.slice(0, p.maxPhotos).map((img) => ({ type: 'image_url', image_url: { url: `data:${img.media_type};base64,${img.data}` } }));
  const formats = [
    { type: 'json_schema', json_schema: { name: 'inventory_item', schema, strict: true } },
    { type: 'json_object' },
    null,
  ];
  for (let i = 0; i < formats.length; i++) {
    const fmt = formats[i];
    const text = contextText({ examples, tags, place }) + (fmt?.type === 'json_schema' ? '' : `\n\n${JSON_HINT}`);
    const body = {
      model,
      messages: [{ role: 'system', content: systemOf(prompt) }, { role: 'user', content: [...pics, { type: 'text', text }] }],
      temperature: 0.2,
      ...(fmt ? { response_format: fmt } : {}),
    };
    const res = await withRetry(async () => {
      const r = await post(JSON.stringify(body), headers);
      if (r.status === 429 || r.status === 503) throw new ApiHttpError(provider, r.status, `${p.name} ${r.status}: ${errorText(r.text)}`);
      return r;
    }, onWait);
    if (res.status >= 200 && res.status < 300) {
      const data = JSON.parse(res.text);
      const choice = data.choices?.[0];
      if (choice?.finish_reason === 'length') throw new Error('Ответ распознавания оборвался. Попробуйте ещё раз.');
      const content = choice?.message?.content;
      const out = Array.isArray(content) ? content.filter((c) => c.type === 'text').map((c) => c.text).join('') : content;
      if (!out) throw new Error(`${p.name} не ответил (${choice?.finish_reason || 'пустой ответ'}).`);
      const u = data.usage || {};
      return finish(out, tags, { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 });
    }
    const msg = errorText(res.text);
    // Модель не поддерживает этот режим ответа — пробуем следующий, попроще.
    const formatProblem = (res.status === 400 || res.status === 422) && /response_format|json_schema|json_object|structured|schema|grammar/i.test(msg);
    if (!(formatProblem && i < formats.length - 1)) throw new ApiHttpError(provider, res.status, `${p.name} ${res.status}: ${msg}`.slice(0, 500));
  }
  throw new Error('недостижимо');
}
