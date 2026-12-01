#!/usr/bin/env node
/**
 * 移动端 Capacitor 工程结构、纯数据导入隔离、XSS 防护、严格离线边界与权限约束自动化校验。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkOfflineSafe, extractScorePackage } from '../shell/score-importer.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

const VALID_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('移动端 Capacitor 双端工程自动化校验\n');

test('A1 Capacitor 配置正确设置双端离线与安全区参数', () => {
  const cfg = JSON.parse(readFileSync(resolve(APP_DIR, 'capacitor.config.json'), 'utf8'));
  assert.equal(cfg.appId, 'com.deepguqin.app');
  assert.equal(cfg.webDir, 'www');
  assert.equal(cfg.server.androidScheme, 'https');
  assert.equal(cfg.server.iosScheme, 'capacitor');
  assert.deepEqual(cfg.server.allowNavigation, []);
  assert.equal(cfg.android.allowMixedContent, false);
  assert.equal(cfg.ios.contentInset, 'never');
  assert.equal(cfg.ios.allowsLinkPreview, false);
});

test('A2 双端曲库外壳具备离线 CSP、纯数据播放器路由、切后台停麦且绝不使用 srcdoc', () => {
  const html = readFileSync(resolve(APP_DIR, 'shell', 'index.html'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /scores\/baisuzhen\.html/);
  assert.match(html, /scores\/player\.html/);
  assert.match(html, /allow="microphone;\s*autoplay"/);
  assert.match(html, /window\.__deepGuqinRelayout/);
  assert.match(html, /window\.__deepGuqinStopMic/);
  assert.match(html, /visibilitychange/);
  assert.doesNotMatch(html, /\bsrcdoc\b/);
  assert.equal(checkOfflineSafe(html).ok, true);
});

test('A3 同步产物（baisuzhen.html 与 player.html）含离线 CSP、安全 DOM 渲染且无旧标题残留', () => {
  const baisuzhenPath = resolve(APP_DIR, 'www', 'scores', 'baisuzhen.html');
  const playerPath = resolve(APP_DIR, 'www', 'scores', 'player.html');
  assert.ok(existsSync(baisuzhenPath), '请先运行 npm run sync:web 生成 baisuzhen.html');
  assert.ok(existsSync(playerPath), '请先运行 npm run sync:web 生成 player.html');

  const baisuzhen = readFileSync(baisuzhenPath, 'utf8');
  const player = readFileSync(playerPath, 'utf8');

  for (const [label, text] of [['baisuzhen.html', baisuzhen], ['player.html', player]]) {
    assert.match(text, /http-equiv="Content-Security-Policy"/, `${label} 缺少 CSP`);
    assert.match(text, /default-src 'none'/, `${label} 缺少 default-src 'none'`);
    assert.match(text, /connect-src 'none'/, `${label} 缺少 connect-src 'none'`);
    assert.doesNotMatch(text, /\$\("#hudJp"\)\.innerHTML/, `${label} 不得使用 #hudJp.innerHTML`);
    assert.match(text, /replaceChildren\(__hSmall,\s*document\.createTextNode\(c\.p\.join\("\/"\)\)\)/);
    assert.equal(checkOfflineSafe(text).ok, true, `${label} 未通过离线校验`);
  }

  // 验证可信播放器完整更新全部可见标题与谱头节点，且静态 DOM 不残留《青城》字样
  assert.match(player, /__consumeImportedScore/);
  assert.match(player, /document\.querySelector\("\.brand-title"\)/);
  assert.match(player, /document\.querySelector\("\.brand-meta"\)/);
  assert.match(player, /document\.querySelector\("\.sheet-head h1"\)/);
  assert.match(player, /document\.querySelector\("\.sheet-head p"\)/);
  assert.doesNotMatch(player, /<h2[^>]*class="brand-title"[^>]*>青城/);
  assert.doesNotMatch(player, /<h1>青城/);
  assert.doesNotMatch(player, /const IMGS = \["iVBOR/);
});

test('A4 纯数据导入器正确解析真实《青城》单页（含标题/谱头、撮双音数组 oct_shift 与 173 音）', () => {
  const realScore = readFileSync(
    resolve(REPO_ROOT, 'program', '模板', '页面变体-Gemini-4-Neon-对谱精简版.html'),
    'utf8'
  );
  const pkg = extractScorePackage(realScore, '青城.html');
  assert.equal(pkg.title, '青城山下白素贞');
  assert.match(pkg.subtitle, /1 = C 正调/);
  assert.match(pkg.sheetMeta, /1 = C 正调定弦/);
  assert.equal(pkg.rowCount, 15);
  assert.equal(pkg.cellCount, 173);
  assert.equal(pkg.imgs.length, 15);
  assert.equal(pkg.rows.length, 15);
  assert.equal(pkg.cells.length, 173);
  assert.equal('html' in pkg, false);
  // 确认撮双音的数组型 oct_shift 被完整保留，未退化为 null
  assert.ok(pkg.cells.some(c => Array.isArray(c.oct_shift) && c.oct_shift.length === 2));
});

test('A5 纯数据导入器支持 page.template.html 格式的标题与副标题提取', () => {
  const templateStyleHtml = `<!DOCTYPE html><html><head><title>古琴跟谱 · 仙翁操</title></head><body>
<div class="brand"><b>仙翁操</b><span>1 = F 正调 · 开指曲</span></div>
<script>
const IMGS = ["${VALID_PNG_B64}"];
const ROWS = [{"w": 2800, "h": 380, "bpm": 60, "count": 1}];
const CELLS = [{"r": 0, "ni": 0, "p": ["5"], "pcs": [7], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": 0}];
function createFollowEngine() {}
</script></body></html>`;

  const pkg = extractScorePackage(templateStyleHtml, 'xianwengcao.html');
  assert.equal(pkg.title, '仙翁操');
  assert.equal(pkg.subtitle, '1 = F 正调 · 开指曲');
  assert.equal(pkg.sheetMeta, '1 = F 正调 · 开指曲');

  // 兼容 guqin_page.py 的 pc-only 单元格（p: [], pcs: [7]）及基于 pcs.length 的数组型 oct_shift
  const pcOnlyHtml = templateStyleHtml.replace(
    '[{"r": 0, "ni": 0, "p": ["5"], "pcs": [7], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": 0}]',
    '[{"r": 0, "ni": 0, "p": [], "pcs": [7], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "d1", "oct_shift": [0]}]'
  );
  const pcOnlyPkg = extractScorePackage(pcOnlyHtml, 'pc_only.html');
  assert.deepEqual(pcOnlyPkg.cells[0].p, []);
  assert.deepEqual(pcOnlyPkg.cells[0].pcs, [7]);
  assert.deepEqual(pcOnlyPkg.cells[0].oct_shift, [0]);
});

test('A6 严格阻断拆分标签 XSS（<svg /onload=alert()>）、外链、网络 API 与非法字段范围', () => {
  const baseHtml = (rowsJson, cellsJson, extraHead = '', extraBody = '', extraJs = '') =>
    `<!DOCTYPE html><html><head><title>古琴跟谱 · 测试曲</title>${extraHead}</head><body>${extraBody}<script>
const IMGS = ["${VALID_PNG_B64}"];
const ROWS = ${rowsJson};
const CELLS = ${cellsJson};
function createFollowEngine() {${extraJs}}
</script></body></html>`;

  const okRows = '[{"w": 2800, "h": 380, "bpm": 60, "count": 1}]';
  const okCells = '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]';
  assert.equal(extractScorePackage(baseHtml(okRows, okCells), 'ok.html').title, '测试曲');

  const maliciousCases = [
    [
      '拆分标签 XSS：p=["<svg ", "onload=alert()>"]',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["<svg ", "onload=alert()>"], "pcs": [0, 2], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]'
      )
    ],
    [
      '单元素 HTML 注入：p=["<img src=x>"]',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["<img src=x>"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]'
      )
    ],
    [
      'ROWS.count 总和与 CELLS 长度不一致',
      baseHtml('[{"w": 2800, "h": 380, "bpm": 60, "count": 2}]', okCells)
    ],
    [
      'pcs 越界 (>11)',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [12], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]'
      )
    ],
    [
      'pcs 非整数',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [1.5], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]'
      )
    ],
    [
      'oct_shift 越界',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": 9}]'
      )
    ],
    [
      'dot 非白名单值 (<script>)',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "<script>", "oct_shift": null}]'
      )
    ],
    [
      'dot 引擎不支持的 d2',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "d2", "oct_shift": null}]'
      )
    ],
    [
      'p 非空但与 pcs 长度不一致',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1", "2"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]'
      )
    ],
    [
      'rest 非布尔/0/1',
      baseHtml(
        okRows,
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": "yes", "harm": 0, "dot": "", "oct_shift": null}]'
      )
    ],
    ['fetch 联网', baseHtml(okRows, okCells, '', '', 'fetch("https://evil.example");')],
    ['协议相对 script //', baseHtml(okRows, okCells, '<script src="//evil.example/a.js"></script>')],
    ['外链 img', baseHtml(okRows, okCells, '', '<img src="https://evil.example/pixel.png">')],
    ['WebSocket', baseHtml(okRows, okCells, '', '', 'new WebSocket("wss://evil.example");')],
    ['CSS 外链 url()', baseHtml(okRows, okCells, '<style>body{background:url(//evil.example/bg.png)}</style>')],
    ['缺少 createFollowEngine', '<html><script>alert(1)</script></html>'],
    ['非 PNG/JPEG 排图', baseHtml(okRows, okCells).replace(VALID_PNG_B64, 'PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+')]
  ];

  for (const [name, sample] of maliciousCases) {
    assert.throws(() => extractScorePackage(sample, 'bad.html'), `${name} 应被拒绝`);
  }
});

test('A7 AndroidManifest 禁云备份、不申请 INTERNET、同时声明双音频权限与旋转防重建', () => {
  const manifest = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8'
  );
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:fullBackupContent="false"/);
  assert.doesNotMatch(manifest, /android\.permission\.INTERNET/);
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/);
  assert.match(manifest, /android\.permission\.MODIFY_AUDIO_SETTINGS/);
  assert.match(manifest, /android:configChanges="[^"]*orientation[^"]*screenSize/);
});

test('A8 MainActivity 配置离线拦截器、切后台停麦、防熄屏、媒体音量键、免手势播放、禁 file 访问与旋转重绘', () => {
  const java = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'deepguqin', 'app', 'MainActivity.java'),
    'utf8'
  );
  assert.match(java, /OfflineBridgeWebViewClient/);
  assert.match(java, /shouldInterceptRequest/);
  assert.match(java, /onPause/);
  assert.match(java, /__deepGuqinStopMic/);
  assert.match(java, /FLAG_KEEP_SCREEN_ON/);
  assert.match(java, /STREAM_MUSIC/);
  assert.match(java, /setMediaPlaybackRequiresUserGesture\(false\)/);
  assert.match(java, /setAllowFileAccess\(false\)/);
  assert.match(java, /onConfigurationChanged/);
  assert.match(java, /__deepGuqinRelayout/);
});

test('A9 Android 仪器测试断言真实包名 com.deepguqin.app 且无遗留模板测试包', () => {
  const testFile = resolve(
    APP_DIR,
    'android',
    'app',
    'src',
    'androidTest',
    'java',
    'com',
    'deepguqin',
    'app',
    'ExampleInstrumentedTest.java'
  );
  assert.ok(existsSync(testFile), '缺少 com.deepguqin.app.ExampleInstrumentedTest');
  assert.match(readFileSync(testFile, 'utf8'), /assertEquals\("com\.deepguqin\.app"/);
  assert.equal(
    existsSync(resolve(APP_DIR, 'android', 'app', 'src', 'androidTest', 'java', 'com', 'getcapacitor')),
    false
  );
});

test('A10 iOS 预留脚本、双端声学桥接、package.json 自动同步与 .gitignore 规则完整', () => {
  const iosCfg = resolve(APP_DIR, 'scripts', 'configure-ios.mjs');
  const ktBridge = resolve(APP_DIR, 'native-bridges', 'android', 'GuqinRawAudioPlugin.kt');
  const swiftBridge = resolve(APP_DIR, 'native-bridges', 'ios', 'GuqinAudioSessionPlugin.swift');
  assert.ok(existsSync(iosCfg));
  assert.ok(existsSync(ktBridge));
  assert.ok(existsSync(swiftBridge));
  assert.doesNotMatch(readFileSync(ktBridge, 'utf8'), /const val SAMPLE_RATE = 44100/);
  assert.doesNotMatch(readFileSync(swiftBridge, 'utf8'), /setPreferredSampleRate\(44100/);

  const pkg = JSON.parse(readFileSync(resolve(APP_DIR, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /sync:web/);

  const gi = readFileSync(resolve(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^app\/www\/index\.html$/m);
  assert.match(gi, /^app\/www\/score-importer\.js$/m);
  assert.match(gi, /^app\/www\/scores\/$/m);
  assert.match(gi, /^!app\/package-lock\.json$/m);
});

if (!process.exitCode) {
  console.log(`\n校验汇总：${passed} 通过，0 失败`);
}
