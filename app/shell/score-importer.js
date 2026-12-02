/**
 * 离线安全校验与古琴单文件跟谱页纯数据提取器（零不可信脚本执行）。
 *
 * 设计原则：
 * 1. 导入本地 .html 琴谱时，绝不直接把不可信 HTML 交给 iframe srcdoc 执行。
 * 2. 仅校验格式白名单并严格 JSON.parse 提取 IMGS / ROWS / CELLS 纯数据，
 *    并对 p / pcs / dot / oct_shift / ROWS.count 做严格白名单与一致性校验，
 *    交给应用内置可信跟谱引擎（scores/player.html）渲染播放。
 */

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
export const MAX_ROW_COUNT = 200;
export const MAX_CELL_COUNT = 10000;
export const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_WIDTH = 8192;
export const MAX_IMAGE_HEIGHT = 4096;
export const MAX_IMAGE_PIXELS = 16_000_000;
export const MAX_TOTAL_IMAGE_PIXELS = 80_000_000;

export const OFFLINE_VIOLATION_PATTERNS = [
  { label: '外部 http/https 资源引用', pattern: /\b(?:src|href|action|poster)\s*=\s*["']\s*https?:\/\//i },
  { label: '协议相对外链 (//)', pattern: /\b(?:src|href|action|poster)\s*=\s*["']\s*\/\//i },
  { label: 'CSS 外部 url()', pattern: /url\(\s*["']?\s*(?:https?:)?\/\//i },
  { label: 'fetch() 网络请求', pattern: /\bfetch\s*\(/ },
  { label: 'XMLHttpRequest 网络请求', pattern: /\bXMLHttpRequest\b/ },
  { label: 'WebSocket 网络连接', pattern: /\bWebSocket\b/ },
  { label: 'EventSource 网络连接', pattern: /\bEventSource\b/ },
  { label: 'sendBeacon 数据上报', pattern: /\bsendBeacon\s*\(/ }
];

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// 严格简谱/音名白名单：仅允许常见音高记号（数字 0-7 或音名 A-G + 升降号/八度点），严禁 HTML/JS 特殊字符
const PITCH_TOKEN_RE = /^[#♯b♭♮]?(?:[0-7]|[A-Ga-g][0-8]?)[#♯b♭♮˙.]*$/;
const ALLOWED_DOT_VALUES = new Set(['', 'u1', 'u2', 'd1']);

/**
 * 检查 HTML 源码是否满足严格离线边界（不含任何外部资源或网络 API）。
 * @param {string} htmlText
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkOfflineSafe(htmlText) {
  if (typeof htmlText !== 'string' || !htmlText.length) {
    return { ok: false, reason: '文件内容为空' };
  }
  for (const { label, pattern } of OFFLINE_VIOLATION_PATTERNS) {
    if (pattern.test(htmlText)) {
      return { ok: false, reason: `检测到${label}，仅允许纯离线单文件琴谱` };
    }
  }
  return { ok: true };
}

/**
 * 从源码中定位 `const <NAME> = [...]` 的平衡 JSON 数组字面量并用 JSON.parse 解析。
 */
function extractJsonArrayConst(htmlText, constName) {
  const declRe = new RegExp(`\\bconst\\s+${constName}\\s*=\\s*\\[`);
  const m = declRe.exec(htmlText);
  if (!m) {
    throw new Error(`缺少必填跟谱数据结构：const ${constName} = [...]`);
  }
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < htmlText.length; i++) {
    const ch = htmlText[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        const raw = htmlText.slice(start, i + 1);
        try {
          return JSON.parse(raw);
        } catch (err) {
          throw new Error(`${constName} 不是合法 JSON 数组：${err.message}`);
        }
      }
    }
  }
  throw new Error(`${constName} 数组未闭合`);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isBoolFlag(v) {
  return v === 0 || v === 1 || v === true || v === false;
}

function isOctShiftInt(v) {
  return Number.isInteger(v) && v >= -3 && v <= 3;
}

function estimateBase64Bytes(b64) {
  const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.floor((b64.length * 3) / 4) - padding;
}

function decodeBase64Bytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function parsePngDimensions(b64) {
  if (b64.length < 32) {
    throw new Error('PNG 头部过短，无法读取尺寸');
  }
  const bytes = decodeBase64Bytes(b64.slice(0, 32));
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) {
      throw new Error('PNG 文件头签名不合法');
    }
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    throw new Error('PNG 缺少 IHDR 头块');
  }
  const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  return { width, height };
}

function parseJpegDimensions(b64) {
  const bytes = decodeBase64Bytes(b64);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('JPEG 文件头签名不合法');
  }
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new Error('JPEG 标记结构损坏');
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      break;
    }
    const marker = bytes[offset++];
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (offset + 1 >= bytes.length) {
      break;
    }
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) {
      throw new Error('JPEG 段长度越界');
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 7) {
        throw new Error('JPEG SOF 段长度不合法');
      }
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return { width, height };
    }
    offset += segLen;
  }
  throw new Error('JPEG 缺少有效帧头 (SOF) 尺寸信息');
}

function parseImageDimensions(b64) {
  if (b64.startsWith('iVBOR')) {
    return parsePngDimensions(b64);
  }
  if (b64.startsWith('/9j/')) {
    return parseJpegDimensions(b64);
  }
  throw new Error('仅允许 PNG 或 JPEG 内联排图');
}

function sanitizeImageList(imgs, rows) {
  if (!Array.isArray(imgs) || imgs.length === 0 || imgs.length > MAX_ROW_COUNT) {
    throw new Error(`IMGS 排图数量不合法（需 1~${MAX_ROW_COUNT} 排）`);
  }
  let totalBytes = 0;
  let totalPixels = 0;
  return imgs.map((item, idx) => {
    if (typeof item !== 'string' || item.length < 32) {
      throw new Error(`IMGS[${idx}] 不是有效图片数据`);
    }
    if (!BASE64_RE.test(item)) {
      throw new Error(`IMGS[${idx}] 包含非 Base64 字符`);
    }
    if (!item.startsWith('iVBOR') && !item.startsWith('/9j/')) {
      throw new Error(`IMGS[${idx}] 仅允许 PNG 或 JPEG 内联排图`);
    }
    const decodedBytes = estimateBase64Bytes(item);
    if (decodedBytes <= 0 || decodedBytes > MAX_SINGLE_IMAGE_BYTES) {
      throw new Error(`IMGS[${idx}] 单张图片体积超出上限 (${MAX_SINGLE_IMAGE_BYTES} 字节)`);
    }
    totalBytes += decodedBytes;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(`IMGS 所有排图总体积超出安全上限 (${MAX_TOTAL_IMAGE_BYTES} 字节)`);
    }
    const { width, height } = parseImageDimensions(item);
    const pixels = width * height;
    if (
      width <= 0 ||
      height <= 0 ||
      width > MAX_IMAGE_WIDTH ||
      height > MAX_IMAGE_HEIGHT ||
      pixels > MAX_IMAGE_PIXELS
    ) {
      throw new Error(`IMGS[${idx}] 图片尺寸 (${width}x${height}) 超出安全上限`);
    }
    totalPixels += pixels;
    if (totalPixels > MAX_TOTAL_IMAGE_PIXELS) {
      throw new Error(`IMGS 所有排图累计像素超出安全上限 (${MAX_TOTAL_IMAGE_PIXELS})`);
    }
    const row = rows && rows[idx];
    if (row && (width !== Math.round(row.w) || height !== Math.round(row.h))) {
      throw new Error(
        `IMGS[${idx}] 实际像素 (${width}x${height}) 与 ROWS[${idx}] (${row.w}x${row.h}) 不一致`
      );
    }
    return item;
  });
}

function sanitizeRows(rows, expectedLen) {
  if (!Array.isArray(rows) || rows.length !== expectedLen) {
    throw new Error('ROWS 与 IMGS 排数不一致');
  }
  let totalPixels = 0;
  return rows.map((row, idx) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`ROWS[${idx}] 格式错误`);
    }
    if (
      !isFiniteNumber(row.w) ||
      row.w <= 0 ||
      row.w > MAX_IMAGE_WIDTH ||
      !isFiniteNumber(row.h) ||
      row.h <= 0 ||
      row.h > MAX_IMAGE_HEIGHT ||
      row.w * row.h > MAX_IMAGE_PIXELS
    ) {
      throw new Error(`ROWS[${idx}] 宽高超出合理范围`);
    }
    totalPixels += row.w * row.h;
    if (totalPixels > MAX_TOTAL_IMAGE_PIXELS) {
      throw new Error(`ROWS 累计像素超出安全上限 (${MAX_TOTAL_IMAGE_PIXELS})`);
    }
    if (!isFiniteNumber(row.bpm) || row.bpm < 10 || row.bpm > 300) {
      throw new Error(`ROWS[${idx}] bpm 超出合理范围 (10~300)`);
    }
    if (!Number.isInteger(row.count) || row.count < 0) {
      throw new Error(`ROWS[${idx}] count 必须为非负整数`);
    }
    return {
      w: row.w,
      h: row.h,
      bpm: row.bpm,
      count: row.count
    };
  });
}

function sanitizeOctShift(val, pitchLen, idx) {
  if (val === null || val === undefined) {
    return null;
  }
  if (isOctShiftInt(val)) {
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length !== pitchLen || !val.every(v => v === null || isOctShiftInt(v))) {
      throw new Error(`CELLS[${idx}].oct_shift 数组长度或数值越界`);
    }
    return val.slice();
  }
  throw new Error(`CELLS[${idx}].oct_shift 类型或范围不合法`);
}

function sanitizeCells(cells, rows) {
  const rowCount = rows.length;
  if (!Array.isArray(cells) || cells.length === 0 || cells.length > MAX_CELL_COUNT) {
    throw new Error(`CELLS 音位数量不合法（需 1~${MAX_CELL_COUNT}）`);
  }

  const perRowCounts = new Array(rowCount).fill(0);

  const sanitized = cells.map((cell, idx) => {
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)) {
      throw new Error(`CELLS[${idx}] 格式错误`);
    }
    if (!Number.isInteger(cell.r) || cell.r < 0 || cell.r >= rowCount) {
      throw new Error(`CELLS[${idx}].r 越界`);
    }
    if (!Number.isInteger(cell.ni) || cell.ni < 0) {
      throw new Error(`CELLS[${idx}].ni 必须为非负整数`);
    }
    if (!isFiniteNumber(cell.x) || cell.x < 0 || cell.x > 100) {
      throw new Error(`CELLS[${idx}].x 超出 0~100 范围`);
    }
    if (!isFiniteNumber(cell.w) || cell.w <= 0 || cell.w > 100) {
      throw new Error(`CELLS[${idx}].w 超出范围`);
    }
    if (!isFiniteNumber(cell.d) || cell.d <= 0 || cell.d > 32) {
      throw new Error(`CELLS[${idx}].d 时值不合法`);
    }
    if (!isBoolFlag(cell.rest) || !isBoolFlag(cell.harm)) {
      throw new Error(`CELLS[${idx}].rest/harm 必须为 0/1 或布尔值`);
    }
    if (!Array.isArray(cell.p) || cell.p.length > 4) {
      throw new Error(`CELLS[${idx}].p 必须为 0~4 个音高标签`);
    }
    const cleanP = cell.p.map((rawToken, pIdx) => {
      if (typeof rawToken !== 'string' && !Number.isInteger(rawToken)) {
        throw new Error(`CELLS[${idx}].p[${pIdx}] 类型不合法`);
      }
      const token = String(rawToken).trim();
      if (!token || token.length > 8 || !PITCH_TOKEN_RE.test(token)) {
        throw new Error(`CELLS[${idx}].p[${pIdx}] 包含非法字符（仅允许简谱/音名记号）`);
      }
      return token;
    });

    if (
      !Array.isArray(cell.pcs) ||
      cell.pcs.length > 4 ||
      !cell.pcs.every(v => Number.isInteger(v) && v >= 0 && v <= 11)
    ) {
      throw new Error(`CELLS[${idx}].pcs 必须为 0~4 个 0~11 整数`);
    }
    // guqin_page.py 支持仅标 pc 的单元格（p: [], pcs: [7]）；若 p 非空则需与 pcs 等长
    if (cleanP.length > 0 && cleanP.length !== cell.pcs.length) {
      throw new Error(`CELLS[${idx}].p 非空时必须与 pcs 等长`);
    }

    const dotVal = cell.dot === undefined || cell.dot === null ? '' : cell.dot;
    if (typeof dotVal !== 'string' || !ALLOWED_DOT_VALUES.has(dotVal)) {
      throw new Error(`CELLS[${idx}].dot 取值不合法（仅允许 ""/u1/u2/d1）`);
    }

    const octShift = sanitizeOctShift(cell.oct_shift, cell.pcs.length, idx);

    perRowCounts[cell.r] += 1;

    return {
      r: cell.r,
      ni: cell.ni,
      p: cleanP,
      pcs: cell.pcs.slice(),
      x: cell.x,
      w: cell.w,
      d: cell.d,
      rest: cell.rest ? 1 : 0,
      harm: cell.harm ? 1 : 0,
      dot: dotVal,
      oct_shift: octShift
    };
  });

  const declaredTotal = rows.reduce((sum, r) => sum + r.count, 0);
  if (declaredTotal !== sanitized.length) {
    throw new Error(`ROWS[].count 总和 (${declaredTotal}) 与 CELLS 长度 (${sanitized.length}) 不一致`);
  }
  for (let r = 0; r < rowCount; r++) {
    if (rows[r].count !== perRowCounts[r]) {
      throw new Error(`第 ${r + 1} 排 ROWS[${r}].count (${rows[r].count}) 与实际 CELLS 数 (${perRowCounts[r]}) 不一致`);
    }
  }

  return sanitized;
}

function cleanPlainText(raw, maxLen) {
  // 安全约定：仅剥离标签与常见空白/引号实体，禁止反转义 &lt;/&gt; 并清除残留尖括号，
  // 且消费端必须始终通过 textContent 写入（不得改用 innerHTML）。
  return String(raw || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function matchTagText(htmlText, regex, maxLen) {
  const m = htmlText.match(regex);
  if (!m || !m[1]) return '';
  return cleanPlainText(m[1], maxLen);
}

export function extractMetadata(htmlText, fileName = '', rowCount = 0, cellCount = 0) {
  const titleFromBrandTitle = matchTagText(htmlText, /<h2\b[^>]*class=["'][^"']*\bbrand-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i, 80);
  const titleFromSheetHead = matchTagText(htmlText, /<div\b[^>]*class=["'][^"']*\bsheet-head\b[^"']*["'][^>]*>[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i, 80);
  const titleFromBrandB = matchTagText(htmlText, /<div\b[^>]*class=["'][^"']*\bbrand\b[^"']*["'][^>]*>[\s\S]*?<b[^>]*>([\s\S]*?)<\/b>/i, 80);
  const titleFromDocTitle = matchTagText(htmlText, /<title[^>]*>([\s\S]*?)<\/title>/i, 100)
    .replace(/^古琴跟谱\s*[·・:-]\s*/, '')
    .replace(/（[^）]*对谱精简版[^）]*）\s*$/, '')
    .trim()
    .slice(0, 80);
  const fallbackTitle = cleanPlainText(fileName.replace(/\.(html|htm)$/i, ''), 80) || '未命名琴谱';

  const title = titleFromBrandTitle || titleFromSheetHead || titleFromBrandB || titleFromDocTitle || fallbackTitle;

  const brandMeta = matchTagText(htmlText, /<span\b[^>]*class=["'][^"']*\bbrand-meta\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i, 120);
  const brandSpan = matchTagText(htmlText, /<div\b[^>]*class=["'][^"']*\bbrand\b[^"']*["'][^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i, 120);
  const sheetHeadP = matchTagText(htmlText, /<div\b[^>]*class=["'][^"']*\bsheet-head\b[^"']*["'][^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i, 160);

  const fallbackMeta = rowCount && cellCount ? `${rowCount} 排 · ${cellCount} 音 · 本地导入离线谱` : '本地导入离线谱';
  const subtitle = brandMeta || brandSpan || sheetHeadP || fallbackMeta;
  const sheetMeta = sheetHeadP || brandMeta || brandSpan || fallbackMeta;

  return { title, subtitle, sheetMeta };
}

export function extractTitle(htmlText, fileName = '') {
  return extractMetadata(htmlText, fileName).title;
}

/**
 * 校验并提取单文件跟谱 HTML 中的纯曲谱数据包（绝不保留任何原始 HTML 或脚本）。
 */
export function extractScorePackage(htmlText, fileName = '') {
  if (typeof htmlText !== 'string' || htmlText.length === 0) {
    throw new Error('文件内容为空');
  }
  if (htmlText.length > MAX_IMPORT_BYTES) {
    throw new Error(`文件超过 ${MAX_IMPORT_BYTES} 字节上限，拒绝解析`);
  }
  if (!/<html[\s>]/i.test(htmlText) || !/\bcreateFollowEngine\s*\(/.test(htmlText)) {
    throw new Error('不是受支持的古琴跟谱页（缺少 createFollowEngine 跟谱结构）');
  }

  const offline = checkOfflineSafe(htmlText);
  if (!offline.ok) {
    throw new Error(offline.reason);
  }

  const rawImgs = extractJsonArrayConst(htmlText, 'IMGS');
  const rawRows = extractJsonArrayConst(htmlText, 'ROWS');
  const rawCells = extractJsonArrayConst(htmlText, 'CELLS');

  if (!Array.isArray(rawImgs) || rawImgs.length === 0 || rawImgs.length > MAX_ROW_COUNT) {
    throw new Error(`IMGS 排图数量不合法（需 1~${MAX_ROW_COUNT} 排）`);
  }
  const rows = sanitizeRows(rawRows, rawImgs.length);
  const imgs = sanitizeImageList(rawImgs, rows);
  const cells = sanitizeCells(rawCells, rows);
  const meta = extractMetadata(htmlText, fileName, rows.length, cells.length);

  return {
    title: meta.title,
    subtitle: meta.subtitle,
    sheetMeta: meta.sheetMeta,
    rowCount: rows.length,
    cellCount: cells.length,
    imgs,
    rows,
    cells
  };
}
