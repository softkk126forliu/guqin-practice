package com.deepguqin.app;

import android.content.Intent;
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
import androidx.annotation.Nullable;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.util.Collections;

public class MainActivity extends BridgeActivity {
    private static final long RELAYOUT_DELAY_MS = 150L;
    private boolean awaitingPermissionPrompt = false;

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
                // 仅在进入跟谱页时开启屏幕常亮，曲库列表保持正常息屏省电
                webView.addJavascriptInterface(new DeepGuqinNativeBridge(), "__deepGuqinNative");
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void startActivityForResult(Intent intent, int requestCode, @Nullable Bundle options) {
        if (intent != null && OfflinePolicy.isPermissionRequestAction(intent.getAction())) {
            awaitingPermissionPrompt = true;
        }
        super.startActivityForResult(intent, requestCode, options);
    }

    @Override
    public void onRequestPermissionsResult(
        int requestCode,
        @NonNull String[] permissions,
        @NonNull int[] grantResults
    ) {
        awaitingPermissionPrompt = false;
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    @Override
    public void onResume() {
        super.onResume();
        awaitingPermissionPrompt = false;
    }

    @Override
    public void onStop() {
        // 系统录音权限弹窗仅触发 onPause，不会触发 onStop；
        // 使用 onStop + awaitingPermissionPrompt 双重保护，防止首次授权期间误停麦克风。
        if (OfflinePolicy.shouldStopMicOnBackground(awaitingPermissionPrompt, isChangingConfigurations())) {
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
