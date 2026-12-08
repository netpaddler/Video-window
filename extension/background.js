/**
 * Video Window service worker.
 *
 * activeTab is granted when the toolbar button or the Alt+Shift+V command
 * runs, so the current tab can be scripted without host permissions.
 * The scripting permission injects the content script only after that gesture.
 */

chrome.action.onClicked.addListener((tab) => {
  if (tab?.id != null) void toggleVideoWindow(tab.id);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "toggle-video-window" && tab?.id != null) {
    void toggleVideoWindow(tab.id);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "vw-escape" || sender.tab?.id == null) return false;
  deactivateVideoWindow(sender.tab.id).then(
    () => sendResponse({ ok: true }),
    (error) => sendResponse({ ok: false, error: String(error) })
  );
  return true;
});

// Shared by the toolbar button and the keyboard command.
globalThis.toggleVideoWindow = toggleVideoWindow;
globalThis.deactivateVideoWindow = deactivateVideoWindow;

globalThis.__vwRuns = 0;

async function toggleVideoWindow(tabId) {
  globalThis.__vwRuns += 1;
  try {
    const result = await runToggle(tabId);
    globalThis.__vwLast = result;
    return result;
  } catch (error) {
    const result = { action: "error", error: String(error) };
    globalThis.__vwLast = result;
    console.error("Video Window toggle failed", error);
    await flashBadge(tabId, "!");
    return result;
  }
}

async function runToggle(tabId) {
  try {
    await inject(tabId);
    const reports = await inAllFrames(tabId, () => {
      try {
        return globalThis.__videoWindow?.report() ?? { active: false, candidate: null };
      } catch (error) {
        return { active: false, candidate: null, error: String(error) };
      }
    });

    if (reports.some((entry) => entry?.active)) {
      await deactivateVideoWindow(tabId);
      return { action: "exit" };
    }

    let best = null;
    for (const entry of reports) {
      const candidate = entry?.candidate;
      if (!candidate || !(candidate.score >= 0)) continue;
      if (!best || candidate.score > best.candidate.score) best = entry;
    }

    if (!best) {
      await flashBadge(tabId, "NO");
      return {
        action: "none",
        frames: reports.map((entry) => ({
          frameId: entry.frameId,
          href: entry.href || null,
          error: entry.error || null,
          score: entry.candidate?.score ?? null,
        })),
        injectError: globalThis.__vwInjectError || null,
        frameError: globalThis.__vwFrameError || null,
      };
    }

    const [activated] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [best.frameId] },
      func: (candidateId) => {
        try {
          return globalThis.__videoWindow.activate(candidateId);
        } catch (error) {
          return { ok: false, error: String(error) };
        }
      },
      args: [best.candidate.id],
    });

    const ok = activated?.result?.ok === true;
    if (ok) {
      await setBadge(tabId, "ON", "#111111");
      await chrome.action.setTitle({
        tabId,
        title: "Exit Video Window (Esc or Alt+Shift+V)",
      });
    } else {
      await flashBadge(tabId, "!");
    }
    return {
      action: ok ? "enter" : "failed",
      frameId: best.frameId,
      result: activated?.result ?? null,
    };
  } catch (error) {
    console.error("Video Window toggle failed", error);
    await flashBadge(tabId, "!");
    return { action: "error", error: String(error) };
  }
}

async function deactivateVideoWindow(tabId) {
  try {
    await inject(tabId);
    await inAllFrames(tabId, () => {
      try {
        return globalThis.__videoWindow?.deactivate() ?? { ok: true };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    });
  } catch (error) {
    console.error("Video Window exit failed", error);
  }
  await setBadge(tabId, "");
  try {
    await chrome.action.setTitle({
      tabId,
      title: "Toggle Video Window (Alt+Shift+V)",
    });
  } catch {
    /* The tab may already be gone. */
  }
  return { action: "exit" };
}

async function inject(tabId) {
  await insertCss(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"],
    });
    globalThis.__vwInjectError = null;
  } catch (error) {
    globalThis.__vwInjectError = String(error);
    // A child frame the browser refuses to script can fail the all-frames
    // call. The top document still gets the script.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
  }
}

async function insertCss(tabId) {
  try {
    await chrome.scripting.insertCSS({
      target: { tabId, allFrames: true },
      files: ["video-window.css"],
    });
  } catch {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["video-window.css"],
    });
  }
}

async function inAllFrames(tabId, func) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func,
    });
    globalThis.__vwFrameError = null;
  } catch (error) {
    globalThis.__vwFrameError = String(error);
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func,
    });
  }
  return results.map((result) => ({
    frameId: result.frameId,
    ...(result.result && typeof result.result === "object" ? result.result : {}),
  }));
}

async function setBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: color || "#111111",
    });
  } catch {
    /* Tab closed between the gesture and the badge update. */
  }
}

async function flashBadge(tabId, text) {
  await setBadge(tabId, text, "#5c5c5c");
  setTimeout(() => {
    void setBadge(tabId, "");
  }, 1600);
}
