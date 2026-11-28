//! Запросы к локальной модели (LM Studio на ПК) от имени окна программы.
//! Из окна напрямую нельзя: LM Studio по умолчанию не разрешает запросы с чужих страниц (CORS),
//! а из Rust таких ограничений нет. Только http:// — сервер в своей сети, без TLS.

use crate::store::{Res, S};
use std::time::Duration;

/// Ответ сервера как есть: код HTTP и тело. Разбирает его интерфейс.
#[derive(serde::Serialize)]
pub struct Reply {
    pub status: u16,
    pub body: String,
}

/// `http://192.168.1.5:1234` → `http://192.168.1.5:1234`; `192.168.1.5` → `http://192.168.1.5:1234`.
pub fn normalize_base(addr: &str) -> String {
    let mut a = addr.trim().trim_end_matches('/').to_string();
    if a.is_empty() {
        a = "localhost".into();
    }
    if !a.contains("://") {
        a = format!("http://{a}");
    }
    for suffix in ["/v1/chat/completions", "/v1/models", "/v1"] {
        if let Some(s) = a.strip_suffix(suffix) {
            a = s.to_string();
        }
    }
    let host = a.split("://").nth(1).unwrap_or("");
    if !host.contains(':') {
        a.push_str(":1234");
    }
    a
}

/// GET (body = None) или POST JSON к `base` + `path`, например `/v1/models`.
pub fn request(base: &str, path: &str, body: Option<&str>, timeout: Duration) -> Res<Reply> {
    let base = normalize_base(base);
    if !base.starts_with("http://") {
        return Err("Адрес LM Studio должен начинаться с http:// (например, http://192.168.1.10:1234).".into());
    }
    let url = format!("{base}{path}");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(4))
        .timeout(timeout)
        .build();
    let res = match body {
        Some(b) => agent.post(&url).set("Content-Type", "application/json").send_string(b),
        None => agent.get(&url).call(),
    };
    match res {
        Ok(r) => Ok(Reply { status: r.status(), body: r.into_string().s()? }),
        Err(ureq::Error::Status(code, r)) => Ok(Reply { status: code, body: r.into_string().unwrap_or_default() }),
        Err(ureq::Error::Transport(t)) => Err(format!(
            "LM Studio по адресу {base} не отвечает ({t}). Проверьте, что сервер запущен (Developer → Start Server), а для телефона включено «Serve on Local Network»."
        )),
    }
}
