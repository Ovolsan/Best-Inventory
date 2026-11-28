//! Импорт из Home Organizer (com.miquelcms.homeorganizer).
//!
//! Принимает резервную копию данных приложения:
//! * архив `.tar` (как `ce_com.miquelcms.homeorganizer.tar` из adb-бэкапа) — читается без распаковки;
//! * папку `com.miquelcms.homeorganizer` (или любую, внутри которой есть `databases/database-name`);
//! * сам файл `database-name` (фото тогда ищутся в `../files/`).
//!
//! Идентификаторы выводятся из старых (UUID v5), поэтому повторный импорт — в том числе на
//! другом устройстве — не создаёт копий, а уже изменённые у нас вещи не перезаписывает.

use crate::photos;
use crate::store::{Core, Row, ITEMS, ITEM_TAGS, PHOTOS, TAGS, Res, S};
use serde::Serialize;
use serde_json::Value as J;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Serialize, Default)]
pub struct Report {
    pub items: usize,
    pub tags: usize,
    pub photos: usize,
    pub skipped: usize,
    pub missing_photos: usize,
}

fn uid(kind: &str, id: impl std::fmt::Display) -> String {
    uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, format!("homeorganizer:{kind}:{id}").as_bytes())
        .simple()
        .to_string()
}

const PALETTE: [&str; 10] =
    ["#5aa9ff", "#51cf66", "#fcc419", "#ff6b6b", "#cc5de8", "#ff922b", "#22b8cf", "#94d82d", "#f06595", "#9a9ba3"];

enum Source {
    Tar(PathBuf),
    Dir(PathBuf),
}

fn find_db_dir(p: &Path) -> Option<PathBuf> {
    if p.join("databases").join("database-name").is_file() {
        return Some(p.to_path_buf());
    }
    let inner = p.join("com.miquelcms.homeorganizer");
    if inner.join("databases").join("database-name").is_file() {
        return Some(inner);
    }
    None
}

pub fn import(core: &Core, path: &Path, progress: &dyn Fn(String)) -> Res<Report> {
    let src = if path.is_dir() {
        Source::Dir(find_db_dir(path).ok_or("В папке нет базы Home Organizer (databases/database-name).")?)
    } else if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("tar")) {
        Source::Tar(path.to_path_buf())
    } else if path.file_name().is_some_and(|n| n == "database-name") {
        let base = path.parent().and_then(|p| p.parent()).ok_or("Не найдена папка приложения.")?;
        Source::Dir(base.to_path_buf())
    } else {
        return Err("Выберите архив .tar, папку com.miquelcms.homeorganizer или файл database-name.".into());
    };

    // База копируется во временную папку: SQLite при открытии дописывает журнал (-wal) в основной файл.
    let tmp = core.dir.join("import-tmp");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).s()?;
    let result = (|| {
        progress("Чтение базы Home Organizer…".into());
        match &src {
            Source::Dir(d) => {
                for suf in ["", "-wal", "-shm"] {
                    let f = d.join("databases").join(format!("database-name{suf}"));
                    if f.is_file() {
                        std::fs::copy(&f, tmp.join(format!("database-name{suf}"))).s()?;
                    }
                }
            }
            Source::Tar(t) => {
                let mut ar = tar::Archive::new(std::fs::File::open(t).s()?);
                for e in ar.entries().s()? {
                    let mut e = e.s()?;
                    let name = e.path().s()?.to_string_lossy().replace('\\', "/");
                    for suf in ["", "-wal", "-shm"] {
                        if name.ends_with(&format!("databases/database-name{suf}")) {
                            e.unpack(tmp.join(format!("database-name{suf}"))).s()?;
                        }
                    }
                }
            }
        }
        if !tmp.join("database-name").is_file() {
            return Err("В архиве нет базы Home Organizer (databases/database-name).".into());
        }
        let old = rusqlite::Connection::open(tmp.join("database-name")).s()?;
        run(core, &old, &src, progress)
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

struct Thing {
    id: i64,
    name: String,
    parent: Option<i64>,
    qty: f64,
    price: i64,
    barcode: String,
    note: String,
    expires: String,
    bought: String,
    warranty: String,
    created: i64,
}

fn run(core: &Core, old: &rusqlite::Connection, src: &Source, progress: &dyn Fn(String)) -> Res<Report> {
    let mut rep = Report::default();

    let tags: Vec<(i64, String, i64, String)> = old
        .prepare("SELECT tagId, tagName, basicColor, COALESCE(hexColor,'') FROM TagEntity")
        .and_then(|mut st| st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect())
        .unwrap_or_default();

    let things: Vec<Thing> = old
        .prepare(
            "SELECT id, name, parentId, quantity, price, COALESCE(barcode,''),
                    COALESCE(description,''), COALESCE(descriptionDetailed,''),
                    COALESCE(dateExpiration,''), COALESCE(datePurchase,''), COALESCE(dateWarranty,''),
                    created, lastModification
             FROM ThingEntity",
        )
        .s()?
        .query_map([], |r| {
            let d1: String = r.get(6)?;
            let d2: String = r.get(7)?;
            let note = [d1.trim(), d2.trim()].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join("\n\n");
            let created: i64 = r.get(11)?;
            let modified: i64 = r.get(12)?;
            Ok(Thing {
                id: r.get(0)?,
                name: r.get::<_, String>(1)?.trim().to_string(),
                parent: r.get(2)?,
                qty: r.get::<_, i64>(3)? as f64,
                price: r.get(4)?,
                barcode: r.get(5)?,
                note,
                expires: r.get(8)?,
                bought: r.get(9)?,
                warranty: r.get(10)?,
                created: if created > 0 { created } else { modified },
            })
        })
        .s()?
        .collect::<Result<_, _>>()
        .s()?;

    let thing_tags: Vec<(i64, i64)> = old
        .prepare("SELECT id, tagId FROM ThingTagCrossRef")
        .and_then(|mut st| st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .unwrap_or_default();

    let images: Vec<(String, String, String, bool)> = old
        .prepare("SELECT id, itemId, uri, isPrimary FROM ImageEntity")
        .and_then(|mut st| st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? != 0)))?.collect())
        .unwrap_or_default();

    let ids: std::collections::HashSet<i64> = things.iter().map(|t| t.id).collect();
    progress(format!("Вещей: {}, фото: {}. Записываю…", things.len(), images.len()));

    {
        let mut db = core.db();
        db.tx(|db| {
            for (id, name, basic, hexc) in &tags {
                let tid = uid("tag", id);
                if db.exists(&TAGS, &[&tid])? {
                    rep.skipped += 1;
                    continue;
                }
                let color = if hexc.len() >= 6 {
                    format!("#{}", &hexc.trim_start_matches('#')[hexc.trim_start_matches('#').len().saturating_sub(6)..])
                } else {
                    PALETTE[(*basic as usize) % PALETTE.len()].to_string()
                };
                let mut m = Row::new();
                m.insert("id".into(), J::from(tid));
                m.insert("name".into(), J::from(name.trim()));
                m.insert("color".into(), J::from(color));
                db.put_local(&TAGS, m)?;
                rep.tags += 1;
            }
            for t in &things {
                let iid = uid("thing", t.id);
                if db.exists(&ITEMS, &[&iid])? {
                    rep.skipped += 1;
                    continue;
                }
                let parent = t.parent.filter(|p| ids.contains(p) && *p != t.id).map(|p| uid("thing", p));
                let mut m = Row::new();
                m.insert("id".into(), J::from(iid));
                m.insert("parent_id".into(), parent.map(J::from).unwrap_or(J::Null));
                m.insert("name".into(), J::from(if t.name.is_empty() { "Без названия".to_string() } else { t.name.clone() }));
                m.insert("note".into(), J::from(t.note.clone()));
                m.insert("qty".into(), J::from(t.qty));
                m.insert("unit".into(), J::from(""));
                m.insert("price".into(), if t.price > 0 { J::from(t.price as f64) } else { J::Null });
                m.insert("barcode".into(), J::from(t.barcode.trim()));
                m.insert("expires".into(), J::from(t.expires.trim()));
                m.insert("bought".into(), J::from(t.bought.trim()));
                m.insert("warranty".into(), J::from(t.warranty.trim()));
                m.insert("created".into(), J::from(t.created));
                db.put_local(&ITEMS, m)?;
                rep.items += 1;
            }
            for (thing, tag) in &thing_tags {
                let (iid, tid) = (uid("thing", thing), uid("tag", tag));
                if !ids.contains(thing) || db.exists(&ITEM_TAGS, &[&iid, &tid])? {
                    continue;
                }
                let mut m = Row::new();
                m.insert("item_id".into(), J::from(iid));
                m.insert("tag_id".into(), J::from(tid));
                db.put_local(&ITEM_TAGS, m)?;
            }
            Ok(())
        })?;
    }

    // Фото: uri вида images/photo_1.jpg или images/detail/643/photo_….jpg относительно files/.
    let mut want: HashMap<String, Vec<(String, String, i64)>> = HashMap::new();
    for (img_id, item_id, uri, primary) in &images {
        let Ok(tid) = item_id.parse::<i64>() else { continue };
        if !ids.contains(&tid) {
            continue;
        }
        let pid = uid("image", img_id);
        if core.db().exists(&PHOTOS, &[&pid])? {
            continue;
        }
        let pos = if *primary { 0 } else { 1 };
        want.entry(uri.trim_start_matches('/').to_string()).or_default().push((pid, uid("thing", tid), pos));
    }
    let total = want.values().map(Vec::len).sum::<usize>();
    let mut done = 0usize;
    let mut take = |bytes: &[u8], list: &[(String, String, i64)], rep: &mut Report| -> Res<()> {
        let hash = photos::store(&core.dir, bytes)?;
        let _ = photos::ensure_thumb(&core.dir, &hash);
        for (pid, iid, pos) in list {
            core.db().add_photo(iid, &hash, Some(pid.clone()), Some(*pos))?;
            rep.photos += 1;
        }
        done += list.len();
        if done % 10 == 0 || done == total {
            progress(format!("Фото: {done} из {total}"));
        }
        Ok(())
    };
    match src {
        Source::Dir(d) => {
            for (uri, list) in &want {
                match std::fs::read(d.join("files").join(uri)) {
                    Ok(b) => take(&b, list, &mut rep)?,
                    Err(_) => rep.missing_photos += list.len(),
                }
            }
        }
        Source::Tar(t) => {
            let mut left = want;
            let mut ar = tar::Archive::new(std::fs::File::open(t).s()?);
            for e in ar.entries().s()? {
                if left.is_empty() {
                    break;
                }
                let mut e = e.s()?;
                let name = e.path().s()?.to_string_lossy().replace('\\', "/");
                let Some(pos) = name.find("/files/") else { continue };
                let rel = &name[pos + 7..];
                let Some(list) = left.remove(rel) else { continue };
                let mut b = Vec::with_capacity(e.size() as usize);
                e.read_to_end(&mut b).s()?;
                if take(&b, &list, &mut rep).is_err() {
                    rep.missing_photos += list.len();
                }
            }
            rep.missing_photos += left.values().map(Vec::len).sum::<usize>();
        }
    }
    Ok(rep)
}
