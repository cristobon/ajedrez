/**
 * Tests del estado del panel "Mejor jugada" en el cliente: invalidación al
 * cambiar la posición, respuestas tardías, caché, errores y perspectiva.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';

import {
  createHintController, evalForPlayer, alternativeNote, hintShapes,
  shouldAutoAnalyze, loadHintVisible, saveHintVisible, HINT_PREF_KEY,
} from '../public/js/hint-state.js';

const FEN_A = 'rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const FEN_B = 'rnbqkbnr/pp1ppppp/2p5/8/3PP3/8/PPP2PPP/RNBQKBNR b KQkq - 0 2';

const result = (fen, san = 'd4', from = 'd2', to = 'd4') => ({
  fen, over: false, bestMove: { san, from, to, uci: `${from}${to}` },
  eval: { cp: 35, mate: null }, explanation: 'Ocupa el centro (d4).',
});

/** Petición controlable a mano: se resuelve o falla cuando el test quiere. */
function deferredFetch() {
  const pending = [];
  const fetchHint = ({ signal }) => new Promise((resolve, reject) => {
    const entry = { resolve, reject, signal };
    signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
    pending.push(entry);
  });
  return { pending, fetchHint };
}

test('pide la recomendación y pasa por cargando → listo', async () => {
  const { pending, fetchHint } = deferredFetch();
  const seen = [];
  const hint = createHintController({ fetchHint, onChange: (s) => seen.push(s.status) });

  const done = hint.request(FEN_A);
  assert.equal(hint.state.status, 'loading');
  pending[0].resolve(result(FEN_A));
  await done;

  assert.equal(hint.state.status, 'ready');
  assert.equal(hint.state.result.bestMove.san, 'd4');
  assert.deepEqual(seen, ['loading', 'ready']);
});

test('cambiar de posición invalida y aborta la petición en curso', async () => {
  const { pending, fetchHint } = deferredFetch();
  const hint = createHintController({ fetchHint });

  const done = hint.request(FEN_A);
  hint.sync(FEN_B);
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(hint.state.status, 'idle');

  await done; // el AbortError se traga, no se muestra como error
  assert.equal(hint.state.status, 'idle');
  assert.equal(hint.state.error, null);
});

test('una respuesta vieja no pisa la recomendación más reciente', async () => {
  // Petición que IGNORA el abort, para simular una respuesta que llega tarde.
  const resolvers = [];
  const hint = createHintController({
    fetchHint: () => new Promise((resolve) => resolvers.push(resolve)),
  });

  const first = hint.request(FEN_A);
  hint.sync(FEN_B);
  const second = hint.request(FEN_B);

  resolvers[1](result(FEN_B, 'e5', 'e7', 'e5'));
  await second;
  resolvers[0](result(FEN_A));
  await first;

  assert.equal(hint.state.fen, FEN_B);
  assert.equal(hint.state.result.bestMove.san, 'e5');
});

test('si el servidor ya está en otra posición, la respuesta se descarta', async () => {
  const hint = createHintController({ fetchHint: async () => result(FEN_B) });
  await hint.request(FEN_A);
  assert.equal(hint.state.status, 'idle');
  assert.equal(hint.state.result, null);
});

test('no repite el análisis de una posición ya analizada', async () => {
  let calls = 0;
  const hint = createHintController({ fetchHint: async () => { calls++; return result(FEN_A); } });

  await hint.request(FEN_A);
  await hint.request(FEN_A); // ya listo: no hace nada
  hint.sync(FEN_B);
  hint.sync(FEN_A); // p. ej. vuelve a la misma posición
  await hint.request(FEN_A); // sale de la caché
  assert.equal(calls, 1);
  assert.equal(hint.state.status, 'ready');
});

test('un error del motor se muestra y permite reintentar', async () => {
  let fail = true;
  const hint = createHintController({
    fetchHint: async () => { if (fail) throw new Error('motor caído'); return result(FEN_A); },
  });

  await hint.request(FEN_A);
  assert.equal(hint.state.status, 'error');
  assert.match(hint.state.error, /motor caído/);

  fail = false;
  await hint.request(FEN_A);
  assert.equal(hint.state.status, 'ready');
});

test('la recomendación se resalta sola en cuanto llega, y no toca la partida', async () => {
  const chess = new Chess(FEN_A);
  const hint = createHintController({ fetchHint: async () => result(FEN_A) });

  hint.show(); // sin resultado todavía: no hace nada
  assert.equal(hint.state.shown, false);

  const pending = hint.request(FEN_A);
  assert.equal(hint.state.shown, false, 'mientras analiza, nada resaltado');
  await pending;
  assert.equal(hint.state.shown, true, 'resaltada sin pulsar nada');

  const { shapes, squares } = hintShapes(hint.state.result.bestMove);
  assert.deepEqual(shapes, [{ orig: 'd2', dest: 'd4', brush: 'paleGreen' }]);
  assert.equal(squares.get('d2'), 'hint-from');
  assert.equal(squares.get('d4'), 'hint-to');

  // La partida sigue intacta: misma posición, mismo turno, sin jugadas nuevas.
  assert.equal(chess.fen(), FEN_A);
  assert.equal(chess.turn(), 'w');
  assert.equal(chess.history().length, 0);

  hint.hide();
  assert.equal(hint.state.shown, false);
  assert.deepEqual(hintShapes(null).shapes, []);
  assert.equal(hintShapes(null).squares.size, 0);

  // Una jugada nueva borra la sugerencia pintada.
  hint.show();
  hint.sync(FEN_B);
  assert.equal(hint.state.shown, false);
  assert.equal(hint.state.result, null);
});

test('una partida terminada se muestra como terminada, sin jugada', async () => {
  const hint = createHintController({
    fetchHint: async () => ({ fen: FEN_A, over: true, bestMove: null, alternative: null }),
  });
  await hint.request(FEN_A);
  assert.equal(hint.state.result.over, true);
  hint.show();
  assert.equal(hint.state.shown, false);
});

test('evaluación vista por blancas y por negras', () => {
  const ev = { cp: 150, mate: null };
  assert.deepEqual(evalForPlayer(ev, 'white'), { text: '+1.50', label: 'Clara ventaja para ti' });
  assert.deepEqual(evalForPlayer(ev, 'black'), { text: '+1.50', label: 'Clara ventaja para el rival' });

  assert.equal(evalForPlayer({ cp: -40, mate: null }, 'black').label, 'Ligera ventaja para ti');
  assert.equal(evalForPlayer({ cp: 10, mate: null }, 'white').label, 'Posición igualada');
  assert.equal(evalForPlayer({ cp: -400, mate: null }, 'white').label, 'Ventaja decisiva para el rival');

  assert.deepEqual(evalForPlayer({ cp: null, mate: -2 }, 'black'), { text: '-M2', label: 'Tienes mate en 2' });
  assert.deepEqual(evalForPlayer({ cp: null, mate: -2 }, 'white'), { text: '-M2', label: 'El rival tiene mate en 2' });
});

test('nota de la alternativa según la diferencia', () => {
  assert.equal(alternativeNote(0.5), 'prácticamente igual de buena');
  assert.equal(alternativeNote(4), 'algo inferior');
  assert.equal(alternativeNote(20), 'claramente peor');
});

// ---------------------------------------------------------------------------
// Análisis automático y mostrar/ocultar
// ---------------------------------------------------------------------------

/**
 * Simula el bucle de play.js: cada repintado sincroniza el controlador y, si
 * toca, pide análisis. Cuenta cuántas peticiones llegan al "servidor" por FEN.
 */
function session({ visible = true } = {}) {
  const requests = [];
  const ui = { visible, over: false, canMove: true, fen: FEN_A };
  const hint = createHintController({
    fetchHint: async ({ signal }) => {
      const fen = ui.fen;
      requests.push({ fen, signal });
      await new Promise((r) => setTimeout(r, 5));
      if (signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return result(fen);
    },
  });
  const repaint = () => {
    hint.sync(ui.fen);
    if (shouldAutoAnalyze(ui)) hint.request(ui.fen);
  };
  return { ui, hint, requests, repaint };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test('visible por defecto y sin preferencia guardada', () => {
  assert.equal(loadHintVisible(null), true);
  assert.equal(loadHintVisible(fakeStorage()), true);
});

test('la preferencia de ocultar se recuerda; un valor roto vuelve al defecto', () => {
  const storage = fakeStorage();
  saveHintVisible(false, storage);
  assert.equal(loadHintVisible(storage), false);
  saveHintVisible(true, storage);
  assert.equal(loadHintVisible(storage), true);

  storage.setItem(HINT_PREF_KEY, '{roto');
  assert.equal(loadHintVisible(storage), true);

  const throwing = { getItem() { throw new Error('bloqueado'); }, setItem() { throw new Error('bloqueado'); } };
  assert.equal(loadHintVisible(throwing), true);
  assert.doesNotThrow(() => saveHintVisible(false, throwing));
});

test('analiza sola la posición inicial y una vez por cada posición nueva', async () => {
  const s = session();
  s.repaint();
  s.repaint(); // repintados repetidos de la misma posición: una sola petición
  await tick();
  assert.equal(s.hint.state.status, 'ready');
  assert.equal(s.requests.length, 1);

  s.ui.fen = FEN_B; // jugada legal → nueva posición
  s.repaint();
  assert.equal(s.hint.state.status, 'loading');
  await tick();
  assert.equal(s.hint.state.fen, FEN_B);
  assert.equal(s.requests.length, 2);
});

test('no analiza mientras la posición está en tránsito ni en una partida terminada', () => {
  assert.equal(shouldAutoAnalyze({ visible: true, over: false, canMove: false }), false);
  assert.equal(shouldAutoAnalyze({ visible: true, over: true, canMove: true }), false);
  assert.equal(shouldAutoAnalyze({ visible: false, over: false, canMove: true }), false);
  assert.equal(shouldAutoAnalyze({ visible: true, over: false, canMove: true }), true);
});

test('ocultar corta el análisis en curso y no lanza ninguno más', async () => {
  const s = session();
  s.repaint();
  const inFlight = s.requests[0];

  s.ui.visible = false;
  s.hint.clear();
  assert.equal(inFlight.signal.aborted, true);
  assert.equal(s.hint.state.status, 'idle');

  s.ui.fen = FEN_B;
  s.repaint();
  await tick();
  assert.equal(s.requests.length, 1, 'oculto: ninguna petición nueva');
  assert.equal(s.hint.state.result, null);
});

test('mostrarlo otra vez analiza la posición actual', async () => {
  const s = session({ visible: false });
  s.repaint();
  s.ui.fen = FEN_B;
  s.repaint();
  assert.equal(s.requests.length, 0);

  s.ui.visible = true;
  s.repaint();
  await tick();
  assert.equal(s.requests.length, 1);
  assert.equal(s.requests[0].fen, FEN_B);
  assert.equal(s.hint.state.fen, FEN_B);
});

test('una jugada durante el análisis prioriza la posición nueva', async () => {
  const s = session();
  s.repaint();
  s.ui.fen = FEN_B;
  s.repaint();
  assert.equal(s.requests[0].signal.aborted, true, 'la vieja se cancela');
  await tick();
  assert.equal(s.hint.state.fen, FEN_B);
  assert.equal(s.hint.state.result.fen, FEN_B);
});

test('mostrar/ocultar no toca el tablero, el turno ni el historial', async () => {
  const chess = new Chess();
  chess.move('e4');
  const before = { fen: chess.fen(), turn: chess.turn(), history: chess.history() };

  const s = session();
  s.ui.fen = chess.fen();
  s.repaint();
  s.ui.visible = false;
  s.hint.clear();
  s.ui.visible = true;
  s.repaint();
  await tick();

  assert.equal(chess.fen(), before.fen);
  assert.equal(chess.turn(), before.turn);
  assert.deepEqual(chess.history(), before.history);
});

function fakeStorage() {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)) };
}

test('el resaltado sigue a la recomendación nueva, nunca a una vieja', async () => {
  // Peticiones que ignoran el abort: así se puede simular una respuesta tardía.
  const resolvers = [];
  const hint = createHintController({ fetchHint: () => new Promise((r) => resolvers.push(r)) });

  // Posición A analizándose; se juega y el tablero pasa a B antes de que acabe.
  const stale = hint.request(FEN_A);
  hint.sync(FEN_B);
  assert.equal(hint.state.shown, false);
  assert.equal(hint.state.result, null);

  const fresh = hint.request(FEN_B);
  resolvers[0](result(FEN_A, 'd4', 'd2', 'd4')); // llega tarde, de A
  resolvers[1](result(FEN_B, 'Nf6', 'g8', 'f6'));
  await Promise.all([stale, fresh]);

  assert.equal(hint.state.fen, FEN_B);
  assert.deepEqual([...hintShapes(hint.state.result.bestMove).squares], [['g8', 'hint-from'], ['f6', 'hint-to']]);

  // La recomendación cambia con la posición siguiente: el resaltado también.
  hint.sync(FEN_A);
  const next = hint.request(FEN_A);
  resolvers[2](result(FEN_A, 'Bxc6', 'b5', 'c6'));
  await next;
  assert.deepEqual([...hintShapes(hint.state.result.bestMove).squares], [['b5', 'hint-from'], ['c6', 'hint-to']]);
});

test('reanalizar una posición ya vista (caché) la vuelve a resaltar', async () => {
  const hint = createHintController({ fetchHint: async () => result(FEN_A) });
  await hint.request(FEN_A);
  hint.hide();
  hint.sync(FEN_B);
  hint.sync(FEN_A);
  await hint.request(FEN_A);
  assert.equal(hint.state.shown, true);
});
