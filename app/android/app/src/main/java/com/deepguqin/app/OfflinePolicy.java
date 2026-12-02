package com.deepguqin.app;

import java.util.Locale;

/**
 * 纯 Java 离线放行与前台/权限弹窗判定策略（不依赖 Android Framework，供主机 JVM 单元测试直接校验）。
 */
final class OfflinePolicy {
    static final String ACTION_REQUEST_PERMISSIONS = "android.content.pm.action.REQUEST_PERMISSIONS";

    private OfflinePolicy() {}

    /**
     * 仅放行 Capacitor 本地虚拟同源资产（scheme + host 精确匹配）及 data/blob/about。
     */
    static boolean isAllowedLocalUrl(String scheme, String host, String localScheme, String localHost) {
        if (scheme == null) {
            return false;
        }
        String lowerScheme = scheme.toLowerCase(Locale.ROOT);
        if ("data".equals(lowerScheme) || "blob".equals(lowerScheme) || "about".equals(lowerScheme)) {
            return true;
        }
        if (localScheme == null || localHost == null || host == null) {
            return false;
        }
        return localScheme.equalsIgnoreCase(lowerScheme) && localHost.equalsIgnoreCase(host);
    }

    /**
     * 判断即将拉起的是否为系统运行时权限申请弹窗，避免授权瞬间误停麦克风。
     */
    static boolean isPermissionRequestAction(String action) {
        return ACTION_REQUEST_PERMISSIONS.equals(action);
    }

    /**
     * 仅在非权限弹窗且非横竖屏重建时，于切后台阶段释放麦克风。
     */
    static boolean shouldStopMicOnBackground(boolean awaitingPermissionPrompt, boolean changingConfigurations) {
        return !awaitingPermissionPrompt && !changingConfigurations;
    }
}
