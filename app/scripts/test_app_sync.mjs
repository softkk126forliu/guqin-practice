#!/usr/bin/env node
/**
 * 移动端 Capacitor 工程结构、纯数据导入隔离、XSS/图片炸弹防护、
 * 严格离线边界、双端原生策略与 CI 约束自动化校验。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureIosProject,
  MIN_IOS_VERSION,
  patchAppDelegate,
  patchPbxproj
} from './configure-ios.mjs';
import {
  MAX_IMPORT_BYTES,
  MAX_SINGLE_IMAGE_BYTES,
  checkOfflineSafe,
  extractScorePackage
} from '../shell/score-importer.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

// 1x1 合法 PNG
const VALID_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// 1x1 合法 JPEG（SOI + APP0 + SOF0(1x1) + EOI）
const VALID_JPEG_1X1_B64 = Buffer.from([
  0xff, 0xd8,
  0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9
]).toString('base64');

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

test('A2 双端曲库外壳具备离线 CSP、纯数据播放器路由、作用域常亮与切后台停麦且绝不使用 srcdoc', () => {
  const html = readFileSync(resolve(APP_DIR, 'shell', 'index.html'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /scores\/baisuzhen\.html/);
  assert.match(html, /scores\/player\.html/);
  assert.match(html, /allow="microphone;\s*autoplay"/);
  assert.match(html, /window\.__deepGuqinRelayout/);
  assert.match(html, /window\.__deepGuqinStopMic/);
  assert.match(html, /setNativeKeepScreenOn/);
  assert.match(html, /visibilitychange/);
  assert.doesNotMatch(html, /\bsrcdoc\b/);
  assert.equal(checkOfflineSafe(html).ok, true);
});

test('A3 同步产物（baisuzhen.html 与 player.html）含离线 CSP、安全 DOM 渲染、渲染前像素校验且无旧标题残留', () => {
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

  // 验证可信播放器完整更新全部可见标题与谱头节点、静态 DOM 不残留《青城》、并校验图片解码尺寸
  assert.match(player, /__consumeImportedScore/);
  assert.match(player, /document\.querySelector\("\.brand-title"\)/);
  assert.match(player, /document\.querySelector\("\.brand-meta"\)/);
  assert.match(player, /document\.querySelector\("\.sheet-head h1"\)/);
  assert.match(player, /document\.querySelector\("\.sheet-head p"\)/);
  assert.match(player, /im\.naturalWidth/);
  assert.match(player, /im\.removeAttribute\("src"\)/);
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
  assert.ok(pkg.cells.some(c => Array.isArray(c.oct_shift) && c.oct_shift.length === 2));
});

test('A5 纯数据导入器支持 page.template.html 标题/副标题、pc-only 音位及合法 JPEG 排图', () => {
  const templateStyleHtml = `<!DOCTYPE html><html><head><title>古琴跟谱 · 仙翁操</title></head><body>
<div class="brand"><b>仙翁操</b><span>1 = F 正调 · 开指曲</span></div>
<script>
const IMGS = ["${VALID_PNG_B64}"];
const ROWS = [{"w": 1, "h": 1, "bpm": 60, "count": 1}];
const CELLS = [{"r": 0, "ni": 0, "p": ["5"], "pcs": [7], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": 0}];
function createFollowEngine() {}
</script></body></html>`;

  const pkg = extractScorePackage(templateStyleHtml, 'xianwengcao.html');
  assert.equal(pkg.title, '仙翁操');
  assert.equal(pkg.subtitle, '1 = F 正调 · 开指曲');
  assert.equal(pkg.sheetMeta, '1 = F 正调 · 开指曲');

  const pcOnlyHtml = templateStyleHtml.replace(
    '[{"r": 0, "ni": 0, "p": ["5"], "pcs": [7], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": 0}]',
    '[{"r": 0, "ni": 0, "p": [], "pcs": [7], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "d1", "oct_shift": [0]}]'
  );
  const pcOnlyPkg = extractScorePackage(pcOnlyHtml, 'pc_only.html');
  assert.deepEqual(pcOnlyPkg.cells[0].p, []);
  assert.deepEqual(pcOnlyPkg.cells[0].pcs, [7]);
  assert.deepEqual(pcOnlyPkg.cells[0].oct_shift, [0]);

  const jpegHtml = templateStyleHtml.replace(VALID_PNG_B64, VALID_JPEG_1X1_B64);
  const jpegPkg = extractScorePackage(jpegHtml, 'jpeg_ok.html');
  assert.equal(jpegPkg.imgs[0], VALID_JPEG_1X1_B64);
});

test('A6 严格阻断拆分标签 XSS、实体反转义注入、解压炸弹/超大图片、外链、网络 API 与非法字段范围', () => {
  const baseHtml = (rowsJson, cellsJson, extraHead = '', extraBody = '', extraJs = '', imgsJson = `["${VALID_PNG_B64}"]`) =>
    `<!DOCTYPE html><html><head><title>古琴跟谱 · 测试曲</title>${extraHead}</head><body>${extraBody}<script>
const IMGS = ${imgsJson};
const ROWS = ${rowsJson};
const CELLS = ${cellsJson};
function createFollowEngine() {${extraJs}}
</script></body></html>`;

  const okRows = '[{"w": 1, "h": 1, "bpm": 60, "count": 1}]';
  const okCells = '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]';
  assert.equal(extractScorePackage(baseHtml(okRows, okCells), 'ok.html').title, '测试曲');

  // cleanPlainText 不反转义 &lt;/&gt;，不会还原字面 <script>
  const escapedTagHtml = baseHtml(okRows, okCells).replace(
    '古琴跟谱 · 测试曲',
    '&lt;script&gt;alert(1)&lt;/script&gt;'
  );
  const escapedPkg = extractScorePackage(escapedTagHtml, 'escaped.html');
  assert.doesNotMatch(escapedPkg.title, /<script>/i);

  // 构造超出单张体积上限的 PNG（合法 1x1 IHDR，但体积 > 4MB）
  const validPngBuf = Buffer.from(VALID_PNG_B64, 'base64');
  const oversizedBuf = Buffer.alloc(MAX_SINGLE_IMAGE_BYTES + 128);
  validPngBuf.copy(oversizedBuf);
  const oversizedPngB64 = oversizedBuf.toString('base64');

  // 构造 PNG 解压炸弹（IHDR 宣称 10000x10000 像素）
  const bombBuf = Buffer.from(VALID_PNG_B64, 'base64');
  bombBuf.writeUInt32BE(10000, 16);
  bombBuf.writeUInt32BE(10000, 20);
  const bombPngB64 = bombBuf.toString('base64');

  // 构造单张合法但累计总体积超限（5 × 3.4MB = 17MB > 16MB，总 HTML < 25MB）
  const nearLimitBuf = Buffer.alloc(3_400_000);
  validPngBuf.copy(nearLimitBuf);
  const nearLimitB64 = nearLimitBuf.toString('base64');
  const fiveRowsJson = JSON.stringify(
    Array.from({ length: 5 }, (_, i) => ({ w: 1, h: 1, bpm: 60, count: i === 0 ? 1 : 0 }))
  );
  const fiveImgsJson = JSON.stringify(Array.from({ length: 5 }, () => nearLimitB64));

  // 构造单张合法但累计像素超限（6 × 4000×3500 = 84M > 80M）
  const bigValidBuf = Buffer.from(VALID_PNG_B64, 'base64');
  bigValidBuf.writeUInt32BE(4000, 16);
  bigValidBuf.writeUInt32BE(3500, 20);
  const bigValidB64 = bigValidBuf.toString('base64');
  const sixPixelRowsJson = JSON.stringify(
    Array.from({ length: 6 }, (_, i) => ({ w: 4000, h: 3500, bpm: 60, count: i === 0 ? 1 : 0 }))
  );
  const sixPixelImgsJson = JSON.stringify(Array.from({ length: 6 }, () => bigValidB64));

  const maliciousCases = [
    [
      '输入文本超过 MAX_IMPORT_BYTES (25MB)',
      'x'.repeat(MAX_IMPORT_BYTES + 16)
    ],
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
      baseHtml('[{"w": 1, "h": 1, "bpm": 60, "count": 2}]', okCells)
    ],
    [
      '总和一致但单排 ROWS[r].count 与 CELLS 归属排数不一致',
      baseHtml(
        '[{"w": 1, "h": 1, "bpm": 60, "count": 1}, {"w": 1, "h": 1, "bpm": 60, "count": 1}]',
        '[{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}, {"r": 0, "ni": 1, "p": ["2"], "pcs": [2], "x": 20, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}]',
        '',
        '',
        '',
        `["${VALID_PNG_B64}", "${VALID_PNG_B64}"]`
      )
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
    [
      '单张图片体积超出上限 (>4MB)',
      baseHtml(okRows, okCells, '', '', '', `["${oversizedPngB64}"]`)
    ],
    [
      '所有排图累计体积超出上限 (>16MB)',
      baseHtml(fiveRowsJson, okCells, '', '', '', fiveImgsJson)
    ],
    [
      '所有排图累计像素超出上限 (>80M)',
      baseHtml(sixPixelRowsJson, okCells, '', '', '', sixPixelImgsJson)
    ],
    [
      'PNG 解压炸弹（10000x10000）',
      baseHtml('[{"w": 10000, "h": 10000, "bpm": 60, "count": 1}]', okCells, '', '', '', `["${bombPngB64}"]`)
    ],
    [
      'IMGS 像素与 ROWS.w/h 不一致',
      baseHtml('[{"w": 2800, "h": 380, "bpm": 60, "count": 1}]', okCells)
    ],
    [
      '损坏/伪造 PNG 头',
      baseHtml(okRows, okCells, '', '', '', `["iVBOR${'A'.repeat(43)}"]`)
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

test('A7 AndroidManifest 与 file_paths.xml 遵守最小权限（禁云备份、无 INTERNET、收窄缓存路径）', () => {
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

  const filePaths = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'res', 'xml', 'file_paths.xml'),
    'utf8'
  );
  assert.doesNotMatch(filePaths, /<external-path/);
  assert.match(filePaths, /<cache-path[^>]*path="temp\/"/);
});

test('A8 MainActivity 离线拦截、onStop 停麦、作用域常亮桥接、versionCode 校验与原生单元测试完备', () => {
  const java = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'deepguqin', 'app', 'MainActivity.java'),
    'utf8'
  );
  assert.match(java, /OfflineBridgeWebViewClient/);
  assert.match(java, /OfflinePolicy\.isAllowedLocalUrl/);
  assert.match(java, /shouldInterceptRequest/);
  assert.match(java, /public void onStop\(\)/);
  assert.match(java, /OfflinePolicy\.shouldStopMicOnBackground\(isChangingConfigurations\(\)\)/);
  assert.doesNotMatch(java, /public void onPause\(\)/);
  assert.doesNotMatch(java, /startActivityForResult/);
  assert.match(java, /__deepGuqinNative/);
  assert.match(java, /仅暴露\s*setKeepScreenOn/);
  assert.match(java, /setKeepScreenOn/);
  assert.match(java, /addFlags\(WindowManager\.LayoutParams\.FLAG_KEEP_SCREEN_ON\)/);
  assert.match(java, /clearFlags\(WindowManager\.LayoutParams\.FLAG_KEEP_SCREEN_ON\)/);
  assert.match(java, /STREAM_MUSIC/);
  assert.match(java, /setMediaPlaybackRequiresUserGesture\(false\)/);
  assert.match(java, /setAllowFileAccess\(false\)/);
  assert.match(java, /onConfigurationChanged/);
  assert.match(java, /__deepGuqinRelayout/);

  const policyJava = resolve(
    APP_DIR,
    'android',
    'app',
    'src',
    'main',
    'java',
    'com',
    'deepguqin',
    'app',
    'OfflinePolicy.java'
  );
  const policyTest = resolve(
    APP_DIR,
    'android',
    'app',
    'src',
    'test',
    'java',
    'com',
    'deepguqin',
    'app',
    'OfflinePolicyTest.java'
  );
  assert.ok(existsSync(policyJava), '缺少 OfflinePolicy.java');
  assert.ok(existsSync(policyTest), '缺少 OfflinePolicyTest.java');

  const appGradle = readFileSync(resolve(APP_DIR, 'android', 'app', 'build.gradle'), 'utf8');
  assert.match(appGradle, /package\.json/);
  assert.match(appGradle, /vMinor > 99 \|\| vPatch > 99/);
  assert.match(appGradle, /GradleException/);
  assert.match(appGradle, /ANDROID_KEYSTORE_PATH/);
  assert.match(appGradle, /versionCode appVersionCode/);
  assert.match(appGradle, /versionName appVersionName/);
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
  const swiftText = readFileSync(swiftBridge, 'utf8');
  assert.doesNotMatch(swiftText, /setPreferredSampleRate\(44100/);
  assert.match(swiftText, /deepGuqinKeepScreenOn/);
  assert.match(swiftText, /attachKeepScreenAwakeBridge/);

  const pkg = JSON.parse(readFileSync(resolve(APP_DIR, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /sync:web/);
  for (const capPkg of ['@capacitor/core', '@capacitor/android', '@capacitor/ios']) {
    assert.match(pkg.dependencies[capPkg], /^\d+\.\d+\.\d+$/, `${capPkg} 应精确锁定版本`);
  }
  assert.match(pkg.devDependencies['@capacitor/cli'], /^\d+\.\d+\.\d+$/, '@capacitor/cli 应精确锁定版本');

  const gi = readFileSync(resolve(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^app\/www\/index\.html$/m);
  assert.match(gi, /^app\/www\/score-importer\.js$/m);
  assert.match(gi, /^app\/www\/scores\/$/m);
  assert.match(gi, /^!app\/package-lock\.json$/m);
});

test('A11 configure-ios.mjs 自动接入声学插件、提升部署版本至 14.3+ 并保持幂等', () => {
  const templateTar = resolve(APP_DIR, 'node_modules', '@capacitor', 'cli', 'assets', 'ios-pods-template.tar.gz');
  assert.ok(existsSync(templateTar), '缺少 @capacitor/cli ios-pods-template.tar.gz');

  const tmpIosDir = mkdtempSync(join(tmpdir(), 'deepguqin-ios-test-'));
  try {
    execFileSync(
      'tar',
      [
        '-xzf',
        templateTar,
        '-C',
        tmpIosDir,
        'App/App/Info.plist',
        'App/App/AppDelegate.swift',
        'App/App.xcodeproj/project.pbxproj',
        'App/Podfile'
      ],
      { stdio: 'pipe' }
    );

    const first = configureIosProject(tmpIosDir);
    assert.equal(first.pluginCopied, true);
    assert.equal(first.infoPlistUpdated, true);
    assert.equal(first.pbxprojUpdated, true);
    assert.equal(first.podfileUpdated, true);
    assert.equal(first.appDelegateUpdated, true);

    // 重复执行必须完全幂等
    const second = configureIosProject(tmpIosDir);
    assert.equal(second.pluginCopied, false);
    assert.equal(second.infoPlistUpdated, false);
    assert.equal(second.pbxprojUpdated, false);
    assert.equal(second.podfileUpdated, false);
    assert.equal(second.appDelegateUpdated, false);

    assert.ok(existsSync(resolve(tmpIosDir, 'App', 'App', 'GuqinAudioSessionPlugin.swift')));

    const infoPlist = readFileSync(resolve(tmpIosDir, 'App', 'App', 'Info.plist'), 'utf8');
    assert.equal(infoPlist.match(/NSMicrophoneUsageDescription/g)?.length, 1);

    const pbxproj = readFileSync(resolve(tmpIosDir, 'App', 'App.xcodeproj', 'project.pbxproj'), 'utf8');
    assert.doesNotMatch(pbxproj, /IPHONEOS_DEPLOYMENT_TARGET = 13\.0;/);
    assert.match(pbxproj, new RegExp(`IPHONEOS_DEPLOYMENT_TARGET = ${MIN_IOS_VERSION};`));
    assert.equal(pbxproj.match(/GuqinAudioSessionPlugin\.swift in Sources \*\/ =/g)?.length, 1);
    assert.equal(pbxproj.match(/GuqinAudioSessionPlugin\.swift \*\/ =/g)?.length, 1);

    const podfile = readFileSync(resolve(tmpIosDir, 'App', 'Podfile'), 'utf8');
    assert.match(podfile, new RegExp(`platform :ios, '${MIN_IOS_VERSION}'`));

    const appDelegate = readFileSync(resolve(tmpIosDir, 'App', 'App', 'AppDelegate.swift'), 'utf8');
    assert.equal(appDelegate.match(/configureMeasurementAudioSession\(\)/g)?.length, 2);
    assert.equal(appDelegate.match(/attachKeepScreenAwakeBridge/g)?.length, 1);
    assert.equal(appDelegate.match(/setKeepScreenAwake\(false\)/g)?.length, 1);
  } finally {
    rmSync(tmpIosDir, { recursive: true, force: true });
  }

  assert.throws(() => patchPbxproj('invalid pbxproj'), /未能定位 project\.pbxproj 锚点/);
  assert.throws(() => patchAppDelegate('class AppDelegate {}'), /未能匹配 AppDelegate\.swift/);
});

test('A12 CI 工作流收紧权限、将全部第三方 Action 固定到 Commit SHA 并对齐缓存与发布校验', () => {
  const workflows = [
    '.github/workflows/ci.yml',
    '.github/workflows/build-android.yml',
    '.github/workflows/build-ios.yml'
  ];
  for (const rel of workflows) {
    const content = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
    assert.match(content, /^permissions:\r?\n\s+contents:\s*read\b/m, `${rel} 缺少最小 permissions`);
    const usesLines = content.match(/uses:\s*\S+/g) || [];
    assert.ok(usesLines.length > 0, `${rel} 未找到 uses:`);
    for (const line of usesLines) {
      assert.match(line, /@[0-9a-f]{40}$/i, `${rel} 存在未固定到 40 位 SHA 的 action：${line}`);
    }
  }

  const ciWf = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ciWf, /cache:\s*['"]pip['"]/);
  assert.match(ciWf, /cache-dependency-path:\s*['"]program\/脚本\/upload_tool\/requirements\.txt['"]/);

  const androidWf = readFileSync(resolve(REPO_ROOT, '.github/workflows/build-android.yml'), 'utf8');
  assert.match(androidWf, /testDebugUnitTest\s+assembleDebug/);
  assert.match(androidWf, /if:\s*github\.event_name != 'pull_request'/);
  assert.match(androidWf, /cache:\s*"pip"/);
  assert.match(androidWf, /python -B -m unittest discover -s program\/脚本\/upload_tool/);
  assert.match(androidWf, /Debug 签名/);
  assert.match(androidWf, /build-android-release:/);
  assert.match(androidWf, /assembleRelease/);

  const iosWf = readFileSync(resolve(REPO_ROOT, '.github/workflows/build-ios.yml'), 'utf8');
  assert.doesNotMatch(iosWf, /macos-latest/);
  assert.match(iosWf, /runs-on:\s*macos-26/);
  assert.match(iosWf, /ls -1 \/Applications \| grep -i "\^Xcode"/);
  assert.match(iosWf, /xcode-select/);
  assert.doesNotMatch(iosWf, /if \[ ! -d "ios" \]/);
  assert.match(iosWf, /npm run ios:add[\s\S]*npm run ios:configure[\s\S]*npm run ios:sync/);

  for (const [label, wf] of [['build-android.yml', androidWf], ['build-ios.yml', iosWf]]) {
    assert.match(wf, /"program\/脚本\/\*\*"/, `${label} paths 应包含 program/脚本/**`);
    assert.match(wf, /"program\/模板\/\*\*"/, `${label} paths 应包含 program/模板/**`);
    assert.match(wf, /"program\/\.agents\/skills\/guqin-score-page\/\*\*"/, `${label} paths 应包含 guqin-score-page/**`);
    assert.match(wf, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/, `${label} 应仅对 pull_request 取消并发`);
    assert.doesNotMatch(wf, /cancel-in-progress:\s*true/, `${label} 不得无条件取消 main push 构建`);
  }
});

if (!process.exitCode) {
  console.log(`\n校验汇总：${passed} 通过，0 失败`);
}
