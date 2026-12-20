#!/usr/bin/env python3
"""Quick-preview adapter: shared braid geometry -> Bob scene script.

Reads {"recipe": ..., "material": ..., "preview": {...}} on stdin and writes a Bob
script (https://github.com/bndrwe/bob) on stdout. It is a display adapter like
render_braid.py, not a second braid engine: carrier paths, crossings and colours
come from braid_geometry.build_geometry unchanged.

The picture is a coarse stand-in for the Blender output. Each carrier is drawn as
a dark envelope sheet plus a few dozen parallel tubes instead of thousands of
filaments, so pattern and colour placement can be checked in seconds. It is not
a material or fibre-texture reference.

Bob itself never runs here; server.js sends this script to the sandboxed
braidstudio-bob socket service.
"""
import json
import math
import random
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from braid_geometry import build_geometry  # noqa: E402

DEFAULTS = {"filaments": 40, "step": 2, "ringSegments": 5, "spp": 32,
            "width": 64.0, "size": [1200, 440], "exposure": 0.5}
LIMITS = {"filaments": (8, 80), "step": (1, 6), "ringSegments": (3, 8), "spp": (4, 64)}


def linear(c):
    return c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4


def sink(v, amount):
    n = math.hypot(v[1], v[2]) or 1.0
    return (v[0], v[1] - v[1] / n * amount, v[2] - v[2] / n * amount)


def fmt(v):
    return "(%.3f,%.3f,%.3f)" % v


def build_script(request):
    recipe = request["recipe"]
    opt = request["material"].get("render", {})
    cfg = dict(DEFAULTS)
    cfg.update({k: v for k, v in (request.get("preview") or {}).items() if k in DEFAULTS})
    for key, (low, high) in LIMITS.items():
        cfg[key] = max(low, min(high, int(cfg[key])))
    geometry = build_geometry(recipe)
    scale = 16 / recipe["diameterMm"]  # same scene scale as render_braid.py
    reference = {k.lower(): v for k, v in opt.get("referenceColors", {}).items()}

    def colour(hex_value):
        key = hex_value.lower()
        if key in reference:
            return tuple(reference[key])
        return tuple(linear(int(key[i:i + 2], 16) / 255) for i in (1, 3, 5))

    drift = opt.get("filamentDriftMm", 0.05) * scale
    lines = ["# BraidStudio quick preview, %d carriers, %d tubes per carrier" % (geometry["carrierCount"], cfg["filaments"]),
             "smooth(60)"]
    palette = {}
    for yi, yarn in enumerate(geometry["yarns"]):
        vv = yarn["mesh"]["vertices"]
        verts = [(vv[j] * scale, vv[j + 1] * scale, vv[j + 2] * scale) for j in range(0, len(vv), 3)]
        rings = yarn["pathPointCount"]
        seg = len(verts) // rings
        ring_ids = list(range(0, rings, cfg["step"]))
        if ring_ids[-1] != rings - 1:
            ring_ids.append(rings - 1)

        def sample(r, u):
            st = math.acos(2 * u - 1) / math.pi * (seg - 1)
            j = min(seg - 2, int(st))
            t = st - j
            p, q = verts[r * seg + j], verts[r * seg + j + 1]
            return (p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t)

        c = colour(yarn["color"])
        material_index = palette.setdefault(yarn["color"].lower(), len(palette))
        width = math.dist(sample(0, 0), sample(0, 1))
        radius = width / (2 * cfg["filaments"]) * 1.12
        columns = 25
        rows = ["[" + ",".join(fmt(sink(sample(r, j / (columns - 1)), radius * 0.8)) for j in range(columns)) + "]"
                for r in ring_ids]
        lines.append("k%d = sheet(rows=[%s], t=%.3f) | mat(color=(%.3f,%.3f,%.3f), roughness=0.9)" % (
            yi, ",".join(rows), radius * 0.6, c[0] * .35, c[1] * .35, c[2] * .35))
        centre = [sample(r, .5) for r in range(rings)]
        arc = [0.0]
        for r in range(1, rings):
            arc.append(arc[-1] + math.dist(centre[r], centre[r - 1]))
        rng = random.Random(31 + yi)
        for k in range(cfg["filaments"]):
            u0 = (k + 0.5) / cfg["filaments"]
            rr = rng.uniform(.9, 1.1)
            phase = rng.uniform(0, math.tau)
            wavelength = rng.uniform(40, 90) * scale
            points = []
            for r in ring_ids:
                du = drift * math.sin(math.tau * arc[r] / wavelength + phase) / max(width, 1e-6)
                u = max(.004, min(.996, u0 + du))
                points.append(fmt(sink(sample(r, u), -(radius * rr))))
            lines.append('f%d_%d = tube([%s], r=%.4f, segs=%d) | mat("m%d", color=(%.3f,%.3f,%.3f), roughness=%.2f, aniso=%.2f, sheen=%.2f, ior=%.2f)' % (
                yi, k, ",".join(points), radius * rr, cfg["ringSegments"], material_index, c[0], c[1], c[2],
                opt.get("roughness", 0.21), opt.get("anisotropy", 0.8), opt.get("sheen", 0.1), opt.get("ior", 1.55)))

    light_scale = opt.get("lightScale", 4)
    length = geometry["length"] * scale
    view_width = min(float(cfg["width"]), length * .88)
    size = [max(200, min(1600, int(cfg["size"][0]))), max(120, min(1200, int(cfg["size"][1])))]
    distance = 400.0  # long lens stands in for Blender's orthographic camera
    # Bob's fov is vertical: derive it from the frame height that matches view_width.
    fov = 2 * math.degrees(math.atan(view_width * size[1] / size[0] / 2 / distance))
    key = 2600 * opt.get("keyStrength", 1) * light_scale * light_scale
    lines += [
        "ground(color=(0.62,0.64,0.66), roughness=0.9)",
        "camera(at=(0,%.2f,%.2f), look=(0,0,0), fov=%.3f)" % (-2 * distance / 35, distance, fov),
        'light("area", at=(%.1f,%.1f,%.1f), look=(0,0,7), power=%.0f, size=%.1f)' % (-10 * light_scale, 14 * light_scale, 26 * light_scale, key, 5 * light_scale),
        'light("area", at=(%.1f,%.1f,%.1f), look=(0,0,7), power=%.0f, size=%.1f)' % (14 * light_scale, -8 * light_scale, 20 * light_scale, 500 * light_scale * light_scale, 16 * light_scale),
        'light("area", at=(%.1f,%.1f,%.1f), look=(0,0,7), power=%.0f, size=%.1f)' % (4 * light_scale, 16 * light_scale, 8 * light_scale, 400 * light_scale * light_scale, 8 * light_scale),
        "world(color=(0.9,0.92,0.95), strength=%.2f)" % opt.get("worldStrength", 0.45),
        "render(size=(%d,%d), spp=%d, tonemap=none, bloom=0, exposure=%.2f)" % (size[0], size[1], cfg["spp"], float(cfg["exposure"])),
    ]
    return "\n".join(lines) + "\n"


def main():
    try:
        sys.stdout.write(build_script(json.loads(sys.stdin.read() or "{}")))
    except Exception as error:  # same contract as braid_geometry.py: JSON error on stderr
        sys.stderr.write(json.dumps({"error": str(error)}) + "\n")
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
