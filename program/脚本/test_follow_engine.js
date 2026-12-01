#!/usr/bin/env node
"use strict";
/**
 * 古琴跟谱状态机自动化测试（零外部依赖，直接从模板/交付页 HTML 提取真实源码执行）
 *
 * 运行：
 *   node program/脚本/test_follow_engine.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SCRIPTS_DIR = __dirname;
const PROGRAM_DIR = path.dirname(SCRIPTS_DIR);
const TEMPLATE_HTML = path.join(PROGRAM_DIR, ".agents", "skills", "guqin-score-page", "templates", "page.template.html");
const NEON_HTML = path.join(PROGRAM_DIR, "模板", "页面变体-Gemini-4-Neon-对谱精简版.html");
const AGRON_HTML = path.join(PROGRAM_DIR, "模板", "agron模板 · 青城山下白素贞.html");

function extractEngineSource(htmlPath) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const startMark = "/* === FOLLOW_ENGINE_START === */";
  const endMark = "/* === FOLLOW_ENGINE_END === */";
  const s = html.indexOf(startMark);
  const e = html.indexOf(endMark);
  assert.ok(s >= 0 && e > s, `未在 ${path.basename(htmlPath)} 中找到 FOLLOW_ENGINE 锚点`);
  return { html, src: html.slice(s, e + endMark.length) };
}

function loadCreateFollowEngine(src) {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${src}\nthis.createFollowEngine = createFollowEngine;`, ctx);
  assert.strictEqual(typeof ctx.createFollowEngine, "function", "未能加载 createFollowEngine");
  return ctx.createFollowEngine;
}

// MIDI -> 频率（A4 = 440Hz）
const midiToFreq = m => 440 * Math.pow(2, (m - 69) / 12);

// 构造标准测试音符
function makeCell(r, ni, pc, d = 1, rest = 0) {
  return { r, ni, p: rest ? [] : ["1"], pcs: rest ? [] : (Array.isArray(pc) ? pc : [pc]), d, rest, harm: 0 };
}

// 模拟按 45ms 采样一步步推进的工具
function feedFrames(engine, startMs, count, fn) {
  const results = [];
  for (let i = 0; i < count; i++) {
    const now = startMs + i * 45;
    results.push(engine.step(fn(i, now)));
  }
  return results;
}

// 模拟一次标准拨弦：1 帧起音尖峰 + 若干衰减余音帧
function pluck(engine, startMs, midi, opts = {}) {
  const {
    frames = 4,
    mode = "smart",
    spd = 1,
    sens = 6,
    peakRms = 0.08,
    decay = 0.85,
    freq = midi > 0 ? midiToFreq(midi) : -1,
    micMuted = false
  } = opts;
  return feedFrames(engine, startMs, frames, (i, now) => ({
    now,
    rms: peakRms * Math.pow(decay, i),
    freq,
    micMuted,
    mode,
    spd,
    sens
  }));
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err.stack || err.message}`);
  }
}

console.log("古琴跟谱状态机自动化测试\n");

// 0. 读取三份页面并验证同源一致性与文案去除计数
const tplData = extractEngineSource(TEMPLATE_HTML);
const neonData = extractEngineSource(NEON_HTML);
const agronData = extractEngineSource(AGRON_HTML);
const createFollowEngine = loadCreateFollowEngine(tplData.src);

test("T0 模板与两份交付页的状态机源码一致、已去计数且 micTick 走真实 micMuted 分支", () => {
  assert.strictEqual(neonData.src, tplData.src, "Neon 交付页与 page.template.html 状态机不一致");
  assert.strictEqual(agronData.src, tplData.src, "Agron 参照页与 page.template.html 状态机不一致（需重跑 build）");
  for (const [label, data] of [["page.template.html", tplData], ["Neon 交付页", neonData], ["Agron 参照页", agronData]]) {
    assert.ok(!data.html.includes('id="hitCnt"'), `${label} 仍残留 hitCnt`);
    assert.ok(!data.html.includes('id="missCnt"'), `${label} 仍残留 missCnt`);
    assert.ok(!data.html.includes("待校准"), `${label} 仍残留「待校准」文案`);
    assert.ok(!data.html.includes("if (now < micMuteUntil) return;"), `${label} 的 micTick 不应提前 return 绕过状态机`);
    assert.ok(data.html.includes("micMuted: now < micMuteUntil"), `${label} 的 micTick 必须向 follow.step 传入 micMuted: now < micMuteUntil`);
  }
});

test("T1 正常逐音推进：单帧音高不误推，连续两帧匹配才推进并自动跨过休止符", () => {
  const cells = [
    makeCell(0, 0, 0, 0.5, 1), // 休止
    makeCell(0, 1, 0, 1, 0),   // C
    makeCell(0, 2, 0, 0.5, 1), // 休止
    makeCell(0, 3, 2, 1, 0),   // D
    makeCell(0, 4, 4, 1, 0)    // E
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  assert.strictEqual(eng.start(1000, 1), 1, "start 应自动跳过首位休止符");

  // 仅 1 帧 C4 不应推进
  const r1 = eng.step({ now: 1045, rms: 0.08, freq: midiToFreq(60), micMuted: false, mode: "strict", spd: 1, sens: 6 });
  assert.strictEqual(r1.action, "listening");
  assert.strictEqual(eng.state.idx, 1);

  // 第 2 帧 C4 稳定确认 -> 推进并跨过 index=2 的休止符，落到 index=3
  const r2 = eng.step({ now: 1090, rms: 0.06, freq: midiToFreq(60), micMuted: false, mode: "strict", spd: 1, sens: 6 });
  assert.strictEqual(r2.action, "advance_pitch");
  assert.strictEqual(eng.state.idx, 3);
  assert.strictEqual(eng.state.restHoldMs, 500, "跨过 0.5 拍休止符应累计 500ms");

  // 再弹 D4、E4 走完
  pluck(eng, 1800, 62, { mode: "strict" });
  assert.strictEqual(eng.state.idx, 4);
  pluck(eng, 2600, 64, { mode: "strict" });
  assert.strictEqual(eng.state.idx, 5);
});

test("T2 方案 A 核心（你停光标就停）：智能伴随下停琴后长余音 4 秒绝不自动盲滑", () => {
  const cells = [
    makeCell(0, 0, 0, 1, 0), // C (1000ms)
    makeCell(0, 1, 2, 1, 0), // D (1000ms)
    makeCell(0, 2, 4, 1, 0), // E (1000ms)
    makeCell(0, 3, 7, 1, 0)  // G (1000ms)
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);

  // 弹响第 1 音 C4，进入 smartStarted=true，光标停在 index=1 (D)
  pluck(eng, 1000, 60, { mode: "smart", frames: 3, peakRms: 0.09 });
  assert.strictEqual(eng.state.smartStarted, true);
  assert.strictEqual(eng.state.idx, 1);

  // 玩家停手离开：模拟古琴长余音持续 4 秒（90 帧 × 45ms = 4050ms），能量缓慢衰减但一直高于门限，无新起音
  let rms = 0.05;
  const tailRes = feedFrames(eng, 1180, 90, (i, now) => {
    rms = Math.max(0.008, rms * 0.975);
    return { now, rms, freq: midiToFreq(60), micMuted: false, mode: "smart", spd: 1, sens: 6 };
  });
  assert.strictEqual(eng.state.idx, 1, "停琴后长余音不应触发任何自动盲推");
  assert.ok(tailRes.every(r => !r.action.startsWith("advance_")), "长余音期间不应有任何 advance 动作");
});

test("T3 方案 A + 弦音可信度：咳嗽/碰桌等无音高噪声不推进，确认窗口内稳定弦音起音才推进 1 音", () => {
  const cells = [
    makeCell(0, 0, 0, 1, 0), // C (1000ms)
    makeCell(0, 1, 2, 1, 0), // D (1000ms)
    makeCell(0, 2, 4, 1, 0)  // E (1000ms)
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);

  pluck(eng, 1000, 60, { mode: "smart", frames: 3 });
  assert.strictEqual(eng.state.idx, 1);

  // 回落包络后，在达到节拍门槛（>=920ms）时模拟“咳嗽/碰桌”（高能量起音但无稳定音高 freq=-1）-> 绝不推进
  feedFrames(eng, 1200, 18, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
  const cough = feedFrames(eng, 2050, 4, (i, now) => ({
    now,
    rms: 0.11 * Math.pow(0.8, i),
    freq: -1,
    micMuted: false,
    mode: "smart",
    spd: 1,
    sens: 6
  }));
  assert.strictEqual(eng.state.idx, 1, "无有效音高的咳嗽/碰桌噪声不得推进光标");
  assert.ok(cough.every(r => !r.action.startsWith("advance_")));

  // 模拟不稳定跳变音高噪声（帧间音高乱跳）-> 同样不得推进
  feedFrames(eng, 2250, 6, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
  const erraticFreqs = [midiToFreq(61), midiToFreq(66), midiToFreq(71), midiToFreq(58)];
  feedFrames(eng, 2550, 4, (i, now) => ({
    now,
    rms: 0.10 * Math.pow(0.85, i),
    freq: erraticFreqs[i],
    micMuted: false,
    mode: "smart",
    spd: 1,
    sens: 6
  }));
  assert.strictEqual(eng.state.idx, 1, "帧间乱跳的无序噪声不得推进光标");

  // 真实可信弦音起音（在节拍门槛后，哪怕弹成偏音 F#4 = MIDI 66，只要 45~320ms 确认窗内连续两帧稳定弦音）-> 推进 1 音到 index=2
  feedFrames(eng, 2800, 6, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
  const realPluck = pluck(eng, 3100, 66, { mode: "smart", frames: 5, peakRms: 0.10, decay: 0.88 });
  assert.ok(realPluck.some(r => r.action === "advance_onset"), "确认窗口内稳定弦音应触发 advance_onset");
  assert.strictEqual(eng.state.idx, 2, "单次拨弦只推进 1 音，不得连跳到 3");
});

test("T4 同音反复（6 6 6）防连跳：smart 与 strict 模式均需新起音才逐个推进", () => {
  for (const mode of ["smart", "strict"]) {
    const cells = [
      makeCell(0, 0, 9, 0.5, 0), // A (500ms)
      makeCell(0, 1, 9, 0.5, 0), // A (500ms)
      makeCell(0, 2, 9, 0.5, 0)  // A (500ms)
    ];
    const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
    eng.start(1000, 1);

    // 第 1 次拨弦 + 长余音 900ms（20 帧）-> 只推进到 1，绝不连跳到 2
    pluck(eng, 1000, 69, { mode, frames: 20, peakRms: 0.09, decay: 0.94 });
    assert.strictEqual(eng.state.idx, 1, `${mode} 模式第 1 次拨弦不应连跳`);

    // 短暂回落 + 第 2 次拨弦 + 余音 900ms -> 只推进到 2，绝不连跳到 3
    feedFrames(eng, 1950, 4, (i, now) => ({ now, rms: 0.002, freq: -1, micMuted: false, mode, spd: 1, sens: 6 }));
    pluck(eng, 2150, 69, { mode, frames: 20, peakRms: 0.10, decay: 0.94 });
    assert.strictEqual(eng.state.idx, 2, `${mode} 模式第 2 次拨弦不应连跳`);

    // 第 3 次拨弦 -> 推进到 3（结束）
    feedFrames(eng, 3100, 4, (i, now) => ({ now, rms: 0.002, freq: -1, micMuted: false, mode, spd: 1, sens: 6 }));
    pluck(eng, 3300, 69, { mode, frames: 6, peakRms: 0.10, decay: 0.92 });
    assert.strictEqual(eng.state.idx, 3, `${mode} 模式第 3 次拨弦应推进到终点`);
  }
});

test("T5 跳音前瞻边界：smart 最多前瞻 3 音并标记跳过，超出 3 音不跳；strict 绝不前瞻", () => {
  const cells = [
    makeCell(0, 0, 0, 1, 0), // 0: C
    makeCell(0, 1, 2, 1, 0), // 1: D
    makeCell(0, 2, 4, 1, 0), // 2: E（第 3 个音，索引偏移 2）
    makeCell(0, 3, 7, 1, 0)  // 3: G（第 4 个音，超出 3 音窗口）
  ];

  // smart: 弹第 4 个音 G -> 超出前瞻窗口，停留在 0 且报 mismatch
  const eng1 = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng1.start(1000, 1);
  const resFar = pluck(eng1, 1000, 67, { mode: "smart", frames: 4 });
  assert.strictEqual(eng1.state.idx, 0);
  assert.ok(resFar.some(r => r.action === "mismatch"));

  // smart: 跳过 C、D 直接新起音弹 E（第 3 音）-> 前瞻命中，跳到 3 且 warnSet 记下 0, 1
  const eng2 = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng2.start(1000, 1);
  const resLook = pluck(eng2, 1000, 64, { mode: "smart", frames: 4 });
  assert.strictEqual(eng2.state.idx, 3);
  const adv = resLook.find(r => r.action === "advance_lookahead");
  assert.ok(adv, "应返回 advance_lookahead");
  assert.deepStrictEqual(Array.from(adv.skipped), [0, 1]);
  assert.ok(eng2.state.warnSet.has(0) && eng2.state.warnSet.has(1));

  // strict: 跳过 C 直接弹 D -> 严格不前瞻，停留在 0
  const eng3 = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng3.start(1000, 1);
  pluck(eng3, 1000, 62, { mode: "strict", frames: 4 });
  assert.strictEqual(eng3.state.idx, 0);
});

test("T6 前瞻跳音必须有新起音：无新起音的旧余音不得误触发前瞻", () => {
  const cells = [
    makeCell(0, 0, 0, 1, 0), // C
    makeCell(0, 1, 2, 1, 0), // D
    makeCell(0, 2, 0, 1, 0)  // C（与音 0 同音）
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);

  // 弹音 0 (C) -> 来到音 1 (D)，此时 onsetTime 已被消费清零
  pluck(eng, 1000, 60, { mode: "smart", frames: 3, peakRms: 0.09 });
  assert.strictEqual(eng.state.idx, 1);

  // 余音继续维持 C（无新起音），虽然音 2 也是 C（在 3 音前瞻内），但不应误跳
  const res = feedFrames(eng, 1180, 10, (i, now) => ({
    now,
    rms: 0.04 * Math.pow(0.95, i),
    freq: midiToFreq(60),
    micMuted: false,
    mode: "smart",
    spd: 1,
    sens: 6
  }));
  assert.strictEqual(eng.state.idx, 1);
  assert.ok(res.some(r => r.action === "hold_same_or_stale"));
});

test("T7 防自激屏蔽窗口（micMuted=true）：屏蔽期内高能量匹配音不推进且标记需新起音", () => {
  const cells = [makeCell(0, 0, 0, 1, 0), makeCell(0, 1, 2, 1, 0)];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);

  const muted = pluck(eng, 1000, 60, { mode: "smart", frames: 5, micMuted: true });
  assert.strictEqual(eng.state.idx, 0);
  assert.strictEqual(eng.state.requireFreshOnset, true, "屏蔽期后必须要求新起音");
  assert.ok(eng.state.env >= 0.08, "屏蔽期应抬升包络上限以压制后续试听余音");
  assert.ok(muted.every(r => r.action === "muted"));
});

test("T8 休止符时长计入节拍门槛：跨休止符后过早可信弦音不触发 advance_onset，达标后才推进", () => {
  const cells = [
    makeCell(0, 0, 0, 1, 0),   // C (1000ms)
    makeCell(0, 1, 0, 1, 1),   // 休止 (1000ms) -> 合计预期 2000ms
    makeCell(0, 2, 2, 1, 0),   // D
    makeCell(0, 3, 4, 1, 0)    // E
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);

  pluck(eng, 1000, 60, { mode: "smart", frames: 3 });
  assert.strictEqual(eng.state.idx, 2);
  assert.strictEqual(eng.state.restHoldMs, 1000);

  // 回落包络后在 elapsed=1100ms（< 0.92 * 2000 = 1840ms）弹一个无关稳定弦音 F#4 -> 不应提前推进
  feedFrames(eng, 1200, 10, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
  pluck(eng, 2150, 66, { mode: "smart", frames: 3, peakRms: 0.09 });
  assert.strictEqual(eng.state.idx, 2);

  // 回落包络后在 elapsed >= 1840ms 弹稳定弦音 F#4 -> 正常触发 advance_onset 推进到 3
  feedFrames(eng, 2350, 10, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
  const r = pluck(eng, 2950, 66, { mode: "smart", frames: 3, peakRms: 0.09 });
  assert.ok(r.some(x => x.action === "advance_onset"));
  assert.strictEqual(eng.state.idx, 3);
});

test("T9 改速重算（reschedule）与手动跳转/重来（jumpTo / reset）状态干净重置", () => {
  const cells = [makeCell(0, 0, 0, 1, 0), makeCell(0, 1, 2, 1, 0), makeCell(0, 2, 4, 1, 0)];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);
  pluck(eng, 1000, 60, { mode: "smart", frames: 3 }); // 进 idx=1, noteEnterTime=1045

  // 过了 500ms 后把速度降为 50%（每拍 2000ms），折算已过时间应按比例拉长到 ~1000ms，而非触发超时
  eng.reschedule(1545, 0.5);
  assert.ok(1545 - eng.state.noteEnterTime <= 1050, "降速折算后已过时间不应超界");
  assert.strictEqual(eng.state.lastSpd, 0.5);

  // 手动点谱跳转应清掉 smartStarted 与该格 warn
  eng.state.warnSet.add(2);
  eng.jumpTo(2, 2000, true);
  assert.strictEqual(eng.state.idx, 2);
  assert.strictEqual(eng.state.smartStarted, false);
  assert.strictEqual(eng.state.warnSet.has(2), false);

  // 重来回到 0 并清空全部 warnSet
  eng.state.warnSet.add(0);
  eng.reset(2500, 1);
  assert.strictEqual(eng.state.idx, 0);
  assert.strictEqual(eng.state.warnSet.size, 0);
});

test("T10 真实《青城山下白素贞》173 音前两排全流程仿真 + 停琴 3 秒零漂移", () => {
  const mCells = neonData.html.match(/const CELLS = (\[[\s\S]*?\]);/);
  const mRows = neonData.html.match(/const ROWS = (\[[\s\S]*?\]);/);
  assert.ok(mCells && mRows, "Neon 页面缺少 CELLS 或 ROWS");
  const cells = JSON.parse(mCells[1]);
  const rows = JSON.parse(mRows[1]);
  const bpm = rows.map(r => r.bpm);
  const dur = cells.map(c => c.d);

  const eng = createFollowEngine(cells, r => bpm[r], i => dur[i]);
  let t = 1000;
  eng.start(t, 1);
  assert.strictEqual(cells[eng.state.idx].rest, 0, "起始应跳过首排第 1 个休止符");

  // 逐音弹奏前两排的所有非休止音（严格按实际音级送入）
  const row3FirstPlayable = cells.findIndex(c => c.r === 2 && !c.rest);
  assert.ok(row3FirstPlayable > 10, "应能找到第 3 排首个可弹奏音");
  let safety = 0;
  while (eng.state.idx < row3FirstPlayable && safety++ < 100) {
    const cur = cells[eng.state.idx];
    const targetMidi = 60 + cur.pcs[0];
    // 先静默回落包络，再拨响该音
    feedFrames(eng, t, 6, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
    t += 6 * 45;
    pluck(eng, t, targetMidi, { mode: "smart", frames: 4, peakRms: 0.09 });
    t += 4 * 45;
  }
  assert.strictEqual(eng.state.idx, row3FirstPlayable, "弹完前两排应精确停在第 3 排首个可弹奏音");

  // 在第 3 排起点停琴 3 秒（延续上一音的衰减余音，无新起音），光标必须一动不动
  const lastPlayed = cells[eng.state.lastHitIdx];
  const tailFreq = midiToFreq(60 + lastPlayed.pcs[0]);
  let rms = 0.05;
  feedFrames(eng, t, 70, (i, now) => {
    rms = Math.max(0.006, rms * 0.96);
    return { now, rms, freq: tailFreq, micMuted: false, mode: "smart", spd: 1, sens: 6 };
  });
  assert.strictEqual(eng.state.idx, row3FirstPlayable, "停琴 3 秒后光标不得漂移");
});

test("T11 回归：曲首有休止符时按「重来」不漏掉第一个可弹音", () => {
  const cells = [
    makeCell(0, 0, 0, 0.5, 1), // 0: 曲首休止符（如《青城山下白素贞》首格）
    makeCell(0, 1, 0, 1, 0),   // 1: 第 1 个可弹音 C
    makeCell(0, 2, 2, 1, 0),   // 2: 第 2 个可弹音 D
    makeCell(0, 3, 4, 1, 0)    // 3: 第 3 个可弹音 E
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);
  assert.strictEqual(eng.state.idx, 1);

  // 先弹到后面，再按「重来」
  pluck(eng, 1000, 60, { mode: "smart", frames: 3 });
  assert.strictEqual(eng.state.idx, 2);

  const afterReset = eng.reset(2000, 1);
  assert.strictEqual(afterReset, 1, "reset() 应与 start() 一致跳过曲首休止符，停在第 1 个可弹音");
  assert.strictEqual(eng.state.idx, 1);

  // 弹响第 1 个可弹音 C -> 光标精确推进到第 2 个可弹音（索引 2），不得越过或漏掉
  pluck(eng, 2100, 60, { mode: "smart", frames: 4 });
  assert.strictEqual(eng.state.idx, 2, "重来后弹响第 1 音应正好停在第 2 音");
});

test("T12 回归：麦克风已开启时点谱试听，屏蔽解除后的 3 秒试听余音不得自激推进光标", () => {
  const cells = [
    makeCell(0, 0, 0, 1, 0), // C
    makeCell(0, 1, 2, 1, 0), // D（用户点击此音试听）
    makeCell(0, 2, 4, 1, 0)  // E
  ];
  const eng = createFollowEngine(cells, () => 60, i => cells[i].d);
  eng.start(1000, 1);

  // 用户点击第 1 音（D4）触发 jumpTo + previewCell（220ms 屏蔽窗口）
  eng.jumpTo(1, 2000, true);
  assert.strictEqual(eng.state.idx, 1);

  // 220ms 屏蔽期内（5 帧 × 45ms = 225ms），喇叭发出 D4 试听音
  let rms = 0.09;
  feedFrames(eng, 2000, 5, (i, now) => {
    rms *= 0.95;
    return { now, rms, freq: midiToFreq(62), micMuted: true, mode: "smart", spd: 1, sens: 6 };
  });
  assert.strictEqual(eng.state.idx, 1);

  // 屏蔽解除后，KS 试听余音继续以 D4 衰减 3 秒（67 帧 × 45ms ≈ 3015ms）-> 光标绝不自行前进
  const tailRes = feedFrames(eng, 2225, 67, (i, now) => {
    rms = Math.max(0.007, rms * 0.96);
    return { now, rms, freq: midiToFreq(62), micMuted: false, mode: "smart", spd: 1, sens: 6 };
  });
  assert.strictEqual(eng.state.idx, 1, "试听余音解除屏蔽后不得自激推进光标");
  assert.ok(tailRes.every(r => !r.action.startsWith("advance_")));

  // 之后静音片刻，用户真正新拨响 D4 -> 光标才正常推进到 index=2
  feedFrames(eng, 5300, 6, (i, now) => ({ now, rms: 0.001, freq: -1, micMuted: false, mode: "smart", spd: 1, sens: 6 }));
  pluck(eng, 5600, 62, { mode: "smart", frames: 4, peakRms: 0.09 });
  assert.strictEqual(eng.state.idx, 2, "用户真实起音后应正常推进");
});

console.log(`\n测试汇总：${passed} 通过，${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
