package com.masiyatunda.milkyway;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.webkit.WebView;
import android.content.Intent;
import android.net.Uri;

import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private volatile Uri pendingOAuthCallback;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MilkyWayNativePlugin.class);
        super.onCreate(savedInstanceState);
        Uri launchUri = getIntent() == null ? null : getIntent().getData();
        if (isOAuthCallback(launchUri)) pendingOAuthCallback = launchUri;

        // Ask for camera and microphone at launch so WebView getUserMedia is not denied during LIVE.
        String[] needed = {Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO};
        java.util.List<String> missing = new java.util.ArrayList<>();
        for (String permission : needed) {
            if (ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED) {
                missing.add(permission);
            }
        }
        if (!missing.isEmpty()) {
            ActivityCompat.requestPermissions(this, missing.toArray(new String[0]), 7001);
        }

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                Bridge bridge = getBridge();
                WebView webView = bridge == null ? null : bridge.getWebView();
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    finish();
                }
            }
        });
    }

    @Override
    public void onNewIntent(Intent intent) {
        setIntent(intent);
        super.onNewIntent(intent);
        Uri uri = intent == null ? null : intent.getData();
        if (!isOAuthCallback(uri)) return;

        pendingOAuthCallback = uri;
        Bridge bridge = getBridge();
        WebView webView = bridge == null ? null : bridge.getWebView();
        if (webView == null) return;
        String detail = JSONObject.quote(uri.toString());
        String callback = "(function(url){if(typeof window.__handleNativeAuthCallback!=='function')return false;"
            + "return window.__handleNativeAuthCallback(url)===true;})(" + detail + ")";
        dispatchOAuthCallback(uri, webView, callback, 40);
    }

    public synchronized String takeOAuthCallback() {
        Uri uri = pendingOAuthCallback;
        if (!isOAuthCallback(uri)) {
            Intent launchIntent = getIntent();
            uri = launchIntent == null ? null : launchIntent.getData();
        }
        if (!isOAuthCallback(uri)) return null;
        clearOAuthCallback(uri);
        return uri.toString();
    }

    private void dispatchOAuthCallback(Uri uri, WebView webView, String callback, int attemptsLeft) {
        webView.evaluateJavascript(callback, delivered -> {
            if ("true".equals(delivered)) {
                clearOAuthCallback(uri);
            } else if (attemptsLeft > 0 && isPendingOAuthCallback(uri)) {
                webView.postDelayed(() -> dispatchOAuthCallback(uri, webView, callback, attemptsLeft - 1), 250);
            }
        });
    }

    private synchronized boolean isPendingOAuthCallback(Uri uri) {
        return uri != null && uri.equals(pendingOAuthCallback);
    }

    private synchronized void clearOAuthCallback(Uri uri) {
        if (uri.equals(pendingOAuthCallback)) pendingOAuthCallback = null;
        Intent launchIntent = getIntent();
        if (launchIntent != null && uri.equals(launchIntent.getData())) {
            launchIntent.setData(null);
            setIntent(launchIntent);
        }
    }

    private boolean isOAuthCallback(Uri uri) {
        return uri != null
            && "com.masiyatunda.milkyway".equals(uri.getScheme())
            && "auth".equals(uri.getHost())
            && "/callback".equals(uri.getPath());
    }
}
