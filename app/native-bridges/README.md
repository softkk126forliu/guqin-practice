# 双端原生音频桥接（按需启用）

本目录存放 Android 与 iOS 的原生声学桥接参考实现，用于解决手机系统级语音降噪（AEC / NS / AGC）对古琴泛音、长余音与走手音的破坏。

## 启用策略（先简后繁）

1. **第一阶段（当前默认）**：直接使用 WebView 标准 `navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })`，与 `program/` 网页版保持 100% 一致的零桥接代码路径。
2. **第二阶段（真机实测触发）**：
   - **Android**：若在部分国产机型上发现 WebView 忽略 `noiseSuppression: false`、导致泛音/余音被削掉，再将 [`android/GuqinRawAudioPlugin.kt`](android/GuqinRawAudioPlugin.kt) 迁入 `app/android/` 并封装为 Capacitor `@CapacitorPlugin` 推送 PCM 帧。
   - **iOS**：真机测试若遇到静音键导致点谱试听无声、外放走听筒声音过小、或系统语音滤波抹除泛音，在 Xcode 工程的 `AppDelegate.swift` 中调用 [`ios/GuqinAudioSessionPlugin.swift`](ios/GuqinAudioSessionPlugin.swift) 配置 `.playAndRecord` + `.measurement` + `.defaultToSpeaker`。

## 声学硬约束

- **禁止硬编码 44100 Hz**：手机硬件与 WebView `AudioContext` 实际采样率常为 `48000 Hz`（见仓库 `文档/项目现状与交接索引.md` 第 4.3 节）。原生桥接层必须读取设备原生采样率并透传给 JS 层，防止 YIN 音高计算偏移。
