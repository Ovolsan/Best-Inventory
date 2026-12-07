# Best Inventory

Домашний инвентарь для Windows и Android: что где лежит, сколько, до какого срока годно.
Устройства с одинаковым ключом библиотеки синхронизируются по локальной сети — без сервера и интернета.

**Скачать:** [последний выпуск](https://github.com/Ovolsan/Best-Inventory/releases/latest) — установщик для Windows 10/11 и APK для Android (arm64).

## Возможности

- Места и вещи деревом: «Дом › Кухня › Шкаф › …», список или плитка, фото у каждой вещи.
- Срок годности с подсветкой: что просрочено, что истекает в ближайшие 30 дней.
- Распознавание по фото: название, срок годности, штрихкод, количество и теги заполняет нейросеть — Gemini, Claude, OpenRouter, Groq или своя модель в LM Studio на ПК.
- Синхронизация ПК и телефона по Wi-Fi при запуске и по кнопке; запросы подписаны ключом библиотеки.
- Перенос нескольких вещей: выделение через Ctrl/Shift или удержанием, затем «Вставить» в нужном месте.
- Теги с подсказками, поиск по названию, заметке и штрихкоду.
- Импорт и экспорт Excel (.xlsx): таблицы Find My Stuff и Best Inventory — с местами, тегами, сроками и фото в ячейках.
- Импорт из Home Organizer (adb-бэкап или папка приложения) — со всеми местами, тегами, сроками и фото.
- Расширенный поиск: фильтры по месту, виду, сроку годности, фото и тегам, сортировка по сроку или по дате изменения.
- Дублирование вещи; на телефоне — съёмка нескольких фото подряд встроенной камерой.
- Интерфейс под горизонтальные экраны: монитор, планшет, телефон боком.

## Устройство

| Часть | Где | Что делает |
| --- | --- | --- |
| База | `src-tauri/src/store.rs` | SQLite. Каждая строка несёт время изменения, устройство и номер записи; удаление — тоже изменение. |
| Синхронизация | `src-tauri/src/sync.rs` | При запуске и по кнопке. UDP-маяк (47809) для поиска, HTTP (47810+) для обмена. Запросы подписаны HMAC-SHA256 ключом библиотеки. Спор решает более позднее изменение. |
| Фото | `src-tauri/src/photos.rs` | Файлы по SHA-256 содержимого, миниатюры 320 px. В интерфейсе — `http://photo.localhost/thumb/<hash>`. |
| Импорт | `src-tauri/src/import_ho.rs` | Home Organizer: `.tar` из adb-бэкапа или папка приложения. Повторный импорт не создаёт копий. |
| Excel | `src-tauri/src/xlsx_io.rs` | Импорт и экспорт `.xlsx` (формат Find My Stuff + свои столбцы). Проверка: `cargo run --example xlsx -- <файл.xlsx> <папка>`. |
| Распознавание фото | `src/recognize-core.js`, `src/ai.js` | По фото заполняются название, срок годности, штрихкод, количество и теги. Поставщик в настройках: Gemini (`gemini-3.5-flash`, по умолчанию), Claude (`claude-opus-5-5`), OpenRouter и Groq (API в формате OpenAI, модель можно сменить) или LM Studio на ПК (запросы идут через `src-tauri/src/local_ai.rs`, так как LM Studio не разрешает запросы из окна программы). У каждого свой ключ. Запрос идёт из окна программы с ключом из настроек; ключ хранится только на устройстве (таблица `meta`, не синхронизируется). |
| Интерфейс | `src/main.js`, `src/styles/app.css` | Три колонки под горизонтальный экран: места и теги · список или плитка · карточка вещи. Оформление — дизайн-система HTML Note. |

Данные: Windows — `%LOCALAPPDATA%\com.bestinventory.app`, Android — внутренняя папка приложения.

## Сборка

```powershell
npm install
npm run tauri dev                                   # Windows, режим разработки
npm run tauri build                                 # Windows, установщик NSIS
npx tauri android build --debug --apk --target aarch64   # Android, отладочный APK
```

Проверка ядра без интерфейса (импорт и синхронизация двух устройств):

```powershell
cd src-tauri; cargo run --example selftest -- "<путь к ce_com.miquelcms.homeorganizer.tar>" "<пустая рабочая папка>"
```

Проверка распознавания (по одному запросу к модели на вещь):

```powershell
$env:GEMINI_API_KEY = "..."; node tools/test-recognize.mjs 10                 # свои вещи со сроком годности
$env:GEMINI_API_KEY = "..."; node tools/test-recognize.mjs 0 gemini-3.5-flash --dir=<папка>   # фото «2027-03-12__имя.jpg»
$env:ANTHROPIC_API_KEY = "sk-ant-..."; node tools/test-recognize.mjs 10 claude
$env:OPENROUTER_API_KEY = "sk-or-..."; node tools/test-recognize.mjs 10 openrouter
$env:GROQ_API_KEY = "gsk_..."; node tools/test-recognize.mjs 10 groq
node tools/test-recognize.mjs 10 lmstudio <модель из LM Studio>
```

## Лицензия

GPL-3.0 — см. [LICENSE](LICENSE).
