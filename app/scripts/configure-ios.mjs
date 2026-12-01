#!/usr/bin/env node
/**
 * macOS 阶段运行 `npm run ios:add` 后执行本脚本，自动为 iOS 工程补齐：
 * 1. Info.plist 麦克风权限文案（NSMicrophoneUsageDescription）
 * 2. 打印 Xcode 签名与可选原生声学配置清单
 *
 * 幂等执行：重复运行不会产生重复 key。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const INFO_PLIST = resolve(APP_DIR, 'ios', 'App', 'App', 'Info.plist');

const MIC_USAGE_DESC =
  '用于实时拾取古琴琴音以驱动跟谱光标定位，音频仅在设备本地处理，不会上传服务器。';

function patchInfoPlist(content) {
  if (content.includes('<key>NSMicrophoneUsageDescription</key>')) {
    return { updated: false, content };
  }
  const anchor = '</dict>\n</plist>';
  const anchorCrLf = '</dict>\r\n</plist>';
  const entry =
    `\t<key>NSMicrophoneUsageDescription</key>\n` +
    `\t<string>${MIC_USAGE_DESC}</string>\n`;

  if (content.includes(anchorCrLf)) {
    return {
      updated: true,
      content: content.replace(anchorCrLf, entry.replace(/\n/g, '\r\n') + anchorCrLf)
    };
  }
  if (content.includes(anchor)) {
    return {
      updated: true,
      content: content.replace(anchor, entry + anchor)
    };
  }
  throw new Error('未能识别 Info.plist 结尾结构，请手动在 Xcode 中添加 NSMicrophoneUsageDescription');
}

function main() {
  if (!existsSync(INFO_PLIST)) {
    console.error(`[configure-ios] 未找到 ${INFO_PLIST}`);
    console.error('请在 macOS 上先执行：npm run ios:add');
    process.exit(1);
  }

  const raw = readFileSync(INFO_PLIST, 'utf8');
  const { updated, content } = patchInfoPlist(raw);
  if (updated) {
    writeFileSync(INFO_PLIST, content, 'utf8');
    console.log('[configure-ios] 已向 Info.plist 写入 NSMicrophoneUsageDescription');
  } else {
    console.log('[configure-ios] Info.plist 已包含 NSMicrophoneUsageDescription，跳过修改');
  }

  console.log('\n后续在 Xcode 中确认：');
  console.log('1. Signing & Capabilities：选择个人 Apple ID（7 天自测）或 Apple Developer Team');
  console.log('2. （可选）将 native-bridges/ios/GuqinAudioSessionPlugin.swift 拖入 App Target，');
  console.log('   在 AppDelegate.swift 的 application(_:didFinishLaunchingWithOptions:) 中调用：');
  console.log('   GuqinAudioSessionPlugin.setKeepScreenAwake(true)');
  console.log('   GuqinAudioSessionPlugin.configureMeasurementAudioSession()');
}

try {
  main();
} catch (err) {
  console.error(`[configure-ios] 错误：${err.message}`);
  process.exit(1);
}
