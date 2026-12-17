import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { ElectronApplication, Page, TestInfo } from "@playwright/test";

// Observe actual inputs in the Cod renderer and the invented fixture only.
function showInput() {
  const pointer = document.createElement("div");
  const keys = document.createElement("div");
  for (const el of [pointer, keys]) {
    el.setAttribute("aria-hidden", "true");
    el.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;user-select:none";
    document.body.append(el);
  }
  pointer.style.cssText +=
    ";width:14px;height:14px;transform:translate(-50%,-50%);border-radius:50%;background:#ffbf47;border:2px solid #222;box-shadow:0 0 0 1px white;display:none";
  keys.style.cssText +=
    ";top:85px;left:16px;display:grid;justify-items:start;gap:4px";
  function caption(text: string) {
    const badge = document.createElement("span");
    badge.style.cssText =
      "background:#101820ef;color:white;font:600 19px sans-serif;padding:7px 12px;border-radius:6px";
    badge.textContent = text;
    keys.append(badge);
    if (keys.childElementCount > 4) keys.firstElementChild!.remove();
    window.setTimeout(() => badge.remove(), 960);
  }
  let hide: number;
  function move(event: PointerEvent) {
    pointer.style.left = event.clientX + "px";
    pointer.style.top = event.clientY + "px";
    pointer.style.display = "block";
    clearTimeout(hide);
    hide = window.setTimeout(() => (pointer.style.display = "none"), 750);
  }
  document.documentElement.addEventListener(
    "pointerleave",
    () => (pointer.style.display = "none"),
  );
  window.addEventListener("pointermove", move, true);
  window.addEventListener(
    "pointerdown",
    (event) => {
      move(event);
      caption(
        ["Left click", "Middle click", "Right click"][event.button] ?? "Click",
      );
      pointer.style.background = "#ff643e";
      pointer.animate(
        [
          { boxShadow: "0 0 0 5px #ffbf47" },
          { boxShadow: "0 0 0 26px transparent" },
        ],
        450,
      );
    },
    true,
  );
  window.addEventListener(
    "pointerup",
    () => (pointer.style.background = "#ffbf47"),
    true,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      const key = event.key;
      if (
        !/^(Enter|Escape|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(Up|Right|Down|Left)|F[1-9]|F1[0-2])$/.test(
          key,
        ) &&
        !((event.ctrlKey || event.metaKey) && /^[acfprstvwxzy]$/i.test(key))
      )
        return;
      caption(
        [
          event.ctrlKey && "Ctrl",
          event.metaKey && "Meta",
          event.altKey && "Alt",
          event.shiftKey && "Shift",
          key.length === 1 ? key.toUpperCase() : key,
        ]
          .filter(Boolean)
          .join(" + "),
      );
    },
    true,
  );
}

// Only embed in an invented HTML fixture authored by this test.
export function recordFixturePointer() {
  return process.env.COD_QA_RECORD === "1"
    ? `<script>(${showInput.toString()})()</script>`
    : "";
}

const recording = new WeakMap<Page, number>();

export async function recordWindow(page: Page, app: ElectronApplication) {
  if (process.env.COD_QA_RECORD !== "1") return async () => {};
  if (
    !existsSync("/.dockerenv") ||
    !/^:\d+$/.test(process.env.DISPLAY ?? "") ||
    page.url() !== pathToFileURL("dist/index.html").href
  )
    throw new Error("Recording requires the isolated Cod test window");
  const clip = "/output/replay.mp4";
  if (existsSync(clip)) {
    writeFileSync("/output/multiple", "");
    throw new Error("Select only one recording scenario");
  }
  const window = await app.browserWindow(page);
  const id = await window.evaluate((win) =>
    win.getNativeWindowHandle().readUInt32LE(0),
  );
  await page.evaluate(showInput);
  const encoder = spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-n",
      "-progress",
      "pipe:1",
      "-f",
      "x11grab",
      "-framerate",
      "15",
      "-draw_mouse",
      "0",
      "-window_id",
      String(id),
      "-i",
      process.env.DISPLAY!,
      "-an",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      clip,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const done = once(encoder, "close");
  await Promise.race([
    once(encoder.stdout, "data"),
    done.then(() => {
      throw new Error("Recorder could not capture the Cod window");
    }),
  ]);
  recording.set(page, id);
  return async () => {
    recording.delete(page);
    encoder.stdin.end("q");
    if ((await done)[0] !== 0) throw new Error("Recording failed");
  };
}

export async function exploreWindow(page: Page, info: TestInfo) {
  const { DISPLAY, XAUTHORITY, COD_QA_RECORD, COD_QA_EXPLORE } = process.env;
  if (COD_QA_RECORD !== "1" || COD_QA_EXPLORE !== "1") return;
  const WINDOW_ID = recording.get(page);
  if (!WINDOW_ID || !DISPLAY || !XAUTHORITY)
    throw new Error("No isolated recording in progress");
  info.setTimeout(info.timeout + 200_000);
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "x11grab",
      "-window_id",
      String(WINDOW_ID),
      "-i",
      DISPLAY,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "/output/step.png",
    ],
    { timeout: 10000 },
  );
  writeFileSync(
    "/output/ready",
    JSON.stringify({ DISPLAY, XAUTHORITY, WINDOW_ID }),
  );
  const until = Date.now() + 180_000;
  while (!existsSync("/output/finish")) {
    if (Date.now() >= until)
      throw new Error(
        "Exploratory session timed out before finish after three minutes",
      );
    if (page.isClosed())
      throw new Error("Recorded window closed before finish");
    await delay(250);
  }
}
