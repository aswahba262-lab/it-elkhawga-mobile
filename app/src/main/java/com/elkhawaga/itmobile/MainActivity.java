package com.elkhawaga.itmobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends Activity {
    private static final String APP_ORIGIN_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://appassets.androidplatform.net/assets/www/index.html";
    private static final String OTA_RAW_BASE = "https://raw.githubusercontent.com/aswahba262-lab/it-elkhawga-mobile/main/app/src/main/assets/www/";
    private static final String PREFS_NAME = "itk_ota_prefs";

    private static final int REQ_RECORD_AUDIO = 701;
    private WebView webView;
    private FrameLayout rootLayout;
    private View customFullscreenView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private PermissionRequest pendingMicPermRequest;

    private final AtomicBoolean otaBusy = new AtomicBoolean(false);
    private long lastAutoCheckMs = 0L;
    private int bundledOtaBuild = 1500;
    private String bundledOtaVersion = "1.5.0";
    private boolean immersiveActive = false;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        reconcileBundledVsCachedOta();

        Window window = getWindow();
        if (window != null) {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            window.setStatusBarColor(Color.parseColor("#071326"));
            window.setNavigationBarColor(Color.parseColor("#071326"));
        }

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#071326"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#071326"));
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .setDomain(APP_ORIGIN_HOST)
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(true);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);
        }

        webView.addJavascriptInterface(new OtaJsBridge(), "AndroidUpdater");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                WebResourceResponse otaResp = tryServeOtaOverride(request.getUrl());
                if (otaResp != null) return otaResp;
                WebResourceResponse intercepted = assetLoader.shouldInterceptRequest(request.getUrl());
                if (intercepted != null) return intercepted;
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            @SuppressWarnings("deprecation")
            public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                if (url != null) {
                    Uri u = Uri.parse(url);
                    WebResourceResponse otaResp = tryServeOtaOverride(u);
                    if (otaResp != null) return otaResp;
                    WebResourceResponse intercepted = assetLoader.shouldInterceptRequest(u);
                    if (intercepted != null) return intercepted;
                }
                return super.shouldInterceptRequest(view, url);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url == null) return false;
                return handleNavigation(Uri.parse(url));
            }

            private boolean handleNavigation(Uri uri) {
                if (uri == null) return false;
                String scheme = uri.getScheme();
                String host = uri.getHost();
                if (scheme == null) return false;
                String lower = scheme.toLowerCase();
                if (APP_ORIGIN_HOST.equalsIgnoreCase(host) || "blob".equals(lower) || "data".equals(lower) || "about".equals(lower)) {
                    return false;
                }
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception ignored) {
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (request == null) return;
                        boolean wantsMic = false;
                        String[] res = request.getResources();
                        if (res != null) {
                            for (String r : res) {
                                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) {
                                    wantsMic = true;
                                    break;
                                }
                            }
                        }
                        if (wantsMic) {
                            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                                try {
                                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                                } catch (Exception ignored) {
                                }
                            } else {
                                pendingMicPermRequest = request;
                                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
                            }
                        } else {
                            try {
                                request.deny();
                            } catch (Exception ignored) {
                            }
                        }
                    }
                });
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customFullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customFullscreenView = view;
                customViewCallback = callback;
                webView.setVisibility(View.GONE);
                rootLayout.addView(customFullscreenView, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
            }

            @Override
            public void onHideCustomView() {
                if (customFullscreenView == null) return;
                rootLayout.removeView(customFullscreenView);
                customFullscreenView = null;
                if (customViewCallback != null) {
                    customViewCallback.onCustomViewHidden();
                    customViewCallback = null;
                }
                webView.setVisibility(View.VISIBLE);
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i);
                } catch (Exception ignored) {
                }
            }
        });

        rootLayout.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(rootLayout);

        webView.loadUrl(START_URL);
        lastAutoCheckMs = System.currentTimeMillis();
        checkForOtaUpdates(false);
    }

    private void reconcileBundledVsCachedOta() {
        try {
            InputStream is = getAssets().open("www/ota-manifest.json");
            String txt = readStreamUtf8(is);
            JSONObject obj = new JSONObject(txt);
            bundledOtaBuild = obj.optInt("otaBuild", 1300);
            bundledOtaVersion = obj.optString("otaVersion", "1.3.0");
        } catch (Exception ignored) {
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        int savedBuild = prefs.getInt("ota_build", 0);
        if (bundledOtaBuild >= savedBuild) {
            deleteDirectoryQuietly(new File(getFilesDir(), "ota_www"));
            prefs.edit()
                    .putInt("ota_build", bundledOtaBuild)
                    .putString("ota_version", bundledOtaVersion)
                    .apply();
        }
    }

    private WebResourceResponse tryServeOtaOverride(Uri uri) {
        if (uri == null) return null;
        if (!APP_ORIGIN_HOST.equalsIgnoreCase(uri.getHost())) return null;
        String path = uri.getPath();
        if (path == null || !path.startsWith("/assets/www/")) return null;
        String rel = path.substring("/assets/www/".length());
        if (rel.isEmpty() || rel.contains("..")) return null;

        File otaDir = new File(getFilesDir(), "ota_www");
        File target = new File(otaDir, rel);
        if (!target.isFile() || target.length() <= 0) return null;

        try {
            String mime = guessMimeType(rel);
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store, no-cache, must-revalidate");
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, new FileInputStream(target));
        } catch (Exception ignored) {
            return null;
        }
    }

    private String guessMimeType(String name) {
        String lower = name.toLowerCase();
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".js")) return "application/javascript";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        return "application/octet-stream";
    }

    private int getNativeVersionCode() {
        try {
            PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return (int) pInfo.getLongVersionCode();
            }
            return pInfo.versionCode;
        } catch (Exception e) {
            return 5;
        }
    }

    private void checkForOtaUpdates(final boolean manualTrigger) {
        if (!otaBusy.compareAndSet(false, true)) return;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                    int activeBuild = Math.max(bundledOtaBuild, prefs.getInt("ota_build", bundledOtaBuild));
                    String activeVer = prefs.getString("ota_version", bundledOtaVersion);

                    long ts = System.currentTimeMillis();
                    byte[] manifestBytes = downloadBytes(OTA_RAW_BASE + "ota-manifest.json?t=" + ts);
                    if (manifestBytes == null || manifestBytes.length < 16) {
                        if (manualTrigger) notifyJsStatus("offline", activeVer, "", "");
                        return;
                    }

                    JSONObject manifest = new JSONObject(new String(manifestBytes, StandardCharsets.UTF_8));
                    int remoteBuild = manifest.optInt("otaBuild", 0);
                    String remoteVer = manifest.optString("otaVersion", activeVer);
                    int minNative = manifest.optInt("minNativeVersionCode", 1);
                    String apkUrl = manifest.optString("apkDownloadUrl", "");
                    String notes = manifest.optString("notes", "");

                    if (minNative > getNativeVersionCode()) {
                        notifyJsStatus("apk_required", remoteVer, notes, apkUrl);
                        return;
                    }

                    if (remoteBuild <= activeBuild) {
                        if (manualTrigger) notifyJsStatus("up_to_date", activeVer, "", "");
                        return;
                    }

                    notifyJsStatus("downloading", remoteVer, notes, "");

                    JSONArray filesArr = manifest.optJSONArray("files");
                    String[] filesList;
                    if (filesArr != null && filesArr.length() > 0) {
                        filesList = new String[filesArr.length()];
                        for (int i = 0; i < filesArr.length(); i++) {
                            filesList[i] = filesArr.optString(i, "").trim();
                        }
                    } else {
                        filesList = new String[]{"index.html", "app.css", "app.js", "ota-manifest.json"};
                    }

                    File stagingDir = new File(getFilesDir(), "ota_www_staging");
                    deleteDirectoryQuietly(stagingDir);
                    if (!stagingDir.mkdirs() && !stagingDir.isDirectory()) return;

                    for (String fName : filesList) {
                        if (fName.isEmpty() || fName.contains("..")) continue;
                        byte[] data = "ota-manifest.json".equals(fName)
                                ? manifestBytes
                                : downloadBytes(OTA_RAW_BASE + fName + "?t=" + ts);
                        if (data == null || data.length == 0) {
                            if (manualTrigger) notifyJsStatus("offline", activeVer, "", "");
                            return;
                        }
                        if ("index.html".equals(fName)) {
                            String htmlCheck = new String(data, StandardCharsets.UTF_8);
                            if (!htmlCheck.contains("</html>")) return;
                        }
                        if ("app.js".equals(fName) && data.length < 4000) {
                            return;
                        }
                        File outFile = new File(stagingDir, fName);
                        File parent = outFile.getParentFile();
                        if (parent != null && !parent.exists()) parent.mkdirs();
                        try (FileOutputStream fos = new FileOutputStream(outFile)) {
                            fos.write(data);
                            fos.flush();
                        }
                    }

                    File liveDir = new File(getFilesDir(), "ota_www");
                    if (!liveDir.exists()) liveDir.mkdirs();
                    File[] stagedFiles = stagingDir.listFiles();
                    if (stagedFiles != null) {
                        for (File sf : stagedFiles) {
                            if (sf.isFile()) {
                                copyFileAtomically(sf, new File(liveDir, sf.getName()));
                            }
                        }
                    }
                    deleteDirectoryQuietly(stagingDir);

                    prefs.edit()
                            .putInt("ota_build", remoteBuild)
                            .putString("ota_version", remoteVer)
                            .apply();

                    notifyJsStatus("applied", remoteVer, notes, "");
                } catch (Throwable ignored) {
                    if (manualTrigger) {
                        notifyJsStatus("offline", bundledOtaVersion, "", "");
                    }
                } finally {
                    otaBusy.set(false);
                }
            }
        }).start();
    }

    private void copyFileAtomically(File src, File dst) throws Exception {
        try (FileInputStream in = new FileInputStream(src);
             FileOutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            out.flush();
        }
    }

    private byte[] downloadBytes(String urlStr) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(10000);
            conn.setUseCaches(false);
            conn.setRequestProperty("Cache-Control", "no-cache");
            int code = conn.getResponseCode();
            if (code != 200) return null;
            try (InputStream in = conn.getInputStream();
                 ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) {
                    bos.write(buf, 0, n);
                }
                return bos.toByteArray();
            }
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String readStreamUtf8(InputStream is) throws Exception {
        try (InputStream in = is; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private void deleteDirectoryQuietly(File dir) {
        if (dir == null || !dir.exists()) return;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File c : children) {
                if (c.isDirectory()) deleteDirectoryQuietly(c);
                else c.delete();
            }
        }
        dir.delete();
    }

    private void notifyJsStatus(final String state, final String version, final String notes, final String apkUrl) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView == null) return;
                String js = "if(window.__onOtaStatus)window.__onOtaStatus("
                        + JSONObject.quote(state) + ","
                        + JSONObject.quote(version) + ","
                        + JSONObject.quote(notes) + ","
                        + JSONObject.quote(apkUrl) + ");";
                webView.evaluateJavascript(js, null);
            }
        });
    }

    @SuppressWarnings("deprecation")
    private void applyAndroidImmersiveMode(final boolean enable, final boolean landscape) {
        immersiveActive = enable;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    if (enable && landscape) {
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                    } else if (!enable) {
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                    }
                    Window window = getWindow();
                    if (window == null) return;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        WindowManager.LayoutParams lp = window.getAttributes();
                        lp.layoutInDisplayCutoutMode = enable
                                ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                                : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                        window.setAttributes(lp);
                    }
                    if (enable) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                        window.setStatusBarColor(Color.BLACK);
                        window.setNavigationBarColor(Color.BLACK);
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                        window.setStatusBarColor(Color.parseColor("#071326"));
                        window.setNavigationBarColor(Color.parseColor("#071326"));
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        window.setDecorFitsSystemWindows(!enable);
                        WindowInsetsController ic = window.getInsetsController();
                        if (ic != null) {
                            if (enable) {
                                ic.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                                ic.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                            } else {
                                ic.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                            }
                        }
                    }
                    View decor = window.getDecorView();
                    if (decor != null) {
                        if (enable) {
                            decor.setSystemUiVisibility(
                                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            );
                        } else {
                            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                        }
                    }
                } catch (Exception ignored) {
                }
            }
        });
    }

    public class OtaJsBridge {
        @JavascriptInterface
        public void setImmersiveMode(final boolean enable, final boolean landscape) {
            applyAndroidImmersiveMode(enable, landscape);
        }

        @JavascriptInterface
        public void checkNow() {
            checkForOtaUpdates(true);
        }

        @JavascriptInterface
        public String getActiveVersion() {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            int b = Math.max(bundledOtaBuild, prefs.getInt("ota_build", bundledOtaBuild));
            String v = prefs.getString("ota_version", bundledOtaVersion);
            return v + " (#" + b + ")";
        }

        @JavascriptInterface
        public void reloadClean() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (webView != null) {
                        webView.clearCache(true);
                        webView.loadUrl(START_URL);
                    }
                }
            });
        }

        @JavascriptInterface
        public void openExternalUrl(final String url) {
            if (url == null || url.isEmpty()) return;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(i);
                    } catch (Exception ignored) {
                    }
                }
            });
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO && pendingMicPermRequest != null) {
            PermissionRequest req = pendingMicPermRequest;
            pendingMicPermRequest = null;
            if (grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                try {
                    req.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } catch (Exception ignored) {
                }
            } else {
                try {
                    req.deny();
                } catch (Exception ignored) {
                }
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (customFullscreenView != null) {
            webView.getWebChromeClient().onHideCustomView();
            return;
        }
        if (webView != null) {
            webView.evaluateJavascript(
                    "(function(){ return (window.__handleAndroidBack && window.__handleAndroidBack()) ? 'handled' : 'exit'; })()",
                    new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            if (value != null && value.contains("handled")) {
                                return;
                            }
                            if (webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                MainActivity.super.onBackPressed();
                            }
                        }
                    }
            );
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) {
            webView.evaluateJavascript("if(window.__onAppVisibility)window.__onAppVisibility(false);", null);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.evaluateJavascript("if(window.__onAppVisibility)window.__onAppVisibility(true);", null);
        }
        long now = System.currentTimeMillis();
        if (now - lastAutoCheckMs > 90_000L) {
            lastAutoCheckMs = now;
            checkForOtaUpdates(false);
        }
    }
}
