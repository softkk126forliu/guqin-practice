# 琴韵古琴陪练 · 双端移动应用（Android / iOS）

本目录是仓库顶层的 **Capacitor 6** 双端容器工程，与 [`../program/`](../program/) 平级隔离：

- **单一事实来源（SSOT）**：跟谱页面本体、状态机与曲谱数据仍在 `program/` 中维护；本目录通过 `npm run sync:web` 将双端离线曲库外壳 [`shell/index.html`](shell/index.html) 与 [`../program/模板/页面变体-Gemini-4-Neon-对谱精简版.html`](../program/模板/页面变体-Gemini-4-Neon-对谱精简版.html) 单向同步至 `app/www/`，不在 Git 中重复保存第二份跟谱 HTML。
- **双端共用曲库与安全纯数据导入**：内置《青城山下白素贞》，支持导入由 `guqin_page.py` / `upload_tool` 生成的离线 `.html` 琴谱。导入器（[`shell/score-importer.js`](shell/score-importer.js)）**绝不执行导入文件中的第三方脚本**，仅做离线与格式白名单校验、单图体积/像素上限及所有排图总体积（16 MB）/总像素（80M）上限校验（并与 `ROWS[i].w/h` 交叉比对）后提取纯 JSON（`IMGS` / `ROWS` / `CELLS`）持久化至 IndexedDB，交由应用内置可信播放器（`scores/player.html`）渲染。
- **Android 现阶段**：`app/android/` 已初始化，配齐麦克风双权限（`RECORD_AUDIO` + `MODIFY_AUDIO_SETTINGS`）、**不申请 `INTERNET` 权限 + 原生 `OfflineBridgeWebViewClient` 拦截一切外网请求**、禁止云备份（`allowBackup="false"`）、进入跟谱页时开启屏幕常亮（回曲库或退后台自动关闭）、将切后台停麦放在 `onStop`（半透明系统权限弹窗仅触发 `onPause`，具体行为待真机冒烟确认）、媒体音量键绑定、免手势播放、禁 `file://` 访问、以及横竖屏旋转延迟 150ms 重绘领奏镜（`drawLens`）。
- **iOS 自动化配置（最低 iOS 14.3+）**：WKWebView 的 `getUserMedia` 要求 **iOS 14.3+**；运行 `npm run ios:configure` 会自动复制 [`native-bridges/ios/GuqinAudioSessionPlugin.swift`](native-bridges/ios/GuqinAudioSessionPlugin.swift) 并注册到 Xcode Target、写入 `NSMicrophoneUsageDescription`、将 Xcode 与 `Podfile` 部署目标提升至 **14.3**，并自动补丁 `AppDelegate.swift`（启用 `.playAndRecord + .measurement + .defaultToSpeaker` 及跟谱页作用域屏幕常亮桥接）。

---

## 目录结构

```text
app/
├── package.json                  # Capacitor 6 双端依赖与常用脚本（同时作为 Android 版本号来源）
├── capacitor.config.json         # Android + iOS 统一容器配置（零外链导航）
├── shell/
│   ├── index.html                # 双端通用离线曲库首页 + 可信播放器容器（含离线 CSP）
│   └── score-importer.js         # 离线边界校验与纯 JSON 曲谱数据提取器（零不可信脚本执行）
├── scripts/
│   ├── sync-web.mjs              # 同步外壳与青城单页至 app/www/ 并做离线硬校验
│   ├── test_app_sync.mjs         # 移动端配置、安全、iOS 自动化补丁与 CI 约束自动化测试
│   ├── check-mobile-env.mjs      # 本机 Android / iOS 环境一键体检
│   └── configure-ios.mjs         # 自动接入声学插件、提升部署目标至 14.3+ 并补丁 AppDelegate
├── native-bridges/               # 双端原生声学桥接
│   ├── README.md
│   ├── android/GuqinRawAudioPlugin.kt
│   └── ios/GuqinAudioSessionPlugin.swift
├── www/                          # WebView 资产目录（由 sync:web 生成，不入库）
└── android/                      # Capacitor Android 原生工程
```

---

## 常用命令（在 `app/` 目录下执行）

```bash
npm install                # 安装 Capacitor 依赖
npm run env:check          # 检查 Node / JDK / Android SDK / adb / Xcode
npm run sync:web           # 同步外壳 + 青城 Neon 对谱页 -> app/www/
npm run sync:web:check     # 校验 app/www/ 产物与源文件完全一致
npm test                   # 运行移动端配置、离线、iOS 补丁与工作流约束自动化校验
npm run start              # 本地浏览器预览同步后的曲库与跟谱页
```

---

## Android 开发、模拟器、真机调试与 Release 签名

### 1. 本机前置软件
1. 安装 **[Android Studio](https://developer.android.com/studio)**（自带 JDK 17/21）。
2. 打开 Android Studio → **SDK Manager**，勾选安装：
   - **Android SDK Platform 34**（对应 `android/variables.gradle` 的 `compileSdkVersion = 34`）
   - **Android SDK Build-Tools**
   - **Android SDK Platform-Tools**（提供 `adb`）
3. 配置环境变量 `ANDROID_HOME` 指向 SDK 目录（默认 `%LOCALAPPDATA%\Android\Sdk`），并将 `%ANDROID_HOME%\platform-tools` 加入 `PATH`。
4. 运行 `npm run env:check` 确认 Android 各项均为 `[OK]`。

### 2. 同步、构建与签名发布
每次 `program/` 里的页面有更新后：

```bash
cd app
npm run android:sync       # 自动执行 sync:web + npx cap sync android
npm run android:open       # 在 Android Studio 中打开 app/android/
```

- **版本号来源**：`android/app/build.gradle` 自动读取 `app/package.json` 的 `version` 作为 `versionName`，并按 `major * 10000 + minor * 100 + patch` 计算默认 `versionCode`（要求 `minor`、`patch <= 99`，亦可通过 `-PVERSION_CODE=...` 或环境变量 `ANDROID_VERSION_CODE` 覆盖）。
- **Release 签名与 CI 校验（密钥不入库）**：本地 Debug 构建无需密钥；需要构建签名 Release APK/AAB 时，设置以下 4 个环境变量后再执行 `./gradlew assembleRelease`：
  - `ANDROID_KEYSTORE_PATH`
  - `ANDROID_KEYSTORE_PASSWORD`
  - `ANDROID_KEY_ALIAS`
  - `ANDROID_KEY_PASSWORD`
  - 如需在 GitHub Actions 验证 Release 构建/签名链路，可在仓库 Secrets 中配置 `ANDROID_KEYSTORE_BASE64`（`.keystore` 的 base64）及上述密码/别名 Secret，然后手动触发 `Build Android Debug APK (DeepGuqin)` 并勾选 `build_release: true`。
- **真机与 AVD 调试**：数据线连接安卓手机（开启开发者选项 + USB 调试）即可 Run 或 `chrome://inspect/#devices` 调试；AVD 模拟器（Pixel 8 API 34）可在 `Extended Controls → Microphone` 勾选透传宿主机麦克风，或配合 [VB-Cable](https://vb-audio.com/Cable/) 回放测试 WAV。

---

## iOS 开发、模拟器局限与真机冒烟清单

- **系统最低要求**：**iOS 14.3+**（`WKWebView` 暴露 `navigator.mediaDevices.getUserMedia` 的最低系统版本；`configure-ios.mjs` 会自动将 Xcode 与 Podfile 设为此版本）。
- **Capacitor 版本锁定与升级须知**：`app/package.json` 已精确锁定 `@capacitor/ios` 版本（`6.2.4`），因为 `configure-ios.mjs` 依赖 Capacitor Xcode 模板中的节点 ID 与锚点进行幂等补丁；升级 Capacitor 后，必须重新执行 `npm run ios:add && npm run ios:configure` 及 `npm test` 验证模板兼容性。
- **CI 模拟器产物边界**：GitHub Actions 产出的 `deepguqin-ios-simulator-app.zip`（`App.app`）**仅用于验证 UI 布局、曲库管理与本地曲谱导入流程**；iOS Simulator 无法代表真机的麦克风拾音链路、物理静音开关行为、外放/听筒路由与硬件原生采样率（例如真机常见 48kHz，严禁硬编码 44100）。

在 macOS + Xcode 上本地生成并打开工程：

```bash
cd app
npm install
npm run ios:add            # 同步 Web 并生成 app/ios/ 原生工程
npm run ios:configure      # 自动复制声学插件、写入麦克风权限、设置 14.3+ 并补丁 AppDelegate
npm run ios:sync           # 更新 Pods 并同步最新 Web 资产
npm run ios:open           # 打开 Xcode（app/ios/App/App.xcworkspace）
```

在 Xcode **Signing & Capabilities** 选定个人 Apple ID（7 天真机自测）或 Apple Developer Team 即可部署真机。

### iOS 真机声学与跟谱冒烟清单（必须真机实测）

| 编号 | 真机冒烟项 | 操作与判定标准 |
|---|---|---|
| **I-01** | 首次录音授权不断流 | 进入《青城》首次点「开始听音」→ 允许麦克风权限 → 立即开始拾音，无需退出重点 |
| **I-02** | 静音键外放与路由 | 打开 iPhone 左侧物理静音开关，点谱试听与木鱼节拍器仍从底部外放清晰出声，不误走听筒 |
| **I-03** | 无损泛音与采样率对齐 | 对琴弹奏高音泛音与长余音，光标稳定跟随不提前切断；真机 48kHz 采样下音高识别不偏音 |
| **I-04** | 作用域常亮与切后台停麦 | 曲库页可按系统息屏；进入跟谱页保持常亮；切回桌面或锁屏时系统橙色录音指示点立即熄灭 |

---

## v0.1 Android 必过验收清单（含 issue #32 遗留项 M-01~M-04）

| 编号 | 验收项目 | 操作与判定标准 |
|---|---|---|
| **A-01** | 离线加载与零报错 | 断网或开启飞行模式下打开《青城》，谱面 15 排 / 173 音完整显示，Logcat / Chrome Inspect 无 WebView console error |
| **A-02** | 本地导入闭环 | 点击「＋ 导入本地琴谱」选择任意 `guqin_page.py` 生成的 `.html`，重启 App 后仍在曲库列表、可正常打开与删除 |
| **A-03** | 首次权限弹窗与听音（待真机验证） | 首次点「开始听音」弹出系统录音权限，**点击「允许」后无需二次点击即可正常拾音**（已通过 `onStop` 避免半透明弹窗误停，需真机实测确认）；拒绝时页面明确中文提示；真正切后台（Home/切应用）时自动释放麦克风；若国产安卓 WebView 强降噪削弱泛音，再启用 `GuqinRawAudioPlugin.kt` |
| **A-04** | 点谱试听与独立节拍器 | 点谱面音位可听清高/低音余音；开启节拍器声画同步，调速实时变拍，试听与余音期间不触发麦克风自激误跳 |
| **A-05** | 作用域屏幕常亮与硬件音量 | 停留在曲库页可按系统设定正常息屏；进入跟谱页保持常亮不锁屏；物理音量键调节媒体音量 |
| **M-01** | 「撮」识读复测（#32 遗留） | 手机竖屏 100% 下核对《青城》**排 3 音 8（`3/4`）、排 8 音 7（`5/5`）、排 12 音 6（`2/2`）**，确认黛蓝框辨识度 |
| **M-02** | 下一音预判（#32 遗留） | 排 3 / 8 / 12 连续推进 10 音，记录错认/跟丢/回头次数与领奏镜虚线下一音框使用率 |
| **M-03** | 高频控件效率（#32 遗留） | 依次完成开始听音、停听、上一音、重来、抽屉改速、沉浸模式进退与返回曲库，确认单步寻控顺手且无误触 |
| **M-04** | 安全区与横竖屏重绘（#32 遗留） | 切换全面屏手势与横竖屏旋转：顶栏不被挖孔遮挡、底栏不与手势条冲突、旋转后不丢当前音位且领奏镜自动清晰重绘 |
