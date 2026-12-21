"use strict";
// GitHub Releases에서 새 버전을 확인하고, 사용자에게 물은 뒤 업데이트한다(설치형 전용, electron-updater).
// 실패해도 프로그램 사용에는 영향이 없다.
function setupUpdater({ autoUpdater, dialog, getWindow, log = () => {} }) {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  let manual = false, asked = false;

  const box = (opts) => dialog.showMessageBox(getWindow(), { type: "question", noLink: true, ...opts });

  autoUpdater.on("update-available", async (info) => {
    if (asked) return; asked = true;
    const r = await box({
      title: "업데이트",
      message: `새 버전 v${String(info.version).replace(/\..*$/, "")}이 나왔어요.`,
      detail: "지금 받아서 설치할까요? 설치 후 프로그램이 다시 시작되고, 설정과 NO:TE 단어는 그대로 유지돼요.",
      buttons: ["지금 업데이트", "나중에"], defaultId: 0, cancelId: 1,
    });
    if (r.response === 0) { try { await autoUpdater.downloadUpdate(); } catch (e) { log("download", e && e.message); } }
    else asked = false;
  });
  autoUpdater.on("update-not-available", () => {
    if (manual) { manual = false; box({ type: "info", title: "업데이트", message: "지금 최신 버전이에요.", buttons: ["확인"] }); }
  });
  autoUpdater.on("update-downloaded", async () => {
    const r = await box({
      title: "업데이트 준비 완료", message: "설치할 준비가 됐어요.",
      detail: "지금 다시 시작해서 설치할까요?", buttons: ["지금 다시 시작", "나중에"], defaultId: 0, cancelId: 1,
    });
    if (r.response === 0) autoUpdater.quitAndInstall(false, true);
  });
  autoUpdater.on("error", (e) => {
    log("updater", e && e.message);
    if (manual) { manual = false; box({ type: "warning", title: "업데이트", message: "새 버전을 확인하지 못했어요.", detail: "인터넷 연결을 확인하고 다시 시도해 주세요.", buttons: ["확인"] }); }
  });

  return {
    check(isManual) { manual = !!isManual; asked = false; return autoUpdater.checkForUpdates().catch((e) => log("check", e && e.message)); },
  };
}
module.exports = { setupUpdater };
