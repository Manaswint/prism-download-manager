# This build

Prism 1.4.5 with additions, for macOS and Chromium browsers. Version `1.4.5-assist.5`, extension `1.4.18`. It doesn't take the official updates, which don't have these additions.

**In the browser**

- Downloads that only the browser may make go through it, single files and streams (HLS, DASH) alike. Copy-protected video is left alone.
- They show as paused when paused, and survive closing the browser or Prism.
- A link that stops working is replaced: the browser takes a new one from the video's page, in the same quality, and the download goes on where it stopped. While it waits, Prism shows "Getting a new link" and its three steps, not a failure.
- After an extension update, the download button works again in tabs that were already open, without a refresh. When it still gets no answer, its menu says why.
- Alerts for finished and failed downloads, with a button to try again.
- Picked videos come in the quality chosen for one click, where the page offers it. Those already here are marked, and a batch that won't fit on the disk says so first.
- Pictures in the popup's list of videos.
- Downloads slow down while a video in the browser waits for its data.

**In Prism** (Settings › Extras, and each download's menu)

- Follow a channel or playlist.
- Watch a video while it downloads.
- Convert for iPhone and iPad with the Mac's video chip.
- Folder rules and tags. Tags are also visible to Spotlight.
- A data allowance per hour.
- A damaged video is fetched again by itself.
- Get a better copy of a video you have, under the same name.
- Control from a phone in the same home network.

`extension/e2e/real-stream.mjs` tries the browser side with the real app on Linux.
