# Polyester output integration

User authorized live testing of the denoised candidate (approximately 80% visual
acceptance); git push is explicitly deferred. Final material acceptance is pending.

## Active paths

- `public/app.js` constructs both requests through `geometryPayload(calculateBraid())`.
- `server.js` normalizes both through `recipeAndMaterial()`; numeric inputs must be
  finite. `data/materials/polyester_satin.json` owns denier scale and render optics.
- Interactive preview: POST `/api/braid-geometry` -> `scripts/braid_geometry.py`.
- Finished output: POST `/api/renders`, poll GET `/api/renders/:id`, then PNG endpoints
  -> `scripts/render_braid.py` -> the SAME `build_geometry()` core.
- Three.js is explicitly a fast preview, not a pixel-equivalent copy of Cycles.
  Blender uses the C surface representation and OpenImageDenoise. It takes the
  actual input colors/ends/diameter/angle/width/flip/weave. There is no saved .blend
  file, proof image, alternate solver, fixed white/red-only recipe or study path
  in the runtime. The two original reference colors retain their reviewed linear
  values; other hex colors are converted from sRGB.

## Audit findings addressed

1. Reviewed images were offline proofs, absent from live browser pipeline. A real
   recipe-driven output action now exposes that renderer; no replacement image is
   silently overlaid on the interactive model.
2. Production polyester multiplied denier by 0.7. Scale is now 1 in the common
   profile, so both geometry consumers use the selected denier. Explicit 0.7
   mathematical calibration tests remain meaningful and unchanged.
3. Renderer recipes, palette and per-end grooves were hardcoded. Inputs now come
   from the shared request and palette. Diameter normalization is a uniform scene
   transform, including physical relief and filament radius.
4. NaN numeric input could reach the Python solver. It is rejected before spawning.
5. Concurrent heavy renders could exhaust resources. A reservation is acquired
   before the first await, one job runs at a time, and duplicates receive 429.
6. Historical repeat labels conflated over-under period and carrier return. They
   are now separate. The 16-carrier return remains 8 same-family blocks.
7. System Blender lacks OIDN. Runtime uses the SHA256-verified official 4.0.2
   installation at `/root/.cache/braid-render/blender-4.0.2-linux-x64/blender`.
   Override with BLENDER_BIN. It is an external deployment dependency, not in Git.

## Operational behavior

Jobs have UUIDs, fixed output names, a 10-minute kill timeout, 12 CPU threads, no
shell interpolation. Output stays outside public/ under ignored `.render-cache/`.
At most 16 jobs retained; older than six hours removed upon new submissions.
Cache clears on process restart; stale browser job ids report 404. UI shows the
submitted recipe, and control changes apply to the next job. Only polyester has
this appearance profile; Polip requests explicitly fail rather than silently using
polyester. Existing ports and service topology remain unchanged.

## Remaining limitations

- 192F and 180 surface curves per carrier are illustrative optical assumptions,
  not measured feed data. This is not volumetric calibration or complete collision
  validation. Surface gaps, filament regularity and sheen need further review.
- Crossing and rope share topology and section functions but not equal sampling
  density or camera framing. Do not infer visual equivalence from API identity.
- No browser frame-rate claim: an offline result can take minutes. Geometry tests
  and visually inspected renders remain separate evidence.
- Historical proofs and abandoned scripts are archived experiments, not active
  routes. They were not mass-deleted during this audit.

## Validation commands

`npm test`, `npm run check`, and `node scripts/render-integration-check.mjs` against
an isolated server. The integration check runs real Blender, asserts 400 on invalid
input, 429 for a simultaneous request, 409 for pending PNG, correct recipe and S/Z,
denoising enabled, and real PNG bytes. Browser desktop/mobile proof is separate.

## Executed validation — 2026-09-22

- Integration commit: `61343e6`; rollback branch
  `rollback/before-filament-live-20260922` points to `326f559`.
- Syntax checks passed; unified geometry suite passed all 12 tests, including
  the 16-carrier return after eight same-family blocks with both flip settings.
- Isolated real Blender/API check passed in 175.25 seconds, including input
  rejection, concurrency reservation, pending-image handling and PNG output.
- Production HTTPS browser test completed a real render in 243.78 seconds with
  16 carriers, 16 mm, 45 degrees, 25 ends of 1000D and the actual two-red-carrier
  UI palette. Desktop and mobile checks passed without page errors or overflow.
  Evidence: `proofs/filament-live/report.json` and `render-report.json`.
- Live HTML, JavaScript and CSS bytes match deployed files; hashes are recorded
  in `proofs/filament-live/assets.json`. Only braidstudio.service was restarted.
- The live test exposed a stale preview recipe after changing inputs and directly
  requesting a realistic output. The output action now refreshes the preview too.
  A separate UI regression check reused the completed real job (no second Blender
  run), asserting 16 mm and 45 degrees in the refreshed preview. Evidence:
  `proofs/filament-live-synced/report.json` and desktop/mobile screenshots.
- This verifies local-server access through the production HTTPS URL, not an
  independent external-network availability test. Visual approval remains about
  80 percent per the user; physical calibration and final acceptance remain open.
- Changes are committed locally. No Git push was performed.

## Preview reflection correction

User clarified that excessive oily reflection concerned the fast Three.js preview,
not the Blender output. In polyester preview optics, specularIntensity and sheen
are now zero for both base and light-carrier overrides. Lighting, filament normal
detail, geometry and the complete Blender render profile are unchanged.
Rollback: `f2c3a09`. Twelve geometry/profile tests passed. Production HTTPS
normal/close/mobile evidence is under `proofs/preview-no-reflection/`.
The initial offline no-reflection Blender experiment was stopped after the
clarification and was never applied to the runtime profile. No Git push.

## Optional GPU photo finish — 2026-11-25

`POST /api/renders/:id/photo` on a completed job queues one photo finish (one at a
time, at most five waiting). Steps: Blender white pass (`whitePass`, CPU, shares the
single-render reservation) -> `scripts/photo_finish.py` redraws the white pass with
FLUX.2-klein from `/opt/yerel-ai` under `araclar/gpu-kilit.sh` (through the GPU worker,
user `yerelai`) -> output = AI(white) * Blender colour ratio in linear light. The model
never receives carrier colours. Results: `rope_photo.png`, `close_photo.png`.
`GET /api/renders/:id` reports `photo.status/phase/position/etaSeconds`; rendering
jobs report `phase/elapsedSeconds/etaSeconds`. Estimates are moving averages and do
not include waiting for other GPU work (video jobs can hold the card for long).
Fibre texture is AI-generated and illustrative; geometry may deviate by a few pixels.
External dependency: `/opt/yerel-ai` and the GPU worker units; spool not writable -> 503.

### Hardening after team review and privilege split — 2026-11-25

No part runs as root. The web service (`docs/braidstudio.service`) runs as `minn` with
NoNewPrivileges and ProtectSystem=strict; Blender is `/opt/blender-4.0.2-linux-x64`
(BLENDER_BIN). The GPU step is a separate unit pair (`docs/braidstudio-gpu.path`,
`docs/braidstudio-gpu.service`, user `yerelai`) running `scripts/gpu_worker.py` from its
installed copy `/usr/local/lib/braidstudio/`; install or update with
`scripts/install-gpu-worker.sh`. The two sides share only the spool
`/var/lib/braidstudio-gpu/{is,cikti}`: `scripts/photo_finish.py` writes a request
(`ref.png`, then `hazir`), the worker answers with `durum.json` and `out.png`. Removing
the request directory acknowledges or cancels; the web service clears leftovers at start.
The worker owns the budgets (60 min waiting for the shared card, 10 min per view), stops
its child process group and removes only a lock naming its own output path. Global caps
6/hour and 30/day (`PHOTO_MAX_PER_HOUR`, `PHOTO_MAX_PER_DAY`); `touch .photo-kapali`
disables the feature without restart. Not changed (owner decision): the shared
`gpu-kilit.sh` protocol is still non-atomic, the endpoint is still unauthenticated.

## Quick preview (Bob) — 2026-12-20

`POST /api/previews` takes the same recipe body as `/api/renders` and answers with one
PNG (1200 x 440, about 8-10 s on this host) or a JSON error. One preview at a time
(429 while busy), global cap `PREVIEW_MAX_PER_HOUR` (default 120), `touch .onizleme-kapali`
switches it off without restart. Polyester only, like the Blender output.

Path: `scripts/bob_preview.py` (display adapter over `braid_geometry.build_geometry`,
no second braid engine) writes a scene script for Bob (https://github.com/bndrwe/bob,
MIT): per carrier one dark envelope sheet plus 40 parallel tubes. `server.js` sends the
script to the unix socket `/run/braidstudio-bob.sock`; systemd starts
`braidstudio-bob@.service` per connection, which runs Bob and returns the PNG.

What it is for: checking pattern and colour placement in seconds. What it is not: a
material, sheen or fibre-texture reference. Measured on the 16-carrier proof recipe
(close view): Blender live profile 89 s, Bob at 150 tubes/carrier 72 s and visibly
coarser, Bob at 50 tubes 19 s. So Bob does not replace the Blender output; it is only
used at the coarse setting.

Trust boundary: Bob is a third-party prebuilt binary; its source language (Rattle) could
not be built here, so the binary is not verified against its source. It is therefore not
kept in this repository and never runs in the web process. `scripts/install-bob.sh`
installs release v0.1.10 only if its SHA-256 matches the pinned value, and the unit runs
it with DynamicUser, PrivateNetwork, ProtectSystem=strict, ProtectHome, no capabilities
and `systemd-analyze security` exposure 0.4. Observed under strace before integration:
reads only the given script, writes only the requested outputs, no network calls.
Socket missing or refused -> 503 "not installed"; the rest of the app is unaffected.
