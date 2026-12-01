#!/usr/bin/env node
/**
 * Android & iOS 双端开发环境体检脚本。
 * 仅做只读检测，帮助快速确认本机缺少哪些构建依赖。
 */

import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

function runVersion(cmd, args, useShell = false) {
  try {
    const out = useShell
      ? execSync([cmd, ...args].join(' '), {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5000
        })
      : execFileSync(cmd, args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5000
        });
    return out.trim().split(/\r?\n/)[0] || '(ok)';
  } catch (err) {
    if (err.stderr) {
      const firstLine = String(err.stderr).trim().split(/\r?\n/)[0];
      if (firstLine && /version/i.test(firstLine)) {
        return firstLine;
      }
    }
    return null;
  }
}

function detectAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : null,
    join(homedir(), 'Library', 'Android', 'sdk'),
    join(homedir(), 'Android', 'Sdk')
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

function printRow(label, ok, detail) {
  const tag = ok ? '[OK]' : '[缺失]';
  console.log(`${tag.padEnd(7)} ${label.padEnd(18)} ${detail}`);
}

console.log('=== 琴韵古琴陪练 · 双端构建环境体检 ===\n');

// 1. 通用环境
printRow('Node.js', true, process.version);
const npmVer = runVersion('npm', ['-v'], process.platform === 'win32');
printRow('npm', Boolean(npmVer), npmVer || '未找到 npm');

const sourceHtml = resolve(REPO_ROOT, 'program', '模板', '页面变体-Gemini-4-Neon-对谱精简版.html');
const syncedShell = resolve(APP_DIR, 'www', 'index.html');
const syncedScore = resolve(APP_DIR, 'www', 'scores', 'baisuzhen.html');
printRow('Web 源页面', existsSync(sourceHtml), existsSync(sourceHtml) ? '已就绪 (青城 Neon 对谱精简版)' : '未找到');
printRow(
  'www 同步产物',
  existsSync(syncedShell) && existsSync(syncedScore),
  existsSync(syncedShell) && existsSync(syncedScore) ? '已同步 (外壳 + 青城)' : '请运行 npm run sync:web'
);

// 2. Android 环境
console.log('\n--- Android ---');
const javaVer = runVersion('java', ['-version']);
printRow('JDK (需 17+)', Boolean(javaVer), javaVer || '未安装（安装 Android Studio 会自带 JBR 17/21）');

const androidSdk = detectAndroidSdk();
printRow('Android SDK', Boolean(androidSdk), androidSdk || '未检测到 ANDROID_HOME / 默认 SDK 目录');

const adbPath = androidSdk
  ? join(androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
  : 'adb';
const adbVer = runVersion(adbPath, ['version']);
printRow('adb', Boolean(adbVer), adbVer || '未检测到 platform-tools/adb');

const androidDir = resolve(APP_DIR, 'android');
printRow('app/android/', existsSync(androidDir), existsSync(androidDir) ? '已初始化' : '请运行 npm run android:add');

// 3. iOS 环境
console.log('\n--- iOS (后期 macOS 阶段) ---');
if (process.platform === 'darwin') {
  const xcodeVer = runVersion('xcodebuild', ['-version']);
  const podVer = runVersion('pod', ['--version']);
  printRow('Xcode', Boolean(xcodeVer), xcodeVer || '未安装 Xcode');
  printRow('CocoaPods', Boolean(podVer), podVer || '未安装 CocoaPods (brew install cocoapods)');
} else {
  printRow('当前系统', true, `${process.platform}（iOS 编译需切换至 macOS + Xcode）`);
}
const iosDir = resolve(APP_DIR, 'ios');
printRow('app/ios/', existsSync(iosDir), existsSync(iosDir) ? '已初始化' : '待在 macOS 上运行 npm run ios:add');
