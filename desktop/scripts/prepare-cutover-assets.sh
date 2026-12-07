#!/usr/bin/env bash
# Assemble release assets on disk only. No GitHub uploads or tags.
# The two source directories are already assembled, one file per channel.
set -euo pipefail
test "$#" -eq 3
legacy=$1
modern=$2
output=$3
test -d "$legacy" && test -d "$modern" && test ! -e "$output"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for mode in legacy modern; do
  mkdir "$work/$mode"
  dir=${!mode}
  prefix=latest
  [[ "$mode" != modern ]] || prefix=latest-desktop
  for suffix in '' -mac -linux -linux-arm64; do
    channel="$prefix$suffix.yml"
    yq -o=json '.' "$dir/$channel" > "$work/$mode/$channel.json"
  done
done

python3 - "$work" "$legacy" "$modern" "$output" <<'PY'
import base64
import hashlib
import json
from pathlib import Path
import shutil
import sys

temp, legacy, modern, output = map(Path, sys.argv[1:])
variants = {
    '': ('arm64.exe', 'x64.exe'),
    '-mac': ('arm64.dmg', 'arm64.zip'),
    '-linux': ('amd64.deb', 'x86_64.AppImage'),
    '-linux-arm64': ('arm64.deb', 'arm64.AppImage'),
}
extra = ('arm64.exe.blockmap', 'x64.exe.blockmap', 'arm64.zip.blockmap')
inventory = {}
for mode, source, version, prefix in [
    ('legacy', legacy, '5.6.1', 'latest'),
    ('modern', modern, '5.7.0', 'latest-desktop'),
]:
    def put(name):
        asset = source / name
        if not asset.is_file() or asset.is_symlink() or asset.stat().st_size <= 0 or name in inventory:
            raise SystemExit(f'Invalid, missing, or duplicate asset: {asset}')
        inventory[name] = asset
        return asset

    for suffix, platform in variants.items():
        file = prefix + suffix + '.yml'
        meta = json.loads((temp / mode / (file + '.json')).read_text())
        expected = {f'OpenReader-Desktop-{version}-{name}' for name in platform}
        entries = meta.get('files', [])
        if meta.get('version') != version or len(entries) != len(expected) or {f.get('url') for f in entries} != expected:
            raise SystemExit(f'Unexpected package targets in {file}')
        for entry in entries:
            asset = put(entry['url'])
            with asset.open('rb') as src:
                digest = base64.b64encode(hashlib.file_digest(src, 'sha512').digest()).decode()
            if digest != entry.get('sha512') or entry.get('size') != asset.stat().st_size:
                raise SystemExit(f'Invalid manifest digest or size: {asset}')
        # Old electron-updater versions may still use these compatibility keys.
        if 'path' in meta and meta.get('sha512') != {f['url']: f['sha512'] for f in entries}.get(meta['path'], False):
            raise SystemExit(f'Invalid top-level path or digest: {file}')
        put(file)
    for name in extra:
        put(f'OpenReader-Desktop-{version}-{name}')
output.mkdir()
for name, source in inventory.items():
    shutil.copyfile(source, output / name)
print(f'Verified and staged {len(inventory)} assets: four legacy feeds and four new feeds. No publication.')
PY
