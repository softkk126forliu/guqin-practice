#!/usr/bin/env node
/**
 * 将双端曲库外壳与 ../program/ 下的权威跟谱单页同步到 app/www/。
 *
 * 映射关系：
 * - app/shell/index.html                                      -> app/www/index.html
 * - app/shell/score-importer.js                               -> app/www/score-importer.js
 * - program/模板/页面变体-Gemini-4-Neon-对谱精简版.html        -> app/www/scores/baisuzhen.html（注入严格离线 CSP）
 * - program/模板/页面变体-Gemini-4-Neon-对谱精简版.html        -> app/www/scores/player.html（纯数据驱动的可信通用播放器）
 *
 * 设计原则：
 * - 单一事实来源（SSOT）：跟谱页只在 program/ 中维护与构建，app/www/ 仅作同步产物。
 * - 离线硬校验：禁止任何外部链接、协议相对外链与网络请求 API 泄漏进移动端。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkOfflineSafe } from '../shell/score-importer.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

const SCORE_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; media-src \'self\' blob:; frame-src \'none\'; connect-src \'none\'; font-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\';">';

const SOURCE_SCORE_HTML = resolve(
  REPO_ROOT,
  'program',
  '模板',
  '页面变体-Gemini-4-Neon-对谱精简版.html'
);

function sha256Short(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

function assertMarkers(name, text, requiredMarkers) {
  for (const { label, pattern } of requiredMarkers) {
    if (!pattern.test(text)) {
      throw new Error(`${name} 缺少必要标识：${label}`);
    }
  }
}

function injectScoreCsp(htmlText) {
  const charsetAnchor = /<meta\s+charset=["']utf-8["']\s*\/?>/i;
  if (!charsetAnchor.test(htmlText)) {
    throw new Error('跟谱页缺少 <meta charset="utf-8">，无法注入离线 CSP');
  }
  return htmlText.replace(charsetAnchor, match => `${match}\n${SCORE_CSP_META}`);
}

/**
 * 基于内置可信 Neon 跟谱页派生「导入曲谱通用播放器」：
 * 仅替换 IMGS / ROWS / CELLS 三行数据声明为从父窗口读取已校验纯 JSON 数据，
 * 避免对导入文件执行任何第三方脚本。
 */
function buildTrustedPlayerHtml(cspScoreHtml) {
  const dataBlockRe =
    /^const IMGS = \[[\s\S]*?\];\r?\nconst ROWS = \[[\s\S]*?\];\r?\nconst CELLS = \[[\s\S]*?\];/m;

  if (!dataBlockRe.test(cspScoreHtml)) {
    throw new Error('无法在源跟谱页中定位 IMGS / ROWS / CELLS 数据块');
  }

  const replacement = [
    'const __SCORE_DATA__ = (window.parent && typeof window.parent.__consumeImportedScore === "function")',
    '  ? window.parent.__consumeImportedScore()',
    '  : null;',
    'if (!__SCORE_DATA__ || !Array.isArray(__SCORE_DATA__.imgs) || !Array.isArray(__SCORE_DATA__.rows) || !Array.isArray(__SCORE_DATA__.cells)) {',
    '  throw new Error("未收到有效曲谱数据，请返回曲库重新打开");',
    '}',
    'if (__SCORE_DATA__.title) {',
    '  document.title = "古琴跟谱 · " + __SCORE_DATA__.title;',
    '  const __brandTitle = document.querySelector(".brand b");',
    '  if (__brandTitle) __brandTitle.textContent = __SCORE_DATA__.title;',
    '}',
    'const IMGS = __SCORE_DATA__.imgs;',
    'const ROWS = __SCORE_DATA__.rows;',
    'const CELLS = __SCORE_DATA__.cells;'
  ].join('\n');

  return cspScoreHtml.replace(dataBlockRe, () => replacement);
}

function buildOutputs() {
  const shellHtmlPath = resolve(APP_DIR, 'shell', 'index.html');
  const importerJsPath = resolve(APP_DIR, 'shell', 'score-importer.js');

  for (const p of [shellHtmlPath, importerJsPath, SOURCE_SCORE_HTML]) {
    if (!existsSync(p)) {
      throw new Error(`找不到源文件：${p}`);
    }
  }

  const shellHtml = readFileSync(shellHtmlPath, 'utf8');
  const importerJs = readFileSync(importerJsPath, 'utf8');
  const rawScoreHtml = readFileSync(SOURCE_SCORE_HTML, 'utf8');

  assertMarkers('双端曲库外壳', shellHtml, [
    { label: 'Content-Security-Policy', pattern: /http-equiv="Content-Security-Policy"/ },
    { label: 'viewport-fit=cover', pattern: /viewport-fit=cover/ },
    { label: 'builtin score path', pattern: /scores\/baisuzhen\.html/ },
    { label: 'trusted player path', pattern: /scores\/player\.html/ },
    { label: 'microphone iframe permission', pattern: /allow="microphone;\s*autoplay"/ },
    { label: '__deepGuqinRelayout hook', pattern: /window\.__deepGuqinRelayout/ }
  ]);
  const shellOffline = checkOfflineSafe(shellHtml);
  if (!shellOffline.ok) {
    throw new Error(`双端曲库外壳离线校验失败：${shellOffline.reason}`);
  }

  assertMarkers('内置跟谱页（青城 Neon 对谱精简版）', rawScoreHtml, [
    { label: 'viewport-fit=cover', pattern: /viewport-fit=cover/ },
    { label: 'createFollowEngine', pattern: /function createFollowEngine\s*\(/ },
    { label: 'drawLens', pattern: /function drawLens\s*\(/ },
    { label: 'getUserMedia', pattern: /navigator\.mediaDevices\.getUserMedia/ }
  ]);
  const scoreOffline = checkOfflineSafe(rawScoreHtml);
  if (!scoreOffline.ok) {
    throw new Error(`内置跟谱页离线校验失败：${scoreOffline.reason}`);
  }

  const baisuzhenHtml = injectScoreCsp(rawScoreHtml);
  const playerHtml = buildTrustedPlayerHtml(baisuzhenHtml);

  return [
    {
      label: '双端曲库外壳',
      target: resolve(APP_DIR, 'www', 'index.html'),
      buf: Buffer.from(shellHtml, 'utf8')
    },
    {
      label: '纯数据导入校验模块',
      target: resolve(APP_DIR, 'www', 'score-importer.js'),
      buf: Buffer.from(importerJs, 'utf8')
    },
    {
      label: '内置青城跟谱页（含离线 CSP）',
      target: resolve(APP_DIR, 'www', 'scores', 'baisuzhen.html'),
      buf: Buffer.from(baisuzhenHtml, 'utf8')
    },
    {
      label: '可信通用跟谱播放器（供本地导入曲谱使用）',
      target: resolve(APP_DIR, 'www', 'scores', 'player.html'),
      buf: Buffer.from(playerHtml, 'utf8')
    }
  ];
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const outputs = buildOutputs();

  for (const item of outputs) {
    const expectedHash = sha256Short(item.buf);
    const sizeKb = (item.buf.length / 1024).toFixed(1);
    const relDst = relative(REPO_ROOT, item.target).replace(/\\/g, '/');

    if (checkOnly) {
      if (!existsSync(item.target)) {
        console.error(`[sync-web] 失败：${relDst} 不存在，请先运行 npm run sync:web`);
        process.exit(1);
      }
      const actualHash = sha256Short(readFileSync(item.target));
      if (actualHash !== expectedHash) {
        console.error(
          `[sync-web] 失败：${relDst} (${actualHash}) 与期望产物 (${expectedHash}) 不一致，请运行 npm run sync:web`
        );
        process.exit(1);
      }
      console.log(`[sync-web] 校验通过：${relDst} (${expectedHash}, ${sizeKb} KB)`);
      continue;
    }

    mkdirSync(dirname(item.target), { recursive: true });
    writeFileSync(item.target, item.buf);
    console.log(`[sync-web] 已生成：${relDst} (${sizeKb} KB | SHA256: ${expectedHash})`);
  }

  if (!checkOnly) {
    console.log('[sync-web] 全部双端资产同步、离线校验与 CSP 注入通过');
  }
}

try {
  main();
} catch (err) {
  console.error(`[sync-web] 错误：${err.message}`);
  process.exit(1);
}
