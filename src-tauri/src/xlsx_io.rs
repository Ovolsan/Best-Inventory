//! Импорт и экспорт таблицы Excel (.xlsx).
//!
//! Читает таблицы Find My Stuff («Название | Местоположение | Количество | Теги | Дата покупки |
//! Дата истечения срока | Изображение 1..3») и свои. Столбцы узнаются по заголовкам, порядок не важен;
//! место — путь через « > » («Кухня > Шкаф»), фото — картинки в ячейках строки, сколько бы их ни было.
//! Экспорт пишет все поля вещи и затем все её фото («Изображение 1, 2, …»), его можно загрузить обратно.
//!
//! Импорт кладёт вещи в «Дом» по их путям. Места ищутся по названию у того же родителя, а если их
//! нет — создаются. Вещь, которая уже лежит там под тем же названием, второй раз не добавляется.

use crate::photos;
use crate::store::{Core, ItemIn, Res, S};
use calamine::{Data, Reader, Xlsx};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Cursor, Read};

#[derive(Serialize, Default)]
pub struct ImportReport {
    pub items: usize,
    pub places: usize,
    pub tags: usize,
    pub photos: usize,
    pub skipped: usize,
}

const PALETTE: [&str; 10] =
    ["#5aa9ff", "#51cf66", "#fcc419", "#ff6b6b", "#cc5de8", "#ff922b", "#22b8cf", "#94d82d", "#f06595", "#9a9ba3"];

// ---------- Столбцы ----------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Col {
    Name,
    Place,
    Qty,
    Unit,
    Tags,
    Bought,
    Expires,
    Warranty,
    Price,
    Barcode,
    Note,
    Image,
}

/// Столбец по заголовку: русские, украинские и английские названия (Find My Stuff и наши).
fn col_of(h: &str) -> Option<Col> {
    let h = h.trim().to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| h.contains(w));
    Some(if has(&["изображ", "зображ", "image", "фото", "photo", "picture"]) {
        Col::Image
    } else if has(&["местополож", "располож", "місце", "location", "где лежит", "де лежить", "path", "место"]) {
        Col::Place
    } else if has(&["истечен", "годност", "придатн", "expir", "термін", "срок"]) {
        Col::Expires
    } else if has(&["покупк", "купл", "придба", "purchase", "bought"]) {
        Col::Bought
    } else if has(&["гарант", "warrant"]) {
        Col::Warranty
    } else if has(&["количеств", "кількість", "quantity", "qty"]) {
        Col::Qty
    } else if has(&["единиц", "одиниц", "unit"]) {
        Col::Unit
    } else if has(&["тег", "tag", "мітк", "метк"]) {
        Col::Tags
    } else if has(&["цена", "ціна", "price", "стоимост", "вартість"]) {
        Col::Price
    } else if has(&["штрих", "barcode", "ean"]) {
        Col::Barcode
    } else if has(&["замет", "нотат", "примітк", "примечан", "note", "comment", "описан", "опис"]) {
        Col::Note
    } else if has(&["назван", "назва", "name", "наимен", "вещь", "річ"]) {
        Col::Name
    } else {
        return None;
    })
}

// ---------- Даты ----------

/// Дни от 1970-01-01 → (год, месяц, день) по григорианскому календарю.
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

/// Число Excel (дни от 1899-12-30) → «ГГГГ-ММ-ДД».
fn excel_date(serial: f64) -> String {
    if !serial.is_finite() || serial < 1.0 {
        return String::new();
    }
    let (y, m, d) = civil(serial.floor() as i64 - 25_569);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Дата из ячейки: число Excel, «2027-04-22», «22.04.2027» или «22/04/2027».
fn date_of(v: &Data) -> String {
    match v {
        Data::DateTime(dt) => excel_date(dt.as_f64()),
        Data::Float(f) => excel_date(*f),
        Data::Int(i) => excel_date(*i as f64),
        Data::DateTimeIso(s) => s.chars().take(10).collect(),
        Data::String(s) => {
            let s = s.trim();
            let nums: Vec<&str> = s.split(|c: char| !c.is_ascii_digit()).filter(|x| !x.is_empty()).collect();
            match nums.as_slice() {
                [y, m, d, ..] if y.len() == 4 => format!("{y}-{:0>2}-{:0>2}", m, d),
                [d, m, y, ..] if y.len() == 4 => format!("{y}-{:0>2}-{:0>2}", m, d),
                [d, m, y, ..] if y.len() == 2 => format!("20{y}-{:0>2}-{:0>2}", m, d),
                _ => String::new(),
            }
        }
        _ => String::new(),
    }
}

fn text_of(v: &Data) -> String {
    match v {
        Data::String(s) => s.trim().to_string(),
        Data::Float(f) if f.fract() == 0.0 && f.abs() < 1e15 => format!("{}", *f as i64),
        Data::Float(f) => f.to_string(),
        Data::Int(i) => i.to_string(),
        Data::Bool(b) => b.to_string(),
        Data::DateTime(dt) => excel_date(dt.as_f64()),
        Data::DateTimeIso(s) => s.clone(),
        _ => String::new(),
    }
}

fn num_of(v: &Data) -> Option<f64> {
    match v {
        Data::Float(f) => Some(*f),
        Data::Int(i) => Some(*i as f64),
        Data::String(s) => s.trim().replace(',', ".").replace(char::is_whitespace, "").parse().ok(),
        _ => None,
    }
}

// ---------- Картинки в ячейках ----------

fn read_entry(z: &mut zip::ZipArchive<Cursor<&[u8]>>, name: &str) -> Option<Vec<u8>> {
    let mut f = z.by_name(name).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// Значение атрибута `name="..."` в куске XML.
fn attr<'a>(s: &'a str, name: &str) -> Option<&'a str> {
    let key = format!("{name}=\"");
    let i = s.find(&key)? + key.len();
    Some(&s[i..i + s[i..].find('"')?])
}

/// Число между `<tag>` и `</tag>` в куске XML.
fn tag_num(s: &str, tag: &str) -> Option<u32> {
    let open = format!("<{tag}>");
    let i = s.find(&open)? + open.len();
    s[i..i + s[i..].find('<')?].trim().parse().ok()
}

/// `../media/image1.jpeg` относительно `xl/drawings/` → `xl/media/image1.jpeg`.
fn resolve(base_dir: &str, target: &str) -> String {
    if let Some(t) = target.strip_prefix('/') {
        return t.to_string();
    }
    let mut parts: Vec<&str> = base_dir.split('/').filter(|p| !p.is_empty()).collect();
    for seg in target.split('/') {
        match seg {
            ".." => {
                parts.pop();
            }
            "." | "" => {}
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/// Связи файла: Id → путь внутри архива.
fn rels(z: &mut zip::ZipArchive<Cursor<&[u8]>>, rels_path: &str, base_dir: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Some(b) = read_entry(z, rels_path) else { return out };
    let s = String::from_utf8_lossy(&b);
    for chunk in s.split("<Relationship ").skip(1) {
        if let (Some(id), Some(t)) = (attr(chunk, "Id"), attr(chunk, "Target")) {
            out.insert(id.to_string(), resolve(base_dir, t));
        }
    }
    out
}

/// Картинки первого листа: (строка, столбец) с нуля → байты, по порядку столбцов.
fn sheet_images(bytes: &[u8]) -> HashMap<u32, Vec<(u32, Vec<u8>)>> {
    let mut out: HashMap<u32, Vec<(u32, Vec<u8>)>> = HashMap::new();
    let Ok(mut z) = zip::ZipArchive::new(Cursor::new(bytes)) else { return out };
    // Первый лист книги и его рисунок.
    let wb_rels = rels(&mut z, "xl/_rels/workbook.xml.rels", "xl");
    let first_sheet = read_entry(&mut z, "xl/workbook.xml")
        .and_then(|b| {
            let s = String::from_utf8_lossy(&b).to_string();
            let i = s.find("<sheet ")?;
            attr(&s[i..], "r:id").map(|x| x.to_string())
        })
        .and_then(|rid| wb_rels.get(&rid).cloned())
        .unwrap_or_else(|| "xl/worksheets/sheet1.xml".into());
    let (sheet_dir, sheet_file) = first_sheet.rsplit_once('/').unwrap_or(("xl/worksheets", "sheet1.xml"));
    let sheet_rels = rels(&mut z, &format!("{sheet_dir}/_rels/{sheet_file}.rels"), sheet_dir);
    for drawing in sheet_rels.values().filter(|p| p.contains("drawings/") && p.ends_with(".xml")) {
        let (d_dir, d_file) = drawing.rsplit_once('/').unwrap_or(("xl/drawings", "drawing1.xml"));
        let media = rels(&mut z, &format!("{d_dir}/_rels/{d_file}.rels"), d_dir);
        let Some(xml) = read_entry(&mut z, drawing) else { continue };
        let xml = String::from_utf8_lossy(&xml).to_string();
        for anchor in xml.split("Anchor").skip(1) {
            // Только начало якоря: <xdr:from> … </xdr:from> и ссылка на картинку.
            let Some(from_i) = anchor.find("from>") else { continue };
            let from = &anchor[from_i..];
            let (Some(col), Some(row)) = (tag_num(from, "xdr:col"), tag_num(from, "xdr:row")) else { continue };
            let Some(rid) = attr(anchor, "r:embed") else { continue };
            let Some(path) = media.get(rid) else { continue };
            if let Some(b) = read_entry(&mut z, path) {
                out.entry(row).or_default().push((col, b));
            }
        }
    }
    for v in out.values_mut() {
        v.sort_by_key(|(c, _)| *c);
    }
    out
}

// ---------- Импорт ----------

pub fn import(core: &Core, bytes: &[u8], progress: &dyn Fn(String)) -> Res<ImportReport> {
    let mut wb: Xlsx<_> = calamine::open_workbook_from_rs(Cursor::new(bytes)).map_err(|e| format!("Не удалось прочитать таблицу: {e}"))?;
    let range = wb
        .worksheet_range_at(0)
        .ok_or("В файле нет листов.")?
        .map_err(|e| format!("Не удалось прочитать лист: {e}"))?;
    let (top, _) = range.start().ok_or("Лист пустой.")?;
    let mut rows = range.rows();
    let header = rows.next().ok_or("Лист пустой.")?;
    let cols: Vec<Option<Col>> = header.iter().map(|h| col_of(&text_of(h))).collect();
    if !cols.contains(&Some(Col::Name)) {
        return Err("Не найден столбец с названием вещи («Название» / «Name»). Это точно выгрузка Find My Stuff или Best Inventory?".into());
    }
    progress("Читаю фото из таблицы…".into());
    let images = sheet_images(bytes);

    let mut rep = ImportReport::default();
    // Что уже есть: (родитель, название в нижнем регистре) → id.
    let mut known: HashMap<(String, String), String> = HashMap::new();
    // Сколько вещей с таким названием уже лежало в этом месте до импорта — столько строк файла
    // с тем же названием и местом пропускается; остальные (одинаковые вещи в одной коробке) создаются.
    let mut before: HashMap<(String, String), usize> = HashMap::new();
    let mut seen: HashMap<(String, String), usize> = HashMap::new();
    {
        let db = core.db();
        let mut st = db.conn.prepare("SELECT id, COALESCE(parent_id,''), name FROM items WHERE del=0").s()?;
        let list = st
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .s()?
            .collect::<Result<Vec<_>, _>>()
            .s()?;
        for (id, p, n) in list {
            let key = (p, n.trim().to_lowercase());
            *before.entry(key.clone()).or_default() += 1;
            known.entry(key).or_insert(id);
        }
    }
    let mut tag_ids: HashMap<String, String> =
        core.db().tags()?.into_iter().map(|t| (t.name.trim().to_lowercase(), t.id)).collect();
    // Места, созданные этим импортом по путям, — их строка в таблице может прийти позже и заполнит их.
    let mut bare: std::collections::HashSet<String> = Default::default();
    let total = range.height().saturating_sub(1);

    for (i, row) in rows.enumerate() {
        let cell = |c: Col| cols.iter().position(|x| *x == Some(c)).and_then(|j| row.get(j));
        let name = cell(Col::Name).map(text_of).unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        if i % 10 == 0 {
            progress(format!("Вещи: {i} из {total}"));
        }
        // Место: путь «Кухня > Шкаф», каждое звено ищем или создаём.
        let mut parent = String::new();
        let path = cell(Col::Place).map(text_of).unwrap_or_default();
        // Только « > » (и «›»): косая черта бывает в названиях мест.
        for part in path.split(['>', '›']).map(str::trim).filter(|p| !p.is_empty()) {
            let key = (parent.clone(), part.to_lowercase());
            parent = match known.get(&key) {
                Some(id) => id.clone(),
                None => {
                    let id = core.db().save_item(ItemIn {
                        id: None,
                        parent_id: (!parent.is_empty()).then(|| parent.clone()),
                        name: part.to_string(),
                        note: String::new(),
                        qty: 1.0,
                        unit: String::new(),
                        price: None,
                        barcode: String::new(),
                        expires: String::new(),
                        bought: String::new(),
                        warranty: String::new(),
                        tags: vec![],
                    })?;
                    rep.places += 1;
                    bare.insert(id.clone());
                    known.insert(key, id.clone());
                    id
                }
            };
        }
        // Теги: через запятую или точку с запятой; новые создаются.
        let mut tags = Vec::new();
        for t in cell(Col::Tags).map(text_of).unwrap_or_default().split([',', ';']).map(str::trim).filter(|t| !t.is_empty()) {
            let k = t.to_lowercase();
            let id = match tag_ids.get(&k) {
                Some(id) => id.clone(),
                None => {
                    let id = core.db().create_tag(t, PALETTE[tag_ids.len() % PALETTE.len()])?;
                    rep.tags += 1;
                    tag_ids.insert(k, id.clone());
                    id
                }
            };
            if !tags.contains(&id) {
                tags.push(id);
            }
        }
        let key = (parent.clone(), name.to_lowercase());
        let n_seen = {
            let n = seen.entry(key.clone()).or_default();
            *n += 1;
            *n
        };
        // Место, созданное по пути раньше своей строки, — теперь пришла его строка: дополняем его.
        let fill = known.get(&key).filter(|id| bare.contains(*id)).cloned();
        if let Some(id) = &fill {
            bare.remove(id);
            rep.places = rep.places.saturating_sub(1);
        } else if n_seen <= before.get(&key).copied().unwrap_or(0) {
            rep.skipped += 1;
            continue;
        }
        let existing = fill;
        let price = cell(Col::Price).and_then(num_of);
        let item = ItemIn {
            id: existing.clone(),
            parent_id: (!parent.is_empty()).then(|| parent.clone()),
            name: name.clone(),
            note: cell(Col::Note).map(text_of).unwrap_or_default(),
            qty: cell(Col::Qty).and_then(num_of).filter(|q| q.is_finite() && *q >= 0.0).unwrap_or(1.0),
            unit: cell(Col::Unit).map(text_of).unwrap_or_default(),
            price,
            barcode: cell(Col::Barcode).map(text_of).unwrap_or_default(),
            expires: cell(Col::Expires).map(date_of).unwrap_or_default(),
            bought: cell(Col::Bought).map(date_of).unwrap_or_default(),
            warranty: cell(Col::Warranty).map(date_of).unwrap_or_default(),
            tags,
        };
        let id = core.db().save_item(item)?;
        known.entry(key).or_insert(id.clone());
        rep.items += 1;
        // Фото этой строки (строка листа = top + 1 + i, считая с нуля).
        let sheet_row = top + 1 + i as u32;
        for (_, img) in images.get(&sheet_row).map(|v| v.as_slice()).unwrap_or(&[]) {
            let Ok(hash) = photos::store(&core.dir, img) else { continue };
            let _ = photos::ensure_thumb(&core.dir, &hash);
            core.db().add_photo(&id, &hash, None, None)?;
            rep.photos += 1;
        }
    }
    Ok(rep)
}

// ---------- Экспорт ----------

struct Out {
    id: String,
    parent: String,
    name: String,
    note: String,
    qty: f64,
    unit: String,
    price: Option<f64>,
    barcode: String,
    expires: String,
    bought: String,
    warranty: String,
}

/// Фото для таблицы: не больше 800 px. Все фото держатся в памяти до записи файла — на тысячу
/// вещей с крупными фото телефону памяти не хватает.
fn shrink(bytes: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(bytes).ok()?;
    let img = if img.width().max(img.height()) > 800 { img.thumbnail(800, 800) } else { img };
    let mut out = Vec::new();
    let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 78);
    img.to_rgb8().write_with_encoder(enc).ok()?;
    Some(out)
}

/// Таблица всех вещей в файл `out`: места раньше своего содержимого, как дерево. Возвращает число вещей.
pub fn export(core: &Core, with_photos: bool, out: &std::path::Path, progress: &dyn Fn(String)) -> Res<usize> {
    use rust_xlsxwriter::{ExcelDateTime, Format, Image, Workbook};
    let (items, tag_names, item_tags, item_photos) = {
        let db = core.db();
        let mut st = db
            .conn
            .prepare("SELECT id, COALESCE(parent_id,''), name, note, qty, unit, price, barcode, expires, bought, warranty FROM items WHERE del=0")
            .s()?;
        let items = st
            .query_map([], |r| {
                Ok(Out {
                    id: r.get(0)?,
                    parent: r.get(1)?,
                    name: r.get(2)?,
                    note: r.get(3)?,
                    qty: r.get(4)?,
                    unit: r.get(5)?,
                    price: r.get(6)?,
                    barcode: r.get(7)?,
                    expires: r.get(8)?,
                    bought: r.get(9)?,
                    warranty: r.get(10)?,
                })
            })
            .s()?
            .collect::<Result<Vec<_>, _>>()
            .s()?;
        let tag_names: HashMap<String, String> = db.tags()?.into_iter().map(|t| (t.id, t.name)).collect();
        let mut item_tags: HashMap<String, Vec<String>> = HashMap::new();
        let mut st = db.conn.prepare("SELECT item_id, tag_id FROM item_tags WHERE del=0").s()?;
        for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()? {
            let (i, t) = r.s()?;
            item_tags.entry(i).or_default().push(t);
        }
        let mut item_photos: HashMap<String, Vec<String>> = HashMap::new();
        let mut st = db.conn.prepare("SELECT item_id, hash FROM photos WHERE del=0 ORDER BY pos, id").s()?;
        for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).s()? {
            let (i, h) = r.s()?;
            item_photos.entry(i).or_default().push(h);
        }
        (items, tag_names, item_tags, item_photos)
    };
    let by_id: HashMap<&str, &Out> = items.iter().map(|o| (o.id.as_str(), o)).collect();
    let mut kids: HashMap<&str, Vec<&Out>> = HashMap::new();
    for o in &items {
        let p = if by_id.contains_key(o.parent.as_str()) { o.parent.as_str() } else { "" };
        kids.entry(p).or_default().push(o);
    }
    for v in kids.values_mut() {
        v.sort_by_key(|o| o.name.to_lowercase());
    }
    // Порядок «место, затем его содержимое»: обход дерева; рядом — путь места вещи.
    let mut sorted: Vec<(&Out, String)> = Vec::new();
    fn walk<'a>(pid: &str, path: &str, kids: &HashMap<&str, Vec<&'a Out>>, out: &mut Vec<(&'a Out, String)>) {
        if let Some(list) = kids.get(pid) {
            for o in list {
                out.push((o, path.to_string()));
                let next = if path.is_empty() { o.name.clone() } else { format!("{path} > {}", o.name) };
                walk(&o.id, &next, kids, out);
            }
        }
    }
    walk("", "", &kids, &mut sorted);

    let x = |e: rust_xlsxwriter::XlsxError| e.to_string();
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    ws.set_name("Best Inventory").map_err(x)?;
    let head = Format::new().set_bold();
    let date = Format::new().set_num_format("dd.mm.yyyy");
    let wrap = Format::new().set_text_wrap().set_align(rust_xlsxwriter::FormatAlign::Top);
    // Сначала поля вещи, затем фото — все, сколько есть: «Изображение 1, 2, …» по самой большой вещи.
    const FIELDS: [(&str, f64); 11] = [
        ("Название", 36.0), ("Местоположение", 36.0), ("Количество", 11.0), ("Единица", 9.0), ("Теги", 18.0),
        ("Дата покупки", 13.0), ("Дата истечения срока", 13.0), ("Гарантия до", 13.0), ("Цена", 10.0),
        ("Штрихкод", 16.0), ("Заметка", 40.0),
    ];
    let first_img = FIELDS.len() as u16;
    let max_photos = if with_photos {
        sorted.iter().map(|(o, _)| item_photos.get(&o.id).map_or(0, |v| v.len())).max().unwrap_or(0)
    } else {
        0
    };
    for (c, (h, w)) in FIELDS.iter().enumerate() {
        ws.write_with_format(0, c as u16, *h, &head).map_err(x)?;
        ws.set_column_width(c as u16, *w).map_err(x)?;
    }
    for k in 0..max_photos {
        let c = first_img + k as u16;
        ws.write_with_format(0, c, format!("Изображение {}", k + 1), &head).map_err(x)?;
        ws.set_column_width(c, 22.0).map_err(x)?;
    }
    ws.set_freeze_panes(1, 1).map_err(x)?;
    let total = sorted.len();
    for (i, (o, path)) in sorted.iter().enumerate() {
        let r = (i + 1) as u32;
        if i % 20 == 0 {
            progress(format!("Вещи: {i} из {total}"));
        }
        ws.write_with_format(r, 0, &o.name, &wrap).map_err(x)?;
        ws.write_with_format(r, 1, path, &wrap).map_err(x)?;
        ws.write(r, 2, o.qty).map_err(x)?;
        if !o.unit.is_empty() {
            ws.write(r, 3, &o.unit).map_err(x)?;
        }
        let tags: Vec<&str> = item_tags.get(&o.id).into_iter().flatten().filter_map(|t| tag_names.get(t).map(|s| s.as_str())).collect();
        if !tags.is_empty() {
            ws.write(r, 4, tags.join(", ")).map_err(x)?;
        }
        for (c, d) in [(5u16, &o.bought), (6, &o.expires), (7, &o.warranty)] {
            if let Ok(dt) = ExcelDateTime::parse_from_str(d) {
                ws.write_datetime_with_format(r, c, &dt, &date).map_err(x)?;
            }
        }
        if let Some(p) = o.price {
            ws.write(r, 8, p).map_err(x)?;
        }
        if !o.barcode.is_empty() {
            ws.write_string(r, 9, &o.barcode).map_err(x)?;
        }
        if !o.note.is_empty() {
            ws.write_with_format(r, 10, &o.note, &wrap).map_err(x)?;
        }
        if with_photos {
            let mut col = first_img;
            for h in item_photos.get(&o.id).into_iter().flatten() {
                let Ok(b) = std::fs::read(photos::path(&core.dir, h)) else { continue };
                let Some(small) = shrink(&b) else { continue };
                let Ok(img) = Image::new_from_buffer(&small) else { continue };
                if col == first_img {
                    ws.set_row_height_pixels(r, 150).map_err(x)?;
                }
                ws.insert_image_fit_to_cell(r, col, &img, true).map_err(x)?;
                col += 1;
            }
        }
    }
    progress("Сохраняю файл…".into());
    wb.save(out).map_err(x)?;
    Ok(total)
}
