import Foundation
import AVFoundation
import UIKit

/// iOS / iPadOS 古琴无损拾音与练琴会话配置（后期在 macOS + Xcode 阶段接入 AppDelegate）。
///
/// 作用：
/// 1. 启用 `.measurement` 测量模式，关闭系统语音通话级 AEC/AGC/NS 滤波，保护古琴泛音与长余音。
/// 2. 指定 `.playAndRecord` + `.defaultToSpeaker`，解决 iOS 静音开关导致点谱试听无声或误走听筒的问题。
/// 3. 不强制覆写硬件原生采样率（常见 48kHz），返回实测 `session.sampleRate` 供 JS 端对齐。
@objc(GuqinAudioSessionPlugin)
public class GuqinAudioSessionPlugin: NSObject {

    /// 配置古琴测量拾音会话，成功返回实际采样率（Hz），失败返回 0。
    @objc public static func configureMeasurementAudioSession() -> Double {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .measurement,
                options: [.defaultToSpeaker, .allowBluetoothA2DP, .mixWithOthers]
            )
            // 低延迟缓冲（约 5.8ms），保留硬件原生采样率避免重采样失真
            try session.setPreferredIOBufferDuration(0.0058)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            return session.sampleRate
        } catch {
            print("[DeepGuqin iOS] AVAudioSession .measurement 配置失败: \(error)")
            return 0
        }
    }

    /// 练琴期间保持屏幕常亮（双手在琴上时防止自动熄屏）。
    @objc public static func setKeepScreenAwake(_ enabled: Bool) {
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = enabled
        }
    }
}
