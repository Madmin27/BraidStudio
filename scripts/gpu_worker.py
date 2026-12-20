#!/usr/bin/env python3
"""GPU worker of the BraidStudio photo finish. Not part of the web service.

Runs as the GPU user (yerelai) from braidstudio-gpu.service, started by
braidstudio-gpu.path whenever the request spool is not empty. The web service runs as
another unprivileged user and talks to this worker only through the spool:

  /var/lib/braidstudio-gpu/is/<job>-<view>/     written by the web user: ref.png, then `hazir`
  /var/lib/braidstudio-gpu/cikti/<job>-<view>/  written here: durum.json, out.png, log.txt

Removing the request directory is both the acknowledgement of a finished request and the
way to cancel a running one. Nothing from the request reaches a command line except the
view name (close|rope) and the image size; the prompt is fixed here.
The installed copy is /usr/local/lib/braidstudio/gpu_worker.py (scripts/install-gpu-worker.sh).
"""
import json, os, re, shutil, signal, subprocess, sys, time
from pathlib import Path
from PIL import Image

SPOOL = Path('/var/lib/braidstudio-gpu')
REQ, RES = SPOOL / 'is', SPOOL / 'cikti'
AI = Path('/opt/yerel-ai')
SD = AI / 'src/stable-diffusion.cpp/build/bin/sd-cli'
LOCK = AI / 'araclar/gpu-kilit.sh'          # shared GPU queue lock with gorsel-mcp
LOCKFILE = AI / 'cikti/gpu-kilit'
MODELS = AI / 'models'
NAME = re.compile(r'^[a-f0-9-]{36}-(close|rope)$')
WAIT_BUDGET = 60 * 60    # other GPU work (video jobs) may hold the card for a long time
RUN_BUDGET = 10 * 60     # one view measured at ~2.5 min
YIELD_SECONDS = 8        # no lock held: lets a waiting gorsel-mcp job go first
ACK_SECONDS = 180
PROMPT = ('Keep this image exactly the same: the same braided white cord, every strand in the same '
          'position and shape, same camera and framing, same grey background. Only change the surface '
          'so it looks like a real {kind} of white multifilament polyester yarn: {detail}, '
          'soft satin sheen, a few tiny stray fibers.')
VIEWS = {'close': ('macro photograph', 'thousands of fine individual filaments'),
         'rope': ('photograph', 'fine individual filaments')}
child = None


def drop_own_lock():
    """Remove the shared lock only when it was written for one of our output paths."""
    try:
        fd = os.open(LOCKFILE, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as handle:
            mine = (str(RES) + '/').encode() in handle.read(8192)
        if mine:
            os.unlink(LOCKFILE)
    except OSError:
        pass


def stop_child():
    global child
    if child is None:
        return
    if child.poll() is None:
        for sig, grace in ((signal.SIGTERM, 10), (signal.SIGKILL, 5)):
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                break
            try:
                child.wait(grace)
                break
            except subprocess.TimeoutExpired:
                pass
        time.sleep(1)
        try:
            os.killpg(child.pid, signal.SIGKILL)   # stragglers of the group, e.g. sd-cli after the lock script
        except ProcessLookupError:
            pass
    drop_own_lock()
    child = None


def run(req, res, view, width, height, state):
    """Returns 'ok', 'cancelled' or an error code."""
    global child
    kind, detail = VIEWS[view]
    cmd = [str(LOCK), str(SD),
           '--diffusion-model', str(MODELS / 'flux2/flux-2-klein-4b-Q8_0.gguf'),
           '--llm', str(MODELS / 'zimage/Qwen3-4B-Instruct-2507-Q8_0.gguf'),
           '--vae', str(MODELS / 'flux2/flux2-vae.safetensors'),
           '--offload-to-cpu', '--mmap', '--flash-attn', 'on', '--sampling-method', 'euler',
           '--steps', '4', '--cfg-scale', '1.0', '-W', str(width), '-H', str(height), '-s', '23',
           '-r', str(res / 'ref.png'), '-p', PROMPT.format(kind=kind, detail=detail),
           '-o', str(res / 'out.png')]
    state('bekliyor')
    for _ in range(YIELD_SECONDS):
        if not req.exists():
            return 'cancelled'
        time.sleep(1)
    log_path = res / 'log.txt'
    with open(log_path, 'ab') as log:
        size0 = log.tell()
        queued = time.time()
        started = None
        child = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True,
                                 env={'HOME': str(AI), 'PATH': '/usr/bin:/bin'})
        try:
            while child.poll() is None:
                time.sleep(1)
                now = time.time()
                if not req.exists():
                    return 'cancelled'
                if started is None:
                    if log_path.stat().st_size > size0:   # the lock script is silent; output means sd-cli runs
                        started = now
                        state('calisiyor')
                    elif now - queued > WAIT_BUDGET:
                        return 'gpu_wait_timeout'
                elif now - started > RUN_BUDGET:
                    return 'gpu_run_timeout'
            code = child.returncode
        finally:
            stop_child()
    if code != 0 or not (res / 'out.png').is_file():
        return 'gpu_failed'
    state('bitti', waitSeconds=(started or queued) - queued, seconds=time.time() - (started or queued))
    return 'ok'


def handle(req):
    res = RES / req.name
    shutil.rmtree(res, ignore_errors=True)
    res.mkdir(mode=0o750)

    def state(name, **extra):
        tmp = res / 'durum.tmp'
        tmp.write_text(json.dumps(dict(state=name, at=time.time(), **extra)))
        os.replace(tmp, res / 'durum.json')

    result = 'bad_request'
    try:
        # Own copy of the reference, read without following links and with a size cap.
        fd = os.open(req / 'ref.png', os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as handle_in:
            data = handle_in.read(16 * 1024 * 1024 + 1)
        if len(data) <= 16 * 1024 * 1024:
            (res / 'ref.png').write_bytes(data)
            with Image.open(res / 'ref.png') as image:
                width, height = image.size
                ok = image.format == 'PNG' and all(256 <= v <= 1600 and v % 16 == 0 for v in (width, height))
            if ok:
                view = req.name.rsplit('-', 1)[1]
                result = run(req, res, view, width, height, state)
                if result == 'gpu_failed':             # one retry, e.g. Vulkan device lost
                    result = run(req, res, view, width, height, state)
    except Exception:
        result = 'gpu_failed' if result != 'bad_request' else result
    if result not in ('ok', 'cancelled'):
        state('hata', error=result)
    deadline = time.time() + ACK_SECONDS
    while result != 'cancelled' and req.exists() and time.time() < deadline:
        time.sleep(1)
    shutil.rmtree(res, ignore_errors=True)


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))   # runs the finally blocks
    drop_own_lock()                                            # left by a hard-killed previous run
    for old in RES.iterdir():
        if not (REQ / old.name).exists():
            shutil.rmtree(old, ignore_errors=True)
    handled = set()
    try:
        while any(REQ.iterdir()):          # empty spool: exit, the path unit starts us on the next request
            todo = sorted((d for d in REQ.iterdir() if NAME.match(d.name) and d.name not in handled
                           and d.is_dir() and not d.is_symlink() and (d / 'hazir').exists()),
                          key=lambda d: d.stat().st_mtime)
            if not todo:
                time.sleep(2)
                continue
            handle(todo[0])
            handled.add(todo[0].name)
    finally:
        stop_child()


if __name__ == '__main__':
    main()
