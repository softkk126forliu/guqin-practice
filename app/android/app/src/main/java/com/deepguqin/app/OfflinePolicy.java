package com.deepguqin.app;

import java.util.Locale;

/**
 * 纯 Java 离线放行与切后台停麦判定策略（不依赖 Android Framework，供主机 JVM 单元测试直接校验）。
 */
final class OfflinePolicy {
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
     * 仅在非横竖屏配置变更重建时，于 onStop 切后台阶段释放麦克风。
     */
    static boolean shouldStopMicOnBackground(boolean changingConfigurations) {
        return !changingConfigurations;
    }
}
