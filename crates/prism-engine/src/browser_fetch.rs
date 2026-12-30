//! Streams (HLS, DASH) that only the browser can open: Prism works out what to fetch, the browser
//! fetches it with its own session, and hands the bytes over. Each session belongs to one download;
//! the browser asks for its work, so nothing here opens a connection.
use crate::error::EngineError;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use bytes::Bytes;
use reqwest::ResponseBuilderExt;
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};
use url::Url;

/// Without a question for this long the browser is gone (it asks at least every few seconds).
const QUIET: Duration = Duration::from_secs(40);
/// For one answer to begin, and between two blocks of it.
const ANSWER: Duration = Duration::from_secs(120);
/// Base64 of one block.
const MAX_BLOCK: usize = 350_000;

/// One request for the browser.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    /// Its number, for the answer.
    pub n: u64,
    /// What to fetch.
    pub url: String,
    /// First and last byte.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<(u64, u64)>,
    /// The stream's own site: the browser's cookies go along, as they would from the page.
    pub cookies: bool,
}

/// How the site answered.
#[derive(Debug, Clone, Default)]
pub struct Head {
    /// The HTTP status.
    pub status: u16,
    /// After redirects.
    pub url: String,
    /// The `Content-Range` header.
    pub content_range: Option<String>,
    /// How many bytes come, where the site said it.
    pub length: Option<u64>,
}

struct Pending {
    head: Option<oneshot::Sender<Result<Head, String>>>,
    body: Option<mpsc::Sender<Result<Bytes, String>>>,
}

struct Session {
    touched: Instant,
    next: u64,
    queue: VecDeque<Work>,
    pending: HashMap<u64, Pending>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(Default::default);

fn sessions() -> MutexGuard<'static, HashMap<String, Session>> {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The browser is ready to fetch for this download.
pub fn open(id: &str) {
    let mut map = sessions();
    let fresh = Session {
        touched: Instant::now(),
        next: 0,
        queue: VecDeque::new(),
        pending: HashMap::new(),
    };
    map.entry(id.into()).or_insert(fresh).touched = Instant::now();
}

/// Whether the browser still asks for work.
pub fn is_open(id: &str) -> bool {
    sessions()
        .get(id)
        .is_some_and(|s| s.touched.elapsed() < QUIET)
}

/// No more work: what is waited for ends with an error.
pub fn close(id: &str) {
    sessions().remove(id);
}

/// What the browser should fetch next, at most `max`. `None`: not open.
pub fn work(id: &str, max: usize) -> Option<Vec<Work>> {
    let mut map = sessions();
    let s = map.get_mut(id)?;
    s.touched = Instant::now();
    // Not wanted any more: its download was paused, or tries again.
    s.pending.retain(|_, p| {
        p.head.as_ref().is_none_or(|h| !h.is_closed())
            && p.body.as_ref().is_none_or(|b| !b.is_closed())
    });
    let mut out = Vec::new();
    while out.len() < max {
        let Some(w) = s.queue.pop_front() else { break };
        if s.pending.contains_key(&w.n) {
            out.push(w);
        }
    }
    Some(out)
}

/// The answer to `n` begins. False: nobody waits for it.
pub fn answer(id: &str, n: u64, head: Head) -> bool {
    let mut map = sessions();
    let Some(p) = touched(&mut map, id).and_then(|s| s.pending.get_mut(&n)) else {
        return false;
    };
    p.head.take().is_some_and(|h| h.send(Ok(head)).is_ok())
}

/// One block of the answer to `n`, in order. False: nobody waits for it.
pub async fn block(id: &str, n: u64, data: &str) -> bool {
    if data.len() > MAX_BLOCK {
        return false;
    }
    let Ok(bytes) = STANDARD.decode(data) else {
        return false;
    };
    let tx = {
        let mut map = sessions();
        let Some(p) = touched(&mut map, id).and_then(|s| s.pending.get(&n)) else {
            return false;
        };
        match &p.body {
            Some(tx) => tx.clone(),
            None => return false,
        }
    };
    matches!(
        tokio::time::timeout(Duration::from_secs(15), tx.send(Ok(Bytes::from(bytes)))).await,
        Ok(Ok(()))
    )
}

/// The answer to `n` is complete, or broke off.
pub async fn end(id: &str, n: u64, error: Option<String>) {
    let pending = {
        let mut map = sessions();
        touched(&mut map, id).and_then(|s| s.pending.remove(&n))
    };
    let (Some(p), Some(e)) = (pending, error) else {
        return;
    };
    match (p.head, p.body) {
        (Some(head), _) => {
            let _ = head.send(Err(e));
        }
        (None, Some(body)) => {
            let _ = tokio::time::timeout(Duration::from_secs(15), body.send(Err(e))).await;
        }
        _ => {}
    }
}

fn touched<'a>(
    map: &'a mut MutexGuard<'static, HashMap<String, Session>>,
    id: &str,
) -> Option<&'a mut Session> {
    let s = map.get_mut(id)?;
    s.touched = Instant::now();
    Some(s)
}

/// Fetches `url` through the browser; the answer reads like any other.
pub(crate) async fn get(
    id: &str,
    url: &Url,
    range: Option<(u64, u64)>,
    cookies: bool,
) -> Result<reqwest::Response, EngineError> {
    if url.scheme() != "https" {
        return Err(EngineError::Unsupported {
            message: "the browser fetches streams only over https".into(),
        });
    }
    let gone = || EngineError::network("the browser stopped fetching this stream");
    let (head_tx, head_rx) = oneshot::channel();
    let (body_tx, body_rx) = mpsc::channel(4);
    {
        let mut map = sessions();
        let s = map.get_mut(id).ok_or_else(gone)?;
        let n = s.next;
        s.next += 1;
        s.queue.push_back(Work {
            n,
            url: url.to_string(),
            range,
            cookies,
        });
        let pending = Pending {
            head: Some(head_tx),
            body: Some(body_tx),
        };
        s.pending.insert(n, pending);
    }
    let head = match tokio::time::timeout(ANSWER, head_rx).await {
        Ok(Ok(Ok(h))) => h,
        Ok(Ok(Err(e))) => return Err(EngineError::network(e)),
        Ok(Err(_)) => return Err(gone()),
        Err(_) => return Err(EngineError::Timeout),
    };
    let final_url = Url::parse(&head.url).unwrap_or_else(|_| url.clone());
    let stream = futures_util::stream::unfold(Some(body_rx), |state| async move {
        let mut rx = state?;
        match tokio::time::timeout(ANSWER, rx.recv()).await {
            Ok(Some(Ok(bytes))) => Some((Ok(bytes), Some(rx))),
            Ok(Some(Err(e))) => Some((Err(std::io::Error::other(e)), None)),
            Ok(None) => None,
            Err(_) => Some((
                Err(std::io::Error::other("the browser stopped sending")),
                None,
            )),
        }
    });
    // A session that closes ends its answers, too: only their length tells that from the end.
    let mut builder = http::Response::builder().status(head.status).url(final_url);
    if let Some(r) = head.content_range {
        builder = builder.header("content-range", r);
    }
    let checked = check_length(stream, head.length);
    Ok(builder
        .body(reqwest::Body::wrap_stream(checked))
        .map_err(|e| EngineError::network(e.to_string()))?
        .into())
}

/// Fails a body that ends before the length the site gave.
fn check_length(
    stream: impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send + 'static,
    length: Option<u64>,
) -> impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send + 'static {
    use futures_util::StreamExt;
    futures_util::stream::unfold(
        (Box::pin(stream), 0u64, false),
        move |(mut stream, seen, over)| async move {
            if over {
                return None;
            }
            match stream.next().await {
                Some(Ok(b)) => {
                    let seen = seen + b.len() as u64;
                    Some((Ok(b), (stream, seen, false)))
                }
                Some(Err(e)) => Some((Err(e), (stream, seen, true))),
                None if length.is_some_and(|n| seen < n) => Some((
                    Err(std::io::Error::other("the answer ended early")),
                    (stream, seen, true),
                )),
                None => None,
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_browser_answers_a_request_block_by_block() {
        assert!(work("s1", 4).is_none());
        open("s1");
        let url = Url::parse("https://cdn.example.org/a/seg1.ts").unwrap();
        let asked = tokio::spawn({
            let url = url.clone();
            async move { get("s1", &url, Some((10, 15)), false).await }
        });
        let mut w = Vec::new();
        while w.is_empty() {
            tokio::task::yield_now().await;
            w = work("s1", 4).unwrap();
        }
        assert_eq!(
            (w[0].url.as_str(), w[0].range),
            (url.as_str(), Some((10, 15)))
        );
        let head = Head {
            status: 206,
            url: "https://edge.example.org/a/seg1.ts".into(),
            content_range: Some("bytes 10-15/100".into()),
            length: Some(6),
        };
        assert!(answer("s1", w[0].n, head));
        assert!(block("s1", w[0].n, "YWJj").await);
        assert!(block("s1", w[0].n, "ZGVm").await);
        end("s1", w[0].n, None).await;
        let r = asked.await.unwrap().unwrap();
        assert_eq!(r.status(), 206);
        assert_eq!(r.url().host_str(), Some("edge.example.org"));
        assert_eq!(r.bytes().await.unwrap().as_ref(), b"abcdef");
        // Nobody waits any more.
        assert!(!block("s1", w[0].n, "YWJj").await);
        close("s1");
        assert!(!is_open("s1"));
    }

    #[tokio::test]
    async fn an_answer_that_breaks_off_is_an_error() {
        open("s2");
        let url = Url::parse("https://cdn.example.org/a.ts").unwrap();
        let asked = tokio::spawn(async move { get("s2", &url, None, true).await });
        let mut w = Vec::new();
        while w.is_empty() {
            tokio::task::yield_now().await;
            w = work("s2", 4).unwrap();
        }
        let head = Head {
            status: 200,
            url: w[0].url.clone(),
            length: Some(6),
            ..Default::default()
        };
        assert!(answer("s2", w[0].n, head));
        assert!(block("s2", w[0].n, "YWJj").await);
        close("s2");
        assert!(asked.await.unwrap().unwrap().bytes().await.is_err());
        let plain = Url::parse("http://cdn.example.org/a.ts").unwrap();
        assert!(get("s2", &plain, None, false).await.is_err());
    }
}
