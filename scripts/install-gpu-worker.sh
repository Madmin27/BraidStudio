#!/bin/bash
# Installs or updates the GPU worker (run as root, idempotent). Re-run after editing
# scripts/gpu_worker.py or docs/braidstudio-gpu.{service,path}.
set -euo pipefail
cd "$(dirname "$0")/.."
install -d -o root -g root -m 755 /var/lib/braidstudio-gpu /usr/local/lib/braidstudio
install -d -o minn -g yerelai -m 2750 /var/lib/braidstudio-gpu/is       # web user writes, GPU user reads
install -d -o yerelai -g minn -m 2750 /var/lib/braidstudio-gpu/cikti    # GPU user writes, web user reads
install -o root -g root -m 755 scripts/gpu_worker.py /usr/local/lib/braidstudio/gpu_worker.py
install -o root -g root -m 644 docs/braidstudio-gpu.service docs/braidstudio-gpu.path /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now braidstudio-gpu.path
systemctl try-restart braidstudio-gpu.service
