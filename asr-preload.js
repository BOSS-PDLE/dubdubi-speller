"use strict";
// 보이지 않는 음성 엔진 창 전용 연결 통로. 메인 화면과는 별개다.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("asrBridge", {
  test: process.argv.includes("--asr-test"),
  testGpu: process.argv.includes("--asr-gpu"),
  testDelay: Number((process.argv.find((x) => x.startsWith("--asr-delay=")) || "=0").split("=")[1]) || 0,
  testCorrupt: process.argv.includes("--asr-corrupt"),
  testGpuFail: process.argv.includes("--asr-gpufail"),
  onCommand: (cb) => ipcRenderer.on("asr:cmd", (_e, c) => cb(c)),
  emit: (type, payload) => ipcRenderer.send("asr:evt", { type, ...(payload || {}) }),
});
