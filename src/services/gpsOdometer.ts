import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export type GpsOdometerMode = 'android_foreground' | 'web_geolocation' | 'unavailable';

export interface GpsOdometerState {
  isTracking: boolean;
  isPaused: boolean;
  distanceMeters: number;
  km: number;
  startedAt: number;
  elapsedMs: number;
  currentSpeedKmh: number;
  maxSpeedKmh: number;
  lastAccuracyM: number;
  pointsCount: number;
  lastFixAt: number;
  mode: GpsOdometerMode;
  gpsEnabled: boolean;
  permissionGranted: boolean;
}

export interface GpsOdometerStopResult extends GpsOdometerState {
  endedAt: number;
}

export interface PendingGpsWorkDraft {
  km: number;
  date: string;
  startTime: string;
  endTime: string;
  elapsedMs: number;
  maxSpeedKmh: number;
  notes: string;
}

export interface GpsSampleInput {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: number;
  speedMps?: number | null;
}

export interface WebOdometerInternalState {
  isTracking: boolean;
  isPaused: boolean;
  distanceMeters: number;
  startedAt: number;
  accumulatedActiveMs: number;
  activeSegmentStartMs: number;
  currentSpeedKmh: number;
  maxSpeedKmh: number;
  lastAccuracyM: number;
  pointsCount: number;
  lastFixAt: number;
  lastLat: number | null;
  lastLng: number | null;
  lastTimeMs: number;
}

export interface EvaluateSampleResult {
  next: WebOdometerInternalState;
  accepted: boolean;
  addedMeters: number;
  reason: 'accepted' | 'first_fix' | 'not_tracking' | 'low_accuracy' | 'stationary_drift' | 'teleport_spike';
}

interface NativeGpsOdometerPlugin {
  getStatus(): Promise<GpsOdometerState>;
  start(): Promise<GpsOdometerState>;
  pause(): Promise<GpsOdometerState>;
  resume(): Promise<GpsOdometerState>;
  stop(): Promise<GpsOdometerStopResult>;
  reset(): Promise<GpsOdometerState>;
  openLocationSettings(): Promise<void>;
  addListener(
    eventName: 'odometerUpdate',
    listenerFunc: (state: GpsOdometerState) => void,
  ): Promise<PluginListenerHandle>;
}

const NativeGpsOdometer = registerPlugin<NativeGpsOdometerPlugin>('GpsOdometer');

const WEB_STORAGE_KEY = 'lifehub_web_gps_odometer_v1';
const PENDING_DRAFT_KEY = 'lifehub_pending_gps_work_draft_v1';

// Same anti-drift calibration as Android GpsOdometerService.java
export const MAX_ACCEPTED_ACCURACY_M = 35;
export const MIN_SEGMENT_METERS = 8;
export const MAX_IMPLIED_SPEED_MPS = 55; // ~198 km/h
export const MIN_MOVING_SPEED_MPS = 0.8; // ~2.9 km/h

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function createEmptyWebState(): WebOdometerInternalState {
  return {
    isTracking: false,
    isPaused: false,
    distanceMeters: 0,
    startedAt: 0,
    accumulatedActiveMs: 0,
    activeSegmentStartMs: 0,
    currentSpeedKmh: 0,
    maxSpeedKmh: 0,
    lastAccuracyM: 0,
    pointsCount: 0,
    lastFixAt: 0,
    lastLat: null,
    lastLng: null,
    lastTimeMs: 0,
  };
}

/**
 * Pure anti-drift GPS sample processor (used by Web/PWA fallback and unit tests,
 * mirroring the exact rules of native Android GpsOdometerService.java).
 */
export function evaluateGpsSample(
  prev: WebOdometerInternalState,
  sample: GpsSampleInput,
): EvaluateSampleResult {
  if (!prev.isTracking || prev.isPaused) {
    return { next: prev, accepted: false, addedMeters: 0, reason: 'not_tracking' };
  }

  const accuracy = Number.isFinite(sample.accuracy) ? sample.accuracy : 999;
  const baseNext: WebOdometerInternalState = {
    ...prev,
    lastAccuracyM: Math.round(accuracy * 10) / 10,
    lastFixAt: sample.timestamp,
  };

  if (accuracy > MAX_ACCEPTED_ACCURACY_M) {
    return { next: baseNext, accepted: false, addedMeters: 0, reason: 'low_accuracy' };
  }

  const reportedSpeedMps =
    typeof sample.speedMps === 'number' && Number.isFinite(sample.speedMps) && sample.speedMps >= 0
      ? sample.speedMps
      : -1;

  if (prev.lastLat === null || prev.lastLng === null) {
    return {
      next: {
        ...baseNext,
        lastLat: sample.latitude,
        lastLng: sample.longitude,
        lastTimeMs: sample.timestamp,
        pointsCount: prev.pointsCount + 1,
        currentSpeedKmh:
          reportedSpeedMps >= 0 ? Math.round(reportedSpeedMps * 3.6 * 10) / 10 : prev.currentSpeedKmh,
      },
      accepted: true,
      addedMeters: 0,
      reason: 'first_fix',
    };
  }

  const distMeters = haversineMeters(
    prev.lastLat,
    prev.lastLng,
    sample.latitude,
    sample.longitude,
  );
  const dtMs = Math.max(500, sample.timestamp - prev.lastTimeMs);
  const impliedSpeedMps = distMeters / (dtMs / 1000);
  const minThreshold = Math.max(MIN_SEGMENT_METERS, accuracy * 0.5);

  if (distMeters < minThreshold) {
    return {
      next: {
        ...baseNext,
        currentSpeedKmh:
          reportedSpeedMps >= 0 && reportedSpeedMps < MIN_MOVING_SPEED_MPS
            ? 0
            : baseNext.currentSpeedKmh,
      },
      accepted: false,
      addedMeters: 0,
      reason: 'stationary_drift',
    };
  }

  if (reportedSpeedMps >= 0 && reportedSpeedMps < MIN_MOVING_SPEED_MPS && distMeters < 20) {
    return {
      next: { ...baseNext, currentSpeedKmh: 0 },
      accepted: false,
      addedMeters: 0,
      reason: 'stationary_drift',
    };
  }

  if (impliedSpeedMps > MAX_IMPLIED_SPEED_MPS) {
    return {
      next: {
        ...baseNext,
        lastLat: sample.latitude,
        lastLng: sample.longitude,
        lastTimeMs: sample.timestamp,
      },
      accepted: false,
      addedMeters: 0,
      reason: 'teleport_spike',
    };
  }

  const speedMps = reportedSpeedMps >= 0 ? reportedSpeedMps : impliedSpeedMps;
  const speedKmh = Math.round(speedMps * 3.6 * 10) / 10;
  const nextDistance = prev.distanceMeters + distMeters;

  return {
    next: {
      ...baseNext,
      distanceMeters: nextDistance,
      pointsCount: prev.pointsCount + 1,
      currentSpeedKmh: speedKmh,
      maxSpeedKmh: speedKmh > prev.maxSpeedKmh && speedKmh <= 198 ? speedKmh : prev.maxSpeedKmh,
      lastLat: sample.latitude,
      lastLng: sample.longitude,
      lastTimeMs: sample.timestamp,
    },
    accepted: true,
    addedMeters: distMeters,
    reason: 'accepted',
  };
}

export function formatElapsedHMS(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatTimeHHMM(epochMs: number): string {
  const d = new Date(epochMs || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatLocalDateISO(epochMs: number): string {
  const d = new Date(epochMs || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildGpsWorkDraft(stopRes: {
  km: number;
  startedAt: number;
  endedAt?: number;
  elapsedMs: number;
  maxSpeedKmh: number;
}): PendingGpsWorkDraft {
  const endMs = stopRes.endedAt || Date.now();
  const startMs = stopRes.startedAt || Math.max(0, endMs - stopRes.elapsedMs);
  const roundedKm = Math.round(stopRes.km * 10) / 10;
  const startTime = formatTimeHHMM(startMs);
  let endTime = formatTimeHHMM(endMs);
  if (endTime <= startTime) {
    // Ensure endTime > startTime for very short tests
    const plusOne = new Date(startMs + 60_000);
    endTime = `${String(plusOne.getHours()).padStart(2, '0')}:${String(plusOne.getMinutes()).padStart(2, '0')}`;
  }
  return {
    km: roundedKm,
    date: formatLocalDateISO(startMs),
    startTime,
    endTime,
    elapsedMs: stopRes.elapsedMs,
    maxSpeedKmh: Math.round(stopRes.maxSpeedKmh),
    notes: `KM medido via GPS Ativo LifeHub (${formatElapsedHMS(stopRes.elapsedMs)})`,
  };
}

export function savePendingGpsWorkDraft(draft: PendingGpsWorkDraft): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PENDING_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // ignore
  }
}

export function consumePendingGpsWorkDraft(): PendingGpsWorkDraft | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PENDING_DRAFT_KEY);
    if (!raw) return null;
    localStorage.removeItem(PENDING_DRAFT_KEY);
    return JSON.parse(raw) as PendingGpsWorkDraft;
  } catch {
    return null;
  }
}

function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

function hasBrowserGeolocation(): boolean {
  return typeof navigator !== 'undefined' && 'geolocation' in navigator;
}

function readWebInternalState(): WebOdometerInternalState {
  try {
    if (typeof localStorage === 'undefined') return createEmptyWebState();
    const raw = localStorage.getItem(WEB_STORAGE_KEY);
    if (!raw) return createEmptyWebState();
    return { ...createEmptyWebState(), ...JSON.parse(raw) };
  } catch {
    return createEmptyWebState();
  }
}

function saveWebInternalState(st: WebOdometerInternalState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(st));
  } catch {
    // ignore
  }
}

function webInternalToPublic(st: WebOdometerInternalState): GpsOdometerState {
  let elapsed = st.accumulatedActiveMs;
  if (st.isTracking && !st.isPaused && st.activeSegmentStartMs > 0) {
    elapsed += Math.max(0, Date.now() - st.activeSegmentStartMs);
  }
  const available = hasBrowserGeolocation();
  return {
    isTracking: st.isTracking,
    isPaused: st.isPaused,
    distanceMeters: Math.round(st.distanceMeters * 10) / 10,
    km: Math.round((st.distanceMeters / 1000) * 100) / 100,
    startedAt: st.startedAt,
    elapsedMs: elapsed,
    currentSpeedKmh: st.currentSpeedKmh,
    maxSpeedKmh: st.maxSpeedKmh,
    lastAccuracyM: st.lastAccuracyM,
    pointsCount: st.pointsCount,
    lastFixAt: st.lastFixAt,
    mode: available ? 'web_geolocation' : 'unavailable',
    gpsEnabled: available,
    permissionGranted: available,
  };
}

type StateListener = (state: GpsOdometerState) => void;

class GpsOdometerController {
  private listeners = new Set<StateListener>();
  private nativeHandle: PluginListenerHandle | null = null;
  private webWatchId: number | null = null;
  private webState: WebOdometerInternalState = readWebInternalState();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private lastKnownState: GpsOdometerState | null = null;

  constructor() {
    // If browser was reloaded while web GPS was active, re-attach watch automatically
    if (!isAndroidNative() && this.webState.isTracking && !this.webState.isPaused) {
      this.startWebWatch();
    }
  }

  private emit(state: GpsOdometerState): void {
    this.lastKnownState = state;
    for (const fn of this.listeners) {
      try {
        fn(state);
      } catch {
        // ignore listener error
      }
    }
  }

  private ensureTicker(active: boolean): void {
    if (active && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        if (isAndroidNative()) {
          void this.getStatus().then((st) => this.emit(st)).catch(() => {});
        } else {
          this.emit(webInternalToPublic(this.webState));
        }
      }, 1500);
    } else if (!active && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private startWebWatch(): void {
    if (!hasBrowserGeolocation() || this.webWatchId !== null) return;
    this.webWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const res = evaluateGpsSample(this.webState, {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          timestamp: pos.timestamp || Date.now(),
          speedMps: pos.coords.speed,
        });
        this.webState = res.next;
        saveWebInternalState(this.webState);
        this.emit(webInternalToPublic(this.webState));
      },
      () => {
        // Silent retry on temporary GPS drop
      },
      {
        enableHighAccuracy: true,
        maximumAge: 2000,
        timeout: 15000,
      },
    );
    this.ensureTicker(true);
  }

  private stopWebWatch(): void {
    if (this.webWatchId !== null && hasBrowserGeolocation()) {
      navigator.geolocation.clearWatch(this.webWatchId);
    }
    this.webWatchId = null;
  }

  async subscribe(listener: StateListener): Promise<() => void> {
    this.listeners.add(listener);

    if (isAndroidNative() && !this.nativeHandle) {
      try {
        this.nativeHandle = await NativeGpsOdometer.addListener('odometerUpdate', (st) => {
          this.ensureTicker(st.isTracking && !st.isPaused);
          this.emit(st);
        });
      } catch {
        // fallback polling via getStatus
      }
    }

    const current = await this.getStatus();
    listener(current);
    this.ensureTicker(current.isTracking && !current.isPaused);

    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.ensureTicker(false);
        if (this.nativeHandle) {
          void this.nativeHandle.remove().catch(() => {});
          this.nativeHandle = null;
        }
      }
    };
  }

  getCachedState(): GpsOdometerState | null {
    return this.lastKnownState;
  }

  async getStatus(): Promise<GpsOdometerState> {
    if (isAndroidNative()) {
      const st = await NativeGpsOdometer.getStatus();
      this.lastKnownState = st;
      return st;
    }
    const pub = webInternalToPublic(this.webState);
    this.lastKnownState = pub;
    return pub;
  }

  async start(): Promise<GpsOdometerState> {
    if (isAndroidNative()) {
      const st = await NativeGpsOdometer.start();
      this.ensureTicker(true);
      this.emit(st);
      return st;
    }
    if (!hasBrowserGeolocation()) {
      throw new Error('Este dispositivo não possui GPS disponível.');
    }
    const now = Date.now();
    this.webState = {
      ...createEmptyWebState(),
      isTracking: true,
      isPaused: false,
      startedAt: now,
      activeSegmentStartMs: now,
    };
    saveWebInternalState(this.webState);
    this.startWebWatch();
    const pub = webInternalToPublic(this.webState);
    this.emit(pub);
    return pub;
  }

  async pause(): Promise<GpsOdometerState> {
    if (isAndroidNative()) {
      const st = await NativeGpsOdometer.pause();
      this.ensureTicker(false);
      this.emit(st);
      return st;
    }
    if (this.webState.isTracking && !this.webState.isPaused) {
      const delta =
        this.webState.activeSegmentStartMs > 0
          ? Math.max(0, Date.now() - this.webState.activeSegmentStartMs)
          : 0;
      this.webState = {
        ...this.webState,
        isPaused: true,
        accumulatedActiveMs: this.webState.accumulatedActiveMs + delta,
        activeSegmentStartMs: 0,
        currentSpeedKmh: 0,
        lastLat: null,
        lastLng: null,
      };
      saveWebInternalState(this.webState);
      this.stopWebWatch();
      this.ensureTicker(false);
    }
    const pub = webInternalToPublic(this.webState);
    this.emit(pub);
    return pub;
  }

  async resume(): Promise<GpsOdometerState> {
    if (isAndroidNative()) {
      const st = await NativeGpsOdometer.resume();
      this.ensureTicker(true);
      this.emit(st);
      return st;
    }
    if (this.webState.isTracking && this.webState.isPaused) {
      this.webState = {
        ...this.webState,
        isPaused: false,
        activeSegmentStartMs: Date.now(),
        lastLat: null,
        lastLng: null,
      };
      saveWebInternalState(this.webState);
      this.startWebWatch();
    }
    const pub = webInternalToPublic(this.webState);
    this.emit(pub);
    return pub;
  }

  async stop(): Promise<GpsOdometerStopResult> {
    if (isAndroidNative()) {
      const res = await NativeGpsOdometer.stop();
      this.ensureTicker(false);
      this.emit(res);
      return res;
    }
    const now = Date.now();
    const delta =
      this.webState.isTracking && !this.webState.isPaused && this.webState.activeSegmentStartMs > 0
        ? Math.max(0, now - this.webState.activeSegmentStartMs)
        : 0;
    const finalInternal: WebOdometerInternalState = {
      ...this.webState,
      isTracking: false,
      isPaused: false,
      accumulatedActiveMs: this.webState.accumulatedActiveMs + delta,
      activeSegmentStartMs: 0,
      currentSpeedKmh: 0,
      lastLat: null,
      lastLng: null,
    };
    this.stopWebWatch();
    this.ensureTicker(false);
    this.webState = finalInternal;
    saveWebInternalState(finalInternal);
    const result: GpsOdometerStopResult = {
      ...webInternalToPublic(finalInternal),
      endedAt: now,
    };
    this.emit(result);
    return result;
  }

  async reset(): Promise<GpsOdometerState> {
    if (isAndroidNative()) {
      const st = await NativeGpsOdometer.reset();
      this.ensureTicker(false);
      this.emit(st);
      return st;
    }
    this.stopWebWatch();
    this.ensureTicker(false);
    this.webState = createEmptyWebState();
    saveWebInternalState(this.webState);
    const pub = webInternalToPublic(this.webState);
    this.emit(pub);
    return pub;
  }

  async openLocationSettings(): Promise<void> {
    if (isAndroidNative()) {
      await NativeGpsOdometer.openLocationSettings();
    }
  }
}

export const gpsOdometer = new GpsOdometerController();
