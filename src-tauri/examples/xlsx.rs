//! Проверка импорта и экспорта Excel без интерфейса, на чистых базах во временной папке:
//! импорт файла → повторный импорт (ничего не должно добавиться) → экспорт с фото →
//! импорт экспорта в другую чистую базу (должно получиться то же самое).
//!
//!   cargo run --example xlsx -- <файл .xlsx> <пустая рабочая папка>

use best_inventory_lib::{store, xlsx_io};

fn summary(core: &store::Core) -> Vec<String> {
    let db = core.db();
    let mut st = db
        .conn
        .prepare(
            "SELECT i.name, COALESCE(p.name,'Дом'), i.qty, i.expires, i.bought,
                    (SELECT COUNT(*) FROM photos f WHERE f.item_id=i.id AND f.del=0),
                    (SELECT group_concat(t.name, ',') FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id=i.id AND it.del=0)
             FROM items i LEFT JOIN items p ON p.id=i.parent_id WHERE i.del=0 ORDER BY 2, 1",
        )
        .unwrap();
    st.query_map([], |r| {
        Ok(format!(
            "{} ⟵ {} | qty {} | exp {} | bought {} | фото {} | теги {}",
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, f64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, i64>(5)?,
            {
                let mut t: Vec<String> = r.get::<_, Option<String>>(6)?.unwrap_or_default().split(',').map(String::from).collect();
                t.sort();
                t.join(",")
            }
        ))
    })
    .unwrap()
    .map(|x| x.unwrap())
    .collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let file = std::fs::read(&args[1]).expect("файл");
    let work = std::path::PathBuf::from(&args[2]);
    let quiet = |_: String| {};

    let a = store::Core::open(&work.join("a")).unwrap();
    let r = xlsx_io::import(&a, &file, &quiet).unwrap();
    println!("импорт: вещей {}, мест {}, тегов {}, фото {}, пропущено {}", r.items, r.places, r.tags, r.photos, r.skipped);
    let first = summary(&a);
    for l in &first {
        println!("  {l}");
    }
    let r = xlsx_io::import(&a, &file, &quiet).unwrap();
    println!("повторный импорт: вещей {}, мест {}, фото {}, пропущено {}", r.items, r.places, r.photos, r.skipped);

    let out = work.join("export.xlsx");
    let n = xlsx_io::export(&a, true, &out, &quiet).unwrap();
    let buf = std::fs::read(&out).unwrap();
    println!("экспорт: вещей {n}, {} КБ → {}", buf.len() / 1024, out.display());

    let b = store::Core::open(&work.join("b")).unwrap();
    let r = xlsx_io::import(&b, &buf, &quiet).unwrap();
    println!("импорт экспорта: вещей {}, мест {}, тегов {}, фото {}, пропущено {}", r.items, r.places, r.tags, r.photos, r.skipped);
    let second = summary(&b);
    println!("совпадает с первым импортом: {}", if first == second { "ДА" } else { "НЕТ" });
    if first != second {
        for l in &second {
            println!("  {l}");
        }
    }
}
