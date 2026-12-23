// 음성 엔진: 마이크·시스템 소리를 잡아 말 구간을 자르고, 컴퓨터 안에서 한국어로 받아 적는다(인터넷 불필요).
import { createSegmenter } from "./segmenter.js";

const bridge = window.asrBridge;
const MODEL_ID = "whisper-small";
const emit = (type, p) => bridge.emit(type, p);

let asr = null, loading = null;
const sources = {};            // { mic: {...}, system: {...} } 켜져 있는 소리 입력
const queue = [];              // 받아 적을 말 조각 대기열
let working = false, lastText = "", lastMs = null;

// 소리가 없을 때 모델이 지어내는 흔한 문구(자막 인사말 등)는 걸러 낸다.
const GHOST = /(시청해\s*주셔서\s*감사|구독과?\s*좋아요|자막\s*제공|다음\s*영상에서\s*만나|MBC\s*뉴스|이덕영)/;

let loadedDevice = null;
const OPTS = { language: "korean", task: "transcribe", return_timestamps: false, no_repeat_ngram_size: 4 };

// 소리가 없거나 잡음일 때 모델이 지어내는 글자(같은 말 반복, 한글이 거의 없는 영어 낱말)를 걸러낸다.
function isJunk(text) {
  if (GHOST.test(text)) return true;
  const words = text.split(/\s+/).filter(Boolean);
  let run = 1;
  for (let i = 1; i < words.length; i++) { run = words[i] === words[i - 1] ? run + 1 : 1; if (run >= 4) return true; }
  const letters = text.match(/[A-Za-z\uAC00-\uD7A3]/g) || [];
  const hangul = text.match(/[\uAC00-\uD7A3]/g) || [];
  if (letters.length >= 6 && hangul.length / letters.length < 0.3) return true;
  return false;
}
let perfN = 0, dbgN = 0;
function audioStats(x) {
  let s = 0, q = 0, p = 0;
  for (let i = 0; i < x.length; i++) { const v = x[i]; s += v; q += v * v; const m = v < 0 ? -v : v; if (m > p) p = m; }
  return `평균${(s / x.length).toFixed(4)} 세기${Math.sqrt(q / x.length).toFixed(3)} 최대${p.toFixed(2)}`;
}
const perfLog = (job, sec, ms, text, junk) => { if (perfN++ < 60 || junk) emit("log", { line: `${job.kind} ${job.source} ${sec.toFixed(1)}s→${ms}ms [${audioStats(job.audio)}] ${junk ? "걸러냄 " : ""}"${String(text).slice(0, 60)}"` }); };
// 엉뚱한 결과가 나온 소리 몇 개를 파일로 남겨, 소리가 제대로 들어왔는지 나중에 확인할 수 있게 한다(최대 3개, 내 컴퓨터 안에만 저장).
function debugWav(job) {
  if (dbgN >= 3 || job.kind !== "final") return; dbgN++;
  const x = job.audio, n = x.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, "data"); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const v = Math.max(-1, Math.min(1, x[i])); dv.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true); }
  let bin = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
  emit("debugwav", { name: job.source + "-" + dbgN, b64: btoa(bin) });
}

async function gpuInfo() {
  if (bridge.test) return { gpu: !!bridge.testGpu, f16: true };
  try {
    if (!navigator.gpu) return { gpu: false };
    const ad = await navigator.gpu.requestAdapter();
    if (!ad) return { gpu: false };
    return { gpu: true, f16: ad.features.has("shader-f16") };
  } catch (e) { return { gpu: false }; }
}

// 모델을 불러오고, 한 번 미리 돌려 두어(워밍업) 첫 문장이 늦지 않게 한다. 걸린 시간(ms)을 돌려준다.
async function loadModel(device, dtype) {
  if (asr) return { device: loadedDevice, warmMs: lastWarm };
  if (loading) return loading;
  loading = (async () => {
    if (bridge.test) {
      if (device === "webgpu" && bridge.testGpuFail) { const er = new Error("gpu"); er.code = "gpu-failed"; throw er; }
      if (bridge.testCorrupt && device !== "webgpu") throw new Error("Can't create a session. ERROR_CODE: 7, ERROR_MESSAGE: Failed to load model because protobuf parsing failed.");
      if (bridge.testDelay) await new Promise((r) => setTimeout(r, bridge.testDelay));
      asr = async (audio) => { await new Promise((r) => setTimeout(r, 150)); return { text: audio.length > 16000 * 2.5 ? "시험 문장입니다 그리고 이어집니다" : "시험 문장입니다" }; }; loadedDevice = device; lastWarm = 0; return { device, warmMs: 0 };
    }
    const tf = await import("./vendor/transformers.min.js");
    const { env, pipeline } = tf;
    env.allowLocalModels = true; env.allowRemoteModels = false;
    env.localModelPath = "dubdubi-asr://models/";
    env.useBrowserCache = false;
    const wasm = env.backends.onnx.wasm;
    wasm.wasmPaths = new URL("./vendor/", location.href).href;
    wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
    wasm.proxy = device !== "webgpu"; // GPU 방식은 별도 작업 줄(proxy)과 함께 쓸 수 없다
    let pipe;
    try { pipe = await pipeline("automatic-speech-recognition", MODEL_ID, { dtype, device }); }
    catch (e) { if (device === "webgpu") { const er = new Error(String(e && e.message || e)); er.code = "gpu-failed"; throw er; } throw e; }
    const run = async (audio, extra) => pipe(audio, { ...OPTS, ...(extra || {}) });
    const t0 = performance.now();
    try { await run(new Float32Array(16000 * 3)); }
    catch (e) { if (device === "webgpu") { const er = new Error(String(e && e.message || e)); er.code = "gpu-failed"; throw er; } throw e; }
    asr = run; loadedDevice = device; lastWarm = Math.round(performance.now() - t0);
    emit("log", { line: `엔진 준비: ${device} 계산스레드 ${wasm.numThreads} 격리 ${self.crossOriginIsolated} 코어 ${navigator.hardwareConcurrency} 워밍업 ${lastWarm}ms` });
    return { device, warmMs: lastWarm };
  })();
  try { return await loading; } finally { loading = null; }
}
let lastWarm = null;

const lastInterim = {};        // 소리 입력별: 마지막으로 임시 받아쓰기를 한 말 구간과 길이
const finals = queue;          // 말이 끝난 조각(확정 받아쓰기 대기열)

// 다음에 할 일 고르기: 끝난 말(확정)이 먼저, 없으면 말하는 도중의 임시 받아쓰기.
function pickJob() {
  if (!asr) return null; // 모델이 아직 준비 중이면 소리만 모아 둔다
  if (finals.length) return { kind: "final", ...finals.shift() };
  for (const [name, s] of Object.entries(sources)) {
    const snap = s.seg.snapshot();
    if (!snap) continue;
    const li = lastInterim[name];
    if (li && li.id === snap.id && snap.ms - li.ms < 700) continue; // 새로 들어온 소리가 거의 없으면 건너뜀
    return { kind: "interim", source: name, id: snap.id, audio: snap.audio, ms: snap.ms };
  }
  return null;
}

const tokenCap = (sec) => Math.min(224, Math.ceil(sec * 8) + 16); // 헛소리가 길게 이어지는 것을 막는다

async function pump() {
  if (working) return; working = true;
  try {
    for (;;) {
      const job = pickJob();
      if (!job) break;
      const sec = job.audio.length / 16000;
      try {
        const t0 = performance.now();
        const out = await asr(job.audio, { max_new_tokens: tokenCap(sec) });
        const ms = Math.round(performance.now() - t0);
        const text = String((out && out.text) || "").replace(/\s+/g, " ").trim();
        const junk = !!text && isJunk(text);
        perfLog(job, sec, ms, text, junk);
        if (junk) debugWav(job);
        if (job.kind === "final") {
          lastMs = ms; lastInterim[job.source] = null;
          if (text && !junk && text !== lastText) { lastText = text; emit("text", { source: job.source, text }); }
          else emit("interim", { source: job.source, text: "" }); // 임시 글자를 지운다
        } else {
          const s = sources[job.source];
          if (s && s.seg.current() === job.id) { // 그 사이 말이 끝났거나 다른 구간이 되었다면 버린다
            lastInterim[job.source] = { id: job.id, ms: job.ms };
            lastMs = ms;
            if (text && !junk) emit("interim", { source: job.source, text });
          }
        }
        emit("status", { phase: "listening", pending: finals.length, lastMs });
      } catch (e) { emit("error", { source: job.source, message: "받아 적는 중 문제가 생겼어요: " + (e && e.message || e) }); }
    }
  } finally { working = false; emit("status", { phase: Object.keys(sources).length ? "listening" : "idle", pending: 0, lastMs }); }
}

async function openStream(name, deviceId) {
  if (bridge.test) return navigator.mediaDevices.getUserMedia({ audio: true });
  const dev = deviceId ? { deviceId: { exact: deviceId } } : {};
  if (name === "mic") return navigator.mediaDevices.getUserMedia({ audio: { ...dev, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  // 시스템 소리에 장치를 직접 골랐다면(스테레오 믹스 등) 그 입력으로 받는다. 안 골랐으면 컴퓨터에서 나오는 소리 전체.
  if (deviceId) return navigator.mediaDevices.getUserMedia({ audio: { ...dev, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  s.getVideoTracks().forEach((t) => { t.stop(); s.removeTrack(t); }); // 화면 영상은 필요 없다
  if (!s.getAudioTracks().length) { s.getTracks().forEach((t) => t.stop()); throw new Error("컴퓨터에서 나오는 소리를 잡지 못했어요."); }
  return s;
}

async function startSource(name, device, dtype, deviceId) {
  if (sources[name]) return;
  const stream = await openStream(name, deviceId); // 소리부터 바로 받기 시작한다(모델은 이어서 불러옴)
  const ctx = new AudioContext({ sampleRate: 16000 });
  const node = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain(); mute.gain.value = 0;
  const seg = createSegmenter({ sampleRate: 16000, onSegment: (audio, id) => { if (queue.length >= 4) queue.shift(); queue.push({ source: name, audio, id }); pump(); } });
  proc.onaudioprocess = (e) => { seg.feed(new Float32Array(e.inputBuffer.getChannelData(0))); if (!working) pump(); };
  node.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  const s = { stream, ctx, proc, seg };
  sources[name] = s;
  let loaded;
  if (!asr) emit("status", { phase: "loading" });
  try { loaded = await loadModel(device, dtype); }
  catch (e) { stopSource(name); throw e; }
  if (!sources[name]) return loaded; // 모델을 기다리는 사이 사용자가 껐다면 여기서 끝
  stream.getAudioTracks()[0].addEventListener("ended", () => { stopSource(name); emit("ended", { source: name, message: name === "mic" ? "마이크 연결이 끊겼어요." : "시스템 소리 입력이 끝났어요." }); });
  emit("status", { phase: "listening", pending: queue.length });
  return loaded;
}

function stopSource(name) {
  const s = sources[name]; if (!s) return;
  delete sources[name];
  try { s.proc.onaudioprocess = null; s.seg.flush(); } catch (e) {}
  try { s.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  try { s.ctx.close(); } catch (e) {}
  if (!Object.keys(sources).length) emit("status", { phase: "idle", pending: queue.length });
}

bridge.onCommand(async (c) => {
  const reply = (ok, extra) => emit("reply", { id: c.id, ok, ...(extra || {}) });
  try {
    if (c.cmd === "load") { const l = await loadModel(c.device, c.dtype); reply(true, { device: l && l.device, warmMs: l && l.warmMs }); }
    else if (c.cmd === "start") { const l = await startSource(c.source, c.device, c.dtype, c.deviceId); reply(true, { device: l && l.device, warmMs: l && l.warmMs }); }
    else if (c.cmd === "stop") { stopSource(c.source); reply(true, { active: Object.keys(sources) }); }
    else if (c.cmd === "devices") {
      if (bridge.test) { reply(true, { devices: [{ id: "fake-mic-1", label: "시험 마이크 1" }, { id: "fake-mic-2", label: "시험 스테레오 믹스" }] }); return; }
      let tmp = null; try { tmp = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) {} // 장치 이름을 보려면 한 번 열어야 한다
      const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications").map((d) => ({ id: d.deviceId, label: d.label || "(이름 없는 장치)" }));
      if (tmp) tmp.getTracks().forEach((t) => t.stop());
      reply(true, { devices: list });
    }
    else if (c.cmd === "info") reply(true, { isolated: self.crossOriginIsolated, threads: navigator.hardwareConcurrency, ...(await gpuInfo()) });
    else reply(false, { message: "알 수 없는 명령" });
  } catch (e) {
    const n = e && e.name;
    let m = String((e && e.message) || e);
    if (n === "NotAllowedError" || n === "SecurityError") m = c.source === "mic" ? "마이크 사용이 허용되지 않았어요. Windows 설정의 마이크 개인정보 권한을 확인해 주세요." : "시스템 소리를 사용할 수 없어요.";
    else if (n === "NotFoundError" || n === "OverconstrainedError") m = c.deviceId ? "고른 장치를 찾지 못했어요. 설정 > 음성 입력에서 다시 골라 주세요." : "사용할 수 있는 마이크를 찾지 못했어요.";
    reply(false, { message: m, code: e && e.code });
  }
});
emit("ready");
