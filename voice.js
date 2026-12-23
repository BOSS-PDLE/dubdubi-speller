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

function createVoice({ app, BrowserWindow, ipcMain, dialog, net, protocol, session, desktopCapturer, getMainWin, TEST }) {
  const modelsRoot = () => path.join(app.getPath("userData"), "models");
  const modelPath = () => path.join(modelsRoot(), MODEL_DIR);
  const doneMark = (device) => path.join(modelPath(), ".complete-" + device);
  const readMark = (device) => { try { return JSON.parse(fs.readFileSync(doneMark(device), "utf8")); } catch (e) { return null; } };
  const modelReady = (device) => !!readMark(device);

  let gpuBroken = false;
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
        const srcs = await desktopCapturer.getSources({ types: ["screen"] });
        if (!srcs.length) return cb({});
        cb({ video: srcs[0], audio: "loopback" }); // 컴퓨터에서 나오는 소리 전체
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
        additionalArguments: TEST && process.env.SC_ASR_FAKE ? ["--asr-test", ...(process.env.SC_ASR_GPU ? ["--asr-gpu"] : []), ...(process.env.SC_ASR_GPUFAIL ? ["--asr-gpufail"] : [])] : [],
      },
    });
    asrWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    asrWin.webContents.on("will-navigate", (e) => e.preventDefault());
    asrWin.on("closed", () => { asrWin = null; ready = null; active.clear(); for (const [, f] of waiters) f({ ok: false, message: "음성 엔진이 닫혔어요." }); waiters.clear(); });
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
    if (ev.type === "ended") active.delete(ev.source);
    if (["text", "interim", "status", "error", "ended"].includes(ev.type)) toUI(ev);
    if (ev.type === "status") scheduleIdle();
  });

  // 모든 입력이 꺼진 뒤 3분이 지나면 음성 엔진 창을 닫아 메모리를 돌려준다.
  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (active.size === 0 && asrWin && !asrWin.isDestroyed()) idleTimer = setTimeout(() => { if (active.size === 0 && asrWin && !asrWin.isDestroyed()) asrWin.destroy(); }, 180000);
  }

  // ---- 모델 내려받기 ----
  async function plan(device, f16) {
    const r = await net.fetch(hf(`/api/models/${MODEL_REPO}/tree/main?recursive=true`));
    if (!r.ok) throw new Error("모델 목록을 가져오지 못했어요(" + r.status + ").");
    const tree = await r.json();
    const files = tree.filter((f) => f.type === "file").map((f) => ({ path: f.path, size: (f.lfs && f.lfs.size) || f.size || 0 }));
    return choosePlan(files, device, f16);
  }

  async function download(p, onPct) {
    const total = p.files.reduce((a, f) => a + f.size, 0) || 1;
    let done = 0;
    fs.mkdirSync(modelPath(), { recursive: true });
    for (const f of p.files) {
      const dest = path.join(modelPath(), f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (fs.existsSync(dest) && f.size && fs.statSync(dest).size === f.size) { done += f.size; onPct(Math.floor((done / total) * 100)); continue; }
      const r = await net.fetch(hf(`/${MODEL_REPO}/resolve/main/${f.path}`));
      if (!r.ok || !r.body) throw new Error("내려받기에 실패했어요: " + f.path + " (" + r.status + ")");
      const part = dest + ".part";
      const body = Readable.fromWeb(r.body);
      let got = 0, lastPct = -1;
      body.on("data", (c) => { got += c.length; const pct = Math.floor(((done + got) / total) * 100); if (pct !== lastPct) { lastPct = pct; onPct(pct); } });
      await streamPipeline(body, fs.createWriteStream(part));
      if (f.size && fs.statSync(part).size !== f.size) throw new Error("파일 크기가 맞지 않아요: " + f.path);
      fs.renameSync(part, dest);
      done += f.size;
    }
    fs.writeFileSync(doneMark(p.device), JSON.stringify({ repo: MODEL_REPO, device: p.device, dtype: p.dtype, at: Date.now() }));
  }

  let downloading = null;
  async function ensureModel(device, f16) {
    const mark = readMark(device);
    if (mark) return { ok: true, dtype: mark.dtype };
    if (downloading) return downloading;
    downloading = (async () => {
      const p = await plan(device, f16);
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
      const info = await rpc({ cmd: "info" }, 20000).catch(() => ({}));
      // 이번 실행에서 GPU가 실패했다면 다시 시도하지 않는다.
      let device = gpuBroken || !info.gpu ? "wasm" : "webgpu";
      let m = await ensureModel(device, info.f16 !== false);
      if (!m.ok) return { ok: false, cancelled: !!m.cancelled, message: m.cancelled ? "" : "음성 모델을 준비하지 못했어요." };
      toUI({ type: "status", phase: "loading" });
      let r = await rpc({ cmd: "start", source, device, dtype: m.dtype }, 300000);
      if (!r.ok && r.code === "gpu-failed") {
        gpuBroken = true; device = "wasm";
        m = await ensureModel(device);
        if (!m.ok) return { ok: false, cancelled: !!m.cancelled, message: m.cancelled ? "" : "음성 모델을 준비하지 못했어요." };
        toUI({ type: "status", phase: "loading" });
        r = await rpc({ cmd: "start", source, device, dtype: m.dtype }, 300000);
      }
      if (!r.ok) { scheduleIdle(); return { ok: false, message: r.message || "시작하지 못했어요." }; }
      active.add(source);
      if (r.warmMs != null) toUI({ type: "status", phase: "listening", lastMs: r.warmMs, device: r.device });
      return { ok: true };
    } catch (err) {
      scheduleIdle();
      return { ok: false, message: String((err && err.message) || err) };
    }
  });

  function init() { handleProtocol(); handlePermissions(); }
  function shutdown() { try { if (asrWin && !asrWin.isDestroyed()) asrWin.destroy(); } catch (e) {} }
  return { init, shutdown };
}

module.exports = { registerScheme, createVoice, choosePlan, SCHEME };
