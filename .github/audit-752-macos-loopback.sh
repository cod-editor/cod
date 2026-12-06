#!/bin/bash
set -euo pipefail
umask 077
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true ]]
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
caller_dir=$PWD
scratch=$(mktemp -d /tmp/cod-752.XXXXXX)
cleanup() {
  if [[ -n ${mac_config:-} ]]; then
    if [[ -e "$scratch/original-config" ]]; then
      cp -p "$scratch/original-config" "$mac_config"
    else
      rm -f "$mac_config"
    fi
  fi
  if [[ -n ${forward_pid:-} ]]; then kill "$forward_pid" 2>/dev/null || :; fi
  if [[ -n ${vm_pid:-} ]]; then kill "$vm_pid" 2>/dev/null || :; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
cd "$scratch"

test "$(uname -s):$(uname -m)" = 'Darwin:arm64'
if ! command -v qemu-system-aarch64 >/dev/null; then
  brew install qemu
fi
qemu-system-aarch64 --version | head -n 1
firmware="$(brew --prefix qemu)/share/qemu/edk2-aarch64-code.fd"
test -r "$firmware"

image=ubuntu-24.04-minimal-cloudimg-arm64.img
runtime=node-v24.20.0-linux-arm64.tar.xz
curl -fsSL --retry 1 --max-time 100 -o "$image" "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261203/$image"
curl -fsSL --retry 1 --max-time 60 -o "$runtime" "https://nodejs.org/dist/v24.20.0/$runtime"
printf '%s  %s\n' \
  2918d259f1cf0139b452a6c77d780bda5bffd32368f9065931273947737910f7 "$image" \
  5f4ddab610c1ab2016b3c227cebdbf6d9495161487e4739c7b90090595f465f7 "$runtime" | shasum -a 256 -c -

ssh-keygen -q -t ed25519 -N '' -f "$scratch/client"
ssh-keygen -q -t ed25519 -N '' -f "$scratch/guest"
port=$(python3 - <<'PY'
import socket
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    print(sock.getsockname()[1])
PY
)
printf '[127.0.0.1]:%s %s\n' "$port" "$(cut -d' ' -f1,2 guest.pub)" > known_hosts
cat > ssh_config <<CONFIG
Host cod-pilot
  HostName 127.0.0.1
  Port $port
  User ubuntu
  IdentityFile $scratch/client
  UserKnownHostsFile $scratch/known_hosts
  GlobalKnownHostsFile /dev/null
  BatchMode yes
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  ForwardAgent no
  ConnectTimeout 2
CONFIG
mkdir seed
{
  printf '%s\n' '#cloud-config' 'ssh_pwauth: false' 'ssh_authorized_keys:'
  printf '  - %s\n' "$(<client.pub)"
  printf '%s\n' 'ssh_keys:' '  ed25519_private: |'
  sed 's/^/    /' guest
  printf '  ed25519_public: %s\n' "$(<guest.pub)"
} > seed/user-data
printf '%s\n' 'instance-id: cod-752-fixture' 'local-hostname: cod-752-fixture' > seed/meta-data
hdiutil makehybrid -iso -joliet -default-volume-name cidata -o "$scratch/seed.iso" "$scratch/seed"

qemu-system-aarch64 -machine virt -cpu max -smp 2 -m 2048 -accel tcg,thread=multi \
  -bios "$firmware" -display none -monitor none -serial file:serial.log \
  -drive "if=none,id=os,format=qcow2,file=$image" -device virtio-blk-pci,drive=os \
  -drive if=none,id=seed,format=raw,readonly=on,file=seed.iso -device virtio-blk-pci,drive=seed \
  -netdev "user,id=eth,restrict=on,hostfwd=tcp:127.0.0.1:$port-:22" \
  -device virtio-net-pci,netdev=eth > qemu.log 2>&1 &
vm_pid=$!
ssh_command=(/usr/bin/ssh -F "$scratch/ssh_config")
started=$SECONDS
until "${ssh_command[@]}" cod-pilot 'test "$(uname -s):$(uname -m)" = Linux:aarch64' 2>ssh-last.log; do
  if ! kill -0 "$vm_pid" 2>/dev/null || (( SECONDS - started >= 180 )); then
    cat qemu.log ssh-last.log
    tail -n 45 serial.log 2>/dev/null || :
    exit 1
  fi
  sleep 2
done
printf 'PASS Linux arm64 and pinned SSH host key after %ss\n' "$((SECONDS - started))"
/usr/bin/scp -q -F "$scratch/ssh_config" "$runtime" cod-pilot:~/
"${ssh_command[@]}" cod-pilot 'tar -xf node-v24.20.0-linux-arm64.tar.xz && test "$(node-v24.20.0-linux-arm64/bin/node --version)" = v24.20.0'
if [[ $# -lt 4 || "$3" != -- ]]; then exit 2; fi
prior=$1
current=$2
shift 3

export COD752_SSH_ALIAS=cod-pilot
export COD752_SSH_CONFIG="$scratch/ssh_config"
export COD752_PAIRING_PUBKEY="$scratch/client.pub"
export COD752_HOST_HELPER="$script_dir/audit-752-host-command.sh"
export COD752_FIXTURE_DIR="$scratch"

"${ssh_command[@]}" cod-pilot 'mkdir -m 700 ~/.cod752'
/usr/bin/scp -q -F "$COD752_SSH_CONFIG" \
  "$script_dir/audit-752-guest-control.sh" cod-pilot:~/.cod752/guest-control.sh
/usr/bin/scp -q -F "$COD752_SSH_CONFIG" "$prior" cod-pilot:~/.cod752/prior.tar.gz
/usr/bin/scp -q -F "$COD752_SSH_CONFIG" "$current" cod-pilot:~/.cod752/current.tar.gz
/usr/bin/scp -q -F "$COD752_SSH_CONFIG" "$COD752_PAIRING_PUBKEY" cod-pilot:~/.cod752/signer.pub
"${ssh_command[@]}" cod-pilot 'chmod 700 ~/.cod752/guest-control.sh'
bash "$COD752_HOST_HELPER" bootstrap

# Cod uses system OpenSSH and its normal per-account alias lookup in the GUI.
mkdir -p "$HOME/.ssh"
[[ ! -L "$HOME/.ssh/config" ]]
mac_config="$HOME/.ssh/config"
if [[ -e "$mac_config" ]]; then cp -p "$mac_config" "$scratch/original-config"; fi
{
  printf 'Include %s\n' "$COD752_SSH_CONFIG"
  printf 'Host *\n'
  if [[ -e "$scratch/original-config" ]]; then cat "$scratch/original-config"; fi
} > "$mac_config"
chmod 600 "$mac_config"
/usr/bin/ssh -o BatchMode=yes -o StrictHostKeyChecking=yes cod-pilot '$HOME/.local/bin/cod-workspace-host endpoint'

cd "$caller_dir"
if ! "$@"; then
  "$COD752_HOST_HELPER" diagnostics || :
  exit 1
fi
