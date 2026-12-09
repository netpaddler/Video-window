# Video Window

Theater mode for any site. Video Window makes the HTML5 video you are watching fill the **browser viewport** — the visible tab, not the operating system's fullscreen — and keeps it fitted, with the original aspect ratio, as you resize the window.

The picture is letterboxed or pillarboxed on black. Playback is not reloaded. Press the toolbar button again, press the shortcut, or press Esc, and the page goes back to the way it was.

## Install in Chrome, Edge, or Brave

1. Download `dist-zip/video-window.zip` and unzip it, or clone this repository.
2. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the `video-window` folder (the one that contains `manifest.json`).
   From a clone, that folder is `extension/`. From the zip, it is the unzipped `video-window/` folder.

The toolbar icon toggles theater mode on the current tab. While it is on, the badge reads **ON**.

## Install in Firefox

Firefox 128 or newer:

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Choose `extension/manifest.json` (or `manifest.json` inside the unzipped folder).

Temporary add-ons are removed when Firefox closes. The extension id is `video-window@video-window.addon`.

## Shortcut

| Action | Keys |
| --- | --- |
| Toggle | **Alt+Shift+V** (Mac: **Option+Shift+V**) |
| Exit | **Esc**, or toggle again |

Chrome assigns the suggested shortcut on install when nothing else is using it. If the shortcut does nothing, open `chrome://extensions/shortcuts` (Firefox: `about:addons`, the extension's shortcuts) and set **Toggle Video Window** yourself.

Esc leaves the browser's own fullscreen first. A second Esc leaves Video Window. If focus is inside a cross-origin embed, Esc stays with that embed; the shortcut or the toolbar button still exits.

## What it picks

On the current tab it looks through every frame it can script, including same-origin iframes and open shadow trees:

1. The largest **visible video that is playing**.
2. Otherwise the largest visible video.
3. Otherwise a large embed `<iframe>` (YouTube, Vimeo, Twitch, Dailymotion, X, or any iframe about player-sized).

Tiny tracking pixels are ignored. The player wrapper (YouTube's movie player, a `<div data-video-player>`, a tight container around the video and its controls) is what gets maximized, so site controls stay with the picture when they live in that box. If the site has no usable controls, the video's native controls are turned on for the session and restored afterward.

On X the target is `data-testid="videoComponent"` when that wrapper is present (so the control bar comes with the picture), otherwise `videoPlayer` or `broadcastPlayer`. The player is lifted out of the tweet cell so a virtualized timeline can recycle the post without removing the pinned video. If that cell is gone on exit, the held node is dropped instead of being left over the page. While it is pinned, a pause or `src` clear that comes from that unmount is ignored; a click on X's own controls still pauses. Aspect ratio is forced to `contain` even when the timeline crop uses `cover`.

On YouTube the target is `#movie_player` in both the default player and theater mode. The player script rewrites the `<video>` inline size (and can park it above the box with a negative `top`, which `overflow: hidden` then clips). Video Window keeps the player and `.html5-video-container` filled and puts the video back at the top-left of that box on every resize, with `object-fit: contain`, so the picture stays visible and the YouTube control bar stays on top.

The layout uses `position: fixed` pinned to the viewport and `object-fit: contain`, so resizing the window refits the picture without a reload. Ancestors that would trap `position: fixed` (a CSS `transform`, `filter`, or `contain`) are neutralized for the session and restored on exit. If that still cannot cover the viewport, the player is moved to the top of the document and put back in its original place on exit. Iframes are never moved, because moving one reloads it.

## Permissions

| Permission | Why |
| --- | --- |
| `activeTab` | Read and change only the tab you invoke, and only after you click the toolbar button or press the shortcut. |
| `scripting` | Inject the theater script and stylesheet into that tab. |

There are no host permissions and no remotely hosted code. The extension does not see other tabs.

## Build the zip

```bash
bash scripts/package.sh
```

That writes `dist-zip/video-window.zip`. Unzip it and load the `video-window` folder as an unpacked extension.

Regenerate the icons and the sample clips with:

```bash
python3 scripts/make-icons.py
bash scripts/make-media.sh
```

## Try it locally

`test-page/` is a self-contained fixture:

- `index.html` — a wrapped player with custom controls, a smaller paused video, and a same-origin iframe.
- `embedder.html` — the only video is inside an iframe.
- `cross.html?port=…` — that iframe is served from another origin.
- `shadow.html` — the player is in an open shadow root.
- `trapped.html` — a CSS `transform` on an ancestor.
- `flow.html` — controls sit in normal flow under the video.
- `bare.html` — a video with no controls, so native controls are added while theater mode is on.

Serve the folder (video files need a real HTTP server) and load the extension:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory test-page
```

Open `http://127.0.0.1:8765/index.html` and press Alt+Shift+V.

Automated checks (Chrome, two window sizes, screenshots under `docs/screenshots/`):

```bash
npm install
npm run verify
```

## Screenshots

Taken by `npm run verify` in headless Chrome. The clip is 16:9 blue with a yellow top edge and a green left edge, so bars are easy to see.

![Page before Video Window, 1280×720](docs/screenshots/01-before-1280x720.png)

![Theater mode at 1280×720, picture fills the viewport](docs/screenshots/02-theater-1280x720.png)

![Same session after widening the window: black pillarbox, picture not stretched](docs/screenshots/03-theater-wide.png)

![Same session after making the window tall: black letterbox](docs/screenshots/04-theater-tall.png)

![After Esc, the original page, scroll position, and player chrome are back](docs/screenshots/05-restored-1280x720.png)

An iframe player is expanded to the same viewport, including across origins:

![Iframe theater](docs/screenshots/07-iframe-theater.png)

![Iframe refit after a wide resize](docs/screenshots/08-iframe-wide.png)

![Cross-origin iframe](docs/screenshots/09-cross-origin-theater.png)

![Open shadow DOM player](docs/screenshots/10-shadow-theater.png)

## Known limitations

- **Cross-origin embeds** (a YouTube or Vimeo iframe on someone else's page) cannot be scripted with `activeTab`. Video Window stretches that iframe to the viewport instead, and the embed's own player fills it. Aspect ratio inside the embed is up to that player. Esc does not leave theater mode while keyboard focus is inside the embed; use the shortcut or the toolbar button. Same-origin iframes are scripted directly, including `object-fit: contain`.
- **Closed shadow DOM** and some DRM players (apps that hide the `<video>` or rebuild it when layout changes) cannot be maximized. A normal `<video>`, including one in an open shadow root, works. Netflix-style players are not guaranteed.
- **Sandboxed iframes** that block extension scripts, and pages Chrome will not script (`chrome://`, the Chrome Web Store, the built-in PDF viewer), do nothing. The badge flashes **NO** when nothing playable is found and **!** when the page cannot be scripted.
- This is **not OS fullscreen**. It covers the tab's viewport only. Esc leaves the browser's own fullscreen first.
- A site that recreates its player when styles change can restart that UI. Video Window restyles in place and only reparents a non-iframe element if an ancestor still traps it.
- The default shortcut can be taken by another extension. Rebind it on the shortcuts page.
- The fit uses the fixed viewport edges, so classic scrollbars (Linux) and overlay scrollbars (macOS) both track the window.
