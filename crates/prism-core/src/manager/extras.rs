//! Settings › Extras: folder rules, tags, the hourly data allowance, easing off while a video in
//! the browser waits for its data, and mending finished videos that don't play.
use super::capture::{NewItem, site_matches, wildcard};
use super::{Core, DownloadItem, ItemKind, Status, jobs, playback};
use crate::events::CoreEvent;
use crate::model::{Progress, now_ms};
use crate::settings::{FolderRule, Settings};
use anyhow::{Result, anyhow, ensure};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const HOUR_MS: i64 = 3_600_000;
const ALLOWANCE_KEY: &str = "dataAllowance";

#[derive(Default)]
pub(crate) struct Extras {
    allowance: Mutex<Allowance>,
    ease: Mutex<Option<Ease>>,
    outcomes: Mutex<Outcomes>,
    pub upgrades: Mutex<Vec<super::upgrade::Awaited>>,
    pub follows: Mutex<super::follow::Follows>,
    /// Downloads whose link stopped working.
    pub links: Mutex<HashMap<String, super::fresh_links::Ask>>,
}

/// What was downloaded in the running hour.
#[derive(Default)]
struct Allowance {
    /// When the hour began (0: nothing downloaded since the last one).
    since: i64,
    used: u64,
    last: HashMap<String, u64>,
    /// Stopped for the allowance: they wait as queued, not paused.
    held: HashSet<String>,
    told: bool,
    saved: u64,
}

struct Ease {
    limit: u64,
    /// The speed before.
    full: u64,
    asked: Instant,
}

/// What ended lately, for the browser's alerts.
#[derive(Default)]
struct Outcomes {
    next: u64,
    list: VecDeque<serde_json::Value>,
}

pub(super) enum Mended {
    /// The file's size now.
    Fixed(u64),
    FetchedAgain,
    No,
}

fn rule_for<'a>(s: &'a Settings, n: &NewItem, name: &str) -> Option<&'a FolderRule> {
    let page = n.media.as_ref().and_then(|m| m.page_url.as_deref());
    let addresses = [page, n.referer.as_deref(), Some(n.url.as_str())];
    s.extras.folder_rules.iter().find(|r| {
        let (site, part) = (r.site.trim(), r.name.trim().to_lowercase());
        let name = name.to_lowercase();
        (!site.is_empty() || !part.is_empty())
            && (site.is_empty() || addresses.iter().flatten().any(|u| site_matches(u, site)))
            && (part.is_empty()
                || if part.contains('*') {
                    wildcard(&part, &name)
                } else {
                    name.contains(&part)
                })
    })
}

/// The folder a rule gives this download.
pub(super) fn ruled_dir(s: &Settings, n: &NewItem, name: &str) -> Option<PathBuf> {
    let folder = rule_for(s, n, name)?.folder.trim();
    let path = PathBuf::from(folder);
    if folder.is_empty() {
        None
    } else if path.is_absolute() {
        Some(path)
    } else {
        Some(
            s.downloads
                .default_dir
                .join(super::sanitize_name(&folder.replace(['/', '\\'], "-"))),
        )
    }
}

pub(super) fn ruled_tags(s: &Settings, n: &NewItem, name: &str) -> Vec<String> {
    clean_tags(rule_for(s, n, name).map(|r| r.tag.clone()))
}

fn clean_tags(tags: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in tags {
        let t: String = t.split_whitespace().collect::<Vec<_>>().join(" ");
        let t: String = t.chars().take(60).collect();
        if !t.is_empty() && !out.iter().any(|o| o.to_lowercase() == t.to_lowercase()) {
            out.push(t);
        }
    }
    out.truncate(20);
    out
}

/// Finder's tags, which Spotlight finds (`tag:name`). The file's other tags stay.
#[cfg(target_os = "macos")]
fn write_finder_tags(path: &Path, tags: &[String], before: &[String]) -> Result<()> {
    const KEY: &str = "com.apple.metadata:_kMDItemUserTags";
    let had: Vec<String> = xattr::get(path, KEY)?
        .and_then(|b| plist::from_bytes(&b).ok())
        .unwrap_or_default();
    let name = |t: &str| t.split('\n').next().unwrap_or_default().to_lowercase();
    let mut all: Vec<String> = had
        .iter()
        .filter(|t| !before.iter().any(|b| b.to_lowercase() == name(t)))
        .cloned()
        .collect();
    for t in tags {
        if !all.iter().any(|a| name(a) == t.to_lowercase()) {
            all.push(format!("{t}\n0"));
        }
    }
    if all == had {
        return Ok(());
    }
    if all.is_empty() {
        xattr::remove(path, KEY)?;
    } else {
        let mut data = Vec::new();
        plist::to_writer_binary(&mut data, &all)?;
        xattr::set(path, KEY, &data)?;
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn write_finder_tags(_: &Path, _: &[String], _: &[String]) -> Result<()> {
    Ok(())
}

/// Parts of a file that hold nothing but zeros: never written, most likely.
fn holes(path: &Path) -> std::io::Result<Vec<(u64, u64)>> {
    use std::io::Read;
    const BLOCK: usize = 64 * 1024;
    let mut f = std::io::BufReader::with_capacity(1 << 20, std::fs::File::open(path)?);
    let mut buf = vec![0u8; BLOCK];
    let (mut out, mut at): (Vec<(u64, u64)>, u64) = (Vec::new(), 0);
    loop {
        let mut n = 0;
        while n < BLOCK {
            match f.read(&mut buf[n..])? {
                0 => break,
                k => n += k,
            }
        }
        if n == 0 {
            return Ok(out);
        }
        let end = at + n as u64;
        if buf[..n].iter().all(|b| *b == 0) {
            match out.last_mut() {
                Some(l) if l.1 == at => l.1 = end,
                _ => out.push((at, end)),
            }
        }
        at = end;
    }
}

impl Core {
    // ----- tags -------------------------------------------------------------------------------

    pub fn set_tags(&self, ids: &[String], tags: Vec<String>) {
        let tags = clean_tags(tags);
        for id in ids {
            let before = self.with_item(id, |i| std::mem::replace(&mut i.tags, tags.clone()));
            if let (Some(before), Some(item)) = (before, self.item(id))
                && item.status == Status::Completed
            {
                self.tag_file(&item, &before);
            }
        }
    }

    pub(super) fn tag_file(&self, item: &DownloadItem, before: &[String]) {
        if item.tags.is_empty() && before.is_empty() {
            return;
        }
        if let Err(e) = write_finder_tags(&item.path(), &item.tags, before) {
            tracing::warn!("tags of {}: {e:#}", item.file_name);
        }
    }

    // ----- data allowance ---------------------------------------------------------------------

    fn allowance_bytes(&self) -> u64 {
        let s = self.0.state.lock();
        s.settings
            .extras
            .data_allowance_mb
            .saturating_mul(1_000_000)
    }

    pub(super) fn load_allowance(&self) {
        let stored = self.0.db.get_setting(ALLOWANCE_KEY).ok().flatten();
        if let Some((since, used)) =
            stored.and_then(|v| serde_json::from_str::<(i64, u64)>(&v).ok())
        {
            let mut a = self.0.extras.allowance.lock();
            (a.since, a.used, a.saved) = (since, used, used);
        }
    }

    /// Adds what the running downloads got since the last time.
    pub(super) fn count_data(&self, progress: &[Progress]) {
        let mut a = self.0.extras.allowance.lock();
        let mut got = 0;
        let last = std::mem::take(&mut a.last);
        for p in progress {
            // New here: what it had before isn't known to be from now.
            got += last
                .get(&p.id)
                .map_or(0, |l| p.downloaded.saturating_sub(*l));
            a.last.insert(p.id.clone(), p.downloaded);
        }
        if got > 0 {
            if a.since == 0 {
                a.since = now_ms();
            }
            a.used += got;
        }
    }

    pub(crate) fn allowance_spent(&self) -> bool {
        let max = self.allowance_bytes();
        let a = self.0.extras.allowance.lock();
        max > 0 && a.used >= max && now_ms() - a.since < HOUR_MS
    }

    /// Used so far, and when the next hour begins.
    pub fn data_used(&self) -> (u64, Option<i64>) {
        let a = self.0.extras.allowance.lock();
        if a.since == 0 || now_ms() - a.since >= HOUR_MS {
            return (0, None);
        }
        (a.used, Some(a.since + HOUR_MS))
    }

    pub(super) fn waits_for_allowance(&self, id: &str) -> bool {
        if !self.allowance_spent()
            || self.item(id).is_none_or(|i| {
                i.trashed || i.status == Status::Completed || i.kind == ItemKind::Received
            })
        {
            return false;
        }
        self.0.extras.allowance.lock().held.insert(id.into());
        self.with_item(id, |i| {
            i.status = Status::Queued;
            i.error = None;
        });
        true
    }

    pub(super) fn no_longer_held(&self, id: &str) {
        self.0.extras.allowance.lock().held.remove(id);
    }

    pub(super) fn is_held(&self, id: &str) -> bool {
        self.0.extras.allowance.lock().held.contains(id)
    }

    /// Every second.
    pub(super) fn extras_tick(&self) {
        self.ease_back();
        let spent = self.allowance_spent();
        let save = {
            let mut a = self.0.extras.allowance.lock();
            if a.since != 0 && now_ms() - a.since >= HOUR_MS {
                (a.since, a.used, a.told) = (0, 0, false);
            }
            if !spent {
                a.held.clear();
                a.told = false;
            }
            // Not on every tick: a second more or less doesn't matter after a crash.
            let changed = a.used.abs_diff(a.saved) > 20_000_000 || (a.used < a.saved);
            changed.then(|| {
                a.saved = a.used;
                (a.since, a.used)
            })
        };
        if let Some(v) = save {
            let _ = self
                .0
                .db
                .set_setting(ALLOWANCE_KEY, &serde_json::json!(v).to_string());
        }
        if !spent {
            return;
        }
        let running: Vec<String> = {
            let st = self.0.state.lock();
            st.jobs
                .keys()
                // One that can't go on later is better finished than fetched twice.
                .filter(|id| {
                    st.items.get(*id).is_some_and(|i| {
                        i.resumable != Some(false) && i.status != Status::Processing
                    })
                })
                .cloned()
                .collect()
        };
        let news: Vec<&String> = {
            let mut a = self.0.extras.allowance.lock();
            running
                .iter()
                .filter(|id| a.held.insert((*id).clone()))
                .collect()
        };
        {
            let st = self.0.state.lock();
            for id in news {
                if let Some(j) = st.jobs.get(id) {
                    j.pause();
                }
            }
        }
        let until = {
            let mut a = self.0.extras.allowance.lock();
            (!std::mem::replace(&mut a.told, true)).then_some(a.since + HOUR_MS)
        };
        if let Some(until) = until {
            let at = chrono::DateTime::from_timestamp_millis(until)
                .map(|d| d.with_timezone(&chrono::Local).format("%H:%M").to_string())
                .unwrap_or_default();
            self.emit(CoreEvent::Notify {
                title: "Data allowance used".into(),
                body: format!("Downloads go on by themselves at {at}."),
            });
        }
    }

    // ----- slowing down for a video in the browser ----------------------------------------------

    /// The speed limit for everything: the user's, or a lower one while a video is being watched.
    pub(super) fn global_rate(&self, s: &Settings) -> u64 {
        let own = if s.downloads.speed_limiter_enabled {
            s.downloads.speed_limit
        } else {
            0
        };
        match self.0.extras.ease.lock().as_ref() {
            Some(e) if own == 0 || e.limit < own => e.limit,
            _ => own,
        }
    }

    fn apply_rate(&self) {
        let rate = self.global_rate(&self.settings());
        self.0.engine.global_limiter().set_rate(rate);
        if let Some(t) = self.0.torrent.get() {
            t.set_limits(rate, rate);
        }
    }

    /// A video in the browser ran out of data. Whether downloads were slowed down for it.
    pub(super) fn ease_off(&self) -> bool {
        const LEAST: u64 = 100_000;
        let speed: u64 = {
            let st = self.0.state.lock();
            if !st.settings.extras.ease_off {
                return false;
            }
            st.jobs
                .iter()
                .filter_map(|(id, j)| Some(j.progress(st.items.get(id)?).speed))
                .sum()
        };
        if speed < LEAST {
            return false;
        }
        {
            let mut ease = self.0.extras.ease.lock();
            match ease.as_mut() {
                // It takes a moment to help: several reports are one stall.
                Some(e) if e.asked.elapsed() < Duration::from_secs(4) => e.asked = Instant::now(),
                Some(e) => {
                    e.limit = (e.limit / 2).max(LEAST);
                    e.asked = Instant::now();
                }
                None => {
                    *ease = Some(Ease {
                        limit: (speed * 2 / 5).max(LEAST),
                        full: speed,
                        asked: Instant::now(),
                    })
                }
            }
        }
        self.apply_rate();
        true
    }

    /// Faster again, step by step, once the video plays without a stop.
    fn ease_back(&self) {
        {
            let mut ease = self.0.extras.ease.lock();
            let Some(e) = ease.as_mut() else { return };
            if e.asked.elapsed() < Duration::from_secs(20) {
                return;
            }
            e.limit += e.limit / 10;
            if e.limit > e.full + e.full / 2 {
                *ease = None;
            }
        }
        self.apply_rate();
    }

    // ----- damaged videos -----------------------------------------------------------------------

    /// A finished video that doesn't play: its missing parts are fetched, or all of it, once.
    pub(super) async fn mend(&self, id: &str, path: &Path) -> Mended {
        if !self.settings().extras.repair_damaged {
            return Mended::No;
        }
        let Some(item) = self.item(id) else {
            return Mended::No;
        };
        // Only the browser can fetch it again, and does (see the extension's queue).
        if super::browser_downloads::session_of(&item).is_some()
            || item
                .request
                .as_ref()
                .is_some_and(|r| r.get("mended").is_some())
        {
            return Mended::No;
        }
        self.with_item(id, |i| {
            i.status = Status::Processing;
            if let Some(r) = i.request.as_mut().and_then(|r| r.as_object_mut()) {
                r.insert("mended".into(), true.into());
            }
        });
        if item.kind == ItemKind::Http {
            match self.fill_gaps(&item, path).await {
                Ok(size) => {
                    if self.check_playback(id, path).await.is_none() {
                        tracing::info!("mended {}", item.file_name);
                        return Mended::Fixed(size);
                    }
                }
                Err(e) => tracing::info!("couldn't mend {}: {e:#}", item.file_name),
            }
        }
        match self.redownload(id) {
            Ok(()) => Mended::FetchedAgain,
            Err(_) => Mended::No,
        }
    }

    /// Fetches what the file lacks: its end, and stretches of nothing but zeros.
    async fn fill_gaps(&self, item: &DownloadItem, path: &Path) -> Result<u64> {
        use std::io::{Read, Seek, SeekFrom, Write};
        const SAMPLE: u64 = 64 * 1024;
        let req = jobs::build_request(item, &self.settings())?;
        let mut remote = self.0.engine.remote_file(&req)?;
        let have = path.metadata()?.len();
        ensure!(have > SAMPLE, "too little of it");
        let scan = path.to_path_buf();
        let mut gaps = tokio::task::spawn_blocking(move || holes(&scan)).await??;
        let outside =
            |a: u64, gaps: &[(u64, u64)]| gaps.iter().all(|g| a + SAMPLE <= g.0 || a >= g.1);
        // The same file still? Compared where there is something.
        let mut same = 0;
        for at in [0, have / 2 / SAMPLE * SAMPLE, (have - 1) / SAMPLE * SAMPLE] {
            if !outside(at, &gaps) {
                continue;
            }
            let len = SAMPLE.min(have - at);
            let there = remote.read(at, len).await?;
            let mut here = vec![0u8; len as usize];
            let mut f = std::fs::File::open(path)?;
            f.seek(SeekFrom::Start(at))?;
            f.read_exact(&mut here)?;
            ensure!(there == here, "the site has another file now");
            same += 1;
        }
        ensure!(same > 0, "nothing to compare");
        let total = remote.size().ok_or_else(|| anyhow!("size unknown"))?;
        ensure!(total >= have, "the site's file is smaller");
        if total > have {
            gaps.push((have, total));
        }
        let missing: u64 = gaps.iter().map(|g| g.1 - g.0).sum();
        ensure!(missing > 0, "nothing is missing");
        // More than half: fetching it all is as good, over several connections.
        ensure!(missing < total / 2, "too much is missing");
        let mut out = std::fs::OpenOptions::new().write(true).open(path)?;
        let limiter = self.0.engine.global_limiter();
        for (a, b) in gaps {
            out.seek(SeekFrom::Start(a))?;
            let mut s = remote.stream(a, b - a);
            while let Some(chunk) = s.chunk().await? {
                limiter.acquire(chunk.len() as u64).await;
                out.write_all(&chunk)?;
            }
        }
        out.sync_all()?;
        self.with_item(&item.id, |i| {
            i.size = Some(total);
            i.downloaded = total;
        });
        Ok(total)
    }

    // ----- the browser's questions ----------------------------------------------------------------

    pub(super) fn note_outcome(&self, item: &DownloadItem) {
        if item.trashed || matches!(item.kind, ItemKind::Received) {
            return;
        }
        let mut o = self.0.extras.outcomes.lock();
        o.next += 1;
        let n = o.next;
        o.list.push_back(serde_json::json!({
            "n": n, "id": item.id, "name": item.file_name,
            "ok": item.status == Status::Completed, "error": item.error,
            // The extension knows about these itself.
            "assist": super::browser_downloads::session_of(item).is_some(),
        }));
        while o.list.len() > 100 {
            o.list.pop_front();
        }
    }

    /// Without `since`: where the list stands now.
    pub(super) fn outcomes_since(&self, since: Option<u64>) -> serde_json::Value {
        let o = self.0.extras.outcomes.lock();
        let list: Vec<_> = match since {
            Some(n) => o
                .list
                .iter()
                .filter(|v| v["n"].as_u64().is_some_and(|k| k > n))
                .cloned()
                .collect(),
            None => Vec::new(),
        };
        serde_json::json!({"ok": true, "last": o.next, "outcomes": list})
    }

    pub(super) fn retry_item(&self, id: &str) -> Result<()> {
        let item = self.item(id).ok_or_else(|| anyhow!("unknown item"))?;
        if playback::is_damaged(&item) {
            return self.redownload(id);
        }
        self.start_items(&[id.to_string()]);
        Ok(())
    }

    /// Which of the pages' videos were saved and are still there.
    pub(super) fn have_pages(&self, msg: &serde_json::Value) -> Vec<bool> {
        let have: HashSet<String> = {
            let st = self.0.state.lock();
            st.items
                .values()
                .filter(|i| i.status == Status::Completed && !i.trashed)
                .filter_map(|i| Some((page_of(i)?, i.path())))
                .collect::<Vec<_>>()
        }
        .into_iter()
        .filter(|(_, path)| path.exists())
        .map(|(page, _)| page)
        .collect();
        msg.get("urls")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .take(300)
            .map(|u| u.as_str().is_some_and(|u| have.contains(&page_key(u))))
            .collect()
    }

    pub(super) fn free_for_videos(&self) -> Option<u64> {
        crate::platform::available_space(&self.resolve_save_dir(&self.settings(), "video"))
    }
}

/// A page's address without what doesn't change the page.
pub(super) fn page_key(url: &str) -> String {
    let Ok(mut u) = url::Url::parse(url) else {
        return url.to_string();
    };
    u.set_fragment(None);
    let keep: Vec<(String, String)> = u
        .query_pairs()
        .filter(|(k, _)| {
            !k.starts_with("utm_") && !matches!(&**k, "t" | "si" | "feature" | "fbclid" | "gclid")
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    u.set_query(None);
    if !keep.is_empty() {
        u.query_pairs_mut().extend_pairs(keep);
    }
    u.as_str()
        .trim_end_matches('/')
        .replacen("http://", "https://", 1)
        .replacen("://www.", "://", 1)
}

/// The page a video was found on.
pub(super) fn page_of(i: &DownloadItem) -> Option<String> {
    i.media
        .as_ref()
        .and_then(|m| m.page_url.as_deref())
        .map(page_key)
}

#[cfg(test)]
mod tests {
    use super::super::{CoreOptions, StartMode};
    use super::*;
    use crate::model::MediaInfo;
    use prism_testserver::{ServerConfig, TestServer};

    fn noise(len: usize) -> Vec<u8> {
        let mut x = 1u64;
        (0..len)
            .map(|_| {
                x = x
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                (x >> 56) as u8 | 1
            })
            .collect()
    }

    async fn core_in(dir: &Path) -> Core {
        let core = Core::start(CoreOptions {
            data_dir: dir.join("data"),
            ipc: false,
            clipboard: false,
        })
        .await
        .unwrap();
        core.update_settings(&serde_json::json!({"downloads": {
            "defaultDir": dir.join("dl"), "useCategoryFolders": false}}))
            .unwrap();
        core
    }

    #[tokio::test]
    async fn rules_pick_the_folder_and_tags_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let core = core_in(dir.path()).await;
        core.update_settings(&serde_json::json!({"extras": {"folderRules": [
            {"site": "films.test", "name": "", "folder": "Films", "tag": "Film"},
            {"site": "", "name": "lecture", "folder": dir.path().join("uni"), "tag": ""}]}}))
            .unwrap();
        let new = |url: &str, page: Option<&str>, name: &str| NewItem {
            url: url.into(),
            file_name: Some(name.into()),
            media: Some(MediaInfo {
                page_url: page.map(String::from),
                ..Default::default()
            }),
            ..Default::default()
        };
        let items = core
            .add_items(
                vec![
                    new(
                        "https://cdn.test/a.mp4",
                        Some("https://www.films.test/x"),
                        "a.mp4",
                    ),
                    new("https://cdn.test/b.mp4", None, "My Lecture 3.mp4"),
                    new("https://cdn.test/c.mp4", None, "c.mp4"),
                ],
                StartMode::Later,
            )
            .unwrap();
        let dl = dir.path().join("dl");
        let dirs: Vec<_> = items.iter().map(|i| i.save_dir.clone()).collect();
        assert_eq!(dirs, [dl.join("Films"), dir.path().join("uni"), dl]);
        assert_eq!(items[0].tags, ["Film"]);
        core.set_tags(
            &[items[2].id.clone()],
            vec![" To  watch ".into(), "to watch".into(), "".into()],
        );
        assert_eq!(
            core.0.db.download(&items[2].id).unwrap().unwrap().tags,
            ["To watch"]
        );
    }

    #[tokio::test]
    async fn the_allowance_holds_downloads_until_the_next_hour() {
        let dir = tempfile::tempdir().unwrap();
        let server = TestServer::start(ServerConfig::default()).await.unwrap();
        let core = core_in(dir.path()).await;
        core.update_settings(&serde_json::json!({"extras": {"dataAllowanceMb": 1}}))
            .unwrap();
        let add = |name: &str| {
            core.add_items(
                vec![NewItem {
                    url: server.url(name),
                    ..Default::default()
                }],
                StartMode::Now,
            )
            .unwrap()[0]
                .id
                .clone()
        };
        let id = add("/file/a.bin?size=6000000&throttle=1500000");
        let status = |id: &str| core.item(id).unwrap().status;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if status(&id) == Status::Queued {
                break;
            }
        }
        assert_eq!(status(&id), Status::Queued);
        let later = add("/file/a.bin?size=6000000&throttle=1500000");
        assert_eq!(status(&later), Status::Queued);
        core.pause_items(std::slice::from_ref(&later));
        assert_eq!(status(&later), Status::Paused);
        // An hour on.
        core.0.extras.allowance.lock().since -= HOUR_MS;
        core.update_settings(&serde_json::json!({"extras": {"dataAllowanceMb": 0}}))
            .unwrap();
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if status(&id) == Status::Completed {
                break;
            }
        }
        assert_eq!(status(&id), Status::Completed);
        assert_eq!(status(&later), Status::Paused);
    }

    #[tokio::test]
    async fn only_the_missing_parts_are_fetched() {
        let dir = tempfile::tempdir().unwrap();
        let server = TestServer::start(ServerConfig::default()).await.unwrap();
        let whole = noise(2_000_000);
        server.put_blob("v.mp4", whole.clone(), "video/mp4");
        let core = core_in(dir.path()).await;
        let item = core
            .add_items(
                vec![NewItem {
                    url: server.url("/blob/v.mp4?ranges=1"),
                    ..Default::default()
                }],
                StartMode::Later,
            )
            .unwrap()
            .remove(0);
        let path = dir.path().join("v.mp4");
        let mut broken = whole[..1_800_000].to_vec();
        broken[655_360..786_432].fill(0);
        std::fs::write(&path, &broken).unwrap();
        assert_eq!(core.fill_gaps(&item, &path).await.unwrap(), 2_000_000);
        assert!(std::fs::read(&path).unwrap() == whole[..]);
        // Another file on the site by now: nothing is mixed.
        std::fs::write(&path, vec![9u8; 1_500_000]).unwrap();
        assert!(core.fill_gaps(&item, &path).await.is_err());
        assert!(std::fs::read(&path).unwrap() == vec![9u8; 1_500_000]);
    }

    #[test]
    fn the_same_page_written_differently() {
        assert_eq!(
            page_key("http://www.site.test/v/1/?utm_source=x&id=2#top"),
            page_key("https://site.test/v/1/?id=2")
        );
        assert_ne!(
            page_key("https://site.test/v?id=1"),
            page_key("https://site.test/v?id=2")
        );
    }
}
