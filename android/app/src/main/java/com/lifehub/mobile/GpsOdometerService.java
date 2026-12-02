package com.lifehub.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.util.Locale;

/**
 * Native Android Foreground Service that continuously measures motorcycle/vehicle distance (km)
 * via GPS even while the screen is locked or Uber Moto / 99Moto is in the foreground.
 */
public class GpsOdometerService extends Service implements LocationListener {

    public static final String ACTION_START = "com.lifehub.mobile.GPS_START";
    public static final String ACTION_PAUSE = "com.lifehub.mobile.GPS_PAUSE";
    public static final String ACTION_RESUME = "com.lifehub.mobile.GPS_RESUME";
    public static final String ACTION_STOP = "com.lifehub.mobile.GPS_STOP";
    public static final String ACTION_RESET = "com.lifehub.mobile.GPS_RESET";

    public static final String PREFS_NAME = "lifehub_gps_odometer";
    private static final String CHANNEL_ID = "lifehub_gps_odometer_channel";
    private static final int NOTIFICATION_ID = 4207;

    // Anti-drift calibration for city/highway motorcycle riding
    private static final float MAX_ACCEPTED_ACCURACY_M = 35.0f;
    private static final double MIN_SEGMENT_METERS = 8.0;
    private static final double MAX_IMPLIED_SPEED_MPS = 55.0; // ~198 km/h anti-teleport
    private static final float MIN_MOVING_SPEED_MPS = 0.8f; // ~2.9 km/h

    public interface UpdateListener {
        void onStateChanged(OdometerState state);
    }

    public static class OdometerState {
        public boolean isTracking;
        public boolean isPaused;
        public double distanceMeters;
        public long startedAtMs;
        public long accumulatedActiveMs;
        public long activeSegmentStartMs;
        public double currentSpeedKmh;
        public double maxSpeedKmh;
        public double lastAccuracyM;
        public int pointsCount;
        public long lastFixAtMs;

        public long getElapsedMs() {
            long total = accumulatedActiveMs;
            if (isTracking && !isPaused && activeSegmentStartMs > 0) {
                long delta = System.currentTimeMillis() - activeSegmentStartMs;
                if (delta > 0) total += delta;
            }
            return total;
        }
    }

    private static volatile UpdateListener activeListener;
    private LocationManager locationManager;
    private Location lastAcceptedLocation;
    private boolean isLocationRegistered = false;
    private final Handler notifHandler = new Handler(Looper.getMainLooper());

    private final Runnable notifTicker = new Runnable() {
        @Override
        public void run() {
            OdometerState st = readState(GpsOdometerService.this);
            if (!st.isTracking) return;
            updateNotification(st);
            notifyListener(st);
            notifHandler.postDelayed(this, 2000);
        }
    };

    public static void setUpdateListener(UpdateListener listener) {
        activeListener = listener;
    }

    public static OdometerState readState(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        OdometerState st = new OdometerState();
        st.isTracking = prefs.getBoolean("isTracking", false);
        st.isPaused = prefs.getBoolean("isPaused", false);
        st.distanceMeters = Double.longBitsToDouble(
            prefs.getLong("distanceMetersBits", Double.doubleToLongBits(0.0))
        );
        st.startedAtMs = prefs.getLong("startedAtMs", 0L);
        st.accumulatedActiveMs = prefs.getLong("accumulatedActiveMs", 0L);
        st.activeSegmentStartMs = prefs.getLong("activeSegmentStartMs", 0L);
        st.currentSpeedKmh = Double.longBitsToDouble(
            prefs.getLong("currentSpeedKmhBits", Double.doubleToLongBits(0.0))
        );
        st.maxSpeedKmh = Double.longBitsToDouble(
            prefs.getLong("maxSpeedKmhBits", Double.doubleToLongBits(0.0))
        );
        st.lastAccuracyM = Double.longBitsToDouble(
            prefs.getLong("lastAccuracyMBits", Double.doubleToLongBits(0.0))
        );
        st.pointsCount = prefs.getInt("pointsCount", 0);
        st.lastFixAtMs = prefs.getLong("lastFixAtMs", 0L);
        return st;
    }

    public static void saveState(Context context, OdometerState st) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs
            .edit()
            .putBoolean("isTracking", st.isTracking)
            .putBoolean("isPaused", st.isPaused)
            .putLong("distanceMetersBits", Double.doubleToLongBits(st.distanceMeters))
            .putLong("startedAtMs", st.startedAtMs)
            .putLong("accumulatedActiveMs", st.accumulatedActiveMs)
            .putLong("activeSegmentStartMs", st.activeSegmentStartMs)
            .putLong("currentSpeedKmhBits", Double.doubleToLongBits(st.currentSpeedKmh))
            .putLong("maxSpeedKmhBits", Double.doubleToLongBits(st.maxSpeedKmh))
            .putLong("lastAccuracyMBits", Double.doubleToLongBits(st.lastAccuracyM))
            .putInt("pointsCount", st.pointsCount)
            .putLong("lastFixAtMs", st.lastFixAtMs)
            .apply();
    }

    public static void clearState(Context context) {
        OdometerState empty = new OdometerState();
        saveState(context, empty);
    }

    private static void notifyListener(OdometerState st) {
        UpdateListener listener = activeListener;
        if (listener != null) {
            listener.onStateChanged(st);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_RESUME;
        if (action == null) action = ACTION_RESUME;

        if (ACTION_STOP.equals(action) || ACTION_RESET.equals(action)) {
            stopTrackingInternal();
            if (ACTION_RESET.equals(action)) {
                clearState(this);
            } else {
                OdometerState st = readState(this);
                if (st.isTracking && !st.isPaused && st.activeSegmentStartMs > 0) {
                    long delta = System.currentTimeMillis() - st.activeSegmentStartMs;
                    if (delta > 0) st.accumulatedActiveMs += delta;
                }
                st.isTracking = false;
                st.isPaused = false;
                st.activeSegmentStartMs = 0L;
                st.currentSpeedKmh = 0.0;
                saveState(this, st);
            }
            notifyListener(readState(this));
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        // Android 14+ requires location permission BEFORE calling startForeground with LOCATION type
        if (!hasLocationPermission()) {
            stopSelf();
            return START_NOT_STICKY;
        }

        OdometerState st = readState(this);
        long now = System.currentTimeMillis();

        if (ACTION_START.equals(action)) {
            st = new OdometerState();
            st.isTracking = true;
            st.isPaused = false;
            st.startedAtMs = now;
            st.activeSegmentStartMs = now;
            lastAcceptedLocation = null;
            saveState(this, st);
            startForegroundWithNotif(st);
            registerLocationUpdates();
            startNotifTicker();
        } else if (ACTION_PAUSE.equals(action)) {
            if (st.isTracking && !st.isPaused) {
                if (st.activeSegmentStartMs > 0) {
                    long delta = now - st.activeSegmentStartMs;
                    if (delta > 0) st.accumulatedActiveMs += delta;
                }
                st.isPaused = true;
                st.activeSegmentStartMs = 0L;
                st.currentSpeedKmh = 0.0;
                lastAcceptedLocation = null;
                saveState(this, st);
                unregisterLocationUpdates();
                startForegroundWithNotif(st);
            }
        } else if (ACTION_RESUME.equals(action)) {
            if (!st.isTracking) {
                // Service restarted by OS (START_STICKY) when already stopped
                stopSelf();
                return START_NOT_STICKY;
            }
            if (st.isPaused) {
                st.isPaused = false;
                st.activeSegmentStartMs = now;
                lastAcceptedLocation = null;
                saveState(this, st);
            }
            startForegroundWithNotif(st);
            registerLocationUpdates();
            startNotifTicker();
        }

        notifyListener(st);
        return START_STICKY;
    }

    private boolean hasLocationPermission() {
        return (
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
        );
    }

    private void startForegroundWithNotif(OdometerState st) {
        Notification notification = buildNotification(st);
        int fgType = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            fgType = ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgType);
    }

    private void registerLocationUpdates() {
        if (locationManager == null || isLocationRegistered || !hasLocationPermission()) return;
        try {
            boolean requested = false;
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(
                    LocationManager.GPS_PROVIDER,
                    2000L,
                    3.0f,
                    this,
                    Looper.getMainLooper()
                );
                requested = true;
            }
            // Android 12+ fused provider fallback when available
            if (
                !requested &&
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                locationManager.hasProvider(LocationManager.FUSED_PROVIDER)
            ) {
                locationManager.requestLocationUpdates(
                    LocationManager.FUSED_PROVIDER,
                    2000L,
                    3.0f,
                    this,
                    Looper.getMainLooper()
                );
                requested = true;
            }
            if (!requested && locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(
                    LocationManager.NETWORK_PROVIDER,
                    3000L,
                    5.0f,
                    this,
                    Looper.getMainLooper()
                );
                requested = true;
            }
            isLocationRegistered = requested;
        } catch (SecurityException ignored) {
            isLocationRegistered = false;
        }
    }

    private void unregisterLocationUpdates() {
        if (locationManager != null && isLocationRegistered) {
            try {
                locationManager.removeUpdates(this);
            } catch (Exception ignored) {
                // ignore
            }
        }
        isLocationRegistered = false;
    }

    private void startNotifTicker() {
        notifHandler.removeCallbacks(notifTicker);
        notifHandler.postDelayed(notifTicker, 2000);
    }

    private void stopTrackingInternal() {
        notifHandler.removeCallbacks(notifTicker);
        unregisterLocationUpdates();
        lastAcceptedLocation = null;
    }

    @Override
    public void onLocationChanged(Location location) {
        if (location == null) return;
        OdometerState st = readState(this);
        if (!st.isTracking || st.isPaused) return;

        float accuracy = location.hasAccuracy() ? location.getAccuracy() : 999f;
        st.lastAccuracyM = accuracy;
        st.lastFixAtMs = System.currentTimeMillis();

        // Reject noisy fixes
        if (accuracy > MAX_ACCEPTED_ACCURACY_M) {
            saveState(this, st);
            notifyListener(st);
            return;
        }

        double reportedSpeedMps = location.hasSpeed() ? Math.max(0.0, location.getSpeed()) : -1.0;

        if (lastAcceptedLocation == null) {
            lastAcceptedLocation = location;
            st.pointsCount += 1;
            if (reportedSpeedMps >= 0) {
                st.currentSpeedKmh = Math.round(reportedSpeedMps * 3.6 * 10.0) / 10.0;
            }
            saveState(this, st);
            updateNotification(st);
            notifyListener(st);
            return;
        }

        double distMeters = haversineMeters(
            lastAcceptedLocation.getLatitude(),
            lastAcceptedLocation.getLongitude(),
            location.getLatitude(),
            location.getLongitude()
        );

        long dtMs = Math.max(500L, location.getTime() - lastAcceptedLocation.getTime());
        double dtSec = dtMs / 1000.0;
        double impliedSpeedMps = distMeters / dtSec;

        // Dynamic anti-drift threshold
        double minThreshold = Math.max(MIN_SEGMENT_METERS, accuracy * 0.5);

        // Reject stationary jitter
        if (distMeters < minThreshold) {
            if (reportedSpeedMps >= 0 && reportedSpeedMps < MIN_MOVING_SPEED_MPS) {
                st.currentSpeedKmh = 0.0;
            }
            saveState(this, st);
            notifyListener(st);
            return;
        }

        if (reportedSpeedMps >= 0 && reportedSpeedMps < MIN_MOVING_SPEED_MPS && distMeters < 20.0) {
            st.currentSpeedKmh = 0.0;
            saveState(this, st);
            notifyListener(st);
            return;
        }

        // Reject GPS teleport spikes
        if (impliedSpeedMps > MAX_IMPLIED_SPEED_MPS) {
            lastAcceptedLocation = location;
            saveState(this, st);
            notifyListener(st);
            return;
        }

        st.distanceMeters += distMeters;
        st.pointsCount += 1;
        double speedMps = reportedSpeedMps >= 0 ? reportedSpeedMps : impliedSpeedMps;
        double speedKmh = Math.round(speedMps * 3.6 * 10.0) / 10.0;
        st.currentSpeedKmh = speedKmh;
        if (speedKmh > st.maxSpeedKmh && speedKmh <= 198.0) {
            st.maxSpeedKmh = speedKmh;
        }

        lastAcceptedLocation = location;
        saveState(this, st);
        updateNotification(st);
        notifyListener(st);
    }

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(String provider) {
        if (!isLocationRegistered) {
            registerLocationUpdates();
        }
    }

    @Override
    public void onProviderDisabled(String provider) {}

    private static double haversineMeters(double lat1, double lon1, double lat2, double lon2) {
        final double R = 6371000.0;
        double dLat = Math.toRadians(lat2 - lat1);
        double dLon = Math.toRadians(lon2 - lon1);
        double a =
            Math.sin(dLat / 2.0) * Math.sin(dLat / 2.0) +
            Math.cos(Math.toRadians(lat1)) *
                Math.cos(Math.toRadians(lat2)) *
                Math.sin(dLon / 2.0) *
                Math.sin(dLon / 2.0);
        double c = 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1.0 - a));
        return R * c;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Odômetro GPS Ativo",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Calcula os km rodados em segundo plano enquanto você trabalha.");
            channel.setShowBadge(false);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildNotification(OdometerState st) {
        double km = st.distanceMeters / 1000.0;
        long totalSec = st.getElapsedMs() / 1000L;
        long hrs = totalSec / 3600L;
        long mins = (totalSec % 3600L) / 60L;
        long secs = totalSec % 60L;
        String elapsed = String.format(Locale.US, "%02d:%02d:%02d", hrs, mins, secs);

        Locale ptBR = Locale.forLanguageTag("pt-BR");
        String title = String.format(
            ptBR,
            st.isPaused ? "LifeHub GPS Pausado · %.1f km" : "LifeHub GPS Ativo · %.1f km",
            km
        );
        String body = String.format(
            ptBR,
            "Tempo: %s · %.0f km/h · Toque para abrir",
            elapsed,
            st.currentSpeedKmh
        );

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent openPending = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Intent toggleIntent = new Intent(this, GpsOdometerService.class);
        toggleIntent.setAction(st.isPaused ? ACTION_RESUME : ACTION_PAUSE);
        PendingIntent togglePending = PendingIntent.getService(this, 1, toggleIntent, piFlags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setContentIntent(openPending)
            .addAction(
                0,
                st.isPaused ? "Retomar" : "Pausar",
                togglePending
            );

        return builder.build();
    }

    private void updateNotification(OdometerState st) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification(st));
        }
    }

    @Override
    public void onDestroy() {
        stopTrackingInternal();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
