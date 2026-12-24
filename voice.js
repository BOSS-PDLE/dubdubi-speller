"use strict";
// 음성 입력(마이크·시스템 소리 → 글자)의 메인 프로세스 쪽. 모델 내려받기, 보이지 않는 음성 엔진 창 관리, 화면과의 연결을 맡는다.
const path = require("path");
const fs = require("fs");
const { pipeline: streamPipeline } = require("stream/promises");
const { Readable } = require("stream");
const { pathToFileURL } = require("url");

const SCHEME = "dubdubi-asr";
const MODEL_REPO = "Xenova/whisper-small";
const MODEL_DIR = "whisper-small";
// 파일 이름 끝 → 정밀도 종류(라이브러리가 쓰는 규칙)
const SUFFIX = { fp32: "", fp16: "_fp16", q8: "_quantized", q4: "_q4" };

// 서버의 파일 목록에서 이 컴퓨터(GPU 가능 여부)에 맞는 파일 묶음을 고른다.
// GPU: 인코더 fp16(안 되면 fp32) + 디코더 q4(없으면 fp16, fp32).  CPU: 둘 다 q8.
function choosePlan(files, device, f16 = true) {
  const has = (p) => files.find((f) => f.path === p);
  const pick = (base, prefs) => { for (const t of prefs) { const f = has(`onnx/${base}${SUFFIX[t]}.onnx`); if (f) return { type: t, file: f }; } return null; };
  const encPrefs = device === "webgpu" ? (f16 ? ["fp16", "fp32"] : ["fp32"]) : ["q8"];
  const decPrefs = device === "webgpu" ? ["q4", "fp16", "fp32"] : ["q8"];
  const enc = pick("encoder_model", encPrefs), dec = pick("decoder_model_merged", decPrefs);
  if (!enc || !dec) throw new Error("모델 파일 구성이 예상과 달라요.");
  const root = files.filter((f) => !f.path.includes("/") && /\.(json|txt)$/i.test(f.path));
  if (!root.some((f) => f.path === "tokenizer.json") || !root.some((f) => f.path === "config.json")) throw new Error("모델 파일 구성이 예상과 달라요.");
  return { device, dtype: device === "webgpu" ? { encoder_model: enc.type, decoder_model_merged: dec.type } : "q8", files: [...root, enc.file, dec.file] };
}
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".wasm": "application/wasm", ".json": "application/json", ".txt": "text/plain; charset=utf-8" };

// app.whenReady() 이전에 한 번 불러야 한다.
function registerScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
}

function createVoice({ app, BrowserWindow, ipcMain, dialog, net, protocol, session, desktopCapturer, getMainWin, getKv, setKv, TEST }) {
  const modelsRoot = () => path.join(app.getPath("userData"), "models");
  const modelPath = () => path.join(modelsRoot(), MODEL_DIR);
  const doneMark = (device) => path.join(modelPath(), ".complete-" + device);
  const readMark = (device) => { try { return JSON.parse(fs.readFileSync(doneMark(device), "utf8")); } catch (e) { return null; } };
  const modelReady = (device) => !!readMark(device);

  const logFile = () => path.join(app.getPath("userData"), "voice.log");
  const log = (msg) => {
    try {
      const f = logFile();
      try { if (fs.statSync(f).size > 200000) fs.writeFileSync(f, ""); } catch (e) {}
      fs.appendFileSync(f, `[${new Date().toISOString()}] v${app.getVersion()} ${msg}\n`);
    } catch (e) {}
  };
  let gpuBroken = !!getKv && getKv().voiceGpuFail === app.getVersion(); // 같은 버전에서 GPU가 실패했으면 다시 시도하지 않는다
  let chosen = null, prewarming = null, screenCache = null, modelLoaded = false;
  const prewarmOn = () => !getKv || getKv().voicePrewarm !== "0"; // 기본: 미리 준비 켜짐
  let asrWin = null, ready = null, readyResolve = null, idleTimer = null, nextId = 1;
  const waiters = new Map();
  const active = new Set();
  const hf = (p) => TEST && process.env.SC_HF_BASE ? process.env.SC_HF_BASE + p : "https://huggingface.co" + p;

  const toUI = (ev) => { const w = getMainWin(); if (w && !w.isDestroyed()) w.webContents.send("asr:event", ev); };

  // dubdubi-asr://app/... → 설치 폴더의 asr/,  dubdubi-asr://models/... → 사용자 데이터의 models/
  function handleProtocol() {
    protocol.handle(SCHEME, (req) => {
      try {
        const u = new URL(req.url);
        const base = u.hostname === "app" ? path.join(__dirname, "asr") : u.hostname === "models" ? modelsRoot() : null;
        if (!base) return new Response("not found", { status: 404 });
        const rel = decodeURIComponent(u.pathname).replace(/^\/+/, "");
        const file = path.resolve(base, rel);
        if (file !== base && !file.startsWith(base + path.sep)) return new Response("forbidden", { status: 403 });
        const st = fs.statSync(file);
        if (!st.isFile()) return new Response("not found", { status: 404 });
        return new Response(Readable.toWeb(fs.createReadStream(file)), {
          status: 200,
          headers: {
            "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
            "Content-Length": String(st.size),
            // 계산을 여러 갈래로 나눠 빠르게 돌리려면 필요한 설정
            "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      } catch (e) { return new Response("not found", { status: 404 }); }
    });
  }

  function handlePermissions() {
    const isAsr = (wc) => !!(asrWin && !asrWin.isDestroyed() && wc === asrWin.webContents);
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(isAsr(wc) && perm === "media"));
    session.defaultSession.setPermissionCheckHandler((wc, perm) => isAsr(wc) && perm === "media");
    session.defaultSession.setDisplayMediaRequestHandler(async (request, cb) => {
      try {
        if (!asrWin || asrWin.isDestroyed() || request.frame !== asrWin.webContents.mainFrame) return cb({});
        const now = Date.now();
        if (!screenCache || now - screenCache.at > 300000) {
          // 미리보기 그림은 필요 없으므로 크기를 0으로 해 빠르게 가져온다
          const srcs = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
          if (!srcs.length) return cb({});
          screenCache = { at: now, src: srcs[0] };
        }
        cb({ video: screenCache.src, audio: "loopback" }); // 컴퓨터에서 나오는 소리 전체
      } catch (e) { cb({}); }
    }, { useSystemPicker: false });
  }

  function rpc(cmd, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      if (!asrWin || asrWin.isDestroyed()) return reject(new Error("음성 엔진이 꺼져 있어요."));
      const id = nextId++;
      const t = setTimeout(() => { waiters.delete(id); reject(new Error("음성 엔진이 응답하지 않아요.")); }, timeoutMs);
      waiters.set(id, (m) => { clearTimeout(t); resolve(m); });
      asrWin.webContents.send("asr:cmd", { id, ...cmd });
    });
  }

  function ensureWindow() {
    if (asrWin && !asrWin.isDestroyed()) return ready;
    asrWin = new BrowserWindow({
      show: false, width: 400, height: 300,
      webPreferences: {
        preload: path.join(__dirname, "asr-preload.js"),
        contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false,
        additionalArguments: TEST && process.env.SC_ASR_FAKE ? ["--asr-test", ...(process.env.SC_ASR_GPU ? ["--asr-gpu"] : []), ...(process.env.SC_ASR_GPUFAIL ? ["--asr-gpufail"] : []), ...(process.env.SC_ASR_CORRUPT ? ["--asr-corrupt"] : []), ...(process.env.SC_ASR_DELAY ? ["--asr-delay=" + process.env.SC_ASR_DELAY] : [])] : [],
      },
    });
    asrWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    asrWin.webContents.on("will-navigate", (e) => e.preventDefault());
    asrWin.on("closed", () => { asrWin = null; ready = null; modelLoaded = false; active.clear(); for (const [, f] of waiters) f({ ok: false, message: "음성 엔진이 닫혔어요." }); waiters.clear(); });
    ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("음성 엔진을 시작하지 못했어요.")), 20000);
      readyResolve = () => { clearTimeout(t); resolve(); };
    });
    asrWin.loadURL(`${SCHEME}://app/asr.html`).catch(() => {});
    return ready;
  }

  ipcMain.on("asr:evt", (e, ev) => {
    if (!asrWin || asrWin.isDestroyed() || e.sender !== asrWin.webContents || !ev || typeof ev.type !== "string") return;
    if (ev.type === "ready") { if (readyResolve) readyResolve(); return; }
    if (ev.type === "reply") { const f = waiters.get(ev.id); if (f) { waiters.delete(ev.id); f(ev); } return; }
    if (ev.type === "debugwav" && typeof ev.b64 === "string" && /^[a-z]+-\d$/.test(String(ev.name))) {
      try {
        const dir = path.join(app.getPath("userData"), "voice-debug"); fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, ev.name + ".wav"), Buffer.from(ev.b64, "base64"));
      } catch (er) {}
      return;
    }
    if (ev.type === "log") { log("[인식] " + String(ev.line || "").slice(0, 300)); return; }
    if (ev.type === "ended") active.delete(ev.source);
    if (["text", "interim", "status", "error", "ended"].includes(ev.type)) toUI(ev);
    if (ev.type === "status") scheduleIdle();
  });

  // 모든 입력이 꺼진 뒤 3분이 지나면 음성 엔진 창을 닫아 메모리를 돌려준다.
  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (prewarmOn()) return;
    if (active.size === 0 && asrWin && !asrWin.isDestroyed()) idleTimer = setTimeout(() => { if (active.size === 0 && asrWin && !asrWin.isDestroyed()) asrWin.destroy(); }, 180000);
  }

  // 음성 엔진 창을 닫고 깨끗한 상태로 다시 만든다(GPU 시도가 실패하면 그 창의 계산 상태가 망가지므로 꼭 필요).
  async function resetWindow() {
    if (asrWin && !asrWin.isDestroyed()) {
      const w = asrWin;
      await new Promise((res) => { w.once("closed", res); w.destroy(); setTimeout(res, 2000); });
    }
    asrWin = null; ready = null; modelLoaded = false;
    await ensureWindow();
  }
  function noteGpuFail(why) {
    gpuBroken = true; chosen = null;
    log("GPU 방식 실패 → CPU로 전환: " + String(why || "").slice(0, 600));
    if (setKv) setKv("voiceGpuFail", app.getVersion());
  }
  // 모델 파일이 깨진 것으로 보이는 오류인지
  const looksCorrupt = (m) => /protobuf|Failed to load model|Can't create a session|invalid model|ERROR_CODE: ?[17]/i.test(String(m || ""));
  function invalidate(device) {
    try {
      fs.rmSync(doneMark(device), { force: true });
      const onnxDir = path.join(modelPath(), "onnx");
      for (const f of fs.existsSync(onnxDir) ? fs.readdirSync(onnxDir) : []) {
        const isQ = /_quantized\.onnx$/.test(f);
        if (device === "wasm" ? isQ : !isQ) fs.rmSync(path.join(onnxDir, f), { force: true });
      }
    } catch (e) {}
  }
  const devId = (source) => { try { const k = getKv(); const x = source === "mic" ? k.micDevice : k.sysDevice; return typeof x === "string" && x ? x : ""; } catch (e) { return ""; } };
  const friendly = (m) => /Could not start audio source|NotReadable/i.test(String(m || "")) ? "컴퓨터 소리를 잡지 못했어요. 잠시 뒤 다시 눌러 주세요." : looksCorrupt(m) ? "음성 모델 파일을 읽지 못했어요. 파일이 손상된 것 같아 지웠어요. 버튼을 다시 누르면 새로 받아요." : String(m || "시작하지 못했어요.");

  // ---- 모델 내려받기 ----
  async function plan(device, f16) {
    const r = await net.fetch(hf(`/api/models/${MODEL_REPO}/tree/main?recursive=true`));
    if (!r.ok) throw new Error("모델 목록을 가져오지 못했어요(" + r.status + ").");
    const tree = await r.json();
    const files = tree.filter((f) => f.type === "file").map((f) => ({ path: f.path, size: (f.lfs && f.lfs.size) || f.size || 0, sha: (f.lfs && f.lfs.oid) || null }));
    return choosePlan(files, device, f16);
  }

  const sha256 = (file) => new Promise((res, rej) => {
    const h = require("crypto").createHash("sha256");
    fs.createReadStream(file).on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
  // 받은 파일이 서버 것과 정확히 같은지(깨지지 않았는지) 확인한다. 서버가 해시를 알려 주지 않으면 크기만 본다.
  const intact = async (file, f) => {
    try {
      if (f.size && fs.statSync(file).size !== f.size) return false;
      if (f.sha) return (await sha256(file)) === f.sha;
      return true;
    } catch (e) { return false; }
  };

  async function download(p, onPct) {
    const total = p.files.reduce((a, f) => a + f.size, 0) || 1;
    let done = 0;
    fs.mkdirSync(modelPath(), { recursive: true });
    for (const f of p.files) {
      const dest = path.join(modelPath(), f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (fs.existsSync(dest)) {
        if (await intact(dest, f)) { done += f.size; onPct(Math.floor((done / total) * 100)); continue; }
        log("받아 둔 파일이 서버 것과 달라 다시 받아요: " + f.path);
        fs.rmSync(dest, { force: true });
      }
      const r = await net.fetch(hf(`/${MODEL_REPO}/resolve/main/${f.path}`));
      if (!r.ok || !r.body) throw new Error("내려받기에 실패했어요: " + f.path + " (" + r.status + ")");
      const part = dest + ".part";
      const body = Readable.fromWeb(r.body);
      let got = 0, lastPct = -1;
      body.on("data", (c) => { got += c.length; const pct = Math.floor(((done + got) / total) * 100); if (pct !== lastPct) { lastPct = pct; onPct(pct); } });
      await streamPipeline(body, fs.createWriteStream(part));
      if (!(await intact(part, f))) { fs.rmSync(part, { force: true }); throw new Error("받은 파일이 올바르지 않아요: " + f.path); }
      fs.renameSync(part, dest);
      done += f.size;
    }
    fs.writeFileSync(doneMark(p.device), JSON.stringify({ repo: MODEL_REPO, device: p.device, dtype: p.dtype, verified: true, at: Date.now() }));
  }

  let downloading = null;
  async function ensureModel(device, f16) {
    const mark = readMark(device);
    if (mark && mark.verified) return { ok: true, dtype: mark.dtype };
    if (downloading) return downloading;
    downloading = (async () => {
      let p;
      try { p = await plan(device, f16); }
      catch (e) { if (mark) return { ok: true, dtype: mark.dtype }; throw e; } // 인터넷이 없으면 있는 것을 그대로 쓴다
      if (mark) {
        // 예전에 받은 파일: 깨진 곳이 없는지 한 번 확인하고, 문제가 있으면 그 파일만 다시 받는다
        const bad = [];
        for (const f of p.files) if (!(await intact(path.join(modelPath(), f.path), f))) bad.push(f);
        if (!bad.length) { fs.writeFileSync(doneMark(device), JSON.stringify({ ...mark, verified: true })); return { ok: true, dtype: mark.dtype }; }
        log("모델 파일 확인: 다시 받을 파일 " + bad.map((f) => f.path).join(", "));
      }
      const mb = Math.round(p.files.reduce((a, f) => a + f.size, 0) / 1048576);
      if (!TEST) {
        const r = await dialog.showMessageBox(getMainWin(), {
          type: "question", noLink: true, title: "음성 인식 준비",
          message: `음성 인식 모델(약 ${mb}MB)을 내려받아요.`,
          detail: (device === "webgpu" ? "이 컴퓨터의 그래픽 카드로 빠르게 받아 적는 모델이에요. " : "이 컴퓨터의 CPU로 받아 적는 모델이에요. ") + "처음 한 번만 받으면 이후에는 인터넷 없이 써요. 받은 파일은 둡둡이 설정 폴더(models)에 저장돼요.",
          buttons: ["내려받기", "취소"], defaultId: 0, cancelId: 1,
        });
        if (r.response !== 0) return { ok: false, cancelled: true };
      }
      await download(p, (pct) => toUI({ type: "status", phase: "downloading", pct }));
      return { ok: true, dtype: p.dtype };
    })();
    try { return await downloading; } finally { downloading = null; }
  }

  // ---- 화면에서 오는 요청 ----
  ipcMain.handle("asr:toggle", async (e, arg) => {
    const w = getMainWin();
    if (!w || e.sender !== w.webContents || !String(e.senderFrame && e.senderFrame.url).startsWith("file://")) return { ok: false, message: "허용되지 않은 요청이에요." };
    const source = arg && arg.source, on = !!(arg && arg.on);
    if (source !== "mic" && source !== "system") return { ok: false, message: "알 수 없는 입력이에요." };
    try {
      clearTimeout(idleTimer);
      if (!on) {
        active.delete(source);
        if (asrWin && !asrWin.isDestroyed()) await rpc({ cmd: "stop", source }, 15000).catch(() => {});
        scheduleIdle();
        return { ok: true };
      }
      await ensureWindow();
      const pick = async () => {
        if (chosen) return null;
        const info = await rpc({ cmd: "info" }, 20000).catch(() => ({}));
        const device = gpuBroken || !info.gpu ? "wasm" : "webgpu";
        const m = await ensureModel(device, info.f16 !== false);
        if (!m.ok) return { ok: false, cancelled: !!m.cancelled, message: m.cancelled ? "" : "음성 모델을 준비하지 못했어요." };
        chosen = { device, dtype: m.dtype };
        return null;
      };
      let bad = await pick(); if (bad) return bad;
      if (!modelLoaded) toUI({ type: "status", phase: "loading" });
      log("시작: " + source + " 장치=" + (devId(source) ? "직접 고름" : "기본"));
      let r = await rpc({ cmd: "start", source, device: chosen.device, dtype: chosen.dtype, deviceId: devId(source) }, 300000);
      if (!r.ok && r.code === "gpu-failed") {
        noteGpuFail(r.message);
        await resetWindow();                 // 깨끗한 창에서 CPU 방식으로 다시
        bad = await pick(); if (bad) return bad;
        toUI({ type: "status", phase: "loading" });
        r = await rpc({ cmd: "start", source, device: chosen.device, dtype: chosen.dtype, deviceId: devId(source) }, 300000);
      }
      if (!r.ok && chosen && looksCorrupt(r.message)) {
        // 한 번은 창을 새로 만들어 다시 시도한다(상태 문제일 수 있음)
        log("모델 불러오기 오류, 창을 새로 만들어 재시도: " + String(r.message).slice(0, 600));
        await resetWindow();
        r = await rpc({ cmd: "start", source, device: chosen.device, dtype: chosen.dtype, deviceId: devId(source) }, 300000);
      }
      if (!r.ok && source === "system" && /Could not start audio source|NotReadable/i.test(String(r.message))) {
        // 시스템 소리 연결이 한 번 실패했을 때: 저장해 둔 화면 정보가 낡았을 수 있어 새로 받아 한 번 더 시도한다
        log("시스템 소리 시작 실패, 다시 시도: " + String(r.message).slice(0, 200));
        screenCache = null;
        await new Promise((res) => setTimeout(res, 300));
        r = await rpc({ cmd: "start", source, device: chosen.device, dtype: chosen.dtype, deviceId: devId(source) }, 300000);
      }
      if (!r.ok) {
        log("시작 실패(" + (chosen && chosen.device) + "): " + String(r.message || "").slice(0, 600));
        if (looksCorrupt(r.message) && chosen) { invalidate(chosen.device); chosen = null; }
        scheduleIdle();
        return { ok: false, message: friendly(r.message) };
      }
      modelLoaded = true;
      active.add(source);
      if (r.warmMs != null) toUI({ type: "status", phase: "listening", lastMs: r.warmMs, device: r.device });
      return { ok: true };
    } catch (err) {
      scheduleIdle();
      return { ok: false, message: String((err && err.message) || err) };
    }
  });

  // 예전에 받아 둔 모델(확인 표식 없음)이 깨지지 않았는지 조용히 확인한다. 인터넷이 안 되면 그냥 쓴다.
  async function quickVerify(device, f16) {
    const mark = readMark(device);
    if (!mark) return false;
    if (mark.verified) return true;
    let p;
    try { p = await plan(device, f16); } catch (e) { return true; }
    for (const f of p.files) if (!(await intact(path.join(modelPath(), f.path), f))) { log("모델 파일이 깨져 있어요: " + f.path); return false; }
    fs.writeFileSync(doneMark(device), JSON.stringify({ ...mark, verified: true }));
    return true;
  }

  // 프로그램을 켜면 미리 모델을 불러와 두어, 버튼을 누르는 즉시 시작되게 한다(이미 내려받은 모델이 있을 때만).
  function prewarm() {
    if (!prewarmOn() || prewarming || modelLoaded) return prewarming || Promise.resolve();
    prewarming = (async () => {
      try {
        const marks = ["webgpu", "wasm"].filter((d) => readMark(d));
        if (!marks.length) return;
        await ensureWindow();
        const info = await rpc({ cmd: "info" }, 20000).catch(() => ({}));
        const order = (!gpuBroken && info.gpu ? ["webgpu", "wasm"] : ["wasm"]).filter((d) => readMark(d));
        for (const d of order) {
          if (!(await quickVerify(d, info.f16 !== false))) return; // 깨진 파일은 버튼을 누를 때 안내와 함께 다시 받는다
          const mk = readMark(d);
          const r = await rpc({ cmd: "load", device: d, dtype: mk.dtype }, 300000);
          if (r.ok) { chosen = { device: d, dtype: mk.dtype }; modelLoaded = true; return; }
          log("미리 준비 실패(" + d + "): " + String(r.message || "").slice(0, 600));
          if (r.code === "gpu-failed") { noteGpuFail(r.message); await resetWindow(); }
          else if (looksCorrupt(r.message)) { await resetWindow(); }
        }
      } catch (e) { /* 미리 준비가 실패해도 처음 누를 때 다시 시도한다 */ }
      finally { prewarming = null; if (!modelLoaded && active.size === 0) scheduleIdleNow(); }
    })();
    return prewarming;
  }
  function scheduleIdleNow() { if (asrWin && !asrWin.isDestroyed() && active.size === 0 && !modelLoaded) asrWin.destroy(); }

  const fromUI = (e) => { const w = getMainWin(); return !!w && e.sender === w.webContents && String(e.senderFrame && e.senderFrame.url).startsWith("file://"); };
  const dirSize = (d) => { let n = 0; try { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); n += f.isDirectory() ? dirSize(p) : fs.statSync(p).size; } } catch (e) {} return n; };
  ipcMain.handle("asr:modelInfo", (e) => fromUI(e) ? { ok: true, mb: Math.round(dirSize(modelPath()) / 1048576) } : { ok: false, mb: 0 });
  ipcMain.handle("asr:modelClear", async (e) => {
    if (!fromUI(e)) return { ok: false };
    if (active.size > 0) return { ok: false, message: "마이크·시스템 소리를 먼저 꺼 주세요." };
    try {
      if (asrWin && !asrWin.isDestroyed()) { const w = asrWin; await new Promise((res) => { w.once("closed", res); w.destroy(); setTimeout(res, 2000); }); }
      asrWin = null; ready = null; modelLoaded = false; chosen = null;
      fs.rmSync(modelPath(), { recursive: true, force: true });
      log("저장된 모델을 지웠어요");
      return { ok: true };
    } catch (err) { return { ok: false, message: "지우지 못했어요: " + String((err && err.message) || err) }; }
  });

  // 설정 화면에서 쓸 입력 장치 목록(마이크, 스테레오 믹스 등)
  ipcMain.handle("asr:devices", async (e) => {
    const w = getMainWin();
    if (!w || e.sender !== w.webContents || !String(e.senderFrame && e.senderFrame.url).startsWith("file://")) return { ok: false, devices: [] };
    try {
      await ensureWindow();
      const r = await rpc({ cmd: "devices" }, 20000);
      if (!modelLoaded && active.size === 0 && !prewarming) scheduleIdleNow();
      return { ok: !!r.ok, devices: Array.isArray(r.devices) ? r.devices.slice(0, 40) : [] };
    } catch (err) { return { ok: false, devices: [], message: String((err && err.message) || err) }; }
  });

  ipcMain.handle("asr:prewarm", async (e, on) => {
    const w = getMainWin();
    if (!w || e.sender !== w.webContents || !String(e.senderFrame && e.senderFrame.url).startsWith("file://")) return false;
    if (on) { prewarm(); return true; }
    scheduleIdle(); // 꺼짐: 쓰고 있지 않으면 3분 뒤 해제
    return true;
  });

  function init() { handleProtocol(); handlePermissions(); }
  function shutdown() { try { if (asrWin && !asrWin.isDestroyed()) asrWin.destroy(); } catch (e) {} }
  return { init, shutdown, prewarm };
}

module.exports = { registerScheme, createVoice, choosePlan, SCHEME };
