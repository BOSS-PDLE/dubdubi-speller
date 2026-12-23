"use strict";
const { app, BrowserWindow, ipcMain, dialog, clipboard, Menu, screen, net, protocol, session, desktopCapturer } = require("electron");
const path = require("path");
const fs = require("fs");
const { makeSpeller } = require("./speller");
const { registerScheme, createVoice } = require("./voice");
const { createPopup } = require("./popup");
registerScheme(protocol); // 음성 엔진 전용 주소 형식(앱이 준비되기 전에 등록해야 함)

const TEST = process.env.NODE_ENV === "test"; // 시험용 설정은 이 값일 때만 쓴다
// 이름이 바뀌어도 이전 설정(NO:TE 등)을 이어 쓰도록 저장 위치를 고정한다.
app.setPath("userData", path.join(app.getPath("appData"), "SpellChecker"));
if (TEST && process.env.SC_USER_DATA) app.setPath("userData", process.env.SC_USER_DATA);

let win = null;
let cfg = { kv: {} };
let timer = null;
let updater = null;
let voice = null;
let popup = null;
const cfgFile = () => path.join(app.getPath("userData"), "settings.json");

function load() {
  try {
    const c = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
    if (c && typeof c === "object") cfg = { ...c };
  } catch (e) { /* 처음 실행 */ }
  if (!cfg.kv || typeof cfg.kv !== "object") cfg.kv = {};
}
function flush() {
  try {
    fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
    const tmp = cfgFile() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(cfg));
    fs.renameSync(tmp, cfgFile());
  } catch (e) { /* 저장 실패는 무시 */ }
}
function save() { clearTimeout(timer); timer = setTimeout(flush, 250); }

const speller = makeSpeller({
  netFetch: (u, i) => net.fetch(u, i),
  ...(TEST ? { naverUrl: process.env.SC_NAVER_URL, naverPage: process.env.SC_NAVER_PAGE, daumUrl: process.env.SC_DAUM_URL, gapMs: 0 } : {}),
});

function validBounds(b) {
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return null;
  const out = { width: Math.max(380, Math.min(b.width, 5000)), height: Math.max(420, Math.min(b.height, 5000)) };
  if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
    const seen = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x >= a.x - 50 && b.y >= a.y - 10 && b.x < a.x + a.width - 100 && b.y < a.y + a.height - 100;
    });
    if (seen) { out.x = Math.round(b.x); out.y = Math.round(b.y); }
  }
  return out;
}

function createWindow() {
  win = new BrowserWindow({
    width: 900, height: 780, minWidth: 300, minHeight: 260,
    ...(validBounds(cfg.bounds) || {}),
    show: false,
    icon: path.join(__dirname, "icon.png"),
    backgroundColor: "#f3f6f4",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      spellcheck: false, devTools: TEST,
    },
  });
  win.setMenuBarVisibility(false);
  if (cfg.kv.pin === "1") win.setAlwaysOnTop(true);
  win.once("ready-to-show", () => win.show());
  const remember = () => { if (!win.isMinimized() && !win.isMaximized()) { cfg.bounds = win.getNormalBounds(); save(); } };
  win.on("resize", remember); win.on("move", remember);
  win.on("close", flush);
  // 보이지 않는 음성 엔진 창이 남아 앱이 안 꺼지는 일을 막는다: 메인 창이 닫히면 앱 전체를 끝낸다
  win.on("closed", () => { win = null; app.quit(); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, "index.html"));
}

const trusted = (e) => !!(win && e.sender === win.webContents && String(e.senderFrame && e.senderFrame.url).startsWith("file://"));

function setup() {
  ipcMain.on("store:get", (e, k) => { e.returnValue = trusted(e) && typeof k === "string" && k in cfg.kv ? cfg.kv[k] : null; });
  ipcMain.on("store:set", (e, k, v) => {
    if (!trusted(e) || typeof k !== "string" || typeof v !== "string" || v.length > 1e6) return;
    cfg.kv[k] = v; save();
  });
  ipcMain.handle("check", async (e, req) => {
    if (!trusted(e)) return { ok: false, code: "api", message: "허용되지 않은 요청이에요." };
    const { engine, text } = req || {};
    if (!["both", "naver", "daum"].includes(engine) || typeof text !== "string" || !text.trim() || text.length > 30000) {
      return { ok: false, code: "bad_request", message: "요청이 올바르지 않아요." };
    }
    try {
      const r = await speller.check(engine, text);
      return { ok: true, typos: r.typos, warn: r.warn };
    } catch (err) {
      return { ok: false, code: err.code || "network", message: String(err.message || "") };
    }
  });
  ipcMain.handle("top:set", (e, on) => {
    if (!trusted(e)) return false;
    win.setAlwaysOnTop(!!on); cfg.kv.pin = on ? "1" : "0"; save();
    return win.isAlwaysOnTop();
  });
  ipcMain.handle("clip:copy", (e, t) => { if (trusted(e) && typeof t === "string") clipboard.writeText(t); return true; });
  ipcMain.handle("file:save", async (e, name, data) => {
    if (!trusted(e) || typeof name !== "string" || typeof data !== "string") return { ok: false };
    const safe = name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "교정본.txt";
    let target = TEST && process.env.SC_SAVE_TO;
    if (!target) {
      const r = await dialog.showSaveDialog(win, {
        defaultPath: path.join(app.getPath("documents"), safe),
        filters: [{ name: "텍스트·자막 파일", extensions: ["txt", "srt", "vtt"] }, { name: "모든 파일", extensions: ["*"] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      target = r.filePath;
    }
    fs.writeFileSync(target, data, "utf8");
    return { ok: true };
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
    else if (app.isReady()) createWindow();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    const hadSettings = fs.existsSync(cfgFile());
    load(); setup(); createWindow();
    popup = createPopup({
      BrowserWindow, ipcMain, getParent: () => win, version: String(parseInt(app.getVersion(), 10)),
      getLook: () => { try { const l = JSON.parse(cfg.kv.look2); return { c: l.c, ink: l.ink, s: l.s }; } catch (e) { return null; } },
    });
    voice = createVoice({ app, BrowserWindow, ipcMain, dialog, net, protocol, session, desktopCapturer, getMainWin: () => win, getKv: () => cfg.kv, setKv: (k, val) => { cfg.kv[k] = val; save(); }, TEST });
    voice.init();
    // 프로그램이 뜬 직후 화면이 한가해지면 음성 모델을 미리 불러와 둔다.
    if (!TEST || process.env.SC_PREWARM) setTimeout(() => voice.prewarm(), TEST ? 500 : 3000);
    if (TEST && process.env.SC_POPUP_DEMO) {
      win.webContents.once("did-finish-load", () => {
        const kind = process.env.SC_POPUP_DEMO;
        if (kind === "notes") popup({ message: "v10으로 업데이트됐어요.", detail: "이번에 바뀐 점", items: ["말하는 도중에도 글자가 바로 나타나요.", "글자 수를 원문 제목 오른쪽으로 옮겼어요."], buttons: ["확인"] });
        else if (kind === "ask") popup({ message: "새 버전 v10이 나왔어요.", detail: "지금 받아서 설치할까요? 설치 후 프로그램이 다시 시작되고, 설정과 NO:TE 단어는 그대로 유지돼요.", buttons: ["지금 업데이트", "나중에"] });
        else { const p = popup({ message: "새 버전을 내려받는 중이에요.", detail: "끝나면 다시 시작해서 설치할 수 있어요.", progress: 42, buttons: [] }); setTimeout(() => p.set({ progress: 63 }), 300); }
      });
    }
    // 업데이트 직후 첫 실행이면 바뀐 점을 알려 준다(시험 실행에서는 건너뜀).
    if (!TEST) {
      try {
        const notes = JSON.parse(fs.readFileSync(path.join(__dirname, "notes.json"), "utf8"));
        const ver = String(parseInt(app.getVersion(), 10));
        win.webContents.once("did-finish-load", () => {
          require("./whatsnew").whatsNew({ cfg, version: ver, notes, popup, save, hadSettings }).catch(() => {});
        });
      } catch (e) { /* 안내가 없어도 프로그램은 그대로 쓴다 */ }
    }
    // 설치형으로 설치된 경우에만 시작할 때 GitHub에서 새 버전을 확인한다(시험 실행·개발 실행에서는 건너뜀).
    if (!TEST && app.isPackaged && fs.existsSync(path.join(process.resourcesPath, "app-update.yml"))) {
      try {
        const { autoUpdater } = require("electron-updater");
        const { setupUpdater } = require("./updater");
        updater = setupUpdater({ autoUpdater, popup });
        setTimeout(() => updater.check(false), 4000);
      } catch (e) { /* 업데이트 기능이 없어도 프로그램은 그대로 쓴다 */ }
    }
  });
  app.on("before-quit", () => { if (voice) voice.shutdown(); });
  app.on("window-all-closed", () => app.quit());
}
