package com.stockassistant.app;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;

@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {

    private static final String APK_NAME = "StockAssistant-update.apk";

    @PluginMethod
    public void getInfo(PluginCall call) {
        try {
            Context context = getContext();
            PackageInfo info = context.getPackageManager()
                .getPackageInfo(context.getPackageName(), 0);
            JSObject result = new JSObject();
            result.put("versionCode", PackageInfoCompat.getLongVersionCode(info));
            result.put("versionName", info.versionName != null ? info.versionName : "");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("读取应用版本失败: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void installUpdate(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("缺少更新包下载地址");
            return;
        }
        Context context = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !context.getPackageManager().canRequestPackageInstalls()) {
            try {
                Intent intent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.getPackageName())
                );
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
            } catch (Exception error) {
                call.reject("无法打开安装权限设置: " + error.getMessage(), error);
                return;
            }
            call.reject(
                "请在系统设置中允许本应用安装未知来源应用，返回后再次点击更新",
                "NEED_INSTALL_PERMISSION"
            );
            return;
        }
        try {
            DownloadManager manager = (DownloadManager) context.getSystemService(
                Context.DOWNLOAD_SERVICE
            );
            if (manager == null) {
                call.reject("系统下载服务不可用");
                return;
            }
            File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) {
                call.reject("无法访问下载目录");
                return;
            }
            File apk = new File(dir, APK_NAME);
            if (apk.exists()) apk.delete();
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setTitle("StockAssistant 更新");
            request.setDescription("正在下载新版本 APK");
            request.setMimeType("application/vnd.android.package-archive");
            request.setNotificationVisibility(
                DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
            );
            request.setDestinationInExternalFilesDir(
                context,
                Environment.DIRECTORY_DOWNLOADS,
                APK_NAME
            );
            long downloadId = manager.enqueue(request);
            JSObject result = new JSObject();
            result.put("downloadId", downloadId);
            call.resolve(result);
            waitForDownload(context, manager, downloadId, apk);
        } catch (Exception error) {
            call.reject("启动下载失败: " + error.getMessage(), error);
        }
    }

    private void waitForDownload(
        Context context,
        DownloadManager manager,
        long downloadId,
        File apk
    ) {
        new Thread(() -> {
            long deadline = System.currentTimeMillis() + 10 * 60 * 1000L;
            while (System.currentTimeMillis() < deadline) {
                DownloadManager.Query query = new DownloadManager.Query().setFilterById(downloadId);
                try (android.database.Cursor cursor = manager.query(query)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int statusIndex = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS);
                        int status = statusIndex >= 0 ? cursor.getInt(statusIndex) : -1;
                        if (status == DownloadManager.STATUS_SUCCESSFUL) {
                            installApk(context, apk);
                            return;
                        }
                        if (status == DownloadManager.STATUS_FAILED) {
                            return;
                        }
                    }
                } catch (Exception ignored) {
                    return;
                }
                try {
                    Thread.sleep(1000L);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }).start();
    }

    private void installApk(Context context, File apk) {
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                if (!apk.exists()) return;
                Uri uri = FileProvider.getUriForFile(
                    context,
                    context.getPackageName() + ".fileprovider",
                    apk
                );
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                );
                context.startActivity(intent);
            } catch (Exception ignored) {
                // Best effort; the user can still install manually from downloads.
            }
        });
    }
}
