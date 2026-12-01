# 本地琴谱上传与模板 HTML 生成台（upload_tool）

用于在本地浏览器或同 Wi-Fi 手机上传古琴谱（PDF / 图片 / Google Drive 公开链接），自动切排、调用 `guqin_page.py` 执行 2800px SDF 超清清洗，并按仓库模板生成独立单文件跟谱 HTML。

## 目录结构

```text
program/脚本/
├── upload_server.py            # 命令行启动入口
└── upload_tool/
    ├── pipeline.py             # PDF/图片解析、自动切排、SDF 清洗、Gemini 识音与模板注入
    ├── server.py               # HTTP/HTTPS 服务、安全校验与并发限流
    ├── static/index.html       # 极简上传主页（类 Google 风格）
    ├── test_upload_tool.py     # 单元测试
    └── requirements.txt        # Python 依赖清单
```

## 安装依赖

```bash
pip install -r program/脚本/upload_tool/requirements.txt
```

- `Pillow`、`numpy`、`scipy`：必需（图像处理与 2800px SDF 重建）
- `pymupdf`（`fitz`）：上传 PDF 琴谱时必需；未安装时仍可直接上传 JPG/PNG 图片
- `cryptography`：可选，用于自动生成本地自签名 HTTPS 证书（手机测试麦克风跟谱必需）

## 启动方式

### 1. 本机安全模式（默认，仅监听 `127.0.0.1`）

```bash
python program/脚本/upload_server.py
```

### 2. 手机局域网测试模式（显式启用 `--lan`）

```bash
python program/脚本/upload_server.py --lan
```

> **安全说明**：`--lan` 会绑定 `0.0.0.0` 且无鉴权，局域网内设备均可上传文件、触发处理和查看历史记录，请仅在可信个人内网使用。若处于离线内网导致自动探测 IP 失败，可通过 `--lan-ip 192.168.x.x` 手动指定。

### 常用参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--lan` | 关闭 | 显式开放局域网访问 |
| `--lan-ip` | 自动探测 | 手动指定局域网 IP |
| `--port` | `8765` | HTTP 端口 |
| `--https-port` | `8443` | HTTPS 端口（TLS >= 1.2） |
| `--no-https` | 关闭 | 仅启动 HTTP |
| `--max-mb` | `30` | 单次上传与 Google Drive 下载上限（MB） |
| `--max-workers` | `2` | 并发生成任务上限（超出返回 HTTP 429） |
| `--sample-pdf` | 自动尝试提取 | 手动指定「试一试」示例 PDF 路径 |
| `--gemini-model` | `gemini-2.0-flash` | 可选 Gemini 识音默认模型 |

## 运行测试

```bash
python -B -m unittest discover -s program/脚本/upload_tool -p "test_*.py" -v
```

所有上传文件、生成产物与自签名证书均保存在 `.gitignore` 已忽略的 `program/tmp/upload_studio/` 目录，不污染仓库。
