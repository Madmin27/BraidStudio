"""Optional photo finish for a finished Blender output (not a geometry engine).

Input per view: the normal render B and the white pass W of the same scene
(scripts/render_braid.py with whitePass). The GPU image model redraws only W, so it
never sees carrier colours and cannot move them. Output = AI(W) * B/W in linear light:
fibre texture and lighting come from the model, colour ownership stays Blender's.

Usage: photo_finish.py <job dir>
Writes close_photo.png, rope_photo.png, photo-report.json; phase in photo-status.json.

This script runs unprivileged inside the web service. It never touches the GPU itself:
it hands the white pass to scripts/gpu_worker.py (another user, own systemd unit) through
the spool below and reads the result back without following links. Removing the request
directory acknowledges a finished request and cancels a running one, so every exit path
here, including SIGTERM, ends with that removal.
"""
import json, os, shutil, signal, sys, time
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

JOB = Path(sys.argv[1])
SPOOL = Path(os.environ.get('BRAID_GPU_WORK', '/var/lib/braidstudio-gpu'))
REQ, RES = SPOOL / 'is', SPOOL / 'cikti'
WORKER_START_SECONDS = 60      # the path unit starts the worker within a second or two
OVERALL_SECONDS = 75 * 60      # above the worker's own wait (60 min) + run (10 min) budgets
VIEWS = ['close', 'rope']


def phase(name, **extra):
    (JOB / 'photo-status.json').write_text(json.dumps(dict(phase=name, at=time.time(), **extra)))


def lin(im):
    return (np.asarray(im, dtype=np.float32) / 255) ** 2.2


def luma(a):
    return a @ np.array([.2126, .7152, .0722], dtype=np.float32)


def blur(a, sigma):
    im = Image.fromarray((np.clip(a, 0, 1) * 255 + .5).astype(np.uint8))
    return np.asarray(im.filter(ImageFilter.GaussianBlur(sigma)), dtype=np.float32) / 255


def merge(view):
    B = Image.open(JOB / f'{view}.png').convert('RGB')
    W = Image.open(JOB / f'{view}_white.png').convert('RGB')
    A = Image.open(JOB / f'{view}_ai.png').convert('RGB').resize(B.size, Image.LANCZOS)
    a = lin(A)
    ratio = (lin(B) + 1e-3) / (lin(W) + 1e-3)
    # Filament glints stay near white on dyed yarn instead of being tinted by the ratio.
    y = luma(a)
    glint = np.clip((y - blur(y, 6)) * 6, 0, 1)[..., None] * .35
    out = a * (ratio * (1 - glint) + glint)
    Image.fromarray((np.clip(out, 0, 1) ** (1 / 2.2) * 255 + .5).astype(np.uint8)).save(JOB / f'{view}_photo.png')


def read_nofollow(path, limit=64 * 1024 * 1024):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as handle:
        return handle.read(limit)


def run_gpu(view):
    name = f'{JOB.name}-{view}'
    req, res = REQ / name, RES / name
    W = Image.open(JOB / f'{view}_white.png').convert('RGB')
    size = tuple(max(256, round(v / 16) * 16) for v in W.size)
    shutil.rmtree(req, ignore_errors=True)
    req.mkdir(mode=0o750)
    try:
        W.resize(size, Image.LANCZOS).save(req / 'ref.png')
        (req / 'hazir').touch()             # marker last: the worker only takes complete requests
        phase('gpu_wait', view=view)
        begun = time.time()
        seen = None
        while True:
            time.sleep(1)
            try:
                status = json.loads(read_nofollow(res / 'durum.json', 65536))
            except (OSError, ValueError):
                status = None
            waited = time.time() - begun
            if status is None:
                if waited > WORKER_START_SECONDS:
                    raise RuntimeError('gpu_worker_missing')
                continue
            if status['state'] != seen:
                seen = status['state']
                phase(view if seen == 'calisiyor' else 'gpu_wait', view=view)
            if seen == 'hata':
                raise RuntimeError(str(status.get('error', 'gpu_failed')))
            if seen == 'bitti':
                (JOB / f'{view}_ai.png').write_bytes(read_nofollow(res / 'out.png'))
                return dict(view=view, waitSeconds=status.get('waitSeconds', 0), seconds=status.get('seconds', 0))
            if waited > OVERALL_SECONDS:
                raise RuntimeError('gpu_wait_timeout')
    finally:
        shutil.rmtree(req, ignore_errors=True)


def main():
    if not os.access(REQ, os.W_OK):
        raise RuntimeError('gpu_worker_missing')
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))   # runs the finally in run_gpu
    stats = []
    for view in VIEWS:
        stats.append(run_gpu(view))
        merge(view)
    (JOB / 'photo-report.json').write_text(json.dumps(dict(
        method='flux2-klein-4b reference redraw of white pass, colour ratio from Blender',
        aiProcessed=True, views=stats)))
    phase('done')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        phase('failed', error=str(error))
        raise
