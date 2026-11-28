//! Проверка ядра без интерфейса: два «устройства» в отдельных папках, импорт в первое,
//! синхронизация во второе, правка во втором и возврат в первое.
//!
//!   cargo run --example selftest -- <путь к ce_com.miquelcms.homeorganizer.tar> <рабочая папка>

use best_inventory_lib::{import_ho, photos, store, sync};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn wait(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
    let t = Instant::now();
    while !ok() {
        if t.elapsed() > Duration::from_secs(secs) {
            panic!("не дождались: {what}");
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    println!("OK  {what} ({:.1} с)", t.elapsed().as_secs_f32());
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let tar = std::path::PathBuf::from(&args[1]);
    let work = std::path::PathBuf::from(&args[2]);
    let _ = std::fs::remove_dir_all(&work);
    let a = Arc::new(store::Core::open(&work.join("A")).unwrap());
    let b = Arc::new(store::Core::open(&work.join("B")).unwrap());
    let key = a.key();
    b.db().set_meta("lib_key", &store::normalize_key(&key)).unwrap();
    assert_eq!(a.lib_tag(), b.lib_tag());

    let t = Instant::now();
    let rep = import_ho::import(&a, &tar, &|m| println!("    {m}")).unwrap();
    println!(
        "OK  импорт: вещей {}, тегов {}, фото {}, пропущено {}, нет фото {} ({:.1} с)",
        rep.items, rep.tags, rep.photos, rep.skipped, rep.missing_photos, t.elapsed().as_secs_f32()
    );
    let rep2 = import_ho::import(&a, &tar, &|_| {}).unwrap();
    assert_eq!(rep2.items + rep2.photos, 0, "повторный импорт не должен добавлять");
    println!("OK  повторный импорт ничего не задвоил (пропущено {})", rep2.skipped);

    let snap_a = a.db().snapshot().unwrap();
    let total = snap_a.items.len();
    let with_exp = snap_a.items.iter().filter(|i| !i.expires.is_empty()).count();
    println!("    в A: {} вещей, {} со сроком годности, {} тегов", total, with_exp, snap_a.tags.len());

    let noop: sync::Emit = Box::new(|_, _| {});
    let sa = sync::Sync::start(a.clone(), noop);
    let noop: sync::Emit = Box::new(|_, _| {});
    let sb = sync::Sync::start(b.clone(), noop);
    std::thread::sleep(Duration::from_millis(500));
    let port_a = sa.status().port;
    let port_b = sb.status().port;
    println!("    порты: A {port_a}, B {port_b}");
    sb.set_manual(&[format!("127.0.0.1:{port_a}")]).unwrap();
    sa.set_manual(&[format!("127.0.0.1:{port_b}")]).unwrap();
    sb.nudge();

    wait("все вещи пришли в B", 120, || b.db().snapshot().unwrap().items.len() == total);
    let hashes = b.db().live_hashes().unwrap();
    wait("все фото пришли в B", 600, || hashes.iter().all(|h| photos::exists(&b.dir, h)));

    // Правка в B → A.
    let first = b.db().snapshot().unwrap().items.into_iter().find(|i| i.parent_id.is_some()).unwrap();
    let full = b.db().get_item(&first.id).unwrap();
    b.db()
        .save_item(store::ItemIn {
            id: Some(full.id.clone()),
            parent_id: full.parent_id.clone(),
            name: format!("{} (изменено в B)", full.name),
            note: full.note.clone(),
            qty: 7.0,
            unit: "шт".into(),
            price: None,
            barcode: full.barcode.clone(),
            expires: "2030-01-01".into(),
            bought: full.bought.clone(),
            warranty: full.warranty.clone(),
            tags: full.tags.clone(),
        })
        .unwrap();
    sb.nudge();
    wait("правка из B видна в A", 60, || a.db().get_item(&first.id).map(|i| i.qty == 7.0 && i.name.ends_with("(изменено в B)")).unwrap_or(false));

    // Новая вещь и удаление в A → B.
    let nid = a
        .db()
        .save_item(store::ItemIn {
            id: None, parent_id: None, name: "Тестовая вещь".into(), note: String::new(), qty: 1.0, unit: String::new(),
            price: Some(12.5), barcode: String::new(), expires: String::new(), bought: String::new(),
            warranty: String::new(), tags: vec![],
        })
        .unwrap();
    sa.nudge();
    wait("новая вещь из A видна в B", 60, || b.db().get_item(&nid).is_ok());
    a.db().delete_item(&nid).unwrap();
    sa.nudge();
    wait("удаление из A видно в B", 60, || b.db().get_item(&nid).is_err());

    // Одновременная правка: побеждает более поздняя.
    let target = first.id.clone();
    let mk = |name: &str| {
        let f = a.db().get_item(&target).unwrap();
        store::ItemIn {
            id: Some(f.id), parent_id: f.parent_id, name: name.into(), note: f.note, qty: f.qty, unit: f.unit,
            price: f.price, barcode: f.barcode, expires: f.expires, bought: f.bought, warranty: f.warranty, tags: f.tags,
        }
    };
    let (ia, ib) = (mk("Конфликт: A"), mk("Конфликт: B"));
    a.db().save_item(ia).unwrap();
    std::thread::sleep(Duration::from_millis(20));
    b.db().save_item(ib).unwrap();
    sa.nudge();
    sb.nudge();
    wait("конфликт сошёлся к одному значению в обоих", 60, || {
        let (x, y) = (a.db().get_item(&target).unwrap().name, b.db().get_item(&target).unwrap().name);
        x == y && x == "Конфликт: B"
    });

    // Чужой ключ: B не должен получать данные A.
    let c = Arc::new(store::Core::open(&work.join("C")).unwrap());
    let noop: sync::Emit = Box::new(|_, _| {});
    let sc = sync::Sync::start(c.clone(), noop);
    sc.set_manual(&[format!("127.0.0.1:{port_a}")]).unwrap();
    sc.nudge();
    std::thread::sleep(Duration::from_secs(4));
    assert_eq!(c.db().snapshot().unwrap().items.len(), 0, "устройство с другим ключом получило данные");
    println!("OK  устройство с другим ключом ничего не получило");
    println!("ВСЁ ПРОШЛО");
    std::process::exit(0);
}
