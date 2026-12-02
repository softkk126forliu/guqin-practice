#!/usr/bin/env node
/**
 * macOS / CI 运行 `npm run ios:add` 后执行本脚本，自动为 iOS 工程补齐：
 * 1. 复制 `native-bridges/ios/GuqinAudioSessionPlugin.swift` 并加入 Xcode `App` target 编译列表
 * 2. Info.plist 写入麦克风权限文案（NSMicrophoneUsageDescription）
 * 3. 将 Xcode 工程与 Podfile 的最低部署版本提升至 iOS 14.3（WKWebView getUserMedia 最低要求）
 * 4. 补丁 `AppDelegate.swift`，启动/回前台启用 `.playAndRecord + .measurement + .defaultToSpeaker`
 *    并挂载 WKWebView 屏幕常亮桥接（`deepGuqinKeepScreenOn`），进后台关闭屏幕常亮
 *
 * 幂等执行：重复运行不会产生重复条目。
 */

import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const PLUGIN_SRC = resolve(APP_DIR, 'native-bridges', 'ios', 'GuqinAudioSessionPlugin.swift');

export const MIN_IOS_VERSION = '14.3';
export const IOS_PLUGIN_FILE_REF_ID = 'D3E900011FED79650016851F';
export const IOS_PLUGIN_BUILD_FILE_ID = 'D3E900021FED79650016851F';

const MIC_USAGE_DESC =
  '用于实时拾取古琴琴音以驱动跟谱光标定位，音频仅在设备本地处理，不会上传服务器。';

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function insertAfterPattern(content, linePattern, insertLine, label) {
  const eol = detectEol(content);
  const m = linePattern.exec(content);
  if (!m) {
    throw new Error(`未能定位 project.pbxproj 锚点：${label}`);
  }
  const idx = m.index + m[0].length;
  return content.slice(0, idx) + eol + insertLine + content.slice(idx);
}

export function patchInfoPlist(content) {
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

export function patchPbxproj(content) {
  let next = content;
  let updated = false;

  if (!next.includes('GuqinAudioSessionPlugin.swift')) {
    next = insertAfterPattern(
      next,
      /^[ \t]*504EC3081FED79650016851F \/\* AppDelegate\.swift in Sources \*\/ = \{[^\r\n]*\};/m,
      `\t\t${IOS_PLUGIN_BUILD_FILE_ID} /* GuqinAudioSessionPlugin.swift in Sources */ = {isa = PBXBuildFile; fileRef = ${IOS_PLUGIN_FILE_REF_ID} /* GuqinAudioSessionPlugin.swift */; };`,
      'PBXBuildFile AppDelegate.swift'
    );
    next = insertAfterPattern(
      next,
      /^[ \t]*504EC3071FED79650016851F \/\* AppDelegate\.swift \*\/ = \{[^\r\n]*\};/m,
      `\t\t${IOS_PLUGIN_FILE_REF_ID} /* GuqinAudioSessionPlugin.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = GuqinAudioSessionPlugin.swift; sourceTree = "<group>"; };`,
      'PBXFileReference AppDelegate.swift'
    );
    next = insertAfterPattern(
      next,
      /^[ \t]*504EC3071FED79650016851F \/\* AppDelegate\.swift \*\/,/m,
      `\t\t\t\t${IOS_PLUGIN_FILE_REF_ID} /* GuqinAudioSessionPlugin.swift */,`,
      'PBXGroup App children'
    );
    next = insertAfterPattern(
      next,
      /^[ \t]*504EC3081FED79650016851F \/\* AppDelegate\.swift in Sources \*\/,/m,
      `\t\t\t\t${IOS_PLUGIN_BUILD_FILE_ID} /* GuqinAudioSessionPlugin.swift in Sources */,`,
      'PBXSourcesBuildPhase files'
    );
    updated = true;
  }

  const targetRe = /IPHONEOS_DEPLOYMENT_TARGET = ([0-9]+(?:\.[0-9]+)?);/g;
  const raised = next.replace(targetRe, (full, ver) => {
    if (Number.parseFloat(ver) < Number.parseFloat(MIN_IOS_VERSION)) {
      updated = true;
      return `IPHONEOS_DEPLOYMENT_TARGET = ${MIN_IOS_VERSION};`;
    }
    return full;
  });

  return { updated, content: raised };
}

export function patchPodfile(content) {
  let updated = false;
  const platformRe = /(platform\s*:\s*ios,\s*['"])([0-9]+(?:\.[0-9]+)?)(['"])/;
  if (!platformRe.test(content)) {
    return { updated: false, content };
  }
  const next = content.replace(platformRe, (full, prefix, ver, suffix) => {
    if (Number.parseFloat(ver) < Number.parseFloat(MIN_IOS_VERSION)) {
      updated = true;
      return `${prefix}${MIN_IOS_VERSION}${suffix}`;
    }
    return full;
  });
  return { updated, content: next };
}

export function patchAppDelegate(content) {
  const eol = detectEol(content);
  let next = content;
  let updated = false;

  const didFinishRe =
    /(func application\(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: \[UIApplication\.LaunchOptionsKey: Any\]\?\) -> Bool \{\r?\n)([\s\S]*?)([ \t]*return true)/;
  const didFinishMatch = didFinishRe.exec(next);
  if (!didFinishMatch) {
    throw new Error('未能匹配 AppDelegate.swift 的 didFinishLaunchingWithOptions');
  }
  if (!didFinishMatch[2].includes('GuqinAudioSessionPlugin.configureMeasurementAudioSession()')) {
    next = next.replace(
      didFinishRe,
      `$1$2        _ = GuqinAudioSessionPlugin.configureMeasurementAudioSession()${eol}$3`
    );
    updated = true;
  }

  const didBecomeActiveRe =
    /(func applicationDidBecomeActive\(_ application: UIApplication\) \{\r?\n)([\s\S]*?)(\r?\n[ \t]*\})/;
  const didBecomeActiveMatch = didBecomeActiveRe.exec(next);
  if (!didBecomeActiveMatch) {
    throw new Error('未能匹配 AppDelegate.swift 的 applicationDidBecomeActive');
  }
  if (!didBecomeActiveMatch[2].includes('GuqinAudioSessionPlugin.attachKeepScreenAwakeBridge')) {
    const activeSnippet = [
      '        _ = GuqinAudioSessionPlugin.configureMeasurementAudioSession()',
      '        if let bridgeVC = window?.rootViewController as? CAPBridgeViewController {',
      '            GuqinAudioSessionPlugin.attachKeepScreenAwakeBridge(to: bridgeVC.webView)',
      '        }'
    ].join(eol);
    next = next.replace(didBecomeActiveRe, `$1$2${eol}${activeSnippet}$3`);
    updated = true;
  }

  const didEnterBgRe =
    /(func applicationDidEnterBackground\(_ application: UIApplication\) \{\r?\n)([\s\S]*?)(\r?\n[ \t]*\})/;
  const didEnterBgMatch = didEnterBgRe.exec(next);
  if (!didEnterBgMatch) {
    throw new Error('未能匹配 AppDelegate.swift 的 applicationDidEnterBackground');
  }
  if (!didEnterBgMatch[2].includes('GuqinAudioSessionPlugin.setKeepScreenAwake(false)')) {
    const bgSnippet = '        GuqinAudioSessionPlugin.setKeepScreenAwake(false)';
    next = next.replace(didEnterBgRe, `$1$2${eol}${bgSnippet}$3`);
    updated = true;
  }

  return { updated, content: next };
}

export function configureIosProject(iosDir = resolve(APP_DIR, 'ios')) {
  const appRoot = resolve(iosDir, 'App');
  const infoPlistPath = resolve(appRoot, 'App', 'Info.plist');
  const appDelegatePath = resolve(appRoot, 'App', 'AppDelegate.swift');
  const pluginDstPath = resolve(appRoot, 'App', 'GuqinAudioSessionPlugin.swift');
  const pbxprojPath = resolve(appRoot, 'App.xcodeproj', 'project.pbxproj');
  const podfilePath = resolve(appRoot, 'Podfile');

  if (!existsSync(PLUGIN_SRC)) {
    throw new Error(`未找到 iOS 声学桥接源文件：${PLUGIN_SRC}`);
  }
  for (const requiredFile of [infoPlistPath, appDelegatePath, pbxprojPath]) {
    if (!existsSync(requiredFile)) {
      throw new Error(`未找到 ${requiredFile}（请先在 macOS 上执行 npm run ios:add）`);
    }
  }

  let pluginCopied = false;
  const srcSwift = readFileSync(PLUGIN_SRC, 'utf8');
  if (!existsSync(pluginDstPath) || readFileSync(pluginDstPath, 'utf8') !== srcSwift) {
    copyFileSync(PLUGIN_SRC, pluginDstPath);
    pluginCopied = true;
  }

  const infoResult = patchInfoPlist(readFileSync(infoPlistPath, 'utf8'));
  if (infoResult.updated) {
    writeFileSync(infoPlistPath, infoResult.content, 'utf8');
  }

  const pbxResult = patchPbxproj(readFileSync(pbxprojPath, 'utf8'));
  if (pbxResult.updated) {
    writeFileSync(pbxprojPath, pbxResult.content, 'utf8');
  }

  let podfileUpdated = false;
  if (existsSync(podfilePath)) {
    const podResult = patchPodfile(readFileSync(podfilePath, 'utf8'));
    if (podResult.updated) {
      writeFileSync(podfilePath, podResult.content, 'utf8');
      podfileUpdated = true;
    }
  }

  const delegateResult = patchAppDelegate(readFileSync(appDelegatePath, 'utf8'));
  if (delegateResult.updated) {
    writeFileSync(appDelegatePath, delegateResult.content, 'utf8');
  }

  return {
    pluginCopied,
    infoPlistUpdated: infoResult.updated,
    pbxprojUpdated: pbxResult.updated,
    podfileUpdated,
    appDelegateUpdated: delegateResult.updated
  };
}

function parseIosDirArg(argv) {
  const idx = argv.indexOf('--ios-dir');
  if (idx >= 0 && argv[idx + 1]) {
    return resolve(argv[idx + 1]);
  }
  return resolve(APP_DIR, 'ios');
}

function main() {
  const iosDir = parseIosDirArg(process.argv);
  const res = configureIosProject(iosDir);
  console.log(
    res.pluginCopied
      ? '[configure-ios] 已复制 GuqinAudioSessionPlugin.swift 到 ios/App/App/'
      : '[configure-ios] GuqinAudioSessionPlugin.swift 已是最新'
  );
  console.log(
    res.infoPlistUpdated
      ? '[configure-ios] 已向 Info.plist 写入 NSMicrophoneUsageDescription'
      : '[configure-ios] Info.plist 已包含 NSMicrophoneUsageDescription，跳过'
  );
  console.log(
    res.pbxprojUpdated
      ? `[configure-ios] 已更新 project.pbxproj（注册声学插件并将部署目标提升至 iOS ${MIN_IOS_VERSION}）`
      : `[configure-ios] project.pbxproj 已注册声学插件且部署目标 >= iOS ${MIN_IOS_VERSION}`
  );
  console.log(
    res.podfileUpdated
      ? `[configure-ios] 已将 Podfile platform 提升至 iOS ${MIN_IOS_VERSION}`
      : `[configure-ios] Podfile 已符合 iOS ${MIN_IOS_VERSION}+ 要求（或未生成）`
  );
  console.log(
    res.appDelegateUpdated
      ? '[configure-ios] 已补丁 AppDelegate.swift（自动配置测量音频会话与常亮桥接）'
      : '[configure-ios] AppDelegate.swift 已接入声学配置与常亮桥接，跳过'
  );

  console.log('\n后续真机签名提示（Xcode）：');
  console.log('1. Signing & Capabilities：选择个人 Apple ID（7 天自测）或 Apple Developer Team');
  console.log(`2. Deployment Target 已自动设置为 iOS ${MIN_IOS_VERSION}+（WKWebView getUserMedia 最低要求）`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`[configure-ios] 错误：${err.message}`);
    process.exit(1);
  }
}
