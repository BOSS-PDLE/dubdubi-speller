"use strict";
// GitHub Releases에서 새 버전을 확인하고, 사용자에게 물은 뒤 업데이트한다(설치형 전용, electron-updater).
// 안내 창은 프로그램 모양을 따르는 자체 창(popup)을 쓴다. 실패해도 프로그램 사용에는 영향이 없다.
function setupUpdater({ autoUpdater, popup, log = () => {} }) {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  let manual = false, asked = false, current = null;
  const major = (v) => String(v).replace(/\..*$/, "");

  autoUpdater.on("download-progress", (p) => { if (current) current.set({ progress: p && p.percent != null ? p.percent : 0 }); });

  autoUpdater.on("update-available", async (info) => {
    if (asked) return; asked = true;
    const p = current = popup({
      message: `새 버전 v${major(info.version)}이 나왔어요.`,
      detail: "지금 받아서 설치할까요? 설치 후 프로그램이 다시 시작되고, 설정과 NO:TE 단어는 그대로 유지돼요.",
      buttons: ["지금 업데이트", "나중에"],
    });
    const r = await p.result;
    if (r !== 0) { asked = false; current = null; return; }
    // 같은 창에서 내려받기 진행률을 보여 준다.
    const q = current = popup({ message: "새 버전을 내려받는 중이에요.", detail: "끝나면 다시 시작해서 설치할 수 있어요.", progress: 0, buttons: [] });
    try { await autoUpdater.downloadUpdate(); }
    catch (e) { log("download", e && e.message); q.set({ message: "내려받지 못했어요.", detail: "인터넷 연결을 확인하고 다시 시도해 주세요.", progress: null, buttons: ["확인"] }); await q.result; current = null; asked = false; }
  });
  autoUpdater.on("update-not-available", () => {
    if (manual) { manual = false; popup({ message: "지금 최신 버전이에요.", buttons: ["확인"] }); }
  });
  autoUpdater.on("update-downloaded", async () => {
    const q = current || popup({ message: "", buttons: [] });
    q.set({ message: "설치할 준비가 됐어요.", detail: "지금 다시 시작해서 설치할까요?", progress: null, buttons: ["지금 다시 시작", "나중에"] });
    const r = await q.result; current = null;
    if (r === 0) autoUpdater.quitAndInstall(false, true);
    else asked = false;
  });
  autoUpdater.on("error", (e) => {
    log("updater", e && e.message);
    if (manual) { manual = false; popup({ message: "새 버전을 확인하지 못했어요.", detail: "인터넷 연결을 확인하고 다시 시도해 주세요.", buttons: ["확인"] }); }
  });

  return {
    check(isManual) { manual = !!isManual; asked = false; return autoUpdater.checkForUpdates().catch((e) => log("check", e && e.message)); },
  };
}
module.exports = { setupUpdater };
