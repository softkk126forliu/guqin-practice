#!/usr/bin/env node
/**
 * 移动端 Capacitor 工程结构、同步一致性与安全/权限约束自动化校验。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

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

test('A2 双端曲库外壳具备内置青城、IndexedDB 本地导入与旋转重绘钩子', () => {
  const html = readFileSync(resolve(APP_DIR, 'shell', 'index.html'), 'utf8');
  assert.match(html, /scores\/baisuzhen\.html/);
  assert.match(html, /indexedDB\.open/);
  assert.match(html, /allow="microphone;\s*autoplay"/);
  assert.match(html, /window\.__deepGuqinRelayout/);
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i);
  assert.doesNotMatch(html, /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i);
});

test('A3 AndroidManifest 同时声明 RECORD_AUDIO、MODIFY_AUDIO_SETTINGS 与旋转防重建', () => {
  const manifest = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8'
  );
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/);
  assert.match(manifest, /android\.permission\.MODIFY_AUDIO_SETTINGS/);
  assert.match(manifest, /android:configChanges="[^"]*orientation[^"]*screenSize/);
});

test('A4 MainActivity 已配置防熄屏、媒体音量键、免手势播放、禁 file 访问与旋转重绘', () => {
  const java = readFileSync(
    resolve(APP_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'deepguqin', 'app', 'MainActivity.java'),
    'utf8'
  );
  assert.match(java, /FLAG_KEEP_SCREEN_ON/);
  assert.match(java, /STREAM_MUSIC/);
  assert.match(java, /setMediaPlaybackRequiresUserGesture\(false\)/);
  assert.match(java, /setAllowFileAccess\(false\)/);
  assert.match(java, /onConfigurationChanged/);
  assert.match(java, /__deepGuqinRelayout/);
});

test('A5 iOS 预留脚本与双端原生音频桥接文件齐全且未硬编码 44100 采样率', () => {
  const iosCfg = resolve(APP_DIR, 'scripts', 'configure-ios.mjs');
  const ktBridge = resolve(APP_DIR, 'native-bridges', 'android', 'GuqinRawAudioPlugin.kt');
  const swiftBridge = resolve(APP_DIR, 'native-bridges', 'ios', 'GuqinAudioSessionPlugin.swift');
  assert.ok(existsSync(iosCfg));
  assert.ok(existsSync(ktBridge));
  assert.ok(existsSync(swiftBridge));
  assert.doesNotMatch(readFileSync(ktBridge, 'utf8'), /const val SAMPLE_RATE = 44100/);
  assert.doesNotMatch(readFileSync(swiftBridge, 'utf8'), /setPreferredSampleRate\(44100/);
});

test('A6 .gitignore 正确排除同步产物 app/www/scores/ 与 app/www/index.html', () => {
  const gi = readFileSync(resolve(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^app\/www\/index\.html$/m);
  assert.match(gi, /^app\/www\/scores\/$/m);
  assert.match(gi, /^!app\/package-lock\.json$/m);
});

if (!process.exitCode) {
  console.log(`\n校验汇总：${passed} 通过，0 失败`);
}
