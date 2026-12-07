#!/usr/bin/env bash
# Only the scoped GitHub Actions token is used; unrelated release workflows
# and the old updater must not see an incomplete cutover.
set -euo pipefail
[[ "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_REF" == refs/heads/main ]]
[[ "$RELEASE_PHASE" == draft || "$RELEASE_PHASE" == promote ]]
[[ "$BUILD_SHA" =~ ^[0-9a-f]{40}$ && "$EXTENSION_RUN" =~ ^[0-9]+$ ]]
tag=v5.7.0
stage=$1
[[ -d "$stage" && "$GITHUB_SHA" == "$BUILD_SHA" ]]
[[ "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" == "$BUILD_SHA" ]]
[[ "$(gh api "repos/$GITHUB_REPOSITORY/releases/latest" --jq .tag_name)" == desktop-v5.6.1 ]]

gh run view "$EXTENSION_RUN" --json event,workflowName,headSha,headBranch,conclusion,jobs |
  jq -e --arg sha "$BUILD_SHA" '
    .workflowName == "Browser Extension" and .event == "workflow_dispatch" and
    .headSha == $sha and .headBranch == "main" and .conclusion == "success" and
    any(.jobs[]; .name == "chrome" and .conclusion == "success") and
    any(.jobs[]; .name == "safari" and .conclusion == "success" and any(.steps[];
        .name == "Sign and notarize the Safari distribution" and .conclusion == "success")) and
    any(.jobs[]; .name == "Attach to release" and .conclusion == "skipped")' >/dev/null

gh run download "$EXTENSION_RUN" --name OpenReader-Chrome --dir "$stage"
gh run download "$EXTENSION_RUN" --name OpenReader-Safari --dir "$stage"
test "$(unzip -p "$stage/OpenReader-Chrome.zip" manifest.json | jq -r .version)" = 5.7.0
test -s "$stage/OpenReader-Safari.dmg"
# The activation marker is private until all staged companions become public.
printf '%s\n' '{"version":"5.7.0","manual":true}' > "$stage/desktop-manual-update.json"
[[ "$(find "$stage" -type f | wc -l)" -eq 33 ]]

if [[ "$RELEASE_PHASE" == draft ]]; then
  cat > notes.md <<'NOTES'
## OpenReader Desktop 5.7.0

Moving from Desktop 5.6.x? Close OpenReader Desktop and download the 5.7.0
installer once. Keep your OpenReader data folder; the new app uses the same
library. Future updates are automatic again. The Swift app is separate.

- macOS: replace the old Desktop app using the 5.7.0 DMG. Leave the Swift app installed.
- Windows: remove the old Desktop app, keeping its data, then install the 5.7.0 EXE.
- Linux: replace your AppImage or install the matching 5.7.0 Debian package.

For Desktop, choose a file whose name starts with OpenReader-Desktop-5.7.0-.
The 5.6.1 files below are for older automatic updaters and aren't the new app.

The Chrome and notarized Safari extension downloads are attached separately.
NOTES
  gh release create "$tag" "$stage"/* --repo "$GITHUB_REPOSITORY" --target "$BUILD_SHA" --draft --title 'OpenReader 5.7.0' --notes-file notes.md
else
  gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft,targetCommitish,assets > draft.json
  python3 - "$stage" "$BUILD_SHA" <<'PY'
import hashlib
import json
from pathlib import Path
import sys

source, sha = Path(sys.argv[1]), sys.argv[2]
draft = json.loads(Path("draft.json").read_text())
assert draft["isDraft"] and draft["targetCommitish"] == sha
files = {p.name: p for p in source.iterdir()}
assert set(files) == {asset["name"] for asset in draft["assets"]}
for asset in draft["assets"]:
    file = files[asset["name"]]
    assert asset["state"] == "uploaded" and asset["size"] == file.stat().st_size, file
    with file.open("rb") as content:
        assert asset["digest"] == "sha256:" + hashlib.file_digest(content, "sha256").hexdigest(), file
PY
  gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false --latest
fi
