//! One-shot, bounded browser media streams. No socket is opened for the reserved URL.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use bytes::Bytes;
use reqwest::ResponseBuilderExt;
use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::mpsc;
use url::Url;

const HOST: &str = "browser-media.invalid";
type Chunk = Option<Bytes>;
struct Session {
    tx: mpsc::Sender<Chunk>,
    rx: Option<mpsc::Receiver<Chunk>>,
    touched: Instant,
    size: Option<u64>,
    offset: u64,
    busy: bool,
    mime: String,
    /// The browser may pause, or close and come back: the stream waits instead of failing.
    resumable: bool,
}
/// How long a stream waits for the browser's next block.
const WAIT: Duration = Duration::from_secs(90);
const RESUMABLE_WAIT: Duration = Duration::from_secs(12 * 3600);

/// Lets go of a session whose request was dropped halfway: that block never arrived.
struct Busy<'a>(&'a str);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        if let Some(s) = SESSIONS.lock().unwrap().get_mut(self.0) {
            s.busy = false;
        }
    }
}
static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(Default::default);
fn sessions() -> std::sync::MutexGuard<'static, HashMap<String, Session>> {
    let mut map = SESSIONS.lock().unwrap();
    map.retain(|_, s| {
        // One that Prism hasn't opened yet waits for a dialog, not for the browser.
        let keep = if s.resumable && s.rx.is_none() {
            RESUMABLE_WAIT
        } else {
            Duration::from_secs(180)
        };
        !s.tx.is_closed() && s.touched.elapsed() < keep
    });
    map
}
/// Reserve an in-memory stream for one confirmed download. A `resumable` one needs a known size:
/// nothing else would tell a finished file from an interrupted one.
pub fn start(mime: &str, size: Option<u64>, resumable: bool) -> Option<String> {
    let mut map = sessions();
    if map.len() >= 16 || size == Some(0) {
        return None;
    }
    let id = uuid::Uuid::new_v4().to_string();
    map.insert(
        id.clone(),
        Session::new(mime, size, resumable && size.is_some()),
    );
    Some(id)
}
impl Session {
    fn new(mime: &str, size: Option<u64>, resumable: bool) -> Self {
        let (tx, rx) = mpsc::channel(3);
        Session {
            tx,
            rx: Some(rx),
            touched: Instant::now(),
            size,
            offset: 0,
            busy: false,
            mime: mime.into(),
            resumable,
        }
    }
}
/// A new stream for a download that was paused: the engine asks for the bytes it lacks.
pub fn reopen(id: &str, mime: &str, size: u64) -> bool {
    let mut map = sessions();
    if map.contains_key(id) {
        return true;
    }
    if map.len() >= 16 || size == 0 {
        return false;
    }
    map.insert(id.into(), Session::new(mime, Some(size), true));
    WANTED.lock().unwrap().remove(id);
    true
}
/// Whether the browser can still send to it.
pub fn alive(id: &str) -> bool {
    sessions().contains_key(id)
}
/// Downloads started again in Prism, which only their browser can go on with.
static WANTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
/// Ask the browser to go on; it looks every few seconds.
pub fn want(id: &str) {
    WANTED.lock().unwrap().insert(id.into());
}
/// Not any more: paused or deleted meanwhile.
pub fn unwant(id: &str) {
    WANTED.lock().unwrap().remove(id);
}
/// Whether the browser is still being asked.
pub fn wanted(id: &str) -> bool {
    WANTED.lock().unwrap().contains(id)
}
/// Running streams that got nothing for `quiet`: the browser was closed or lost its connection.
pub fn silent(quiet: Duration) -> Vec<String> {
    sessions()
        .iter()
        .filter(|(_, s)| s.resumable && s.rx.is_none() && !s.busy && s.touched.elapsed() > quiet)
        .map(|(id, _)| id.clone())
        .collect()
}
/// The URL only identifies the local job. The original signed link stays in the browser.
pub fn address(id: &str, ext: &str) -> String {
    format!("https://{HOST}/{id}/media.{ext}")
}
/// Release a pending transfer or signal unexpected EOF to its reader.
pub fn cancel(id: &str) {
    sessions().remove(id);
}
/// The session an [`address`] belongs to.
pub fn session_of(url: &str) -> Option<&str> {
    url.strip_prefix("https://browser-media.invalid/")?
        .split('/')
        .next()
}
/// Discard a dismissed dialog.
pub fn dismiss(url: &str) {
    if let Some(id) = session_of(url) {
        cancel(id)
    }
}
/// Whether Prism has opened the stream and can take the next block, and where that block starts.
pub fn ready(id: &str) -> Option<(bool, u64)> {
    let map = sessions();
    let s = map.get(id)?;
    Some((s.rx.is_none() && !s.busy, s.offset))
}
/// Accept one ordered block. A missing block is an explicit end marker.
pub async fn push(id: &str, offset: u64, data: Option<&str>) -> Option<()> {
    let chunk = match data {
        Some(s) if !s.is_empty() && s.len() <= 350_000 => {
            Some(Bytes::from(STANDARD.decode(s).ok()?))
        }
        Some(_) => return None,
        None => None,
    };
    let end = offset.checked_add(chunk.as_ref().map_or(0, |b| b.len() as u64))?;
    let tx = {
        let mut map = sessions();
        let s = map.get_mut(id)?;
        if s.busy
            || s.rx.is_some()
            || offset != s.offset
            || s.size.is_some_and(|n| end > n)
            || (chunk.is_none() && (end == 0 || s.size.is_some_and(|n| end != n)))
        {
            return None;
        }
        s.busy = true;
        s.tx.clone()
    };
    let busy = Busy(id);
    let sent = tokio::time::timeout(Duration::from_secs(12), tx.send(chunk)).await;
    // Nothing waits from here on, so the block counts exactly once.
    std::mem::forget(busy);
    let mut map = SESSIONS.lock().unwrap();
    if !matches!(sent, Ok(Ok(()))) {
        map.remove(id);
        return None;
    }
    if data.is_none() {
        map.remove(id);
    } else if let Some(s) = map.get_mut(id) {
        s.offset = end;
        s.busy = false;
        s.touched = Instant::now();
    }
    Some(())
}
pub(crate) fn matches(url: &Url) -> bool {
    url.host_str() == Some(HOST)
}
/// `from`: where a request for a range starts. Only a stream that can be paused answers it as one.
pub(crate) fn response(url: &Url, from: Option<u64>) -> Option<reqwest::Response> {
    let id = url.path_segments()?.next()?;
    let (rx, mime, size, wait, from) = {
        let mut map = sessions();
        let s = map.get_mut(id)?;
        let wait = if s.resumable { RESUMABLE_WAIT } else { WAIT };
        let from = from.filter(|_| s.resumable);
        if from.is_some_and(|f| s.size.is_none_or(|n| f >= n)) {
            return None;
        }
        s.touched = Instant::now();
        let rx = s.rx.take()?;
        s.offset = from.unwrap_or(0);
        (rx, s.mime.clone(), s.size, wait, from)
    };
    let stream = futures_util::stream::unfold(Some(rx), move |state| async move {
        let mut rx = state?;
        match tokio::time::timeout(wait, rx.recv()).await {
            Ok(Some(Some(bytes))) => Some((Ok(bytes), Some(rx))),
            Ok(Some(None)) => None,
            _ => Some((
                Err(std::io::Error::other(
                    "Browser transfer interrupted. Select Browser assist again.",
                )),
                None,
            )),
        }
    });
    let mut builder = http::Response::builder()
        .url(url.clone())
        .header("content-type", mime);
    if let Some(n) = size {
        builder = builder.header("content-length", n - from.unwrap_or(0));
        if let Some(from) = from {
            // The id stands for the file: the extension checks that a new link leads to the same.
            builder = builder
                .status(206)
                .header("content-range", format!("bytes {from}-{}/{n}", n - 1))
                .header("etag", format!("\"{id}\""));
        }
    }
    Some(
        builder
            .body(reqwest::Body::wrap_stream(stream))
            .ok()?
            .into(),
    )
}
