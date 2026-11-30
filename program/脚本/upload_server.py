#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""古琴跟谱 · 本地琴谱上传与模板 HTML 生成服务

功能：
1. 提供网页上传界面（支持本地上传 PDF / 图片、粘贴 Google Drive 公开分享链接、或一键加载《春风》示例）
2. 自动切分谱行、调用 guqin_page.py 执行 2800px SDF 超清清洗与去彩笔/水印、自动分音框位
3. 可选上传 spec.json（精标覆盖）或填入 GEMINI_API_KEY（AI 识别每音简谱）
4. 按仓库模板生成独立单文件 HTML（默认 Neon 对谱精简版，也支持 page.template.html）
5. 同时启动 HTTP（桌面直开）与自签名 HTTPS（手机同 Wi-Fi 打开可正常调用麦克风）

启动：
  python D:\\Works\\古琴陪练\\program\\脚本\\upload_server.py
"""
import argparse
import base64
import datetime
import html as html_mod
import io
import ipaddress
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.dont_write_bytecode = True

import numpy as np
from PIL import Image, ImageDraw, ImageOps
from scipy.ndimage import binary_closing, uniform_filter

try:
    import fitz  # PyMuPDF
    HAS_FITZ = True
except ImportError:
    HAS_FITZ = False

# 路径配置
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROGRAM_DIR = os.path.dirname(SCRIPT_DIR)
REPO_DIR = os.path.dirname(PROGRAM_DIR)
SKILL_SCRIPTS_DIR = os.path.join(PROGRAM_DIR, ".agents", "skills", "guqin-score-page", "scripts")
NEON_TEMPLATE_PATH = os.path.join(PROGRAM_DIR, "模板", "页面变体-Gemini-4-Neon-对谱精简版.html")
AGRON_TEMPLATE_PATH = os.path.join(PROGRAM_DIR, ".agents", "skills", "guqin-score-page", "templates", "page.template.html")

if SKILL_SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SKILL_SCRIPTS_DIR)
import guqin_page as gp

DATA_DIR = os.path.join(PROGRAM_DIR, "tmp", "upload_studio")
UPLOAD_DIR = os.path.join(DATA_DIR, "uploads")
GEN_DIR = os.path.join(DATA_DIR, "generated")
CERT_DIR = os.path.join(DATA_DIR, "certs")
SAMPLE_PDF = os.path.join(DATA_DIR, "samples", "春风.pdf")


def ensure_dirs():
    for d in (DATA_DIR, UPLOAD_DIR, GEN_DIR, CERT_DIR, os.path.dirname(SAMPLE_PDF)):
        os.makedirs(d, exist_ok=True)


def ensure_sample_pdf():
    """若内置《春风》测试 PDF 尚未就绪，自动从本仓库历史提交提取。"""
    if os.path.exists(SAMPLE_PDF) and os.path.getsize(SAMPLE_PDF) > 1024:
        return
    try:
        proc = subprocess.run(
            ["git", "-C", REPO_DIR, "show", "0251cba~1:program/春风/春风.pdf"],
            capture_output=True,
            timeout=15,
        )
        if proc.returncode == 0 and proc.stdout.startswith(b"%PDF"):
            with open(SAMPLE_PDF, "wb") as f:
                f.write(proc.stdout)
    except Exception:
        pass


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def ensure_self_signed_cert(lan_ip):
    """使用 cryptography 生成带 SAN 的自签名证书，供手机 HTTPS 访问麦克风。"""
    cert_path = os.path.join(CERT_DIR, "server.crt")
    key_path = os.path.join(CERT_DIR, "server.key")
    meta_path = os.path.join(CERT_DIR, "cert_ip.txt")
    if (
        os.path.exists(cert_path)
        and os.path.exists(key_path)
        and os.path.exists(meta_path)
        and open(meta_path, encoding="utf-8").read().strip() == lan_ip
    ):
        return cert_path, key_path

    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
    except ImportError:
        return None, None

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, "Guqin Practice Local HTTPS"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "DeepGuqin Local Dev"),
    ])
    san_list = [
        x509.DNSName("localhost"),
        x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
    ]
    try:
        ip_obj = ipaddress.ip_address(lan_ip)
        if str(ip_obj) != "127.0.0.1":
            san_list.append(x509.IPAddress(ip_obj))
    except ValueError:
        pass

    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName(san_list), critical=False)
        .sign(key, hashes.SHA256())
    )

    with open(key_path, "wb") as f:
        f.write(
            key.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.TraditionalOpenSSL,
                encryption_algorithm=serialization.NoEncryption(),
            )
        )
    with open(cert_path, "wb") as f:
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(meta_path, "w", encoding="utf-8") as f:
        f.write(lan_ip)
    return cert_path, key_path


def sanitize_filename(name):
    name = os.path.basename(name or "score")
    name = re.sub(r'[\\/:*?"<>|]+', "_", name).strip(" .")
    return name or "score"


def parse_page_spec(spec_str, total_pages):
    """解析页码配置：'1' / '1-2' / '1,3' / 'all' -> 0-based 页码列表。"""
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
                for p in range(int(a), int(b) + 1):
                    if 1 <= p <= total_pages and (p - 1) not in pages:
                        pages.append(p - 1)
        elif part.isdigit():
            p = int(part)
            if 1 <= p <= total_pages and (p - 1) not in pages:
                pages.append(p - 1)
    return pages or [0]


def render_pdf_pages(pdf_bytes, page_spec="1", target_w=2400):
    if not HAS_FITZ:
        raise RuntimeError("当前 Python 环境缺少 PyMuPDF (fitz)，无法解析 PDF")
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    total = len(doc)
    indices = parse_page_spec(page_spec, total)
    images = []
    for pi in indices:
        page = doc[pi]
        scale = min(3.5, max(1.0, float(target_w) / max(1.0, page.rect.width)))
        pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
        im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        images.append((pi + 1, im))
    doc.close()
    return total, images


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

    # 若相邻极窄段距离很近（如简谱和减字谱间偶发略大于 1.55%），做二次配对合并
    merged = []
    i = 0
    while i < len(segs):
        y0, y1 = segs[i]
        bh = y1 - y0
        if i + 1 < len(segs):
            ny0, ny1 = segs[i + 1]
            gap = ny0 - y1
            nbh = ny1 - ny0
            # 如果两段都偏矮且间距 < 2.2% 页高、合并后高度合理（5%~13.5% 页高），则合并为同一排
            if bh < H * 0.055 and nbh < H * 0.060 and gap < H * 0.022 and (ny1 - y0) < H * 0.135:
                merged.append((y0, ny1))
                i += 2
                continue
        merged.append((y0, y1))
        i += 1

    boxes = []
    for y0, y1 in merged:
        bh = y1 - y0
        # 剔除过矮的单行标题/页码/注释
        if bh < H * 0.052:
            continue
        # 若某段特别高（> 13.5% 页高），检查上半部是否有明显空白带（标题/速度文字粘连），裁掉稀疏顶部
        if bh > H * 0.135:
            sub = row_ink[y0:y1]
            # 找上半 45% 区域内连续 >= 0.8% 页高的零/极低墨迹带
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
                bh = y1 - y0

        col_sum = inner[y0:y1].sum(axis=0)
        xs = np.where(col_sum > 2)[0]
        if len(xs) < 12:
            continue
        span = (float(np.percentile(xs, 98)) - float(np.percentile(xs, 2))) / max(1, (x_r - x_l))
        # 过滤只占页面局部宽度的曲名/作曲者/脚注
        if span < 0.42:
            continue

        pad_y = int(H * 0.008)
        bx0 = max(0.008, (x_l + int(xs.min())) / W - 0.015)
        bx1 = min(0.992, (x_l + int(xs.max())) / W + 0.015)
        by0 = max(0.0, (y0 - pad_y) / H)
        by1 = min(1.0, (y1 + pad_y) / H)
        boxes.append([round(bx0, 4), round(by0, 4), round(bx1, 4), round(by1, 4)])

    # 兜底：若页面极特殊未检出任何排，按均分 5 排切分避免失败
    if not boxes:
        for k in range(5):
            by0 = round(0.12 + k * 0.165, 4)
            by1 = round(min(0.98, by0 + 0.155), 4)
            boxes.append([0.03, by0, 0.97, by1])
    return boxes


def detect_row_notes(clean_im, default_bpm=60):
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
            # 过滤极窄小节线与行首孤立拍号（无下层减字谱且偏左偏窄）
            if w_pct < 1.05:
                continue
            if x_pct < 3.5 and lo_ink < ch * 0.25 and w_pct < 2.2:
                continue
            if lo_ink > ch * 0.30 or (w_pct >= 1.8 and up_ink > ch * 0.55):
                # 适当微扩左右 0.25% 让方框包住笔画边缘
                nx = max(0.0, round(x_pct - 0.25, 2))
                nw = min(100.0 - nx, round(max(2.6, w_pct + 0.50), 2))
                notes.append({
                    "x": nx,
                    "w": nw,
                    "d": 1,
                    "p": ["1"],
                })

    if not notes:
        # 兜底均分 8 音，确保模板合法
        for k in range(8):
            notes.append({"x": round(8.0 + k * 10.5, 2), "w": 4.2, "d": 1, "p": ["1"]})
    return notes


def enrich_notes_with_gemini(clean_im, notes, api_key, model="gemini-2.0-flash"):
    """可选：若提供了 GEMINI_API_KEY，调用多模态模型识别该排简谱数字、泛音与时值，回填到已检测音位。"""
    if not api_key or not notes:
        return notes
    try:
        rgb = clean_im.convert("RGB")
        rgb.thumbnail((1600, 1600))
        buf = io.BytesIO()
        rgb.save(buf, format="JPEG", quality=88)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        prompt = (
            f"这是一排古琴简谱+减字谱图片，图中大约有 {len(notes)} 个主要音位（从左到右）。"
            "请按从左到右顺序识别每一个音符，严格输出 JSON 数组，每项包含："
            '{"p":["数字1-7，双音撮写2个数字，休止符写0"], "harm":是否泛音布尔值(简谱上方有小圆圈°), "d":拍数(四分=1,八分=0.5,十六分=0.25,二分=2,附点四分=1.5), "oct_shift":八度偏移(-1/0/1或null)}。'
            "只输出合法 JSON 数组，不要额外解释。"
        )
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={urllib.parse.quote(api_key)}"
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
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            txt = data["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(txt)
            if isinstance(parsed, list) and parsed:
                out = []
                for idx, n in enumerate(notes):
                    nn = dict(n)
                    if idx < len(parsed) and isinstance(parsed[idx], dict):
                        ai = parsed[idx]
                        p = ai.get("p")
                        if isinstance(p, list) and p:
                            p_clean = [str(x).strip() for x in p if re.search(r"[0-7]", str(x))]
                            if p_clean == ["0"]:
                                nn["rest"] = True
                                nn.pop("p", None)
                            elif p_clean:
                                nn["p"] = p_clean
                        if ai.get("harm"):
                            nn["harm"] = True
                        if isinstance(ai.get("d"), (int, float)) and ai["d"] > 0:
                            nn["d"] = float(ai["d"])
                        if ai.get("oct_shift") in (-1, 0, 1):
                            nn["oct_shift"] = ai["oct_shift"]
                    out.append(nn)
                return out
    except Exception:
        pass
    return notes


def render_html_from_template(template_kind, title, subtitle, tonic, ims, rows_meta, cells):
    """按仓库模板注入数据，生成独立单文件 HTML。"""
    nm = gp.note_names_for_tonic(tonic)
    imgs_json = json.dumps([gp.b64_lossless_png(im) for im in ims])
    rows_json = json.dumps(rows_meta, ensure_ascii=False)
    cells_json = json.dumps(cells, ensure_ascii=False)
    nm_json = json.dumps(nm, ensure_ascii=False)

    if template_kind == "agron" and os.path.exists(AGRON_TEMPLATE_PATH):
        tpl = open(AGRON_TEMPLATE_PATH, encoding="utf-8").read()
        rep = {
            "@@TITLE@@": title,
            "@@SUBTITLE@@": subtitle,
            "@@IMGS@@": imgs_json,
            "@@ROWS@@": rows_json,
            "@@CELLS@@": cells_json,
            "@@NM@@": nm_json,
        }
        for k, v in rep.items():
            tpl = tpl.replace(k, v)
        return tpl

    # 默认：Neon 对谱精简版（移动端原生 App 架构基线）
    tpl = open(NEON_TEMPLATE_PATH, encoding="utf-8").read()
    esc_title = html_mod.escape(title)
    esc_sub = html_mod.escape(subtitle)
    short_meta = f"1 = {tonic} · {len(ims)} 排 · {len(cells)} 音"

    tpl = re.sub(r"<title>.*?</title>", lambda _: f"<title>古琴跟谱 · {esc_title}（对谱精简版）</title>", tpl, count=1, flags=re.S)
    tpl = re.sub(r'(<h2 class="brand-title">).*?(</h2>)', lambda m: f"{m.group(1)}{esc_title}{m.group(2)}", tpl, count=1, flags=re.S)
    tpl = re.sub(r'(<span class="brand-meta">).*?(</span>)', lambda m: f"{m.group(1)}{html_mod.escape(short_meta)}{m.group(2)}", tpl, count=1, flags=re.S)
    tpl = re.sub(
        r'(<div class="sheet-head">\s*<h1>).*?(</h1>\s*<p>).*?(</p>)',
        lambda m: f"{m.group(1)}{esc_title}{m.group(2)}{esc_sub}{m.group(3)}",
        tpl,
        count=1,
        flags=re.S,
    )
    tpl = re.sub(r"const IMGS = \[[\s\S]*?\];", lambda _: f"const IMGS = {imgs_json};", tpl, count=1)
    tpl = re.sub(r"const ROWS = \[[\s\S]*?\];", lambda _: f"const ROWS = {rows_json};", tpl, count=1)
    tpl = re.sub(r"const CELLS = \[[\s\S]*?\];", lambda _: f"const CELLS = {cells_json};", tpl, count=1)
    tpl = re.sub(r"const NM = \[[\s\S]*?\];", lambda _: f"const NM = {nm_json};", tpl, count=1)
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


def download_from_gdrive(url):
    """下载 Google Drive 公开分享文件（支持大文件二次确认页）。"""
    fid = extract_gdrive_file_id(url)
    if not fid:
        raise ValueError("未能从链接中解析出 Google Drive 文件 ID，请确认链接格式正确")

    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
    opener.addheaders = [("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")]
    base_url = f"https://drive.google.com/uc?export=download&id={fid}"

    def read_resp(req_url):
        with opener.open(req_url, timeout=45) as resp:
            ctype = resp.headers.get("Content-Type", "")
            cdisp = resp.headers.get("Content-Disposition", "")
            data = resp.read()
            return data, ctype, cdisp

    data, ctype, cdisp = read_resp(base_url)
    # Google Drive 大文件会先返回 HTML 确认页
    if "text/html" in ctype.lower() and len(data) < 200_000:
        html_txt = data.decode("utf-8", errors="ignore")
        m_confirm = re.search(r'name="confirm"\s+value="([^"]+)"', html_txt)
        m_uuid = re.search(r'name="uuid"\s+value="([^"]+)"', html_txt)
        if m_confirm or "download-form" in html_txt:
            qs = {"id": fid, "export": "download", "confirm": m_confirm.group(1) if m_confirm else "t"}
            if m_uuid:
                qs["uuid"] = m_uuid.group(1)
            dl_url = "https://drive.usercontent.google.com/download?" + urllib.parse.urlencode(qs)
            data, ctype, cdisp = read_resp(dl_url)

    if "text/html" in ctype.lower() and not data.startswith(b"%PDF"):
        raise RuntimeError(
            "Google Drive 返回了网页而非文件（可能是该文件未开启「知道链接的任何人均可查看」权限，或需要登录）。"
            "请先在浏览器下载到本地后再直接拖拽上传。"
        )

    fname = "gdrive_score"
    m_fn = re.search(r"filename\*=UTF-8''([^;\r\n]+)", cdisp, flags=re.I)
    if m_fn:
        fname = urllib.parse.unquote(m_fn.group(1))
    else:
        m_fn2 = re.search(r'filename="?([^";\r\n]+)"?', cdisp, flags=re.I)
        if m_fn2:
            fname = m_fn2.group(1)

    if "." not in fname:
        if data.startswith(b"%PDF"):
            fname += ".pdf"
        elif data.startswith(b"\x89PNG"):
            fname += ".png"
        else:
            fname += ".jpg"
    return sanitize_filename(fname), data


def process_upload_to_html(
    file_bytes,
    filename,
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
):
    """完整流水线：上传文件 -> 切排/SDF超清清洗/分音 -> 注入模板 -> 保存单文件 HTML。"""
    t0 = time.time()
    ensure_dirs()
    stem = os.path.splitext(sanitize_filename(filename))[0]
    title = (title or "").strip() or stem
    tonic = (tonic or "C").strip() or "C"
    bpm = max(30, min(200, int(bpm or 60)))
    rotate = int(rotate or 0)

    # 保存原始上传文件到临时目录
    job_id = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    job_dir = os.path.join(UPLOAD_DIR, job_id)
    os.makedirs(job_dir, exist_ok=True)
    raw_path = os.path.join(job_dir, sanitize_filename(filename))
    with open(raw_path, "wb") as f:
        f.write(file_bytes)

    is_pdf = filename.lower().endswith(".pdf") or file_bytes.startswith(b"%PDF")
    total_pdf_pages = 1

    # 模式 A：如果用户同时上传了 spec.json，优先用 spec 精确配置构建
    if spec_bytes:
        spec = json.loads(spec_bytes.decode("utf-8"))
        spec["_dir"] = job_dir
        if is_pdf:
            total_pdf_pages, rendered = render_pdf_pages(file_bytes, pages_str)
            p1_path = os.path.join(job_dir, "page_1.png")
            rendered[0][1].save(p1_path)
            spec["photo"] = "page_1.png"
        else:
            spec["photo"] = os.path.basename(raw_path)
        title = title or spec.get("title", stem)
        subtitle = (subtitle or "").strip() or spec.get("subtitle") or f"1 = {tonic} · 2800px 无损超清谱"
        tonic = spec.get("tonic", tonic)
        ims = gp.row_images(spec)
        rows_meta, cells = gp.build_cells_and_rows(spec, ims)
        preview_b64 = ""
    else:
        # 模式 B：纯琴谱 PDF / 图片自动切排 + 2800px SDF 超清 + 自动分音
        if is_pdf:
            total_pdf_pages, page_imgs = render_pdf_pages(file_bytes, pages_str)
        else:
            im = ImageOps.exif_transpose(Image.open(io.BytesIO(file_bytes))).convert("RGB")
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
                notes = detect_row_notes(clean, default_bpm=bpm)
                if eff_key:
                    notes = enrich_notes_with_gemini(clean, notes, eff_key)
                ims.append(clean)
                spec_rows.append({"box": box, "bpm": bpm, "notes": notes})

        spec = {
            "title": title,
            "subtitle": (subtitle or "").strip()
            or (
                f"1 = {tonic} · 共 {len(ims)} 排（PDF 第 {pages_str} 页 / 共 {total_pdf_pages} 页）· 2800px 无损超清谱"
                if is_pdf
                else f"1 = {tonic} · 共 {len(ims)} 排 · 2800px 无损超清谱"
            ),
            "tonic": tonic,
            "rows": spec_rows,
        }
        subtitle = spec["subtitle"]
        rows_meta, cells = gp.build_cells_and_rows(spec, ims)
        preview_b64 = make_rows_preview(preview_items)

    html_content = render_html_from_template(template_kind, title, subtitle, tonic, ims, rows_meta, cells)

    out_name = sanitize_filename(f"古琴跟谱 · {title}_{job_id[-6:]}.html")
    out_path = os.path.join(GEN_DIR, out_name)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(html_content)

    # 同步写一份生成的 spec.json 供后续精调
    spec_out_path = os.path.join(GEN_DIR, out_name[:-5] + ".spec.json")
    spec_to_save = {k: v for k, v in spec.items() if not k.startswith("_")}
    with open(spec_out_path, "w", encoding="utf-8") as f:
        json.dump(spec_to_save, f, ensure_ascii=False, indent=2)

    elapsed = round(time.time() - t0, 2)
    return {
        "ok": True,
        "filename": out_name,
        "title": title,
        "subtitle": subtitle,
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


def list_generated_files():
    ensure_dirs()
    items = []
    for name in os.listdir(GEN_DIR):
        if not name.endswith(".html"):
            continue
        p = os.path.join(GEN_DIR, name)
        st = os.stat(p)
        items.append({
            "filename": name,
            "size_kb": round(st.st_size / 1024, 1),
            "mtime": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(st.st_mtime)),
            "ts": st.st_mtime,
            "view_url": "/generated/" + urllib.parse.quote(name),
            "download_url": "/download/" + urllib.parse.quote(name),
        })
    items.sort(key=lambda x: x["ts"], reverse=True)
    return items


def parse_multipart(content_type, body):
    """零依赖 multipart/form-data 解析器（支持 UTF-8 文件名与二进制大文件）。"""
    m = re.search(r'boundary=(?:"([^"]+)"|([^\s;]+))', content_type or "")
    if not m:
        raise ValueError("缺少 multipart boundary")
    boundary = (m.group(1) or m.group(2)).encode("latin1")
    delim = b"--" + boundary
    fields = {}
    files = {}

    parts = body.split(delim)
    for part in parts[1:]:
        if part.startswith(b"--"):
            break
        if part.startswith(b"\r\n"):
            part = part[2:]
        if part.endswith(b"\r\n"):
            part = part[:-2]
        sep = part.find(b"\r\n\r\n")
        if sep < 0:
            continue
        hdr_bytes = part[:sep].decode("utf-8", errors="replace")
        val_bytes = part[sep + 4:]
        cd = ""
        for line in hdr_bytes.split("\r\n"):
            if line.lower().startswith("content-disposition:"):
                cd = line
                break
        m_name = re.search(r'name="([^"]+)"', cd)
        if not m_name:
            continue
        name = m_name.group(1)
        m_fn_star = re.search(r"filename\*=UTF-8''([^;\r\n]+)", cd, flags=re.I)
        m_fn = re.search(r'filename="([^"]*)"', cd)
        if m_fn_star or m_fn:
            fname = urllib.parse.unquote(m_fn_star.group(1)) if m_fn_star else m_fn.group(1)
            if fname or val_bytes:
                files[name] = (fname, val_bytes)
        else:
            fields[name] = val_bytes.decode("utf-8", errors="replace")
    return fields, files


UPLOAD_PAGE_HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>琴韵 · 古琴跟谱</title>
<style>
:root {
  --bg: #ffffff;
  --ink: #202124;
  --muted: #5f6368;
  --border: #dfe1e5;
  --btn-bg: #f8f9fa;
  --accent: #24497f;
  --err: #c5221f;
  --ok: #137333;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  background: var(--bg);
  color: var(--ink);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
}
body.dragging .search-bar {
  border-color: var(--accent);
  box-shadow: 0 2px 12px rgba(36, 73, 127, 0.25);
  background: #f8fbff;
}

/* 顶部极简导航（类 Google 右上角） */
.topnav {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 18px;
  padding: 14px 22px;
  font-size: 13px;
}
.topnav button {
  background: none;
  border: none;
  color: var(--ink);
  font: inherit;
  cursor: pointer;
  padding: 4px 2px;
}
.topnav button:hover { text-decoration: underline; }

/* 中央主舞台 */
main {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0 18px 9vh;
}
.logo {
  margin: 0 0 26px;
  font: 600 54px/1.1 "Songti SC", "STSong", "Noto Serif SC", "SimSun", serif;
  letter-spacing: 0.14em;
  color: var(--ink);
  user-select: none;
  text-align: center;
}
.logo span {
  display: block;
  margin-top: 8px;
  font: 400 13px/1 system-ui, sans-serif;
  letter-spacing: 0.28em;
  color: var(--muted);
}

form#uploadForm {
  width: 100%;
  max-width: 584px;
  display: flex;
  flex-direction: column;
  align-items: center;
}

/* Google 搜索框风格药丸上传栏 */
.search-bar {
  width: 100%;
  min-height: 48px;
  border: 1px solid var(--border);
  border-radius: 24px;
  background: #fff;
  display: flex;
  align-items: center;
  padding: 4px 12px 4px 14px;
  gap: 10px;
  transition: box-shadow 0.15s, border-color 0.15s, background 0.15s;
}
.search-bar:hover,
.search-bar:focus-within {
  box-shadow: 0 1px 6px rgba(32, 33, 36, 0.24);
  border-color: rgba(223, 225, 229, 0);
}
.icon-btn {
  width: 34px;
  height: 34px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex: none;
  padding: 0;
}
.icon-btn:hover { background: #f1f3f4; color: var(--ink); }
.bar-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  font-size: 15px;
  color: var(--ink);
  background: transparent;
  padding: 8px 0;
}
.bar-input::placeholder { color: #9aa0a6; }
.file-chip {
  display: none;
  align-items: center;
  gap: 6px;
  background: #e8f0fe;
  color: #174ea6;
  border-radius: 999px;
  padding: 4px 10px 4px 12px;
  font-size: 13px;
  font-weight: 500;
  max-width: 100%;
}
.file-chip.show { display: inline-flex; }
.file-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}
.file-chip button {
  border: none;
  background: none;
  color: inherit;
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  padding: 0 2px;
}

/* 两个经典居中按钮 */
.btn-row {
  margin-top: 26px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 12px;
}
.g-btn {
  background: var(--btn-bg);
  border: 1px solid var(--btn-bg);
  border-radius: 6px;
  color: #3c4043;
  font-size: 14px;
  height: 38px;
  padding: 0 18px;
  cursor: pointer;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.g-btn:hover {
  border-color: #dadce0;
  box-shadow: 0 1px 1px rgba(0, 0, 0, 0.08);
  color: var(--ink);
}
.g-btn.pri {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.g-btn.pri:hover { opacity: 0.92; color: #fff; }
.g-btn:disabled { opacity: 0.55; cursor: wait; }

.status {
  margin-top: 18px;
  font-size: 13px;
  color: var(--muted);
  text-align: center;
  min-height: 20px;
}
.status.err { color: var(--err); }
.status.ok { color: var(--ok); }

/* 折叠选项面板 */
.panel {
  display: none;
  width: 100%;
  max-width: 584px;
  margin-top: 18px;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: #fafafa;
}
.panel.show { display: block; }
.opt-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px 12px;
}
.opt-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.opt-grid input, .opt-grid select {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid #dadce0;
  border-radius: 6px;
  background: #fff;
  color: var(--ink);
  font-size: 13px;
}
.opt-check {
  margin-top: 10px;
  font-size: 12.5px;
  color: var(--muted);
  display: flex;
  align-items: center;
  gap: 6px;
}

/* 结果卡（生成后出现） */
.result {
  display: none;
  width: 100%;
  max-width: 584px;
  margin-top: 18px;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: #fff;
  box-shadow: 0 1px 4px rgba(32, 33, 36, 0.08);
}
.result.show { display: block; }
.result-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.result-title { font-size: 15px; font-weight: 600; }
.result-meta { font-size: 12.5px; color: var(--muted); margin-top: 2px; }
.result-actions { display: flex; gap: 8px; }
.phone-line {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid #f1f3f4;
  font-size: 12.5px;
  color: var(--muted);
  word-break: break-all;
}
.phone-line a { color: var(--accent); text-decoration: none; }
.phone-line a:hover { text-decoration: underline; }
.preview-details { margin-top: 10px; font-size: 12.5px; color: var(--muted); }
.preview-details summary { cursor: pointer; }
.preview-details img {
  width: 100%;
  border-radius: 8px;
  border: 1px solid var(--border);
  margin-top: 8px;
}

/* 最近生成列表 */
.hist-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid #eceef0;
  font-size: 13px;
}
.hist-item:last-child { border-bottom: none; }
.hist-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}
.hist-name small { display: block; color: var(--muted); font-size: 11.5px; }
.hist-links { display: flex; gap: 10px; flex: none; }
.hist-links a { color: var(--accent); text-decoration: none; font-size: 13px; }
.hist-links a:hover { text-decoration: underline; }

/* 底部极简页脚（类 Google 底栏） */
footer {
  background: #f2f2f2;
  color: #70757a;
  font-size: 12.5px;
  padding: 12px 22px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 18px;
}
footer a, footer button {
  color: #70757a;
  background: none;
  border: none;
  font: inherit;
  text-decoration: none;
  cursor: pointer;
  padding: 0;
}
footer a:hover, footer button:hover { text-decoration: underline; }

@media (max-width: 520px) {
  .logo { font-size: 42px; margin-bottom: 20px; }
  .search-bar { padding: 4px 10px; }
  .bar-input { font-size: 14px; }
  .file-chip span { max-width: 150px; }
}
</style>
</head>
<body>
<nav class="topnav">
  <button type="button" id="toggleHistBtn">最近生成</button>
  <button type="button" id="toggleOptBtn">选项</button>
</nav>

<main>
  <h1 class="logo">琴 韵<span>古琴跟谱生成</span></h1>

  <form id="uploadForm">
    <div class="search-bar" id="searchBar">
      <button type="button" class="icon-btn" id="pickBtn" title="选择本地琴谱（PDF / 图片）" aria-label="选择琴谱文件">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
      </button>
      <input id="scoreFile" name="score" type="file" accept=".pdf,image/*" hidden>
      <div class="file-chip" id="fileChip">
        <span id="fileName"></span>
        <button type="button" id="clearFileBtn" title="清除文件">×</button>
      </div>
      <input id="gdriveUrl" name="gdrive_url" class="bar-input" type="text" placeholder="选择/拖入琴谱（PDF 或图片），或粘贴 Google Drive 链接" autocomplete="off">
    </div>

    <div class="btn-row">
      <button type="submit" class="g-btn pri" id="submitBtn">生成跟谱页</button>
      <button type="button" class="g-btn" id="sampleBtn">试一试《春风》</button>
    </div>

    <div class="status" id="statusMsg"></div>

    <div class="panel" id="optPanel">
      <div class="opt-grid">
        <label>曲名（留空取文件名）
          <input name="title" id="titleInput" type="text" placeholder="如：春风">
        </label>
        <label>调号
          <select name="tonic" id="tonicSelect">
            <option value="C">1 = C（正调）</option>
            <option value="bB">1 = ♭B（春风）</option>
            <option value="F">1 = F</option>
            <option value="G">1 = G</option>
            <option value="D">1 = D</option>
            <option value="A">1 = A</option>
            <option value="bE">1 = ♭E</option>
          </select>
        </label>
        <label>PDF 页码
          <input name="pages" id="pagesInput" type="text" value="1" placeholder="1 / 1-2 / all">
        </label>
        <label>速度 BPM
          <input name="bpm" id="bpmInput" type="number" value="60" min="30" max="200">
        </label>
        <label>模板
          <select name="template" id="tplSelect">
            <option value="neon" selected>Neon 对谱精简版</option>
            <option value="agron">Agron 标准模板</option>
          </select>
        </label>
        <label>旋转矫正
          <select name="rotate">
            <option value="0" selected>0°</option>
            <option value="90">90°</option>
            <option value="180">180°</option>
            <option value="270">270°</option>
          </select>
        </label>
        <label>精标 spec.json（可选）
          <input name="spec" type="file" accept=".json">
        </label>
        <label>Gemini Key（可选识音）
          <input name="gemini_key" type="password" placeholder="留空本地离线生成">
        </label>
      </div>
      <label class="opt-check">
        <input type="checkbox" name="highlighter" value="1"> 谱面含黄绿荧光笔（增强滤除）
      </label>
    </div>
  </form>

  <section class="result" id="resultBox">
    <div class="result-head">
      <div>
        <div class="result-title" id="resTitle"></div>
        <div class="result-meta" id="resMeta"></div>
      </div>
      <div class="result-actions">
        <a id="openBtn" class="g-btn pri" href="#" target="_blank">打开</a>
        <a id="dlBtn" class="g-btn" href="#">下载</a>
      </div>
    </div>
    <div class="phone-line" id="phoneLinks"></div>
    <details class="preview-details" id="previewWrap">
      <summary>查看切排红框预览</summary>
      <img id="previewImg" alt="切排预览">
    </details>
  </section>

  <section class="panel" id="histPanel">
    <div id="histList" style="color:var(--muted);font-size:13px">暂无记录</div>
  </section>
</main>

<footer>
  <div id="footerLeft">本地服务运行中</div>
  <div id="footerRight">支持 PDF / JPG / PNG / Google Drive</div>
</footer>

<script>
const $ = s => document.querySelector(s);
let serverInfo = {};

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

async function loadInfo() {
  const r = await fetch("/api/info");
  serverInfo = await r.json();
  if (!serverInfo.has_sample) $("#sampleBtn").style.display = "none";

  const files = serverInfo.files || [];
  $("#toggleHistBtn").textContent = files.length ? `最近生成 (${files.length})` : "最近生成";
  renderHistory(files);

  if (serverInfo.https_url) {
    $("#footerLeft").innerHTML = `手机访问（含麦克风）：<a href="${escapeHtml(serverInfo.https_url)}">${escapeHtml(serverInfo.https_url)}</a>`;
  } else if (serverInfo.http_url) {
    $("#footerLeft").innerHTML = `局域网：<a href="${escapeHtml(serverInfo.http_url)}">${escapeHtml(serverInfo.http_url)}</a>`;
  }
}

function renderHistory(files) {
  const box = $("#histList");
  if (!files.length) {
    box.textContent = "还没有生成记录";
    return;
  }
  box.innerHTML = files.map(f => `
    <div class="hist-item">
      <div class="hist-name" title="${escapeHtml(f.filename)}">
        ${escapeHtml(f.filename)}
        <small>${f.size_kb} KB · ${f.mtime}</small>
      </div>
      <div class="hist-links">
        <a href="${f.view_url}" target="_blank">打开</a>
        <a href="${f.download_url}">下载</a>
      </div>
    </div>`).join("");
}

const fileInput = $("#scoreFile");
const urlInput = $("#gdriveUrl");
const chip = $("#fileChip");

$("#pickBtn").onclick = () => fileInput.click();
$("#clearFileBtn").onclick = () => {
  fileInput.value = "";
  updateFileUI();
};
fileInput.onchange = updateFileUI;

function updateFileUI() {
  const f = fileInput.files[0];
  if (f) {
    $("#fileName").textContent = f.name;
    chip.classList.add("show");
    urlInput.value = "";
    urlInput.placeholder = "已选本地文件，点下方「生成跟谱页」";
  } else {
    chip.classList.remove("show");
    urlInput.placeholder = "选择/拖入琴谱（PDF 或图片），或粘贴 Google Drive 链接";
  }
}

// 全页拖拽上传
let dragDepth = 0;
window.addEventListener("dragenter", e => { e.preventDefault(); dragDepth++; document.body.classList.add("dragging"); });
window.addEventListener("dragover", e => { e.preventDefault(); });
window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
window.addEventListener("drop", e => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  if (e.dataTransfer.files && e.dataTransfer.files.length) {
    fileInput.files = e.dataTransfer.files;
    updateFileUI();
  }
});

$("#toggleOptBtn").onclick = () => {
  $("#histPanel").classList.remove("show");
  $("#optPanel").classList.toggle("show");
};
$("#toggleHistBtn").onclick = () => {
  $("#optPanel").classList.remove("show");
  $("#histPanel").classList.toggle("show");
};

async function submitGeneration(useSample = false) {
  const st = $("#statusMsg");
  const btn = $("#submitBtn");
  const sbtn = $("#sampleBtn");
  const fd = new FormData($("#uploadForm"));
  if (useSample) {
    fd.set("use_sample", "1");
    if (!$("#titleInput").value.trim()) fd.set("title", "春风（第一页）");
    fd.set("tonic", "bB");
  } else {
    const hasFile = fileInput.files && fileInput.files.length > 0;
    const hasUrl = urlInput.value.trim().length > 0;
    if (!hasFile && !hasUrl) {
      fileInput.click();
      return;
    }
  }

  btn.disabled = true;
  sbtn.disabled = true;
  st.className = "status";
  st.textContent = "正在生成超清跟谱页…";

  try {
    const resp = await fetch("/api/generate", { method: "POST", body: fd });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "生成失败");

    st.className = "status ok";
    st.textContent = `已完成（${data.rows} 排 · ${data.notes} 音 · ${data.size_kb} KB · ${data.elapsed_sec}s）`;

    $("#resTitle").textContent = data.title;
    $("#resMeta").textContent = `${data.rows} 排 · ${data.notes} 音 · ${data.size_kb} KB`;
    $("#openBtn").href = data.view_url;
    $("#dlBtn").href = data.download_url;

    const mobileUrl = (serverInfo.https_url || serverInfo.http_url) + data.view_url;
    $("#phoneLinks").innerHTML = `手机打开：<a href="${escapeHtml(mobileUrl)}" target="_blank">${escapeHtml(mobileUrl)}</a>`;

    if (data.preview_b64) {
      $("#previewImg").src = "data:image/jpeg;base64," + data.preview_b64;
      $("#previewWrap").style.display = "block";
    } else {
      $("#previewWrap").style.display = "none";
    }
    $("#resultBox").classList.add("show");
    $("#optPanel").classList.remove("show");
    $("#histPanel").classList.remove("show");
    loadInfo();
  } catch (err) {
    st.className = "status err";
    st.textContent = err.message;
  } finally {
    btn.disabled = false;
    sbtn.disabled = false;
  }
}

$("#uploadForm").onsubmit = e => { e.preventDefault(); submitGeneration(false); };
$("#sampleBtn").onclick = () => submitGeneration(true);

loadInfo();
</script>
</body>
</html>
"""


class UploadHandler(BaseHTTPRequestHandler):
    server_info = {}

    def log_message(self, fmt, *args):
        sys.stdout.write("[%s] %s - %s\n" % (time.strftime("%H:%M:%S"), self.address_string(), fmt % args))
        sys.stdout.flush()

    def send_json(self, obj, status=200):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def send_bytes(self, raw, ctype, status=200, download_name=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        if download_name:
            quoted = urllib.parse.quote(download_name)
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quoted}")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path in ("/", "/index.html"):
            self.send_bytes(UPLOAD_PAGE_HTML.encode("utf-8"), "text/html; charset=utf-8")
            return

        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return

        if path == "/api/info":
            info = dict(self.server_info)
            info["has_sample"] = os.path.exists(SAMPLE_PDF)
            info["files"] = list_generated_files()
            self.send_json(info)
            return

        if path.startswith("/generated/") or path.startswith("/download/"):
            is_dl = path.startswith("/download/")
            rel = urllib.parse.unquote(path.split("/", 2)[2])
            fname = os.path.basename(rel)
            full = os.path.join(GEN_DIR, fname)
            if not os.path.isfile(full):
                self.send_json({"ok": False, "error": "文件不存在"}, status=404)
                return
            with open(full, "rb") as f:
                raw = f.read()
            self.send_bytes(raw, "text/html; charset=utf-8", download_name=fname if is_dl else None)
            return

        self.send_json({"ok": False, "error": "Not Found"}, status=404)

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/api/generate":
            self.send_json({"ok": False, "error": "Not Found"}, status=404)
            return

        try:
            clen = int(self.headers.get("Content-Length", "0"))
            if clen <= 0 or clen > 80 * 1024 * 1024:
                raise ValueError("请求体大小异常（限制 80MB 以内）")
            body = self.rfile.read(clen)
            fields, files = parse_multipart(self.headers.get("Content-Type", ""), body)

            use_sample = fields.get("use_sample") == "1"
            gdrive_url = (fields.get("gdrive_url") or "").strip()

            if use_sample:
                if not os.path.exists(SAMPLE_PDF):
                    raise FileNotFoundError("内置《春风》示例 PDF 不存在")
                fname = "春风.pdf"
                with open(SAMPLE_PDF, "rb") as f:
                    file_bytes = f.read()
            elif "score" in files and files["score"][1]:
                fname, file_bytes = files["score"]
            elif gdrive_url:
                fname, file_bytes = download_from_gdrive(gdrive_url)
            else:
                raise ValueError("请上传琴谱文件，或提供 Google Drive 分享链接")

            spec_bytes = files["spec"][1] if ("spec" in files and files["spec"][1]) else None

            res = process_upload_to_html(
                file_bytes=file_bytes,
                filename=fname,
                title=fields.get("title", ""),
                subtitle=fields.get("subtitle", ""),
                tonic=fields.get("tonic", "C"),
                bpm=fields.get("bpm", "60"),
                pages_str=fields.get("pages", "1"),
                rotate=fields.get("rotate", "0"),
                highlighter=fields.get("highlighter") == "1",
                template_kind=fields.get("template", "neon"),
                spec_bytes=spec_bytes,
                gemini_key=fields.get("gemini_key", ""),
            )
            self.send_json(res, status=200)
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, status=400)


def main():
    ap = argparse.ArgumentParser(description="古琴跟谱 · 本地琴谱上传生成服务")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--https-port", type=int, default=8443)
    ap.add_argument("--no-https", action="store_true")
    args = ap.parse_args()

    ensure_dirs()
    ensure_sample_pdf()
    lan_ip = get_lan_ip()
    http_url = f"http://{lan_ip}:{args.port}"
    https_url = ""

    servers = []
    httpd = ThreadingHTTPServer((args.host, args.port), UploadHandler)
    servers.append(("HTTP", httpd))

    if not args.no_https:
        cert_path, key_path = ensure_self_signed_cert(lan_ip)
        if cert_path and key_path:
            httpsd = ThreadingHTTPServer((args.host, args.https_port), UploadHandler)
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
            httpsd.socket = ctx.wrap_socket(httpsd.socket, server_side=True)
            servers.append(("HTTPS", httpsd))
            https_url = f"https://{lan_ip}:{args.https_port}"

    UploadHandler.server_info = {
        "lan_ip": lan_ip,
        "http_url": http_url,
        "https_url": https_url,
        "local_url": f"http://127.0.0.1:{args.port}",
    }

    print("=" * 64)
    print("🎵 古琴跟谱 · 本地琴谱上传生成服务已启动")
    print(f"   电脑浏览器打开: http://127.0.0.1:{args.port}")
    print(f"   局域网 HTTP:    {http_url}")
    if https_url:
        print(f"   手机 HTTPS(麦): {https_url}")
    print("=" * 64)
    sys.stdout.flush()

    threads = []
    for name, srv in servers:
        t = threading.Thread(target=srv.serve_forever, name=name, daemon=True)
        t.start()
        threads.append(t)

    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        for _, srv in servers:
            srv.shutdown()


if __name__ == "__main__":
    main()
