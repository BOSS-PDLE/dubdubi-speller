"use strict";
// 안내 창(업데이트 등) 전용 연결 통로.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("popupApi", {
  onInit: (cb) => ipcRenderer.on("popup:init", (_e, d) => cb(d)),
  onSet: (cb) => ipcRenderer.on("popup:set", (_e, d) => cb(d)),
  choose: (i) => ipcRenderer.send("popup:choose", Number(i)),
  size: (h) => ipcRenderer.send("popup:size", Number(h)),
});
