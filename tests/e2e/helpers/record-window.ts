import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { ElectronApplication, Page, TestInfo } from "@playwright/test";

// Observe actual inputs in the Cod renderer and the invented fixture only.
function showInput(fixture = false) {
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
  if (fixture) {
    keys.style.top = "auto";
    keys.style.bottom = "16px";
  }
  function caption(text: string) {
    const badge = document.createElement("span");
    badge.style.cssText =
      "background:#101820ef;color:white;font:600 19px sans-serif;padding:7px 12px;border-radius:6px";
    badge.textContent = text;
    keys.append(badge);
    if (keys.childElementCount > 4) keys.firstElementChild!.remove();
    window.setTimeout(() => badge.remove(), 960);
  }
  // Native shortcuts such as Ctrl+W can destroy a child view before it paints.
  if (!fixture)
    window.addEventListener("cod-qa-key", (event) => {
      const shortcut = (event as CustomEvent<string>).detail;
      if (keys.lastElementChild?.textContent !== shortcut) caption(shortcut);
    });
  window.addEventListener(
    "wheel",
    (event) => caption(event.deltaY < 0 ? "Scroll up" : "Scroll down"),
    { passive: true, capture: true },
  );
  let hide: number;
  function move(event: PointerEvent) {
    pointer.style.left = event.clientX + "px";
    pointer.style.top = event.clientY + "px";
    pointer.style.display = "block";
    clearTimeout(hide);
    hide = window.setTimeout(() => (pointer.style.display = "none"), 750);
  }
  // Page-targeted input can change native views without pointerleave.
  window.addEventListener("blur", () => {
    pointer.style.display = "none";
    keys.replaceChildren();
  });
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
    ? `<script>(${showInput.toString()})(true)</script>`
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
  await page.evaluate(showInput, false);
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
    // Let the final keystroke and its result reach the captured frames.
    await delay(650);
    encoder.stdin.end("q");
    if ((await done)[0] !== 0) throw new Error("Recording failed");
  };
}

// Keep each step inside this Xvfb session. Never evaluate a shell command.
function stepArguments(step: unknown, windowId: string): string[] {
  if (Array.isArray(step)) {
    const [op, a, b, button = 1] = step;
    if (op === "frame" && step.length === 1) return [];
    if (step.length === 2 && typeof a === "string") {
      if (op === "type" && a.length <= 200)
        return ["type", "--delay", "30", "--", a];
      if (
        op === "key" &&
        /^(?:(?:ctrl|shift|alt)\+)*(?:[a-z0-9]|Return|Tab|Escape|BackSpace|Delete|Home|End|Up|Down|Left|Right|space|F[1-9]|F1[0-2])$/.test(
          a,
        )
      )
        return ["key", a];
    }
    if (
      op === "click" &&
      (step.length === 3 || step.length === 4) &&
      Number.isSafeInteger(a) &&
      Number.isSafeInteger(b) &&
      a >= 0 &&
      b >= 0 &&
      [1, 2, 3, 4, 5].includes(button)
    )
      return [
        "mousemove",
        "--window",
        windowId,
        String(a),
        String(b),
        "click",
        String(button),
      ];
  }
  throw new Error("Expected one click, key, type or frame step");
}

export async function exploreWindow(page: Page, info: TestInfo) {
  if (process.env.COD_QA_EXPLORE !== "1") return;
  const id = recording.get(page);
  if (!id || !process.env.DISPLAY)
    throw new Error("No isolated recording in progress");
  info.setTimeout(info.timeout + 200_000);
  const windowId = String(id);
  const frame = () =>
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "x11grab",
        "-draw_mouse",
        "0",
        "-window_id",
        windowId,
        "-i",
        process.env.DISPLAY!,
        "-frames:v",
        "1",
        "-threads",
        "1",
        "/output/step.png",
      ],
      { timeout: 10000 },
    );
  frame();
  writeFileSync("/output/ready", "");
  const until = Date.now() + 180_000;
  const step = "/output/step.json";
  while (!existsSync("/output/finish")) {
    if (Date.now() >= until)
      throw new Error(
        "Exploratory session timed out before finish after three minutes",
      );
    if (page.isClosed())
      throw new Error("Recorded window closed before finish");
    if (existsSync(step)) {
      const args = stepArguments(
        JSON.parse(readFileSync(step, "utf8")),
        windowId,
      );
      if (args.length) execFileSync("xdotool", args, { timeout: 10000 });
      if (args[0] === "key" && args[1].includes("+")) {
        const chord = args[1]
          .split("+")
          .map((part) => part[0].toUpperCase() + part.slice(1))
          .join(" + ");
        await page.evaluate(
          (detail) =>
            window.dispatchEvent(new CustomEvent("cod-qa-key", { detail })),
          chord,
        );
      }
      await delay(150);
      frame();
      unlinkSync(step);
    }
    await delay(100);
  }
}
