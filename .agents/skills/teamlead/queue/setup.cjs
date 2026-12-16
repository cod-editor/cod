const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { homedir } = require("node:os");

const home = homedir();
const directory = path.join(
  process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
  "systemd/user",
);
const monitor = path.join(__dirname, "monitor.cjs");
const state = path.resolve(__dirname, "../../../../artifacts/teamlead-queue");
const cli = path.join(home, ".local/lib/cod-workspace-host/current/cli.cjs");
const data = path.join(home, ".local/state/cod-host");
const timer = "cod-teamlead-queue.timer";
const service = "cod-teamlead-queue.service";

function quote(text) {
  if (/[\r\n]/.test(text)) throw new Error("Unsupported newline in path");
  return (
    '"' +
    text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%") +
    '"'
  );
}

function setup(action) {
  if (
    process.platform !== "linux" ||
    !["install", "remove"].includes(action) ||
    process.argv.length !== 3
  )
    throw new Error("Usage on Linux: node setup.cjs install|remove");
  const control = (...args) =>
    execFileSync("systemctl", ["--user", ...args], { encoding: "utf8" }).trim();
  const units = new Map([
    [
      service,
      `[Unit]
Description=Check the Cod Teamlead queue
After=cod-workspace-host.service

[Service]
Type=oneshot
UMask=0077
TimeoutStartSec=90
Environment=${quote("COD_NODE_PATH=" + process.execPath)}
Environment=${quote("COD_CLI_PATH=" + cli)}
Environment=${quote("COD_DATA_DIR=" + data)}
Environment=${quote("COD_SOCKET_PATH=" + path.join(data, "cod.sock"))}
ExecStart=:${quote(process.execPath)} ${quote(monitor)}
`,
    ],
    [
      timer,
      `[Unit]
Description=Check the Cod Teamlead queue every five minutes

[Timer]
OnCalendar=*-*-* *:00/5:00
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
`,
    ],
  ]);
  const present = new Set();
  for (const [name, content] of units) {
    const file = path.join(directory, name);
    const loaded = control("show", "--property=FragmentPath", "--value", name);
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (
      (loaded && loaded !== file) ||
      (entry && (!entry.isFile() || fs.readFileSync(file, "utf8") !== content))
    )
      throw new Error(
        "Refusing to change an unrelated or modified unit: " + name,
      );
    if (entry) present.add(name);
  }
  if (action === "install") {
    for (const file of [
      cli,
      monitor,
      ...["target-thread", "target-conversation", "continuation.json"].map(
        (file) => path.join(state, file),
      ),
    ])
      fs.accessSync(file, fs.constants.R_OK);
    fs.mkdirSync(directory, { recursive: true });
    for (const [name, content] of units)
      if (!present.has(name))
        fs.writeFileSync(path.join(directory, name), content, {
          flag: "wx",
          mode: 0o600,
        });
    control("daemon-reload");
    control("enable", "--now", timer);
  } else if (present.size) {
    if (present.has(timer)) control("disable", "--now", timer);
    if (present.has(service)) control("stop", service);
    for (const name of present) fs.unlinkSync(path.join(directory, name));
    control("daemon-reload");
  }
}

try {
  setup(process.argv[2]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
