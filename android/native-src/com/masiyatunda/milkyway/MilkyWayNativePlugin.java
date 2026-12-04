package com.masiyatunda.milkyway;

import android.content.ActivityNotFoundException;
import android.Manifest;
import android.app.DownloadManager;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;

import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsIntent;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;

@CapacitorPlugin(
    name = "MilkyWayNative",
    permissions = {
        @Permission(alias = "legacyDownloads", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
    }
)
public class MilkyWayNativePlugin extends Plugin {
    @PluginMethod
    public void exitApp(PluginCall call) {
        call.resolve();
        getActivity().runOnUiThread(this::finishApp);
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            JSObject result = new JSObject();
            result.put("versionName", info.versionName == null ? "" : info.versionName);
            result.put("versionCode", Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode);
            result.put("firebaseReady", firebaseReady());
            call.resolve(result);
        } catch (PackageManager.NameNotFoundException error) {
            call.reject("Could not read the installed app version.", error);
        }
    }

    @PluginMethod
    public void enqueueMediaDownload(PluginCall call) {
        String address = call.getString("url");
        String filename = call.getString("filename");
        String mimeType = call.getString("mimeType");
        Uri uri = address == null ? null : Uri.parse(address);
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null) {
            call.reject("Media downloads must use a valid HTTPS URL.");
            return;
        }
        if (filename == null || !filename.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,119}") || filename.contains("..")) {
            call.reject("The media filename is invalid.");
            return;
        }
        if (mimeType == null || !mimeType.matches("(?i)^(image|video)/[a-z0-9][a-z0-9.+-]*$")) {
            call.reject("The media type is invalid.");
            return;
        }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P
            && getPermissionState("legacyDownloads") != PermissionState.GRANTED) {
            requestPermissionForAlias("legacyDownloads", call, "legacyDownloadsPermissionResult");
            return;
        }
        enqueueMediaDownload(call, uri, filename, mimeType);
    }

    @PermissionCallback
    private void legacyDownloadsPermissionResult(PluginCall call) {
        if (getPermissionState("legacyDownloads") != PermissionState.GRANTED) {
            call.reject("Storage permission is required to save media to Downloads.");
            return;
        }
        enqueueMediaDownload(call, Uri.parse(call.getString("url")), call.getString("filename"), call.getString("mimeType"));
    }

    private void enqueueMediaDownload(PluginCall call, Uri uri, String filename, String mimeType) {
        try {
            DownloadManager manager = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            if (manager == null) {
                call.reject("Android's download service is unavailable.");
                return;
            }
            DownloadManager.Request request = new DownloadManager.Request(uri);
            request.setTitle(filename);
            request.setDescription("MilkyWay media");
            request.setMimeType(mimeType);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.allowScanningByMediaScanner();
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
            long downloadId = manager.enqueue(request);
            JSObject result = new JSObject();
            result.put("downloadId", Long.toString(downloadId));
            result.put("destination", Environment.DIRECTORY_DOWNLOADS);
            call.resolve(result);
        } catch (IllegalArgumentException | SecurityException error) {
            call.reject("Android could not save this media to Downloads.", error);
        } catch (RuntimeException error) {
            call.reject("Android could not start this media download.", error);
        }
    }

    @PluginMethod
    public void getMediaDownloadStatus(PluginCall call) {
        String value = call.getString("downloadId");
        long downloadId;
        try {
            downloadId = Long.parseLong(value == null ? "" : value);
        } catch (NumberFormatException error) {
            call.reject("The Android download ID is invalid.");
            return;
        }
        if (downloadId <= 0) {
            call.reject("The Android download ID is invalid.");
            return;
        }

        DownloadManager manager = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) {
            call.reject("Android's download service is unavailable.");
            return;
        }
        Cursor cursor = null;
        try {
            cursor = manager.query(new DownloadManager.Query().setFilterById(downloadId));
            if (cursor == null || !cursor.moveToFirst()) {
                call.reject("The Android download could not be found.");
                return;
            }
            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            JSObject result = new JSObject();
            result.put("status", mediaDownloadStatus(status));
            result.put("bytesDownloaded", cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)));
            result.put("totalBytes", cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)));
            if (status == DownloadManager.STATUS_FAILED) {
                result.put("reason", cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)));
            }
            call.resolve(result);
        } catch (RuntimeException error) {
            call.reject("Could not read the Android download status.", error);
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    private String mediaDownloadStatus(int status) {
        switch (status) {
            case DownloadManager.STATUS_PENDING:
                return "pending";
            case DownloadManager.STATUS_RUNNING:
                return "running";
            case DownloadManager.STATUS_PAUSED:
                return "paused";
            case DownloadManager.STATUS_SUCCESSFUL:
                return "completed";
            case DownloadManager.STATUS_FAILED:
                return "failed";
            default:
                return "unknown";
        }
    }

    @PluginMethod
    public void openGoogleAuthTab(PluginCall call) {
        String address = call.getString("url");
        Uri uri = address == null ? null : Uri.parse(address);
        if (!isGoogleAuthorizationUrl(uri)) {
            call.reject("The Google sign-in URL is not recognized.");
            return;
        }

        String browserPackage = CustomTabsClient.getPackageName(getContext(), null);
        if (browserPackage == null) {
            call.reject("Google sign-in requires a browser that supports in-app Custom Tabs.");
            return;
        }

        try {
            CustomTabsIntent customTab = new CustomTabsIntent.Builder()
                .setToolbarColor(Color.rgb(5, 6, 26))
                .setShowTitle(false)
                .build();
            customTab.intent.setPackage(browserPackage);
            customTab.launchUrl(getActivity(), uri);
            call.resolve();
        } catch (ActivityNotFoundException | SecurityException error) {
            call.reject("Could not open Google sign-in in an in-app tab.", error);
        }
    }

    @PluginMethod
    public void getOAuthCallback(PluginCall call) {
        if (!(getActivity() instanceof MainActivity)) {
            call.resolve();
            return;
        }

        String callbackUrl = ((MainActivity) getActivity()).takeOAuthCallback();
        if (callbackUrl == null) {
            call.resolve();
            return;
        }
        JSObject result = new JSObject();
        result.put("url", callbackUrl);
        call.resolve(result);
    }

    @PluginMethod
    public void configureFirebase(PluginCall call) {
        String appId = call.getString("appId");
        String apiKey = call.getString("apiKey");
        String projectId = call.getString("projectId");
        String senderId = call.getString("senderId");
        if (isBlank(appId) || isBlank(apiKey) || isBlank(projectId) || isBlank(senderId)) {
            call.reject("Firebase client configuration is incomplete.");
            return;
        }

        try {
            if (!firebaseReady()) {
                FirebaseOptions options = new FirebaseOptions.Builder()
                    .setApplicationId(appId)
                    .setApiKey(apiKey)
                    .setProjectId(projectId)
                    .setGcmSenderId(senderId)
                    .build();
                FirebaseApp.initializeApp(getContext(), options);
            }
            if (!firebaseReady()) {
                call.reject("Firebase did not initialize for this installation.");
                return;
            }
            JSObject result = new JSObject();
            result.put("firebaseReady", true);
            call.resolve(result);
        } catch (IllegalStateException | IllegalArgumentException error) {
            call.reject("Could not configure Firebase for this installation.", error);
        }
    }

    private boolean firebaseReady() {
        for (FirebaseApp app : FirebaseApp.getApps(getContext())) {
            if (FirebaseApp.DEFAULT_APP_NAME.equals(app.getName())) return true;
        }
        return false;
    }

    private boolean isBlank(String value) {
        return value == null || value.trim().isEmpty();
    }

    private boolean isGoogleAuthorizationUrl(Uri uri) {
        if (uri == null
            || !"https".equalsIgnoreCase(uri.getScheme())
            || uri.getHost() == null
            || !uri.getHost().toLowerCase(java.util.Locale.ROOT).endsWith(".supabase.co")
            || !"/auth/v1/authorize".equals(uri.getPath())) {
            return false;
        }
        return "google".equals(uri.getQueryParameter("provider"))
            && "com.masiyatunda.milkyway://auth/callback".equals(uri.getQueryParameter("redirect_to"));
    }

    private void finishApp() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            getActivity().finishAndRemoveTask();
        } else {
            getActivity().finish();
        }
    }
}
