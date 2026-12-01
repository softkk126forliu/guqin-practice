#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""古琴跟谱 · 琴谱解析、2800px SDF 超清清洗与模板注入管线。"""
import base64
import html as html_mod
import io
import json
import logging
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import uuid

import numpy as np
from PIL import Image, ImageDraw, ImageOps
from scipy.ndimage import binary_closing, uniform_filter

try:
    import fitz  # PyMuPDF
    HAS_FITZ = True
except ImportError:
    HAS_FITZ = False

logger = logging.getLogger("upload_tool.pipeline")

# 目录与模板路径（均基于当前模块相对位置计算，无硬编码绝对路径）
PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))
SCRIPTS_DIR = os.path.dirname(PACKAGE_DIR)
PROGRAM_DIR = os.path.dirname(SCRIPTS_DIR)
REPO_DIR = os.path.dirname(PROGRAM_DIR)

SKILL_SCRIPTS_DIR = os.path.join(PROGRAM_DIR, ".agents", "skills", "guqin-score-page", "scripts")
NEON_TEMPLATE_PATH = os.path.join(PROGRAM_DIR, "模板", "页面变体-Gemini-4-Neon-对谱精简版.html")
AGRON_TEMPLATE_PATH = os.path.join(PROGRAM_DIR, ".agents", "skills", "guqin-score-page", "templates", "page.template.html")

DEFAULT_MAX_UPLOAD_BYTES = 30 * 1024 * 1024  # 默认上限 30 MB
MAX_PDF_PAGES = 12  # 单次最多渲染 PDF 页数，防止高页数 OOM/CPU 耗尽
MAX_SPEC_ROWS = 60  # 上传 spec.json 最多允许排数
MIN_ROW_W = 400
MAX_ROW_W = 3600
DEFAULT_GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.0-flash").strip() or "gemini-2.0-flash"
MODEL_NAME_RE = re.compile(r"^[a-zA-Z0-9._-]{2,64}$")
SAFE_EXT_RE = re.compile(r"^\.[a-zA-Z0-9]{1,8}$")
NOTE_TOKEN_RE = re.compile(r"^[#♯b♭]?[1-7]$")
VALID_DOTS = {"", "u1", "u2", "d1"}
WIN_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

# 引入技能目录中的 guqin_page，缺失时给出明确提示
if not os.path.isfile(os.path.join(SKILL_SCRIPTS_DIR, "guqin_page.py")):
    raise ImportError(
        "未找到 guqin_page.py，请确认仓库包含 "
        "program/.agents/skills/guqin-score-page/scripts/guqin_page.py"
    )
if SKILL_SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SKILL_SCRIPTS_DIR)
try:
    import guqin_page as gp
except Exception as exc:
    raise ImportError(
        f"无法导入 guqin_page（路径：{SKILL_SCRIPTS_DIR}），"
        "请确认已安装 Pillow、numpy、scipy 等依赖"
    ) from exc


def sanitize_filename(name, max_stem_len=80, default_stem="score"):
    """安全化客户端文件名：去除路径穿越、控制字符、非法字符、Windows 保留名并限制长度。"""
    raw = str(name or "").replace("\\", "/")
    base = os.path.basename(raw)
    # 移除控制字符
    base = re.sub(r"[\x00-\x1f\x7f]+", "", base)
    # 移除目录穿越段与非法字符
    while ".." in base:
        base = base.replace("..", "_")
    base = re.sub(r'[\\/:*?"<>|]+', "_", base).strip(" .")
    if not base:
        return default_stem

    stem, ext = os.path.splitext(base)
    if ext and not SAFE_EXT_RE.match(ext):
        stem = base
        ext = ""

    stem = stem.strip(" ._") or default_stem
    # Windows 对首个 '.' 之前为保留设备名的文件一律视为保留名（含多扩展名如 CON.spec.json）
    if stem.split(".", 1)[0].upper() in WIN_RESERVED_NAMES:
        stem = "_" + stem
    if len(stem) > max_stem_len:
        stem = stem[:max_stem_len].rstrip(" ._") or default_stem

    return f"{stem}{ext}"


def parse_page_spec(spec_str, total_pages):
    """解析页码配置：'1' / '1-2' / '1,3' / 'all' -> 0-based 页码列表。"""
    if total_pages <= 0:
        raise ValueError("PDF 页数无效")
    s = (spec_str or "1").strip().lower()
    if s in ("all", "*", "全部"):
        return list(range(total_pages))
    pages = []
    for part in re.split(r"[,，\s]+", s):
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            if a.isdigit() and b.isdigit():
                start, end = int(a), int(b)
                if start <= end:
                    for p in range(start, end + 1):
                        if 1 <= p <= total_pages and (p - 1) not in pages:
                            pages.append(p - 1)
        elif part.isdigit():
            p = int(part)
            if 1 <= p <= total_pages and (p - 1) not in pages:
                pages.append(p - 1)
    return pages or [0]


def render_pdf_pages(pdf_bytes, page_spec="1", target_w=2400, max_pages=MAX_PDF_PAGES):
    if not HAS_FITZ:
        raise ValueError(
            "当前环境未安装 PyMuPDF，暂不支持解析 PDF。"
            "请将琴谱转为 JPG/PNG 图片上传，或安装依赖：pip install pymupdf"
        )
    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise ValueError("PDF 文件损坏或无法解析，请检查文件完整性") from exc
    try:
        total = len(doc)
        if total == 0:
            raise ValueError("PDF 文件不包含任何页面")
        indices = parse_page_spec(page_spec, total)
        if len(indices) > max_pages:
            raise ValueError(
                f"单次最多处理 {max_pages} 页 PDF（当前选择了 {len(indices)} 页），"
                f"请在「选项 → PDF 页码」中分页生成（例如 1-{max_pages}）"
            )
        images = []
        for pi in indices:
            page = doc[pi]
            scale = min(3.5, max(1.0, float(target_w) / max(1.0, page.rect.width)))
            pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
            im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
            images.append((pi + 1, im))
        return total, images
    finally:
        doc.close()


def detect_score_rows(im):
    """自动检测古琴谱页面中的每一排（简谱 + 减字谱双层结构），过滤标题与彩笔/水印。"""
    W, H = im.size
    a = np.asarray(im, dtype=np.float32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    bg = uniform_filter(lum, size=max(41, W // 30))

    # 滤除高饱和彩色批注/粉色水印，仅保留黑色印刷墨迹
    ink = (lum < bg - 26.0) & ~((sat > 0.14) & (lum > 95.0))

    x_l, x_r = int(W * 0.03), int(W * 0.97)
    inner = ink[:, x_l:x_r]
    row_ink = inner.sum(axis=1)
    has_ink = row_ink > max(6, int((x_r - x_l) * 0.0038))

    # 适度纵向闭合（~1.55% 页高），合并同一排的上层简谱与下层减字谱，同时避免误粘顶部标题/定弦行
    close_h = max(12, int(H * 0.0155))
    closed = binary_closing(has_ink, structure=np.ones(close_h))

    segs = []
    in_s = False
    s0 = 0
    for y, v in enumerate(closed):
        if v and not in_s:
            in_s = True
            s0 = y
        elif not v and in_s:
            in_s = False
            segs.append((s0, y))
    if in_s:
        segs.append((s0, H))

    merged = []
    i = 0
    while i < len(segs):
        y0, y1 = segs[i]
        bh = y1 - y0
        if i + 1 < len(segs):
            ny0, ny1 = segs[i + 1]
            gap = ny0 - y1
            nbh = ny1 - ny0
            if bh < H * 0.055 and nbh < H * 0.060 and gap < H * 0.022 and (ny1 - y0) < H * 0.135:
                merged.append((y0, ny1))
                i += 2
                continue
        merged.append((y0, y1))
        i += 1

    boxes = []
    for y0, y1 in merged:
        bh = y1 - y0
        if bh < H * 0.052:
            continue
        if bh > H * 0.135:
            sub = row_ink[y0:y1]
            lim = int(bh * 0.45)
            low = sub[:lim] < max(4, int((x_r - x_l) * 0.002))
            best_cut = -1
            run = 0
            for k in range(lim):
                if low[k]:
                    run += 1
                    if run >= max(6, int(H * 0.008)):
                        best_cut = k
                else:
                    run = 0
            if best_cut > 0 and (y1 - (y0 + best_cut)) >= H * 0.055:
                y0 = y0 + best_cut

        col_sum = inner[y0:y1].sum(axis=0)
        xs = np.where(col_sum > 2)[0]
        if len(xs) < 12:
            continue
        span = (float(np.percentile(xs, 98)) - float(np.percentile(xs, 2))) / max(1, (x_r - x_l))
        if span < 0.42:
            continue

        pad_y = int(H * 0.008)
        bx0 = max(0.008, (x_l + int(xs.min())) / W - 0.015)
        bx1 = min(0.992, (x_l + int(xs.max())) / W + 0.015)
        by0 = max(0.0, (y0 - pad_y) / H)
        by1 = min(1.0, (y1 + pad_y) / H)
        boxes.append([round(bx0, 4), round(by0, 4), round(bx1, 4), round(by1, 4)])

    if not boxes:
        for k in range(5):
            by0 = round(0.12 + k * 0.165, 4)
            by1 = round(min(0.98, by0 + 0.155), 4)
            boxes.append([0.03, by0, 0.97, by1])
    return boxes


def detect_row_notes(clean_im):
    """在 2800px 超清行图上自动定位每个音符格子的 [x, w]（百分比）。"""
    ca = np.asarray(clean_im, dtype=np.float32)
    ch, cw = ca.shape
    dark = ca < 185.0

    upper = dark[int(ch * 0.04):int(ch * 0.48)].sum(axis=0)
    lower = dark[int(ch * 0.44):int(ch * 0.96)].sum(axis=0)
    tot = dark[int(ch * 0.04):int(ch * 0.96)].sum(axis=0)

    on = tot > max(4, ch * 0.024)
    gap_w = max(8, int(cw * 0.0055))
    on_c = binary_closing(on, structure=np.ones(gap_w))

    raw_notes = []
    in_n = False
    x0 = 0
    for x, v in enumerate(on_c):
        if v and not in_n:
            in_n = True
            x0 = x
        elif not v and in_n:
            in_n = False
            raw_notes.append((x0, x))
    if in_n:
        raw_notes.append((x0, cw))

    def split_wide(a_x, b_x, depth=0):
        w_pct = (b_x - a_x) / cw * 100.0
        if w_pct <= 6.8 or depth >= 2:
            return [(a_x, b_x)]
        sub = tot[a_x:b_x]
        m_l, m_r = int(len(sub) * 0.25), int(len(sub) * 0.75)
        if m_r <= m_l:
            return [(a_x, b_x)]
        cut = a_x + m_l + int(np.argmin(sub[m_l:m_r]))
        return split_wide(a_x, cut, depth + 1) + split_wide(cut, b_x, depth + 1)

    notes = []
    for a_x, b_x in raw_notes:
        for sx0, sx1 in split_wide(a_x, b_x):
            w_pct = (sx1 - sx0) / cw * 100.0
            x_pct = sx0 / cw * 100.0
            lo_ink = int(lower[sx0:sx1].sum())
            up_ink = int(upper[sx0:sx1].sum())
            if w_pct < 1.05:
                continue
            if x_pct < 3.5 and lo_ink < ch * 0.25 and w_pct < 2.2:
                continue
            if lo_ink > ch * 0.30 or (w_pct >= 1.8 and up_ink > ch * 0.55):
                nx = max(0.0, round(x_pct - 0.25, 2))
                nw = min(100.0 - nx, round(max(2.6, w_pct + 0.50), 2))
                notes.append({"x": nx, "w": nw, "d": 1, "p": ["1"]})

    if not notes:
        for k in range(8):
            notes.append({"x": round(8.0 + k * 10.5, 2), "w": 4.2, "d": 1, "p": ["1"]})
    return notes


def validate_gemini_notes(parsed, base_notes):
    """对 Gemini 返回的逐音识别 JSON 做严格 Schema 校验并安全回填；不合法时返回 None。"""
    if not isinstance(parsed, list) or not parsed:
        return None
    merged = []
    valid_hits = 0
    for idx, n in enumerate(base_notes):
        nn = dict(n)
        if idx < len(parsed) and isinstance(parsed[idx], dict):
            ai = parsed[idx]
            p = ai.get("p")
            if isinstance(p, list) and 1 <= len(p) <= 2:
                p_clean = []
                for tok in p:
                    m = re.fullmatch(r"([#♯b♭]?[0-7])", str(tok).strip())
                    if m:
                        p_clean.append(m.group(1))
                if p_clean == ["0"]:
                    nn["rest"] = True
                    nn.pop("p", None)
                    valid_hits += 1
                elif p_clean and all("0" not in x for x in p_clean):
                    nn["p"] = p_clean
                    valid_hits += 1
            if isinstance(ai.get("harm"), bool) and ai["harm"] and not nn.get("rest"):
                nn["harm"] = True
            d_val = ai.get("d")
            if isinstance(d_val, (int, float)) and not isinstance(d_val, bool) and 0.125 <= float(d_val) <= 16.0:
                nn["d"] = round(float(d_val), 3)
            oct_val = ai.get("oct_shift")
            if isinstance(oct_val, int) and not isinstance(oct_val, bool) and oct_val in (-1, 0, 1):
                nn["oct_shift"] = oct_val
        merged.append(nn)
    return merged if valid_hits > 0 else None


def enrich_notes_with_gemini(clean_im, notes, api_key, model=DEFAULT_GEMINI_MODEL):
    """可选：通过 x-goog-api-key 请求头调用 Gemini 多模态模型识别简谱，不将 Key 放入 URL 或日志。"""
    if not api_key or not notes:
        return notes
    model_name = (model or DEFAULT_GEMINI_MODEL).strip()
    if not MODEL_NAME_RE.match(model_name):
        logger.warning("Gemini 模型名格式非法，已回退默认模型：%s", DEFAULT_GEMINI_MODEL)
        model_name = DEFAULT_GEMINI_MODEL

    try:
        rgb = clean_im.convert("RGB")
        rgb.thumbnail((1600, 1600))
        buf = io.BytesIO()
        rgb.save(buf, format="JPEG", quality=88)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        prompt = (
            f"这是一排古琴简谱+减字谱图片，图中大约有 {len(notes)} 个主要音位（从左到右）。"
            "请按从左到右顺序识别每一个音符，严格输出 JSON 数组，每项包含："
            '{"p":["数字1-7，双音撮写2个数字，休止符写0"], "harm":是否泛音布尔值(简谱上方有小圆圈°), '
            '"d":拍数(四分=1,八分=0.5,十六分=0.25,二分=2,附点四分=1.5), "oct_shift":八度偏移(-1/0/1或null)}。'
            "只输出合法 JSON 数组，不要额外解释。"
        )
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
        payload = {
            "contents": [{
                "parts": [
                    {"text": prompt},
                    {"inline_data": {"mime_type": "image/jpeg", "data": b64}},
                ]
            }],
            "generationConfig": {"temperature": 0.1, "response_mime_type": "application/json"},
        }
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "x-goog-api-key": api_key,
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read(2 * 1024 * 1024).decode("utf-8"))
        txt = data["candidates"][0]["content"]["parts"][0]["text"]
        parsed = json.loads(txt)
        validated = validate_gemini_notes(parsed, notes)
        if validated is None:
            logger.warning("Gemini 返回 JSON 未通过 schema 校验，已回退默认占位音高")
            return notes
        return validated
    except Exception as exc:
        # 严格不记录 api_key / 请求头，仅记录异常类型
        logger.warning("Gemini 单排识音失败，已回退默认音高（%s）", type(exc).__name__)
        return notes


def _sub_required(pattern, repl_fn, text, anchor_name, flags=0):
    new_text, count = re.subn(pattern, repl_fn, text, count=1, flags=flags)
    if count != 1:
        raise RuntimeError(f"模板结构不匹配，未找到预期锚点：{anchor_name}")
    return new_text


def _safe_script_json(obj):
    """序列化注入 <script> 标签的 JSON，转义 </ 与 <!-- 防止提前闭合脚本块导致 XSS。"""
    return (
        json.dumps(obj, ensure_ascii=False)
        .replace("</", "<\\/")
        .replace("<!--", "<\\!--")
    )


def _sanitize_cells_for_html(cells):
    """纵深防御：转义 CELLS 中所有字符串字段（p / dot），防止模板 HUD 的 innerHTML 触发 XSS。"""
    safe = []
    for c in cells:
        sc = dict(c)
        if isinstance(sc.get("p"), list):
            sc["p"] = [html_mod.escape(str(tok), quote=True) for tok in sc["p"]]
        if "dot" in sc and sc["dot"] is not None:
            sc["dot"] = html_mod.escape(str(sc["dot"]), quote=True)
        safe.append(sc)
    return safe


def render_html_from_template(template_kind, title, subtitle, tonic, ims, rows_meta, cells):
    """按仓库模板注入数据，生成独立单文件 HTML，并校验每个模板锚点均成功替换。"""
    nm = gp.note_names_for_tonic(tonic)
    safe_cells = _sanitize_cells_for_html(cells)
    imgs_json = _safe_script_json([gp.b64_lossless_png(im) for im in ims])
    rows_json = _safe_script_json(rows_meta)
    cells_json = _safe_script_json(safe_cells)
    nm_json = _safe_script_json(nm)

    esc_title = html_mod.escape(title)
    esc_sub = html_mod.escape(subtitle)

    if template_kind == "agron":
        if not os.path.isfile(AGRON_TEMPLATE_PATH):
            raise RuntimeError("未找到 Agron 模板文件（page.template.html）")
        with open(AGRON_TEMPLATE_PATH, encoding="utf-8") as f:
            tpl = f.read()
        rep = {
            "@@TITLE@@": esc_title,
            "@@SUBTITLE@@": esc_sub,
            "@@IMGS@@": imgs_json,
            "@@ROWS@@": rows_json,
            "@@CELLS@@": cells_json,
            "@@NM@@": nm_json,
        }
        missing = [k for k in rep if k not in tpl]
        if missing:
            raise RuntimeError(f"Agron 模板缺少预期占位符：{', '.join(missing)}")
        for k, v in rep.items():
            tpl = tpl.replace(k, v)
        return tpl

    if not os.path.isfile(NEON_TEMPLATE_PATH):
        raise RuntimeError("未找到 Neon 基线模板文件（页面变体-Gemini-4-Neon-对谱精简版.html）")
    with open(NEON_TEMPLATE_PATH, encoding="utf-8") as f:
        tpl = f.read()

    short_meta = f"1 = {tonic} · {len(ims)} 排 · {len(cells)} 音"

    tpl = _sub_required(r"<title>.*?</title>", lambda _: f"<title>古琴跟谱 · {esc_title}（对谱精简版）</title>", tpl, "<title>", flags=re.S)
    tpl = _sub_required(r'(<h2 class="brand-title">).*?(</h2>)', lambda m: f"{m.group(1)}{esc_title}{m.group(2)}", tpl, "brand-title", flags=re.S)
    tpl = _sub_required(r'(<span class="brand-meta">).*?(</span>)', lambda m: f"{m.group(1)}{html_mod.escape(short_meta)}{m.group(2)}", tpl, "brand-meta", flags=re.S)
    tpl = _sub_required(
        r'(<div class="sheet-head">\s*<h1>).*?(</h1>\s*<p>).*?(</p>)',
        lambda m: f"{m.group(1)}{esc_title}{m.group(2)}{esc_sub}{m.group(3)}",
        tpl,
        "sheet-head",
        flags=re.S,
    )
    tpl = _sub_required(r"const IMGS = \[[\s\S]*?\];", lambda _: f"const IMGS = {imgs_json};", tpl, "const IMGS")
    tpl = _sub_required(r"const ROWS = \[[\s\S]*?\];", lambda _: f"const ROWS = {rows_json};", tpl, "const ROWS")
    tpl = _sub_required(r"const CELLS = \[[\s\S]*?\];", lambda _: f"const CELLS = {cells_json};", tpl, "const CELLS")
    tpl = _sub_required(r"const NM = \[[\s\S]*?\];", lambda _: f"const NM = {nm_json};", tpl, "const NM")
    return tpl


def make_rows_preview(page_items):
    """把每页原图画上红框预览，拼成一张预览图并转 base64 JPEG。"""
    thumbs = []
    for pno, im, boxes in page_items:
        vis = im.copy()
        dr = ImageDraw.Draw(vis)
        W, H = vis.size
        lw = max(4, W // 360)
        for ri, b in enumerate(boxes):
            xy = [b[0] * W, b[1] * H, b[2] * W, b[3] * H]
            dr.rectangle(xy, outline=(184, 55, 40), width=lw)
            dr.rectangle([xy[0], xy[1], xy[0] + 120, xy[1] + 42], fill=(184, 55, 40))
            dr.text((xy[0] + 10, xy[1] + 8), f"P{pno} R{ri+1}", fill=(255, 255, 255))
        vis.thumbnail((1100, 1600))
        thumbs.append(vis)
    if not thumbs:
        return ""
    total_w = max(t.width for t in thumbs)
    total_h = sum(t.height for t in thumbs) + 12 * (len(thumbs) - 1)
    canvas = Image.new("RGB", (total_w, total_h), (240, 237, 230))
    y = 0
    for t in thumbs:
        canvas.paste(t, ((total_w - t.width) // 2, y))
        y += t.height + 12
    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=82)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def extract_gdrive_file_id(url):
    url = (url or "").strip()
    patterns = [
        r"/file/d/([a-zA-Z0-9_-]{15,})",
        r"[?&]id=([a-zA-Z0-9_-]{15,})",
        r"/d/([a-zA-Z0-9_-]{15,})",
    ]
    for pat in patterns:
        m = re.search(pat, url)
        if m:
            return m.group(1)
    if re.fullmatch(r"[a-zA-Z0-9_-]{20,}", url):
        return url
    return None


def _read_stream_limited(resp, max_bytes, chunk_size=65536):
    clen_hdr = resp.headers.get("Content-Length")
    if clen_hdr and clen_hdr.isdigit() and int(clen_hdr) > max_bytes:
        raise ValueError(f"远程文件大小超过上限（最大 {max_bytes // (1024 * 1024)} MB）")
    chunks = []
    total = 0
    while True:
        chunk = resp.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError(f"远程文件大小超过上限（最大 {max_bytes // (1024 * 1024)} MB）")
        chunks.append(chunk)
    return b"".join(chunks)


def download_from_gdrive(url, max_bytes=DEFAULT_MAX_UPLOAD_BYTES):
    """分块下载 Google Drive 公开分享文件（强制大小上限，支持大文件确认页）。"""
    fid = extract_gdrive_file_id(url)
    if not fid:
        raise ValueError("未能从链接中解析出 Google Drive 文件 ID，请确认链接格式正确")

    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
    opener.addheaders = [("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")]
    base_url = f"https://drive.google.com/uc?export=download&id={fid}"

    def fetch(req_url):
        with opener.open(req_url, timeout=45) as resp:
            ctype = resp.headers.get("Content-Type", "")
            cdisp = resp.headers.get("Content-Disposition", "")
            data = _read_stream_limited(resp, max_bytes=max_bytes)
            return data, ctype, cdisp

    try:
        data, ctype, cdisp = fetch(base_url)
        if "text/html" in ctype.lower() and len(data) < 200_000:
            html_txt = data.decode("utf-8", errors="ignore")
            m_confirm = re.search(r'name="confirm"\s+value="([^"]+)"', html_txt)
            m_uuid = re.search(r'name="uuid"\s+value="([^"]+)"', html_txt)
            if m_confirm or "download-form" in html_txt:
                qs = {"id": fid, "export": "download", "confirm": m_confirm.group(1) if m_confirm else "t"}
                if m_uuid:
                    qs["uuid"] = m_uuid.group(1)
                dl_url = "https://drive.usercontent.google.com/download?" + urllib.parse.urlencode(qs)
                data, ctype, cdisp = fetch(dl_url)
    except ValueError:
        raise
    except Exception as exc:
        logger.warning("Google Drive 下载失败：%s", type(exc).__name__)
        raise ValueError("从 Google Drive 下载失败，请检查网络连接或先下载到本地后上传") from exc

    if "text/html" in ctype.lower() and not data.startswith(b"%PDF"):
        raise ValueError(
            "Google Drive 返回了网页而非文件（可能未开启「知道链接的任何人均可查看」权限）。"
            "请先在浏览器下载到本地后再直接拖入上传。"
        )

    fname = "gdrive_score"
    m_fn = re.search(r"filename\*=UTF-8''([^;\r\n]+)", cdisp, flags=re.I)
    if m_fn:
        fname = urllib.parse.unquote(m_fn.group(1))
    else:
        m_fn2 = re.search(r'filename="?([^";\r\n]+)"?', cdisp, flags=re.I)
        if m_fn2:
            fname = m_fn2.group(1)

    if "." not in os.path.basename(fname):
        if data.startswith(b"%PDF"):
            fname += ".pdf"
        elif data.startswith(b"\x89PNG"):
            fname += ".png"
        else:
            fname += ".jpg"
    return sanitize_filename(fname), data


def sanitize_user_spec(spec):
    """校验并清洗客户端上传的 spec.json，防止任意文件读取（image/photo 路径穿越）与超大 row_w OOM。"""
    if not isinstance(spec, dict) or not isinstance(spec.get("rows"), list) or not spec["rows"]:
        raise ValueError("spec.json 缺少有效的 rows 数组")
    if len(spec["rows"]) > MAX_SPEC_ROWS:
        raise ValueError(f"spec.json 排数超过上限（最多 {MAX_SPEC_ROWS} 排）")

    cleaned = dict(spec)
    # 校验并限制 row_w，防止恶意超大整数导致 OOM
    if "row_w" in cleaned and cleaned["row_w"] is not None:
        raw_w = cleaned["row_w"]
        if isinstance(raw_w, bool) or not isinstance(raw_w, (int, float)):
            raise ValueError("spec.json 的 row_w 必须为整数")
        row_w = int(raw_w)
        if not (MIN_ROW_W <= row_w <= MAX_ROW_W):
            raise ValueError(f"spec.json 的 row_w 超出允许范围（{MIN_ROW_W}~{MAX_ROW_W}）")
        cleaned["row_w"] = row_w
    else:
        cleaned["row_w"] = gp.ROW_W

    cleaned_rows = []
    for idx, row in enumerate(spec["rows"]):
        if not isinstance(row, dict):
            raise ValueError(f"spec.json 第 {idx + 1} 排格式无效")
        if row.get("image"):
            raise ValueError("安全限制：上传的 spec.json 不允许包含行级 image 外部文件路径")
        r = dict(row)
        # 剥离行级 photo，强制全部排均从本次上传的琴谱文件裁切，杜绝路径穿越读盘
        r.pop("photo", None)
        r.pop("image", None)

        box = r.get("box")
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            raise ValueError(f"spec.json 第 {idx + 1} 排缺少合法的 box 四元组")
        try:
            x0, y0, x1, y1 = [float(v) for v in box]
        except (TypeError, ValueError) as exc:
            raise ValueError(f"spec.json 第 {idx + 1} 排 box 必须为数字") from exc
        if not (0.0 <= x0 < x1 <= 1.0 and 0.0 <= y0 < y1 <= 1.0):
            raise ValueError(f"spec.json 第 {idx + 1} 排 box 坐标必须在 [0, 1] 区间内且满足 x0<x1, y0<y1")
        r["box"] = [x0, y0, x1, y1]

        notes = r.get("notes")
        if not isinstance(notes, list) or not notes:
            raise ValueError(f"spec.json 第 {idx + 1} 排缺少有效的 notes 数组")
        clean_notes = []
        for ni, n in enumerate(notes):
            loc = f"spec.json 第 {idx + 1} 排第 {ni + 1} 音"
            if not isinstance(n, dict) or "x" not in n or "d" not in n:
                raise ValueError(f"{loc}缺少 x 或 d 字段")
            try:
                x_val = float(n["x"])
                d_val = float(n["d"])
            except (TypeError, ValueError) as exc:
                raise ValueError(f"{loc}的 x/d 必须为数字") from exc
            if not (0.0 <= x_val < 100.0):
                raise ValueError(f"{loc}的 x 必须在 [0, 100) 区间内")
            if not (0.0 < d_val <= 32.0):
                raise ValueError(f"{loc}的时值 d 必须在 (0, 32] 区间内")

            cn = {"x": x_val, "d": d_val}
            if "w" in n and n["w"] is not None:
                try:
                    w_val = float(n["w"])
                except (TypeError, ValueError) as exc:
                    raise ValueError(f"{loc}的 w 必须为数字") from exc
                if not (0.0 < w_val <= 100.0):
                    raise ValueError(f"{loc}的 w 必须在 (0, 100] 区间内")
                cn["w"] = w_val

            if "pc" in n and n["pc"] is not None:
                pc = n["pc"]
                if (
                    not isinstance(pc, list)
                    or not (1 <= len(pc) <= 2)
                    or any(isinstance(v, bool) or not isinstance(v, int) or not (0 <= v <= 11) for v in pc)
                ):
                    raise ValueError(f"{loc}的 pc 必须为 1~2 个 0~11 的整数")
                cn["pc"] = list(pc)

            is_rest = bool(n.get("rest", False))
            if is_rest:
                cn["rest"] = True
            else:
                raw_p = n.get("p")
                if raw_p is None or raw_p == "" or raw_p == []:
                    if "pc" not in cn:
                        raise ValueError(f"{loc}缺少简谱 p（或有效 pc / rest 标记）")
                    cn["p"] = []
                else:
                    if isinstance(raw_p, str):
                        s_p = raw_p.strip()
                        if s_p in ("0", "-"):
                            cn["rest"] = True
                            tokens = None
                        else:
                            tokens = [t.strip() for t in s_p.split("/") if t.strip()]
                    elif isinstance(raw_p, list):
                        tokens = [str(t).strip() for t in raw_p if str(t).strip()]
                        if tokens == ["0"]:
                            cn["rest"] = True
                            tokens = None
                    else:
                        raise ValueError(f"{loc}的简谱 p 格式无效")

                    if tokens is not None:
                        if not (1 <= len(tokens) <= 2) or any(not NOTE_TOKEN_RE.match(t) for t in tokens):
                            raise ValueError(
                                f"{loc}的简谱 p 非法（仅允许最多 2 个匹配 [#♯b♭]?[1-7] 的音符，或休止符 0）"
                            )
                        cn["p"] = tokens

            if not cn.get("rest"):
                if "harm" in n:
                    cn["harm"] = bool(n["harm"])
                if "dot" in n and n["dot"] is not None:
                    dot_s = str(n["dot"]).strip()
                    if dot_s not in VALID_DOTS:
                        raise ValueError(f"{loc}的八度点 dot 仅支持 u1/u2/d1 或空字符串")
                    if dot_s:
                        cn["dot"] = dot_s
                if "oct_shift" in n and n["oct_shift"] is not None:
                    os_val = n["oct_shift"]
                    if isinstance(os_val, list):
                        if not (1 <= len(os_val) <= 2) or any(
                            isinstance(v, bool) or not isinstance(v, int) or not (-2 <= v <= 2) for v in os_val
                        ):
                            raise ValueError(f"{loc}的 oct_shift 列表项必须为 -2~2 的整数")
                        cn["oct_shift"] = list(os_val)
                    elif not isinstance(os_val, bool) and isinstance(os_val, int) and (-2 <= os_val <= 2):
                        cn["oct_shift"] = os_val
                    else:
                        raise ValueError(f"{loc}的 oct_shift 必须为 -2~2 的整数或列表")
            clean_notes.append(cn)
        r["notes"] = clean_notes
        cleaned_rows.append(r)

    cleaned["rows"] = cleaned_rows
    return cleaned


def process_upload_to_html(
    file_bytes,
    filename,
    upload_dir,
    gen_dir,
    title="",
    subtitle="",
    tonic="C",
    bpm=60,
    pages_str="1",
    rotate=0,
    highlighter=False,
    template_kind="neon",
    spec_bytes=None,
    gemini_key="",
    gemini_model=DEFAULT_GEMINI_MODEL,
):
    """完整流水线：上传文件 -> 切排/SDF超清清洗/分音 -> 注入模板 -> 保存单文件 HTML。"""
    t0 = time.time()
    os.makedirs(upload_dir, exist_ok=True)
    os.makedirs(gen_dir, exist_ok=True)

    safe_name = sanitize_filename(filename)
    stem = os.path.splitext(safe_name)[0] or "score"
    user_title = (title or "").strip()[:80]
    user_subtitle = (subtitle or "").strip()
    tonic = (tonic or "C").strip() or "C"
    try:
        gp.tonic_pc(tonic)
    except Exception as exc:
        raise ValueError(f"不支持的调号：{tonic}") from exc

    try:
        bpm = max(30, min(200, int(bpm or 60)))
    except ValueError as exc:
        raise ValueError("BPM 必须为整数") from exc

    try:
        rotate = int(rotate or 0)
    except ValueError as exc:
        raise ValueError("旋转角度必须为 0/90/180/270") from exc
    if rotate not in (0, 90, 180, 270):
        raise ValueError("旋转角度仅支持 0、90、180、270")

    if template_kind not in ("neon", "agron"):
        raise ValueError("不支持的模板类型")

    job_id = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    job_dir = os.path.join(upload_dir, job_id)
    os.makedirs(job_dir, exist_ok=True)
    raw_path = os.path.join(job_dir, safe_name)
    with open(raw_path, "wb") as f:
        f.write(file_bytes)

    is_pdf = safe_name.lower().endswith(".pdf") or file_bytes.startswith(b"%PDF")
    total_pdf_pages = 1

    if spec_bytes:
        try:
            raw_spec = json.loads(spec_bytes.decode("utf-8"))
        except Exception as exc:
            raise ValueError("spec.json 格式无效，请检查 UTF-8 JSON 语法") from exc
        spec = sanitize_user_spec(raw_spec)
        spec["_dir"] = job_dir
        if is_pdf:
            total_pdf_pages, rendered = render_pdf_pages(file_bytes, pages_str)
            p1_path = os.path.join(job_dir, "page_1.png")
            rendered[0][1].save(p1_path)
            spec["photo"] = "page_1.png"
        else:
            spec["photo"] = os.path.basename(raw_path)

        spec_tonic = str(spec.get("tonic") or tonic).strip() or tonic
        try:
            gp.tonic_pc(spec_tonic)
        except Exception as exc:
            raise ValueError(f"spec.json 中的调号无效：{spec_tonic}") from exc
        tonic = spec_tonic
        spec["tonic"] = tonic

        final_title = (user_title or str(spec.get("title") or "").strip() or stem)[:80]
        final_subtitle = (
            user_subtitle
            or str(spec.get("subtitle") or "").strip()
            or f"1 = {tonic} · 2800px 无损超清谱"
        )
        spec["title"] = final_title
        spec["subtitle"] = final_subtitle
        try:
            ims = gp.row_images(spec)
            rows_meta, cells = gp.build_cells_and_rows(spec, ims)
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError("spec.json 参数无法构建谱面，请检查音符简谱与裁切框格式") from exc
        preview_b64 = ""
    else:
        if is_pdf:
            total_pdf_pages, page_imgs = render_pdf_pages(file_bytes, pages_str)
        else:
            try:
                im = ImageOps.exif_transpose(Image.open(io.BytesIO(file_bytes))).convert("RGB")
            except Exception as exc:
                raise ValueError("无法识别上传的图片文件，请确认格式为 JPG/PNG/WEBP 或 PDF") from exc
            page_imgs = [(1, im)]

        if rotate in (90, 180, 270):
            page_imgs = [(pno, im.rotate(-rotate, expand=True, fillcolor=(255, 255, 255))) for pno, im in page_imgs]

        spec_rows = []
        ims = []
        preview_items = []
        eff_key = (gemini_key or "").strip() or os.environ.get("GEMINI_API_KEY", "").strip()

        for pno, im in page_imgs:
            boxes = detect_score_rows(im)
            preview_items.append((pno, im, boxes))
            for box in boxes:
                crop = gp.crop_box(im, box)
                row_cfg = {"sat_thr": 0.14, "highlighter": bool(highlighter)}
                clean = gp.clean_row_sdf(crop, row_cfg, out_w=gp.ROW_W)
                notes = detect_row_notes(clean)
                if eff_key:
                    notes = enrich_notes_with_gemini(clean, notes, eff_key, model=gemini_model)
                ims.append(clean)
                spec_rows.append({"box": box, "bpm": bpm, "notes": notes})

        final_title = user_title or stem
        final_subtitle = user_subtitle or (
            f"1 = {tonic} · 共 {len(ims)} 排（PDF 第 {pages_str} 页 / 共 {total_pdf_pages} 页）· 2800px 无损超清谱"
            if is_pdf
            else f"1 = {tonic} · 共 {len(ims)} 排 · 2800px 无损超清谱"
        )
        spec = {
            "title": final_title,
            "subtitle": final_subtitle,
            "tonic": tonic,
            "rows": spec_rows,
        }
        rows_meta, cells = gp.build_cells_and_rows(spec, ims)
        preview_b64 = make_rows_preview(preview_items)

    html_content = render_html_from_template(template_kind, final_title, final_subtitle, tonic, ims, rows_meta, cells)

    out_name = sanitize_filename(f"古琴跟谱 · {final_title}_{job_id[-6:]}.html")
    out_path = os.path.join(gen_dir, out_name)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(html_content)

    spec_out_path = os.path.join(gen_dir, os.path.splitext(out_name)[0] + ".spec.json")
    spec_to_save = {k: v for k, v in spec.items() if not k.startswith("_")}
    with open(spec_out_path, "w", encoding="utf-8") as f:
        json.dump(spec_to_save, f, ensure_ascii=False, indent=2)

    elapsed = round(time.time() - t0, 2)
    return {
        "ok": True,
        "filename": out_name,
        "title": final_title,
        "subtitle": final_subtitle,
        "rows": len(ims),
        "notes": len(cells),
        "size_kb": round(os.path.getsize(out_path) / 1024, 1),
        "elapsed_sec": elapsed,
        "total_pdf_pages": total_pdf_pages,
        "template": template_kind,
        "preview_b64": preview_b64,
        "view_url": "/generated/" + urllib.parse.quote(out_name),
        "download_url": "/download/" + urllib.parse.quote(out_name),
    }
