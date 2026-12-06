import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Use Foundation's effective short-time pattern, including the region and
// 12/24-hour settings that Chromium's application locale can omit.
const script = `
ObjC.import("Foundation");
const formatter = $.NSDateFormatter.alloc.init;
formatter.timeStyle = $.NSDateFormatterShortStyle;
ObjC.unwrap(formatter.dateFormat);
`;

export async function desktopHourCycle(): Promise<
  Intl.DateTimeFormatOptions["hourCycle"]
> {
  if (process.platform !== "darwin") return;
  try {
    const { stdout } = await execute(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script],
      { timeout: 1000, maxBuffer: 1024 },
    );
    const hour = stdout.replace(/'[^']*'/g, "").match(/[hHKk]/)?.[0];
    switch (hour) {
      case "h":
        return "h12";
      case "H":
        return "h23";
      case "K":
        return "h11";
      case "k":
        return "h24";
    }
  } catch {
    // Keep locale-based formatting if the desktop preference is unavailable.
  }
}
