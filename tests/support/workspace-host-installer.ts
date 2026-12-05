import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export async function writeWorkspaceHostInstallerShims(home: string) {
  const shim = path.join(home, "shim");
  await mkdir(shim);
  await writeFile(
    path.join(shim, "loginctl"),
    '#!/bin/sh\ncat "$HOME/linger"\n',
    { mode: 0o700 },
  );
  await writeFile(
    path.join(shim, "systemctl"),
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$HOME/systemctl.log"
start_host() {
  "$HOME/.local/bin/cod-workspace-host" serve </dev/null >"$HOME/host.log" 2>&1 &
  echo "$!" >"$HOME/pid"
}
case "$*" in
"--user show --property=Version --value" | "--user daemon-reload") exit 0 ;;
"--user show --property=FragmentPath --value cod-workspace-host.service")
  unit="$HOME/.config/systemd/user/cod-workspace-host.service"
  if [ -f "$unit" ]; then printf '%s\\n' "$unit"; fi ;;
"--user enable --now cod-workspace-host.service")
  if [ ! -f "$HOME/pid" ]; then
    if [ -n "\${COD_TEST_OLDER_WORKSPACE_BUNDLE:-}" ]; then
      node "$COD_TEST_OLDER_WORKSPACE_BUNDLE" "$HOME/.local/state/cod-host" </dev/null >"$HOME/host.log" 2>&1 &
      echo "$!" >"$HOME/pid"
    else
      start_host
    fi
  fi ;;
"--user restart cod-workspace-host.service")
  kill "$(cat "$HOME/pid")"
  socket="$HOME/.local/state/cod-host/cod.sock"
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if [ ! -S "$socket" ]; then start_host; exit 0; fi
    sleep 0.1
  done
  exit 3 ;;
*) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  return shim;
}
