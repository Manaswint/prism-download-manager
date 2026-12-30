//! Downloads whose bytes come from the browser (`prism_engine::browser_media`): pausing and going
//! on from either side. Prism keeps the partial file, the extension keeps how to get the rest.
use super::{Core, DownloadItem, Status};
use prism_engine::browser_media as bridge;
use serde_json::{Value, json};
use std::time::Duration;

/// Without a block for this long the download counts as paused. The extension's own retries, and
/// opening the page for a fresh link, take less.
const QUIET: Duration = Duration::from_secs(150);
/// The extension looks every few seconds, or every minute while Prism didn't answer.
const ANSWER: Duration = Duration::from_secs(90);

const NO_BROWSER: &str = "The browser hasn't continued this download. Open it with Prism's extension on, or start the download again on its page.";

impl Core {
    pub(super) fn browser_item(&self, session: &str) -> Option<DownloadItem> {
        if session.is_empty() {
            return None;
        }
        let st = self.0.state.lock();
        st.items
            .values()
            .find(|i| bridge::session_of(&i.url) == Some(session))
            .cloned()
    }

    /// Started in Prism while no browser sends to it: the browser is asked to go on, and starts
    /// it itself (`browser_resumes`).
    pub(super) fn waits_for_browser(&self, id: &str) -> bool {
        let Some(item) = self.item(id) else {
            return false;
        };
        let Some(session) = bridge::session_of(&item.url).map(String::from) else {
            return false;
        };
        if item.trashed || item.status == Status::Completed || bridge::alive(&session) {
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
        json!({"ok": true, "wanted": wanted})
    }

    /// The browser was closed: the download doesn't run, so it isn't shown as running, and holds
    /// neither a place nor the computer awake.
    pub(super) fn pause_silent_browser_downloads(&self) {
        for session in bridge::silent(QUIET) {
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
