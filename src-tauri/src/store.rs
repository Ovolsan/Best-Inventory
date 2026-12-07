//! База данных инвентаря.
//!
//! Каждая строка любой таблицы несёт отметку изменения: `upd` (время в мс, не меньше
//! предыдущего на этом устройстве), `dev` (устройство, сделавшее изменение), `del` (удалено)
//! и `seq` — локальный порядковый номер записи. Устройства обмениваются строками,
//! у которых `seq` больше последнего полученного, а спор решает пара (`upd`, `dev`):
//! побеждает более позднее изменение. Удаление — тоже изменение (строка остаётся с `del = 1`).

use rusqlite::{types::Value as SV, types::ValueRef, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as J};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

pub type Res<T> = Result<T, String>;

/// Перевод любой ошибки в строку для интерфейса.
pub trait S<T> {
    fn s(self) -> Res<T>;
}
impl<T, E: std::fmt::Display> S<T> for Result<T, E> {
    fn s(self) -> Res<T> {
        self.map_err(|e| e.to_string())
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub struct TableDef {
    pub name: &'static str,
    pub keys: &'static [&'static str],
    /// Все столбцы, кроме `seq`.
    pub cols: &'static [&'static str],
}

pub const ITEMS: TableDef = TableDef {
    name: "items",
    keys: &["id"],
    cols: &[
        "id", "parent_id", "name", "note", "qty", "unit", "price", "barcode", "expires", "bought",
        "warranty", "created", "upd", "dev", "del",
    ],
};
pub const TAGS: TableDef = TableDef {
    name: "tags",
    keys: &["id"],
    cols: &["id", "name", "color", "upd", "dev", "del"],
};
pub const ITEM_TAGS: TableDef = TableDef {
    name: "item_tags",
    keys: &["item_id", "tag_id"],
    cols: &["item_id", "tag_id", "upd", "dev", "del"],
};
pub const PHOTOS: TableDef = TableDef {
    name: "photos",
    keys: &["id"],
    cols: &["id", "item_id", "hash", "pos", "upd", "dev", "del"],
};
pub const TABLES: [&TableDef; 4] = [&ITEMS, &TAGS, &ITEM_TAGS, &PHOTOS];

fn table(name: &str) -> Option<&'static TableDef> {
    TABLES.iter().copied().find(|t| t.name == name)
}

const SCHEMA: &str = r#"
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS items(
  id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  qty REAL NOT NULL DEFAULT 1, unit TEXT NOT NULL DEFAULT '', price REAL, barcode TEXT NOT NULL DEFAULT '',
  expires TEXT NOT NULL DEFAULT '', bought TEXT NOT NULL DEFAULT '', warranty TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL DEFAULT 0, upd INTEGER NOT NULL, dev TEXT NOT NULL, del INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS items_parent ON items(parent_id);
CREATE INDEX IF NOT EXISTS items_seq ON items(seq);
CREATE TABLE IF NOT EXISTS tags(
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '',
  upd INTEGER NOT NULL, dev TEXT NOT NULL, del INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS tags_seq ON tags(seq);
CREATE TABLE IF NOT EXISTS item_tags(
  item_id TEXT NOT NULL, tag_id TEXT NOT NULL,
  upd INTEGER NOT NULL, dev TEXT NOT NULL, del INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL,
  PRIMARY KEY(item_id, tag_id));
CREATE INDEX IF NOT EXISTS item_tags_seq ON item_tags(seq);
CREATE TABLE IF NOT EXISTS photos(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, hash TEXT NOT NULL, pos INTEGER NOT NULL DEFAULT 0,
  upd INTEGER NOT NULL, dev TEXT NOT NULL, del INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS photos_item ON photos(item_id);
CREATE INDEX IF NOT EXISTS photos_seq ON photos(seq);
CREATE TABLE IF NOT EXISTS peers(dev TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '', addr TEXT NOT NULL DEFAULT '', last_ok INTEGER);
"#;

pub type Row = Map<String, J>;

fn j2s(v: &J) -> SV {
    match v {
        J::Null => SV::Null,
        J::Bool(b) => SV::Integer(*b as i64),
        J::Number(n) => match n.as_i64() {
            Some(i) => SV::Integer(i),
            None => SV::Real(n.as_f64().unwrap_or(0.0)),
        },
        J::String(s) => SV::Text(s.clone()),
        other => SV::Text(other.to_string()),
    }
}

fn row_map(r: &rusqlite::Row, cols: &[&str]) -> rusqlite::Result<Row> {
    let mut m = Map::new();
    for (i, c) in cols.iter().enumerate() {
        let v = match r.get_ref(i)? {
            ValueRef::Null | ValueRef::Blob(_) => J::Null,
            ValueRef::Integer(n) => J::from(n),
            ValueRef::Real(f) => J::from(f),
            ValueRef::Text(t) => J::from(String::from_utf8_lossy(t).into_owned()),
        };
        m.insert((*c).to_string(), v);
    }
    Ok(m)
}

fn s_of(m: &Row, k: &str) -> String {
    m.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
}
fn i_of(m: &Row, k: &str) -> i64 {
    m.get(k).and_then(|v| v.as_i64()).unwrap_or(0)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Ключ библиотеки: 12 знаков без похожих букв, группами по 4.
pub fn new_key() -> String {
    const ABC: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let s: String = bytes.iter().take(12).map(|b| ABC[(*b as usize) % ABC.len()] as char).collect();
    format_key(&s)
}
pub fn normalize_key(k: &str) -> String {
    k.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}
pub fn format_key(k: &str) -> String {
    let n = normalize_key(k);
    n.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

// ---------- Что получает интерфейс ----------

#[derive(Serialize)]
pub struct ItemLite {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub note: String,
    pub qty: f64,
    pub unit: String,
    pub barcode: String,
    pub expires: String,
    pub thumb: Option<String>,
    pub photos: i64,
    pub tags: Vec<String>,
    pub upd: i64,
}

#[derive(Serialize, Clone)]
pub struct TagRow {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Serialize)]
pub struct Snapshot {
    pub items: Vec<ItemLite>,
    pub tags: Vec<TagRow>,
}

#[derive(Serialize, Clone)]
pub struct PhotoRow {
    pub id: String,
    pub hash: String,
}

#[derive(Serialize)]
pub struct ItemFull {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub note: String,
    pub qty: f64,
    pub unit: String,
    pub price: Option<f64>,
    pub barcode: String,
    pub expires: String,
    pub bought: String,
    pub warranty: String,
    pub created: i64,
    pub upd: i64,
    pub tags: Vec<String>,
    pub photos: Vec<PhotoRow>,
}

#[derive(Deserialize)]
pub struct ItemIn {
    pub id: Option<String>,
    pub parent_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default = "one")]
    pub qty: f64,
    #[serde(default)]
    pub unit: String,
    #[serde(default)]
    pub price: Option<f64>,
    #[serde(default)]
    pub barcode: String,
    #[serde(default)]
    pub expires: String,
    #[serde(default)]
    pub bought: String,
    #[serde(default)]
    pub warranty: String,
    #[serde(default)]
    pub tags: Vec<String>,
}
fn one() -> f64 {
    1.0
}

#[derive(Serialize, Deserialize)]
pub struct Changes {
    pub dev: String,
    pub until: i64,
    pub more: bool,
    pub tables: HashMap<String, Vec<Row>>,
}

// ---------- Соединение ----------

pub struct Db {
    pub conn: Connection,
    pub dev: String,
    clock: i64,
    seq: i64,
}

impl Db {
    pub fn open(path: &Path) -> Res<Db> {
        let conn = Connection::open(path).s()?;
        conn.execute_batch(SCHEMA).s()?;
        let mut db = Db { conn, dev: String::new(), clock: 0, seq: 0 };
        db.dev = match db.meta("device_id")? {
            Some(d) => d,
            None => {
                let d = new_id();
                db.set_meta("device_id", &d)?;
                d
            }
        };
        for t in TABLES {
            let (s, c): (Option<i64>, Option<i64>) = db
                .conn
                .query_row(&format!("SELECT MAX(seq), MAX(upd) FROM {}", t.name), [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .s()?;
            db.seq = db.seq.max(s.unwrap_or(0));
            db.clock = db.clock.max(c.unwrap_or(0));
        }
        Ok(db)
    }

    pub fn seq(&self) -> i64 {
        self.seq
    }

    fn tick(&mut self) -> i64 {
        self.clock = (self.clock + 1).max(now_ms());
        self.clock
    }

    pub fn meta(&self, k: &str) -> Res<Option<String>> {
        self.conn.query_row("SELECT v FROM meta WHERE k=?1", [k], |r| r.get(0)).optional().s()
    }
    pub fn set_meta(&self, k: &str, v: &str) -> Res<()> {
        self.conn
            .execute("INSERT INTO meta(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [k, v])
            .map(|_| ())
            .s()
    }

    /// Выполняет `f` в одной транзакции.
    pub fn tx<T>(&mut self, f: impl FnOnce(&mut Self) -> Res<T>) -> Res<T> {
        self.conn.execute_batch("BEGIN IMMEDIATE").s()?;
        match f(self) {
            Ok(v) => {
                self.conn.execute_batch("COMMIT").s()?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn get_row(&self, t: &TableDef, key: &[&str]) -> Res<Option<Row>> {
        let wh: Vec<String> = t.keys.iter().enumerate().map(|(i, k)| format!("{k}=?{}", i + 1)).collect();
        let sql = format!("SELECT {} FROM {} WHERE {}", t.cols.join(","), t.name, wh.join(" AND "));
        self.conn
            .query_row(&sql, rusqlite::params_from_iter(key.iter()), |r| row_map(r, t.cols))
            .optional()
            .s()
    }

    fn write_row(&mut self, t: &TableDef, m: &Row) -> Res<()> {
        self.seq += 1;
        let mut vals: Vec<SV> = t.cols.iter().map(|c| m.get(*c).map(j2s).unwrap_or(SV::Null)).collect();
        vals.push(SV::Integer(self.seq));
        let ph: Vec<String> = (1..=vals.len()).map(|i| format!("?{i}")).collect();
        let sql = format!(
            "INSERT OR REPLACE INTO {} ({},seq) VALUES ({})",
            t.name,
            t.cols.join(","),
            ph.join(",")
        );
        self.conn.execute(&sql, rusqlite::params_from_iter(vals.iter())).s()?;
        Ok(())
    }

    /// Локальное изменение: ставит время, устройство и номер записи.
    pub fn put_local(&mut self, t: &TableDef, mut m: Row) -> Res<()> {
        let upd = self.tick();
        m.insert("upd".into(), J::from(upd));
        m.insert("dev".into(), J::from(self.dev.clone()));
        m.entry("del").or_insert(J::from(0));
        self.write_row(t, &m)
    }

    /// Принимает строки с другого устройства. Возвращает число строк, которые что-то поменяли.
    pub fn merge(&mut self, table_name: &str, rows: Vec<Row>) -> Res<usize> {
        let Some(t) = table(table_name) else { return Ok(0) };
        let mut changed = 0;
        for r in rows {
            let keys: Option<Vec<String>> =
                t.keys.iter().map(|k| r.get(*k).and_then(|v| v.as_str()).map(String::from)).collect();
            let Some(keys) = keys else { continue };
            if keys.iter().any(|k| k.is_empty() || k.len() > 128) {
                continue;
            }
            let (upd, dev) = (i_of(&r, "upd"), s_of(&r, "dev"));
            if dev.is_empty() {
                continue;
            }
            let key_refs: Vec<&str> = keys.iter().map(String::as_str).collect();
            if let Some(local) = self.get_row(t, &key_refs)? {
                let lu = i_of(&local, "upd");
                let ld = s_of(&local, "dev");
                if (upd, dev.as_str()) <= (lu, ld.as_str()) {
                    continue;
                }
            }
            self.clock = self.clock.max(upd);
            self.write_row(t, &r)?;
            changed += 1;
        }
        Ok(changed)
    }

    /// Строки, записанные после `since`, не больше `limit` номеров за раз.
    pub fn changes(&self, since: i64, limit: i64) -> Res<Changes> {
        let until = self.seq.min(since.saturating_add(limit));
        let mut tables = HashMap::new();
        for t in TABLES {
            let sql = format!("SELECT {} FROM {} WHERE seq>?1 AND seq<=?2", t.cols.join(","), t.name);
            let mut st = self.conn.prepare(&sql).s()?;
            let rows: Vec<Row> = st
                .query_map([since, until], |r| row_map(r, t.cols))
                .s()?
                .collect::<Result<_, _>>()
                .s()?;
            if !rows.is_empty() {
                tables.insert(t.name.to_string(), rows);
            }
        }
        Ok(Changes { dev: self.dev.clone(), until, more: until < self.seq, tables })
    }

    pub fn cursor(&self, dev: &str) -> Res<i64> {
        Ok(self
            .conn
            .query_row("SELECT cursor FROM peers WHERE dev=?1", [dev], |r| r.get(0))
            .optional()
            .s()?
            .unwrap_or(0))
    }
    pub fn set_cursor(&self, dev: &str, cursor: i64, name: &str, addr: &str) -> Res<()> {
        self.conn
            .execute(
                "INSERT INTO peers(dev,cursor,name,addr,last_ok) VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(dev) DO UPDATE SET cursor=excluded.cursor, name=excluded.name, addr=excluded.addr, last_ok=excluded.last_ok",
                rusqlite::params![dev, cursor, name, addr, now_ms()],
            )
            .map(|_| ())
            .s()
    }
    /// Устройства, с которыми уже была синхронизация (адрес — последний известный).
    pub fn known_peers(&self) -> Res<Vec<(String, String, String, Option<i64>)>> {
        let mut st = self.conn.prepare("SELECT dev,name,addr,last_ok FROM peers").s()?;
        let v = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .s()?
            .collect::<Result<_, _>>()
            .s()?;
        Ok(v)
    }

    // ---------- Чтение для интерфейса ----------

    fn live_tags_of_items(&self) -> Res<HashMap<String, Vec<String>>> {
        let mut st = self
            .conn
            .prepare("SELECT it.item_id, it.tag_id FROM item_tags it JOIN tags t ON t.id=it.tag_id AND t.del=0 WHERE it.del=0")
            .s()?;
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()? {
            let (i, t) = r.s()?;
            map.entry(i).or_default().push(t);
        }
        Ok(map)
    }

    pub fn tags(&self) -> Res<Vec<TagRow>> {
        let mut st = self.conn.prepare("SELECT id,name,color FROM tags WHERE del=0").s()?;
        let v = st
            .query_map([], |r| Ok(TagRow { id: r.get(0)?, name: r.get(1)?, color: r.get(2)? }))
            .s()?
            .collect::<Result<_, _>>()
            .s()?;
        Ok(v)
    }

    pub fn snapshot(&self) -> Res<Snapshot> {
        let tags_of = self.live_tags_of_items()?;
        // Первое фото (по pos) и число фото у каждой вещи.
        let mut thumbs: HashMap<String, (String, i64)> = HashMap::new();
        {
            let mut st = self
                .conn
                .prepare("SELECT item_id, hash FROM photos WHERE del=0 ORDER BY item_id, pos, id")
                .s()?;
            for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()? {
                let (i, h) = r.s()?;
                thumbs.entry(i).and_modify(|e| e.1 += 1).or_insert((h, 1));
            }
        }
        let mut st = self
            .conn
            .prepare("SELECT id,parent_id,name,note,qty,unit,barcode,expires,upd FROM items WHERE del=0")
            .s()?;
        let items = st
            .query_map([], |r| {
                Ok(ItemLite {
                    id: r.get(0)?,
                    parent_id: r.get(1)?,
                    name: r.get(2)?,
                    note: r.get(3)?,
                    qty: r.get(4)?,
                    unit: r.get(5)?,
                    barcode: r.get(6)?,
                    expires: r.get(7)?,
                    thumb: None,
                    photos: 0,
                    tags: vec![],
                    upd: r.get(8)?,
                })
            })
            .s()?
            .collect::<Result<Vec<_>, _>>()
            .s()?
            .into_iter()
            .map(|mut it| {
                if let Some((h, n)) = thumbs.get(&it.id) {
                    it.thumb = Some(h.clone());
                    it.photos = *n;
                }
                it.tags = tags_of.get(&it.id).cloned().unwrap_or_default();
                it
            })
            .collect();
        Ok(Snapshot { items, tags: self.tags()? })
    }

    pub fn photos_of(&self, item_id: &str) -> Res<Vec<PhotoRow>> {
        let mut st = self
            .conn
            .prepare("SELECT id,hash FROM photos WHERE item_id=?1 AND del=0 ORDER BY pos, id")
            .s()?;
        let v = st
            .query_map([item_id], |r| Ok(PhotoRow { id: r.get(0)?, hash: r.get(1)? }))
            .s()?
            .collect::<Result<_, _>>()
            .s()?;
        Ok(v)
    }

    pub fn get_item(&self, id: &str) -> Res<ItemFull> {
        let m = self
            .get_row(&ITEMS, &[id])?
            .filter(|m| i_of(m, "del") == 0)
            .ok_or("Вещь не найдена: возможно, её удалили на другом устройстве.")?;
        let tags = self.live_tags_of_items()?.remove(id).unwrap_or_default();
        Ok(ItemFull {
            id: s_of(&m, "id"),
            parent_id: m.get("parent_id").and_then(|v| v.as_str()).map(String::from),
            name: s_of(&m, "name"),
            note: s_of(&m, "note"),
            qty: m.get("qty").and_then(|v| v.as_f64()).unwrap_or(1.0),
            unit: s_of(&m, "unit"),
            price: m.get("price").and_then(|v| v.as_f64()),
            barcode: s_of(&m, "barcode"),
            expires: s_of(&m, "expires"),
            bought: s_of(&m, "bought"),
            warranty: s_of(&m, "warranty"),
            created: i_of(&m, "created"),
            upd: i_of(&m, "upd"),
            tags,
            photos: self.photos_of(id)?,
        })
    }

    /// Все живые вещи: id → parent_id.
    fn parents(&self) -> Res<HashMap<String, Option<String>>> {
        let mut st = self.conn.prepare("SELECT id,parent_id FROM items WHERE del=0").s()?;
        let v = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .s()?
            .collect::<Result<_, _>>()
            .s()?;
        Ok(v)
    }

    fn check_parent(&self, id: Option<&str>, parent: Option<&str>) -> Res<()> {
        let Some(p) = parent else { return Ok(()) };
        let parents = self.parents()?;
        if !parents.contains_key(p) {
            return Err("Место не найдено: возможно, его удалили на другом устройстве.".into());
        }
        let Some(id) = id else { return Ok(()) };
        let mut cur = Some(p.to_string());
        let mut guard = 0;
        while let Some(c) = cur {
            if c == id {
                return Err("Нельзя положить вещь в саму себя или в то, что лежит внутри неё.".into());
            }
            cur = parents.get(&c).cloned().flatten();
            guard += 1;
            if guard > 10_000 {
                break;
            }
        }
        Ok(())
    }

    // ---------- Запись ----------

    pub fn save_item(&mut self, it: ItemIn) -> Res<String> {
        let name = it.name.trim().to_string();
        if name.is_empty() {
            return Err("Введите название.".into());
        }
        let parent = it.parent_id.filter(|p| !p.is_empty());
        self.check_parent(it.id.as_deref(), parent.as_deref())?;
        self.tx(|db| {
            let existing = match &it.id {
                Some(id) => db.get_row(&ITEMS, &[id])?,
                None => None,
            };
            let id = it.id.clone().unwrap_or_else(new_id);
            let created = existing.as_ref().map(|m| i_of(m, "created")).filter(|c| *c > 0).unwrap_or_else(now_ms);
            let mut m = Row::new();
            m.insert("id".into(), J::from(id.clone()));
            m.insert("parent_id".into(), parent.clone().map(J::from).unwrap_or(J::Null));
            m.insert("name".into(), J::from(name.clone()));
            m.insert("note".into(), J::from(it.note.trim_end().to_string()));
            m.insert("qty".into(), J::from(if it.qty.is_finite() { it.qty } else { 1.0 }));
            m.insert("unit".into(), J::from(it.unit.trim().to_string()));
            m.insert("price".into(), it.price.filter(|p| p.is_finite()).map(J::from).unwrap_or(J::Null));
            m.insert("barcode".into(), J::from(it.barcode.trim().to_string()));
            m.insert("expires".into(), J::from(it.expires.trim().to_string()));
            m.insert("bought".into(), J::from(it.bought.trim().to_string()));
            m.insert("warranty".into(), J::from(it.warranty.trim().to_string()));
            m.insert("created".into(), J::from(created));
            m.insert("del".into(), J::from(0));
            let same = existing.as_ref().is_some_and(|e| {
                ITEMS.cols.iter().filter(|c| !matches!(**c, "upd" | "dev")).all(|c| {
                    let (a, b) = (e.get(*c).unwrap_or(&J::Null), m.get(*c).unwrap_or(&J::Null));
                    a == b || (a.as_f64().is_some() && a.as_f64() == b.as_f64())
                })
            });
            if !same {
                db.put_local(&ITEMS, m)?;
            }
            db.set_item_tags(&id, &it.tags)?;
            Ok(id)
        })
    }

    fn set_item_tags(&mut self, item_id: &str, tags: &[String]) -> Res<()> {
        let mut st = self.conn.prepare("SELECT tag_id, del FROM item_tags WHERE item_id=?1").s()?;
        let cur: Vec<(String, i64)> = st
            .query_map([item_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .s()?
            .collect::<Result<_, _>>()
            .s()?;
        drop(st);
        let want: HashSet<&str> = tags.iter().map(String::as_str).collect();
        let mut rows = vec![];
        for (t, del) in &cur {
            let on = want.contains(t.as_str());
            if on == (*del == 0) {
                continue;
            }
            rows.push((t.clone(), if on { 0 } else { 1 }));
        }
        for t in &want {
            if !cur.iter().any(|(c, _)| c == t) {
                rows.push((t.to_string(), 0));
            }
        }
        for (t, del) in rows {
            let mut m = Row::new();
            m.insert("item_id".into(), J::from(item_id));
            m.insert("tag_id".into(), J::from(t));
            m.insert("del".into(), J::from(del));
            self.put_local(&ITEM_TAGS, m)?;
        }
        Ok(())
    }

    pub fn move_item(&mut self, id: &str, parent: Option<String>) -> Res<()> {
        let parent = parent.filter(|p| !p.is_empty());
        self.check_parent(Some(id), parent.as_deref())?;
        let mut m = self.get_row(&ITEMS, &[id])?.ok_or("Вещь не найдена.")?;
        m.insert("parent_id".into(), parent.map(J::from).unwrap_or(J::Null));
        self.tx(|db| db.put_local(&ITEMS, m))
    }

    /// Удаляет вещь вместе со всем, что лежит внутри. Возвращает число удалённых.
    /// Копия вещи рядом с ней: те же поля, теги и фото (файлы фото общие). Содержимое места не копируется.
    pub fn duplicate_item(&mut self, id: &str) -> Res<String> {
        let src = self.get_item(id)?;
        let new_id = self.save_item(ItemIn {
            id: None,
            parent_id: src.parent_id.clone(),
            name: src.name.clone(),
            note: src.note.clone(),
            qty: src.qty,
            unit: src.unit.clone(),
            price: src.price,
            barcode: src.barcode.clone(),
            expires: src.expires.clone(),
            bought: src.bought.clone(),
            warranty: src.warranty.clone(),
            tags: src.tags.clone(),
        })?;
        for (pos, p) in src.photos.iter().enumerate() {
            self.add_photo(&new_id, &p.hash, None, Some(pos as i64))?;
        }
        Ok(new_id)
    }

    pub fn delete_item(&mut self, id: &str) -> Res<usize> {
        let parents = self.parents()?;
        let mut kids: HashMap<&str, Vec<&str>> = HashMap::new();
        for (c, p) in &parents {
            if let Some(p) = p {
                kids.entry(p.as_str()).or_default().push(c.as_str());
            }
        }
        let mut all = vec![id.to_string()];
        let mut i = 0;
        while i < all.len() {
            if let Some(k) = kids.get(all[i].as_str()) {
                all.extend(k.iter().map(|s| s.to_string()));
            }
            i += 1;
        }
        self.tx(|db| {
            for x in &all {
                if let Some(mut m) = db.get_row(&ITEMS, &[x])? {
                    m.insert("del".into(), J::from(1));
                    db.put_local(&ITEMS, m)?;
                }
            }
            Ok(all.len())
        })
    }

    pub fn create_tag(&mut self, name: &str, color: &str) -> Res<String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Введите название тега.".into());
        }
        if let Some(t) = self.tags()?.into_iter().find(|t| t.name.to_lowercase() == name.to_lowercase()) {
            return Ok(t.id);
        }
        let id = new_id();
        let mut m = Row::new();
        m.insert("id".into(), J::from(id.clone()));
        m.insert("name".into(), J::from(name));
        m.insert("color".into(), J::from(color));
        self.tx(|db| db.put_local(&TAGS, m))?;
        Ok(id)
    }

    pub fn update_tag(&mut self, id: &str, name: &str, color: &str, del: bool) -> Res<()> {
        let mut m = self.get_row(&TAGS, &[id])?.ok_or("Тег не найден.")?;
        if !name.trim().is_empty() {
            m.insert("name".into(), J::from(name.trim()));
        }
        m.insert("color".into(), J::from(color));
        m.insert("del".into(), J::from(del as i64));
        self.tx(|db| db.put_local(&TAGS, m))
    }

    pub fn add_photo(&mut self, item_id: &str, hash: &str, id: Option<String>, pos: Option<i64>) -> Res<PhotoRow> {
        let pos = match pos {
            Some(p) => p,
            None => self
                .conn
                .query_row("SELECT COALESCE(MAX(pos),-1)+1 FROM photos WHERE item_id=?1 AND del=0", [item_id], |r| r.get(0))
                .s()?,
        };
        let id = id.unwrap_or_else(new_id);
        let mut m = Row::new();
        m.insert("id".into(), J::from(id.clone()));
        m.insert("item_id".into(), J::from(item_id));
        m.insert("hash".into(), J::from(hash));
        m.insert("pos".into(), J::from(pos));
        self.tx(|db| db.put_local(&PHOTOS, m))?;
        Ok(PhotoRow { id, hash: hash.to_string() })
    }

    pub fn delete_photo(&mut self, id: &str) -> Res<()> {
        let mut m = self.get_row(&PHOTOS, &[id])?.ok_or("Фото не найдено.")?;
        m.insert("del".into(), J::from(1));
        self.tx(|db| db.put_local(&PHOTOS, m))
    }

    /// Делает фото главным (первым).
    pub fn make_primary(&mut self, id: &str) -> Res<()> {
        let mut m = self.get_row(&PHOTOS, &[id])?.ok_or("Фото не найдено.")?;
        let item = s_of(&m, "item_id");
        let min: i64 = self
            .conn
            .query_row("SELECT COALESCE(MIN(pos),0) FROM photos WHERE item_id=?1 AND del=0", [&item], |r| r.get(0))
            .s()?;
        m.insert("pos".into(), J::from(min - 1));
        self.tx(|db| db.put_local(&PHOTOS, m))
    }

    /// Хэши всех фотографий, которые где-то используются.
    pub fn live_hashes(&self) -> Res<Vec<String>> {
        let mut st = self.conn.prepare("SELECT DISTINCT hash FROM photos WHERE del=0").s()?;
        let v = st.query_map([], |r| r.get(0)).s()?.collect::<Result<_, _>>().s()?;
        Ok(v)
    }

    pub fn exists(&self, t: &TableDef, key: &[&str]) -> Res<bool> {
        Ok(self.get_row(t, key)?.is_some())
    }
}

// ---------- Общее состояние ----------

pub struct Core {
    db: Mutex<Db>,
    pub dir: PathBuf,
    pub dev: String,
}

impl Core {
    pub fn open(dir: &Path) -> Res<Core> {
        std::fs::create_dir_all(dir).s()?;
        let db = Db::open(&dir.join("inventory.db"))?;
        if db.meta("lib_key")?.is_none() {
            db.set_meta("lib_key", &new_key())?;
        }
        let dev = db.dev.clone();
        Ok(Core { db: Mutex::new(db), dir: dir.to_path_buf(), dev })
    }

    pub fn db(&self) -> MutexGuard<'_, Db> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn device_name(&self) -> String {
        self.db().meta("device_name").ok().flatten().filter(|s| !s.is_empty()).unwrap_or_else(default_name)
    }

    /// Ключ библиотеки в виде XXXX-XXXX-XXXX.
    pub fn key(&self) -> String {
        format_key(&self.db().meta("lib_key").ok().flatten().unwrap_or_default())
    }

    /// Открытая метка библиотеки: по ней устройства понимают, что у них общий ключ, не раскрывая его.
    pub fn lib_tag(&self) -> String {
        use sha2::{Digest, Sha256};
        let h = Sha256::digest(format!("best-inventory/{}", normalize_key(&self.key())).as_bytes());
        hex::encode(&h[..8])
    }
}

fn default_name() -> String {
    if cfg!(target_os = "android") {
        "Android".into()
    } else {
        std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "Компьютер".into())
    }
}
