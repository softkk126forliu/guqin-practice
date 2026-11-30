#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""upload_tool 单元测试：覆盖纯函数、安全边界、模板锚点校验与 Gemini Schema 校验。"""
import io
import os
import sys
import tempfile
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
        self.assertTrue(srv.is_loopback_address("127.0.0.1"))
        self.assertTrue(srv.is_loopback_address("::1"))
        self.assertFalse(srv.is_loopback_address("192.168.3.34"))


if __name__ == "__main__":
    unittest.main()
