#!/bin/sh
# COD_TEST_RUNNER_FILE for one invented-data scenario on the Linux test runner.
set -eu
[ -f /.dockerenv ] && [ -f /input/tests/support/electron/run.sh ] && [ -d /output ] ||
  { echo "Recording requires the isolated Linux test container" >&2; exit 2; }
if ! command -v ffmpeg >/dev/null; then
  apt-get update -qq
  apt-get install -y --no-install-recommends ffmpeg
fi
if [ "${1:-}" = "--explore" ]; then
  shift
  export COD_QA_EXPLORE=1
fi
export COD_QA_RECORD=1
result=0
sh /input/tests/support/electron/run.sh "$@" || result=$?
# Preserve the replay on assertion failure and propagate the original exit status.
clip=/output/replay.mp4
if [ ! -s "$clip" ] || [ -e /output/multiple ] || [ "$(stat -c%s "$clip")" -ge 10000000 ] ||
  ! ffmpeg -v error -xerror -i "$clip" -map 0:v:0 -f null -; then
  rm -f "$clip" /output/multiple
  echo "Expected one playable replay under 10 MB. Run one recording scenario." >&2
  exit 1
fi
exit "$result"
