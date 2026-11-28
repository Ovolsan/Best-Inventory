// Проверка распознавания на ваших же данных: берёт вещи, у которых уже есть фото и срок годности,
// распознаёт их тем же запросом, что и программа, и сравнивает с тем, что записано.
//
//   $env:GEMINI_API_KEY = "..."; node tools/test-recognize.mjs 10 [модель Gemini]
//   $env:ANTHROPIC_API_KEY = "sk-ant-..."; node tools/test-recognize.mjs 10 claude
//   $env:OPENROUTER_API_KEY = "sk-or-..."; node tools/test-recognize.mjs 10 openrouter [модель]
//   $env:GROQ_API_KEY = "gsk_..."; node tools/test-recognize.mjs 10 groq [модель]
//   node tools/test-recognize.mjs 10 lmstudio <модель> [--lm=http://localhost:1234]
//
// Число — сколько вещей проверить (по умолчанию 10). Каждая вещь — один запрос к модели.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { askClaude, askGemini, askOpenAI, fetchPost, MAX_PHOTOS, GEMINI_MODEL, GEMINI_OPTIONS } from '../src/recognize-core.js';

const count = Number(process.argv[2] || 10);
const which = process.argv[3] || GEMINI_MODEL;
const pos = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const lm = process.argv.find((a) => a.startsWith('--lm='))?.slice(5) || 'http://localhost:1234';
const ask = which === 'claude'
  ? (p) => askClaude({ client: new Anthropic(), ...p })
  : which === 'openrouter' || which === 'groq'
    ? (p) => askOpenAI({ provider: which, key: process.env[`${which.toUpperCase()}_API_KEY`], model: pos[2], ...p })
  : which === 'lmstudio'
    ? (p) => askOpenAI({ provider: which, model: pos[2], post: fetchPost(`${lm}/v1/chat/completions`), ...p })
    : (p) => askGemini({ ai: new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, ...GEMINI_OPTIONS }), model: which, ...p });

// Папка с тестовыми фото: ожидаемый срок в начале имени файла («2027-03-12__что-угодно.jpg», «none__….jpg»).
const fixtures = process.argv.find((a) => a.startsWith('--dir='))?.slice(6);
const dir = path.join(process.env.LOCALAPPDATA || '', 'com.bestinventory.app');
const db = new DatabaseSync(path.join(dir, 'inventory.db'), { readOnly: true });

const items = db.prepare(`
  SELECT i.id, i.name, i.expires, i.parent_id FROM items i
  WHERE i.del = 0 AND i.expires != '' AND EXISTS (SELECT 1 FROM photos p WHERE p.item_id = i.id AND p.del = 0)
  ORDER BY i.upd DESC`).all().slice(0, count);
const names = db.prepare("SELECT name FROM items WHERE del = 0 AND name != '' LIMIT 20").all().map((r) => r.name);
const tags = db.prepare('SELECT name FROM tags WHERE del = 0').all().map((r) => r.name);
const photosOf = db.prepare('SELECT hash FROM photos WHERE item_id = ? AND del = 0 ORDER BY pos, id');
const nameOf = db.prepare('SELECT name, parent_id FROM items WHERE id = ?');

const sniff = (b) => (b[0] === 0xff ? 'image/jpeg' : b[0] === 0x89 ? 'image/png' : 'image/webp');
let sameDate = 0;
let inTok = 0;
let outTok = 0;
const t0 = Date.now();
if (fixtures) {
  let ok = 0;
  const files = fs.readdirSync(fixtures).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  console.log(`Тестовые фото: ${files.length}, модель: ${which}.\n`);
  for (const f of files) {
    const want = f.split('__')[0] === 'none' ? '' : f.split('__')[0];
    const b = fs.readFileSync(path.join(fixtures, f));
    try {
      const r = await ask({ images: [{ media_type: sniff(b), data: b.toString('base64') }], examples: names, tags, place: '',
        onWait: (status, s) => console.log(`         (ответ ${status}, жду ${s} с)`) });
      const hit = r.expires === want;
      if (hit) ok++;
      console.log(`${hit ? 'ВЕРНО  ' : 'НЕВЕРНО'} ${f}: ожидалось ${want || '—'}, получено ${r.expires || '—'} («${r.expires_text || '—'}»), название «${r.name}»`);
    } catch (e) {
      console.log(`ОШИБКА  ${f}: ${e.message}`);
    }
  }
  console.log(`\nСрок верный: ${ok} из ${files.length}.`);
  process.exit(0);
}
console.log(`Проверяю ${items.length} вещей со сроком годности и фото, модель: ${which}.\n`);
for (const it of items) {
  const images = photosOf.all(it.id).slice(0, MAX_PHOTOS)
    .map((p) => fs.readFileSync(path.join(dir, 'photos', p.hash)))
    .filter((b) => b.length < 5 * 1024 * 1024)
    .map((b) => ({ media_type: sniff(b), data: b.toString('base64') }));
  const chain = [];
  for (let p = it.parent_id; p; ) { const r = nameOf.get(p); if (!r) break; chain.unshift(r.name); p = r.parent_id; }
  try {
    const r = await ask({
      images, examples: names.filter((n) => n !== it.name), tags, place: chain.join(' › '),
      onWait: (status, s) => console.log(`         (ответ ${status}, жду ${s} с)`),
    });
    const ok = r.expires === it.expires;
    if (ok) sameDate++;
    inTok += r.usage.input_tokens;
    outTok += r.usage.output_tokens;
    console.log(`${ok ? 'СОВПАЛО ' : 'ИНАЧЕ  '} было: «${it.name}», ${it.expires}`);
    console.log(`         стало: «${r.name}», ${r.expires || '—'}  (на упаковке: ${r.expires_text || '—'}; теги: ${r.tags.join(', ') || '—'})\n`);
  } catch (e) {
    console.log(`ОШИБКА  «${it.name}»: ${e.message}\n`);
  }
}
console.log(`Срок совпал: ${sameDate} из ${items.length}. Токены: вход ${inTok}, выход ${outTok}. Время: ${((Date.now() - t0) / 1000).toFixed(0)} с.`);
