package com.deepguqin.app.audio

import android.content.Context
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build

/**
 * Android 古琴无损拾音原生桥接参考实现（按需启用）。
 *
 * 默认阶段优先使用 Capacitor WebView 标准 getUserMedia 拾音。
 * 仅当真机验证发现国产 ROM WebView 强制开启通话级 AEC/NS/AGC 抹除古琴泛音与余音时，
 * 再将此类接入 app/android/ 并封装为 Capacitor @CapacitorPlugin，通过原生 AudioRecord
 * 使用 UNPROCESSED 音源采集原始 PCM 传给跟谱引擎。
 */
object GuqinRawAudioBridge {
    const val DEFAULT_SAMPLE_RATE = 48000
    const val FFT_WINDOW_SIZE = 4096

    /**
     * 优先读取设备硬件原生输出采样率（多数现代安卓设备为 48000Hz），
     * 避免硬编码 44100Hz 触发系统重采样或与 JS 端 AudioContext.sampleRate 不一致。
     */
    fun getPreferredSampleRate(context: Context): Int {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val nativeRate = am?.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull()
        return if (nativeRate != null && nativeRate > 0) nativeRate else DEFAULT_SAMPLE_RATE
    }

    fun getRecommendedAudioSource(): Int {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            MediaRecorder.AudioSource.UNPROCESSED
        } else {
            MediaRecorder.AudioSource.VOICE_RECOGNITION
        }
    }

    /**
     * 创建原始 PCM Float AudioRecord 实例（调用方需先确保已获 RECORD_AUDIO 权限）。
     */
    fun createGuqinAudioRecord(context: Context): Pair<AudioRecord, Int> {
        val sampleRate = getPreferredSampleRate(context)
        val minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_FLOAT
        ).coerceAtLeast(FFT_WINDOW_SIZE * 4)

        val record = AudioRecord(
            getRecommendedAudioSource(),
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_FLOAT,
            minBuf
        )
        return Pair(record, sampleRate)
    }
}
