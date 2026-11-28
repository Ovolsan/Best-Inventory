// Не открывать консольное окно рядом с программой в сборке для пользователя.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    best_inventory_lib::run()
}
