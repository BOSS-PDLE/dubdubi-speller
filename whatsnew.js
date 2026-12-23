"use strict";
// 업데이트 직후 처음 켰을 때 "이번 버전에서 바뀐 점"을 한 번 보여 준다. 새로 설치한 경우에는 보여주지 않는다.
function whatsNew({ cfg, version, notes, popup, save, hadSettings = false }) {
  // 기록이 없어도 설정 파일이 이미 있었다면 이전 버전에서 올라온 것으로 본다.
  const prev = cfg.lastVersion != null ? cfg.lastVersion : (hadSettings ? "0" : null);
  cfg.lastVersion = version; save();
  if (prev == null || prev === version) return Promise.resolve(false);
  if (!notes || String(notes.version) !== String(version) || !Array.isArray(notes.items) || !notes.items.length) return Promise.resolve(false);
  return popup({ message: `v${version}으로 업데이트됐어요.`, detail: "이번에 바뀐 점", items: notes.items, buttons: ["확인"] }).result.then(() => true);
}
module.exports = { whatsNew };
