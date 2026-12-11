import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';

import {
  moveTraits, moveSoundKey, basicMoveSoundKey, gameEndSoundKey, liveMoveSoundKey,
  reviewNavSoundKey, moveEventId, gameEndEventId, SOUND_KEYS,
} from '../public/js/sound-events.js';
import { renderSound, SYNTH_KEYS } from '../public/js/sound-synth.js';
import { createAudio, STORAGE_KEY, DEFAULT_SETTINGS } from '../public/js/audio.js';

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

/** Juega SANs y devuelve la última jugada de chess.js (con flags). */
function lastMove(sans, fen) {
  const chess = new Chess(fen);
  let move;
  for (const san of sans) move = chess.move(san);
  return move;
}

/** Web Audio falso: registra los sonidos que empiezan y los que se cortan. */
function fakeAudioEnv({ state = 'running', throwOnCreate = false } = {}) {
  const log = { started: [], stopped: 0, contexts: 0, resumed: 0 };
  class FakeCtx {
    constructor() {
      if (throwOnCreate) throw new Error('no audio');
      log.contexts++;
      this.state = state;
      this.sampleRate = 8000;
      this.currentTime = 0;
      this.destination = {};
    }
    resume() { log.resumed++; this.state = 'running'; return Promise.resolve(); }
    close() { this.state = 'closed'; }
    createGain() {
      return { gain: { value: 1, setValueAtTime(v) { this.value = v; }, cancelScheduledValues() {} }, connect() {} };
    }
    createBuffer(ch, length, sampleRate) {
      const data = new Float32Array(length);
      return { length, sampleRate, copyToChannel: (s) => data.set(s), getChannelData: () => data, data };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        connect() {},
        disconnect() {},
        start() { log.started.push(src.buffer); },
        stop() { log.stopped++; },
      };
      return src;
    }
  }
  return { FakeCtx, log };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    map,
  };
}

/** EventTarget mínimo para los gestos de desbloqueo. */
function fakeTarget() {
  const handlers = new Map();
  return {
    addEventListener(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
    },
    removeEventListener(type, fn) { handlers.get(type)?.delete(fn); },
    fire(type, e = {}) { for (const fn of [...(handlers.get(type) ?? [])]) fn(e); },
    count(type) { return handlers.get(type)?.size ?? 0; },
  };
}

function setup(opts = {}) {
  const env = fakeAudioEnv(opts);
  const storage = opts.storage ?? memoryStorage();
  const target = fakeTarget();
  const audio = createAudio({ storage, AudioContextCtor: env.FakeCtx, target });
  return { audio, storage, target, log: env.log };
}

// ---------------------------------------------------------------------------
// Clasificación de jugadas (con jugadas reales de chess.js)
// ---------------------------------------------------------------------------

test('jugada normal → move', () => {
  assert.equal(moveSoundKey(lastMove(['e4'])), 'move');
});

test('captura → capture', () => {
  assert.equal(moveSoundKey(lastMove(['e4', 'd5', 'exd5'])), 'capture');
});

test('captura al paso → capture, detectada por los flags', () => {
  const move = lastMove(['e4', 'a6', 'e5', 'd5', 'exd6']);
  assert.equal(move.flags, 'e');
  assert.equal(moveTraits(move).enPassant, true);
  assert.equal(moveSoundKey(move), 'capture');
});

test('enroque corto y largo → castle', () => {
  const fen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
  assert.equal(moveSoundKey(lastMove(['O-O'], fen)), 'castle');
  assert.equal(moveSoundKey(lastMove(['O-O-O'], fen)), 'castle');
});

test('coronación → promote; coronación con captura → capture (prioridad)', () => {
  assert.equal(moveSoundKey(lastMove(['a8=Q'], '8/P6k/8/8/8/8/8/K7 w - - 0 1')), 'promote');
  assert.equal(moveSoundKey(lastMove(['axb8=N'], '1n6/P6k/8/8/8/8/8/K7 w - - 0 1')), 'capture');
});

test('jaque → check, también si además captura (un solo sonido)', () => {
  assert.equal(moveSoundKey(lastMove(['e4', 'f5', 'Qh5+'])), 'check');
  const captureCheck = lastMove(['e4', 'e5', 'Bc4', 'd6', 'Bxf7+']);
  assert.equal(moveTraits(captureCheck).capture, true);
  assert.equal(moveSoundKey(captureCheck), 'check');
});

test('jaque mate → checkmate; el sonido "físico" lo ignora', () => {
  const mate = lastMove(['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']);
  assert.equal(moveSoundKey(mate), 'checkmate');
  assert.equal(basicMoveSoundKey(mate), 'capture');
});

test('sin flags, el SAN de chess.js basta como respaldo', () => {
  assert.equal(moveSoundKey({ san: 'Nf3' }), 'move');
  assert.equal(moveSoundKey({ san: 'exd6' }), 'capture');
  assert.equal(moveSoundKey({ san: 'O-O-O' }), 'castle');
  assert.equal(moveSoundKey({ san: 'e8=Q' }), 'promote');
  assert.equal(moveSoundKey({ san: 'Qxf7#' }), 'checkmate');
});

test('todas las claves de evento tienen receta de síntesis', () => {
  assert.deepEqual([...SOUND_KEYS].sort(), [...SYNTH_KEYS].sort());
});

// ---------------------------------------------------------------------------
// Fin de partida
// ---------------------------------------------------------------------------

test('final según el bando del usuario', () => {
  assert.equal(gameEndSoundKey({ result: '1-0', perspective: 'white' }), 'win');
  assert.equal(gameEndSoundKey({ result: '1-0', perspective: 'black' }), 'loss');
  assert.equal(gameEndSoundKey({ result: '0-1', perspective: 'black', termination: 'resignation' }), 'win');
  assert.equal(gameEndSoundKey({ result: '1/2-1/2', perspective: 'white' }), 'draw');
  assert.equal(gameEndSoundKey({ result: '1-0', termination: 'checkmate' }), 'checkmate');
  assert.equal(gameEndSoundKey({ result: '*' }), null);
  assert.equal(gameEndSoundKey({ result: null }), null);
});

test('una jugada que da mate suena como final, no como jugada', () => {
  const mate = lastMove(['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']);
  const end = { result: '1-0', termination: 'checkmate' };
  assert.equal(liveMoveSoundKey({ move: mate, end, perspective: 'white' }), 'win');
  assert.equal(liveMoveSoundKey({ move: mate, end, perspective: 'black' }), 'loss');
  assert.equal(liveMoveSoundKey({ move: lastMove(['e4']), end: null, perspective: 'white' }), 'move');
});

// ---------------------------------------------------------------------------
// Navegación en la revisión
// ---------------------------------------------------------------------------

const GAME = ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#'];
const MOVES = (() => {
  const chess = new Chess();
  return GAME.map((san) => chess.move(san));
})();
const END = { result: '1-0', termination: 'checkmate' };

test('revisión: paso adelante suena la jugada; paso atrás, la que se deshace', () => {
  const nav = (from, to) => reviewNavSoundKey({ from, to, moves: MOVES, end: END, perspective: 'white' });
  assert.equal(nav(0, 1), 'move');
  assert.equal(nav(6, 5), 'move');
  assert.equal(nav(7, 6), 'capture'); // deshacer Qxf7#: suena la captura, sin final
  assert.equal(nav(1, 0), 'nav');
});

test('revisión: llegar al final paso a paso suena el resultado; saltar o abrir allí, no', () => {
  const nav = (from, to) => reviewNavSoundKey({ from, to, moves: MOVES, end: END, perspective: 'white' });
  assert.equal(nav(6, 7), 'win');
  assert.equal(nav(0, 7), 'check'); // salto (⏭ o clic): sin sonido de resultado
  assert.equal(nav(7, 7), null);    // repintar / voltear: nada
});

test('revisión: navegar a la misma jugada no suena', () => {
  assert.equal(reviewNavSoundKey({ from: 3, to: 3, moves: MOVES }), null);
});

test('identificadores: misma jugada en otra partida u otro ply es otro evento', () => {
  assert.notEqual(moveEventId(1, 1, 'e4'), moveEventId(2, 1, 'e4'));
  assert.notEqual(moveEventId(1, 5, 'Nf3'), moveEventId(1, 9, 'Nf3'));
  assert.equal(moveEventId(1, 1, 'e4'), moveEventId(1, 1, 'e4'));
  assert.notEqual(gameEndEventId(1), gameEndEventId(2));
});

// ---------------------------------------------------------------------------
// Síntesis
// ---------------------------------------------------------------------------

test('cada efecto es corto, finito, sin saturar y determinista', () => {
  const sr = 44100;
  for (const key of SYNTH_KEYS) {
    const a = renderSound(key, sr);
    const b = renderSound(key, sr);
    const seconds = a.length / sr;
    let peak = 0;
    for (const v of a) {
      assert.ok(Number.isFinite(v), `${key}: muestra no finita`);
      peak = Math.max(peak, Math.abs(v));
    }
    assert.ok(seconds > 0 && seconds <= 1.1, `${key}: dura ${seconds}s`);
    assert.ok(peak > 0.1 && peak <= 0.75, `${key}: pico ${peak}`);
    assert.ok(Math.abs(a.at(-1)) < 1e-3, `${key}: termina en seco`);
    assert.deepEqual(a, b, `${key}: no es determinista`);
  }
  // La captura suena más presente que la jugada normal; la navegación, casi nada.
  const peakOf = (k) => Math.max(...renderSound(k, sr).map(Math.abs));
  assert.ok(peakOf('capture') > peakOf('move'));
  assert.ok(peakOf('nav') < peakOf('move') / 2);
});

// ---------------------------------------------------------------------------
// Gestor de audio
// ---------------------------------------------------------------------------

test('no crea AudioContext ni suena antes de un gesto del usuario', () => {
  const { audio, log } = setup();
  assert.equal(audio.play('move'), false);
  assert.equal(log.contexts, 0);
});

test('tras el primer gesto suena, y crea un único contexto', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  target.fire('keydown');
  assert.equal(log.contexts, 1);
  assert.equal(audio.play('move'), true);
  assert.equal(audio.play('capture'), true);
  assert.equal(log.contexts, 1);
  assert.equal(log.started.length, 2);
  // Desbloqueado: ya no escucha más gestos.
  assert.equal(target.count('pointerdown'), 0);
});

test('contexto suspendido (Safari): se reanuda en el gesto', async () => {
  const { audio, target, log } = setup({ state: 'suspended' });
  target.fire('pointerdown');
  assert.equal(log.resumed, 1);
  await Promise.resolve();
  assert.equal(audio.play('move'), true);
});

test('una jugada válida suena una sola vez aunque llegue por dos caminos', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  const id = moveEventId(7, 1, 'e4');
  assert.equal(audio.play('move', { eventId: id }), true);  // aplicación local
  assert.equal(audio.play('move', { eventId: id }), false); // confirmación del servidor
  assert.equal(log.started.length, 1);
  // La respuesta del motor es otra jugada: suena.
  assert.equal(audio.play('move', { eventId: moveEventId(7, 2, 'e5') }), true);
  assert.equal(log.started.length, 2);
});

test('el final de partida suena una sola vez', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  const id = gameEndEventId(3);
  assert.equal(audio.play('win', { eventId: id }), true);
  assert.equal(audio.play('win', { eventId: id }), false);
  assert.equal(audio.playGameEnd({ result: '1-0', perspective: 'white' }, { eventId: id }), false);
  assert.equal(log.started.length, 1);
});

test('jugada ilegal: no hay evento, no hay sonido', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  const chess = new Chess();
  let move = null;
  try { move = chess.move('e5'); } catch { /* ilegal para las blancas */ }
  if (move) audio.playMove(move);
  assert.equal(log.started.length, 0);
});

test('silenciado: nada suena, y lo silenciado no suena después con retraso', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  audio.setEnabled(false);
  assert.equal(audio.play('move', { eventId: 'a' }), false);
  audio.setEnabled(true);
  assert.equal(audio.play('move', { eventId: 'a' }), false);
  assert.equal(log.started.length, 0);
});

test('silenciar corta el sonido en curso al instante', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  audio.play('win');
  audio.setEnabled(false);
  assert.equal(log.stopped, 1);
});

test('navegación rápida: cada sonido corta el anterior (nunca se encolan)', () => {
  const { audio, target, log } = setup();
  target.fire('pointerdown');
  for (let i = 0; i < 30; i++) audio.play(i % 2 ? 'move' : 'capture');
  assert.equal(log.started.length, 30);
  assert.equal(log.stopped, 29); // a lo sumo uno sonando en cada momento
});

test('los efectos se sintetizan una vez y se reutilizan', () => {
  const { audio, target } = setup();
  target.fire('pointerdown');
  assert.deepEqual(audio._state().cached.sort(), ['capture', 'move']); // precarga
  audio.play('check');
  audio.play('check');
  assert.deepEqual(audio._state().cached.sort(), ['capture', 'check', 'move']);
});

test('las preferencias persisten y se comparten entre páginas (misma clave)', () => {
  const storage = memoryStorage();
  const first = setup({ storage }).audio;
  assert.deepEqual(first.getSettings(), DEFAULT_SETTINGS);
  first.setEnabled(false);
  first.setVolume(0.35);

  // "Recargar" o abrir la otra página: nueva instancia, mismo almacenamiento.
  const second = setup({ storage }).audio;
  assert.deepEqual(second.getSettings(), { enabled: false, volume: 0.35 });
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), { enabled: false, volume: 0.35 });
});

test('el volumen se acota y un JSON corrupto vuelve a los valores por defecto', () => {
  const { audio } = setup();
  audio.setVolume(5);
  assert.equal(audio.getSettings().volume, 1);
  audio.setVolume(-1);
  assert.equal(audio.getSettings().volume, 0);

  const broken = setup({ storage: memoryStorage({ [STORAGE_KEY]: '{nope' }) }).audio;
  assert.deepEqual(broken.getSettings(), DEFAULT_SETTINGS);
});

test('fallos de audio o de almacenamiento no rompen nada', () => {
  const throwing = {
    getItem() { throw new Error('bloqueado'); },
    setItem() { throw new Error('bloqueado'); },
  };
  const env = fakeAudioEnv({ throwOnCreate: true });
  const target = fakeTarget();
  const audio = createAudio({ storage: throwing, AudioContextCtor: env.FakeCtx, target });
  assert.doesNotThrow(() => target.fire('pointerdown'));
  assert.equal(audio.play('move'), false);
  assert.doesNotThrow(() => audio.setEnabled(false));
  assert.equal(audio.getSettings().enabled, false);

  // Navegador sin Web Audio en absoluto.
  const none = createAudio({ storage: memoryStorage(), AudioContextCtor: null, target: fakeTarget() });
  assert.equal(none.play('move'), false);
});

test('los avisos a suscriptores llegan una vez por cambio y se pueden retirar', () => {
  const { audio } = setup();
  const seen = [];
  const off = audio.subscribe((s) => seen.push(s.enabled));
  audio.setEnabled(false);
  off();
  audio.setEnabled(true);
  assert.deepEqual(seen, [false]);
});

test('destroy retira los listeners de gestos', () => {
  const { audio, target } = setup();
  assert.equal(target.count('pointerdown'), 1);
  audio.destroy();
  assert.equal(target.count('pointerdown'), 0);
  assert.equal(target.count('storage'), 0);
});
