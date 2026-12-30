//! Two small web servers of Prism's own: one on this computer only, which plays a video while it
//! downloads, and one for a phone in the same network (Settings › Extras, off until turned on).
use super::{Core, DownloadItem, ItemKind, Status, jobs};
use anyhow::{Result, anyhow, ensure};
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path as UrlPath, State};
use axum::http::{HeaderMap, Response, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const PHONE_PAGE: &str = include_str!("phone.html");
const WATCH_PAGE: &str = include_str!("watch.html");
const BLOCK: u64 = 256 * 1024;

#[derive(Default)]
pub(crate) struct Web {
    /// The player's port, once it was needed.
    player: tokio::sync::OnceCell<u16>,
    /// What each random address plays.
    watched: Mutex<HashMap<String, String>>,
    phone: Mutex<Option<PhoneServer>>,
    phone_error: Mutex<Option<String>>,
    /// Wrong codes per phone.
    wrong: Mutex<HashMap<IpAddr, (u32, Instant)>>,
}

struct PhoneServer {
    port: u16,
    _stop: oneshot::Sender<()>,
}

/// What Settings › Extras shows for the phone.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneInfo {
    pub running: bool,
    pub address: Option<String>,
    pub code: String,
    /// The address with the code, as an SVG picture to scan.
    pub qr: Option<String>,
    pub error: Option<String>,
}

fn random(len: usize) -> String {
    let mut b = vec![0u8; len];
    getrandom::fill(&mut b).expect("OS random source");
    hex::encode(b)
}

fn mime(name: &str) -> Option<&'static str> {
    match name.rsplit('.').next()?.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "mov" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        _ => None,
    }
}

fn escaped(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn page(text: String) -> Response<Body> {
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; media-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        )
        .body(Body::from(text))
        .expect("valid response")
}

fn plain(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(Body::empty())
        .expect("valid response")
}

/// `bytes=a-b` of a file of `size` bytes, as `[from, to)`.
fn asked_range(headers: &HeaderMap, size: u64) -> Option<(u64, u64)> {
    let v = headers.get(header::RANGE)?.to_str().ok()?;
    let (a, b) = v.strip_prefix("bytes=")?.split_once('-')?;
    if a.is_empty() {
        return Some((size.saturating_sub(b.trim().parse().ok()?), size));
    }
    let from: u64 = a.trim().parse().ok()?;
    let to = b.trim().parse::<u64>().map_or(size, |b| (b + 1).min(size));
    (from < to).then_some((from, to))
}

/// Reads a video from wherever its bytes are: the file, its downloaded parts, or the site.
struct Source {
    core: Core,
    id: String,
    at: u64,
    end: u64,
    remote: Option<prism_engine::RemoteFile>,
    asked_site: bool,
}

impl Source {
    /// The file that has the bytes from `at` on, and up to where. Without one: where the next begins.
    fn saved(&self, item: &DownloadItem) -> std::result::Result<(PathBuf, u64), u64> {
        if item.status == Status::Completed {
            return Ok((item.path(), self.end));
        }
        // As of the last checkpoint: those bytes are on the disk.
        let part = item
            .resume
            .as_ref()
            .and_then(|r| serde_json::from_value::<prism_engine::ResumeState>(r.clone()).ok())
            .map(|r| r.part_path);
        let mut done: Vec<(u64, u64)> = jobs::stored_segments(item)
            .iter()
            .filter(|s| s.pos > s.start)
            .map(|s| (s.start, s.pos))
            .collect();
        done.sort_unstable();
        let (mut to, mut next) = (self.at, self.end);
        for (a, b) in done {
            if a <= to {
                to = to.max(b);
            } else {
                next = next.min(a);
            }
        }
        match part {
            Some(p) if to > self.at => Ok((p, to.min(self.end))),
            _ => Err(next),
        }
    }

    async fn next(&mut self) -> Option<Result<Bytes>> {
        if self.at >= self.end {
            return None;
        }
        let began = Instant::now();
        loop {
            let Some(item) = self.core.item(&self.id).filter(|i| !i.trashed) else {
                return Some(Err(anyhow!("the download is gone")));
            };
            let found = self.saved(&item);
            let got = match found {
                Ok((path, to)) => {
                    let (at, len) = (self.at, (to - self.at).min(BLOCK));
                    tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
                        let mut f = std::fs::File::open(path)?;
                        f.seek(SeekFrom::Start(at))?;
                        let mut b = Vec::new();
                        f.take(len).read_to_end(&mut b)?;
                        Ok(b)
                    })
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                }
                Err(next) => self.from_site(&item, next).await,
            };
            if let Some(b) = got.filter(|b| !b.is_empty()) {
                self.at += b.len() as u64;
                return Some(Ok(b.into()));
            }
            // Just being moved into its place, or still to come.
            if began.elapsed() > Duration::from_secs(600) {
                return Some(Err(anyhow!("the rest hasn't come")));
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }

    /// A part the download hasn't reached (an MP4's table is often at its end).
    async fn from_site(&mut self, item: &DownloadItem, next: u64) -> Option<Vec<u8>> {
        if !std::mem::replace(&mut self.asked_site, true)
            && item.kind == ItemKind::Http
            && item.resumable == Some(true)
            && prism_engine::browser_media::session_of(&item.url).is_none()
        {
            let req = jobs::build_request(item, &self.core.settings()).ok()?;
            self.remote = self.core.0.engine.remote_file(&req).ok();
        }
        let len = (next.min(self.end) - self.at).min(BLOCK * 2);
        match self.remote.as_mut()?.read(self.at, len).await {
            Ok(b) => Some(b),
            Err(e) => {
                tracing::debug!("not from the site: {e}");
                self.remote = None;
                None
            }
        }
    }
}

async fn watch_page(State(core): State<Core>, UrlPath(token): UrlPath<String>) -> Response<Body> {
    let id = core.0.web.watched.lock().get(&token).cloned();
    match id.and_then(|id| core.item(&id)) {
        Some(i) => page(
            WATCH_PAGE
                .replace("{{name}}", &escaped(&i.file_name))
                .replace("{{src}}", &format!("/video/{token}")),
        ),
        None => plain(StatusCode::NOT_FOUND),
    }
}

async fn watch_video(
    State(core): State<Core>,
    UrlPath(token): UrlPath<String>,
    headers: HeaderMap,
) -> Response<Body> {
    let id = core.0.web.watched.lock().get(&token).cloned();
    let Some(item) = id.and_then(|id| core.item(&id)) else {
        return plain(StatusCode::NOT_FOUND);
    };
    let (Some(size), Some(mime)) = (item.size.filter(|s| *s > 0), mime(&item.file_name)) else {
        return plain(StatusCode::NOT_FOUND);
    };
    let range = asked_range(&headers, size);
    if range.is_none() && headers.contains_key(header::RANGE) {
        return plain(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let (at, end) = range.unwrap_or((0, size));
    let source = Source {
        core,
        id: item.id,
        at,
        end,
        remote: None,
        asked_site: false,
    };
    let body = futures_util::stream::unfold(Some(source), |s| async move {
        let mut s = s?;
        let r = s.next().await?;
        let go_on = r.is_ok();
        Some((r.map_err(std::io::Error::other), go_on.then_some(s)))
    });
    let mut r = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_LENGTH, end - at);
    if range.is_some() {
        r = r.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {at}-{}/{size}", end - 1),
        );
    }
    r.body(Body::from_stream(body)).expect("valid response")
}

/// Phones in the same network only, whatever the router lets in.
fn is_near(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v.is_private() || v.is_link_local() || v.is_loopback(),
        IpAddr::V6(v) => match v.to_ipv4_mapped() {
            Some(v) => is_near(IpAddr::V4(v)),
            None => v.is_loopback() || v.is_unique_local() || v.is_unicast_link_local(),
        },
    }
}

async fn phone_page(ConnectInfo(from): ConnectInfo<SocketAddr>) -> Response<Body> {
    if !is_near(from.ip()) {
        return plain(StatusCode::FORBIDDEN);
    }
    page(PHONE_PAGE.into())
}

async fn phone_api(
    State(core): State<Core>,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(msg): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let no = |s: StatusCode, m: &str| (s, Json(json!({"ok": false, "error": m})));
    if !is_near(from.ip()) {
        return no(StatusCode::FORBIDDEN, "Not in this network");
    }
    let code = core.settings().extras.phone.code;
    {
        let mut wrong = core.0.web.wrong.lock();
        wrong.retain(|_, (_, t)| t.elapsed() < Duration::from_secs(600));
        if wrong.get(&from.ip()).is_some_and(|(n, _)| *n >= 10) {
            return no(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many tries. Wait ten minutes.",
            );
        }
        let given = headers
            .get("x-prism-code")
            .map_or(&b""[..], |v| v.as_bytes());
        if code.len() < 8 || !crate::ipc::constant_time_eq(given, code.as_bytes()) {
            let w = wrong.entry(from.ip()).or_insert((0, Instant::now()));
            *w = (w.0 + 1, Instant::now());
            return no(StatusCode::UNAUTHORIZED, "Wrong code");
        }
        wrong.remove(&from.ip());
    }
    match core.phone_asks(&msg).await {
        Ok(v) => (StatusCode::OK, Json(json!({"ok": true, "result": v}))),
        Err(e) => no(StatusCode::BAD_REQUEST, &e),
    }
}

impl Core {
    /// The address that plays a video, finished or not.
    pub async fn watch(&self, id: &str) -> Result<String> {
        let _rt = crate::rt::enter();
        let item = self.item(id).ok_or_else(|| anyhow!("unknown item"))?;
        ensure!(
            mime(&item.file_name).is_some() && item.kind == ItemKind::Http,
            "This kind of download can be watched once it's finished."
        );
        ensure!(
            item.size.is_some_and(|s| s > 0) && item.downloaded > 0,
            "The video hasn't begun to arrive yet. Try again in a moment."
        );
        let core = self.clone();
        let port = *self
            .0
            .web
            .player
            .get_or_try_init(|| async move {
                let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
                let port = l.local_addr()?.port();
                let app = Router::new()
                    .route("/watch/{token}", get(watch_page))
                    .route("/video/{token}", get(watch_video))
                    .with_state(core);
                tokio::spawn(async move { axum::serve(l, app).await });
                anyhow::Ok(port)
            })
            .await?;
        let mut watched = self.0.web.watched.lock();
        let known = watched
            .iter()
            .find(|(_, i)| *i == id)
            .map(|(t, _)| t.clone());
        let token = known.unwrap_or_else(|| {
            let t = random(16);
            watched.insert(t.clone(), id.into());
            t
        });
        Ok(format!("http://127.0.0.1:{port}/watch/{token}"))
    }

    // ----- phone ----------------------------------------------------------------------------------

    /// Turns the phone page on (with a code, a new one if asked) or off.
    pub fn set_phone(&self, on: bool, new_code: bool) -> Result<PhoneInfo> {
        let mut p = self.settings().extras.phone;
        p.enabled = on;
        if p.code.len() < 8 || new_code {
            let mut b = [0u8; 8];
            getrandom::fill(&mut b).map_err(|e| anyhow!("{e}"))?;
            p.code = format!("{:08}", u64::from_le_bytes(b) % 100_000_000);
        }
        self.update_settings(&json!({"extras": {"phone": p}}))?;
        Ok(self.phone_info())
    }

    pub fn phone_info(&self) -> PhoneInfo {
        let p = self.settings().extras.phone;
        let port = self.0.web.phone.lock().as_ref().map(|s| s.port);
        // Which of the Mac's addresses leads out; nothing is sent.
        let ip = UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| {
                s.connect("192.0.2.1:9")?;
                s.local_addr()
            })
            .ok()
            .map(|a| a.ip())
            .filter(|ip| is_near(*ip) && !ip.is_loopback());
        let address = port.zip(ip).map(|(port, ip)| format!("http://{ip}:{port}"));
        let qr = address.as_ref().and_then(|a| {
            let code = qrcode::QrCode::new(format!("{a}/#{}", p.code)).ok()?;
            Some(
                code.render::<qrcode::render::svg::Color>()
                    .min_dimensions(200, 200)
                    .build(),
            )
        });
        let mut error = self.0.web.phone_error.lock().clone();
        if port.is_some() && ip.is_none() {
            error = Some("This computer isn't in a home network now.".into());
        }
        PhoneInfo {
            running: port.is_some(),
            address,
            code: p.code,
            qr,
            error,
        }
    }

    pub(super) fn apply_phone_settings(&self) {
        let p = self.settings().extras.phone;
        let mut phone = self.0.web.phone.lock();
        let wanted = (p.enabled && p.code.len() >= 8).then_some(p.port);
        if phone.as_ref().map(|s| s.port) == wanted {
            return;
        }
        *phone = None;
        *self.0.web.phone_error.lock() = None;
        let Some(port) = wanted else { return };
        let listener = std::net::TcpListener::bind(("0.0.0.0", port)).and_then(|l| {
            l.set_nonblocking(true)?;
            let _rt = crate::rt::enter();
            tokio::net::TcpListener::from_std(l)
        });
        let listener = match listener {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!("phone page: {e}");
                *self.0.web.phone_error.lock() =
                    Some(format!("Port {port} is taken by another program."));
                return;
            }
        };
        let (stop, stopped) = oneshot::channel::<()>();
        let app = Router::new()
            .route("/", get(phone_page))
            .route("/api", post(phone_api))
            .with_state(self.clone())
            .into_make_service_with_connect_info::<SocketAddr>();
        let _rt = crate::rt::enter();
        tokio::spawn(async move {
            tokio::select! {
                r = async { axum::serve(listener, app).await } => {
                    if let Err(e) = r {
                        tracing::warn!("phone page: {e}");
                    }
                }
                _ = stopped => {}
            }
        });
        *phone = Some(PhoneServer { port, _stop: stop });
    }

    /// What a phone may do: look, pause, go on, and add an address.
    async fn phone_asks(&self, msg: &Value) -> std::result::Result<Value, String> {
        let done = |r: super::control::Reply| r.map_err(|e| e.1);
        match msg["type"].as_str().unwrap_or("") {
            "list" => {
                let list = done(self.control_list(&json!({"limit": 100})))?;
                // Only what the page shows: no folders, no addresses.
                let keep = [
                    "id",
                    "fileName",
                    "status",
                    "percent",
                    "downloaded",
                    "size",
                    "speed",
                    "etaSeconds",
                    "error",
                ];
                let list: Vec<Value> = list["downloads"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|d| {
                        keep.iter()
                            .map(|k| (k.to_string(), d[*k].clone()))
                            .collect()
                    })
                    .collect();
                Ok(json!(list))
            }
            t @ ("pause" | "resume") => {
                let ask = match msg["id"].as_str() {
                    Some(id) => json!({"ids": [id]}),
                    // Not everything that ever stopped, as the button in Prism would.
                    None if t == "resume" => return Err("Pick a download".into()),
                    None => json!({"all": true}),
                };
                done(self.control_pause_resume(&ask, t == "resume"))
            }
            "add" => {
                let url = msg["url"].as_str().unwrap_or("").trim();
                let web = ["http://", "https://", "magnet:"]
                    .iter()
                    .any(|s| url.to_ascii_lowercase().starts_with(s));
                if !web {
                    return Err("That isn't a web address".into());
                }
                let quality = self.settings().video.preferred_height;
                let quality = if quality == 0 {
                    "best".into()
                } else {
                    quality.to_string()
                };
                done(
                    self.control_add(&json!({"url": url, "quality": quality}))
                        .await,
                )?;
                Ok(json!({}))
            }
            _ => Err("Unknown request".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{CoreOptions, NewItem, StartMode};
    use super::*;
    use prism_testserver::{ServerConfig, TestServer, expected_bytes};

    async fn core_in(dir: &std::path::Path) -> Core {
        let core = Core::start(CoreOptions {
            data_dir: dir.join("data"),
            ipc: false,
            clipboard: false,
        })
        .await
        .unwrap();
        core.update_settings(&json!({"downloads": {
            "defaultDir": dir.join("dl"), "useCategoryFolders": false}}))
            .unwrap();
        core
    }

    #[tokio::test]
    async fn a_video_can_be_watched_while_it_downloads() {
        let dir = tempfile::tempdir().unwrap();
        let server = TestServer::start(ServerConfig::default()).await.unwrap();
        let core = core_in(dir.path()).await;
        let url = server.url("/file/film.mp4?size=8000000&seed=5&throttle=1000000");
        let id = core
            .add_items(
                vec![NewItem {
                    url,
                    ..Default::default()
                }],
                StartMode::Now,
            )
            .unwrap()[0]
            .id
            .clone();
        let page = loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if let Ok(u) = core.watch(&id).await {
                break u;
            }
        };
        let client = reqwest::Client::new();
        let text = client
            .get(&page)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(text.contains("film.mp4"));
        let video = page.replace("/watch/", "/video/");
        // Its end, long before the download gets there.
        let part = |r: &str| client.get(&video).header("range", r).send();
        let end = part("bytes=-1000").await.unwrap();
        assert_eq!(end.status(), 206);
        let whole = expected_bytes(5, 0..8_000_000);
        assert!(end.bytes().await.unwrap()[..] == whole[7_999_000..]);
        assert_ne!(core.item(&id).unwrap().status, Status::Completed);
        // All of it, partly from the disk, partly from the site.
        let all = part("bytes=0-").await.unwrap().bytes().await.unwrap();
        assert!(all[..] == whole[..]);
        assert_eq!(
            client
                .get(video.replace("/video/", "/video/x"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }

    #[tokio::test]
    async fn a_phone_needs_the_code_and_sees_little() {
        let dir = tempfile::tempdir().unwrap();
        let core = core_in(dir.path()).await;
        let free = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        core.update_settings(&json!({"extras": {"phone": {"port": port}}}))
            .unwrap();
        assert!(!core.phone_info().running);
        let info = core.set_phone(true, false).unwrap();
        assert!(info.running, "{info:?}");
        core.add_items(
            vec![NewItem {
                url: "https://site.test/secret/a.zip".into(),
                ..Default::default()
            }],
            StartMode::Later,
        )
        .unwrap();
        let api = format!("http://127.0.0.1:{port}/api");
        let client = reqwest::Client::new();
        let ask = |code: &str, msg: Value| {
            client
                .post(&api)
                .header("x-prism-code", code)
                .json(&msg)
                .send()
        };
        assert_eq!(
            ask("00000000x", json!({"type": "list"}))
                .await
                .unwrap()
                .status(),
            401
        );
        let text = ask(&info.code, json!({"type": "list"}))
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(text.contains("a.zip") && !text.contains("secret"), "{text}");
        for bad in ["/etc/passwd.torrent", "file:///x", "javascript:1"] {
            let r = ask(&info.code, json!({"type": "add", "url": bad}))
                .await
                .unwrap();
            assert_eq!(r.status(), 400, "{bad}");
        }
        for _ in 0..10 {
            ask("nope", json!({"type": "list"})).await.unwrap();
        }
        assert_eq!(
            ask(&info.code, json!({"type": "list"}))
                .await
                .unwrap()
                .status(),
            429
        );
        core.set_phone(false, false).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            client
                .get(format!("http://127.0.0.1:{port}/"))
                .send()
                .await
                .is_err()
        );
    }
}
