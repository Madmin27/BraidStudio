import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const material = JSON.parse(readFileSync(root + "data/materials/polyester_satin.json", "utf8"));
const recipe = {
  mode: "rope", visibleRows: 12, baseColor: "#f6f5ee", carrierCount: 8, diameterMm: 10, braidAngle: 40,
  strandWidthScale: 1, filamentCount: 25, denier: 1000, materialProfileId: "polyester_satin",
  crossingMode: "diamond", flip: false, denierScale: 1,
  carriers: Array.from({ length: 8 }, (_, i) => ({ no: i + 1, color: i === 0 ? "#bb0615" : "#f6f5ee" }))
};
function adapter(preview) {
  return spawnSync("python3", ["-B", root + "scripts/bob_preview.py"], {
    input: JSON.stringify({ recipe, material, preview }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024
  });
}

test("quick preview script draws every carrier from the shared geometry", () => {
  const run = adapter({ filaments: 10, step: 4 });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split("\n");
  assert.equal(lines.filter(line => /^k\d+ = sheet\(/.test(line)).length, 8);
  assert.equal(lines.filter(line => /^f\d+_\d+ = tube\(/.test(line)).length, 80);
  assert.equal(lines.filter(line => line.startsWith("camera(")).length, 1);
  assert.match(run.stdout, /render\(size=\(1200,440\), spp=32/);
});

test("quick preview keeps carrier colours and clamps its settings", () => {
  const run = adapter({ filaments: 100000, spp: 100000, step: 4 });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split("\n");
  assert.equal(lines.filter(line => /^f0_\d+ = tube\(/.test(line)).length, 80);
  assert.match(run.stdout, /spp=64/);
  // carrier 1 is the red one; no other carrier may use its material slot
  const slot = /mat\("(m\d+)"/.exec(lines.find(line => line.startsWith("f0_0 = ")))[1];
  const others = lines.filter(line => /^f[1-7]_\d+ = /.test(line) && line.includes(`mat("${slot}"`));
  assert.equal(others.length, 0);
});

test("quick preview fails cleanly on an invalid recipe", () => {
  const run = spawnSync("python3", ["-B", root + "scripts/bob_preview.py"], { input: "{}", encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /"error"/);
});
