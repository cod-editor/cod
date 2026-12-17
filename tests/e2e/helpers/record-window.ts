import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ElectronApplication, Page } from "@playwright/test";

// Only the trusted Cod renderer sees the overlay. Never enable it in page content.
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
    ";top:42px;right:16px;background:#111e;color:white;font:600 19px sans-serif;padding:7px 12px;border-radius:6px;display:none";
  function move(event: PointerEvent) {
    pointer.style.left = event.clientX + "px";
    pointer.style.top = event.clientY + "px";
    pointer.style.display = "block";
  }
  window.addEventListener("pointermove", move, true);
  window.addEventListener(
    "pointerdown",
    (event) => {
      move(event);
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
  let hide: number;
  window.addEventListener(
    "keydown",
    (event) => {
      const key = event.key;
      if (
        !/^(Enter|Escape|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(Up|Right|Down|Left)|F[1-9]|F1[0-2])$/.test(
          key,
        ) &&
        !((event.ctrlKey || event.metaKey) && /^[acfvxyz]$/i.test(key))
      )
        return;
      clearTimeout(hide);
      keys.textContent = [
        event.ctrlKey && "Ctrl",
        event.metaKey && "Meta",
        event.altKey && "Alt",
        event.shiftKey && "Shift",
        key.length === 1 ? key.toUpperCase() : key,
      ]
        .filter(Boolean)
        .join(" + ");
      keys.style.display = "block";
      hide = window.setTimeout(() => (keys.style.display = "none"), 850);
    },
    true,
  );
}

export async function recordWindow(page: Page, app: ElectronApplication) {
  if (!process.env.COD_QA_RECORD) return async () => {};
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
  return async () => {
    encoder.stdin.end("q");
    if ((await done)[0] !== 0) throw new Error("Recording failed");
  };
}
