#!/usr/bin/env node
/**
 * 将双端曲库外壳与 ../program/ 下的权威跟谱单页同步到 app/www/。
 *
 * 映射关系：
 * - app/shell/index.html                                      -> app/www/index.html
 * - program/模板/页面变体-Gemini-4-Neon-对谱精简版.html        -> app/www/scores/baisuzhen.html
 *
 * 设计原则：
 * - 单一事实来源（SSOT）：跟谱页只在 program/ 中维护与构建，app/www/ 仅作同步产物。
 * - 离线硬校验：禁止外部 CDN 脚本/样式泄漏进移动端 WebView。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

const EXTERNAL_ASSET_PATTERNS = [
  /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i,
  /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i
];

const SYNC_ENTRIES = [
  {
    name: '双端曲库外壳',
    source: resolve(APP_DIR, 'shell', 'index.html'),
    target: resolve(APP_DIR, 'www', 'index.html'),
    requiredMarkers: [
      { label: 'viewport-fit=cover', pattern: /viewport-fit=cover/ },
      { label: 'builtin score path', pattern: /scores\/baisuzhen\.html/ },
      { label: 'microphone iframe permission', pattern: /allow="microphone;\s*autoplay"/ },
      { label: '__deepGuqinRelayout hook', pattern: /window\.__deepGuqinRelayout/ }
    ]
  },
  {
    name: '内置跟谱页（青城 Neon 对谱精简版）',
    source: resolve(REPO_ROOT, 'program', '模板', '页面变体-Gemini-4-Neon-对谱精简版.html'),
    target: resolve(APP_DIR, 'www', 'scores', 'baisuzhen.html'),
    requiredMarkers: [
      { label: 'viewport-fit=cover', pattern: /viewport-fit=cover/ },
      { label: 'createFollowEngine', pattern: /function createFollowEngine\s*\(/ },
      { label: 'drawLens', pattern: /function drawLens\s*\(/ },
      { label: 'getUserMedia', pattern: /navigator\.mediaDevices\.getUserMedia/ }
    ]
  }
];

function sha256Short(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

function validateHtml(name, htmlText, requiredMarkers) {
  for (const { label, pattern } of requiredMarkers) {
    if (!pattern.test(htmlText)) {
      throw new Error(`${name} 缺少必要标识：${label}`);
    }
  }
  for (const pattern of EXTERNAL_ASSET_PATTERNS) {
    const match = htmlText.match(pattern);
    if (match) {
      throw new Error(`${name} 检测到外部在线资源引用（移动端要求 100% 离线）：${match[0]}`);
    }
  }
}

function main() {
  const checkOnly = process.argv.includes('--check');

  for (const entry of SYNC_ENTRIES) {
    if (!existsSync(entry.source)) {
      throw new Error(`找不到源文件（${entry.name}）：${entry.source}`);
    }

    const sourceBuf = readFileSync(entry.source);
    const sourceText = sourceBuf.toString('utf8');
    validateHtml(entry.name, sourceText, entry.requiredMarkers);

    const sourceHash = sha256Short(sourceBuf);
    const sizeKb = (sourceBuf.length / 1024).toFixed(1);
    const relSrc = relative(REPO_ROOT, entry.source).replace(/\\/g, '/');
    const relDst = relative(REPO_ROOT, entry.target).replace(/\\/g, '/');

    if (checkOnly) {
      if (!existsSync(entry.target)) {
        console.error(`[sync-web] 失败：${relDst} 不存在，请先运行 npm run sync:web`);
        process.exit(1);
      }
      const targetBuf = readFileSync(entry.target);
      const targetHash = sha256Short(targetBuf);
      if (targetHash !== sourceHash) {
        console.error(
          `[sync-web] 失败：${relDst} (${targetHash}) 与源文件 ${relSrc} (${sourceHash}) 不一致，请运行 npm run sync:web`
        );
        process.exit(1);
      }
      console.log(`[sync-web] 校验通过：${relDst} (${sourceHash}, ${sizeKb} KB)`);
      continue;
    }

    mkdirSync(dirname(entry.target), { recursive: true });
    writeFileSync(entry.target, sourceBuf);
    console.log(`[sync-web] 已同步：${relSrc} -> ${relDst} (${sizeKb} KB | SHA256: ${sourceHash})`);
  }

  if (!checkOnly) {
    console.log('[sync-web] 全部资产同步与离线校验通过');
  }
}

try {
  main();
} catch (err) {
  console.error(`[sync-web] 错误：${err.message}`);
  process.exit(1);
}
