#!/usr/bin/env node
/**
 * 移动端 Capacitor 工程结构、纯数据导入隔离、严格离线边界与权限约束自动化校验。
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

test('A2 双端曲库外壳具备离线 CSP、纯数据播放器路由且绝不使用 srcdoc 执行不可信 HTML', () => {
  const html = readFileSync(resolve(APP_DIR, 'shell', 'index.html'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /scores\/baisuzhen\.html/);
  assert.match(html, /scores\/player\.html/);
  assert.match(html, /allow="microphone;\s*autoplay"/);
  assert.match(html, /window\.__deepGuqinRelayout/);
  assert.doesNotMatch(html, /\bsrcdoc\b/);
  assert.equal(checkOfflineSafe(html).ok, true);
});

test('A3 同步产物（baisuzhen.html 与 player.html）注入严格离线 CSP 且 player 读取父级纯数据', () => {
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
    assert.equal(checkOfflineSafe(text).ok, true, `${label} 未通过离线校验`);
  }
  assert.match(player, /__consumeImportedScore/);
  assert.doesNotMatch(player, /const IMGS = \["iVBOR/);
});

test('A4 纯数据导入器正确解析真实《青城》单页且不保留原始脚本', () => {
  const realScore = readFileSync(
    resolve(REPO_ROOT, 'program', '模板', '页面变体-Gemini-4-Neon-对谱精简版.html'),
    'utf8'
  );
  const pkg = extractScorePackage(realScore, '青城.html');
  assert.match(pkg.title, /^青城山下白素贞/);
  assert.equal(pkg.rowCount, 15);
  assert.equal(pkg.cellCount, 173);
  assert.equal(pkg.imgs.length, 15);
  assert.equal(pkg.rows.length, 15);
  assert.equal(pkg.cells.length, 173);
  assert.equal('html' in pkg, false);
});

test('A5 纯数据导入器严格拦截外链、网络 API、非跟谱 HTML 与畸形排图数据', () => {
  const validHtml = `<!DOCTYPE html><html><head><title>古琴跟谱 · 测试曲</title></head><body><script>
const IMGS = ["${VALID_PNG_B64}"];
const ROWS = [{"w": 2800, "h": 380, "bpm": 60, "count": 1}];
const CELLS = [{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 5, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": null}];
function createFollowEngine() {}
</script></body></html>`;

  assert.equal(extractScorePackage(validHtml, 'test.html').title, '测试曲');

  const maliciousCases = [
    ['fetch 联网', validHtml.replace('createFollowEngine() {}', 'createFollowEngine() { fetch("https://evil.example"); }')],
    ['协议相对 script //', validHtml.replace('</head>', '<script src="//evil.example/a.js"></script></head>')],
    ['外链 img', validHtml.replace('<body>', '<body><img src="https://evil.example/pixel.png">')],
    ['WebSocket', validHtml.replace('createFollowEngine() {}', 'createFollowEngine() { new WebSocket("wss://evil.example"); }')],
    ['CSS 外链 url()', validHtml.replace('</head>', '<style>body{background:url(//evil.example/bg.png)}</style></head>')],
    ['缺少 createFollowEngine', '<html><script>alert(1)</script></html>'],
    ['非 PNG/JPEG 排图', validHtml.replace(VALID_PNG_B64, 'PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+')]
  ];

  for (const [name, sample] of maliciousCases) {
    assert.throws(() => extractScorePackage(sample, 'bad.html'), `${name} 应被拒绝`);
  }
});

test('A6 AndroidManifest 禁云备份、不申请 INTERNET、同时声明双音频权限与旋转防重建', () => {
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

test('A7 MainActivity 配置离线拦截器、防熄屏、媒体音量键、免手势播放、禁 file 访问与旋转重绘', () => {
  const java = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'deepguqin', 'app', 'MainActivity.java'),
    'utf8'
  );
  assert.match(java, /OfflineBridgeWebViewClient/);
  assert.match(java, /shouldInterceptRequest/);
  assert.match(java, /FLAG_KEEP_SCREEN_ON/);
  assert.match(java, /STREAM_MUSIC/);
  assert.match(java, /setMediaPlaybackRequiresUserGesture\(false\)/);
  assert.match(java, /setAllowFileAccess\(false\)/);
  assert.match(java, /onConfigurationChanged/);
  assert.match(java, /__deepGuqinRelayout/);
});

test('A8 Android 仪器测试断言真实包名 com.deepguqin.app 且无遗留模板测试包', () => {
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

test('A9 iOS 预留脚本、双端声学桥接与 .gitignore 规则完整', () => {
  const iosCfg = resolve(APP_DIR, 'scripts', 'configure-ios.mjs');
  const ktBridge = resolve(APP_DIR, 'native-bridges', 'android', 'GuqinRawAudioPlugin.kt');
  const swiftBridge = resolve(APP_DIR, 'native-bridges', 'ios', 'GuqinAudioSessionPlugin.swift');
  assert.ok(existsSync(iosCfg));
  assert.ok(existsSync(ktBridge));
  assert.ok(existsSync(swiftBridge));
  assert.doesNotMatch(readFileSync(ktBridge, 'utf8'), /const val SAMPLE_RATE = 44100/);
  assert.doesNotMatch(readFileSync(swiftBridge, 'utf8'), /setPreferredSampleRate\(44100/);

  const gi = readFileSync(resolve(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^app\/www\/index\.html$/m);
  assert.match(gi, /^app\/www\/score-importer\.js$/m);
  assert.match(gi, /^app\/www\/scores\/$/m);
  assert.match(gi, /^!app\/package-lock\.json$/m);
});

if (!process.exitCode) {
  console.log(`\n校验汇总：${passed} 通过，0 失败`);
}
