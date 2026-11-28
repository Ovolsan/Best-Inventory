//! Синхронизация по локальной сети, без сервера и без интернета.
//!
//! * Каждое устройство раз в 5 секунд рассылает широковещательный UDP-пакет (порт 47809):
//!   «я такое-то устройство, мой HTTP-порт такой-то, метка библиотеки такая-то».
//! * Каждое устройство держит маленький HTTP-сервер (порт 47810 или следующий свободный).
//! * Устройства с одинаковым ключом библиотеки забирают друг у друга новые строки
//!   (`/changes?since=N`) и недостающие фото (`/blob/<hash>`). Запросы подписаны HMAC-SHA256
//!   ключом библиотеки; сам ключ по сети не передаётся.
//! * Синхронизация идёт при запуске и по кнопке (по таймеру и после каждой правки — нет).
//!   Закончив, устройство «толкает» соседей (`/poke`), и они сразу забирают его новое.
//! * Если широковещание в сети не проходит, устройство можно добавить по адресу вручную.

use crate::photos;
use crate::store::{now_ms, Changes, Core, Res, S};
use hmac::{Hmac, Mac};
use serde::Serialize;
use serde_json::json;
use sha2::Sha256;
use std::collections::HashMap;
use std::io::Read;
use std::net::{Ipv4Addr, UdpSocket};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

pub const UDP_PORT: u16 = 47809;
pub const TCP_BASE: u16 = 47810;
const APP: &str = "best-inventory";
/// Сколько номеров записей отдаётся за один запрос.
const PAGE: i64 = 1500;
/// Устройство считается в сети, если его пакет приходил не позже этого срока.
const ONLINE_MS: i64 = 30_000;

#[derive(Clone, Serialize, Default)]
pub struct Peer {
    pub dev: String,
    pub name: String,
    pub addr: String,
    pub lib: String,
    pub seen: i64,
    pub manual: bool,
    pub last_ok: Option<i64>,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct PeerView {
    #[serde(flatten)]
    pub peer: Peer,
    pub online: bool,
    pub same: bool,
}

#[derive(Serialize)]
pub struct Status {
    pub dev: String,
    pub name: String,
    pub key: String,
    pub port: u16,
    pub addrs: Vec<String>,
    pub peers: Vec<PeerView>,
    pub manual: Vec<String>,
    pub busy: bool,
    pub last_round: Option<i64>,
    pub discovery: bool,
}

pub type Emit = Box<dyn Fn(&str, serde_json::Value) + Send + std::marker::Sync>;

pub struct Sync {
    core: Arc<Core>,
    emit: Emit,
    port: Mutex<u16>,
    peers: Mutex<HashMap<String, Peer>>,
    wake: Mutex<bool>,
    cv: Condvar,
    busy: Mutex<bool>,
    last_round: Mutex<Option<i64>>,
    discovery: Mutex<bool>,
    /// Наш `seq` на момент последнего «толчка» каждому соседу.
    poked: Mutex<HashMap<String, i64>>,
    agent: ureq::Agent,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

type HmacSha = Hmac<Sha256>;

fn sign(key: &str, method: &str, url: &str, time: &str, dev: &str) -> String {
    let mut mac = HmacSha::new_from_slice(crate::store::normalize_key(key).as_bytes()).expect("hmac");
    mac.update(format!("{method}\n{url}\n{time}\n{dev}").as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// Адрес с портом по умолчанию.
pub fn normalize_addr(a: &str) -> String {
    let a = a.trim().trim_start_matches("http://").trim_end_matches('/');
    if a.contains(':') {
        a.to_string()
    } else {
        format!("{a}:{TCP_BASE}")
    }
}

impl Sync {
    pub fn start(core: Arc<Core>, emit: Emit) -> Arc<Sync> {
        let s = Arc::new(Sync {
            core,
            emit,
            port: Mutex::new(0),
            peers: Mutex::new(HashMap::new()),
            wake: Mutex::new(true),
            cv: Condvar::new(),
            busy: Mutex::new(false),
            last_round: Mutex::new(None),
            discovery: Mutex::new(false),
            poked: Mutex::new(HashMap::new()),
            agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(4))
                .timeout(Duration::from_secs(60))
                .build(),
        });
        // Устройства, с которыми уже синхронизировались, пробуем по последнему адресу сразу.
        // Результат — в отдельную переменную: в `if let` блокировка базы держалась бы весь блок.
        let known = s.core.db().known_peers();
        if let Ok(known) = known {
            let lib = s.core.lib_tag();
            let mut peers = lock(&s.peers);
            for (dev, name, addr, last_ok) in known {
                peers.insert(dev.clone(), Peer { dev, name, addr, lib: lib.clone(), seen: 0, last_ok, ..Default::default() });
            }
        }
        let me = s.clone();
        std::thread::spawn(move || me.serve());
        match UdpSocket::bind(("0.0.0.0", UDP_PORT)) {
            Ok(sock) => {
                let _ = sock.set_broadcast(true);
                *lock(&s.discovery) = true;
                if let Ok(rx) = sock.try_clone() {
                    let me = s.clone();
                    std::thread::spawn(move || me.listen(rx));
                }
                let me = s.clone();
                std::thread::spawn(move || me.beacon(sock));
            }
            Err(_) => {
                // Порт занят (например, вторая копия программы): только рассылаем, не слушаем.
                if let Ok(sock) = UdpSocket::bind(("0.0.0.0", 0)) {
                    let _ = sock.set_broadcast(true);
                    let me = s.clone();
                    std::thread::spawn(move || me.beacon(sock));
                }
            }
        }
        let me = s.clone();
        std::thread::spawn(move || me.run());
        s
    }

    /// Разбудить цикл синхронизации (после локального изменения или по кнопке).
    pub fn nudge(&self) {
        *lock(&self.wake) = true;
        self.cv.notify_all();
    }

    pub fn manual_list(&self) -> Vec<String> {
        self.core
            .db()
            .meta("manual_peers")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }
    pub fn set_manual(&self, list: &[String]) -> Res<()> {
        self.core.db().set_meta("manual_peers", &serde_json::to_string(list).s()?)
    }

    pub fn forget(&self, dev: &str) {
        lock(&self.peers).remove(dev);
        let _ = self.core.db().conn.execute("DELETE FROM peers WHERE dev=?1", [dev]);
    }

    pub fn status(&self) -> Status {
        let lib = self.core.lib_tag();
        let now = now_ms();
        let mut peers: Vec<PeerView> = lock(&self.peers)
            .values()
            .cloned()
            .map(|p| PeerView { online: now - p.seen < ONLINE_MS, same: p.lib == lib, peer: p })
            .collect();
        peers.sort_by(|a, b| b.online.cmp(&a.online).then(a.peer.name.cmp(&b.peer.name)));
        let port = *lock(&self.port);
        Status {
            dev: self.core.dev.clone(),
            name: self.core.device_name(),
            key: self.core.key(),
            port,
            addrs: local_ipv4().into_iter().map(|(ip, _)| format!("{ip}:{port}")).collect(),
            peers,
            manual: self.manual_list(),
            busy: *lock(&self.busy),
            last_round: *lock(&self.last_round),
            discovery: *lock(&self.discovery),
        }
    }

    fn emit_status(&self) {
        (self.emit)("sync-status", serde_json::to_value(self.status()).unwrap_or_default());
    }

    // ---------- Обнаружение ----------

    fn beacon(self: Arc<Self>, sock: UdpSocket) {
        loop {
            let port = *lock(&self.port);
            if port != 0 {
                let msg = json!({
                    "app": APP, "v": 1, "dev": self.core.dev, "name": self.core.device_name(),
                    "port": port, "lib": self.core.lib_tag(),
                })
                .to_string();
                let mut targets = vec![Ipv4Addr::BROADCAST];
                for (_, b) in local_ipv4() {
                    if !targets.contains(&b) {
                        targets.push(b);
                    }
                }
                for t in targets {
                    let _ = sock.send_to(msg.as_bytes(), (t, UDP_PORT));
                }
            }
            std::thread::sleep(Duration::from_secs(5));
        }
    }

    fn listen(self: Arc<Self>, sock: UdpSocket) {
        let mut buf = [0u8; 2048];
        loop {
            let Ok((n, src)) = sock.recv_from(&mut buf) else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };
            let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf[..n]) else { continue };
            if v["app"] != APP {
                continue;
            }
            let dev = v["dev"].as_str().unwrap_or("").to_string();
            let port = v["port"].as_u64().unwrap_or(0) as u16;
            if dev.is_empty() || dev == self.core.dev || port == 0 || dev.len() > 64 {
                continue;
            }
            let lib = v["lib"].as_str().unwrap_or("").to_string();
            let name: String = v["name"].as_str().unwrap_or("").chars().take(64).collect();
            let addr = format!("{}:{port}", src.ip());
            let is_new_same = {
                let mut peers = lock(&self.peers);
                let now = now_ms();
                let p = peers.entry(dev.clone()).or_insert_with(|| Peer { dev: dev.clone(), ..Default::default() });
                let was_online = now - p.seen < ONLINE_MS;
                let changed = p.addr != addr || p.lib != lib || p.name != name;
                p.name = name;
                p.addr = addr;
                p.lib = lib.clone();
                p.seen = now;
                (!was_online || changed) && lib == self.core.lib_tag()
            };
            // Появление соседа синхронизацию не запускает: только запуск программы и кнопка.
            let _ = is_new_same;
            self.emit_status_throttled();
        }
    }

    fn emit_status_throttled(&self) {
        static LAST: Mutex<i64> = Mutex::new(0);
        let now = now_ms();
        let mut l = lock(&LAST);
        if now - *l > 3000 {
            *l = now;
            drop(l);
            self.emit_status();
        }
    }

    // ---------- Сервер ----------

    fn serve(self: Arc<Self>) {
        let mut server = None;
        for p in TCP_BASE..TCP_BASE + 20 {
            if let Ok(s) = tiny_http::Server::http(("0.0.0.0", p)) {
                *lock(&self.port) = p;
                server = Some(s);
                break;
            }
        }
        let Some(server) = server else { return };
        for req in server.incoming_requests() {
            let me = self.clone();
            std::thread::spawn(move || me.handle(req));
        }
    }

    fn header(req: &tiny_http::Request, name: &str) -> String {
        req.headers()
            .iter()
            .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
            .map(|h| h.value.as_str().to_string())
            .unwrap_or_default()
    }

    fn verify(&self, req: &tiny_http::Request) -> bool {
        let (dev, time, sig) = (Self::header(req, "X-BI-Dev"), Self::header(req, "X-BI-Time"), Self::header(req, "X-BI-Sig"));
        let Ok(t) = time.parse::<i64>() else { return false };
        if (now_ms() - t).abs() > 10 * 60_000 {
            return false;
        }
        let want = sign(&self.core.key(), req.method().as_str(), req.url(), &time, &dev);
        // Сравнение без раннего выхода.
        want.len() == sig.len() && want.bytes().zip(sig.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
    }

    fn handle(&self, req: tiny_http::Request) {
        use tiny_http::{Header, Response};
        let json_h = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
        let url = req.url().to_string();
        let path = url.split('?').next().unwrap_or("").to_string();
        let method = req.method().as_str().to_string();
        let send_json = |req: tiny_http::Request, v: String| {
            let _ = req.respond(Response::from_data(v.into_bytes()).with_header(json_h.clone()));
        };
        if method == "GET" && path == "/hello" {
            let v = json!({"app": APP, "dev": self.core.dev, "name": self.core.device_name(), "lib": self.core.lib_tag(), "port": *lock(&self.port)});
            return send_json(req, v.to_string());
        }
        if !self.verify(&req) {
            let _ = req.respond(Response::from_string("forbidden").with_status_code(403));
            return;
        }
        match (method.as_str(), path.as_str()) {
            ("GET", "/changes") => {
                let since = url
                    .split_once("since=")
                    .and_then(|(_, s)| s.split('&').next())
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0);
                let ch = self.core.db().changes(since, PAGE);
                match ch.and_then(|c| serde_json::to_string(&c).s()) {
                    Ok(s) => send_json(req, s),
                    Err(e) => {
                        let _ = req.respond(Response::from_string(e).with_status_code(500));
                    }
                }
            }
            ("GET", p) if p.starts_with("/blob/") => {
                let h = &p[6..];
                if !photos::valid_hash(h) {
                    let _ = req.respond(Response::from_string("bad").with_status_code(400));
                    return;
                }
                match std::fs::File::open(photos::path(&self.core.dir, h)) {
                    Ok(f) => {
                        let _ = req.respond(Response::from_file(f));
                    }
                    Err(_) => {
                        let _ = req.respond(Response::from_string("missing").with_status_code(404));
                    }
                }
            }
            ("POST", "/poke") => {
                let _ = req.respond(Response::from_string("ok"));
                self.nudge();
            }
            _ => {
                let _ = req.respond(Response::from_string("not found").with_status_code(404));
            }
        }
    }

    // ---------- Клиент ----------

    fn request(&self, method: &str, addr: &str, path_q: &str) -> Result<ureq::Response, String> {
        let time = now_ms().to_string();
        let sig = sign(&self.core.key(), method, path_q, &time, &self.core.dev);
        self.agent
            .request(method, &format!("http://{addr}{path_q}"))
            .set("X-BI-Dev", &self.core.dev)
            .set("X-BI-Time", &time)
            .set("X-BI-Sig", &sig)
            .call()
            .map_err(|e| match e {
                ureq::Error::Status(403, _) => "Другой ключ библиотеки.".to_string(),
                ureq::Error::Status(c, _) => format!("Ответ {c}."),
                ureq::Error::Transport(t) => format!("Нет связи: {}", t.kind()),
            })
    }

    fn hello(&self, addr: &str) -> Res<Peer> {
        let v: serde_json::Value = self
            .agent
            .get(&format!("http://{addr}/hello"))
            .call()
            .map_err(|e| format!("Нет связи с {addr}: {e}"))?
            .into_json()
            .s()?;
        if v["app"] != APP {
            return Err(format!("{addr}: это не Best Inventory."));
        }
        Ok(Peer {
            dev: v["dev"].as_str().unwrap_or("").to_string(),
            name: v["name"].as_str().unwrap_or("").to_string(),
            addr: addr.to_string(),
            lib: v["lib"].as_str().unwrap_or("").to_string(),
            seen: now_ms(),
            manual: true,
            ..Default::default()
        })
    }

    /// Забирает у соседа всё новое. Возвращает число изменений у нас.
    fn pull(&self, p: &Peer) -> Res<usize> {
        let mut cursor = self.core.db().cursor(&p.dev)?;
        let mut changed = 0;
        loop {
            let ch: Changes = self.request("GET", &p.addr, &format!("/changes?since={cursor}"))?.into_json().s()?;
            if ch.dev != p.dev {
                return Err("По этому адресу теперь другое устройство.".into());
            }
            // Номер у соседа меньше нашего курсора — его база создана заново: берём всё с начала.
            if ch.until < cursor {
                cursor = 0;
                continue;
            }
            let until = ch.until;
            let more = ch.more;
            {
                let mut db = self.core.db();
                changed += db.tx(|db| {
                    let mut n = 0;
                    for (t, rows) in ch.tables {
                        n += db.merge(&t, rows)?;
                    }
                    db.set_cursor(&p.dev, until, &p.name, &p.addr)?;
                    Ok(n)
                })?;
            }
            if changed > 0 {
                (self.emit)("data-changed", json!(null));
            }
            cursor = until;
            if !more {
                break;
            }
        }
        // Недостающие фото.
        let hashes = self.core.db().live_hashes()?;
        let mut fetched = 0;
        for h in hashes.into_iter().filter(|h| photos::valid_hash(h) && !photos::exists(&self.core.dir, h)) {
            let Ok(resp) = self.request("GET", &p.addr, &format!("/blob/{h}")) else { continue };
            let mut buf = Vec::new();
            if resp.into_reader().take(64 << 20).read_to_end(&mut buf).is_err() {
                continue;
            }
            if photos::hash_of(&buf) != h {
                continue;
            }
            if photos::store(&self.core.dir, &buf).is_ok() {
                let _ = photos::ensure_thumb(&self.core.dir, &h);
                fetched += 1;
                if fetched % 20 == 0 {
                    (self.emit)("data-changed", json!(null));
                }
            }
        }
        if fetched > 0 {
            (self.emit)("data-changed", json!(null));
        }
        Ok(changed + fetched)
    }

    fn run(self: Arc<Self>) {
        // При запуске: ждём маяков соседей (они приходят раз в 5 секунд), затем одна синхронизация.
        std::thread::sleep(Duration::from_secs(6));
        loop {
            {
                let mut w = lock(&self.wake);
                *w = false;
            }
            self.round();
            // Дальше — только по кнопке (nudge) или по просьбе соседа (/poke). Без таймера.
            let mut w = lock(&self.wake);
            while !*w {
                w = self.cv.wait(w).unwrap_or_else(|e| e.into_inner());
            }
            drop(w);
            // Несколько нажатий подряд — одна синхронизация.
            std::thread::sleep(Duration::from_millis(300));
        }
    }

    fn round(&self) {
        *lock(&self.busy) = true;
        self.emit_status();
        // Вручную добавленные адреса: узнаём, какое там устройство.
        for addr in self.manual_list() {
            match self.hello(&addr) {
                Ok(np) => {
                    let mut peers = lock(&self.peers);
                    peers.retain(|_, p| !(p.manual && p.addr == addr && p.dev != np.dev));
                    let p = peers.entry(np.dev.clone()).or_insert_with(|| np.clone());
                    p.name = np.name;
                    p.addr = np.addr;
                    p.lib = np.lib;
                    p.seen = np.seen;
                    p.manual = true;
                }
                Err(e) => {
                    let mut peers = lock(&self.peers);
                    if let Some(p) = peers.values_mut().find(|p| p.addr == addr) {
                        p.error = Some(e);
                    }
                }
            }
        }
        let lib = self.core.lib_tag();
        let now = now_ms();
        let targets: Vec<Peer> = lock(&self.peers)
            .values()
            .filter(|p| p.lib == lib && !p.addr.is_empty() && (now - p.seen < ONLINE_MS || p.seen == 0))
            .cloned()
            .collect();
        for p in targets {
            let res = self.pull(&p);
            let ok = res.is_ok();
            {
                let mut peers = lock(&self.peers);
                if let Some(pp) = peers.get_mut(&p.dev) {
                    match &res {
                        Ok(_) => {
                            pp.last_ok = Some(now_ms());
                            pp.error = None;
                            if pp.seen == 0 {
                                pp.seen = now_ms();
                            }
                        }
                        Err(e) => pp.error = Some(e.clone()),
                    }
                }
            }
            if ok {
                let my_seq = self.core.db().seq();
                let last = lock(&self.poked).get(&p.dev).copied().unwrap_or(-1);
                if my_seq > last && self.request("POST", &p.addr, "/poke").is_ok() {
                    lock(&self.poked).insert(p.dev.clone(), my_seq);
                }
            }
        }
        *lock(&self.busy) = false;
        *lock(&self.last_round) = Some(now_ms());
        self.emit_status();
    }
}

/// IPv4-адреса этого устройства (без петли) и широковещательный адрес каждой сети.
pub fn local_ipv4() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let mut v = vec![];
    if let Ok(ifs) = if_addrs::get_if_addrs() {
        for i in ifs {
            if i.is_loopback() {
                continue;
            }
            if let if_addrs::IfAddr::V4(a) = i.addr {
                if a.ip.is_link_local() {
                    continue;
                }
                let b = a.broadcast.unwrap_or_else(|| Ipv4Addr::from(u32::from(a.ip) | !u32::from(a.netmask)));
                v.push((a.ip, b));
            }
        }
    }
    v
}
