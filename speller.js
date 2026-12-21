"use strict";
// 네이버·다음 웹 맞춤법 검사기 호출 (메인 프로세스에서만 사용).
// 호출 방식은 공개 프로젝트 hanspell(MIT, 9beach)의 방식을 참고해 새로 구현했다.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const NAVER_URL = "https://m.search.naver.com/p/csearch/ocontent/util/SpellerProxy";
const NAVER_PAGE = "https://search.naver.com/search.naver?query=%EB%A7%9E%EC%B6%A4%EB%B2%95+%EA%B2%80%EC%82%AC%EA%B8%B0";
const DAUM_URL = "https://dic.daum.net/grammar_checker.do";
const NAVER_MAX_WORDS = 70;      // 네이버: 한 번에 보낼 어절 수 (주소 길이 한도 때문)
const NAVER_MAX_ENCODED = 2800;  // 네이버: 주소에 들어가는 글자 길이 한도
const DAUM_MAX_CHARS = 1000;     // 다음: 한 번에 보낼 글자 수
const NAVER_NOTE = {
  red: "맞춤법 오류예요.",
  green: "띄어쓰기 오류예요.",
  blue: "표준어이거나 문맥에 더 알맞은 표현인지 확인해 보세요.",
  violet: "표준어이거나 문맥에 더 알맞은 표현인지 확인해 보세요.",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function fail(code, message) { const e = new Error(message); e.code = code; return e; }

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’" };
function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, g) => {
    if (g[0] === "#") {
      const n = g[1].toLowerCase() === "x" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    const k = g.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ENT, k) ? ENT[k] : m;
  });
}

// 글을 어절 수와 주소 길이에 맞게 줄 단위로 묶는다 (한 줄이 너무 길면 어절 단위로 자른다).
function splitText(text, { maxWords = Infinity, maxChars = Infinity, maxEncoded = Infinity }) {
  const fits = (s) => s.split(/\s+/).filter(Boolean).length <= maxWords && s.length <= maxChars && encodeURIComponent(s).length <= maxEncoded;
  const parts = [];
  let cur = "";
  const push = () => { if (cur.trim()) parts.push(cur); cur = ""; };
  const pieces = [];
  text.split("\n").forEach((line) => {
    if (fits(line)) { pieces.push(line); return; }
    let buf = "";
    line.split(/(?<=\s)/).forEach((w) => {
      if (buf && !fits(buf + w)) { pieces.push(buf); buf = ""; }
      buf += w;
    });
    if (buf) pieces.push(buf);
  });
  pieces.forEach((p) => {
    const next = cur ? cur + "\n" + p : p;
    if (cur && !fits(next)) { push(); cur = p; } else cur = next;
  });
  push();
  return parts;
}

class Gate { // 같은 서비스에 너무 빨리 연달아 요청하지 않도록 간격을 둔다
  constructor(gap) { this.gap = gap; this.next = 0; }
  async wait() {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gap;
    if (at > now) await sleep(at - now);
  }
}

function makeSpeller(opt = {}) {
  const naverUrl = opt.naverUrl || NAVER_URL;
  const naverPage = opt.naverPage || NAVER_PAGE;
  const daumUrl = opt.daumUrl || DAUM_URL;
  const timeoutMs = opt.timeoutMs || 20000;
  const gap = opt.gapMs == null ? 400 : opt.gapMs;
  const gates = { naver: new Gate(gap), daum: new Gate(gap) };
  let passport = null;

  async function http(url, init, name) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const run = async (f) => f(url, { ...init, signal: ctl.signal });
    try {
      let res;
      try { res = await run(fetch); }
      catch (e) { if (opt.netFetch) res = await run(opt.netFetch); else throw e; }
      const body = await res.text();
      if (res.status === 403 || res.status === 429) throw fail("blocked", `${name}: 접근이 막혔어요 (HTTP ${res.status})`);
      if (!res.ok) throw fail("network", `${name}: HTTP ${res.status}`);
      return body;
    } catch (e) {
      if (e.code) throw e;
      throw fail("network", `${name}: ${e.name === "AbortError" ? "응답이 너무 오래 걸려요" : "연결할 수 없어요"}`);
    } finally { clearTimeout(timer); }
  }

  // ---------- 네이버 ----------
  async function getPassport(force) {
    if (!force && passport) return passport;
    const body = await http(naverPage, { headers: { "User-Agent": UA } }, "네이버");
    const m = body.match(/passportKey=([a-f0-9]+)/);
    if (!m) throw fail("format", "네이버: 검사에 필요한 키를 찾지 못했어요");
    passport = m[1];
    return passport;
  }
  function parseNaver(result) {
    if (!result || !result.errata_count) return [];
    const origins = [], fixes = [];
    let m;
    const reSpan = /<span class='result_underline'>([\s\S]*?)<\/span>/g;
    while ((m = reSpan.exec(result.origin_html || "")) !== null) origins.push(decode(m[1]));
    const reEm = /<em class='([a-z]+)_text'>([\s\S]*?)<\/em>/g;
    while ((m = reEm.exec(result.html || "")) !== null) fixes.push({ color: m[1], text: decode(m[2]) });
    const out = [];
    for (let i = 0; i < Math.min(origins.length, fixes.length); i++) {
      const token = origins[i].trim(), fix = fixes[i].text.trim();
      if (!token || !fix || token === fix) continue;
      // 짝이 어긋난 것으로 보이는 터무니없는 제안은 버린다
      if (fix.length > token.length * 3 + 6 || token.length > fix.length * 3 + 6) continue;
      out.push({ token, fix, why: NAVER_NOTE[fixes[i].color] || "", example: "", engine: "네이버" });
    }
    return out;
  }
  async function naverOne(part) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await gates.naver.wait();
      const key = await getPassport(attempt > 0);
      const url = `${naverUrl}?_callback=jQuery&q=${encodeURIComponent(part)}&where=nexearch&color_blindness=0&passportKey=${key}`;
      const body = await http(url, { headers: { "User-Agent": UA, Referer: "https://search.naver.com/" } }, "네이버");
      if (body.includes("유효한 키가 아닙니다")) { passport = null; continue; }
      const a = body.indexOf("("), b = body.lastIndexOf(")");
      if (a < 0 || b <= a) throw fail("format", "네이버: 응답 모양이 달라요");
      let json;
      try { json = JSON.parse(body.slice(a + 1, b)); } catch (e) { throw fail("format", "네이버: 응답을 읽지 못했어요"); }
      const result = json && json.message && json.message.result;
      if (!result) throw fail("format", `네이버: ${(json && json.message && json.message.error) || "응답이 비어 있어요"}`);
      return parseNaver(result);
    }
    throw fail("format", "네이버: 키를 새로 받았지만 다시 거절됐어요");
  }
  async function runNaver(text) {
    const all = [];
    for (const part of splitText(text, { maxWords: NAVER_MAX_WORDS, maxEncoded: NAVER_MAX_ENCODED })) all.push(...(await naverOne(part)));
    return all;
  }

  // ---------- 다음 ----------
  function attr(s, key) {
    const f = s.indexOf(key);
    const q1 = s.indexOf('"', f + 1);
    const q2 = s.indexOf('"', q1 + 1);
    return s.substr(q1 + 1, q2 - q1 - 1);
  }
  function parseDaum(html) {
    const out = [];
    let found = -1;
    for (;;) {
      found = html.indexOf("data-error-type", found + 1);
      if (found === -1) break;
      const end = html.indexOf(">", found + 1);
      const line = html.substr(found, end - found);
      const token = decode(attr(line, "data-error-input=")).trim();
      const fix = decode(attr(line, "data-error-output=")).trim();
      const infoBegin = html.indexOf("<div>", found);
      let infoEnd = html.indexOf("</div>", infoBegin + 1);
      const infoNextEnd = html.indexOf("</div>", infoEnd + 1);
      const nextFound = html.indexOf("inner_spell", infoBegin);
      if (infoNextEnd !== -1 && (nextFound === -1 || nextFound > infoNextEnd)) infoEnd = infoNextEnd;
      let info = infoBegin < 0 ? "" : decode(html.substr(infoBegin, infoEnd + 6 - infoBegin))
        .replace(/\t/g, "")
        .replace(/<strong class[^>]*>[^>]*>\n/gi, "")
        .replace(/<br[^>]*>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/\n\n\n\n\n/g, "\n(예)\n")
        .replace(/\n\n*$/g, "")
        .replace(/^[ \n][ \n]*/g, "");
      if (info === "도움말이 없습니다.") info = "";
      const [why, ...ex] = info.split("\n(예)\n");
      const clean = (s) => s.replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();
      if (!token || !fix || token === fix) continue;
      out.push({ token, fix, why: clean(why || ""), example: clean(ex.join(" ")), engine: "다음" });
    }
    return out;
  }
  async function daumOne(part) {
    await gates.daum.wait();
    const body = await http(daumUrl, {
      method: "POST",
      headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ sentence: part }),
    }, "다음");
    if (body.indexOf('="screen_out">맞춤법 검사기 본문</h2>') === -1) throw fail("format", "다음: 응답 모양이 달라요");
    return parseDaum(body);
  }
  async function runDaum(text) {
    const all = [];
    for (const part of splitText(text, { maxChars: DAUM_MAX_CHARS })) all.push(...(await daumOne(part)));
    return all;
  }

  // ---------- 합치기 ----------
  function merge(into, list) {
    list.forEach((t) => {
      const have = into.find((x) => x.token === t.token);
      if (!have) { into.push({ ...t }); return; }
      // 같은 말을 둘 다 잡았으면, 고침은 먼저 온 쪽을 쓰고 설명은 더 자세한 쪽을 쓴다
      if (t.engine === "다음" && t.why && (!have.why || have.engine === "네이버")) { have.why = t.why; have.example = t.example; }
    });
  }
  async function check(engine, text) {
    const jobs = [];
    if (engine !== "daum") jobs.push(["네이버", runNaver(text)]);
    if (engine !== "naver") jobs.push(["다음", runDaum(text)]);
    const res = await Promise.allSettled(jobs.map((j) => j[1]));
    const typos = [], warn = [];
    let first = null;
    res.forEach((r, k) => {
      if (r.status === "fulfilled") merge(typos, r.value);
      else { warn.push({ engine: jobs[k][0], message: r.reason.message }); first = first || r.reason; }
    });
    if (warn.length === jobs.length) throw fail(first.code || "network", warn.map((w) => w.message).join(" / "));
    return { typos, warn };
  }
  return { check, _parseNaver: parseNaver, _parseDaum: parseDaum };
}

module.exports = { makeSpeller, splitText, decode };
