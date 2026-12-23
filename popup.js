"use strict";
// 프로그램 모양(색·글꼴)을 따르는 안내 창. 운영체제 기본 상자 대신 쓴다.
const path = require("path");

function createPopup({ BrowserWindow, ipcMain, getParent, getLook, version }) {
  // spec: { message, detail, items, buttons, progress }  → { set(patch), close(), result: Promise<number> }  (창을 닫으면 -1)
  return function open(spec) {
    const parent = getParent && getParent();
    const win = new BrowserWindow({
      width: 440, height: 240, useContentSize: true,
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      show: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      title: "둡둡이 맞춤법", icon: path.join(__dirname, "icon.png"), backgroundColor: "#f2f0ea", autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, "popup-preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());

    let done = false, resolveFn;
    const result = new Promise((r) => { resolveFn = r; });
    const finish = (i) => { if (done) return; done = true; ipcMain.removeListener("popup:choose", onChoose); ipcMain.removeListener("popup:size", onSize); resolveFn(i); if (!win.isDestroyed()) win.destroy(); };
    const onChoose = (e, i) => { if (e.sender === win.webContents) finish(Number.isInteger(i) ? i : -1); };
    let shown = false;
    const onSize = (e, h) => {
      if (e.sender !== win.webContents || win.isDestroyed() || !Number.isFinite(h)) return;
      win.setContentSize(440, Math.max(120, Math.min(640, Math.ceil(h))));
      if (!shown) { shown = true; win.show(); }
    };
    ipcMain.on("popup:choose", onChoose); ipcMain.on("popup:size", onSize);
    win.on("closed", () => finish(-1));
    win.webContents.once("did-finish-load", () => { if (!win.isDestroyed()) win.webContents.send("popup:init", { ...spec, version, look: getLook ? getLook() : null }); });
    win.loadFile(path.join(__dirname, "popup.html"));
    return {
      result,
      set(patch) { if (!done && !win.isDestroyed()) win.webContents.send("popup:set", patch); },
      close() { finish(-1); },
    };
  };
}
module.exports = { createPopup };
