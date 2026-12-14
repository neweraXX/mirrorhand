#!/usr/bin/env bash
# Invoke only through drun.sh; all paths refer to the Docker worktree mount.
set -euo pipefail
cd /work/web
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/tsc --noEmit -p scripts/tsconfig.json
cd /work
export TS_NODE_PROJECT=web/scripts/tsconfig.json
node --loader ./node_modules/ts-node/esm.mjs ./node_modules/mocha/bin/mocha.js --timeout 10000 web/scripts/chain.test.ts web/scripts/wallet.test.ts web/scripts/api.test.ts
node --loader ./node_modules/ts-node/esm.mjs web/scripts/build-browser.ts
