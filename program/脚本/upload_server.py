#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""古琴跟谱 · 本地琴谱上传与模板 HTML 生成服务启动入口。

用法：
  # 仅本机访问（默认安全模式，监听 127.0.0.1）
  python program/脚本/upload_server.py

  # 开放局域网供手机测试（监听 0.0.0.0 + 自签名 HTTPS）
  python program/脚本/upload_server.py --lan
"""
import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from upload_tool.server import main

if __name__ == "__main__":
    main()
