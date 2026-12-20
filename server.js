import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { appendFile, mkdir, readFile, readdir, writeFile, rm, access, constants as fsConstants } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const publicDir = join(rootDir, "public");
const materialDir = join(rootDir, "data", "materials");
const geometryScript = join(rootDir, "scripts", "braid_geometry.py");
const runtimeAuditDir = join(rootDir, "audit");
const runtimeAuditFile = join(runtimeAuditDir, "runtime-files.jsonl");
const port = Number(process.env.PORT || 3017);
const host = process.env.HOST || "127.0.0.1";

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function inRange(value, minimum, maximum) {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

function validateMaterialProfile(profile, source) {
  if (!/^[a-z0-9_]+$/.test(profile?.materialProfileId || "")) {
    throw new Error(`invalid_material_profile_id:${source}`);
  }
  if (!profile.displayName || !inRange(profile.denierScale, .4, 1.2)) {
    throw new Error(`invalid_material_profile:${source}`);
  }
  for (const key of ["roughness", "sheen", "sheenRoughness", "specularIntensity", "anisotropy"]) {
    if (!inRange(profile.optics?.[key], 0, 1)) {
      throw new Error(`invalid_material_optics:${source}:${key}`);
    }
  }
  return profile;
}

async function loadMaterialProfiles() {
  const files = (await readdir(materialDir)).filter((file) => file.endsWith(".json")).sort();
  const profiles = await Promise.all(files.map(async (file) => {
    const profile = JSON.parse(await readFile(join(materialDir, file), "utf8"));
    return validateMaterialProfile(profile, file);
  }));
  if (new Set(profiles.map((profile) => profile.materialProfileId)).size !== profiles.length) {
    throw new Error("duplicate_material_profile_id");
  }
  if (!profiles.some((profile) => profile.materialProfileId === "polyester_satin")) {
    throw new Error("polyester_satin_profile_missing");
  }
  return profiles;
}

async function auditRuntime(event) {
  try {
    await mkdir(runtimeAuditDir, { recursive: true });
    await appendFile(runtimeAuditFile, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch (error) {
    console.error("runtime_audit_failed", error.message);
  }
}

function jsonResponse(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

async function readRequestJson(req, limitBytes = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      throw Object.assign(new Error("payload_too_large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("invalid_json"), { statusCode: 400 });
  }
}

function normalizeGeometryPayload(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('invalid_recipe'),{statusCode:400});
  const carrierCount = Number(body.carrierCount ?? 16);
  if (!Number.isInteger(carrierCount) || carrierCount < 8 || carrierCount > 48 || carrierCount % 2) {
    throw Object.assign(new Error("carrier_count_must_be_even"), { statusCode: 400 });
  }
  for (const key of ['visibleRows','diameterMm','braidAngle','strandWidthScale','filamentCount','denier']) {
    if (body[key] !== undefined && !Number.isFinite(Number(body[key]))) {
      throw Object.assign(new Error('invalid_numeric_parameter'), {statusCode:400});
    }
  }
  const validHex = (value, fallback) => /^#[0-9a-f]{6}$/i.test(String(value || "")) ? String(value) : fallback;
  return {
    mode: body.mode === "crossing" ? "crossing" : "rope",
    visibleRows: Math.max(8, Math.min(30, Number(body.visibleRows || 30))),
    baseColor: validHex(body.baseColor, "#59ee78"),
    carrierCount,
    diameterMm: Math.max(4, Math.min(80, Number(body.diameterMm || 16))),
    braidAngle: Math.max(24, Math.min(68, Number(body.braidAngle || 34))),
    strandWidthScale: Math.max(.75, Math.min(2.2, Number(body.strandWidthScale || 1))),
    filamentCount: Math.max(8, Math.min(40, Number(body.filamentCount || 25))),
    denier: Math.max(300, Math.min(3000, Number(body.denier || 1000))),
    materialProfileId: /^[a-z0-9_]+$/.test(String(body.materialProfileId || ""))
      ? String(body.materialProfileId)
      : "polyester_satin",
    crossingMode: ["diamond", "regular", "hercules"].includes(body.crossingMode)
      ? body.crossingMode
      : "diamond",
    flip: Boolean(body.flip),
    carriers: Array.from({ length: carrierCount }, (_, index) => {
      const carrier = Array.isArray(body.carriers) ? body.carriers[index] : null;
      return {
        no: index + 1,
        color: validHex(carrier?.color, "#59ee78")
      };
    })
  };
}

function runBraidGeometry(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [geometryScript], {
      cwd: rootDir,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(Object.assign(new Error("geometry_timeout"), { statusCode: 504 })));
    }, 20000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 18 * 1024 * 1024) {
        child.kill("SIGKILL");
        finish(() => reject(Object.assign(new Error("geometry_output_too_large"), { statusCode: 413 })));
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => finish(() => {
      if (code !== 0) {
        reject(Object.assign(new Error("geometry_failed"), {
          statusCode: 500,
          details: stderr.slice(0, 1000)
        }));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(Object.assign(new Error("geometry_invalid_json"), {
          statusCode: 500,
          details: stdout.slice(0, 1000)
        }));
      }
    }));
    child.stdin.end(JSON.stringify(payload));
  });
}

async function recipeAndMaterial(body) {
  const payload = normalizeGeometryPayload(body);
  const materialProfiles = await loadMaterialProfiles();
  const materialProfile = materialProfiles.find(p => p.materialProfileId === payload.materialProfileId)
    || materialProfiles.find(p => p.materialProfileId === 'polyester_satin');
  payload.materialProfileId = materialProfile.materialProfileId;
  payload.denierScale = materialProfile.denierScale;
  return {payload, materialProfile};
}

async function handleBraidGeometry(req, res) {
  const startedAt = Date.now();
  try {
    const {payload, materialProfile} = await recipeAndMaterial(await readRequestJson(req));
    const mesh = await runBraidGeometry(payload);
    await auditRuntime({
      type: "geometry",
      status: "ok",
      mode: payload.mode,
      model: mesh.geometryModel,
      materialProfileId: materialProfile.materialProfileId,
      carrierCount: mesh.carrierCount,
      durationMs: Date.now() - startedAt,
      files: ["server.js", "scripts/braid_geometry.py", `data/materials/${materialProfile.materialProfileId}.json`]
    });
    jsonResponse(res, 200, { ...mesh, materialProfile, productionGeometry: true });
  } catch (error) {
    await auditRuntime({
      type: "geometry",
      status: "error",
      durationMs: Date.now() - startedAt,
      error: error.message || "braid_geometry_failed",
      files: ["server.js", "scripts/braid_geometry.py"]
    });
    jsonResponse(res, error.statusCode || 500, {
      error: error.message || "braid_geometry_failed",
      details: error.details || null
    });
  }
}

function publicAssetPath(requestUrl) {
  const pathname = decodeURIComponent(new URL(requestUrl, "http://localhost").pathname);
  const relativePath = normalize(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
  if (relativePath.startsWith("..")) return null;
  return join(publicDir, relativePath);
}


const renderJobs = new Map();
let activeRender = null;
const renderDir = join(rootDir, '.render-cache');
await mkdir(renderDir,{recursive:true, mode:0o700});
for (const name of await readdir(renderDir)) await rm(join(renderDir,name),{recursive:true,force:true});
const blender = process.env.BLENDER_BIN || '/root/.cache/braid-render/blender-4.0.2-linux-x64/blender';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let renderAvgMs = 240000;   // moving averages for the time estimates shown to the user
let photoAvgMs = 480000;
const photoQueue = [];
let photoActive = null;
const photoScript = join(rootDir, 'scripts/photo_finish.py');
const gpuWorkRoot = process.env.BRAID_GPU_WORK || '/var/lib/braidstudio-gpu';
const gpuRequestDir = join(gpuWorkRoot, 'is');   // spool read by the GPU worker (scripts/gpu_worker.py)
// The endpoint is public and client IPs are indistinguishable here, so the caps are global.
// The card is shared with the product-image service; these keep anonymous use bounded.
const photoMaxPerHour = Number(process.env.PHOTO_MAX_PER_HOUR || 6);
const photoMaxPerDay = Number(process.env.PHOTO_MAX_PER_DAY || 30);
const photoOffSwitch = join(rootDir, '.photo-kapali');   // touch this file to switch the feature off, no restart
const photoStarts = [];
// Requests left by a previous run: removing them makes the GPU worker cancel and clean up.
try { for (const name of await readdir(gpuRequestDir)) await rm(join(gpuRequestDir,name),{recursive:true,force:true}); } catch {}

function runBlender(job, requestName, onText = () => {}) {
  return new Promise((resolve,reject) => {
    const child = spawn(blender, ['-b','-t','12','--python',join(rootDir,'scripts/render_braid.py'),'--',join(job.dir,requestName),job.dir], {cwd:rootDir, stdio:['ignore','pipe','pipe']});
    let errorText = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('render_timeout')); }, 600000);
    child.stdout.on('data', chunk => onText(String(chunk)));
    child.stderr.on('data', chunk => { errorText = (errorText + chunk).slice(-4000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('render_failed:'+errorText)); });
  });
}
async function performRender(job, request) {
  try {
    await mkdir(job.dir, {recursive:true, mode:0o700});
    await writeFile(join(job.dir, 'request.json'), JSON.stringify(request));
    job.phase='scene';
    await runBlender(job, 'request.json', text => {
      // Blender prints "Fra:" once sampling starts and "Saved:" after each view.
      if (text.includes('rope.png')) job.phase='close';
      else if (job.phase==='scene' && text.includes('Fra:')) job.phase='rope';
    });
    job.report = JSON.parse(await readFile(join(job.dir,'report.json'),'utf8'));
    await access(join(job.dir,'rope.png')); await access(join(job.dir,'close.png'));
    job.status='complete'; job.finished=Date.now();
    renderAvgMs = Math.round(.5*renderAvgMs + .5*(job.finished-job.created));
  } catch(error) {
    job.status='failed'; job.error=error.message.startsWith('render_timeout') ? 'İşlem süre sınırını aştı.' : 'Görüntü oluşturulamadı.';
    await auditRuntime({type:'render', status:'error', error:error.message});
  } finally { activeRender=null; }
}
// Optional photo finish: white pass in Blender (CPU), then the GPU redraw queue.
async function performPhoto(job) {
  const photo = job.photo;
  try {
    photo.status='running'; photo.started=Date.now(); photo.phase='wait';
    while (activeRender) await sleep(1500);
    activeRender='photo:'+job.id;
    try {
      photo.phase='white';
      await writeFile(join(job.dir,'request_white.json'), JSON.stringify({...job.request, whitePass:true}));
      await runBlender(job, 'request_white.json');
    } finally { activeRender=null; }
    const whiteMs = Date.now()-photo.started;
    photo.phase='gpu';
    await new Promise((resolve,reject) => {
      const child = spawn('python3', [photoScript, job.dir], {cwd:rootDir, stdio:'ignore', env:{...process.env, BRAID_GPU_WORK:gpuWorkRoot}});
      // The script enforces its own wait/run budgets and stops its GPU children on SIGTERM;
      // this outer limit only catches a script that hangs.
      const timer = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 40000).unref(); reject(new Error('photo_timeout')); }, 160*60000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('photo_failed:'+code)); });
    });
    await access(join(job.dir,'rope_photo.png')); await access(join(job.dir,'close_photo.png'));
    photo.status='complete'; photo.finished=Date.now();
    // Estimate from working time only; waiting for other GPU work is unpredictable and reported separately.
    let activeMs = photo.finished-photo.started;
    try {
      const report = JSON.parse(await readFile(join(job.dir,'photo-report.json'),'utf8'));
      activeMs = whiteMs + report.views.reduce((sum,view) => sum + view.seconds*1000 + 8000, 0);
    } catch {}
    photoAvgMs = Math.round(.5*photoAvgMs + .5*Math.min(activeMs, 20*60000));
    await auditRuntime({type:'photo', status:'ok', durationMs:photo.finished-photo.started, files:['scripts/render_braid.py','scripts/photo_finish.py']});
  } catch(error) {
    let reason = '';
    try { reason = JSON.parse(await readFile(join(job.dir,'photo-status.json'),'utf8')).error || ''; } catch {}
    photo.status='failed';
    photo.error = reason==='gpu_wait_timeout' || error.message.startsWith('photo_timeout')
      ? 'Ekran kartı bir saatten uzun süre başka işlerle meşguldü. Daha sonra yeniden deneyin.'
      : reason==='gpu_worker_missing' ? 'GPU görüntü servisi şu an çalışmıyor.'
      : 'Gerçek görüntü oluşturulamadı. Yeniden deneyebilirsiniz.';
    await auditRuntime({type:'photo', status:'error', error:error.message});
  } finally { photoActive=null; pumpPhoto(); }
}
function pumpPhoto() {
  if (photoActive) return;
  const job = photoQueue.shift();
  if (job) { photoActive=job; void performPhoto(job); }
}
const photoBusy = job => ['queued','running'].includes(job.photo?.status);
async function photoView(job) {
  const photo = job.photo;
  if (!photo) return null;
  const view = {status:photo.status, error:photo.error};
  const activeLeft = () => photoActive ? Math.max(30000, photoAvgMs-(Date.now()-photoActive.photo.started)) : 0;
  if (photo.status==='queued') {
    view.position = photoQueue.indexOf(job)+1;
    view.etaSeconds = Math.round((activeLeft() + view.position*photoAvgMs)/1000);
  } else if (photo.status==='running') {
    view.phase = photo.phase;
    if (photo.phase==='gpu') {
      try {
        const live = JSON.parse(await readFile(join(job.dir,'photo-status.json'),'utf8'));
        view.phase = live.view || live.phase;
        view.gpuWaiting = live.phase==='gpu_wait';
      } catch {}
    }
    view.elapsedSeconds = Math.round((Date.now()-photo.started)/1000);
    view.etaSeconds = Math.round(activeLeft()/1000);
  } else if (photo.status==='complete') {
    view.image='/api/renders/'+job.id+'/rope_photo.png'; view.close='/api/renders/'+job.id+'/close_photo.png';
  }
  return view;
}
async function handleRender(req,res) {
  try {
    const url = new URL(req.url,'http://localhost');
    if (url.pathname === '/api/renders' && req.method === 'POST') {
      if (activeRender) return jsonResponse(res,429,{error:'Sunucuda bir görüntü hesaplanıyor. Tamamlandığında yeniden deneyin.'});
      // Acquire before the first await: two simultaneous clients must not launch two workers.
      activeRender='starting';
      try {
        const {payload,materialProfile} = await recipeAndMaterial(await readRequestJson(req));
        if (payload.materialProfileId !== 'polyester_satin') throw Object.assign(new Error('Gerçekçi çıktı şu anda polyester için kullanılabilir.'),{statusCode:400});
        payload.mode='rope';
        await access(blender);
        // Bound storage and memory; old results are temporary.
        // Oldest first (Map keeps insertion order); never a job with photo work pending.
        for (const [id,old] of renderJobs) {
          if (photoBusy(old)) continue;
          if (Date.now()-old.created>6*3600000 || renderJobs.size>=16) {
            await rm(old.dir,{recursive:true,force:true}); renderJobs.delete(id);
          }
          if (renderJobs.size<16 && Date.now()-old.created<=6*3600000) break;
        }
        const id=randomUUID(); const request={recipe:payload,material:materialProfile};
        const job={id,status:'rendering',created:Date.now(),recipe:payload,request,dir:join(renderDir,id)};
        renderJobs.set(id,job); activeRender=id;
        void performRender(job,request);
        return jsonResponse(res,202,{id,status:job.status,recipe:payload,phase:'scene',etaSeconds:Math.round(renderAvgMs/1000)});
      } catch(error) {activeRender=null; throw error;}
    }
    const match=url.pathname.match(/^\/api\/renders\/([a-f0-9-]{36})(?:\/(rope\.png|close\.png|rope_photo\.png|close_photo\.png|photo))?$/);
    const job=match && renderJobs.get(match[1]);
    if (!job) return jsonResponse(res,404,{error:'Çıktı bulunamadı; yeniden oluşturun.'});
    if (match[2]==='photo') {
      if (req.method!=='POST') return jsonResponse(res,405,{error:'method_not_allowed'});
      if (job.status!=='complete') return jsonResponse(res,409,{error:'Önce gerçekçi çıktı tamamlanmalı.'});
      if (!job.photo || job.photo.status==='failed') {
        try { await access(photoOffSwitch); return jsonResponse(res,503,{error:'Gerçek görüntü geçici olarak kapalı.'}); } catch {}
        try { await access(gpuRequestDir, fsConstants.W_OK); } catch { return jsonResponse(res,503,{error:'GPU görüntü servisi bu sunucuda kullanılamıyor.'}); }
        if (photoQueue.length>=5) return jsonResponse(res,429,{error:'GPU sırası dolu. Birkaç dakika sonra yeniden deneyin.'});
        const now=Date.now();
        while (photoStarts.length && now-photoStarts[0]>24*3600000) photoStarts.shift();
        if (photoStarts.length>=photoMaxPerDay) return jsonResponse(res,429,{error:'Günlük gerçek görüntü sınırına ulaşıldı. Yarın yeniden deneyin; Blender çıktısı kullanılabilir.'});
        const lastHour=photoStarts.filter(at => now-at<3600000);
        if (lastHour.length>=photoMaxPerHour) {
          const waitMin=Math.ceil((3600000-(now-lastHour[0]))/60000);
          return jsonResponse(res,429,{error:`Saatlik gerçek görüntü sınırına ulaşıldı. Yaklaşık ${waitMin} dakika sonra yeniden deneyin; Blender çıktısı kullanılabilir.`});
        }
        photoStarts.push(now);
        job.photo={status:'queued',created:now};
        photoQueue.push(job); pumpPhoto();
      }
      return jsonResponse(res,202,{id:job.id,photo:await photoView(job)});
    }
    if(req.method!=='GET') return jsonResponse(res,405,{error:'method_not_allowed'});
    if(match[2]) {
      const ready = match[2].includes('_photo') ? job.photo?.status==='complete' : job.status==='complete';
      if(!ready) return jsonResponse(res,409,{error:'not_ready'});
      const data=await readFile(join(job.dir,match[2]));
      res.writeHead(200,{'content-type':'image/png','cache-control':'no-store'}); return res.end(data);
    }
    const elapsed=Date.now()-job.created;
    return jsonResponse(res,200,{id:job.id,status:job.status,error:job.error,recipe:job.recipe,report:job.report,
      ...(job.status==='rendering'?{phase:job.phase,elapsedSeconds:Math.round(elapsed/1000),etaSeconds:Math.round(Math.max(15000,renderAvgMs-elapsed)/1000)}:{}),
      ...(job.status==='complete'?{image:'/api/renders/'+job.id+'/rope.png',close:'/api/renders/'+job.id+'/close.png',photo:await photoView(job)}:{})});
  } catch(error) {jsonResponse(res,error.statusCode||500,{error:error.statusCode?error.message:'Görüntü servisi kullanılamıyor.'});}
}

// ---- Quick preview (Bob) ----
// A coarse pattern/colour check in seconds. scripts/bob_preview.py turns the shared geometry
// into a Bob script; Bob itself (third-party prebuilt binary) only runs inside the sandboxed
// braidstudio-bob socket service, never in this process. See docs/RENDER-INTEGRATION.md.
const previewScript = join(rootDir, 'scripts/bob_preview.py');
const bobSocket = process.env.BOB_SOCKET || '/run/braidstudio-bob.sock';
const previewOffSwitch = join(rootDir, '.onizleme-kapali');   // touch to switch off, no restart
const previewMaxPerHour = Number(process.env.PREVIEW_MAX_PER_HOUR || 120);   // global: client IPs are indistinguishable here
const previewStarts = [];
let activePreview = false;
let previewAvgMs = 9000;

function runPreviewScript(request) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-B', previewScript], {cwd: rootDir, stdio: ['pipe','pipe','pipe']});
    const chunks = []; let size = 0; let stderr = ''; let settled = false;
    const finish = callback => { if (settled) return; settled = true; clearTimeout(timeout); callback(); };
    const timeout = setTimeout(() => { child.kill('SIGKILL'); finish(() => reject(Object.assign(new Error('Önizleme sahnesi zamanında hazırlanamadı.'), {statusCode: 504}))); }, 30000);
    child.stdout.on('data', chunk => {
      size += chunk.length; chunks.push(chunk);
      if (size > 32 * 1024 * 1024) { child.kill('SIGKILL'); finish(() => reject(Object.assign(new Error('Önizleme sahnesi çok büyük.'), {statusCode: 413}))); }
    });
    child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish(() => reject(error)));
    child.on('close', code => finish(() => code === 0 ? resolve(Buffer.concat(chunks))
      : reject(Object.assign(new Error('preview_script_failed'), {details: stderr.slice(0, 500)}))));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

function runBob(script) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(bobSocket);
    const chunks = []; let size = 0; let settled = false;
    const finish = callback => { if (settled) return; settled = true; clearTimeout(timeout); socket.destroy(); callback(); };
    const timeout = setTimeout(() => finish(() => reject(Object.assign(new Error('Hızlı önizleme zamanında bitmedi.'), {statusCode: 504}))), 80000);
    socket.on('connect', () => socket.end(script));
    socket.on('data', chunk => {
      size += chunk.length; chunks.push(chunk);
      if (size > 16 * 1024 * 1024) finish(() => reject(new Error('preview_output_too_large')));
    });
    socket.on('error', error => finish(() => reject(['ENOENT','ECONNREFUSED','EACCES'].includes(error.code)
      ? Object.assign(new Error('Hızlı önizleme bu sunucuda kurulu değil.'), {statusCode: 503}) : error)));
    socket.on('end', () => finish(() => {
      const data = Buffer.concat(chunks);
      if (data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return resolve(data);
      reject(Object.assign(new Error('preview_render_failed'), {details: data.subarray(0, 500).toString('utf8')}));
    }));
  });
}

async function handlePreview(req, res) {
  if (req.method !== 'POST') return jsonResponse(res, 405, {error: 'method_not_allowed'});
  if (activePreview) return jsonResponse(res, 429, {error: 'Bir hızlı önizleme hesaplanıyor. Birkaç saniye sonra yeniden deneyin.'});
  activePreview = true;   // acquire before the first await
  const startedAt = Date.now();
  try {
    try { await access(previewOffSwitch); return jsonResponse(res, 503, {error: 'Hızlı önizleme geçici olarak kapalı.'}); } catch {}
    while (previewStarts.length && startedAt - previewStarts[0] > 3600000) previewStarts.shift();
    if (previewStarts.length >= previewMaxPerHour) return jsonResponse(res, 429, {error: 'Saatlik hızlı önizleme sınırı doldu. Daha sonra yeniden deneyin.'});
    const {payload, materialProfile} = await recipeAndMaterial(await readRequestJson(req));
    if (payload.materialProfileId !== 'polyester_satin') throw Object.assign(new Error('Hızlı önizleme şu anda polyester için kullanılabilir.'), {statusCode: 400});
    payload.mode = 'rope';
    previewStarts.push(startedAt);
    const script = await runPreviewScript({recipe: payload, material: materialProfile});
    const png = await runBob(script);
    const elapsedMs = Date.now() - startedAt;
    previewAvgMs = Math.round(previewAvgMs * 0.7 + elapsedMs * 0.3);
    void auditRuntime({event: 'quick_preview', ms: elapsedMs, carriers: payload.carrierCount, bytes: png.length});
    res.writeHead(200, {'content-type': 'image/png', 'cache-control': 'no-store', 'x-preview-ms': String(elapsedMs), 'x-preview-eta-ms': String(previewAvgMs)});
    return res.end(png);
  } catch (error) {
    if (!error.statusCode) console.error('quick_preview_failed', error.message, error.details || '');
    return jsonResponse(res, error.statusCode || 500, {error: error.statusCode ? error.message : 'Hızlı önizleme üretilemedi.'});
  } finally { activePreview = false; }
}

const server = createServer(async (req, res) => {
  if (req.url?.split('?')[0] === '/api/previews') {
    await handlePreview(req,res); return;
  }
  if (req.url?.split('?')[0] === '/api/renders' || req.url?.startsWith('/api/renders/')) {
    await handleRender(req,res); return;
  }
  if (req.url === "/api/braid-geometry" && req.method === "POST") {
    await handleBraidGeometry(req, res);
    return;
  }
  if (req.url?.startsWith("/api/")) {
    jsonResponse(res, 404, { error: "not_found" });
    return;
  }
  if (!req.url || !["GET", "HEAD"].includes(req.method || "")) {
    jsonResponse(res, 405, { error: "method_not_allowed" });
    return;
  }

  try {
    const path = publicAssetPath(req.url);
    if (!path) throw new Error("invalid_asset_path");
    const data = await readFile(path);
    if ([".html", ".js", ".css"].includes(extname(path))) {
      await auditRuntime({ type: "asset", request: req.url, file: path.slice(rootDir.length) });
    }
    res.writeHead(200, {
      "content-type": contentTypes[extname(path)] || "application/octet-stream",
      "cache-control": "no-store"
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    try {
      const data = await readFile(join(publicDir, "index.html"));
      res.writeHead(200, {
        "content-type": contentTypes[".html"],
        "cache-control": "no-store"
      });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch {
      jsonResponse(res, 500, { error: "static_asset_failed" });
    }
  }
});

server.listen(port, host, () => {
  console.log(`BraidStudio listening on http://${host}:${port}`);
});
