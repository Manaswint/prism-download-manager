//! A better copy of a finished video: the new one takes the old one's name and place once it is
//! whole and really is better.
use super::control::pick_choice;
use super::extras::page_key;
use super::{Core, DownloadItem, NewItem, StartMode, VideoDecision};
use crate::events::CoreEvent;
use crate::model::{ItemKind, Status};
use anyhow::{Context, Result, anyhow, ensure};
use serde::Serialize;
use std::path::Path;
use std::time::{Duration, Instant};

/// The next download from this page replaces that item.
pub(crate) struct Awaited {
    page: String,
    old: String,
    since: Instant,
}

const WAITS: Duration = Duration::from_secs(24 * 3600);

/// What "Get a better copy" did.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BetterCopy {
    /// It downloads.
    Started { quality: String },
    /// The better quality is picked on its page.
    PickOnPage { page: String },
}

impl Core {
    pub async fn better_copy(&self, id: &str) -> Result<BetterCopy> {
        let _rt = crate::rt::enter();
        let item = self.item(id).ok_or_else(|| anyhow!("unknown item"))?;
        ensure!(
            item.status == Status::Completed && item.path().is_file(),
            "The video isn't there any more."
        );
        let page = item
            .media
            .as_ref()
            .and_then(|m| m.page_url.clone())
            .or_else(|| item.referer.clone())
            .context("Prism doesn't know this video's page.")?;
        let await_it = || {
            let mut all = self.0.extras.upgrades.lock();
            all.retain(|a| a.old != id && a.since.elapsed() < WAITS);
            all.push(Awaited {
                page: page_key(&page),
                old: id.into(),
                since: Instant::now(),
            });
        };
        if item.kind != ItemKind::Video {
            await_it();
            return Ok(BetterCopy::PickOnPage { page });
        }
        let now = self.0.video.media_inspect(&item.path()).await;
        let now = now.map_err(|e| anyhow!("{e}"))?.height.unwrap_or(0);
        let probe = self.probe_video(&page, Default::default()).await?;
        let choices = probe["choices"].as_array().cloned().unwrap_or_default();
        let best = pick_choice(&choices, "best").context("The page has no video now.")?;
        let height = best["height"].as_u64().unwrap_or(0);
        ensure!(
            height > u64::from(now),
            "You already have the best quality the page offers ({now}p)."
        );
        await_it();
        let text = |k: &str| probe[k].as_str().map(String::from);
        self.confirm_video(VideoDecision {
            page_url: page,
            choice: best,
            options: serde_json::json!({}),
            save_dir: Some(item.save_dir.clone()),
            title: text("title"),
            thumbnail: text("thumbnail"),
            duration: probe["duration"].as_f64(),
            mode: StartMode::Now,
            ..Default::default()
        })?;
        Ok(BetterCopy::Started {
            quality: format!("{height}p"),
        })
    }

    /// Notes on a new download which item it will replace.
    pub(super) fn mark_better_copy(&self, n: &NewItem, request: &mut Option<serde_json::Value>) {
        let page = n.media.as_ref().and_then(|m| m.page_url.as_deref());
        let Some(page) = page.or(n.referer.as_deref()).map(page_key) else {
            return;
        };
        let mut all = self.0.extras.upgrades.lock();
        all.retain(|a| a.since.elapsed() < WAITS);
        let Some(at) = all.iter().position(|a| a.page == page) else {
            return;
        };
        if let Some(r) = request.as_mut().and_then(|r| r.as_object_mut()) {
            r.insert("replaces".into(), all.remove(at).old.into());
        }
    }

    /// Whether `new` has more picture than `old`, or as much of it in a clearly bigger file.
    async fn is_better(&self, new: &Path, old: &Path) -> Result<bool> {
        let look = async |p: &Path| {
            let i = self.0.video.media_inspect(p).await;
            i.map_err(|e| anyhow!("{e}"))
        };
        let (n, o) = (look(new).await?, look(old).await?);
        // A trailer or a cut version isn't a better copy.
        if let (Some(a), Some(b)) = (n.duration, o.duration)
            && a < b * 0.97
        {
            return Ok(false);
        }
        let side = |i: &prism_video::media::MediaInfo| i.short_side().unwrap_or(0);
        Ok(side(&n) > side(&o) || (side(&n) == side(&o) && n.size > o.size + o.size / 10))
    }

    /// A finished download that was to replace another: does it. The item as it is then.
    pub(super) async fn finish_better_copy(&self, item: DownloadItem) -> DownloadItem {
        let replaces = item
            .request
            .as_ref()
            .and_then(|r| r["replaces"].as_str())
            .map(String::from);
        let Some(old) = replaces.and_then(|id| self.item(&id)) else {
            return item;
        };
        let done = self.replace_copy(&item, &old).await;
        self.with_item(&item.id, |i| {
            if let Some(r) = i.request.as_mut().and_then(|r| r.as_object_mut()) {
                r.remove("replaces");
            }
        });
        let body = match done {
            Ok(true) => format!("{} was replaced by a better copy.", old.file_name),
            Ok(false) => format!(
                "The new copy of {} isn't better, so both were kept.",
                old.file_name
            ),
            Err(e) => {
                tracing::warn!("better copy of {}: {e:#}", old.file_name);
                format!(
                    "{} couldn't be replaced, so both copies were kept.",
                    old.file_name
                )
            }
        };
        self.emit(CoreEvent::Notify {
            title: "Better copy".into(),
            body,
        });
        self.item(&item.id).unwrap_or(item)
    }

    async fn replace_copy(&self, new: &DownloadItem, old: &DownloadItem) -> Result<bool> {
        let (from, was) = (new.path(), old.path());
        ensure!(
            old.status == Status::Completed && was.is_file(),
            "the old copy is gone"
        );
        if !self.is_better(&from, &was).await? {
            return Ok(false);
        }
        let ext = from.extension().unwrap_or_default();
        let to = was.with_extension(ext);
        ensure!(to == was || !to.exists(), "another file has the name");
        // Aside first: whatever fails, one whole copy keeps its place.
        let aside = was.with_file_name(format!(".prism-old-{}", old.id));
        std::fs::rename(&was, &aside)?;
        if let Err(e) = super::move_file(&from, &to) {
            std::fs::rename(&aside, &was)?;
            return Err(e.into());
        }
        self.with_item(&new.id, |i| {
            i.save_dir = old.save_dir.clone();
            i.file_name = to
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            i.category = old.category.clone();
            i.pinned |= old.pinned;
            for t in &old.tags {
                if !i.tags.contains(t) {
                    i.tags.push(t.clone());
                }
            }
        });
        std::fs::remove_file(&aside)?;
        self.delete_items(std::slice::from_ref(&old.id), false, true)
            .await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::super::CoreOptions;
    use super::*;
    use crate::model::MediaInfo;

    #[tokio::test]
    async fn a_better_copy_takes_the_old_ones_place() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::start(CoreOptions {
            data_dir: dir.path().join("data"),
            ipc: false,
            clipboard: false,
        })
        .await
        .unwrap();
        if !core.0.video.ffmpeg_ready() {
            eprintln!("skipped: no FFmpeg");
            return;
        }
        let dl = dir.path().join("dl");
        core.update_settings(&serde_json::json!({"downloads": {
            "defaultDir": dl, "useCategoryFolders": false}}))
            .unwrap();
        std::fs::create_dir_all(&dl).unwrap();
        let film = |name: &str, size: &str| {
            let ok = std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-f", "lavfi", "-i"])
                .arg(format!("testsrc2=s={size}:r=10:d=3"))
                .args(["-c:v", "mpeg4"])
                .arg(dl.join(name))
                .status()
                .unwrap();
            assert!(ok.success());
        };
        let add = |name: &str| {
            let item = core
                .add_items(
                    vec![NewItem {
                        url: format!("https://cdn.test/{name}"),
                        file_name: Some(name.into()),
                        media: Some(MediaInfo {
                            page_url: Some("https://site.test/film".into()),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    StartMode::Later,
                )
                .unwrap()
                .remove(0);
            core.with_item(&item.id, |i| i.status = Status::Completed);
            core.item(&item.id).unwrap()
        };
        film("My film.mp4", "320x180");
        film("small.mp4", "160x90");
        film("big.mp4", "640x360");
        let old = add("My film.mp4");
        core.set_tags(std::slice::from_ref(&old.id), vec!["Keep".into()]);
        let want = BetterCopy::PickOnPage {
            page: "https://site.test/film".into(),
        };
        assert_eq!(core.better_copy(&old.id).await.unwrap(), want);
        let worse = core.finish_better_copy(add("small.mp4")).await;
        assert_eq!(worse.file_name, "small.mp4");
        assert!(core.item(&old.id).is_some() && worse.path().is_file());
        core.better_copy(&old.id).await.unwrap();
        let new = core.finish_better_copy(add("big.mp4")).await;
        assert_eq!(
            (new.file_name.as_str(), &new.tags[..]),
            ("My film.mp4", &["Keep".to_string()][..])
        );
        assert!(core.item(&old.id).is_none() && !dl.join("big.mp4").exists());
        assert_eq!(std::fs::read_dir(&dl).unwrap().count(), 2);
        let now = core
            .0
            .video
            .media_inspect(&dl.join("My film.mp4"))
            .await
            .unwrap();
        assert_eq!(now.height, Some(360));
    }
}
