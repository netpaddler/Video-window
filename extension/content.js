(() => {
  if (globalThis.__videoWindow) return;

  const MSG = "video-window:v1";
  const KNOWN_PLAYER = [
    "#movie_player",
    ".html5-video-player",
    ".video-js",
    ".plyr",
    ".jwplayer",
    ".vp-player",
    ".vp-video-wrapper",
    "[data-testid='videoPlayer']",
    "[data-testid='videoComponent']",
    "[data-video-player]",
  ];
  /** @type {Map<string | HTMLVideoElement | HTMLIFrameElement, string | HTMLVideoElement | HTMLIFrameElement>} */
  const tagged = new Map();
  const inlineMemory = new WeakMap();
  let seq = 0;

  const state = blankState();

  function blankState() {
    return {
      active: false,
      target: null,
      video: null,
      kind: null,
      flow: false,
      youtube: false,
      x: false,
      closing: false,
      detachObserver: null,
      srcObserver: null,
      releaseGuards: null,
      style: null,
      htmlStyle: null,
      controls: null,
      controlsTouched: false,
      lifts: [],
      fills: [],
      inner: null,
      backdrop: null,
      placeholder: null,
      moved: false,
      scrollX: 0,
      scrollY: 0,
      observer: null,
      resizeObserver: null,
      onResize: null,
    };
  }

  function report() {
    try {
      if (state.active) return { active: true, candidate: null, href: location.href };
      const videoPick = pickVideo();
      const framePick = pickEmbedFrame();
      const videoScore = videoPick ? videoPick.score : -1;
      const frameScore = framePick ? framePick.score : -1;
      if (videoPick && videoScore >= frameScore) {
        return {
          active: false,
          href: location.href,
          candidate: { id: tag(videoPick.video), score: videoScore, kind: "video" },
        };
      }
      if (framePick) {
        return {
          active: false,
          href: location.href,
          candidate: { id: tag(framePick.iframe), score: frameScore, kind: "iframe" },
        };
      }
      return { active: false, candidate: null, href: location.href };
    } catch (error) {
      return { active: Boolean(state.active), candidate: null, error: String(error) };
    }
  }

  function activate(id) {
    const target = tagged.get(id);
    if (target instanceof HTMLIFrameElement) {
      if (!target.isConnected) return { ok: false, reason: "missing-iframe" };
      if (state.active) {
        if (state.target === target) return { ok: true, already: true };
        deactivate();
      }
      // Cross-origin embeds cannot be scripted with activeTab. Stretching the
      // iframe lets the embed's own player fill the viewport.
      maximize(target, { video: null, kind: "iframe" });
      if (window.parent !== window) {
        window.parent.postMessage({ source: MSG, type: "expand-iframe" }, "*");
      }
      try {
        window.focus();
      } catch {
        /* The embed may keep keyboard focus. The shortcut still exits. */
      }
      return { ok: true, moved: state.moved, kind: "iframe" };
    }
    const video = target;
    if (!(video instanceof HTMLVideoElement) || !video.isConnected) {
      return { ok: false, reason: "missing-video" };
    }
    const player = chooseTarget(video);
    if (state.active) {
      if (state.target === player) return { ok: true, already: true };
      deactivate();
    }
    maximize(player, { video, kind: "video" });
    if (window.parent !== window) {
      window.parent.postMessage({ source: MSG, type: "expand-iframe" }, "*");
    }
    return { ok: true, moved: state.moved, flow: state.flow, targetIsVideo: player === video };
  }

  function deactivate() {
    if (!state.active && !state.target) return { ok: true, was: false };
    state.closing = true;
    const scrollX = state.scrollX;
    const scrollY = state.scrollY;
    const video = state.video;
    const controlsTouched = state.controlsTouched;
    const controls = state.controls;
    const orphaned = Boolean(state.x && state.moved && !state.placeholder?.parentNode?.isConnected);

    state.detachObserver?.disconnect();
    state.srcObserver?.disconnect();
    state.releaseGuards?.();
    state.observer?.disconnect();
    state.resizeObserver?.disconnect();
    if (state.onResize) {
      window.removeEventListener("resize", state.onResize);
      window.visualViewport?.removeEventListener("resize", state.onResize);
      state.onResize = null;
    }

    if (state.inner) restoreStyle(state.inner.el, state.inner.style);
    for (const fill of state.fills) {
      fill.el.classList.remove("vw-fill");
      dropEmptyClass(fill.el);
      restoreStyle(fill.el, fill.style);
    }

    const target = state.target;
    if (target) {
      target.classList.remove("vw-max", "vw-max-box", "vw-max-flow", "vw-max-video");
      dropEmptyClass(target);
      restoreStyle(target, state.style);
      if (orphaned) {
        // The timeline cell was recycled. Putting the node back into a
        // detached tree would leave it off-screen; dropping it avoids a
        // player stuck over the page. X mounts a fresh video if you scroll back.
        target.remove();
      } else if (state.moved && state.placeholder?.parentNode) {
        state.placeholder.parentNode.insertBefore(target, state.placeholder);
      }
    }
    state.placeholder?.remove();

    for (const lift of state.lifts) {
      lift.el.classList.remove("vw-lift");
      dropEmptyClass(lift.el);
      restoreStyle(lift.el, lift.style);
    }

    state.backdrop?.remove();
    document.documentElement.classList.remove("vw-on");
    dropEmptyClass(document.documentElement);
    restoreStyle(document.documentElement, state.htmlStyle);

    if (controlsTouched && video?.isConnected) video.controls = controls;

    const next = blankState();
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, next);

    window.scrollTo(scrollX, scrollY);
    requestAnimationFrame(() => window.scrollTo(scrollX, scrollY));
    return { ok: true, was: true };
  }

  function maximize(target, { video, kind }) {
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const wasPlaying = Boolean(video && !video.paused && !video.ended);
    const youtube = isYouTubePlayer(target);
    const x = isXPlayer(target);
    // YouTube and X lay the picture out with absolute geometry. Flexing those
    // players collapses the video box and leaves a black (or cropped) shell.
    const flow = !youtube && !x && kind === "video" && target !== video && hasInFlowChrome(target, video);

    state.htmlStyle = document.documentElement.getAttribute("style");
    document.documentElement.classList.add("vw-on");
    setImportant(document.documentElement, "overflow", "hidden");
    setImportant(document.documentElement, "scrollbar-width", "none");

    const lifts = liftAncestors(target);
    const style = target.getAttribute("style");
    const fills = kind === "video" && target !== video ? markFillers(target, video, flow) : [];
    const inner = kind === "video" && video && video !== target ? rememberInner(video) : null;

    target.classList.add("vw-max");
    if (target instanceof HTMLVideoElement) target.classList.add("vw-max-video");
    else target.classList.add("vw-max-box");
    if (flow) target.classList.add("vw-max-flow");
    enforceTarget(target, flow);

    let controls = null;
    let controlsTouched = false;
    if (video && kind === "video" && !hasUsableControls(target, video)) {
      controls = video.controls;
      video.controls = true;
      controlsTouched = true;
    }

    const backdrop = document.createElement("div");
    backdrop.className = "vw-backdrop";
    backdrop.setAttribute("data-video-window", "backdrop");
    pinBackdrop(backdrop);
    document.documentElement.appendChild(backdrop);

    state.active = true;
    state.target = target;
    state.video = video;
    state.kind = kind;
    state.flow = flow;
    state.youtube = youtube;
    state.x = x;
    state.style = style;
    state.controls = controls;
    state.controlsTouched = controlsTouched;
    state.lifts = lifts;
    state.fills = fills;
    state.inner = inner;
    state.backdrop = backdrop;
    state.scrollX = scrollX;
    state.scrollY = scrollY;

    reveal(target);
    watch(target);
    // Players such as YouTube measure on resize and then rewrite the video's
    // inline top/width. Re-pin after that write.
    window.dispatchEvent(new Event("resize"));
    requestAnimationFrame(() => reveal(target));
    if (x && video) armXGuards(video, target);
    if (wasPlaying && video.paused) video.play().catch(() => {});
  }

  function isYouTubePlayer(target) {
    return target instanceof Element && Boolean(target.matches?.("#movie_player, .html5-video-player"));
  }

  function isXPlayer(target) {
    return (
      target instanceof Element &&
      Boolean(
        target.matches?.(
          "[data-testid='videoComponent'], [data-testid='videoPlayer'], [data-testid='broadcastPlayer']"
        )
      )
    );
  }

  function armXGuards(video, target) {
    const originalPause = video.pause.bind(video);
    let userGesture = false;
    const onPointer = () => {
      userGesture = true;
      setTimeout(() => {
        userGesture = false;
      }, 600);
    };
    target.addEventListener("pointerdown", onPointer, true);
    const onPause = () => {
      if (!state.active || state.closing || state.video !== video || userGesture) return;
      // Virtualized tweets unmount as you scroll and their cleanup pauses the
      // element. Resume only for that case so the on-screen pause control still works.
      const home = state.placeholder?.parentNode;
      if (state.moved && home && !home.isConnected) video.play().catch(() => {});
    };
    video.addEventListener("pause", onPause, true);
    video.pause = function guardedPause() {
      if (state.active && !state.closing && state.video === video && !userGesture) {
        const home = state.placeholder?.parentNode;
        if (state.moved && home && !home.isConnected) return;
      }
      return originalPause();
    };
    const savedSrc = video.currentSrc || video.getAttribute("src") || video.src;
    state.srcObserver = new MutationObserver(() => {
      if (!state.active || state.closing || !savedSrc) return;
      if (!video.getAttribute("src") && !video.currentSrc) {
        video.setAttribute("src", savedSrc);
        video.play().catch(() => {});
      }
    });
    state.srcObserver.observe(video, { attributes: true, attributeFilter: ["src"] });
    const detachObserver = new MutationObserver(() => {
      if (!state.active || state.closing || state.target !== target) return;
      if (!target.isConnected) {
        document.documentElement.appendChild(target);
        reveal(target);
      }
    });
    detachObserver.observe(document.documentElement, { childList: true, subtree: true });
    state.detachObserver = detachObserver;
    state.releaseGuards = () => {
      video.pause = originalPause;
      video.removeEventListener("pause", onPause, true);
      target.removeEventListener("pointerdown", onPointer, true);
    };
  }

  function reveal(target) {
    if (!state.active || state.target !== target) return;
    // Pull X's player out of the virtualized tweet before a scroll recycles it.
    if (state.x && !state.moved) moveToRoot(target);
    enforceTarget(target, state.flow);
    for (const fill of state.fills) applyFill(fill.el, state.flow);
    if ((state.youtube || state.x) && state.video) pinYouTubeVideo(state.video, target);
    else if (state.inner) styleInnerVideo(state.inner.el, state.flow);
    if (!coversViewport(target)) moveToRoot(target);
    // A fixed player can still paint under the backdrop when an ancestor
    // (ytd-app, a transformed player box) is a lower stacking context.
    if (!state.moved && backdropCovers(target)) moveToRoot(target);
  }

  function moveToRoot(target) {
    // Reparenting an iframe tears down its document and restarts playback.
    if (!target.parentNode || state.moved || target instanceof HTMLIFrameElement) return;
    const placeholder = document.createComment("video-window");
    target.parentNode.insertBefore(placeholder, target);
    document.documentElement.appendChild(target);
    state.placeholder = placeholder;
    state.moved = true;
    enforceTarget(target, state.flow);
    for (const fill of state.fills) applyFill(fill.el, state.flow);
    if ((state.youtube || state.x) && state.video) pinYouTubeVideo(state.video, target);
  }

  function enforceTarget(el, flow) {
    setImportant(el, "position", "fixed");
    setImportant(el, "top", "0px");
    setImportant(el, "right", "0px");
    setImportant(el, "bottom", "0px");
    setImportant(el, "left", "0px");
    // Replaced elements treat width/height auto as their intrinsic size
    // (iframes default to 300x150), so they will not stretch between the
    // viewport edges. Percentage sizes resolve against the fixed viewport.
    const replaced = el instanceof HTMLVideoElement || el instanceof HTMLIFrameElement;
    setImportant(el, "width", replaced ? "100%" : "auto");
    setImportant(el, "height", replaced ? "100%" : "auto");
    setImportant(el, "max-width", "none");
    setImportant(el, "max-height", "none");
    setImportant(el, "min-width", "0px");
    setImportant(el, "min-height", "0px");
    setImportant(el, "margin-top", "0px");
    setImportant(el, "margin-right", "0px");
    setImportant(el, "margin-bottom", "0px");
    setImportant(el, "margin-left", "0px");
    setImportant(el, "padding-top", "0px");
    setImportant(el, "padding-right", "0px");
    setImportant(el, "padding-bottom", "0px");
    setImportant(el, "padding-left", "0px");
    setImportant(el, "border-top-width", "0px");
    setImportant(el, "border-right-width", "0px");
    setImportant(el, "border-bottom-width", "0px");
    setImportant(el, "border-left-width", "0px");
    setImportant(el, "transform", "none");
    setImportant(el, "aspect-ratio", "auto");
    setImportant(el, "z-index", "2147483647");
    setImportant(el, "background-color", "rgb(0, 0, 0)");
    setImportant(el, "opacity", "1");
    setImportant(el, "display", flow ? "flex" : "block");
    if (flow) setImportant(el, "flex-direction", "column");
    if (el instanceof HTMLVideoElement) {
      setImportant(el, "object-fit", "contain");
      setImportant(el, "object-position", "center center");
    }
  }

  function styleInnerVideo(video, flow) {
    const saved = video.getAttribute("style");
    setImportant(video, "object-fit", "contain");
    setImportant(video, "object-position", "center center");
    setImportant(video, "background-color", "rgb(0, 0, 0)");
    setImportant(video, "max-width", "none");
    setImportant(video, "max-height", "none");
    setImportant(video, "min-width", "0px");
    setImportant(video, "min-height", "0px");
    setImportant(video, "margin-top", "0px");
    setImportant(video, "margin-right", "0px");
    setImportant(video, "margin-bottom", "0px");
    setImportant(video, "margin-left", "0px");
    setImportant(video, "width", "100%");
    setImportant(video, "height", "100%");
    if (flow) {
      setImportant(video, "position", "relative");
      setImportant(video, "flex", "1 1 auto");
    } else {
      setImportant(video, "position", "absolute");
      setImportant(video, "top", "0px");
      setImportant(video, "right", "0px");
      setImportant(video, "bottom", "0px");
      setImportant(video, "left", "0px");
    }
    return { el: video, style: saved };
  }

  function rememberInner(video) {
    return { el: video, style: video.getAttribute("style") };
  }

  function markFillers(container, video, flow) {
    const marked = [];
    let node = parentElement(video);
    while (node && node !== container) {
      const saved = node.getAttribute("style");
      node.classList.add("vw-fill");
      applyFill(node, flow);
      marked.push({ el: node, style: saved });
      node = parentElement(node);
    }
    return marked;
  }

  function applyFill(el, flow) {
    if (flow) {
      setImportant(el, "position", "relative");
      setImportant(el, "flex", "1 1 0%");
      setImportant(el, "min-height", "0px");
      setImportant(el, "min-width", "0px");
      setImportant(el, "width", "100%");
      setImportant(el, "display", "flex");
      setImportant(el, "flex-direction", "column");
      return;
    }
    setImportant(el, "position", "absolute");
    setImportant(el, "top", "0px");
    setImportant(el, "right", "0px");
    setImportant(el, "bottom", "0px");
    setImportant(el, "left", "0px");
    setImportant(el, "width", "100%");
    setImportant(el, "height", "100%");
    setImportant(el, "max-width", "none");
    setImportant(el, "max-height", "none");
    setImportant(el, "margin-top", "0px");
    setImportant(el, "margin-right", "0px");
    setImportant(el, "margin-bottom", "0px");
    setImportant(el, "margin-left", "0px");
    setImportant(el, "padding-top", "0px");
    setImportant(el, "padding-right", "0px");
    setImportant(el, "padding-bottom", "0px");
    setImportant(el, "padding-left", "0px");
    setImportant(el, "transform", "none");
    // YouTube's container is overflow:hidden and often height:0 until the
    // player script runs. A hidden overflow plus a collapsed box clips the
    // video completely, which is the black watch page.
    setImportant(el, "overflow", "visible");
  }

  function pinYouTubeVideo(video, player) {
    const rect = player.getBoundingClientRect();
    const width = Math.max(2, Math.round(rect.width));
    const height = Math.max(2, Math.round(rect.height));
    setImportant(video, "position", "absolute");
    setImportant(video, "top", "0px");
    setImportant(video, "left", "0px");
    setImportant(video, "right", "auto");
    setImportant(video, "bottom", "auto");
    setImportant(video, "width", `${width}px`);
    setImportant(video, "height", `${height}px`);
    setImportant(video, "max-width", "none");
    setImportant(video, "max-height", "none");
    setImportant(video, "min-width", "0px");
    setImportant(video, "min-height", "0px");
    setImportant(video, "margin-top", "0px");
    setImportant(video, "margin-right", "0px");
    setImportant(video, "margin-bottom", "0px");
    setImportant(video, "margin-left", "0px");
    setImportant(video, "transform", "none");
    setImportant(video, "object-fit", "contain");
    setImportant(video, "object-position", "center center");
    setImportant(video, "background-color", "rgb(0, 0, 0)");
  }

  function backdropCovers(target) {
    const backdrop = state.backdrop;
    if (!backdrop || !backdrop.isConnected) return false;
    backdrop.style.setProperty("pointer-events", "auto", "important");
    const hit = document.elementFromPoint(Math.floor(window.innerWidth / 2), Math.floor(window.innerHeight / 2));
    backdrop.style.setProperty("pointer-events", "none", "important");
    inlineMemory.get(backdrop)?.set("pointer-events", "none");
    if (!hit || hit === backdrop) return true;
    return !hitBelongsTo(target, hit);
  }

  function hitBelongsTo(target, hit) {
    if (hit === target || target.contains(hit)) return true;
    // elementFromPoint stops at a shadow host, so a player inside an open
    // shadow root looks like a hit on the host.
    let node = target;
    while (node) {
      if (node === hit) return true;
      const root = node.getRootNode?.();
      if (root instanceof ShadowRoot) node = root.host;
      else node = node.parentElement;
    }
    return false;
  }

  function pinBackdrop(el) {
    setImportant(el, "position", "fixed");
    setImportant(el, "top", "0px");
    setImportant(el, "right", "0px");
    setImportant(el, "bottom", "0px");
    setImportant(el, "left", "0px");
    setImportant(el, "z-index", "2147483000");
    setImportant(el, "background-color", "rgb(0, 0, 0)");
    setImportant(el, "pointer-events", "none");
    setImportant(el, "margin-top", "0px");
    setImportant(el, "margin-right", "0px");
    setImportant(el, "margin-bottom", "0px");
    setImportant(el, "margin-left", "0px");
  }

  function liftAncestors(target) {
    const lifted = [];
    let node = parentElement(target);
    while (node && node !== document.documentElement) {
      const saved = node.getAttribute("style");
      node.classList.add("vw-lift");
      for (const [prop, value] of [
        ["transform", "none"],
        ["filter", "none"],
        ["backdrop-filter", "none"],
        ["perspective", "none"],
        ["contain", "none"],
        ["will-change", "auto"],
        ["content-visibility", "visible"],
        ["opacity", "1"],
        ["clip-path", "none"],
        ["mix-blend-mode", "normal"],
        ["isolation", "auto"],
        // Sit the whole ancestor chain above the backdrop. position:relative
        // does not trap position:fixed; transform/contain/filter do, and those
        // are cleared above.
        ["position", "relative"],
        ["z-index", "2147483600"],
      ]) {
        setImportant(node, prop, value);
      }
      lifted.push({ el: node, style: saved });
      node = parentElement(node);
    }
    return lifted;
  }

  function watch(target) {
    let budget = 0;
    let resetPosted = false;
    const apply = () => {
      if (!state.active || state.target !== target) return;
      if (budget > 6) return;
      budget += 1;
      if (!resetPosted) {
        resetPosted = true;
        requestAnimationFrame(() => {
          budget = 0;
          resetPosted = false;
        });
      }
      reveal(target);
    };
    state.onResize = apply;
    window.addEventListener("resize", apply);
    window.visualViewport?.addEventListener("resize", apply);
    state.observer = new MutationObserver(apply);
    state.observer.observe(target, { attributes: true, attributeFilter: ["class", "style"] });
    if (state.video && state.video !== target) {
      state.observer.observe(state.video, { attributes: true, attributeFilter: ["style", "class"] });
    }
    for (const fill of state.fills) {
      state.observer.observe(fill.el, { attributes: true, attributeFilter: ["style", "class"] });
    }
    if (window.ResizeObserver) {
      state.resizeObserver = new ResizeObserver(apply);
      state.resizeObserver.observe(document.documentElement);
    }
  }

  function coversViewport(el) {
    const rect = el.getBoundingClientRect();
    const width = window.innerWidth;
    const height = window.innerHeight;
    return (
      Math.abs(rect.left) <= 4 &&
      Math.abs(rect.top) <= 4 &&
      Math.abs(rect.right - width) <= 4 &&
      Math.abs(rect.bottom - height) <= 4
    );
  }

  function setImportant(el, prop, value) {
    let memory = inlineMemory.get(el);
    if (!memory) {
      memory = new Map();
      inlineMemory.set(el, memory);
    }
    const current = el.style.getPropertyValue(prop);
    const priority = el.style.getPropertyPriority(prop);
    if (priority === "important" && (current === value || current === memory.get(prop))) return;
    el.style.setProperty(prop, value, "important");
    memory.set(prop, el.style.getPropertyValue(prop));
  }

  function restoreStyle(el, style) {
    if (!el) return;
    inlineMemory.delete(el);
    if (style == null) el.removeAttribute("style");
    else el.setAttribute("style", style);
  }

  function dropEmptyClass(el) {
    if (el.getAttribute("class") === "") el.removeAttribute("class");
  }

  function tag(node) {
    const existing = tagged.get(node);
    if (typeof existing === "string") return existing;
    const id = `${node instanceof HTMLIFrameElement ? "frame" : "v"}-${++seq}`;
    tagged.set(node, id);
    tagged.set(id, node);
    return id;
  }

  function pickEmbedFrame() {
    let best = null;
    let bestScore = -1;
    for (const iframe of document.querySelectorAll("iframe")) {
      const score = scoreIframe(iframe);
      if (score > bestScore) {
        best = iframe;
        bestScore = score;
      }
    }
    if (!best || bestScore < 0) return null;
    return { iframe: best, score: bestScore };
  }

  function scoreIframe(iframe) {
    if (!(iframe instanceof HTMLIFrameElement) || !iframe.isConnected) return -1;
    const style = getComputedStyle(iframe);
    if (style.display === "none" || style.visibility === "hidden") return -1;
    const rect = iframe.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth);
    const bottom = Math.min(rect.bottom, window.innerHeight);
    const area = Math.max(0, right - left) * Math.max(0, bottom - top);
    const src = `${iframe.src || ""} ${iframe.getAttribute("title") || ""}`;
    const known = /youtube\.com|youtu\.be|youtube-nocookie|vimeo\.com|dailymotion|twitch\.tv|twitter\.com|x\.com/i.test(src);
    // Generic iframes must be player-sized. Known hosts can be a bit smaller.
    if (area < (known ? 200 * 112 : 400 * 220)) return -1;
    // Below a visible playing <video> (tier 3), above an offscreen one.
    return 2 * 1e15 + area * 1e3 + (known ? 1e12 : 0);
  }

  function pickVideo() {
    let best = null;
    let bestScore = -1;
    for (const video of collectVideos(document)) {
      const score = scoreVideo(video);
      if (score > bestScore) {
        best = video;
        bestScore = score;
      }
    }
    if (!best || bestScore < 0) return null;
    return { video: best, score: bestScore };
  }

  function collectVideos(root) {
    const videos = [];
    const seen = new Set();
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === "VIDEO") videos.push(node);
        if (node.shadowRoot) walk(node.shadowRoot);
      }
      const kids = node.children;
      if (!kids) return;
      for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
    };
    walk(root.documentElement || root);
    return videos;
  }

  function scoreVideo(video) {
    if (!(video instanceof HTMLVideoElement) || !video.isConnected) return -1;
    const style = getComputedStyle(video);
    if (style.display === "none" || style.visibility === "hidden") return -1;
    if (Number.parseFloat(style.opacity) === 0) return -1;

    const rect = video.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth);
    const bottom = Math.min(rect.bottom, window.innerHeight);
    const area = Math.max(0, right - left) * Math.max(0, bottom - top);
    const intrinsic = Math.max(0, video.videoWidth) * Math.max(0, video.videoHeight);
    const playing = !video.paused && !video.ended && video.readyState >= 1;

    if (area < 48 * 48 && intrinsic < 160 * 90) return -1;
    if (!playing && area < 100 * 80 && intrinsic < 160 * 90) return -1;

    // Visible playback outranks a visible paused video, which outranks a
    // playing video that has been scrolled off the page.
    let tier = 0;
    if (playing && area >= 100 * 80) tier = 3;
    else if (area >= 100 * 80) tier = 2;
    else if (playing && intrinsic >= 160 * 120) tier = 1;
    return tier * 1e15 + area * 1e3 + intrinsic;
  }

  function chooseTarget(video) {
    const xRoot = xPlayerRoot(video);
    if (xRoot) return xRoot;
    const known = closestMatching(video, KNOWN_PLAYER);
    // A known player is the right target even when YouTube theater mode has
    // already stretched it across the viewport. Rejecting it as "the whole
    // page" leaves the black player chrome in front of a clipped <video>.
    if (known && known !== document.body && known !== document.documentElement) return known;

    let best = video;
    let node = parentElement(video);
    let depth = 0;
    while (node && node !== document.body && node !== document.documentElement && depth < 8) {
      if (getComputedStyle(node).display === "contents") {
        node = parentElement(node);
        depth += 1;
        continue;
      }
      if (isTightWrapper(node, video) || (looksLikePlayer(node) && !isMostlyPage(node, video))) {
        best = node;
      } else {
        break;
      }
      node = parentElement(node);
      depth += 1;
    }
    return best;
  }

  function xPlayerRoot(video) {
    // videoComponent wraps videoPlayer and the control bar. The inner
    // videoPlayer is only the picture; taking it alone hides X's controls.
    const broadcast = closestMatching(video, ["[data-testid='broadcastPlayer']"]);
    if (broadcast) return broadcast;
    const component = closestMatching(video, ["[data-testid='videoComponent']"]);
    if (component) return component;
    return closestMatching(video, ["[data-testid='videoPlayer']"]);
  }

  function closestMatching(node, selectors) {
    let current = node;
    while (current && current !== document) {
      if (current instanceof Element) {
        for (const selector of selectors) {
          try {
            if (current.matches(selector)) return current;
          } catch {
            /* This browser does not know the selector. */
          }
        }
      }
      current = parentElement(current);
    }
    return null;
  }

  function parentElement(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const parent = node.parentNode;
    if (parent instanceof ShadowRoot) return parent.host;
    return null;
  }

  function isTightWrapper(ancestor, video) {
    const box = ancestor.getBoundingClientRect();
    const media = video.getBoundingClientRect();
    if (media.width < 2 || media.height < 2 || box.width < 2 || box.height < 2) return false;
    const extraW = box.width - media.width;
    const extraH = box.height - media.height;
    return extraW <= 64 && extraH <= 180 && extraW >= -8 && extraH >= -8;
  }

  function isMostlyPage(node, video) {
    const box = node.getBoundingClientRect();
    const media = video.getBoundingClientRect();
    const area = Math.max(0, box.width) * Math.max(0, box.height);
    const mediaArea = Math.max(1, media.width * media.height);
    const page = window.innerWidth * window.innerHeight;
    return page > 0 && area > page * 0.9 && area > mediaArea * 2.2;
  }

  function looksLikePlayer(node) {
    const className = typeof node.className === "string" ? node.className : "";
    return /player|video-container|html5-video/i.test(`${node.id || ""} ${className}`);
  }

  function hasInFlowChrome(container, video) {
    if (!container || !video || container === video) return false;
    for (const child of container.children) {
      if (child === video || child.contains(video)) continue;
      const pos = getComputedStyle(child).position;
      if (pos === "absolute" || pos === "fixed") continue;
      const rect = child.getBoundingClientRect();
      if (rect.width > 8 && rect.height > 8) return true;
    }
    return false;
  }

  function hasUsableControls(container, video) {
    if (video.controls) return true;
    // Only controls inside the player count. Searching from <body> would treat
    // unrelated page buttons as a reason to hide native controls.
    if (!container || container === video) return false;
    const root = container;
    const nodes = root.querySelectorAll("button, input, [role='slider'], [class*='control' i]");
    for (const node of nodes) {
      if (node === video) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width > 8 && rect.height > 8) return true;
    }
    return false;
  }

  function findIframe(sourceWindow) {
    for (const iframe of document.querySelectorAll("iframe")) {
      try {
        if (iframe.contentWindow === sourceWindow) return iframe;
      } catch {
        /* contentWindow stays comparable across origins. */
      }
    }
    return null;
  }

  function broadcastExit(except) {
    const message = { source: MSG, type: "exit" };
    if (window.parent !== window && window.parent !== except) {
      window.parent.postMessage(message, "*");
    }
    for (const iframe of document.querySelectorAll("iframe")) {
      if (iframe.contentWindow && iframe.contentWindow !== except) {
        try {
          iframe.contentWindow.postMessage(message, "*");
        } catch {
          /* Detached frame. */
        }
      }
    }
  }

  function requestExit() {
    if (!state.active) return;
    deactivate();
    broadcastExit(null);
    try {
      chrome.runtime.sendMessage({ type: "vw-escape" });
    } catch {
      /* This frame is already restored if the worker is restarting. */
    }
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.source !== MSG) return;
    if (data.type === "expand-iframe") {
      const iframe = findIframe(event.source);
      if (!iframe) return;
      if (state.active && state.target === iframe) return;
      if (state.active) deactivate();
      maximize(iframe, { video: null, kind: "iframe" });
      if (window.parent !== window) {
        window.parent.postMessage({ source: MSG, type: "expand-iframe" }, "*");
      }
    } else if (data.type === "exit") {
      if (!state.active) return;
      deactivate();
      broadcastExit(event.source);
    }
  });

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.repeat || !state.active) return;
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      requestExit();
    },
    true
  );

  globalThis.__videoWindow = { report, activate, deactivate };
})();
