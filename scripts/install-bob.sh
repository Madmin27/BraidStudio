#!/bin/bash
# Installs the quick-preview renderer (Bob) and its sandboxed socket service. Run as root.
#   scripts/install-bob.sh [path/to/bob-linux-x86_64]
# Bob (https://github.com/bndrwe/bob, MIT) is a third-party prebuilt binary. It is not kept
# in this repository; the release below is pinned by SHA-256 and anything else is refused.
# Without an argument the pinned release is downloaded from GitHub.
set -euo pipefail
VERSION=v0.1.10
SHA256=9eb178a38ede664475ca8f418aff7edff4cf656fd2012c720fd19670e1b212fb
URL=https://github.com/bndrwe/bob/releases/download/$VERSION/bob-linux-x86_64
HERE=$(cd "$(dirname "$0")/.." && pwd)
DEST=/usr/local/lib/braidstudio
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
if [ $# -ge 1 ]; then cp -- "$1" "$TMP/bob"; else curl -fsSL --max-time 300 -o "$TMP/bob" "$URL"; fi
echo "$SHA256  $TMP/bob" | sha256sum -c --quiet || { echo "Bob binary does not match the pinned SHA-256; not installed" >&2; exit 1; }
install -d -m 755 "$DEST"
install -o root -g root -m 755 "$TMP/bob" "$DEST/bob"
install -o root -g root -m 755 "$HERE/scripts/bob-preview-run.sh" "$DEST/bob-preview-run.sh"
install -o root -g root -m 644 "$HERE/docs/braidstudio-bob.socket" /etc/systemd/system/braidstudio-bob.socket
install -o root -g root -m 644 "$HERE/docs/braidstudio-bob@.service" "/etc/systemd/system/braidstudio-bob@.service"
systemctl daemon-reload
systemctl enable --now braidstudio-bob.socket
systemctl restart braidstudio-bob.socket
echo "installed Bob $VERSION; socket: $(systemctl is-active braidstudio-bob.socket)"
