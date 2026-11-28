//! Фотографии хранятся файлами по SHA-256 содержимого: `photos/<hash>`.
//! Одинаковое фото на разных устройствах — один и тот же файл, его не нужно передавать дважды.
//! Миниатюры (`thumbs/<hash>.jpg`) не синхронизируются: каждое устройство делает их само.

use crate::store::{Res, S};
use sha2::{Digest, Sha256};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const THUMB: u32 = 320;
/// Не больше одной миниатюры за раз: на телефоне декодирование большого JPEG занимает десятки МБ.
static GEN: Mutex<()> = Mutex::new(());

pub fn valid_hash(h: &str) -> bool {
    h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub fn path(dir: &Path, hash: &str) -> PathBuf {
    dir.join("photos").join(hash)
}
fn thumb_path(dir: &Path, hash: &str) -> PathBuf {
    dir.join("thumbs").join(format!("{hash}.jpg"))
}

pub fn exists(dir: &Path, hash: &str) -> bool {
    path(dir, hash).is_file()
}

pub fn hash_of(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Сохраняет фото и возвращает его хэш. Запись через временный файл, чтобы сбой не оставил половину.
pub fn store(dir: &Path, bytes: &[u8]) -> Res<String> {
    if sniff(bytes).is_none() {
        return Err("Это не фотография (поддерживаются JPEG, PNG и WebP).".into());
    }
    let hash = hash_of(bytes);
    let p = path(dir, &hash);
    if !p.is_file() {
        std::fs::create_dir_all(p.parent().unwrap()).s()?;
        let tmp = p.with_extension("tmp");
        std::fs::write(&tmp, bytes).s()?;
        std::fs::rename(&tmp, &p).s()?;
    }
    Ok(hash)
}

fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// Делает миниатюру, если её ещё нет. Учитывает поворот из EXIF.
pub fn ensure_thumb(dir: &Path, hash: &str) -> Res<PathBuf> {
    let tp = thumb_path(dir, hash);
    if tp.is_file() {
        return Ok(tp);
    }
    let _g = GEN.lock().unwrap_or_else(|e| e.into_inner());
    if tp.is_file() {
        return Ok(tp);
    }
    let bytes = std::fs::read(path(dir, hash)).s()?;
    use image::ImageDecoder;
    let mut decoder = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .s()?
        .into_decoder()
        .s()?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(decoder).s()?;
    img.apply_orientation(orientation);
    let small = img.thumbnail(THUMB, THUMB).to_rgb8();
    let mut out = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82).encode_image(&small).s()?;
    std::fs::create_dir_all(tp.parent().unwrap()).s()?;
    let tmp = tp.with_extension("tmp");
    std::fs::write(&tmp, out.into_inner()).s()?;
    std::fs::rename(&tmp, &tp).s()?;
    Ok(tp)
}

/// Ответ на адрес `photo://…/full/<hash>` или `…/thumb/<hash>`.
pub fn serve(dir: &Path, uri_path: &str) -> tauri::http::Response<Vec<u8>> {
    let resp = |code: u16, ct: &str, body: Vec<u8>| {
        tauri::http::Response::builder()
            .status(code)
            .header("Content-Type", ct)
            .header("Cache-Control", if code == 200 { "max-age=31536000, immutable" } else { "no-store" })
            .header("Access-Control-Allow-Origin", "*")
            .body(body)
            .unwrap()
    };
    let mut parts = uri_path.trim_start_matches('/').splitn(2, '/');
    let (kind, hash) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    if !valid_hash(hash) {
        return resp(400, "text/plain", b"bad hash".to_vec());
    }
    let file = match kind {
        "thumb" => ensure_thumb(dir, hash).ok(),
        _ => Some(path(dir, hash)),
    };
    match file.and_then(|f| std::fs::read(f).ok()) {
        Some(b) => {
            let ct = sniff(&b).unwrap_or("application/octet-stream");
            resp(200, ct, b)
        }
        None => resp(404, "text/plain", b"not found".to_vec()),
    }
}
