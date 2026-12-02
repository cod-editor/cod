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
case "$*" in
"--user show --property=Version --value" | "--user daemon-reload") exit 0 ;;
"--user show --property=FragmentPath --value cod-workspace-host.service")
  unit="$HOME/.config/systemd/user/cod-workspace-host.service"
  if [ -f "$unit" ]; then printf '%s\\n' "$unit"; fi ;;
"--user enable --now cod-workspace-host.service")
  if [ ! -f "$HOME/pid" ]; then
    "$HOME/.local/bin/cod-workspace-host" serve </dev/null >"$HOME/host.log" 2>&1 &
    echo "$!" >"$HOME/pid"
  fi ;;
*) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  return shim;
}
