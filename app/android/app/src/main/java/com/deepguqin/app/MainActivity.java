package com.deepguqin.app;

import android.content.res.Configuration;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.util.Collections;

public class MainActivity extends BridgeActivity {
    private static final long RELAYOUT_DELAY_MS = 150L;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 练琴时双手在琴上，保持屏幕常亮避免中途熄屏
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // 物理音量键始终控制媒体音量（点谱试听与木鱼节拍器）
        setVolumeControlStream(AudioManager.STREAM_MUSIC);

        Bridge bridge = getBridge();
        if (bridge != null) {
            bridge.setWebViewClient(new OfflineBridgeWebViewClient(bridge));
            WebView webView = bridge.getWebView();
            if (webView != null) {
                WebSettings settings = webView.getSettings();
                // 允许跟谱页音频上下文与点谱试听顺畅播放，禁止本地 file:// 越权访问
                settings.setMediaPlaybackRequiresUserGesture(false);
                settings.setAllowFileAccess(false);
            }
        }
    }

    @Override
    public void onPause() {
        // 切后台时立即通知跟谱页停止麦克风拾音，保护隐私
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.evaluateJavascript(
                "if (typeof window.__deepGuqinStopMic === 'function') { window.__deepGuqinStopMic(); }"
                    + " else if (typeof stopMic === 'function') { stopMic(); }",
                null
            );
        }
        super.onPause();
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

    /**
     * 原生层离线守门员：仅放行 Capacitor 本地虚拟同源资产与 data/blob/about，
     * 拦截一切外部网络请求与外链跳转。
     */
    private static final class OfflineBridgeWebViewClient extends BridgeWebViewClient {
        private final String localScheme;
        private final String localHost;

        OfflineBridgeWebViewClient(Bridge bridge) {
            super(bridge);
            this.localScheme = bridge.getScheme();
            this.localHost = bridge.getHost();
        }

        private boolean isAllowedLocalUri(Uri uri) {
            if (uri == null) {
                return false;
            }
            String scheme = uri.getScheme();
            if (scheme == null) {
                return false;
            }
            if ("data".equalsIgnoreCase(scheme)
                || "blob".equalsIgnoreCase(scheme)
                || "about".equalsIgnoreCase(scheme)) {
                return true;
            }
            return localScheme.equalsIgnoreCase(scheme) && localHost.equalsIgnoreCase(uri.getHost());
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request != null ? request.getUrl() : null;
            if (!isAllowedLocalUri(uri)) {
                return new WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Offline Only",
                    Collections.emptyMap(),
                    new ByteArrayInputStream(new byte[0])
                );
            }
            return super.shouldInterceptRequest(view, request);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request != null ? request.getUrl() : null;
            if (!isAllowedLocalUri(uri)) {
                // 阻止任何外部导航
                return true;
            }
            return super.shouldOverrideUrlLoading(view, request);
        }
    }
}
