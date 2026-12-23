#!/usr/bin/env bash
# Install the Archon App (Warcraft Logs, FF Logs, ...) for Linuxwolf's
# ow-electron runtime, which adds game detection and video recording to it.
#
#   tools/fetch-archon.sh [dest dir]
#
# Default dest: ~/.local/share/linuxwolf/apps/archon. The app ends up in
# <dest>/<version>/resources; run it with
#   runtime/ow-electron/bin/linuxwolf-run <dest>/<version>
#
# Source: Archon's official Linux AppImage, from its own update feed. The
# AppImage's sha512 is checked, then only its resources are unpacked.
# Needs: curl, openssl. Nothing downloaded here belongs in the repository.
set -euo pipefail

case "${1:-}" in -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac
for tool in curl openssl; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }
done
[[ "$(uname -m)" == x86_64 ]] || { echo "Archon only ships an x86_64 build" >&2; exit 2; }

feed="https://github.com/RPGLogs/Uploaders-archon/releases/latest/download"
dest="${1:-${XDG_DATA_HOME:-$HOME/.local/share}/linuxwolf/apps/archon}"

yml="$(curl -fsSL "$feed/latest-linux.yml")"
field() { sed -n "s/^$1: *//p" <<<"$yml" | head -1 | tr -d "'\""; }
version="$(field version)"
file="$(field path)"
sha512="$(field sha512)"
[[ "$version" =~ ^[0-9]+(\.[0-9]+)+$ && "$file" =~ ^[A-Za-z0-9._-]+\.AppImage$ && -n "$sha512" ]] \
  || { echo "unexpected contents in $feed/latest-linux.yml" >&2; exit 1; }

target="$dest/$version"
if [[ -f "$target/resources/app.asar" ]]; then
  echo "already installed: $target"
  exit 0
fi

mkdir -p "$dest"
tmp="$(mktemp -d "$dest/.download.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
echo "downloading Archon App $version"
curl -fL --progress-bar -o "$tmp/$file" "$feed/$file"
actual="$(openssl dgst -sha512 -binary "$tmp/$file" | openssl base64 -A)"
[[ "$actual" == "$sha512" ]] || { echo "sha512 mismatch, not installing" >&2; exit 1; }

echo "unpacking"
chmod 755 "$tmp/$file"
(cd "$tmp" && "./$file" --appimage-extract 'resources/*' >/dev/null && "./$file" --appimage-extract 'usr/share/icons/*' >/dev/null)
[[ -f "$tmp/squashfs-root/resources/app.asar" ]] || { echo "no app.asar in the AppImage" >&2; exit 1; }
mkdir -p "$tmp/app"
mv "$tmp/squashfs-root/resources" "$tmp/app/resources"
find "$tmp/squashfs-root/usr" -name archon.png -size +0 -exec cp {} "$tmp/app/icon.png" \; 2>/dev/null || true
rm -rf "$target"
mv "$tmp/app" "$target"
echo "installed to $target"
command -v gpu-screen-recorder >/dev/null || echo "for video recording also install gpu-screen-recorder and ffmpeg (Arch: sudo pacman -S gpu-screen-recorder ffmpeg)"
echo "run: runtime/ow-electron/bin/linuxwolf-run $target"
