#!/bin/sh
set -eu
if ! command -v git >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y --no-install-recommends git
fi
if [ "${1:-}" = "--ci" ]; then
  [ "$#" -eq 1 ] || { echo "Full preflight does not accept filters or retries" >&2; exit 2; }
  mkdir -p /work/jobs
  exec node /input/run-ci-preflight.mjs /input /output
fi
mkdir -p /work/app
cp -R /input/. /work/app/
cd /work/app
npm ci --prefer-offline --ignore-scripts --no-audit --no-fund --fetch-timeout=30000 --fetch-retries=1
node node_modules/electron/install.js
chown -R node:node /work /output
chown root:root node_modules/electron/dist/chrome-sandbox
chmod 4755 node_modules/electron/dist/chrome-sandbox
runuser -u node -- npm run typecheck
runuser -u node -- npm run build
runuser -u node -- node --test tests/providers/selection.test.ts tests/terminals/cwd.test.ts tests/browser/diagnostics.test.ts tests/browser/navigation.test.ts tests/browser/web-links.test.ts tests/keyboard/bindings.test.ts tests/state/navigation-model.test.ts tests/tooling/delivery-status.test.mjs tests/tooling/remote-runner.test.mjs
runuser -u node -- xvfb-run -a node check-sandbox.mjs
if [ "${1:-}" = "--services" ]; then
  shift
  set +e
  runuser -u node -- xvfb-run -a node tests/support/electron/run-services.mjs "$@"
  result=$?
  set -e
  if [ -d artifacts/services ]; then cp -R artifacts/services /output/; fi
  if [ -d artifacts/terminals ]; then cp -R artifacts/terminals /output/; fi
  exit "$result"
fi
exec runuser -u node -- xvfb-run -a ./node_modules/.bin/playwright test "$@" --workers=1 --reporter=list --output=/output/test-results
