#!/usr/bin/env bash
set -euo pipefail

root=$(git rev-parse --show-toplevel)
cd "$root"
output=${1:?Pass an absolute path for the reviewer source ZIP}
[[ "$output" == /* && "$output" == *.zip && ! -e "$output" ]]
version=$(node -p "require('./packages/browser-extension/dist/firefox/manifest.json').version")
revision=$(git rev-parse HEAD)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# Only tracked build inputs from the same commit as the submitted bundle.
git archive HEAD -- LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml patches postcss.config.mjs tsconfig.json \
  scripts/collect-acknowledgements.mjs scripts/acknowledgements \
  desktop/src/protocol.mjs public/figtree-OFL.txt \
  packages/{bootstrap,compute-worker,database,runtime-config,tts,ui,browser-extension}/package.json \
  packages/{tts,ui}/src packages/browser-extension/{article-player.html,index.html,artwork,scripts,src} \
  src/app/fonts src/components/player \
  src/lib/{client,shared} src/types/tts.ts | tar -xf - -C "$stage"

cat > "$stage/MOZILLA-BUILD.md" <<EOF
# Build OpenReader Firefox $version for review

Source commit: $revision. Build environment: $(uname -s) $(uname -m),
Node.js $(node --version), pnpm $(pnpm --version).

Install the same Node.js and pnpm versions. From this extracted directory run:

\`\`\`sh
unset OPENREADER_EXTENSION_USE_APP_VERSION
pnpm install --frozen-lockfile
RELEASE_TAG='${RELEASE_TAG:-}' node packages/browser-extension/scripts/build.mjs firefox
\`\`\`

The extension output is packages/browser-extension/dist/firefox/.
Compare it to the submitted extension (excluding Mozilla's signature files).
Use the same OS and architecture for matching rendered icons.
EOF

(cd "$stage" && zip -qr "$output" .)
unzip -tq "$output"
