#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""upload_tool 单元测试：覆盖纯函数、安全边界、模板锚点校验与 Gemini Schema 校验。"""
import io
import json
import os
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from PIL import Image

SCRIPTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from upload_tool import pipeline as pl
from upload_tool import server as srv


class FakeResponse:
    def __init__(self, payload, headers=None):
        self._buf = io.BytesIO(payload)
        self.headers = headers or {}

    def read(self, n=-1):
        return self._buf.read(n)


class TestSanitizeFilename(unittest.TestCase):
    def test_chinese_and_normal(self):
        self.assertEqual(pl.sanitize_filename("春风.pdf"), "春风.pdf")
        self.assertEqual(pl.sanitize_filename("青城山下白素贞.html"), "青城山下白素贞.html")

    def test_traversal_and_paths(self):
        self.assertEqual(pl.sanitize_filename("../../etc/passwd"), "passwd")
        self.assertEqual(pl.sanitize_filename(r"C:\Users\test\..\secret.pdf"), "secret.pdf")
        self.assertNotIn("..", pl.sanitize_filename("a..b..c.jpg"))

    def test_windows_reserved_names(self):
        self.assertEqual(pl.sanitize_filename("CON.pdf"), "_CON.pdf")
        self.assertEqual(pl.sanitize_filename("nul"), "_nul")
        self.assertEqual(pl.sanitize_filename("com1.html"), "_com1.html")
        # 多扩展名场景：首个 '.' 之前为保留名也必须拦截
        self.assertEqual(pl.sanitize_filename("CON.spec.json"), "_CON.spec.json")
        self.assertEqual(pl.sanitize_filename("NUL.a.pdf"), "_NUL.a.pdf")
        self.assertEqual(pl.sanitize_filename("prn.tar.gz"), "_prn.tar.gz")

    def test_empty_punctuation_and_control_chars(self):
        self.assertEqual(pl.sanitize_filename(""), "score")
        self.assertEqual(pl.sanitize_filename("   ...///   "), "score")
        self.assertEqual(pl.sanitize_filename("a\x00\x1fb.png"), "ab.png")

    def test_long_filename_truncated(self):
        long_name = "曲" * 150 + ".html"
        out = pl.sanitize_filename(long_name, max_stem_len=80)
        self.assertTrue(out.endswith(".html"))
        self.assertLessEqual(len(os.path.splitext(out)[0]), 80)


class TestParsePageSpec(unittest.TestCase):
    def test_basic_ranges(self):
        self.assertEqual(pl.parse_page_spec("1", 7), [0])
        self.assertEqual(pl.parse_page_spec("1-3", 7), [0, 1, 2])
        self.assertEqual(pl.parse_page_spec("1, 3，5", 7), [0, 2, 4])
        self.assertEqual(pl.parse_page_spec("all", 4), [0, 1, 2, 3])
        self.assertEqual(pl.parse_page_spec("全部", 3), [0, 1, 2])

    def test_out_of_bounds_falls_back_to_first(self):
        self.assertEqual(pl.parse_page_spec("99", 5), [0])
        self.assertEqual(pl.parse_page_spec("abc", 5), [0])

    def test_invalid_total_pages(self):
        with self.assertRaises(ValueError):
            pl.parse_page_spec("1", 0)


class TestExtractGDriveId(unittest.TestCase):
    def test_url_variants(self):
        fid = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345"
        self.assertEqual(pl.extract_gdrive_file_id(f"https://drive.google.com/file/d/{fid}/view?usp=sharing"), fid)
        self.assertEqual(pl.extract_gdrive_file_id(f"https://drive.google.com/open?id={fid}"), fid)
        self.assertEqual(pl.extract_gdrive_file_id(fid), fid)
        self.assertIsNone(pl.extract_gdrive_file_id("https://example.com/not-a-drive-link"))


class TestStreamSizeLimit(unittest.TestCase):
    def test_rejects_oversized_content_length(self):
        resp = FakeResponse(b"abc", headers={"Content-Length": "999999999"})
        with self.assertRaises(ValueError):
            pl._read_stream_limited(resp, max_bytes=1024)

    def test_rejects_oversized_stream(self):
        resp = FakeResponse(b"x" * 2048)
        with self.assertRaises(ValueError):
            pl._read_stream_limited(resp, max_bytes=1024, chunk_size=512)

    def test_accepts_within_limit(self):
        resp = FakeResponse(b"hello world", headers={"Content-Length": "11"})
        self.assertEqual(pl._read_stream_limited(resp, max_bytes=1024), b"hello world")


class TestParseMultipart(unittest.TestCase):
    def test_fields_and_utf8_filename(self):
        boundary = "----UnitTestBoundary"
        payload = b"%PDF-1.4 sample"
        body = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="title"\r\n\r\n'
            "春风\r\n"
            f"--{boundary}\r\n"
            "Content-Disposition: form-data; name=\"score\"; filename=\"../../CON.pdf\"; filename*=UTF-8''%E6%98%A5%E9%A3%8E.pdf\r\n"
            "Content-Type: application/pdf\r\n\r\n"
        ).encode("utf-8") + payload + f"\r\n--{boundary}--\r\n".encode("utf-8")

        fields, files = srv.parse_multipart(f"multipart/form-data; boundary={boundary}", body)
        self.assertEqual(fields["title"], "春风")
        self.assertEqual(files["score"][0], "春风.pdf")
        self.assertEqual(files["score"][1], payload)

    def test_missing_boundary_raises(self):
        with self.assertRaises(ValueError):
            srv.parse_multipart("application/json", b"{}")


class TestGeminiValidation(unittest.TestCase):
    def test_valid_schema(self):
        base = [{"x": 10, "w": 4, "d": 1, "p": ["1"]}, {"x": 20, "w": 4, "d": 1, "p": ["1"]}]
        parsed = [
            {"p": ["6"], "harm": True, "d": 0.5, "oct_shift": 0},
            {"p": ["0"], "harm": False, "d": 1, "oct_shift": None},
        ]
        out = pl.validate_gemini_notes(parsed, base)
        self.assertIsNotNone(out)
        self.assertEqual(out[0]["p"], ["6"])
        self.assertTrue(out[0]["harm"])
        self.assertEqual(out[0]["d"], 0.5)
        self.assertTrue(out[1]["rest"])
        self.assertNotIn("p", out[1])

    def test_invalid_schema_returns_none(self):
        base = [{"x": 10, "w": 4, "d": 1, "p": ["1"]}]
        self.assertIsNone(pl.validate_gemini_notes({"not": "a list"}, base))
        self.assertIsNone(pl.validate_gemini_notes([{"p": ["99"]}], base))


class TestTemplateAnchorsAndDefaults(unittest.TestCase):
    def test_missing_anchor_raises(self):
        im = Image.new("L", (200, 40), 255)
        rows = [{"w": 200, "h": 40, "bpm": 60, "count": 1}]
        cells = [{"r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 4, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": None}]
        with tempfile.NamedTemporaryFile("w", suffix=".html", encoding="utf-8", delete=False) as tf:
            tf.write("<html><body>broken template</body></html>")
            broken_path = tf.name
        try:
            with mock.patch.object(pl, "NEON_TEMPLATE_PATH", broken_path):
                with self.assertRaises(RuntimeError):
                    pl.render_html_from_template("neon", "测试", "副标题", "C", [im], rows, cells)
            with mock.patch.object(pl, "AGRON_TEMPLATE_PATH", broken_path):
                with self.assertRaises(RuntimeError):
                    pl.render_html_from_template("agron", "测试", "副标题", "C", [im], rows, cells)
        finally:
            os.remove(broken_path)

    def test_server_defaults_loopback_only(self):
        args = srv.build_arg_parser().parse_args([])
        self.assertFalse(args.lan)
        self.assertEqual(args.host, "")
        self.assertEqual(args.max_mb, 30)
        self.assertEqual(args.max_workers, 2)
        self.assertTrue(srv.UploadHTTPServer.daemon_threads)
        self.assertTrue(srv.is_loopback_address("127.0.0.1"))
        self.assertTrue(srv.is_loopback_address("::1"))
        self.assertFalse(srv.is_loopback_address("192.168.3.34"))


class TestSpecSecurityAndLogic(unittest.TestCase):
    def _valid_spec(self):
        return {
            "title": "曲谱内标题",
            "tonic": "bB",
            "rows": [{
                "photo": "../../secret.png",
                "box": [0.05, 0.1, 0.95, 0.4],
                "bpm": 60,
                "notes": [{"x": 10.0, "w": 4.0, "d": 1, "p": ["1"]}],
            }],
        }

    def test_rejects_row_image_and_strips_row_photo(self):
        bad = self._valid_spec()
        bad["rows"][0]["image"] = "C:/Windows/win.ini"
        with self.assertRaises(ValueError):
            pl.sanitize_user_spec(bad)

        ok = pl.sanitize_user_spec(self._valid_spec())
        self.assertNotIn("photo", ok["rows"][0])
        self.assertNotIn("image", ok["rows"][0])

    def test_rejects_oversized_row_w_and_bad_box(self):
        bad_w = self._valid_spec()
        bad_w["row_w"] = 999999
        with self.assertRaises(ValueError):
            pl.sanitize_user_spec(bad_w)

        bad_box = self._valid_spec()
        bad_box["rows"][0]["box"] = [0.8, 0.1, 0.2, 0.5]
        with self.assertRaises(ValueError):
            pl.sanitize_user_spec(bad_box)

    def test_rejects_xss_in_notes_p_and_normalizes_valid_p(self):
        # 恶意 HTML 标签混入 p 必须被拦截
        for bad_p in (
            ["<img src=x onerror=alert(1)>"],
            "1/<svg onload=alert(1)>",
            ["1", "2", "3"],
            ["8"],
            ["0", "1"],
        ):
            s = self._valid_spec()
            s["rows"][0]["notes"][0]["p"] = bad_p
            with self.assertRaises(ValueError, msg=f"应拒绝非法 p={bad_p!r}"):
                pl.sanitize_user_spec(s)

        # 非法 dot 也应拦截
        s_dot = self._valid_spec()
        s_dot["rows"][0]["notes"][0]["dot"] = "<script>1</script>"
        with self.assertRaises(ValueError):
            pl.sanitize_user_spec(s_dot)

        # 合法单音、双音撮与显式休止符应规范化通过
        s_ok = self._valid_spec()
        s_ok["rows"][0]["notes"] = [
            {"x": 10, "d": 1, "p": "6/3", "harm": True, "dot": "u1"},
            {"x": 20, "d": 0.5, "p": ["#4", "b7"]},
            {"x": 30, "d": 0.5, "p": "0"},
        ]
        cleaned = pl.sanitize_user_spec(s_ok)
        self.assertEqual(cleaned["rows"][0]["notes"][0]["p"], ["6", "3"])
        self.assertEqual(cleaned["rows"][0]["notes"][1]["p"], ["#4", "b7"])
        self.assertTrue(cleaned["rows"][0]["notes"][2]["rest"])
        self.assertNotIn("p", cleaned["rows"][0]["notes"][2])

    def test_spec_branch_title_and_tonic_validation(self):
        buf = io.BytesIO()
        Image.new("RGB", (400, 300), (255, 255, 255)).save(buf, format="PNG")
        img_bytes = buf.getvalue()

        with tempfile.TemporaryDirectory() as td:
            up_dir = os.path.join(td, "up")
            gen_dir = os.path.join(td, "gen")
            spec_bytes = json.dumps(self._valid_spec()).encode("utf-8")
            res = pl.process_upload_to_html(
                file_bytes=img_bytes,
                filename="upload.png",
                upload_dir=up_dir,
                gen_dir=gen_dir,
                title="",
                tonic="C",
                template_kind="agron",
                spec_bytes=spec_bytes,
            )
            # 表单留空时应采用 spec.json 中的 title 与 tonic（而不是死代码回退 stem）
            self.assertEqual(res["title"], "曲谱内标题")
            self.assertIn("1 = bB", res["subtitle"])

            # spec.json 中非法调号应抛出 ValueError（HTTP 400）而非 KeyError（HTTP 500）
            bad_tonic_spec = self._valid_spec()
            bad_tonic_spec["tonic"] = "Z_INVALID"
            with self.assertRaises(ValueError):
                pl.process_upload_to_html(
                    file_bytes=img_bytes,
                    filename="upload.png",
                    upload_dir=up_dir,
                    gen_dir=gen_dir,
                    spec_bytes=json.dumps(bad_tonic_spec).encode("utf-8"),
                )


class TestXSSAndServerGuards(unittest.TestCase):
    def test_agron_xss_and_script_json_escape(self):
        im = Image.new("L", (200, 40), 255)
        rows = [{"w": 200, "h": 40, "bpm": 60, "count": 1}]
        cells = [{
            "r": 0, "ni": 0, "p": ["1"], "pcs": [0], "x": 10, "w": 4, "d": 1,
            "rest": 0, "harm": 0, "dot": "</script><img src=x>", "oct_shift": None,
        }]
        out = pl.render_html_from_template(
            "agron",
            "<script>alert(1)</script>",
            "<b>sub</b>",
            "C",
            [im],
            rows,
            cells,
        )
        self.assertNotIn("<script>alert(1)</script>", out)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", out)
        self.assertIn("&lt;b&gt;sub&lt;/b&gt;", out)
        self.assertNotIn("</script><img src=x>", out)
        self.assertIn("&lt;/script&gt;&lt;img src=x&gt;", out)
        self.assertEqual(pl._safe_script_json("</script><!--"), r'"<\/script><\!--"')

    def test_safe_gen_path_only_allows_html(self):
        with tempfile.TemporaryDirectory() as td:
            cfg = srv.AppConfig(data_dir=td)
            os.makedirs(cfg.gen_dir, exist_ok=True)
            handler = srv.UploadHandler.__new__(srv.UploadHandler)
            handler.server = SimpleNamespace(app_config=cfg)

            self.assertEqual(handler._safe_gen_path("test.spec.json"), (None, None))
            self.assertEqual(handler._safe_gen_path("notes.txt"), (None, None))
            fname, target = handler._safe_gen_path("ok.html")
            self.assertEqual(fname, "ok.html")
            self.assertTrue(target.endswith("ok.html"))

    def test_read_body_bounded_rejects_truncated_stream(self):
        handler = srv.UploadHandler.__new__(srv.UploadHandler)
        handler.server = SimpleNamespace(app_config=srv.AppConfig(max_upload_bytes=1024))
        handler.headers = {"Content-Length": "100"}
        handler.rfile = io.BytesIO(b"short")
        with self.assertRaises(ValueError):
            handler._read_body_bounded()

    def test_pdf_max_pages_limit(self):
        if not pl.HAS_FITZ:
            self.skipTest("PyMuPDF not installed")
        import fitz
        doc = fitz.open()
        for _ in range(5):
            doc.new_page()
        pdf_bytes = doc.tobytes()
        doc.close()
        with self.assertRaises(ValueError):
            pl.render_pdf_pages(pdf_bytes, page_spec="all", max_pages=3)

    def test_render_html_defense_in_depth_escapes_cell_p(self):
        im = Image.new("L", (200, 40), 255)
        rows = [{"w": 200, "h": 40, "bpm": 60, "count": 1}]
        cells = [{
            "r": 0, "ni": 0, "p": ["<img src=x onerror=alert(1)>"], "pcs": [0],
            "x": 10, "w": 4, "d": 1, "rest": 0, "harm": 0, "dot": "", "oct_shift": None,
        }]
        for tpl in ("neon", "agron"):
            out = pl.render_html_from_template(tpl, "测试", "副标题", "C", [im], rows, cells)
            self.assertNotIn("<img src=x onerror=alert(1)>", out)
            self.assertIn("&lt;img src=x onerror=alert(1)&gt;", out)

    def test_semaphore_acquired_before_reading_body(self):
        cfg = srv.AppConfig(max_workers=1)
        # 预先占满唯一并发槽位
        self.assertTrue(cfg.semaphore.acquire(blocking=False))
        try:
            handler = srv.UploadHandler.__new__(srv.UploadHandler)
            handler.path = "/api/generate"
            handler.server = SimpleNamespace(app_config=cfg, is_https=False)
            sent = []
            handler.send_json = lambda obj, status=200: sent.append((status, obj))
            read_called = []
            handler._read_body_bounded = lambda: read_called.append(True)

            handler.do_POST()
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0][0], 429)
            self.assertEqual(read_called, [], "满载返回 429 前不应读取请求体")
        finally:
            cfg.semaphore.release()


if __name__ == "__main__":
    unittest.main()
