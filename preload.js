"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("nativeApi", {
  isApp: true,
  getItem: (k) => ipcRenderer.sendSync("store:get", String(k)),
  setItem: (k, v) => ipcRenderer.send("store:set", String(k), String(v)),
  check: (engine, text) => ipcRenderer.invoke("check", { engine, text }),
  setTop: (on) => ipcRenderer.invoke("top:set", !!on),
  save: (name, data) => ipcRenderer.invoke("file:save", String(name), String(data)),
  copy: (text) => ipcRenderer.invoke("clip:copy", String(text)),
  asr: {
    toggle: (source, on) => ipcRenderer.invoke("asr:toggle", { source: String(source), on: !!on }),
    prewarm: (on) => ipcRenderer.invoke("asr:prewarm", !!on),
    devices: () => ipcRenderer.invoke("asr:devices"),
    modelInfo: () => ipcRenderer.invoke("asr:modelInfo"),
    modelClear: () => ipcRenderer.invoke("asr:modelClear"),
    onEvent: (cb) => ipcRenderer.on("asr:event", (_e, d) => cb(d)),
  },
});
