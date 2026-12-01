/**
 * 离线安全校验与古琴单文件跟谱页纯数据提取器（零不可信脚本执行）。
 *
 * 设计原则：
 * 1. 导入本地 .html 琴谱时，绝不直接把不可信 HTML 交给 iframe srcdoc 执行。
 * 2. 仅校验格式白名单并严格 JSON.parse 提取 IMGS / ROWS / CELLS 纯数据，
 *    交给应用内置可信跟谱引擎（scores/player.html）渲染播放。
 */

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
export const MAX_ROW_COUNT = 200;
export const MAX_CELL_COUNT = 10000;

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
  const start = m.index + m[0].length - 1; // 指向 '['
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

function sanitizeImageList(imgs) {
  if (!Array.isArray(imgs) || imgs.length === 0 || imgs.length > MAX_ROW_COUNT) {
    throw new Error(`IMGS 排图数量不合法（需 1~${MAX_ROW_COUNT} 排）`);
  }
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
    return item;
  });
}

function sanitizeRows(rows, expectedLen) {
  if (!Array.isArray(rows) || rows.length !== expectedLen) {
    throw new Error('ROWS 与 IMGS 排数不一致');
  }
  return rows.map((row, idx) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`ROWS[${idx}] 格式错误`);
    }
    if (!isFiniteNumber(row.w) || row.w <= 0 || !isFiniteNumber(row.h) || row.h <= 0) {
      throw new Error(`ROWS[${idx}] 宽高必须为正数`);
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

function sanitizeCells(cells, rowCount) {
  if (!Array.isArray(cells) || cells.length === 0 || cells.length > MAX_CELL_COUNT) {
    throw new Error(`CELLS 音位数量不合法（需 1~${MAX_CELL_COUNT}）`);
  }
  return cells.map((cell, idx) => {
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
    if (
      !Array.isArray(cell.p) ||
      !cell.p.every(v => (typeof v === 'string' && v.length <= 16) || isFiniteNumber(v))
    ) {
      throw new Error(`CELLS[${idx}].p 必须为音高标签数组`);
    }
    if (!Array.isArray(cell.pcs) || !cell.pcs.every(isFiniteNumber)) {
      throw new Error(`CELLS[${idx}].pcs 必须为数字数组`);
    }
    const clean = {
      r: cell.r,
      ni: cell.ni,
      p: cell.p.map(v => String(v).slice(0, 16)),
      pcs: cell.pcs.slice(),
      x: cell.x,
      w: cell.w,
      d: cell.d,
      rest: cell.rest ? 1 : 0,
      harm: cell.harm ? 1 : 0,
      dot: typeof cell.dot === 'string' ? cell.dot.slice(0, 16) : '',
      oct_shift: cell.oct_shift === null || isFiniteNumber(cell.oct_shift) ? cell.oct_shift : null
    };
    if (typeof cell.jp === 'string') {
      clean.jp = cell.jp.slice(0, 32);
    }
    if (typeof cell.label === 'string') {
      clean.label = cell.label.slice(0, 64);
    }
    return clean;
  });
}

export function extractTitle(htmlText, fileName = '') {
  const m = htmlText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (m && m[1]) {
    const cleaned = m[1].replace(/\s+/g, ' ').trim().replace(/^古琴跟谱\s*[·・:-]\s*/, '');
    if (cleaned) return cleaned.slice(0, 80);
  }
  return fileName.replace(/\.(html|htm)$/i, '').trim().slice(0, 80) || '未命名琴谱';
}

/**
 * 校验并提取单文件跟谱 HTML 中的纯曲谱数据包（绝不保留任何原始 HTML 或脚本）。
 */
export function extractScorePackage(htmlText, fileName = '') {
  if (typeof htmlText !== 'string' || htmlText.length === 0) {
    throw new Error('文件内容为空');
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

  const imgs = sanitizeImageList(rawImgs);
  const rows = sanitizeRows(rawRows, imgs.length);
  const cells = sanitizeCells(rawCells, rows.length);

  return {
    title: extractTitle(htmlText, fileName),
    rowCount: rows.length,
    cellCount: cells.length,
    imgs,
    rows,
    cells
  };
}
