package com.deepguqin.app;

import android.content.res.Configuration;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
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
                // 安全边界说明：addJavascriptInterface 对 WebView 内所有 frame 可见。
                // 当前外部导航已被 OfflineBridgeWebViewClient 封死、导入曲谱仅提取纯 JSON 数据，
                // 且该桥故意仅暴露 setKeepScreenOn(boolean)；后续若新增任何方法，必须重新评估隔离边界。
                webView.addJavascriptInterface(new DeepGuqinNativeBridge(), "__deepGuqinNative");
            }
        }
    }

    @Override
    public void onStop() {
        // 系统半透明录音权限弹窗仅触发 onPause()，不会触发 onStop()；
        // 因此将切后台停麦放在 onStop()，既避免首次授权期间误停麦克风，又能在真正切后台/熄屏时释放录音设备。
        if (OfflinePolicy.shouldStopMicOnBackground(isChangingConfigurations())) {
            stopWebMic();
        }
        super.onStop();
    }

    private void stopWebMic() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.evaluateJavascript(
                "if (typeof window.__deepGuqinStopMic === 'function') { window.__deepGuqinStopMic(); }"
                    + " else if (typeof stopMic === 'function') { stopMic(); }",
                null
            );
        }
    }

    private void applyKeepScreenOn(boolean enabled) {
        if (enabled) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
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

    /**
     * 仅暴露单一屏幕常亮开关给前端外壳；新增方法前必须复核 WebView frame 安全隔离。
     */
    private final class DeepGuqinNativeBridge {
        @JavascriptInterface
        public void setKeepScreenOn(boolean enabled) {
            runOnUiThread(() -> applyKeepScreenOn(enabled));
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
            return uri != null
                && OfflinePolicy.isAllowedLocalUrl(uri.getScheme(), uri.getHost(), localScheme, localHost);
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
