#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""古琴跟谱 · 本地 HTTP/HTTPS 上传与模板 HTML 生成服务。

默认仅监听 127.0.0.1（本机安全模式）；如需手机在局域网测试，请显式传入 --lan：
  python program/脚本/upload_server.py --lan
"""
import argparse
import datetime
import ipaddress
import json
import logging
import os
import re
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import pipeline as pl

logger = logging.getLogger("upload_tool.server")

STATIC_INDEX_PATH = os.path.join(pl.PACKAGE_DIR, "static", "index.html")
DEFAULT_DATA_DIR = os.path.join(pl.PROGRAM_DIR, "tmp", "upload_studio")


def is_loopback_address(addr):
    try:
        return ipaddress.ip_address(addr).is_loopback
    except ValueError:
        return addr in ("localhost", "127.0.0.1", "::1")


def get_lan_ip(override_ip=""):
    if override_ip:
        try:
            return str(ipaddress.ip_address(override_ip.strip()))
        except ValueError as exc:
            raise ValueError(f"--lan-ip 参数无效：{override_ip}") from exc
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError as exc:
        logger.debug("通过外网探测本机局域网 IP 失败（%s），尝试回退本机主机名解析", exc)
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except OSError as exc:
        logger.warning("无法自动获取局域网 IP（%s），已回退 127.0.0.1；离线内网可用 --lan-ip 手动指定", exc)
    return "127.0.0.1"


def ensure_self_signed_cert(cert_dir, bind_ips):
    """使用 cryptography 生成带 SAN 的自签名证书，并限制私钥文件权限。"""
    os.makedirs(cert_dir, exist_ok=True)
    cert_path = os.path.join(cert_dir, "server.crt")
    key_path = os.path.join(cert_dir, "server.key")
    meta_path = os.path.join(cert_dir, "cert_san.txt")
    san_sig = ",".join(sorted(set(bind_ips)))

    if os.path.isfile(cert_path) and os.path.isfile(key_path) and os.path.isfile(meta_path):
        with open(meta_path, encoding="utf-8") as f:
            if f.read().strip() == san_sig:
                return cert_path, key_path

    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
    except ImportError:
        logger.warning("未安装 cryptography，跳过 HTTPS 启动（pip install cryptography 可启用手机麦克风所需 HTTPS）")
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
    for ip_str in bind_ips:
        try:
            ip_obj = ipaddress.ip_address(ip_str)
            if str(ip_obj) != "127.0.0.1":
                san_list.append(x509.IPAddress(ip_obj))
        except ValueError:
            logger.warning("忽略无效的 SAN IP：%s", ip_str)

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
    try:
        os.chmod(key_path, 0o600)
    except OSError as exc:
        logger.debug("设置私钥权限 0600 失败（Windows 可忽略）：%s", exc)

    with open(cert_path, "wb") as f:
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(meta_path, "w", encoding="utf-8") as f:
        f.write(san_sig)
    return cert_path, key_path


def ensure_sample_pdf(sample_path, explicit_sample=""):
    """准备示例《春风》PDF：优先使用显式路径，其次尝试从本仓库历史提取，失败时记录明确日志。"""
    if explicit_sample:
        if os.path.isfile(explicit_sample):
            return explicit_sample
        logger.warning("指定的 --sample-pdf 文件不存在：%s", explicit_sample)
        return ""

    if os.path.isfile(sample_path) and os.path.getsize(sample_path) > 1024:
        return sample_path

    os.makedirs(os.path.dirname(sample_path), exist_ok=True)
    try:
        proc = subprocess.run(
            ["git", "-C", pl.REPO_DIR, "show", "0251cba~1:program/春风/春风.pdf"],
            capture_output=True,
            timeout=15,
        )
        if proc.returncode == 0 and proc.stdout.startswith(b"%PDF"):
            with open(sample_path, "wb") as f:
                f.write(proc.stdout)
            return sample_path
        err_hint = proc.stderr.decode("utf-8", errors="replace").strip() or f"exit={proc.returncode}"
        logger.warning(
            "未能从 Git 历史自动提取示例《春风》PDF（可能是浅克隆或历史变更：%s）；"
            "「试一试《春风》」按钮将自动隐藏，也可通过 --sample-pdf 指定本地样例。",
            err_hint,
        )
    except Exception as exc:
        logger.warning("提取示例《春风》PDF 失败（%s），可通过 --sample-pdf 指定本地样例。", exc)
    return ""


def parse_multipart(content_type, body):
    """零依赖 multipart/form-data 解析器（支持 UTF-8 文件名与二进制大文件）。"""
    m = re.search(r'boundary=(?:"([^"]+)"|([^\s;]+))', content_type or "")
    if not m:
        raise ValueError("请求缺少 multipart boundary")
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
            raw_fname = urllib.parse.unquote(m_fn_star.group(1)) if m_fn_star else m_fn.group(1)
            if raw_fname or val_bytes:
                files[name] = (pl.sanitize_filename(raw_fname), val_bytes)
        else:
            fields[name] = val_bytes.decode("utf-8", errors="replace")
    return fields, files


def list_generated_files(gen_dir):
    os.makedirs(gen_dir, exist_ok=True)
    items = []
    for name in os.listdir(gen_dir):
        if not name.endswith(".html"):
            continue
        p = os.path.join(gen_dir, name)
        if not os.path.isfile(p):
            continue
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


class AppConfig:
    def __init__(
        self,
        data_dir=DEFAULT_DATA_DIR,
        sample_pdf="",
        max_upload_bytes=pl.DEFAULT_MAX_UPLOAD_BYTES,
        max_workers=2,
        gemini_model=pl.DEFAULT_GEMINI_MODEL,
        lan_enabled=False,
        http_url="",
        https_url="",
        local_url="",
    ):
        self.data_dir = data_dir
        self.upload_dir = os.path.join(data_dir, "uploads")
        self.gen_dir = os.path.join(data_dir, "generated")
        self.cert_dir = os.path.join(data_dir, "certs")
        self.sample_pdf = sample_pdf
        self.max_upload_bytes = max_upload_bytes
        self.semaphore = threading.BoundedSemaphore(value=max(1, int(max_workers)))
        self.gemini_model = gemini_model
        self.lan_enabled = lan_enabled
        self.http_url = http_url
        self.https_url = https_url
        self.local_url = local_url


class UploadHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, server_address, handler_cls, app_config, is_https=False):
        self.app_config = app_config
        self.is_https = is_https
        super().__init__(server_address, handler_cls)


class UploadHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        logger.info("%s - %s", self.address_string(), fmt % args)

    @property
    def cfg(self):
        return self.server.app_config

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

    def _safe_gen_path(self, rel):
        fname = pl.sanitize_filename(rel)
        if not fname.lower().endswith(".html"):
            return None, None
        real_dir = os.path.realpath(self.cfg.gen_dir)
        target = os.path.realpath(os.path.join(real_dir, fname))
        if target == real_dir or os.path.commonpath([real_dir, target]) != real_dir:
            return None, None
        return fname, target

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path in ("/", "/index.html"):
            if not os.path.isfile(STATIC_INDEX_PATH):
                self.send_json({"ok": False, "error": "前端页面缺失"}, status=500)
                return
            with open(STATIC_INDEX_PATH, "rb") as f:
                self.send_bytes(f.read(), "text/html; charset=utf-8")
            return

        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return

        if path == "/api/info":
            self.send_json({
                "lan_enabled": self.cfg.lan_enabled,
                "http_url": self.cfg.http_url,
                "https_url": self.cfg.https_url,
                "local_url": self.cfg.local_url,
                "max_upload_mb": round(self.cfg.max_upload_bytes / (1024 * 1024), 1),
                "default_gemini_model": self.cfg.gemini_model,
                "has_sample": bool(self.cfg.sample_pdf and os.path.isfile(self.cfg.sample_pdf)),
                "files": list_generated_files(self.cfg.gen_dir),
            })
            return

        if path.startswith("/generated/") or path.startswith("/download/"):
            is_dl = path.startswith("/download/")
            rel = urllib.parse.unquote(path.split("/", 2)[2])
            fname, full = self._safe_gen_path(rel)
            if not full or not os.path.isfile(full):
                self.send_json({"ok": False, "error": "文件不存在"}, status=404)
                return
            with open(full, "rb") as f:
                raw = f.read()
            self.send_bytes(raw, "text/html; charset=utf-8", download_name=fname if is_dl else None)
            return

        self.send_json({"ok": False, "error": "Not Found"}, status=404)

    def _read_body_bounded(self):
        raw_clen = self.headers.get("Content-Length", "")
        if not raw_clen.isdigit():
            raise ValueError("缺少有效的 Content-Length 请求头")
        clen = int(raw_clen)
        if clen <= 0:
            raise ValueError("请求体为空")
        if clen > self.cfg.max_upload_bytes:
            return None  # 由调用方返回 413
        chunks = []
        remaining = clen
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        if remaining > 0:
            raise ValueError("请求体传输不完整")
        return b"".join(chunks)

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/api/generate":
            self.send_json({"ok": False, "error": "Not Found"}, status=404)
            return

        acquired = False
        try:
            # 在读取请求体、拆包及下载 Google Drive 之前即抢占并发许可，防止并发大请求打爆内存
            acquired = self.cfg.semaphore.acquire(timeout=0.5)
            if not acquired:
                self.send_json({"ok": False, "error": "当前正在处理其他琴谱，请稍候重试"}, status=429)
                return

            body = self._read_body_bounded()
            if body is None:
                self.send_json(
                    {"ok": False, "error": f"上传内容超过大小限制（最大 {self.cfg.max_upload_bytes // (1024 * 1024)} MB）"},
                    status=413,
                )
                return

            fields, files = parse_multipart(self.headers.get("Content-Type", ""), body)

            gemini_key = (fields.get("gemini_key") or "").strip()
            client_ip = self.client_address[0] if self.client_address else ""
            if gemini_key and (not self.server.is_https) and (not is_loopback_address(client_ip)):
                raise ValueError("为保护 API Key，局域网明文 HTTP 禁止提交 Gemini Key，请改用 HTTPS 或本机访问")

            use_sample = fields.get("use_sample") == "1"
            gdrive_url = (fields.get("gdrive_url") or "").strip()

            if use_sample:
                if not self.cfg.sample_pdf or not os.path.isfile(self.cfg.sample_pdf):
                    raise ValueError("当前未配置示例《春风》PDF，请直接上传本地琴谱文件")
                fname = "春风.pdf"
                with open(self.cfg.sample_pdf, "rb") as f:
                    file_bytes = f.read()
            elif "score" in files and files["score"][1]:
                fname, file_bytes = files["score"]
            elif gdrive_url:
                fname, file_bytes = pl.download_from_gdrive(gdrive_url, max_bytes=self.cfg.max_upload_bytes)
            else:
                raise ValueError("请上传琴谱文件，或提供 Google Drive 公开分享链接")

            spec_bytes = files["spec"][1] if ("spec" in files and files["spec"][1]) else None
            gemini_model = (fields.get("gemini_model") or "").strip() or self.cfg.gemini_model

            res = pl.process_upload_to_html(
                file_bytes=file_bytes,
                filename=fname,
                upload_dir=self.cfg.upload_dir,
                gen_dir=self.cfg.gen_dir,
                title=fields.get("title", ""),
                subtitle=fields.get("subtitle", ""),
                tonic=fields.get("tonic", "C"),
                bpm=fields.get("bpm", "60"),
                pages_str=fields.get("pages", "1"),
                rotate=fields.get("rotate", "0"),
                highlighter=fields.get("highlighter") == "1",
                template_kind=fields.get("template", "neon"),
                spec_bytes=spec_bytes,
                gemini_key=gemini_key,
                gemini_model=gemini_model,
            )
            self.send_json(res, status=200)
        except ValueError as exc:
            self.send_json({"ok": False, "error": str(exc)}, status=400)
        except Exception:
            logger.exception("生成跟谱页时发生服务端内部错误")
            self.send_json({"ok": False, "error": "服务处理失败，请查看服务端日志"}, status=500)
        finally:
            if acquired:
                self.cfg.semaphore.release()


def build_arg_parser():
    ap = argparse.ArgumentParser(description="古琴跟谱 · 本地琴谱上传与模板 HTML 生成服务")
    ap.add_argument("--host", default="", help="手动指定绑定地址（默认 127.0.0.1；传 --lan 时默认 0.0.0.0）")
    ap.add_argument("--lan", action="store_true", help="显式开放局域网访问（绑定 0.0.0.0，供手机同 Wi-Fi 测试）")
    ap.add_argument("--lan-ip", default="", help="手动指定局域网 IP（离线内网自动探测失败时使用）")
    ap.add_argument("--port", type=int, default=8765, help="HTTP 监听端口（默认 8765）")
    ap.add_argument("--https-port", type=int, default=8443, help="HTTPS 监听端口（默认 8443）")
    ap.add_argument("--no-https", action="store_true", help="禁用 HTTPS 服务")
    ap.add_argument("--max-mb", type=int, default=30, help="单次上传/下载大小上限 MB（默认 30）")
    ap.add_argument("--max-workers", type=int, default=2, help="并发生成任务上限（默认 2）")
    ap.add_argument("--sample-pdf", default="", help="指定「试一试」示例 PDF 路径")
    ap.add_argument("--gemini-model", default=pl.DEFAULT_GEMINI_MODEL, help="可选 Gemini 识音默认模型")
    return ap


def main(argv=None):
    logging.basicConfig(
        level=logging.INFO,
        format="[%(asctime)s] %(levelname)s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    args = build_arg_parser().parse_args(argv)

    lan_enabled = bool(args.lan) or (args.host in ("0.0.0.0", "::"))
    bind_host = args.host or ("0.0.0.0" if lan_enabled else "127.0.0.1")
    lan_ip = get_lan_ip(args.lan_ip) if lan_enabled else "127.0.0.1"

    data_dir = DEFAULT_DATA_DIR
    sample_default = os.path.join(data_dir, "samples", "春风.pdf")
    sample_pdf = ensure_sample_pdf(sample_default, explicit_sample=args.sample_pdf)

    local_url = f"http://127.0.0.1:{args.port}"
    http_url = f"http://{lan_ip}:{args.port}" if lan_enabled else local_url
    https_url = ""

    cfg = AppConfig(
        data_dir=data_dir,
        sample_pdf=sample_pdf,
        max_upload_bytes=max(1, args.max_mb) * 1024 * 1024,
        max_workers=max(1, args.max_workers),
        gemini_model=args.gemini_model,
        lan_enabled=lan_enabled,
        http_url=http_url,
        https_url="",
        local_url=local_url,
    )
    for d in (cfg.data_dir, cfg.upload_dir, cfg.gen_dir, cfg.cert_dir):
        os.makedirs(d, exist_ok=True)

    servers = []
    httpd = UploadHTTPServer((bind_host, args.port), UploadHandler, cfg, is_https=False)
    servers.append(("HTTP", httpd))

    if not args.no_https:
        san_ips = ["127.0.0.1"] + ([lan_ip] if lan_enabled and lan_ip != "127.0.0.1" else [])
        cert_path, key_path = ensure_self_signed_cert(cfg.cert_dir, san_ips)
        if cert_path and key_path:
            httpsd = UploadHTTPServer((bind_host, args.https_port), UploadHandler, cfg, is_https=True)
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
            httpsd.socket = ctx.wrap_socket(httpsd.socket, server_side=True)
            servers.append(("HTTPS", httpsd))
            https_url = f"https://{lan_ip}:{args.https_port}" if lan_enabled else f"https://127.0.0.1:{args.https_port}"
            cfg.https_url = https_url

    print("=" * 64)
    print("🎵 古琴跟谱 · 本地琴谱上传生成服务已启动")
    print(f"   监听地址:     {bind_host}")
    print(f"   本机浏览器:   {local_url}")
    if lan_enabled:
        print(f"   局域网 HTTP:  {http_url}")
        if https_url:
            print(f"   手机 HTTPS:   {https_url}")
        print("   ⚠️  [安全提示] 已启用 --lan，局域网内设备均可无鉴权上传、生成及访问历史文件，请仅在可信内网使用。")
    else:
        if https_url:
            print(f"   本机 HTTPS:   {https_url}")
        print("   ℹ️  当前仅监听本机 127.0.0.1；如需手机同 Wi-Fi 测试请加 --lan 参数重启。")
    print("=" * 64)
    sys.stdout.flush()

    for name, srv in servers:
        t = threading.Thread(target=srv.serve_forever, name=name, daemon=True)
        t.start()

    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        for _, srv in servers:
            srv.shutdown()


if __name__ == "__main__":
    main()
