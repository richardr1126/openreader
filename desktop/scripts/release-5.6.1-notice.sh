#!/usr/bin/env bash
set -euo pipefail

# Run with GitHub's repository token, which doesn't trigger other release
# workflows. A Desktop-only ref also avoids the regular v* Docker/tag jobs.
tag=desktop-v5.6.1
[[ "$GITHUB_REF_NAME" == desktop/5.6.1-notice && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$NOTICE_RUN_ID" =~ ^[0-9]+$ && "$NOTICE_SHA" =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$NOTICE_SHA" HEAD
# The authorized tag must already exist and point at the tested build.
# GitHub's workflow token cannot create a tag at a workflow-changing commit.
test "$(git ls-remote --exit-code --refs origin "refs/tags/$tag" | cut -f1)" = "$NOTICE_SHA"
gh run view "$NOTICE_RUN_ID" --repo "$GITHUB_REPOSITORY" --json event,headSha,headBranch,conclusion,jobs |
  jq -e --arg sha "$NOTICE_SHA" '
    .event == "workflow_dispatch" and .headBranch == "desktop/5.6.1-notice" and
    .headSha == $sha and .conclusion == "success" and
    ([.jobs[] | select(.conclusion == "success") | .name] | sort) ==
      ["macos-15","ubuntu-24.04","ubuntu-24.04-arm","windows-11-arm","windows-2025"] and
    any(.jobs[]; .name == "macos-15" and any(.steps[];
        .name == "Package, sign and notarize" and .conclusion == "success"))' >/dev/null

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
gh run download "$NOTICE_RUN_ID" --repo "$GITHUB_REPOSITORY" --pattern 'openreader-desktop-*' --dir artifacts
mkdir assets
find artifacts -type f ! -name 'latest*.yml' -exec mv -n -t assets {} +
test -z "$(find artifacts -type f ! -name 'latest*.yml')"
for feed in latest.yml latest-mac.yml latest-linux.yml latest-linux-arm64.yml; do
  sources=(artifacts/*/"$feed")
  test -f "${sources[0]}"
  yq eval-all '. as $item ireduce ({}; . *+ $item)' "${sources[@]}" > "assets/$feed"
  test "$(yq '.version' "assets/$feed")" = 5.6.1
  test "$(yq '.files | length' "assets/$feed")" = 2
  yq -o=json '.' "assets/$feed" | python3 -c '
import base64, hashlib, json, pathlib, re, sys
for entry in json.load(sys.stdin)["files"]:
    name = entry["url"]
    assert re.fullmatch(r"OpenReader-Desktop-5\.6\.1-[A-Za-z0-9_]+\.(?:zip|dmg|exe|AppImage|deb)", name), name
    asset = pathlib.Path("assets", name)
    assert asset.stat().st_size == entry["size"], name
    with asset.open("rb") as fp:
        digest = base64.b64encode(hashlib.file_digest(fp, "sha512").digest()).decode()
    assert digest == entry["sha512"], name
'
done
for required in arm64.dmg arm64.zip arm64.exe x64.exe arm64.AppImage x86_64.AppImage arm64.deb amd64.deb; do
  test -s "assets/OpenReader-Desktop-5.6.1-$required"
done

if [[ "$PUBLISH_NOTICE" == true ]]; then
  gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft,assets > draft.json
  python3 - <<'PY'
import hashlib, json, pathlib
draft = json.loads(pathlib.Path("draft.json").read_text())
assert draft["isDraft"]
local = {p.name: p for p in pathlib.Path("assets").iterdir()}
assert set(local) == {a["name"] for a in draft["assets"]}
for a in draft["assets"]:
    path = local[a["name"]]
    with path.open("rb") as fp:
        assert a["digest"] == "sha256:" + hashlib.file_digest(fp, "sha256").hexdigest(), path
    assert a["size"] == path.stat().st_size, path
PY
  gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false --latest
else
  cat > notes.md <<'NOTES'
OpenReader Desktop 5.6.1 is a notice-only update for macOS, Windows, and Linux.
It keeps the existing Desktop identity, library, and automatic updates. When
Desktop 5.7.0 is available, it will explain the one-time download needed to
switch to the new identity. You can continue using 5.6.1 until you're ready.

This release does not change the browser extension, iOS, web app, or server.
NOTES
  gh release create "$tag" assets/* --repo "$GITHUB_REPOSITORY" --verify-tag --draft --title 'OpenReader Desktop 5.6.1' --notes-file notes.md
fi
