#!/usr/bin/env bash
# Installs Hera the two ways a consumer does and proves both load:
#   npm  <tarball> into an isolated directory: every subpath imported by plain Node
#        (test/consumers/node/check.mjs), five by bun, and the consumer type fixtures compiled
#        against the shipped declarations
#   git  this repository at HEAD, pinned by SHA: no build runs, bun reads src/
# <outdir> must be empty and outside this repository, or the consumers would resolve its node_modules.
#
# usage: scripts/check-consumers.sh <tarball> <outdir>
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <tarball> <outdir>" >&2
  exit 2
fi
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tarball="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
if [ -e "$2" ] && [ -n "$(ls -A "$2")" ]; then
  echo "refusing: $2 is not empty" >&2
  exit 1
fi
mkdir -p "$2"
out="$(cd "$2" && pwd)"
case "$out/" in
  "$repo"/*)
    echo "refusing: $out is inside the repository" >&2
    exit 1
    ;;
esac

# "name@version" for each named devDependency, at the version this repository tests with.
pinned() {
  node -p 'const d = require(process.argv[1]).devDependencies; process.argv.slice(2).map((n) => `${n}@${d[n]}`).join("\n")' \
    "$repo/package.json" "$@"
}

smoke='
import { HeraError } from "@sibylline-labs/hera/core";
import { HeraSchema } from "@sibylline-labs/hera/schema";
import { positiveInt } from "@sibylline-labs/hera/config/positive-int";
import { defineVerb } from "@sibylline-labs/hera/cli/manifest";
import { runPool } from "@sibylline-labs/hera/cli/pool";
import { HeraTui } from "@sibylline-labs/hera/tui";
import { HeraTest } from "@sibylline-labs/hera/testing";
const seen = [HeraError.notFound, HeraSchema.decode, positiveInt, defineVerb, runPool, HeraTui.run, HeraTest.runTest].map((f) => typeof f);
if (seen.some((t) => t !== "function")) throw new Error(`a subpath did not resolve: ${seen}`);
console.log(`bun ${Bun.version}: 7 subpaths load`);
'

# The lowest effect the manifest accepts, so both installs prove the floor.
effect_floor="$(node -p 'require(process.argv[1]).dependencies.effect.replace(/^\^/, "")' "$repo/package.json")"

echo "== npm: $(basename "$tarball")"
app="$out/npm"
mkdir -p "$app"
cd "$app"
echo '{"name":"consumer","private":true,"type":"module"}' > package.json
npm install --no-audit --no-fund --ignore-scripts --loglevel=error "$tarball" "effect@$effect_floor"
cp "$repo/test/consumers/node/check.mjs" check.mjs
printf '%s' "$smoke" > smoke.ts
node check.mjs
node -e 'if (typeof require("@sibylline-labs/hera/schema").HeraSchema.decode !== "function") process.exit(1)'
bun smoke.ts

# `agents` declares an older Pi range than the pinned one, so an npm consumer needs these overrides
# (docs/guides/agent.md); bun installs the set as it is.
node -e '
const fs = require("node:fs");
const pins = require(process.argv[1]).devDependencies;
const app = JSON.parse(fs.readFileSync("package.json", "utf8"));
const pi = Object.entries(pins).filter(([name]) => name.startsWith("@earendil-works/"));
app.overrides = { agents: Object.fromEntries(pi) };
fs.writeFileSync("package.json", JSON.stringify(app, null, 2));
' "$repo/package.json"
pinned agents @earendil-works/chord @earendil-works/pi-ai @earendil-works/pi-durable @earendil-works/pi-schema @earendil-works/pi-telemetry \
  typescript @cloudflare/workers-types @types/node @total-typescript/ts-reset |
  xargs npm install --no-audit --no-fund --ignore-scripts --loglevel=error
node check.mjs --peers
node check.mjs --peers --stub

for fixture in pure worker testing testing-do cli; do
  cp -R "$repo/test/consumers/$fixture" "$app/$fixture"
  ./node_modules/.bin/tsc -p "$fixture"
  echo "tsc: $fixture compiles"
done

echo "== git: $(git -C "$repo" rev-parse HEAD)"
app="$out/git"
mkdir -p "$app"
cd "$app"
printf '{"name":"consumer","private":true,"type":"module","dependencies":{"@sibylline-labs/hera":"git+file://%s#%s","effect":"%s"}}\n' \
  "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)" "$(git -C "$repo" rev-parse HEAD)" "$effect_floor" > package.json
bun install
printf '%s' "$smoke" > smoke.ts
bun smoke.ts
