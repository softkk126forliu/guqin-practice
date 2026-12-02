#!/usr/bin/env node
/**
 * 将双端曲库外壳与 ../program/ 下的权威跟谱单页同步到 app/www/。
 *
 * 映射关系：
 * - app/shell/index.html                                      -> app/www/index.html
 * - app/shell/score-importer.js                               -> app/www/score-importer.js
 * - program/模板/页面变体-Gemini-4-Neon-对谱精简版.html        -> app/www/scores/baisuzhen.html（注入严格离线 CSP + 安全 DOM 渲染）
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
 * 将 HUD 简谱渲染中的 innerHTML 替换为纯安全 DOM API（createElement + textContent + replaceChildren），
 * 从根源上阻断任意音高字符引发的 DOM XSS。
 */
function hardenHudDomRendering(htmlText) {
  const unsafeRestRe = /\$\("#hudJp"\)\.innerHTML\s*=\s*`<small>休止<\/small>0`;/;
  const unsafeNoteRe =
    /const hTag = c\.harm \? `<small>○泛音<\/small>` : \(c\.p\.length > 1 \? `<small>撮<\/small>` : `<small>简谱<\/small>`\);\r?\n(\s*)\$\("#hudJp"\)\.innerHTML\s*=\s*`\$\{hTag\}\$\{c\.p\.join\("\/"\)\}`;?/;

  if (!unsafeRestRe.test(htmlText) || !unsafeNoteRe.test(htmlText)) {
    throw new Error('未能匹配 #hudJp innerHTML 渲染语句，无法完成安全 DOM 替换');
  }

  let hardened = htmlText.replace(
    unsafeRestRe,
    '(() => { const el = $("#hudJp"); const sm = document.createElement("small"); sm.textContent = "休止"; el.replaceChildren(sm, document.createTextNode("0")); })();'
  );

  hardened = hardened.replace(unsafeNoteRe, (_match, indent) =>
    [
      'const __hudJpEl = $("#hudJp");',
      `${indent}const __hSmall = document.createElement("small");`,
      `${indent}__hSmall.textContent = c.harm ? "○泛音" : (c.p.length > 1 ? "撮" : "简谱");`,
      `${indent}__hudJpEl.replaceChildren(__hSmall, document.createTextNode(c.p.join("/")));`
    ].join('\n')
  );

  return hardened;
}

/**
 * 基于内置可信 Neon 跟谱页派生「导入曲谱通用播放器」：
 * 1. 清空静态硬编码的《青城》可见标题与谱头，避免切换导入曲目时闪烁或残留旧标题；
 * 2. 仅替换 IMGS / ROWS / CELLS 三行数据声明为从父窗口读取已校验纯 JSON 数据，
 *    并将导入曲目的 title / subtitle / sheetMeta 同步写入全部可见节点（textContent）。
 */
function buildTrustedPlayerHtml(hardenedScoreHtml) {
  const dataBlockRe =
    /^const IMGS = \[[\s\S]*?\];\r?\nconst ROWS = \[[\s\S]*?\];\r?\nconst CELLS = \[[\s\S]*?\];/m;

  if (!dataBlockRe.test(hardenedScoreHtml)) {
    throw new Error('无法在源跟谱页中定位 IMGS / ROWS / CELLS 数据块');
  }

  let playerHtml = hardenedScoreHtml
    .replace(/<title>[^<]*<\/title>/, '<title>古琴跟谱 · 本地导入</title>')
    .replace(/(<h2\b[^>]*class="brand-title"[^>]*>)[^<]*(<\/h2>)/, '$1$2')
    .replace(/(<span\b[^>]*class="brand-meta"[^>]*>)[^<]*(<\/span>)/, '$1$2')
    .replace(/(<div\b[^>]*class="sheet-head"[^>]*>\s*<h1>)[^<]*(<\/h1>\s*<p>)[^<]*(<\/p>)/, '$1$2$3');

  const replacement = [
    'const __SCORE_DATA__ = (window.parent && typeof window.parent.__consumeImportedScore === "function")',
    '  ? window.parent.__consumeImportedScore()',
    '  : null;',
    'if (!__SCORE_DATA__ || !Array.isArray(__SCORE_DATA__.imgs) || !Array.isArray(__SCORE_DATA__.rows) || !Array.isArray(__SCORE_DATA__.cells)) {',
    '  throw new Error("未收到有效曲谱数据，请返回曲库重新打开");',
    '}',
    'const __title = String(__SCORE_DATA__.title || "未命名琴谱");',
    'const __subtitle = String(__SCORE_DATA__.subtitle || (__SCORE_DATA__.rows.length + " 排 · " + __SCORE_DATA__.cells.length + " 音 · 本地导入离线谱"));',
    'const __sheetMeta = String(__SCORE_DATA__.sheetMeta || __subtitle);',
    'document.title = "古琴跟谱 · " + __title;',
    'const __brandTitle = document.querySelector(".brand-title");',
    'if (__brandTitle) __brandTitle.textContent = __title;',
    'const __brandMeta = document.querySelector(".brand-meta");',
    'if (__brandMeta) __brandMeta.textContent = __subtitle;',
    'const __sheetH1 = document.querySelector(".sheet-head h1");',
    'if (__sheetH1) __sheetH1.textContent = __title;',
    'const __sheetP = document.querySelector(".sheet-head p");',
    'if (__sheetP) __sheetP.textContent = __sheetMeta;',
    'const IMGS = __SCORE_DATA__.imgs;',
    'const ROWS = __SCORE_DATA__.rows;',
    'const CELLS = __SCORE_DATA__.cells;'
  ].join('\n');

  const imageOnloadRe =
    /im\.onload = \(\) => \{ if \(CELLS\[idx\] && CELLS\[idx\]\.r === ri\) drawLens\(\); \};/;
  if (!imageOnloadRe.test(playerHtml)) {
    throw new Error('无法在源跟谱页中定位 im.onload 渲染钩子');
  }

  playerHtml = playerHtml.replace(
    imageOnloadRe,
    [
      'im.onload = () => {',
      '    const rowMeta = ROWS[ri];',
      '    const nw = im.naturalWidth || 0;',
      '    const nh = im.naturalHeight || 0;',
      '    if (!rowMeta || nw <= 0 || nh <= 0 || nw > 8192 || nh > 4096 || (nw * nh) > 16000000 || nw !== Math.round(rowMeta.w) || nh !== Math.round(rowMeta.h)) {',
      '      im.removeAttribute("src");',
      '      return;',
      '    }',
      '    if (CELLS[idx] && CELLS[idx].r === ri) drawLens();',
      '  };'
    ].join('\n')
  );

  playerHtml = playerHtml.replace(dataBlockRe, () => replacement);
  return playerHtml;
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
    { label: '__deepGuqinRelayout hook', pattern: /window\.__deepGuqinRelayout/ },
    { label: '__deepGuqinStopMic hook', pattern: /window\.__deepGuqinStopMic/ },
    { label: 'setNativeKeepScreenOn bridge', pattern: /setNativeKeepScreenOn/ }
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

  const baisuzhenHtml = hardenHudDomRendering(injectScoreCsp(rawScoreHtml));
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
      label: '内置青城跟谱页（含离线 CSP 与安全 DOM 渲染）',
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
    console.log('[sync-web] 全部双端资产同步、离线校验、CSP 与安全 DOM 注入通过');
  }
}

try {
  main();
} catch (err) {
  console.error(`[sync-web] 错误：${err.message}`);
  process.exit(1);
}
