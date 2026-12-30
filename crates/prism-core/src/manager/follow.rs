//! Following a channel or playlist: its new videos are downloaded by themselves.
use super::{Core, StartMode, jobs};
use crate::events::CoreEvent;
use crate::model::now_ms;
use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const KEY: &str = "follows";
const EVERY_MS: i64 = 3_600_000;
/// After a check that failed (no connection, most likely).
const AGAIN_MS: i64 = 600_000;
/// Videos started by one check: a channel can add a lot at once.
const AT_ONCE: usize = 10;
/// One that can't be downloaded (not out yet, members only) is tried this often.
const TRIES: u32 = 12;
const NEWEST: u32 = 60;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Follow {
    pub id: String,
    pub url: String,
    pub title: String,
    /// "best", "audio" or the most lines ("1080").
    pub quality: String,
    pub folder: Option<PathBuf>,
    pub paused: bool,
    pub last_check: i64,
    pub error: Option<String>,
    /// Videos downloaded for it.
    pub added: u32,
    /// Videos known already.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub seen: Vec<String>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub tries: HashMap<String, u32>,
}

#[derive(Default)]
pub(crate) struct Follows {
    list: Vec<Follow>,
    loaded: bool,
    checking: bool,
}

/// A channel's own page lists its tabs, not its videos.
fn videos_page(url: &str) -> Result<(String, bool)> {
    let mut u = url::Url::parse(url.trim()).map_err(|_| anyhow!("That isn't an address."))?;
    ensure!(
        matches!(u.scheme(), "http" | "https"),
        "That isn't a web address."
    );
    let youtube = u
        .host_str()
        .is_some_and(|h| h == "youtube.com" || h.ends_with(".youtube.com"));
    if !youtube {
        return Ok((u.into(), false));
    }
    if u.path() == "/watch"
        && let Some(list) = u
            .query_pairs()
            .find(|(k, _)| k == "list")
            .map(|(_, v)| v.into_owned())
    {
        return Ok((
            format!("https://www.youtube.com/playlist?list={list}"),
            false,
        ));
    }
    let parts: Vec<String> = u
        .path()
        .split('/')
        .filter(|p| !p.is_empty())
        .map(String::from)
        .collect();
    let base = match parts.first().map(String::as_str) {
        Some(p) if p.starts_with('@') => 1,
        Some("channel" | "c" | "user") if parts.len() > 1 => 2,
        _ => return Ok((u.into(), false)),
    };
    let tab = match parts.get(base).map(String::as_str) {
        Some(t @ ("shorts" | "streams" | "videos")) => t,
        _ => "videos",
    };
    u.set_path(&format!("{}/{tab}", parts[..base].join("/")));
    u.set_query(None);
    Ok((u.into(), true))
}

struct Listed {
    title: Option<String>,
    /// As the page lists them: id, address.
    videos: Vec<(String, String)>,
}

impl Core {
    fn with_follows<R>(&self, f: impl FnOnce(&mut Vec<Follow>) -> R) -> R {
        let mut all = self.0.extras.follows.lock();
        if !all.loaded {
            let stored = self.0.db.get_setting(KEY).ok().flatten();
            all.list = stored
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
            all.loaded = true;
        }
        let before = all.list.clone();
        let r = f(&mut all.list);
        if all.list != before
            && let Ok(text) = serde_json::to_string(&all.list)
            && let Err(e) = self.0.db.set_setting(KEY, &text)
        {
            tracing::error!("follows: {e}");
        }
        r
    }

    pub fn follows(&self) -> Vec<Follow> {
        let mut list = self.with_follows(|l| l.clone());
        for f in &mut list {
            f.seen.clear();
            f.tries.clear();
        }
        list
    }

    async fn list_videos(&self, url: &str, newest_first: bool) -> Result<Listed> {
        let ctx = prism_video::RequestContext {
            want_playlist: true,
            first_entries: newest_first.then_some(NEWEST),
            ..Default::default()
        };
        let p = jobs::run_probe_video(self, url, ctx).await?;
        ensure!(
            p["kind"] == "playlist",
            "That is a single video, not a channel or playlist."
        );
        let text = |v: &serde_json::Value| v.as_str().map(String::from);
        let videos = p["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| {
                let url = text(&e["url"])?;
                Some((text(&e["id"]).unwrap_or_else(|| url.clone()), url))
            })
            .collect();
        Ok(Listed {
            title: text(&p["title"]).or_else(|| text(&p["uploader"])),
            videos,
        })
    }

    /// From now on: what it has already isn't downloaded.
    pub async fn follow(
        &self,
        url: &str,
        quality: &str,
        folder: Option<PathBuf>,
    ) -> Result<Follow> {
        let _rt = crate::rt::enter();
        let (url, newest_first) = videos_page(url)?;
        ensure!(
            !self.with_follows(|l| l.iter().any(|f| f.url == url)),
            "You already follow this."
        );
        let found = self
            .list_videos(&url, newest_first)
            .await
            .map_err(|e| anyhow!(super::capture::readable_probe_error(&format!("{e:#}"))))?;
        let f = Follow {
            id: uuid::Uuid::new_v4().to_string(),
            title: found.title.unwrap_or_else(|| url.clone()),
            url,
            quality: quality.into(),
            folder: folder.filter(|f| f.is_absolute()),
            last_check: now_ms(),
            seen: found.videos.into_iter().map(|v| v.0).collect(),
            ..Default::default()
        };
        self.with_follows(|l| l.push(f.clone()));
        Ok(f)
    }

    pub fn unfollow(&self, id: &str) {
        self.with_follows(|l| l.retain(|f| f.id != id));
    }

    pub fn pause_follow(&self, id: &str, paused: bool) {
        self.with_follows(|l| {
            if let Some(f) = l.iter_mut().find(|f| f.id == id) {
                f.paused = paused;
            }
        });
    }

    pub(super) fn spawn_follow_checks(&self) {
        let weak = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                // The window and the list come first.
                tokio::time::sleep(Duration::from_secs(60)).await;
                let Some(inner) = weak.upgrade() else { break };
                Core(inner).check_follows(false).await;
            }
        });
    }

    /// Looks for new videos: where it's time to, or everywhere (`now`). How many were added.
    pub async fn check_follows(&self, now: bool) -> usize {
        if std::mem::replace(&mut self.0.extras.follows.lock().checking, true) {
            return 0;
        }
        let due: Vec<Follow> = self.with_follows(|l| {
            l.iter()
                .filter(|f| {
                    let wait = if f.error.is_some() {
                        AGAIN_MS
                    } else {
                        EVERY_MS
                    };
                    !f.paused && (now || now_ms() - f.last_check >= wait)
                })
                .cloned()
                .collect()
        });
        let mut added = 0;
        for f in due {
            added += self.check_follow(f).await;
        }
        self.0.extras.follows.lock().checking = false;
        added
    }

    async fn check_follow(&self, f: Follow) -> usize {
        let newest_first = videos_page(&f.url).is_ok_and(|v| v.1);
        let listed = self.list_videos(&f.url, newest_first).await;
        let (mut seen, mut tried, mut added, mut error) = (Vec::new(), Vec::new(), 0, None);
        match listed {
            Ok(l) => {
                let new: Vec<_> = l
                    .videos
                    .into_iter()
                    .filter(|v| !f.seen.contains(&v.0))
                    .take(AT_ONCE)
                    .collect();
                // Oldest first.
                for (id, url) in new.into_iter().rev() {
                    let made = self
                        .add_video(url, &f.quality, f.folder.clone(), None, StartMode::Now)
                        .await;
                    match made {
                        Ok(_) => {
                            added += 1;
                            seen.push(id);
                        }
                        Err((_, e)) => {
                            tracing::info!("{}: {e}", f.title);
                            tried.push(id);
                        }
                    }
                }
            }
            Err(e) => {
                error = Some(super::capture::readable_probe_error(&format!("{e:#}")));
            }
        }
        self.with_follows(|l| {
            let Some(f) = l.iter_mut().find(|x| x.id == f.id) else {
                return;
            };
            f.last_check = now_ms();
            f.error = error;
            f.added += added as u32;
            for id in tried {
                let n = f.tries.entry(id.clone()).or_default();
                *n += 1;
                if *n >= TRIES {
                    f.tries.remove(&id);
                    seen.push(id);
                }
            }
            f.tries.retain(|id, _| !seen.contains(id));
            f.seen.extend(seen);
        });
        if added > 0 {
            self.emit(CoreEvent::Notify {
                title: f.title,
                body: if added == 1 {
                    "1 new video is downloading.".into()
                } else {
                    format!("{added} new videos are downloading.")
                },
            });
        }
        added
    }
}

#[cfg(test)]
mod tests {
    use super::videos_page;

    #[test]
    fn a_channel_leads_to_its_videos() {
        for (from, to, newest) in [
            (
                "https://www.youtube.com/@someone",
                "https://www.youtube.com/@someone/videos",
                true,
            ),
            (
                "https://youtube.com/channel/UC1/featured?x=1",
                "https://youtube.com/channel/UC1/videos",
                true,
            ),
            (
                "https://www.youtube.com/@someone/shorts",
                "https://www.youtube.com/@someone/shorts",
                true,
            ),
            (
                "https://www.youtube.com/watch?v=a&list=PL1",
                "https://www.youtube.com/playlist?list=PL1",
                false,
            ),
            (
                "https://vimeo.com/someone",
                "https://vimeo.com/someone",
                false,
            ),
        ] {
            assert_eq!(videos_page(from).unwrap(), (to.to_string(), newest));
        }
        assert!(videos_page("file:///etc/passwd").is_err());
        assert!(videos_page("someone").is_err());
    }
}
