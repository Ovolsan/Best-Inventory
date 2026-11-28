//! Импорт Home Organizer в папку данных без запуска интерфейса.
//!
//!   cargo run --example import -- <архив .tar или папка> [папка данных]
//!
//! Папка данных по умолчанию — та же, что у программы на Windows: %LOCALAPPDATA%\com.bestinventory.app.

use best_inventory_lib::{import_ho, store};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let src = std::path::PathBuf::from(args.get(1).expect("укажите архив .tar или папку"));
    let dir = args
        .get(2)
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(std::env::var("LOCALAPPDATA").unwrap()).join("com.bestinventory.app"));
    let core = store::Core::open(&dir).unwrap();
    let rep = import_ho::import(&core, &src, &|m| println!("{m}")).unwrap();
    println!(
        "Готово: вещей {}, тегов {}, фото {}, уже были {}, фото не найдено {}. Папка: {}",
        rep.items, rep.tags, rep.photos, rep.skipped, rep.missing_photos, dir.display()
    );
}
