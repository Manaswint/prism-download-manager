//! Signed links that stop working: the browser opens the video's page once more and passes on the
//! new link, and the download goes on with what it already has.
use super::{Core, DownloadItem, ItemKind, ItemPatch, Status, browser_downloads};
use crate::events::CoreEvent;
use prism_engine::EngineError;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// The extension looks every few seconds while it is connected.
const PICKED_UP: Duration = Duration::from_secs(45);
/// Opening the page and waiting for its player takes up to a minute; others may come first.
const ANSWER: Duration = Duration::from_secs(300);
/// New links in a row that brought nothing: then it isn't the link's age.
const TRIES: u32 = 3;

/// Also how a download is recognised that still waits when Prism is opened again.
const ASKING: &str =
    "The download link stopped working. Prism is getting a new one from the web page.";
const NO_BROWSER: &str = "The download link stopped working. Open your browser with Prism's extension on: Prism gets a new link there and goes on by itself.";

pub(crate) struct Ask {
    tries: u32,
    /// What was there when the link failed: more of it since then means that the new one worked.
    downloaded: u64,
    /// Which question this is: a timer of an earlier one says nothing about it.
    since: Instant,
    /// Whether the browser has it.
    told: bool,
    waiting: bool,
}

fn refused(error: &str) -> bool {
    [
        EngineError::LinkExpired,
        EngineError::Http { status: 403 },
        EngineError::Http { status: 410 },
    ]
    .iter()
    .any(|e| e.user_message() == error)
}

/// The page to ask, for a video the browser found on one.
fn page_of(item: &DownloadItem) -> Option<&str> {
    let video = item.media.is_some() || item.category == "video";
    if item.kind != ItemKind::Http || !video || browser_downloads::session_of(item).is_some() {
        return None;
    }
    let page = item
        .media
        .as_ref()
        .and_then(|m| m.page_url.as_deref())
        .or(item.referer.as_deref())?;
    let u = url::Url::parse(page).ok()?;
    // Only a site's address, as some referers are: no video to find there.
    (matches!(u.scheme(), "http" | "https")
        && (u.path() != "/" || u.query().is_some())
        && page != item.url)
        .then_some(page)
}

impl Core {
    /// Whether a download that just failed gets another link; else it has failed for good.
    pub(super) fn asks_for_link(&self, id: &str) -> bool {
        let Some(item) = self.item(id).filter(|i| {
            !i.trashed
                && i.status == Status::Failed
                && i.error.as_deref().is_some_and(refused)
                && page_of(i).is_some()
        }) else {
            return false;
        };
        let tries = {
            let links = self.0.extras.links.lock();
            links
                .get(id)
                .filter(|a| a.downloaded == item.downloaded)
                .map_or(0, |a| a.tries)
        };
        if tries >= TRIES {
            self.0.extras.links.lock().remove(id);
            return false;
        }
        self.ask_for_link(&item, tries + 1);
        true
    }

    fn ask_for_link(&self, item: &DownloadItem, tries: u32) {
        let since = Instant::now();
        let id = item.id.clone();
        self.0.extras.links.lock().insert(
            id.clone(),
            Ask {
                tries,
                downloaded: item.downloaded,
                since,
                told: false,
                waiting: true,
            },
        );
        tracing::info!("the link of {id} stopped working: asking the browser for a new one");
        self.with_item(&id, |i| i.error = Some(ASKING.into()));
        let core = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(PICKED_UP).await;
            let open = |told: bool| {
                let links = core.0.extras.links.lock();
                links
                    .get(&id)
                    .is_some_and(|a| a.waiting && a.since == since && a.told == told)
            };
            if open(false) {
                // Still asked: a browser that opens later gets it all the same.
                core.link_failed(&id, NO_BROWSER);
                return;
            }
            tokio::time::sleep(ANSWER).await;
            if open(true) {
                core.no_new_link(&id);
            }
        });
    }

    fn link_failed(&self, id: &str, why: &str) {
        let item = self.with_item(id, |i| {
            (i.status == Status::Failed).then(|| {
                i.error = Some(why.into());
                i.clone()
            })
        });
        if let Some(item) = item.flatten() {
            self.note_outcome(&item);
            self.emit(CoreEvent::Failed(item));
        }
    }

    fn no_new_link(&self, id: &str) {
        self.0.extras.links.lock().remove(id);
        self.link_failed(id, &EngineError::LinkExpired.user_message());
    }

    /// For the extension: the pages it should get a new link from. Each is told once.
    pub(super) fn links_wanted(&self) -> Vec<Value> {
        let ids: Vec<String> = {
            let links = self.0.extras.links.lock();
            links
                .iter()
                .filter(|(_, a)| a.waiting && !a.told)
                .map(|(id, _)| id.clone())
                .collect()
        };
        ids.into_iter()
            .filter_map(|id| {
                let item = self
                    .item(&id)
                    .filter(|i| !i.trashed && i.status == Status::Failed);
                let mut links = self.0.extras.links.lock();
                // Deleted, or started by hand meanwhile.
                let Some(item) = item else {
                    links.remove(&id);
                    return None;
                };
                links.get_mut(&id)?.told = true;
                drop(links);
                if item.error.as_deref() == Some(NO_BROWSER) {
                    self.ask_again(&item);
                }
                Some(json!({
                    "id": id, "page": page_of(&item)?, "url": item.url, "size": item.size,
                    "quality": item.media.as_ref().and_then(|m| m.quality.clone()),
                }))
            })
            .collect()
    }

    /// The browser is back: it has the question now.
    fn ask_again(&self, item: &DownloadItem) {
        let tries = {
            let links = self.0.extras.links.lock();
            links.get(&item.id).map_or(1, |a| a.tries)
        };
        self.ask_for_link(item, tries);
        if let Some(a) = self.0.extras.links.lock().get_mut(&item.id) {
            a.told = true;
        }
    }

    /// The new link, or that the page gave none.
    pub(super) fn new_link(&self, msg: &Value) -> Value {
        let s = |key: &str| {
            msg.get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
        };
        let gone = json!({"ok": false, "error": {"code": "browser_media", "message": "Prism doesn't wait for this link"}});
        let Some(id) = s("downloadId") else {
            return gone;
        };
        {
            let mut links = self.0.extras.links.lock();
            match links.get_mut(id) {
                Some(a) if a.waiting && a.told => a.waiting = false,
                _ => return gone,
            }
        }
        if self
            .item(id)
            .is_none_or(|i| i.trashed || i.status != Status::Failed)
        {
            return gone;
        }
        let url = s("url")
            .filter(|u| url::Url::parse(u).is_ok_and(|u| matches!(u.scheme(), "http" | "https")));
        let Some(url) = url else {
            self.no_new_link(id);
            return json!({"ok": true});
        };
        let patch = ItemPatch {
            url: Some(url.into()),
            ..Default::default()
        };
        if let Err(e) = self.update_item(id, patch) {
            tracing::warn!("new link for {id}: {e:#}");
            self.no_new_link(id);
            return gone;
        }
        self.with_item(id, |i| {
            i.error = None;
            if let Some(r) = i.request.as_mut().and_then(Value::as_object_mut) {
                r.insert("cookies".into(), json!(s("cookies")));
                if let Some(ua) = s("userAgent") {
                    r.insert("user_agent".into(), json!(ua));
                }
            }
        });
        tracing::info!("{id} goes on with a new link");
        self.start_items(&[id.to_string()]);
        json!({"ok": true})
    }

    /// Prism was closed while it waited for one.
    pub(super) fn ask_for_links_again(&self) {
        let waiting: Vec<DownloadItem> = {
            let st = self.0.state.lock();
            st.items
                .values()
                .filter(|i| {
                    !i.trashed
                        && i.status == Status::Failed
                        && matches!(i.error.as_deref(), Some(ASKING | NO_BROWSER))
                })
                .cloned()
                .collect()
        };
        for item in waiting {
            self.ask_for_link(&item, 1);
        }
    }
}
