package com.stockassistant.app;

import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Android 17 (API 37) 起，访问局域网地址（如 http://192.168.x.x）需要
 * ACCESS_LOCAL_NETWORK 运行时权限；外网地址不受影响。
 */
@CapacitorPlugin(
    name = "LocalNetwork",
    permissions = {
        @Permission(
            alias = "localNetwork",
            strings = { "android.permission.ACCESS_LOCAL_NETWORK" }
        )
    }
)
public class LocalNetworkPlugin extends Plugin {

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 37) {
            resolveGranted(call, true);
            return;
        }
        if (getPermissionState("localNetwork") == PermissionState.GRANTED) {
            resolveGranted(call, true);
            return;
        }
        requestPermissionForAlias("localNetwork", call, "onPermissionResult");
    }

    @PermissionCallback
    private void onPermissionResult(PluginCall call) {
        resolveGranted(
            call,
            getPermissionState("localNetwork") == PermissionState.GRANTED
        );
    }

    private void resolveGranted(PluginCall call, boolean granted) {
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }
}
