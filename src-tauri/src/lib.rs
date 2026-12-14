pub mod import_ho;
pub mod local_ai;
pub mod photos;
pub mod store;
pub mod sync;
pub mod xlsx_io;

use std::sync::Arc;
use store::{ItemFull, ItemIn, PhotoRow, Res, Snapshot, S};
use tauri::{Emitter, Manager, State};

pub struct AppState {
    core: Arc<store::Core>,
    sync: Arc<sync::Sync>,
}

#[tauri::command]
fn snapshot(st: State<AppState>) -> Res<Snapshot> {
    st.core.db().snapshot()
}

#[tauri::command]
fn get_item(st: State<AppState>, id: String) -> Res<ItemFull> {
    st.core.db().get_item(&id)
}

#[tauri::command]
fn save_item(st: State<AppState>, item: ItemIn) -> Res<String> {
    let id = st.core.db().save_item(item)?;
    Ok(id)
}

#[tauri::command]
fn move_item(st: State<AppState>, id: String, parent_id: Option<String>) -> Res<()> {
    st.core.db().move_item(&id, parent_id)?;
    Ok(())
}

#[tauri::command]
fn duplicate_item(st: State<AppState>, id: String) -> Res<String> {
    st.core.db().duplicate_item(&id)
}

#[tauri::command]
fn delete_item(st: State<AppState>, id: String) -> Res<usize> {
    let n = st.core.db().delete_item(&id)?;
    Ok(n)
}

#[tauri::command]
fn create_tag(st: State<AppState>, name: String, color: String) -> Res<String> {
    let id = st.core.db().create_tag(&name, &color)?;
    Ok(id)
}

#[tauri::command]
fn update_tag(st: State<AppState>, id: String, name: String, color: String, delete: bool) -> Res<()> {
    st.core.db().update_tag(&id, &name, &color, delete)?;
    Ok(())
}

/// Фото приходит из интерфейса уже уменьшенным JPEG в base64.
#[tauri::command(async)]
fn add_photo(st: State<'_, AppState>, item_id: String, data: String) -> Res<PhotoRow> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).s()?;
    let hash = photos::store(&st.core.dir, &bytes)?;
    let _ = photos::ensure_thumb(&st.core.dir, &hash);
    let row = st.core.db().add_photo(&item_id, &hash, None, None)?;
    Ok(row)
}

#[tauri::command]
fn delete_photo(st: State<AppState>, id: String) -> Res<()> {
    st.core.db().delete_photo(&id)?;
    Ok(())
}

#[tauri::command]
fn make_primary(st: State<AppState>, id: String) -> Res<()> {
    st.core.db().make_primary(&id)?;
    Ok(())
}

#[tauri::command]
fn sync_status(st: State<AppState>) -> sync::Status {
    st.sync.status()
}

#[tauri::command]
fn sync_now(st: State<AppState>) {
    st.sync.nudge();
}

#[tauri::command]
fn set_device_name(st: State<AppState>, name: String) -> Res<()> {
    let name: String = name.trim().chars().take(40).collect();
    st.core.db().set_meta("device_name", &name)?;
    Ok(())
}

#[tauri::command]
fn set_library_key(st: State<AppState>, key: String) -> Res<String> {
    let n = store::normalize_key(&key);
    if n.len() < 8 {
        return Err("Ключ слишком короткий: нужно не меньше 8 букв и цифр.".into());
    }
    st.core.db().set_meta("lib_key", &n)?;
    st.sync.nudge();
    Ok(store::format_key(&n))
}

#[tauri::command]
fn new_library_key(st: State<AppState>) -> Res<String> {
    let k = store::new_key();
    st.core.db().set_meta("lib_key", &store::normalize_key(&k))?;
    st.sync.nudge();
    Ok(k)
}

#[tauri::command]
fn add_peer(st: State<AppState>, addr: String) -> Res<String> {
    let a = sync::normalize_addr(&addr);
    if a.len() < 4 || a.contains(' ') {
        return Err("Введите адрес вида 192.168.1.10 или 192.168.1.10:47810.".into());
    }
    let mut list = st.sync.manual_list();
    if !list.contains(&a) {
        list.push(a.clone());
        st.sync.set_manual(&list)?;
    }
    st.sync.nudge();
    Ok(a)
}

#[tauri::command]
fn remove_peer(st: State<AppState>, addr: String, dev: Option<String>) -> Res<()> {
    let list: Vec<String> = st.sync.manual_list().into_iter().filter(|a| *a != addr).collect();
    st.sync.set_manual(&list)?;
    if let Some(d) = dev {
        st.sync.forget(&d);
    }
    Ok(())
}

/// Настройки распознавания фото. Хранятся только на этом устройстве (таблица meta не синхронизируется).
#[derive(serde::Serialize, serde::Deserialize)]
struct AiSettings {
    /// Один из AI_PROVIDERS.
    provider: String,
    /// Ключ API каждого поставщика; пустой — не введён.
    keys: std::collections::BTreeMap<String, String>,
    /// Выбранная модель там, где её можно сменить (OpenRouter, Groq, LM Studio); пусто — по умолчанию.
    models: std::collections::BTreeMap<String, String>,
    /// Адрес LM Studio: на ПК — localhost, на телефоне — адрес ПК в сети.
    lmstudio_url: String,
    /// Своя инструкция для модели; пусто — стандартная (DEFAULT_PROMPT в src/recognize-core.js).
    #[serde(default)]
    prompt: String,
    auto: bool,
}

/// Поставщик → запись в meta, где лежит его ключ (имена первых двух остались от прежних версий).
const AI_PROVIDERS: [(&str, &str); 5] = [
    ("gemini", "ai_gemini_key"),
    ("claude", "ai_key"),
    ("openrouter", "ai_openrouter_key"),
    ("groq", "ai_groq_key"),
    ("lmstudio", "ai_lmstudio_key"),
];

#[tauri::command]
fn get_ai(st: State<AppState>) -> Res<AiSettings> {
    let db = st.core.db();
    let mut keys = std::collections::BTreeMap::new();
    let mut models = std::collections::BTreeMap::new();
    for (p, meta) in AI_PROVIDERS {
        keys.insert(p.to_string(), db.meta(meta)?.unwrap_or_default());
        models.insert(p.to_string(), db.meta(&format!("ai_model_{p}"))?.unwrap_or_default());
    }
    Ok(AiSettings {
        provider: db
            .meta("ai_provider")?
            .filter(|p| AI_PROVIDERS.iter().any(|(k, _)| k == p))
            .unwrap_or_else(|| "gemini".into()),
        keys,
        models,
        lmstudio_url: db.meta("ai_lmstudio_url")?.unwrap_or_default(),
        prompt: db.meta("ai_prompt")?.unwrap_or_default(),
        auto: db.meta("ai_auto")?.map(|v| v != "0").unwrap_or(true),
    })
}

#[tauri::command]
fn set_ai(st: State<AppState>, settings: AiSettings) -> Res<()> {
    let db = st.core.db();
    let provider = AI_PROVIDERS.iter().find(|(k, _)| *k == settings.provider).map_or("gemini", |(k, _)| k);
    db.set_meta("ai_provider", provider)?;
    for (p, meta) in AI_PROVIDERS {
        if let Some(k) = settings.keys.get(p) {
            db.set_meta(meta, k.trim())?;
        }
        if let Some(m) = settings.models.get(p) {
            db.set_meta(&format!("ai_model_{p}"), m.trim())?;
        }
    }
    db.set_meta("ai_lmstudio_url", settings.lmstudio_url.trim())?;
    db.set_meta("ai_prompt", settings.prompt.trim())?;
    db.set_meta("ai_auto", if settings.auto { "1" } else { "0" })
}

/// Запрос к LM Studio: `path` вроде `/v1/models`; `body` — JSON для POST, пусто — GET.
#[tauri::command(async)]
fn lmstudio(base: String, path: String, body: Option<String>) -> Res<local_ai::Reply> {
    if !path.starts_with("/v1/") {
        return Err("Неизвестный запрос к LM Studio.".into());
    }
    // Локальная модель на слабом ПК может думать над фото несколько минут.
    let timeout = std::time::Duration::from_secs(if body.is_some() { 600 } else { 10 });
    local_ai::request(&base, &path, body.as_deref(), timeout)
}

#[tauri::command(async)]
fn import_homeorganizer(app: tauri::AppHandle, st: State<'_, AppState>, path: String) -> Res<import_ho::Report> {
    let progress = |msg: String| {
        let _ = app.emit("import-progress", msg);
    };
    let rep = import_ho::import(&st.core, std::path::Path::new(&path), &progress)?;
    Ok(rep)
}

/// Путь из системного окна выбора файла: на ПК — обычный путь, на Android — content://-адрес.
fn picked(path: &str) -> tauri_plugin_fs::FilePath {
    use std::str::FromStr;
    tauri_plugin_fs::FilePath::from_str(path).expect("FilePath::from_str не ошибается")
}

/// Импорт таблицы Excel (Find My Stuff или Best Inventory).
#[tauri::command(async)]
fn import_xlsx(app: tauri::AppHandle, st: State<'_, AppState>, path: String) -> Res<xlsx_io::ImportReport> {
    use tauri_plugin_fs::FsExt;
    let bytes = app.fs().read(picked(&path)).map_err(|e| format!("Не удалось открыть файл: {e}"))?;
    let progress = |msg: String| {
        let _ = app.emit("import-progress", msg);
    };
    xlsx_io::import(&st.core, &bytes, &progress)
}

/// Экспорт всех вещей в таблицу Excel по выбранному пути. Возвращает число вещей.
#[tauri::command(async)]
fn export_xlsx(app: tauri::AppHandle, st: State<'_, AppState>, path: String, photos: bool) -> Res<usize> {
    use std::io::Write;
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let progress = |msg: String| {
        let _ = app.emit("export-progress", msg);
    };
    // Сначала во временный файл рядом с базой, затем копией в выбранное место (на Android — content://).
    let tmp = st.core.dir.join("export-tmp.xlsx");
    let res = (|| -> Res<usize> {
        let n = xlsx_io::export(&st.core, photos, &tmp, &progress)?;
        let mut opts = OpenOptions::new();
        opts.read(false).write(true).create(true).truncate(true);
        let mut f = app.fs().open(picked(&path), opts).map_err(|e| format!("Не удалось записать файл: {e}"))?;
        let mut src = std::fs::File::open(&tmp).map_err(|e| e.to_string())?;
        std::io::copy(&mut src, &mut f).map_err(|e| format!("Не удалось записать файл: {e}"))?;
        f.flush().map_err(|e| format!("Не удалось записать файл: {e}"))?;
        Ok(n)
    })();
    let _ = std::fs::remove_file(&tmp);
    res
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init());
    // На ПК окно открывается с прежними размером, положением и развёрнутостью.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_window_state::Builder::default().build());
    builder
        // Фото для <img>: http://photo.localhost/thumb/<hash> (Windows, Android), photo://localhost/… (прочие).
        .register_asynchronous_uri_scheme_protocol("photo", |ctx, req, responder| {
            let dir = ctx.app_handle().state::<AppState>().core.dir.clone();
            let path = req.uri().path().to_string();
            std::thread::spawn(move || responder.respond(photos::serve(&dir, &path)));
        })
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            let core = Arc::new(store::Core::open(&dir).map_err(|e| format!("База данных: {e}"))?);
            let handle = app.handle().clone();
            let sync = sync::Sync::start(
                core.clone(),
                Box::new(move |ev, payload| {
                    let _ = handle.emit(ev, payload);
                }),
            );
            app.manage(AppState { core, sync });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            snapshot,
            get_item,
            save_item,
            move_item,
            delete_item,
            duplicate_item,
            create_tag,
            update_tag,
            add_photo,
            delete_photo,
            make_primary,
            sync_status,
            sync_now,
            set_device_name,
            set_library_key,
            new_library_key,
            add_peer,
            remove_peer,
            get_ai,
            set_ai,
            lmstudio,
            import_homeorganizer,
            import_xlsx,
            export_xlsx
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить Best Inventory");
}
