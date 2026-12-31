//! Downloads whose bytes come from the browser (`prism_engine::browser_media`): pausing and going
//! on from either side. Prism keeps the partial file, the extension keeps how to get the rest.
use super::{
    CaptureSource, Core, DownloadItem, ItemKind, MediaInfo, NewItem, StartMode, Status, jobs,
};
use crate::settings::ConflictAction;
use prism_engine::{VariantSelection, browser_fetch as fetch, browser_media as bridge};
use serde_json::{Value, json};
use std::time::Duration;

/// Without a block for this long the download counts as paused. The extension's own retries, and
/// opening the page for a fresh link, take less.
const QUIET: Duration = Duration::from_secs(150);
/// The extension looks every few seconds, or every minute while Prism didn't answer.
const ANSWER: Duration = Duration::from_secs(90);

const NO_BROWSER: &str = "The browser hasn't continued this download. Open it with Prism's extension on, or start the download again on its page.";

/// The browser's session for a stream it fetches piece by piece.
pub(super) fn stream_session(item: &DownloadItem) -> Option<&str> {
    item.request.as_ref()?.get("viaBrowser")?.as_str()
}

/// The browser's session, for a download whose bytes come from it.
pub(super) fn session_of(item: &DownloadItem) -> Option<&str> {
    bridge::session_of(&item.url).or_else(|| stream_session(item))
}

impl Core {
    /// A stream that only the browser can open: Prism reads its playlists and puts it together,
    /// the browser makes the requests.
    pub(super) fn browser_stream(&self, msg: &Value) -> Value {
        let s = |key: &str| {
            msg.get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
        };
        let refuse = |message: &str| json!({"ok": false, "error": {"code": "browser_media", "message": message}});
        let (Some(url), Some(page)) = (s("url"), s("pageUrl")) else {
            return refuse("No stream given");
        };
        if !url.starts_with("https://") || self.excluded_site(&[Some(page), Some(url)]) {
            return refuse("This stream can't be downloaded through the browser");
        }
        let kind = match s("kind") {
            Some("hls") => ItemKind::Hls,
            Some("dash") => ItemKind::Dash,
            _ => return refuse("Not a stream"),
        };
        let number = |key: &str| msg.get(key).and_then(Value::as_u64);
        let variant = match (number("variantIndex"), number("maxHeight")) {
            (Some(i), _) => Some(VariantSelection::Index(i as usize)),
            (None, Some(h)) if h > 0 => Some(VariantSelection::MaxHeight(h.min(9999) as u32)),
            _ => None,
        };
        let title = s("title").unwrap_or_default();
        let name = format!("{}.mp4", super::sanitize_name(title));
        let session = uuid::Uuid::new_v4().to_string();
        let n = NewItem {
            url: url.into(),
            kind: Some(kind),
            file_name: Some(name.clone()),
            referer: Some(page.into()),
            media: Some(MediaInfo {
                title: Some(title.into()).filter(|t: &String| !t.is_empty()),
                page_url: Some(page.into()),
                quality: s("quality").map(String::from),
                ..Default::default()
            }),
            description: "Browser assist · Keep the browser open while it downloads.".into(),
            open_when_finished: Some(false),
            conflict: Some(ConflictAction::Rename),
            variant,
            via_browser: Some(session.clone()),
            ..Default::default()
        };
        fetch::open(&session);
        let settings = self.settings();
        let unattended = msg.get("unattended").and_then(Value::as_bool) == Some(true);
        let id = if unattended || !settings.general.show_capture_dialog {
            match self.add_items(vec![n], StartMode::Now) {
                Ok(items) => items.first().map(|i| i.id.clone()),
                Err(e) => {
                    fetch::close(&session);
                    return refuse(&e.to_string());
                }
            }
        } else {
            let probe = jobs::ProbeResult {
                final_url: url.into(),
                file_name: name,
                size: None,
                mime: Some("video/mp4".into()),
                resumable: true,
            };
            Some(
                self.capture_probed(n, CaptureSource::Browser, Some(Ok(probe)), None)
                    .id,
            )
        };
        json!({"ok": true, "session": session, "resumable": true, "downloadId": id})
    }

    /// The browser fetches a video once more because its copy doesn't play: that copy goes.
    pub(super) async fn replaces_damaged(&self, msg: &Value) {
        let old = msg
            .get("replaces")
            .and_then(Value::as_str)
            .and_then(|s| self.browser_item(s))
            .filter(|i| i.status == Status::Failed && super::playback::is_damaged(i));
        if let Some(item) = old
            && let Err(e) = self.delete_items(&[item.id], true, true).await
        {
            tracing::warn!("the damaged copy stays: {e:#}");
        }
    }

    /// What the browser should fetch next for a stream, and how the download stands.
    pub(super) fn browser_work(&self, session: &str) -> Value {
        let Some(work) = fetch::work(session, usize::from(jobs::STREAM_REQUESTS)) else {
            return match self.browser_item(session).map(|i| i.status) {
                Some(Status::Completed) => json!({"ok": true, "state": "saved"}),
                Some(_) => json!({"ok": true, "state": "paused"}),
                None => json!({"ok": true, "state": "gone"}),
            };
        };
        // Its dialog is still open.
        let Some(item) = self.browser_item(session) else {
            return json!({"ok": true, "state": "working", "work": work});
        };
        let state = match item.status {
            Status::Completed => "saved",
            Status::Failed => "failed",
            Status::Paused | Status::Idle | Status::Queued => "paused",
            _ => "working",
        };
        if state != "working" {
            fetch::close(session);
        }
        json!({"ok": true, "state": state, "work": work, "downloaded": item.downloaded,
            "size": item.size, "error": item.error})
    }

    /// A piece of a stream from the browser: how the site answered, a block of it, its end.
    pub(super) async fn browser_answers(&self, session: &str, msg: &Value) -> Value {
        let number = |key: &str| msg.get(key).and_then(Value::as_u64);
        let s = |key: &str| msg.get(key).and_then(Value::as_str);
        let Some(n) = number("n") else {
            return json!({"ok": true, "wanted": false});
        };
        let mut wanted = true;
        if let Some(status) = number("status") {
            wanted = fetch::answer(
                session,
                n,
                fetch::Head {
                    status: status.min(999) as u16,
                    url: s("url").unwrap_or_default().into(),
                    content_range: s("contentRange").map(String::from),
                    length: number("length"),
                },
            );
        }
        if let Some(data) = s("data").filter(|_| wanted) {
            wanted = fetch::block(session, n, data).await;
        }
        let error = s("error").map(String::from);
        if error.is_some() || msg.get("end").and_then(Value::as_bool) == Some(true) {
            fetch::end(session, n, error).await;
        }
        json!({"ok": true, "wanted": wanted})
    }

    /// Cancelled in the browser: nobody fetches the rest.
    pub(super) fn drop_stream(&self, session: &str) {
        fetch::close(session);
        if let Some(item) = self
            .browser_item(session)
            .filter(|i| stream_session(i).is_some())
        {
            self.pause_items(&[item.id]);
        }
    }

    pub(super) fn browser_item(&self, session: &str) -> Option<DownloadItem> {
        if session.is_empty() {
            return None;
        }
        let st = self.0.state.lock();
        st.items
            .values()
            .find(|i| session_of(i) == Some(session))
            .cloned()
    }

    /// Started in Prism while no browser sends to it: the browser is asked to go on, and starts
    /// it itself (`browser_resumes`).
    pub(super) fn waits_for_browser(&self, id: &str) -> bool {
        let Some(item) = self.item(id) else {
            return false;
        };
        let Some(session) = session_of(&item).map(String::from) else {
            return false;
        };
        if item.trashed
            || item.status == Status::Completed
            || bridge::alive(&session)
            || fetch::is_open(&session)
        {
            return false;
        }
        bridge::want(&session);
        self.with_item(id, |i| {
            i.status = Status::Paused;
            i.error = None;
        });
        let core = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(ANSWER).await;
            // Still wanted: a browser that opens later goes on with it all the same.
            if bridge::wanted(&session)
                && core.item(&id).is_some_and(|i| i.status == Status::Paused)
            {
                core.with_item(&id, |i| {
                    i.status = Status::Failed;
                    i.error = Some(NO_BROWSER.into());
                });
            }
        });
        true
    }

    /// Paused in the extension, or its connection to the site is gone.
    pub(super) fn browser_paused(&self, session: &str) -> Value {
        let Some(item) = self.browser_item(session) else {
            return json!({"ok": false, "error": {"code": "browser_media", "message": "Not in Prism any more"}});
        };
        self.pause_items(&[item.id]);
        json!({"ok": true})
    }

    /// The browser has the rest of a paused download.
    pub(super) async fn browser_resumes(
        &self,
        session: &str,
        mime: &str,
        size: Option<u64>,
    ) -> Value {
        let gone = json!({"ok": false, "error": {"code": "browser_media", "message": "Prism can't continue this download"}});
        // It may still be writing what it had when it was paused.
        for _ in 0..100 {
            let stopping = !bridge::alive(session)
                && self
                    .browser_item(session)
                    .is_some_and(|i| self.0.state.lock().jobs.contains_key(&i.id));
            if !stopping {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let Some(item) = self.browser_item(session) else {
            return gone;
        };
        if stream_session(&item).is_some() {
            if item.trashed || item.status == Status::Completed {
                return gone;
            }
            bridge::unwant(session);
            fetch::open(session);
            let _rt = crate::rt::enter();
            if let Err(e) = self.start_item(&item.id) {
                tracing::warn!("continue browser stream {}: {e:#}", item.id);
                fetch::close(session);
                return gone;
            }
            return json!({"ok": true});
        }
        if bridge::alive(session) {
            return json!({"ok": true});
        }
        let Some(size) = size.filter(|n| item.size.is_none_or(|have| have == *n)) else {
            return gone;
        };
        if item.trashed || item.status == Status::Completed || !bridge::reopen(session, mime, size)
        {
            return gone;
        }
        let _rt = crate::rt::enter();
        if let Err(e) = self.start_item(&item.id) {
            tracing::warn!("continue browser download {}: {e:#}", item.id);
            bridge::cancel(session);
            return gone;
        }
        json!({"ok": true})
    }

    /// Which of the downloads the extension holds back were started again in Prism.
    pub(super) fn browser_syncs(&self, msg: &Value) -> Value {
        let wanted: Vec<&str> = msg
            .get("sessions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .take(200)
            .filter(|s| bridge::wanted(s) && self.browser_item(s).is_some_and(|i| !i.trashed))
            .collect();
        // Told once: from here on it is the browser's, also when others come first there.
        wanted.iter().for_each(|s| bridge::unwant(s));
        let mut reply = json!({"ok": true, "wanted": wanted});
        // Asked by an extension that knows how to get them.
        if msg.get("links").and_then(Value::as_bool) == Some(true) {
            reply["links"] = json!(self.links_wanted());
        }
        reply
    }

    /// The browser was closed: the download doesn't run, so it isn't shown as running, and holds
    /// neither a place nor the computer awake.
    pub(super) fn pause_silent_browser_downloads(&self) {
        let streams: Vec<String> = {
            let st = self.0.state.lock();
            st.items
                .values()
                .filter(|i| i.status.is_active() && st.jobs.contains_key(&i.id))
                .filter_map(|i| stream_session(i).map(String::from))
                .filter(|s| !fetch::is_open(s))
                .collect()
        };
        for session in streams.into_iter().chain(bridge::silent(QUIET)) {
            if let Some(item) = self.browser_item(&session) {
                tracing::info!("the browser went quiet: {} is paused", item.id);
                self.pause_items(&[item.id]);
                // Should it still be there after all, it goes on.
                bridge::want(&session);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manager::CoreOptions;

    async fn core_in(dir: &std::path::Path) -> Core {
        let core = Core::start(CoreOptions {
            data_dir: dir.join("data"),
            ipc: false,
            clipboard: false,
        })
        .await
        .unwrap();
        core.update_settings(&json!({"general": {"showCaptureDialog": false},
            "downloads": {"defaultDir": dir.join("dl"), "useCategoryFolders": false},
            "video": {"checkPlayback": false}}))
            .unwrap();
        core
    }

    async fn ask(core: &Core, action: &str, sid: &str, more: Value) -> Value {
        let mut m = json!({"type": "browserMedia", "action": action, "session": sid});
        m.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        core.handle_message(m).await
    }

    async fn until(what: &str, mut done: impl AsyncFnMut() -> bool) {
        for _ in 0..500 {
            if done().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never: {what}");
    }

    /// Plays the browser: serves what Prism asks for until the download stops.
    async fn serve(core: &Core, sid: &str, site: impl Fn(&str) -> (u16, String)) -> Value {
        for _ in 0..500 {
            let r = ask(core, "work", sid, json!({})).await;
            for w in r["work"].as_array().into_iter().flatten() {
                let (status, body) = site(w["url"].as_str().unwrap());
                use base64::Engine;
                let data = base64::engine::general_purpose::STANDARD.encode(&body);
                let more = json!({"n": w["n"], "status": status, "url": w["url"], "length": body.len(), "data": data, "end": true});
                ask(core, "answer", sid, more).await;
            }
            if r["state"] != "working" {
                return r;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the stream never ended");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stream_is_fetched_by_the_browser_and_goes_on_after_a_pause() {
        let tmp = tempfile::tempdir().unwrap();
        let core = core_in(tmp.path()).await;
        // Saved as it came: these pieces aren't a real video.
        core.update_settings(&json!({"video": {"ffmpegPath": "/none/ffmpeg"}}))
            .unwrap();
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1920x1080\nhigh.m3u8\n";
        let list = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST\n";
        let site = |broken: bool| {
            move |url: &str| match url.rsplit('/').next().unwrap() {
                "master.m3u8" => (200, master.to_string()),
                "low.m3u8" => (200, list.to_string()),
                "a.ts" => (200, "first".to_string()),
                "b.ts" if broken => (403, String::new()),
                "b.ts" => (200, "second".to_string()),
                other => panic!("asked for {other}"),
            }
        };
        let begun = ask(
            &core,
            "stream",
            "",
            json!({"url": "https://cdn.example.org/v/master.m3u8", "kind": "hls", "maxHeight": 480,
            "pageUrl": "https://example.org/w", "title": "Sample", "unattended": true}),
        )
        .await;
        let sid = begun["session"].as_str().unwrap().to_string();
        let id = begun["downloadId"].as_str().unwrap().to_string();
        let end = serve(&core, &sid, site(true)).await;
        assert_eq!(end["state"], "failed", "{end}");
        // The part that came is kept; the browser goes on with the rest.
        until("stopped", async || core.running_count() == 0).await;
        assert_eq!(ask(&core, "resume", &sid, json!({})).await["ok"], true);
        let again = |url: &str| {
            assert!(!url.ends_with("a.ts"), "fetched twice");
            site(false)(url)
        };
        let end = serve(&core, &sid, again).await;
        assert_eq!(end["state"], "saved", "{end}");
        let item = core.item(&id).unwrap();
        assert!(item.file_name.starts_with("Sample"));
        assert_eq!(session_of(&item), Some(sid.as_str()));
        let refused = json!({"url": "http://cdn.example.org/v.m3u8", "kind": "hls", "pageUrl": "https://example.org/w"});
        assert_eq!(ask(&core, "stream", "", refused).await["ok"], false);
        core.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_browser_download_goes_on_after_a_pause_and_after_prism_was_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let core = core_in(tmp.path()).await;
        let begun = ask(
            &core,
            "begin",
            "",
            json!({"mime": "video/mp4", "size": 9, "pageUrl": "https://example.org/w",
            "title": "Sample", "resumable": true, "unattended": true}),
        )
        .await;
        let sid = begun["session"].as_str().unwrap().to_string();
        let id = begun["downloadId"].as_str().unwrap().to_string();
        let ready = async |core: &Core| ask(core, "ready", &sid, json!({})).await;
        let send = async |core: &Core, offset: u64, data: &str| {
            let r = ask(core, "data", &sid, json!({"offset": offset, "data": data})).await;
            assert_eq!(r["ok"], true, "{r}");
        };
        let status = |core: &Core| core.item(&id).unwrap().status;
        let resume = json!({"mime": "video/mp4", "size": 9});
        until("ready", async || ready(&core).await["ready"] == true).await;
        send(&core, 0, "YWJj").await;
        until("written", async || {
            core.checkpoint().await;
            core.item(&id).unwrap().downloaded == 3
        })
        .await;

        // Paused in the browser: paused in Prism, and no job is left.
        assert_eq!(ask(&core, "pause", &sid, json!({})).await["ok"], true);
        until("paused", async || status(&core) == Status::Paused).await;
        assert_eq!(core.running_count(), 0);
        assert_eq!(
            ask(&core, "result", &sid, json!({})).await["state"],
            "paused"
        );

        // Started again in Prism: the browser is asked to go on.
        let sync = json!({"sessions": [sid, "other"]});
        assert_eq!(
            ask(&core, "sync", "", sync.clone()).await["wanted"],
            json!([])
        );
        core.start_items(std::slice::from_ref(&id));
        assert_eq!(status(&core), Status::Paused);
        assert_eq!(
            ask(&core, "sync", "", sync.clone()).await["wanted"],
            json!([sid])
        );
        assert_eq!(
            ask(
                &core,
                "resume",
                &sid,
                json!({"mime": "video/mp4", "size": 8})
            )
            .await["ok"],
            false
        );
        assert_eq!(ask(&core, "resume", &sid, resume.clone()).await["ok"], true);
        assert_eq!(ask(&core, "sync", "", sync).await["wanted"], json!([]));
        until("ready again", async || ready(&core).await["ready"] == true).await;
        assert_eq!(ready(&core).await["offset"], 3);
        send(&core, 3, "ZGVm").await;
        until("written again", async || {
            core.checkpoint().await;
            core.item(&id).unwrap().downloaded == 6
        })
        .await;

        // Prism quits and is opened again.
        core.shutdown().await;
        bridge::cancel(&sid);
        drop(core);
        let core = core_in(tmp.path()).await;
        assert_eq!(status(&core), Status::Paused);
        assert_eq!(ask(&core, "resume", &sid, resume).await["ok"], true);
        until("ready after restart", async || {
            ready(&core).await["ready"] == true
        })
        .await;
        assert_eq!(ready(&core).await["offset"], 6);
        send(&core, 6, "Z2hp").await;
        let end = ask(&core, "finish", &sid, json!({"offset": 9})).await;
        assert_eq!(end["ok"], true, "{end}");
        until("saved", async || status(&core) == Status::Completed).await;
        assert_eq!(
            std::fs::read(core.item(&id).unwrap().path()).unwrap(),
            b"abcdefghi"
        );
        core.shutdown().await;
    }
}
