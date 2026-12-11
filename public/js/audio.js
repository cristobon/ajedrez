/**
 * Sistema de sonido del tablero, compartido por la partida y la revisión.
 *
 * - Una única instancia por página (`audio`), con un único AudioContext que se
 *   crea en el primer gesto del usuario (clic, tecla, toque), como exigen
 *   Chrome y Safari. Nada suena al cargar la página.
 * - Cada efecto se sintetiza una sola vez (sound-synth.js) y se reutiliza.
 *   "move" y "capture" se preparan al desbloquear el audio; el resto, la
 *   primera vez que hacen falta.
 * - Una sola "voz": un sonido nuevo corta el anterior. Así navegar deprisa
 *   nunca encola ni amontona sonidos, y no hay saturación por solapamiento.
 * - Deduplicación por identificador de acontecimiento (no por tiempo): una
 *   misma jugada nunca suena dos veces aunque la notifiquen varios caminos.
 * - Preferencias (activado y volumen) en localStorage con una clave común a
 *   todas las páginas; también se sincronizan entre pestañas abiertas.
 * - Todo fallo (sin Web Audio, almacenamiento bloqueado, play rechazado) se
 *   traga en silencio: el ajedrez sigue funcionando sin sonido.
 */
import { renderSound } from './sound-synth.js';
import { moveSoundKey, gameEndSoundKey } from './sound-events.js';

export const STORAGE_KEY = 'chess.audio.v1';
export const DEFAULT_SETTINGS = Object.freeze({ enabled: true, volume: 0.7 });

/** Efectos que se preparan nada más desbloquear el audio. */
const PRELOAD = ['move', 'capture'];
const GESTURES = ['pointerdown', 'keydown', 'touchstart'];
/** Máximo de identificadores recordados (una partida larga ronda 200). */
const MAX_EVENTS = 2000;

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // acceso bloqueado (modo privado estricto, iframes sandbox...)
  }
}

function clampVolume(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_SETTINGS.volume;
}

/**
 * @param {object} [deps]  inyectables para pruebas
 * @param {Storage|null} [deps.storage]
 * @param {Function|null} [deps.AudioContextCtor]
 * @param {EventTarget|null} [deps.target]  dónde escuchar los gestos de desbloqueo
 */
export function createAudio({
  storage = defaultStorage(),
  AudioContextCtor = globalThis.AudioContext ?? globalThis.webkitAudioContext ?? null,
  target = globalThis.window ?? null,
} = {}) {
  let settings = loadSettings();
  let ctx = null;
  let master = null;
  let current = null;
  let unlockInstalled = false;
  const buffers = new Map();
  const played = new Set();
  const listeners = new Set();

  function loadSettings() {
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const data = JSON.parse(raw);
      return {
        enabled: typeof data.enabled === 'boolean' ? data.enabled : DEFAULT_SETTINGS.enabled,
        volume: clampVolume(data.volume ?? DEFAULT_SETTINGS.volume),
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function save() {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch { /* sin persistencia: el ajuste vale para esta página */ }
  }

  function notify() {
    for (const fn of listeners) {
      try { fn(getSettings()); } catch (err) { console.error(err); }
    }
  }

  function applyGain() {
    if (!master || !ctx) return;
    const value = settings.enabled ? settings.volume : 0;
    try {
      master.gain.cancelScheduledValues?.(ctx.currentTime);
      master.gain.setValueAtTime(value, ctx.currentTime);
    } catch {
      master.gain.value = value;
    }
  }

  function stopCurrent() {
    if (!current) return;
    try { current.stop(); } catch { /* ya había terminado */ }
    try { current.disconnect(); } catch { /* idem */ }
    current = null;
  }

  function getBuffer(key) {
    if (buffers.has(key)) return buffers.get(key);
    const samples = renderSound(key, ctx.sampleRate);
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    if (buffer.copyToChannel) buffer.copyToChannel(samples, 0);
    else buffer.getChannelData(0).set(samples);
    buffers.set(key, buffer);
    return buffer;
  }

  /**
   * Crea (una vez) y reanuda el AudioContext. Debe llamarse dentro de un gesto
   * del usuario; fuera de él el navegador puede dejarlo suspendido, y no pasa
   * nada: se reintenta en el siguiente gesto.
   */
  function unlock() {
    if (!settings.enabled || !AudioContextCtor) return;
    try {
      if (!ctx) {
        ctx = new AudioContextCtor();
        master = ctx.createGain();
        master.connect(ctx.destination);
        applyGain();
        for (const key of PRELOAD) getBuffer(key);
      }
      if (ctx.state === 'suspended') {
        const p = ctx.resume();
        p?.then?.(() => { if (ctx?.state === 'running') removeUnlockListeners(); }, () => {});
      }
    } catch {
      ctx = null; // sin audio en este navegador: la app sigue igual
      master = null;
    }
    if (ctx?.state === 'running') removeUnlockListeners();
  }

  const onGesture = () => unlock();

  function installUnlock() {
    if (unlockInstalled || !target?.addEventListener) return;
    unlockInstalled = true;
    for (const type of GESTURES) target.addEventListener(type, onGesture, { capture: true, passive: true });
  }

  function removeUnlockListeners() {
    if (!unlockInstalled || !target?.removeEventListener) return;
    unlockInstalled = false;
    for (const type of GESTURES) target.removeEventListener(type, onGesture, { capture: true });
  }

  /**
   * Reproduce un efecto.
   *
   * @param {string|null} key
   * @param {object} [opts]
   * @param {string} [opts.eventId]  si ya se usó, no suena (deduplicación). Se
   *   registra aunque el sonido esté desactivado, para que al reactivarlo no
   *   suene con retraso algo que ya pasó.
   * @returns {boolean} si llegó a sonar
   */
  function play(key, { eventId } = {}) {
    if (eventId) {
      if (played.has(eventId)) return false;
      if (played.size >= MAX_EVENTS) played.clear();
      played.add(eventId);
    }
    if (!key || !settings.enabled || settings.volume === 0) return false;

    // Sin contexto todavía = aún no hubo gesto: no se crea aquí (el navegador
    // lo dejaría suspendido y avisaría en consola).
    if (!ctx || ctx.state !== 'running') return false;

    try {
      const source = ctx.createBufferSource();
      source.buffer = getBuffer(key);
      source.connect(master);
      stopCurrent();
      source.onended = () => {
        if (current === source) current = null;
      };
      source.start();
      current = source;
      return true;
    } catch {
      return false;
    }
  }

  function getSettings() {
    return { ...settings };
  }

  function setEnabled(enabled) {
    settings = { ...settings, enabled: Boolean(enabled) };
    if (!settings.enabled) stopCurrent(); // silencio inmediato
    else unlock(); // se activa desde un clic: es un gesto válido
    applyGain();
    save();
    notify();
  }

  function setVolume(volume) {
    settings = { ...settings, volume: clampVolume(volume) };
    if (settings.volume === 0) stopCurrent();
    applyGain();
    save();
    notify();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /** Cambios hechos en otra pestaña (o en la otra página abierta a la vez). */
  function onStorage(e) {
    if (e.key !== STORAGE_KEY) return;
    settings = loadSettings();
    if (!settings.enabled) stopCurrent();
    applyGain();
    notify();
  }

  const onPageHide = () => stopCurrent();

  if (target?.addEventListener) {
    target.addEventListener('storage', onStorage);
    target.addEventListener('pagehide', onPageHide);
  }
  installUnlock();

  function destroy() {
    stopCurrent();
    removeUnlockListeners();
    target?.removeEventListener?.('storage', onStorage);
    target?.removeEventListener?.('pagehide', onPageHide);
    listeners.clear();
    try { ctx?.close?.(); } catch { /* nada que cerrar */ }
    ctx = null;
    master = null;
    buffers.clear();
  }

  return {
    play,
    unlock,
    getSettings,
    setEnabled,
    setVolume,
    subscribe,
    destroy,

    // Atajos semánticos.
    playMove: (move, opts) => play(moveSoundKey(move), opts),
    playCapture: (opts) => play('capture', opts),
    playCheck: (opts) => play('check', opts),
    playCastle: (opts) => play('castle', opts),
    playPromotion: (opts) => play('promote', opts),
    playGameEnd: (end, opts) => play(gameEndSoundKey(end), opts),
    playNavigation: (opts) => play('nav', opts),

    /** Solo para pruebas y depuración. */
    _state: () => ({ hasContext: Boolean(ctx), playedCount: played.size, cached: [...buffers.keys()] }),
  };
}

/** Instancia compartida de la página. */
export const audio = createAudio();
