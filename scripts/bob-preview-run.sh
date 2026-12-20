#!/bin/sh
# Runs one Bob quick preview inside braidstudio-bob@.service (no network, throwaway user).
# stdin: Bob script from scripts/bob_preview.py. stdout: PNG bytes, or a text line starting
# with BOB_ERROR. Bob is a third-party prebuilt binary; it is only ever started here.
set -u
BOB=/usr/local/lib/braidstudio/bob
umask 077
cd "${TMPDIR:-/tmp}" || { echo "BOB_ERROR no work directory"; exit 0; }
if "$BOB" eval --render preview.png - >log.txt 2>&1 && [ -s preview.png ]; then
  cat preview.png
else
  echo "BOB_ERROR"
  tail -c 1500 log.txt 2>/dev/null
fi
exit 0
