// 소리 조각을 받아 "말이 나온 구간"만 잘라 내는 간단한 음성 구간 감지기(순수 계산, 화면·장치와 무관).
export function createSegmenter({ sampleRate = 16000, onSegment, endSilenceMs = 500, longSpeechMs = 8000, longEndSilenceMs = 250, maxSeconds = 20, minSpeechMs = 400, minPeak = 0.02 } = {}) {
  let floor = 0.003, segId = 0;            // 주변 잡음 크기 추정치
  let inSpeech = false, chunks = [], total = 0, silenceMs = 0, speechMs = 0, peak = 0, pre = null;

  const rmsOf = (a) => { let s = 0, p = 0; for (let i = 0; i < a.length; i++) { const v = a[i]; s += v * v; const x = v < 0 ? -v : v; if (x > p) p = x; } return { rms: Math.sqrt(s / (a.length || 1)), peak: p }; };
  const reset = () => { inSpeech = false; chunks = []; total = 0; silenceMs = 0; speechMs = 0; peak = 0; };
  function finish() {
    const ok = speechMs >= minSpeechMs && peak >= minPeak;
    if (ok) {
      const out = new Float32Array(total); let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.length; }
      const id = segId; reset(); onSegment(out, id);
    } else reset();
  }
  function feed(frame) {
    const ms = (frame.length / sampleRate) * 1000;
    const { rms, peak: p } = rmsOf(frame);
    const thr = Math.max(0.01, floor * 2.5);
    const voiced = rms > thr;
    if (!inSpeech) {
      if (voiced) {
        inSpeech = true; segId++; chunks = pre ? [pre] : []; total = pre ? pre.length : 0; speechMs = 0; silenceMs = 0; peak = 0;
      } else { floor = floor * 0.95 + rms * 0.05; pre = frame; return; }
    }
    chunks.push(frame); total += frame.length;
    if (p > peak) peak = p;
    if (voiced) { speechMs += ms; silenceMs = 0; } else silenceMs += ms;
    if (silenceMs >= (speechMs >= longSpeechMs ? longEndSilenceMs : endSilenceMs) || total / sampleRate >= maxSeconds) finish();
  }
  // 말하는 도중에 지금까지의 소리를 복사해 돌려준다(임시 받아쓰기용).
  function snapshot(minSpeechMs2 = 1600) {
    if (!inSpeech || speechMs < minSpeechMs2 || peak < minPeak) return null;
    const out = new Float32Array(total); let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return { id: segId, audio: out, ms: (total / sampleRate) * 1000 };
  }
  const current = () => (inSpeech ? segId : 0);
  function flush() { if (inSpeech) finish(); else reset(); }
  return { feed, flush, snapshot, current };
}
