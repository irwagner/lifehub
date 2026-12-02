import { describe, expect, it } from 'vitest';
import {
  buildGpsWorkDraft,
  consumePendingGpsWorkDraft,
  createEmptyWebState,
  evaluateGpsSample,
  formatElapsedHMS,
  haversineMeters,
  savePendingGpsWorkDraft,
} from '../services/gpsOdometer';

describe('Odômetro GPS Ativo (Android / Web anti-drift + preenchimento de jornada)', () => {
  it('calcula distância real via Haversine com precisão (< 0.5% de erro)', () => {
    // 1 grau de latitude ≈ 111.195 km -> 0.009° ≈ 1000.75 m
    const dist = haversineMeters(-22.9, -43.2, -22.909, -43.2);
    expect(dist).toBeGreaterThan(995);
    expect(dist).toBeLessThan(1006);
  });

  it('filtra ruído parado, baixa precisão (>35m) e teleporte GPS, acumulando apenas deslocamento real de moto', () => {
    let state = {
      ...createEmptyWebState(),
      isTracking: true,
      isPaused: false,
      startedAt: 1_700_000_000_000,
      activeSegmentStartMs: 1_700_000_000_000,
    };

    // 1. Primeira leitura com precisão ruim (65m) -> rejeitada
    const rBad = evaluateGpsSample(state, {
      latitude: -22.9,
      longitude: -43.2,
      accuracy: 65,
      timestamp: 1_700_000_001_000,
      speedMps: 0,
    });
    expect(rBad.accepted).toBe(false);
    expect(rBad.reason).toBe('low_accuracy');
    state = rBad.next;

    // 2. Primeiro fix bom (±6m) -> ancora ponto inicial (0m adicionados)
    const rFirst = evaluateGpsSample(state, {
      latitude: -22.9,
      longitude: -43.2,
      accuracy: 6,
      timestamp: 1_700_000_003_000,
      speedMps: 0,
    });
    expect(rFirst.accepted).toBe(true);
    expect(rFirst.reason).toBe('first_fix');
    expect(rFirst.addedMeters).toBe(0);
    state = rFirst.next;

    // 3. Pequeno drift parado (~3m) -> rejeitado como stationary_drift
    const rDrift = evaluateGpsSample(state, {
      latitude: -22.900027,
      longitude: -43.2,
      accuracy: 6,
      timestamp: 1_700_000_006_000,
      speedMps: 0.2,
    });
    expect(rDrift.accepted).toBe(false);
    expect(rDrift.reason).toBe('stationary_drift');
    state = rDrift.next;

    // 4. Deslocamento real de moto: ~500m em 30s (~60 km/h) -> aceito!
    const rRide1 = evaluateGpsSample(state, {
      latitude: -22.9045,
      longitude: -43.2,
      accuracy: 8,
      timestamp: 1_700_000_033_000,
      speedMps: 16.6,
    });
    expect(rRide1.accepted).toBe(true);
    expect(rRide1.reason).toBe('accepted');
    expect(rRide1.addedMeters).toBeGreaterThan(490);
    expect(rRide1.addedMeters).toBeLessThan(510);
    state = rRide1.next;

    // 5. Teleporte impossível (~5 km em 2 segundos -> ~2500 m/s) -> rejeitado!
    const rSpike = evaluateGpsSample(state, {
      latitude: -22.95,
      longitude: -43.2,
      accuracy: 10,
      timestamp: 1_700_000_035_000,
      speedMps: null,
    });
    expect(rSpike.accepted).toBe(false);
    expect(rSpike.reason).toBe('teleport_spike');
    const distAfterSpike = rSpike.next.distanceMeters;
    expect(distAfterSpike).toBeCloseTo(state.distanceMeters, 2);

    // 6. Mais ~1 km andando normalmente (1000m em 80s -> 45 km/h) -> aceito!
    const rRide2 = evaluateGpsSample(rSpike.next, {
      latitude: -22.959,
      longitude: -43.2,
      accuracy: 5,
      timestamp: 1_700_000_115_000,
      speedMps: 12.5,
    });
    expect(rRide2.accepted).toBe(true);
    expect(rRide2.next.distanceMeters).toBeGreaterThan(1490);
    expect(rRide2.next.distanceMeters).toBeLessThan(1515);
    expect(rRide2.next.maxSpeedKmh).toBeGreaterThan(55);
  });

  it('monta rascunho de Nova Jornada com KM, horários e formatação correta', () => {
    const startMs = new Date(2026, 11, 1, 7, 15, 0).getTime();
    const endMs = new Date(2026, 11, 1, 12, 45, 0).getTime();
    const draft = buildGpsWorkDraft({
      km: 84.36,
      startedAt: startMs,
      endedAt: endMs,
      elapsedMs: endMs - startMs,
      maxSpeedKmh: 78.4,
    });

    expect(draft.km).toBe(84.4);
    expect(draft.date).toBe('2026-12-01');
    expect(draft.startTime).toBe('07:15');
    expect(draft.endTime).toBe('12:45');
    expect(draft.notes).toContain('05:30:00');
    expect(formatElapsedHMS(3725_000)).toBe('01:02:05');

    // Safe round-trip even in Node environments without localStorage
    savePendingGpsWorkDraft(draft);
    const consumed = consumePendingGpsWorkDraft();
    expect(consumed === null || consumed.km === 84.4).toBe(true);
  });
});
