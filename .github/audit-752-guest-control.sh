#!/bin/bash
set -euo pipefail
umask 077
fixture="$HOME/.cod752"
profile="$HOME/.local/state/cod-host"
launcher="$HOME/.local/bin/cod-workspace-host"
node="$HOME/node-v24.20.0-linux-arm64/bin/node"
export PATH="$(dirname "$node"):$HOME/.local/bin:$PATH"
export COD_SOCKET_PATH="$profile/cod.sock"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"

cli() {
  "$node" "$fixture/prior/dist/cli.cjs" "$@"
}

await_host() {
  local attempt
  for ((attempt=0; attempt<40; attempt++)); do
    if "$launcher" endpoint > /dev/null 2>&1; then return; fi
    sleep .5
  done
  systemctl --user status cod-workspace-host.service --no-pager >&2 || :
  return 1
}

install_host() {
  (cd "$fixture/$1" && "$node" scripts/install-workspace-host.mjs)
}

write_provider_environment() {
  local revision=$1
  cat > "$fixture/environment.next" <<ENVIRONMENT
CODEX_HOME=$fixture/codex
COD_CODEX_EXECUTABLE=$node
COD_CODEX_ARGS='["$fixture/$revision/tests/e2e/helpers/chat-fixture/provider.mjs","codex","$fixture/native.jsonl"]'
ENVIRONMENT
  mv "$fixture/environment.next" "$fixture/environment"
}

status() {
  "$node" -e '
    const {execFileSync} = require("node:child_process");
    const path = require("node:path");
    const {readlinkSync} = require("node:fs");
    const launcher = process.argv[1];
    const legacy = process.argv[2] === "endpoint-only";
    const command = (...args) => execFileSync(launcher, args, {encoding: "utf8"});
    const endpoint = JSON.parse(command("endpoint"));
    const update = legacy ? {} : JSON.parse(command("status"));
    const installedBuild = legacy ? path.basename(readlinkSync(process.argv[3])) : undefined;
    const pid = Number(execFileSync("systemctl", ["--user", "show", "--property=MainPID", "--value", "cod-workspace-host.service"], {encoding: "utf8"}));
    if (!(pid > 1) || !endpoint.socketPath) throw new Error("Workspace host is not running");
    const restarts = Number(execFileSync("systemctl", ["--user", "show", "--property=NRestarts", "--value", "cod-workspace-host.service"], {encoding: "utf8"}));
    console.log(JSON.stringify({pid, restarts, activeBuild: endpoint.build ?? null, installedBuild, ...(update.state === "staged" && {stagedBuild: update.build})}));
  ' "$launcher" "${1:-}" "$HOME/.local/lib/cod-workspace-host/current"
}

case "${1:-}" in
  bootstrap)
    mkdir -p "$fixture"/{prior,current,codex,project} "$HOME/.config/systemd/user/cod-workspace-host.service.d"
    tar -xf "$fixture/prior.tar.gz" -C "$fixture/prior"
    tar -xf "$fixture/current.tar.gz" -C "$fixture/current"
    rm "$fixture/prior.tar.gz" "$fixture/current.tar.gz"
    rc="$HOME/.config/systemd/user/cod-workspace-host.service.d/fixture.conf"
    printf '[Service]\nEnvironmentFile=%%h/.cod752/environment\n' > "$rc"
    write_provider_environment prior
    : > "$fixture/native.jsonl"
    cat > "$fixture/native.jsonl.config.json" <<'PROVIDER'
{"codex":{"managedMessengerTrust":"trusted","portableRollout":true,"messengerMedia":{"[messenger-media-fixture] Invented paired first message":{"text":"Invented paired first reply","final":true},"[messenger-media-fixture] Invented paired follow-up after restart":{"text":"Invented paired second reply","final":true}}}}
PROVIDER
    sudo -n loginctl enable-linger "$(id -un)"
    test "$(loginctl show-user "$(id -u)" --property=Linger --value)" = yes
    install_host prior
    await_host
    printf 'cod-desktop namespaces="cod-review" %s\n' "$(cut -d' ' -f1,2 "$fixture/signer.pub")" > "$profile/desktop-signers"
    workspace=$(cli state | "$node" -pe 'JSON.parse(require("fs").readFileSync(0)).activeWorkspaceId')
    cli workspace rename --id "$workspace" --name 'Invented paired release workspace' > /dev/null
    cli workspace add-folder --id "$workspace" --path "$fixture/project" > /dev/null
    preview=$(cli agent-integration inspect --provider codex --profile-path "$fixture/codex" | "$node" -pe 'JSON.parse(require("fs").readFileSync(0)).previewHash')
    cli agent-integration install --provider codex --profile-path "$fixture/codex" --expected-preview-hash "$preview" > /dev/null
    chat=$(cli conversation create --workspace "$workspace" --provider codex --cwd "$fixture/project" | "$node" -pe 'JSON.parse(require("fs").readFileSync(0)).id')
    cli conversation show --id "$chat" > /dev/null
    status endpoint-only
    ;;
  metrics)
    "$node" -e '
      const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n");
      const nativeStarts = lines.filter(Boolean).map(JSON.parse).filter(({message}) => message?.method === "turn/start").length;
      console.log(JSON.stringify({nativeStarts}));
    ' "$fixture/native.jsonl"
    ;;
  state) cli state ;;
  prior-status) status endpoint-only ;;
  status) status ;;
  stage) install_host current ;;
  activate)
    build=$(status | "$node" -pe 'JSON.parse(require("fs").readFileSync(0)).stagedBuild ?? ""')
    test -n "$build"
    # systemd rereads EnvironmentFile when the native activation starts the service.
    write_provider_environment current
    printf 'Activation expected build: %s\n' "$build" >&2
    printf 'Candidate current link: %s\n' "$(readlink "$HOME/.local/lib/cod-workspace-host/current")" >&2
    systemctl --user show cod-workspace-host.service --property=MainPID,ActiveState,SubState,NRestarts >&2
    started=$(date +%s%3N)
    if "$launcher" activate "$build"; then
      printf 'Activation returned success after %sms\n' "$(( $(date +%s%3N) - started ))" >&2
    else
      failure=$?
      printf 'Activation returned error %s after %sms\n' "$failure" "$(( $(date +%s%3N) - started ))" >&2
      # Keep the original result. Observe whether that same service becomes ready later.
      observation_deadline=$(( SECONDS + 14 ))
      while (( SECONDS < observation_deadline )); do
        printf 'Post-failure elapsed %sms\n' "$(( $(date +%s%3N) - started ))" >&2
        systemctl --user show cod-workspace-host.service \
          --property=MainPID,ActiveState,SubState,NRestarts,Result,ExecMainStatus >&2 || :
        if endpoint=$(timeout 3 "$launcher" endpoint 2>&1); then
          printf 'Post-failure endpoint: %s\n' "$endpoint" >&2
          break
        fi
        printf 'Post-failure endpoint: %s\n' "$endpoint" >&2
        sleep 1
      done
      journalctl --user -u cod-workspace-host.service -n 24 --no-pager -o short-monotonic >&2 || :
      exit "$failure"
    fi
    ;;
  diagnostics)
    "$node" -e '
      const fs = require("node:fs"), path = require("node:path");
      const dir = process.argv[1];
      if (!fs.existsSync(dir)) process.exit(0);
      for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".json")).slice(0, 5)) {
        const turns = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        for (const turn of turns.slice(-3))
          for (const item of turn.items ?? [])
            if (item.type === "mcpToolCall" && item.status === "failed")
              console.error(JSON.stringify({fixtureToolError: String(item.error?.message ?? "Unknown").slice(0, 256)}));
      }
    ' "$fixture/native.jsonl.sessions"
    ;;
  *) exit 2 ;;
esac
