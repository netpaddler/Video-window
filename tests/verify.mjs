/**
 * Loads the unpacked extension in system Chrome, toggles WinMax on the
 * local test pages, resizes the viewport, and checks geometry, aspect ratio,
 * playback, and exact restore.
 */
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(root, "extension");
const testRoot = path.join(root, "test-page");
const shotDir = path.join(root, "docs", "screenshots");
mkdirSync(shotDir, { recursive: true });

const report = { steps: [], shots: [], startedAt: new Date().toISOString() };
const failures = [];

function note(name, detail) {
  report.steps.push({ name, ok: true, detail });
  console.log("OK", name, detail ? JSON.stringify(detail) : "");
}

function fail(name, detail) {
  const error = new Error(`${name}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  error.step = name;
  failures.push({ name, detail: String(error.message) });
  report.steps.push({ name, ok: false, detail: String(error.message) });
  throw error;
}

function assert(cond, name, detail) {
  if (!cond) fail(name, detail);
  note(name, detail);
}

function sample(file, xRatio, yRatio) {
  const out = execFileSync(
    "python3",
    [
      "-c",
      `from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert("RGB")
w, h = im.size
x = min(w - 1, max(0, round(float(sys.argv[2]) * (w - 1))))
y = min(h - 1, max(0, round(float(sys.argv[3]) * (h - 1))))
r, g, b = im.getpixel((x, y))
print(w, h, x, y, r, g, b)
`,
      file,
      String(xRatio),
      String(yRatio),
    ],
    { encoding: "utf8" }
  );
  const [w, h, x, y, r, g, b] = out.trim().split(/\s+/).map(Number);
  return { w, h, x, y, r, g, b };
}

const isBlack = (p) => p.r < 18 && p.g < 18 && p.b < 18;
const isBlue = (p) => p.b > 160 && p.b > p.r + 40 && p.b > p.g + 20 && p.r < 140;
const isGreen = (p) => p.g > 160 && p.g > p.r + 40 && p.g > p.b + 40;
const isYellow = (p) => p.r > 180 && p.g > 180 && p.b < 130;
const isRed = (p) => p.r > 170 && p.g < 110 && p.b < 100;

function aspectMode(width, height) {
  const view = width / height;
  const video = 16 / 9;
  if (view > video + 0.08) return "pillar";
  if (view < video - 0.08) return "letter";
  return "match";
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function startServer(port) {
  const child = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], {
    cwd: testRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return child;
}

async function waitForHttp(url) {
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start for ${url}`);
}

async function resizeTo(page, width, height) {
  if (!page.__vwClient || page.__vwClient.isDetached?.()) {
    page.__vwClient = await page.context().newCDPSession(page);
  }
  const client = page.__vwClient;
  let winW = width;
  let winH = height + 88;
  let size = { w: 0, h: 0 };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { windowId } = await client.send("Browser.getWindowForTarget");
    await client.send("Browser.setWindowBounds", {
      windowId,
      bounds: { width: Math.max(400, winW), height: Math.max(300, winH), windowState: "normal" },
    });
    await page.waitForTimeout(120);
    size = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    if (Math.abs(size.w - width) <= 2 && Math.abs(size.h - height) <= 2) break;
    winW += width - size.w;
    winH += height - size.h;
  }
  if (Math.abs(size.w - width) > 2 || Math.abs(size.h - height) > 2) {
    await client.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.waitForTimeout(120);
    size = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  }
  return { ...size, requested: { width, height }, mode: aspectMode(size.w, size.h) };
}

async function shot(page, name) {
  const file = path.join(shotDir, name);
  await page.screenshot({ path: file });
  report.shots.push(name);
  return file;
}

async function waitForWorker(context) {
  const deadline = Date.now() + 20000;
  let lastUrls = [];
  while (Date.now() < deadline) {
    const workers = context.serviceWorkers();
    lastUrls = workers.map((worker) => worker.url());
    for (const worker of workers) {
      try {
        const ours = await worker.evaluate(() => typeof globalThis.toggleVideoWindow === "function");
        if (ours) return worker;
      } catch {
        /* A component worker can reject evaluation. */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Video Window service worker not found. Workers: ${lastUrls.join(" | ") || "(none)"}`);
}

async function pressToggle(page, worker) {
  const before = await worker.evaluate(() => globalThis.__vwRuns || 0);
  await page.bringToFront();
  // Extension commands are browser accelerators. Page-level CDP key events do
  // not reach them; an X11 key sent to the focused Chrome window does.
  if (process.env.DISPLAY) {
    try {
      execFileSync("xdotool", ["key", "--clearmodifiers", "alt+shift+v"], { timeout: 4000 });
    } catch (error) {
      console.log("xdotool", error.message);
    }
    await page.waitForTimeout(400);
  }
  let runs = await worker.evaluate(() => globalThis.__vwRuns || 0);
  if (runs === before) {
    await page.keyboard.press("Alt+Shift+KeyV");
    await page.waitForTimeout(300);
    runs = await worker.evaluate(() => globalThis.__vwRuns || 0);
  }
  return { fired: runs > before, before, runs, display: process.env.DISPLAY || null };
}

async function enter(page, worker) {
  const toggle = await pressToggle(page, worker);
  if (!toggle.fired) {
    const commands = await worker.evaluate(() => chrome.commands.getAll());
    fail("shortcut-fired", { toggle, commands });
  }
  try {
    await page.waitForFunction(() => document.documentElement.classList.contains("vw-on"), null, {
      timeout: 5000,
    });
  } catch (error) {
    const last = await worker.evaluate(() => globalThis.__vwLast || null).catch(() => null);
    fail("entered-theater", { toggle, last, message: String(error) });
  }
  note("entered-theater", toggle);
}

async function exitWithEsc(page) {
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.documentElement.classList.contains("vw-on"), null, {
    timeout: 4000,
  });
  note("exited-with-esc");
}

async function waitPlaying(page, selector) {
  await page.waitForFunction(
    (sel) => {
      const video = document.querySelector(sel);
      return Boolean(video && video.readyState >= 2 && !video.paused && video.currentTime > 0.05);
    },
    selector,
    { timeout: 10000 }
  );
}

function manifestAllowsOnlyActiveTab() {
  const manifest = JSON.parse(readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));
  const permissions = [...(manifest.permissions || [])].sort();
  assert(
    JSON.stringify(permissions) === JSON.stringify(["activeTab", "scripting"]),
    "minimal-permissions",
    permissions
  );
  assert(!manifest.host_permissions, "no-host-permissions", manifest.host_permissions || null);
  const key = manifest.commands?.["toggle-video-window"]?.suggested_key;
  assert(key?.default === "Alt+Shift+V" && key?.mac === "Alt+Shift+V", "default-shortcut", key);
}

async function measure(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const rect = el.getBoundingClientRect();
    const video = el.tagName === "VIDEO" ? el : el.querySelector("video");
    return {
      id: el.id,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      vw: innerWidth,
      vh: innerHeight,
      fit: video ? getComputedStyle(video).objectFit : null,
      position: getComputedStyle(el).position,
      paused: video ? video.paused : null,
      time: video ? video.currentTime : null,
      src: video ? video.currentSrc : null,
      parentId: el.parentElement?.id || null,
      parentTag: el.parentElement?.tagName || null,
      controls: video ? video.controls : null,
    };
  }, selector);
}

function assertFills(name, box) {
  const slack = 4;
  assert(Math.abs(box.left) <= slack, `${name}-left`, box);
  assert(Math.abs(box.top) <= slack, `${name}-top`, box);
  assert(Math.abs(box.width - box.vw) <= slack, `${name}-width`, box);
  assert(Math.abs(box.height - box.vh) <= slack, `${name}-height`, box);
  assert(box.position === "fixed", `${name}-fixed`, box.position);
}

function assertPixels(name, file, mode) {
  const left = sample(file, 0.012, 0.5);
  const top = sample(file, 0.5, 0.02);
  const center = sample(file, 0.5, 0.45);
  assert(isBlue(center), `${name}-center-blue`, center);
  if (mode === "match") {
    assert(isGreen(left), `${name}-left-green`, left);
    assert(isYellow(top), `${name}-top-yellow`, top);
  } else if (mode === "pillar") {
    assert(isBlack(left), `${name}-left-black`, left);
    assert(isYellow(top), `${name}-top-yellow`, top);
  } else {
    assert(isBlack(top), `${name}-top-black`, top);
    assert(isGreen(left), `${name}-left-green`, left);
  }
  return { left, top, center, mode };
}

async function main() {
  manifestAllowsOnlyActiveTab();
  const port = await freePort();
  const crossPort = await freePort();
  const server = startServer(port);
  const crossServer = startServer(crossPort);
  const userData = mkdtempSync(path.join(tmpdir(), "video-window-chrome-"));
  let context;
  try {
    await waitForHttp(`http://127.0.0.1:${port}/index.html`);
    await waitForHttp(`http://127.0.0.1:${crossPort}/iframe.html`);
    context = await chromium.launchPersistentContext(userData, {
      headless: false,
      viewport: null,
      ignoreDefaultArgs: ["--disable-extensions", "--disable-component-extensions-with-background-pages"],
      args: [
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-component-update",
        "--autoplay-policy=no-user-gesture-required",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--ozone-platform=x11",
        "--window-size=1280,800",
      ],
    });
    const worker = await waitForWorker(context);
    const logs = [];
    worker.on("console", (msg) => logs.push(`sw ${msg.type()}: ${msg.text()}`));
    const extensionId = new URL(worker.url()).host;
    note("extension-loaded", { extensionId });
    const commands = await worker.evaluate(() => chrome.commands.getAll());
    note("commands", commands);
    const shortcut = commands.find((command) => command.name === "toggle-video-window");
    note("shortcut-registered", shortcut);

    const page = context.pages()[0] || (await context.newPage());
    page.on("console", (msg) => logs.push(`page ${msg.type()}: ${msg.text()}`));
    page.on("pageerror", (error) => logs.push(`pageerror ${error.message}`));
    report.logs = logs;

    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "domcontentloaded" });
    await waitPlaying(page, "#main-video");
    const matchSize = await resizeTo(page, 1280, 720);
    note("size-match", matchSize);
    assert(matchSize.mode === "match", "size-match-aspect", matchSize);

    await shot(page, "01-before-1280x720.png");
    const beforeTop = sample(path.join(shotDir, "01-before-1280x720.png"), 0.2, 0.02);
    assert(isRed(beforeTop), "before-header-red", beforeTop);

    await page.evaluate(() => window.scrollTo(0, 140));
    await page.waitForTimeout(50);
    const beforeDom = await page.evaluate(() => {
      const shell = document.getElementById("player-shell");
      const video = document.getElementById("main-video");
      return {
        scrollY: window.scrollY,
        style: shell.getAttribute("style"),
        className: shell.className,
        parentId: shell.parentElement.id,
        nextId: shell.nextElementSibling.id,
        videoStyle: video.getAttribute("style"),
        videoControls: video.controls,
        smallPaused: document.getElementById("small-video").paused,
        htmlClass: document.documentElement.getAttribute("class"),
        trapStyle: null,
      };
    });
    assert(beforeDom.scrollY > 80, "scrolled", beforeDom.scrollY);
    const t0 = await page.evaluate(() => document.querySelector("#main-video").currentTime);

    await page.evaluate(() => {
      window.addEventListener("resize", () => {
        if (!document.documentElement.classList.contains("vw-on")) return;
        const video = document.querySelector("#main-video");
        video.style.setProperty("width", "320px");
        video.style.setProperty("height", "180px");
        video.style.setProperty("object-fit", "fill");
      });
    });

    await enter(page, worker);
    await page.waitForTimeout(300);
    const t1 = await page.evaluate(() => document.querySelector("#main-video").currentTime);
    const live = await measure(page, "#player-shell");
    assertFills("theater", live);
    assert(live.fit === "contain", "object-fit-contain", live.fit);
    assert(!live.paused, "keeps-playing", { t0, t1, paused: live.paused });
    assert(t1 + 0.05 >= t0, "time-did-not-restart", { t0, t1 });
    assert(live.parentId === "main", "stays-in-dom", live);
    const iframeWidth = await page.evaluate(() => document.getElementById("inner-frame").getBoundingClientRect().width);
    assert(iframeWidth < 500, "did-not-pick-iframe", iframeWidth);
    const smallWidth = await page.evaluate(() => document.getElementById("small-video").getBoundingClientRect().width);
    assert(smallWidth < 400, "did-not-pick-small-video", smallWidth);
    const controlsHit = await page.evaluate(() => {
      const hit = document.elementFromPoint(innerWidth / 2, innerHeight - 8);
      return { id: hit?.id || null, className: hit?.className || null, tag: hit?.tagName || null };
    });
    assert(
      controlsHit.id === "custom-controls" || String(controlsHit.className).includes("custom-controls"),
      "custom-controls-hit-test",
      controlsHit
    );
    await shot(page, "02-theater-1280x720.png");
    assertPixels("match", path.join(shotDir, "02-theater-1280x720.png"), "match");

    const wide = await resizeTo(page, 1400, 520);
    note("size-wide", wide);
    assert(wide.mode === "pillar", "wide-is-pillar", wide);
    const wideBox = await measure(page, "#player-shell");
    assertFills("wide", wideBox);
    assert(wideBox.fit === "contain", "wide-object-fit", wideBox.fit);
    const hostileWidth = await page.evaluate(() => document.querySelector("#main-video").getBoundingClientRect().width);
    assert(hostileWidth > wide.w * 0.9, "hostile-resize-did-not-shrink-video", { hostileWidth, viewport: wide.w });
    await shot(page, "03-theater-wide.png");
    assertPixels("wide", path.join(shotDir, "03-theater-wide.png"), "pillar");

    const tall = await resizeTo(page, 720, 960);
    note("size-tall", tall);
    assert(tall.mode === "letter", "tall-is-letter", tall);
    const tallBox = await measure(page, "#player-shell");
    assertFills("tall", tallBox);
    await shot(page, "04-theater-tall.png");
    assertPixels("tall", path.join(shotDir, "04-theater-tall.png"), "letter");

    await resizeTo(page, 1280, 720);
    await exitWithEsc(page);
    await page.waitForTimeout(100);
    const afterDom = await page.evaluate(() => {
      const shell = document.getElementById("player-shell");
      const video = document.getElementById("main-video");
      return {
        scrollY: window.scrollY,
        style: shell.getAttribute("style"),
        className: shell.className,
        parentId: shell.parentElement.id,
        nextId: shell.nextElementSibling.id,
        videoStyle: video.getAttribute("style"),
        videoControls: video.controls,
        smallPaused: document.getElementById("small-video").paused,
        htmlClass: document.documentElement.getAttribute("class"),
        backdrop: document.querySelector("[data-video-window='backdrop']") != null,
        overflow: getComputedStyle(document.documentElement).overflow,
      };
    });
    assert(afterDom.style === beforeDom.style, "style-restored", { before: beforeDom.style, after: afterDom.style });
    assert(afterDom.className === beforeDom.className, "class-restored", { before: beforeDom.className, after: afterDom.className });
    assert(afterDom.parentId === beforeDom.parentId && afterDom.nextId === beforeDom.nextId, "position-restored", afterDom);
    assert(afterDom.videoStyle === beforeDom.videoStyle, "video-style-restored", { before: beforeDom.videoStyle, after: afterDom.videoStyle });
    assert(afterDom.videoControls === beforeDom.videoControls, "controls-flag-restored", afterDom);
    assert(afterDom.smallPaused === true, "small-video-still-paused", afterDom.smallPaused);
    assert(afterDom.backdrop === false, "backdrop-removed", afterDom);
    assert(!String(afterDom.htmlClass || "").includes("vw-on"), "html-class-cleared", afterDom.htmlClass);
    assert(Math.abs(afterDom.scrollY - beforeDom.scrollY) < 30, "scroll-restored", { before: beforeDom.scrollY, after: afterDom.scrollY });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(50);
    await shot(page, "05-restored-1280x720.png");
    const restoredTop = sample(path.join(shotDir, "05-restored-1280x720.png"), 0.2, 0.02);
    assert(isRed(restoredTop), "restored-header-red", restoredTop);

    await page.goto(`http://127.0.0.1:${port}/embedder.html`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1100, 700);
    const embedFrame = page.frames().find((frame) => frame.url().includes("iframe.html"));
    if (!embedFrame) fail("embed-frame-missing", page.frames().map((frame) => frame.url()));
    await embedFrame.waitForFunction(() => {
      const video = document.querySelector("#frame-video");
      return Boolean(video && !video.paused && video.currentTime > 0.05);
    });
    const embedTime = await embedFrame.evaluate(() => document.querySelector("#frame-video").currentTime);
    await shot(page, "06-iframe-before.png");
    await enter(page, worker);
    try {
      await page.waitForFunction(() => {
        const rect = document.getElementById("only-frame").getBoundingClientRect();
        return Math.abs(rect.width - innerWidth) < 5 && Math.abs(rect.height - innerHeight) < 5;
      }, null, { timeout: 3000 });
    } catch (error) {
      const debug = await page.evaluate(() => {
        const frame = document.getElementById("only-frame");
        const rect = frame.getBoundingClientRect();
        const style = getComputedStyle(frame);
        return {
          className: frame.className,
          inline: frame.getAttribute("style"),
          position: style.position,
          width: style.width,
          height: style.height,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          vw: innerWidth,
          vh: innerHeight,
          htmlClass: document.documentElement.className,
          parent: frame.parentElement?.id || frame.parentElement?.tagName,
        };
      });
      const child = await embedFrame.evaluate(() => ({
        on: document.documentElement.classList.contains("vw-on"),
        videoClass: document.querySelector("#frame-video")?.className || null,
        shellClass: document.querySelector("#frame-shell")?.className || null,
      })).catch((childError) => String(childError));
      fail("iframe-did-not-fill", { debug, child, message: String(error) });
    }
    const embedBox = await measure(page, "#only-frame");
    assertFills("iframe-element", embedBox);
    const inner = await embedFrame.evaluate(() => {
      const video = document.querySelector("#frame-video");
      const rect = video.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
        vw: innerWidth,
        vh: innerHeight,
        fit: getComputedStyle(video).objectFit,
        paused: video.paused,
        time: video.currentTime,
        on: document.documentElement.classList.contains("vw-on"),
      };
    });
    assert(inner.on, "iframe-document-active", inner);
    assert(inner.fit === "contain", "iframe-object-fit", inner);
    assert(!inner.paused && inner.time + 0.05 >= embedTime, "iframe-playback", { embedTime, inner });
    assert(Math.abs(inner.width - inner.vw) < 8 && Math.abs(inner.height - inner.vh) < 8, "iframe-video-fills", inner);
    await shot(page, "07-iframe-theater.png");
    const iframeWide = await resizeTo(page, 1400, 520);
    const iframeWideBox = await measure(page, "#only-frame");
    assertFills("iframe-wide", iframeWideBox);
    await shot(page, "08-iframe-wide.png");
    assertPixels("iframe-wide", path.join(shotDir, "08-iframe-wide.png"), iframeWide.mode);
    await exitWithEsc(page);
    const iframeRestored = await page.evaluate(() => document.getElementById("only-frame").getBoundingClientRect().width);
    assert(iframeRestored < 520, "iframe-restored-size", iframeRestored);

    await page.goto(`http://127.0.0.1:${port}/cross.html?port=${crossPort}`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1100, 700);
    await page.waitForFunction(() => {
      const frame = document.getElementById("cross-frame");
      return frame && frame.src.includes("iframe.html");
    });
    let crossFrame = null;
    for (let i = 0; i < 30 && !crossFrame; i += 1) {
      crossFrame = page.frames().find((frame) => frame.url().includes(`127.0.0.1:${crossPort}`));
      if (!crossFrame) await page.waitForTimeout(100);
    }
    if (!crossFrame) fail("cross-frame-missing", page.frames().map((frame) => frame.url()));
    await crossFrame.waitForFunction(() => {
      const video = document.querySelector("#frame-video");
      return Boolean(video && video.readyState >= 2);
    });
    await enter(page, worker);
    await page.waitForFunction(() => {
      const rect = document.getElementById("cross-frame").getBoundingClientRect();
      return Math.abs(rect.width - innerWidth) < 5 && Math.abs(rect.height - innerHeight) < 5;
    });
    const crossBox = await measure(page, "#cross-frame");
    assertFills("cross-iframe", crossBox);
    const crossInner = await crossFrame.evaluate(() => {
      const video = document.querySelector("#frame-video");
      const rect = video.getBoundingClientRect();
      return {
        label: document.getElementById("frame-tag")?.textContent || "",
        fit: getComputedStyle(video).objectFit,
        width: rect.width,
        height: rect.height,
        vw: innerWidth,
        vh: innerHeight,
        paused: video.paused,
        time: video.currentTime,
      };
    });
    assert(crossInner.label === "CROSS-ORIGIN" && crossInner.fit === "contain", "cross-origin-embed-layout", crossInner);
    assert(!crossInner.paused && crossInner.time > 0.05, "cross-origin-keeps-playing", crossInner);
    assert(Math.abs(crossInner.width - crossInner.vw) < 12 && Math.abs(crossInner.height - crossInner.vh) < 12, "cross-origin-video-fills-iframe", crossInner);
    await shot(page, "09-cross-origin-theater.png");
    await exitWithEsc(page);

    await page.goto(`http://127.0.0.1:${port}/shadow.html`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await page.waitForFunction(() => {
      const video = document.getElementById("host").shadowRoot?.getElementById("shadow-video");
      return Boolean(video && !video.paused && video.currentTime > 0.05);
    });
    await enter(page, worker);
    const shadowBox = await page.evaluate(() => {
      const shell = document.getElementById("host").shadowRoot.getElementById("shadow-shell");
      const rect = shell.getBoundingClientRect();
      const video = shell.querySelector("video");
      return {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        vw: innerWidth,
        vh: innerHeight,
        position: getComputedStyle(shell).position,
        fit: getComputedStyle(video).objectFit,
        parentIsHost: shell.getRootNode().host?.id === "host",
      };
    });
    assertFills("shadow", shadowBox);
    assert(shadowBox.fit === "contain" && shadowBox.parentIsHost, "shadow-stays-in-root", shadowBox);
    await shot(page, "10-shadow-theater.png");
    await exitWithEsc(page);

    await page.goto(`http://127.0.0.1:${port}/trapped.html`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await waitPlaying(page, "#main-video");
    const trapBefore = await page.evaluate(() => document.getElementById("trap").getAttribute("style"));
    await enter(page, worker);
    const trapBox = await measure(page, "#player-shell");
    assertFills("trapped", trapBox);
    assert(trapBox.parentId === "trap", "trapped-not-reparented", trapBox);
    const trapTransform = await page.evaluate(() => getComputedStyle(document.getElementById("trap")).transform);
    assert(trapTransform === "none", "ancestor-transform-cleared", trapTransform);
    await shot(page, "11-trapped-theater.png");
    await exitWithEsc(page);
    const trapAfter = await page.evaluate(() => document.getElementById("trap").getAttribute("style"));
    assert(trapAfter === trapBefore, "trap-style-restored", { trapBefore, trapAfter });

    await page.goto(`http://127.0.0.1:${port}/flow.html`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1100, 800);
    await waitPlaying(page, "#flow-video");
    await enter(page, worker);
    const flow = await page.evaluate(() => {
      const shell = document.getElementById("flow-shell");
      const bar = document.getElementById("flow-controls");
      const shellRect = shell.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      return {
        left: shellRect.left,
        top: shellRect.top,
        width: shellRect.width,
        height: shellRect.height,
        vw: innerWidth,
        vh: innerHeight,
        position: getComputedStyle(shell).position,
        barTop: barRect.top,
        barBottom: barRect.bottom,
        barHeight: barRect.height,
        display: getComputedStyle(shell).display,
      };
    });
    assertFills("flow", flow);
    assert(flow.display === "flex", "flow-display", flow.display);
    assert(flow.barBottom <= flow.vh + 2 && flow.barTop > flow.vh * 0.55, "flow-controls-visible", flow);
    await shot(page, "12-flow-theater.png");
    await exitWithEsc(page);

    await page.goto(`http://127.0.0.1:${port}/bare.html`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await waitPlaying(page, "#bare");
    const bareControlsBefore = await page.evaluate(() => document.getElementById("bare").controls);
    assert(bareControlsBefore === false, "bare-starts-without-controls", bareControlsBefore);
    await enter(page, worker);
    const bare = await measure(page, "#bare");
    assertFills("bare", bare);
    assert(bare.fit === "contain" && bare.controls === true, "bare-native-controls", bare);
    await shot(page, "13-bare-theater.png");
    await exitWithEsc(page);
    const bareControlsAfter = await page.evaluate(() => document.getElementById("bare").controls);
    assert(bareControlsAfter === false, "bare-controls-restored", bareControlsAfter);

    for (const mode of ["default", "theater"]) {
      const query = mode === "theater" ? "?mode=theater" : "";
      await page.goto(`http://127.0.0.1:${port}/youtube.html${query}`, { waitUntil: "domcontentloaded" });
      await resizeTo(page, 1280, 720);
      await waitPlaying(page, "#yt-video");
      const beforePlayer = await page.evaluate(() => {
        const player = document.getElementById("movie_player");
        const video = document.getElementById("yt-video");
        return {
          parent: player.parentElement.id,
          playerStyle: player.getAttribute("style"),
          videoStyle: video.getAttribute("style"),
          width: Math.round(player.getBoundingClientRect().width),
          trap: document.getElementById("player-container").getAttribute("style"),
        };
      });
      assert(mode === "theater" ? beforePlayer.width > 1000 : beforePlayer.width < 800, `youtube-${mode}-starting-width`, beforePlayer);
      await enter(page, worker);
      await page.waitForTimeout(250);
      const live = await measure(page, "#movie_player");
      assertFills(`youtube-${mode}`, live);
      assert(live.fit === "contain" && live.paused === false, `youtube-${mode}-playing`, live);
      const placed = await page.evaluate(() => {
        const video = document.getElementById("yt-video");
        const rect = video.getBoundingClientRect();
        const hit = document.elementFromPoint(innerWidth / 2, innerHeight - 8);
        return {
          top: getComputedStyle(video).top,
          width: rect.width,
          height: rect.height,
          vw: innerWidth,
          vh: innerHeight,
          control: hit?.id || hit?.className || hit?.tagName,
        };
      });
      assert(placed.top === "0px", `youtube-${mode}-video-not-shifted-off`, placed);
      assert(placed.width > placed.vw * 0.9 && placed.height > placed.vh * 0.9, `youtube-${mode}-video-box`, placed);
      assert(String(placed.control).includes("yt-controls") || String(placed.control).includes("ytp-chrome-bottom"), `youtube-${mode}-controls`, placed);
      await shot(page, mode === "theater" ? "15-youtube-theater-mode.png" : "14-youtube-default.png");
      const wide = await resizeTo(page, 1400, 520);
      await page.waitForTimeout(200);
      const wideShot = mode === "theater" ? "17-youtube-theater-wide.png" : "16-youtube-default-wide.png";
      await shot(page, wideShot);
      assertPixels(`youtube-${mode}-wide`, path.join(shotDir, wideShot), wide.mode);
      const wideVideo = await page.evaluate(() => {
        const video = document.getElementById("yt-video");
        return { top: getComputedStyle(video).top, width: video.getBoundingClientRect().width, vw: innerWidth };
      });
      assert(wideVideo.top === "0px" && wideVideo.width > wideVideo.vw * 0.9, `youtube-${mode}-resize-repin`, wideVideo);
      await resizeTo(page, 1280, 720);
      await exitWithEsc(page);
      await page.waitForTimeout(50);
      const restored = await page.evaluate(() => {
        const player = document.getElementById("movie_player");
        const video = document.getElementById("yt-video");
        return {
          parent: player.parentElement.id,
          playerStyle: player.getAttribute("style"),
          videoStyle: video.getAttribute("style"),
          width: Math.round(player.getBoundingClientRect().width),
          trap: document.getElementById("player-container").getAttribute("style"),
          on: document.documentElement.classList.contains("vw-on"),
        };
      });
      assert(restored.parent === beforePlayer.parent, `youtube-${mode}-parent-restored`, restored);
      assert(restored.playerStyle === beforePlayer.playerStyle, `youtube-${mode}-player-style-restored`, { before: beforePlayer.playerStyle, after: restored.playerStyle });
      assert(restored.videoStyle === beforePlayer.videoStyle, `youtube-${mode}-video-style-restored`, { before: beforePlayer.videoStyle, after: restored.videoStyle });
      assert(restored.trap === beforePlayer.trap, `youtube-${mode}-trap-restored`, restored);
      assert(Math.abs(restored.width - beforePlayer.width) < 8, `youtube-${mode}-width-restored`, { before: beforePlayer.width, after: restored.width });
    }

    await page.goto(`http://127.0.0.1:${port}/x.html`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await waitPlaying(page, "#x-playing");
    await enter(page, worker);
    await page.waitForTimeout(200);
    const picked = await page.evaluate(() => {
      const playing = document.getElementById("x-playing-player");
      const other = document.querySelector("#tweet-paused [data-testid='videoComponent']");
      const video = document.getElementById("x-playing");
      const rect = playing.getBoundingClientRect();
      const hit = document.elementFromPoint(innerWidth / 2, innerHeight - 8);
      return {
        playingMax: playing.classList.contains("vw-max"),
        otherMax: other.classList.contains("vw-max"),
        fit: getComputedStyle(video).objectFit,
        paused: video.paused,
        parentId: playing.parentElement?.id || playing.parentElement?.tagName || "",
        src: document.getElementById("x-playing").currentSrc || "",
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        vw: innerWidth,
        vh: innerHeight,
        position: getComputedStyle(playing).position,
        control: hit?.id || "",
      };
    });
    assert(picked.playingMax && !picked.otherMax, "x-timeline-picks-playing", picked);
    assertFills("x-timeline", picked);
    assert(picked.fit === "contain" && picked.paused === false && picked.parentId === "tweet-playing" && picked.src.includes("wide.mp4"), "x-timeline-stays-in-tweet", picked);
    assert(picked.control === "x-controls", "x-timeline-controls", picked);
    await shot(page, "18-x-timeline.png");
    const timeBeforeScroll = await page.evaluate(() => document.getElementById("x-playing").currentTime);
    await page.evaluate(() => {
      document.getElementById("timeline").scrollTop = document.getElementById("timeline").scrollHeight;
    });
    await page.waitForTimeout(200);
    const afterScroll = await page.evaluate(() => {
      const playing = document.getElementById("x-playing-player");
      const rect = playing.getBoundingClientRect();
      const video = document.getElementById("x-playing");
      return { w: rect.width, h: rect.height, vw: innerWidth, vh: innerHeight, time: video.currentTime, paused: video.paused };
    });
    assert(Math.abs(afterScroll.w - afterScroll.vw) < 5 && Math.abs(afterScroll.h - afterScroll.vh) < 5, "x-scroll-keeps-pin", afterScroll);
    assert(!afterScroll.paused && afterScroll.time >= timeBeforeScroll, "x-scroll-keeps-playing", { timeBeforeScroll, afterScroll });
    const stillHome = await page.evaluate(() => {
      const playing = document.getElementById("x-playing-player");
      const video = document.getElementById("x-playing");
      return {
        inTweet: document.getElementById("tweet-playing").contains(playing),
        src: video.currentSrc || "",
        paused: video.paused,
      };
    });
    assert(stillHome.inTweet && stillHome.src.includes("wide.mp4") && !stillHome.paused, "x-scroll-does-not-detach", stillHome);
    await exitWithEsc(page);
    const cleaned = await page.evaluate(() => ({
      on: document.documentElement.classList.contains("vw-on"),
      max: document.querySelector(".vw-max") != null,
      backdrop: document.querySelector("[data-video-window='backdrop']") != null,
    }));
    assert(!cleaned.on && !cleaned.max && !cleaned.backdrop, "x-recycle-exit-clears", cleaned);

    await page.goto(`http://127.0.0.1:${port}/x.html?surface=status`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1100, 700);
    await waitPlaying(page, "#x-playing");
    const statusBefore = await page.evaluate(() => {
      const player = document.getElementById("x-playing-player");
      return { parentId: player.parentElement.id, style: player.getAttribute("style"), videoStyle: document.getElementById("x-playing").getAttribute("style") };
    });
    await enter(page, worker);
    await page.waitForTimeout(150);
    const statusLive = await measure(page, "#x-playing-player");
    assertFills("x-status", statusLive);
    const statusWide = await resizeTo(page, 1400, 520);
    await page.waitForTimeout(200);
    await shot(page, "19-x-status-wide.png");
    assertPixels("x-status-wide", path.join(shotDir, "19-x-status-wide.png"), statusWide.mode);
    await resizeTo(page, 1100, 700);
    await exitWithEsc(page);
    const statusAfter = await page.evaluate(() => {
      const player = document.getElementById("x-playing-player");
      return { parentId: player.parentElement.id, style: player.getAttribute("style"), videoStyle: document.getElementById("x-playing").getAttribute("style"), max: player.classList.contains("vw-max") };
    });
    assert(statusAfter.parentId === statusBefore.parentId && statusAfter.style === statusBefore.style, "x-status-player-restored", { statusBefore, statusAfter });
    assert(statusAfter.videoStyle === statusBefore.videoStyle && !statusAfter.max, "x-status-video-restored", { statusBefore, statusAfter });

    await page.goto(`http://127.0.0.1:${port}/x.html?surface=modal`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await waitPlaying(page, "#x-modal");
    await enter(page, worker);
    const modalLive = await measure(page, "#x-modal-player");
    assertFills("x-modal", modalLive);
    const modalHit = await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight - 8)?.id || "");
    assert(modalHit === "x-modal-controls", "x-modal-controls", modalHit);
    await shot(page, "20-x-modal.png");
    await exitWithEsc(page);

    await page.goto(`http://127.0.0.1:${port}/x.html?surface=space`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await waitPlaying(page, "#x-space");
    await enter(page, worker);
    const spaceLive = await measure(page, "#x-space-player");
    assertFills("x-space", spaceLive);
    const spaceHit = await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight - 8)?.id || "");
    assert(spaceHit === "x-space-controls", "x-space-controls", spaceHit);
    await shot(page, "21-x-space.png");
    await exitWithEsc(page);

    await page.goto(`http://127.0.0.1:${port}/x.html?surface=newdom`, { waitUntil: "domcontentloaded" });
    await resizeTo(page, 1280, 720);
    await waitPlaying(page, "#x-new");
    await enter(page, worker);
    await page.waitForTimeout(150);
    const newer = await page.evaluate(() => {
      const player = document.getElementById("x-new-player");
      const video = document.getElementById("x-new");
      const rect = player.getBoundingClientRect();
      return {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        vw: innerWidth,
        vh: innerHeight,
        position: getComputedStyle(player).position,
        fit: getComputedStyle(video).objectFit,
        src: video.currentSrc || "",
        inTweet: document.getElementById("tweet-new").contains(player),
        control: document.elementFromPoint(innerWidth / 2, innerHeight - 8)?.id || "",
      };
    });
    assertFills("x-newdom", newer);
    assert(newer.fit === "contain" && newer.inTweet && newer.src.includes("wide.mp4") && newer.control === "x-new-controls", "x-newdom-in-place", newer);
    await exitWithEsc(page);

    report.ok = true;
    console.log("ALL CHECKS PASSED");
  } finally {
    report.finishedAt = new Date().toISOString();
    if (failures.length) report.ok = false;
    writeFileSync(path.join(root, "docs", "verify-report.json"), JSON.stringify(report, null, 2));
    if (context) await context.close().catch(() => {});
    server.kill("SIGTERM");
    crossServer.kill("SIGTERM");
    rmSync(userData, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("VERIFY FAILED");
  console.error(error);
  process.exitCode = 1;
});
