# 琴韵古琴陪练 · 双端移动应用（Android / iOS）

本目录是仓库顶层的 **Capacitor 6** 双端容器工程，与 [`../program/`](../program/) 平级隔离：

- **单一事实来源（SSOT）**：跟谱页面本体、状态机与曲谱数据仍在 `program/` 中维护；本目录通过 `npm run sync:web` 将双端离线曲库外壳 [`shell/index.html`](shell/index.html) 与 [`../program/模板/页面变体-Gemini-4-Neon-对谱精简版.html`](../program/模板/页面变体-Gemini-4-Neon-对谱精简版.html) 单向同步至 `app/www/`，不在 Git 中重复保存第二份跟谱 HTML。
- **双端共用曲库与安全纯数据导入**：内置《青城山下白素贞》，支持导入由 `guqin_page.py` / `upload_tool` 生成的离线 `.html` 琴谱。导入器（[`shell/score-importer.js`](shell/score-importer.js)）**绝不执行导入文件中的第三方脚本**，仅做离线与格式白名单校验后提取纯 JSON（`IMGS` / `ROWS` / `CELLS`）持久化至 IndexedDB，交由应用内置可信播放器（`scores/player.html`）渲染。
- **Android 现阶段**：`app/android/` 已初始化，配齐麦克风双权限（`RECORD_AUDIO` + `MODIFY_AUDIO_SETTINGS`）、**不申请 `INTERNET` 权限 + 原生 `OfflineBridgeWebViewClient` 拦截一切外网请求**、禁止云备份（`allowBackup="false"`）、练琴防熄屏（`FLAG_KEEP_SCREEN_ON`）、媒体音量键绑定、免手势播放、禁 `file://` 访问、以及横竖屏旋转延迟 150ms 重绘领奏镜（`drawLens`）。
- **iOS 后期预留**：已内置 `@capacitor/ios`、`capacitor.config.json`（`contentInset: "never"`、`allowsLinkPreview: false`、`iosScheme: "capacitor"`）、自动化配置脚本 [`scripts/configure-ios.mjs`](scripts/configure-ios.mjs) 与 [`native-bridges/ios/GuqinAudioSessionPlugin.swift`](native-bridges/ios/GuqinAudioSessionPlugin.swift)，切到 macOS 后按下方 4 条命令即可生成并运行 Xcode 工程。

---

## 目录结构

```text
app/
├── package.json                  # Capacitor 6 双端依赖与常用脚本
├── capacitor.config.json         # Android + iOS 统一容器配置（零外链导航）
├── shell/
│   ├── index.html                # 双端通用离线曲库首页 + 可信播放器容器（含离线 CSP）
│   └── score-importer.js         # 离线边界校验与纯 JSON 曲谱数据提取器（零不可信脚本执行）
├── scripts/
│   ├── sync-web.mjs              # 同步外壳与青城单页至 app/www/ 并做离线硬校验
│   ├── test_app_sync.mjs         # 移动端配置、安全与权限约束自动化测试
│   ├── check-mobile-env.mjs      # 本机 Android / iOS 环境一键体检
│   └── configure-ios.mjs         # macOS 阶段自动补齐 Info.plist 麦克风权限
├── native-bridges/               # 按需启用的双端原生声学桥接参考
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
npm test                   # 运行移动端配置、离线与权限自动化校验
npm run start              # 本地浏览器预览同步后的曲库与跟谱页
```

---

## Android 开发、模拟器与真机调试（Windows）

### 1. 本机前置软件
1. 安装 **[Android Studio](https://developer.android.com/studio)**（自带 JDK 17/21）。
2. 打开 Android Studio → **SDK Manager**，勾选安装：
   - **Android SDK Platform 34**（对应 `android/variables.gradle` 的 `compileSdkVersion = 34`）
   - **Android SDK Build-Tools**
   - **Android SDK Platform-Tools**（提供 `adb`）
3. 配置环境变量 `ANDROID_HOME` 指向 SDK 目录（默认 `%LOCALAPPDATA%\Android\Sdk`），并将 `%ANDROID_HOME%\platform-tools` 加入 `PATH`。
4. 运行 `npm run env:check` 确认 Android 各项均为 `[OK]`。

### 2. 同步与运行
每次 `program/` 里的页面有更新后：

```bash
cd app
npm run android:sync       # 自动执行 sync:web + npx cap sync android
npm run android:open       # 在 Android Studio 中打开 app/android/
```

- **真机调试**：数据线连接安卓手机（开启开发者选项 + USB 调试），在 Android Studio 点击 **Run** 安装调试包，或在 `app/android/` 下运行 `./gradlew assembleDebug` 输出 APK。
- **AVD 模拟器调试（无真机也可测麦）**：
  1. 在 Android Studio 创建 **Pixel 8（API 34，全面屏手势导航）** 虚拟设备，确认开启 Windows 硬件加速（WHPX / AEHD）。
  2. 启动 AVD 后，打开右侧 `Extended Controls (...) → Microphone`，勾选 **Virtual microphone uses host audio input** 透传电脑麦克风。
  3. 如需无人值守反复回放录音测跟谱，可配合 Windows 虚拟声卡 [VB-Cable](https://vb-audio.com/Cable/) 将测试 WAV 路由至模拟器虚拟麦克风。
- **WebView 控制台调试**：连机或启动 AVD 后，在电脑 Chrome 访问 `chrome://inspect/#devices` 即可实时查看控制台与麦克风日志。

---

## iOS 开发与真机调试（后期 macOS）

iOS 编译与签名依赖 macOS + Xcode。在 Mac 上拉取本仓库后：

```bash
cd app
npm install
npm run ios:add            # 同步 Web 并生成 app/ios/ 原生工程
npm run ios:configure      # 自动写入 Info.plist 麦克风权限文案
npm run ios:open           # 打开 Xcode（app/ios/App/App.xcworkspace）
```

在 Xcode 中完成以下 2 项即可真机运行：
1. **Signing & Capabilities**：选定个人 Apple ID（免费 7 天真机自测）或 Apple Developer Team（$99/年，支持 TestFlight / App Store）。
2. **可选声学增强**：若真机测试发现 iOS 物理静音键导致点谱试听无声、外放音量偏小或泛音被系统滤波削弱，将 [`native-bridges/ios/GuqinAudioSessionPlugin.swift`](native-bridges/ios/GuqinAudioSessionPlugin.swift) 加入 App Target，并在 `AppDelegate.swift` 启动时调用 `configureMeasurementAudioSession()` 与 `setKeepScreenAwake(true)`。

以后每次更新 `program/` 网页后，在 Mac 上执行 `npm run ios:sync` 即可同步进 Xcode 工程。

---

## v0.1 必过验收清单（含 issue #32 遗留项 M-01~M-04）

| 编号 | 验收项目 | 操作与判定标准 |
|---|---|---|
| **A-01** | 离线加载与零报错 | 断网或开启飞行模式下打开《青城》，谱面 15 排 / 173 音完整显示，Logcat / Chrome Inspect 无 WebView console error |
| **A-02** | 本地导入闭环 | 点击「＋ 导入本地琴谱」选择任意 `guqin_page.py` 生成的 `.html`，重启 App 后仍在曲库列表、可正常打开与删除 |
| **A-03** | 麦克风双权限与听音 | 首次点「开始听音」弹出系统录音权限；拒绝时页面明确中文提示；允许后拨弦或对麦发声，电平条实时响应并推动光标；若国产安卓 WebView 强降噪削弱泛音，再启用 `GuqinRawAudioPlugin.kt` |
| **A-04** | 点谱试听与独立节拍器 | 点谱面音位可听清高/低音余音；开启节拍器声画同步，调速实时变拍，试听与余音期间不触发麦克风自激误跳 |
| **A-05** | 屏幕常亮与硬件音量 | 停留在跟谱页超过系统默认熄屏时间，屏幕保持常亮不锁屏；物理音量键调节媒体音量 |
| **M-01** | 「撮」识读复测（#32 遗留） | 手机竖屏 100% 下核对《青城》**排 3 音 8（`3/4`）、排 8 音 7（`5/5`）、排 12 音 6（`2/2`）**，确认黛蓝框辨识度 |
| **M-02** | 下一音预判（#32 遗留） | 排 3 / 8 / 12 连续推进 10 音，记录错认/跟丢/回头次数与领奏镜虚线下一音框使用率 |
| **M-03** | 高频控件效率（#32 遗留） | 依次完成开始听音、停听、上一音、重来、抽屉改速、沉浸模式进退与返回曲库，确认单步寻控顺手且无误触 |
| **M-04** | 安全区与横竖屏重绘（#32 遗留） | 切换全面屏手势与横竖屏旋转：顶栏不被挖孔遮挡、底栏不与手势条冲突、旋转后不丢当前音位且领奏镜自动清晰重绘 |
