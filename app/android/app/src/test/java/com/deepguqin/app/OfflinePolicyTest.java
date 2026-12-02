package com.deepguqin.app;

import static org.junit.Assert.*;

import org.junit.Test;

/**
 * 验证原生离线守门员 URL 白名单与权限弹窗期后台停麦判定逻辑。
 */
public class OfflinePolicyTest {

    @Test
    public void allowsCapacitorLocalOriginAndInlineSchemes() {
        assertTrue(OfflinePolicy.isAllowedLocalUrl("https", "localhost", "https", "localhost"));
        assertTrue(OfflinePolicy.isAllowedLocalUrl("HTTPS", "LOCALHOST", "https", "localhost"));
        assertTrue(OfflinePolicy.isAllowedLocalUrl("data", null, "https", "localhost"));
        assertTrue(OfflinePolicy.isAllowedLocalUrl("blob", null, "https", "localhost"));
        assertTrue(OfflinePolicy.isAllowedLocalUrl("about", null, "https", "localhost"));
    }

    @Test
    public void blocksExternalSchemesHostsAndSpoofedSubdomains() {
        assertFalse(OfflinePolicy.isAllowedLocalUrl("https", "evil.example", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("http", "localhost", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("https", "localhost.evil.com", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("file", "", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("ws", "localhost", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("wss", "localhost", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("javascript", null, "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl(null, "localhost", "https", "localhost"));
        assertFalse(OfflinePolicy.isAllowedLocalUrl("https", null, "https", "localhost"));
    }

    @Test
    public void detectsPermissionPromptAndPreventsPrematureMicStop() {
        assertTrue(OfflinePolicy.isPermissionRequestAction("android.content.pm.action.REQUEST_PERMISSIONS"));
        assertFalse(OfflinePolicy.isPermissionRequestAction(null));
        assertFalse(OfflinePolicy.isPermissionRequestAction("android.intent.action.VIEW"));

        assertTrue(OfflinePolicy.shouldStopMicOnBackground(false, false));
        assertFalse(OfflinePolicy.shouldStopMicOnBackground(true, false));
        assertFalse(OfflinePolicy.shouldStopMicOnBackground(false, true));
        assertFalse(OfflinePolicy.shouldStopMicOnBackground(true, true));
    }
}
