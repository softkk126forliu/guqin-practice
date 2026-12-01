package com.deepguqin.app;

import android.content.res.Configuration;
import android.media.AudioManager;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final long RELAYOUT_DELAY_MS = 150L;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 练琴时双手在琴上，保持屏幕常亮避免中途熄屏
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // 物理音量键始终控制媒体音量（点谱试听与木鱼节拍器）
        setVolumeControlStream(AudioManager.STREAM_MUSIC);

        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            WebSettings settings = webView.getSettings();
            // 允许跟谱页音频上下文与点谱试听顺畅播放，禁止本地 file:// 越权访问
            settings.setMediaPlaybackRequiresUserGesture(false);
            settings.setAllowFileAccess(false);
        }
    }

    @Override
    public void onConfigurationChanged(@NonNull Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // 横竖屏旋转不重建 Activity；延迟触发领奏镜 Canvas 重绘，避免尺寸变化前重绘模糊
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.postDelayed(() -> webView.evaluateJavascript(
                "if (typeof window.__deepGuqinRelayout === 'function') { window.__deepGuqinRelayout(); }"
                    + " else if (typeof drawLens === 'function') { drawLens(); }",
                null
            ), RELAYOUT_DELAY_MS);
        }
    }
}
