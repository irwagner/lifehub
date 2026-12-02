package com.lifehub.mobile;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.location.LocationManager;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "GpsOdometer",
    permissions = {
        @Permission(
            alias = "location",
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            }
        ),
        @Permission(
            alias = "notifications",
            strings = { "android.permission.POST_NOTIFICATIONS" }
        )
    }
)
public class GpsOdometerPlugin extends Plugin {

    @Override
    public void load() {
        GpsOdometerService.setUpdateListener(state -> {
            notifyListeners("odometerUpdate", stateToJSObject(state));
        });
    }

    @Override
    protected void handleOnDestroy() {
        GpsOdometerService.setUpdateListener(null);
        super.handleOnDestroy();
    }

    private boolean isGpsEnabled() {
        LocationManager lm = (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return false;
        try {
            return (
                lm.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
            );
        } catch (Exception e) {
            return false;
        }
    }

    private JSObject stateToJSObject(GpsOdometerService.OdometerState st) {
        JSObject obj = new JSObject();
        obj.put("isTracking", st.isTracking);
        obj.put("isPaused", st.isPaused);
        obj.put("distanceMeters", Math.round(st.distanceMeters * 10.0) / 10.0);
        obj.put("km", Math.round((st.distanceMeters / 1000.0) * 100.0) / 100.0);
        obj.put("startedAt", st.startedAtMs);
        obj.put("elapsedMs", st.getElapsedMs());
        obj.put("currentSpeedKmh", st.currentSpeedKmh);
        obj.put("maxSpeedKmh", st.maxSpeedKmh);
        obj.put("lastAccuracyM", Math.round(st.lastAccuracyM * 10.0) / 10.0);
        obj.put("pointsCount", st.pointsCount);
        obj.put("lastFixAt", st.lastFixAtMs);
        obj.put("mode", "android_foreground");
        obj.put("gpsEnabled", isGpsEnabled());
        obj.put("permissionGranted", getPermissionState("location") == PermissionState.GRANTED);
        return obj;
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        GpsOdometerService.OdometerState st = GpsOdometerService.readState(getContext());
        call.resolve(stateToJSObject(st));
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "locationPermissionCallback");
            return;
        }
        if (
            Build.VERSION.SDK_INT >= 33 &&
            getPermissionState("notifications") != PermissionState.GRANTED
        ) {
            requestPermissionForAlias("notifications", call, "notificationsPermissionCallback");
            return;
        }
        startServiceNow(call);
    }

    @PermissionCallback
    private void locationPermissionCallback(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Permissão de localização (GPS) negada. Ative a localização para contar os KM.");
            return;
        }
        if (
            Build.VERSION.SDK_INT >= 33 &&
            getPermissionState("notifications") != PermissionState.GRANTED
        ) {
            requestPermissionForAlias("notifications", call, "notificationsPermissionCallback");
            return;
        }
        startServiceNow(call);
    }

    @PermissionCallback
    private void notificationsPermissionCallback(PluginCall call) {
        // Even if notification permission was declined, location foreground service can still run
        startServiceNow(call);
    }

    private void startServiceNow(PluginCall call) {
        if (!isGpsEnabled()) {
            call.reject("O GPS do celular está desligado. Ative a Localização nas configurações e tente novamente.");
            return;
        }
        Intent intent = new Intent(getContext(), GpsOdometerService.class);
        intent.setAction(GpsOdometerService.ACTION_START);
        ContextCompat.startForegroundService(getContext(), intent);

        GpsOdometerService.OdometerState st = GpsOdometerService.readState(getContext());
        if (!st.isTracking) {
            // Reflect immediate starting state while service onStartCommand executes
            st.isTracking = true;
            st.isPaused = false;
            st.startedAtMs = System.currentTimeMillis();
            st.activeSegmentStartMs = st.startedAtMs;
        }
        call.resolve(stateToJSObject(st));
    }

    @PluginMethod
    public void pause(PluginCall call) {
        Intent intent = new Intent(getContext(), GpsOdometerService.class);
        intent.setAction(GpsOdometerService.ACTION_PAUSE);
        getContext().startService(intent);

        GpsOdometerService.OdometerState st = GpsOdometerService.readState(getContext());
        st.isPaused = true;
        call.resolve(stateToJSObject(st));
    }

    @PluginMethod
    public void resume(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Permissão de localização necessária para retomar o GPS.");
            return;
        }
        Intent intent = new Intent(getContext(), GpsOdometerService.class);
        intent.setAction(GpsOdometerService.ACTION_RESUME);
        ContextCompat.startForegroundService(getContext(), intent);

        GpsOdometerService.OdometerState st = GpsOdometerService.readState(getContext());
        st.isPaused = false;
        call.resolve(stateToJSObject(st));
    }

    @PluginMethod
    public void stop(PluginCall call) {
        GpsOdometerService.OdometerState finalState = GpsOdometerService.readState(getContext());
        long finalElapsed = finalState.getElapsedMs();
        JSObject result = stateToJSObject(finalState);
        result.put("isTracking", false);
        result.put("isPaused", false);
        result.put("elapsedMs", finalElapsed);
        result.put("endedAt", System.currentTimeMillis());

        Intent intent = new Intent(getContext(), GpsOdometerService.class);
        intent.setAction(GpsOdometerService.ACTION_STOP);
        getContext().startService(intent);

        call.resolve(result);
    }

    @PluginMethod
    public void reset(PluginCall call) {
        Intent intent = new Intent(getContext(), GpsOdometerService.class);
        intent.setAction(GpsOdometerService.ACTION_RESET);
        getContext().startService(intent);
        GpsOdometerService.clearState(getContext());
        call.resolve(stateToJSObject(GpsOdometerService.readState(getContext())));
    }

    @PluginMethod
    public void openLocationSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }
}
