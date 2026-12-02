import React, { useEffect, useState } from 'react';
import {
  Gauge,
  Navigation,
  Pause,
  Play,
  RotateCcw,
  Save,
  Satellite,
  Settings2,
  Square,
} from 'lucide-react';
import {
  buildGpsWorkDraft,
  formatElapsedHMS,
  gpsOdometer,
  savePendingGpsWorkDraft,
  type GpsOdometerState,
  type PendingGpsWorkDraft,
} from '../services/gpsOdometer';
import { formatNumber } from '../utils/format';

interface GpsOdometerCardProps {
  onFinishToWorkSession: (draft: PendingGpsWorkDraft) => void;
  onNotify: (text: string, kind?: 'success' | 'error' | 'info') => void;
  compact?: boolean;
}

export const GpsOdometerCard: React.FC<GpsOdometerCardProps> = ({
  onFinishToWorkSession,
  onNotify,
  compact = false,
}) => {
  const [state, setState] = useState<GpsOdometerState | null>(() => gpsOdometer.getCachedState());
  const [busy, setBusy] = useState(false);
  const [gpsOffHint, setGpsOffHint] = useState(false);

  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let mounted = true;
    void gpsOdometer.subscribe((st) => {
      if (mounted) setState(st);
    }).then((unsub) => {
      if (mounted) cleanup = unsub;
      else unsub();
    });
    return () => {
      mounted = false;
      cleanup?.();
    };
  }, []);

  const isTracking = Boolean(state?.isTracking);
  const isPaused = Boolean(state?.isPaused);
  const isAndroidNative = state?.mode === 'android_foreground';
  const kmValue = state?.km ?? 0;
  const elapsedText = formatElapsedHMS(state?.elapsedMs ?? 0);
  const speedText = `${Math.round(state?.currentSpeedKmh ?? 0)} km/h`;
  const accuracyText =
    state && state.lastAccuracyM > 0
      ? state.lastAccuracyM <= 15
        ? `GPS ótimo (±${Math.round(state.lastAccuracyM)}m)`
        : state.lastAccuracyM <= 35
          ? `GPS bom (±${Math.round(state.lastAccuracyM)}m)`
          : `Sinal fraco (±${Math.round(state.lastAccuracyM)}m)`
      : isTracking
        ? 'Buscando satélite...'
        : 'Pronto para iniciar';

  const handleStart = async () => {
    setBusy(true);
    setGpsOffHint(false);
    try {
      await gpsOdometer.start();
      onNotify(
        isAndroidNative
          ? 'GPS Ativo iniciado! Pode abrir o Uber/99 ou travar a tela que os KM continuam contando.'
          : 'Odômetro GPS ligado! Contando distância em tempo real.',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível ligar o GPS.';
      if (/desligado|localiza/i.test(msg)) setGpsOffHint(true);
      onNotify(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePauseOrResume = async () => {
    setBusy(true);
    try {
      if (isPaused) {
        await gpsOdometer.resume();
        onNotify('Odômetro GPS retomado.');
      } else {
        await gpsOdometer.pause();
        onNotify('Odômetro GPS em pausa (os KM acumulados continuam salvos).', 'info');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao alterar estado do GPS.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleStopAndSave = async () => {
    setBusy(true);
    try {
      const finalRes = await gpsOdometer.stop();
      const draft = buildGpsWorkDraft(finalRes);
      savePendingGpsWorkDraft(draft);
      onFinishToWorkSession(draft);
      onNotify(
        `GPS encerrado: ${formatNumber(draft.km, 1)} km preenchidos na Nova Jornada!`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao finalizar GPS.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    if (kmValue >= 0.2) {
      const ok = window.confirm(
        `Descartar os ${formatNumber(kmValue, 1)} km medidos sem salvar jornada?`,
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      await gpsOdometer.reset();
      onNotify('Odômetro GPS zerado.', 'info');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={`lh-card relative overflow-hidden ${
        isTracking && !isPaused
          ? 'border-emerald-500/45 bg-emerald-500/[0.06]'
          : isPaused
            ? 'border-amber-500/45 bg-amber-500/[0.06]'
            : ''
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <span
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
              isTracking && !isPaused
                ? 'bg-emerald-500/20 text-emerald-500'
                : isPaused
                  ? 'bg-amber-500/20 text-amber-500'
                  : 'bg-brand-500/15 text-brand-500'
            }`}
          >
            <Navigation className={`h-4 w-4 ${isTracking && !isPaused ? 'animate-pulse' : ''}`} />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold">Odômetro GPS Ativo</h3>
              {isTracking && !isPaused && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-500">
                  <span className="h-1.5 w-1.5 animate-ping rounded-full bg-emerald-500" />
                  {isAndroidNative ? 'ATIVO EM 2º PLANO' : 'ATIVO'}
                </span>
              )}
              {isPaused && (
                <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-500">
                  PAUSADO
                </span>
              )}
              {!isTracking && isAndroidNative && (
                <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-400">
                  Funciona com tela apagada
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {isAndroidNative
                ? 'Ideal para moto sem marcador de KM: ligue ao sair, rode no Uber/99 e desligue ao encerrar.'
                : 'Mede os KM rodados pelo GPS do celular e preenche sua jornada automaticamente.'}
            </p>
          </div>
        </div>

        {/* Big Motorcycle-style Digital Readout */}
        <div className="flex items-baseline gap-1.5 rounded-2xl border border-slate-200/70 bg-slate-950/90 px-4 py-2 text-white dark:border-white/10">
          <span className="font-mono text-2xl font-extrabold tabular-nums tracking-tight sm:text-3xl">
            {formatNumber(kmValue, 1)}
          </span>
          <span className="text-xs font-bold uppercase text-emerald-400">km</span>
        </div>
      </div>

      {/* Live Telemetry Strip */}
      <div className={`mt-3 grid gap-2 text-xs ${compact ? 'grid-cols-3' : 'grid-cols-3 sm:grid-cols-4'}`}>
        <div
          className="rounded-xl border px-2.5 py-2"
          style={{ borderColor: 'var(--lh-card-border)' }}
        >
          <p className="text-[10px] opacity-65">Tempo</p>
          <p className="mt-0.5 font-mono text-xs font-bold tabular-nums">{elapsedText}</p>
        </div>
        <div
          className="rounded-xl border px-2.5 py-2"
          style={{ borderColor: 'var(--lh-card-border)' }}
        >
          <p className="flex items-center gap-1 text-[10px] opacity-65">
            <Gauge className="h-3 w-3" /> Velocidade
          </p>
          <p className="mt-0.5 font-mono text-xs font-bold tabular-nums">{speedText}</p>
        </div>
        <div
          className="rounded-xl border px-2.5 py-2"
          style={{ borderColor: 'var(--lh-card-border)' }}
        >
          <p className="flex items-center gap-1 text-[10px] opacity-65">
            <Satellite className="h-3 w-3" /> Sinal
          </p>
          <p className="mt-0.5 truncate text-[11px] font-semibold">{accuracyText}</p>
        </div>
        {!compact && (
          <div
            className="hidden rounded-xl border px-2.5 py-2 sm:block"
            style={{ borderColor: 'var(--lh-card-border)' }}
          >
            <p className="text-[10px] opacity-65">Pontos válidos</p>
            <p className="mt-0.5 font-mono text-xs font-bold tabular-nums">
              {state?.pointsCount ?? 0}
              {state && state.maxSpeedKmh > 0 ? ` · máx ${Math.round(state.maxSpeedKmh)} km/h` : ''}
            </p>
          </div>
        )}
      </div>

      {/* Action Buttons */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {!isTracking ? (
          <>
            <button
              type="button"
              disabled={busy || state?.mode === 'unavailable'}
              onClick={handleStart}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-emerald-500 disabled:opacity-40 sm:flex-none"
            >
              <Play className="h-4 w-4 fill-current" />
              {busy ? 'Ligando GPS...' : 'Ligar GPS (Iniciar KM)'}
            </button>
            {kmValue > 0 && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (!state) return;
                    const draft = buildGpsWorkDraft({
                      km: state.km,
                      startedAt: state.startedAt,
                      elapsedMs: state.elapsedMs,
                      maxSpeedKmh: state.maxSpeedKmh,
                    });
                    savePendingGpsWorkDraft(draft);
                    onFinishToWorkSession(draft);
                  }}
                  className="lh-btn-primary text-xs"
                >
                  <Save className="h-3.5 w-3.5" /> Usar {formatNumber(kmValue, 1)} km na Jornada
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleDiscard}
                  className="lh-btn-secondary text-xs"
                  title="Zerar odômetro"
                >
                  <RotateCcw className="h-3.5 w-3.5" /> Zerar
                </button>
              </>
            )}
          </>
        ) : (
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
            <button
              type="button"
              disabled={busy}
              onClick={handlePauseOrResume}
              className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2.5 text-xs font-bold text-white transition ${
                isPaused ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-amber-600 hover:bg-amber-500'
              }`}
            >
              {isPaused ? (
                <>
                  <Play className="h-3.5 w-3.5 fill-current" /> Retomar
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5" /> Pausar
                </>
              )}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleStopAndSave}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-brand-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-brand-500"
            >
              <Square className="h-3.5 w-3.5 fill-current" /> Parar e Salvar Jornada
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleDiscard}
              className="col-span-2 inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-500/30 px-3 py-2 text-xs font-semibold text-rose-500 hover:bg-rose-500/10 sm:col-span-1"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Descartar
            </button>
          </div>
        )}

        {gpsOffHint && isAndroidNative && (
          <button
            type="button"
            onClick={() => void gpsOdometer.openLocationSettings()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-500"
          >
            <Settings2 className="h-3.5 w-3.5" /> Abrir Configurações de GPS
          </button>
        )}
      </div>

      {!isAndroidNative && state?.mode === 'web_geolocation' && (
        <p className="mt-2.5 text-[11px] opacity-65">
          Dica: no app <strong>Android nativo (.apk)</strong>, o GPS roda em segundo plano com notificação ao vivo mesmo usando Uber/99 ou com a tela apagada.
        </p>
      )}
    </section>
  );
};
