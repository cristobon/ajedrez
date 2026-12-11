/**
 * Tests del modo "rival manual" contra las rutas reales: Express, SQLite en un
 * archivo temporal y Stockfish de verdad (un solo motor).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Chess } from 'chess.js';

import { canMoveNow, movableColor, toggleDisabled, engineShouldMove } from '../public/js/manual-mode.js';

// Antes de importar db.js / pool.js, que leen estas variables al cargarse.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-manual-'));
process.env.CHESS_DB = path.join(TMP, 'test.db');
process.env.ENGINE_POOL_SIZE = '1';

const { default: express } = await import('express');
const { router, pliesAfterUndo } = await import('../src/routes/games.js');
const { stopPool } = await import('../src/engine/pool.js');

let server;
let base;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/games', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/games`;
});

test.after(async () => {
  server?.close();
  await stopPool();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
}

// Los tests parten del modo clásico (el motor responde solo) salvo que digan
// lo contrario; el valor por defecto real se prueba aparte.
const newGame = async (playerColor = 'white', level = 1, manualMode = false) =>
  (await call('POST', '', { playerColor, level, manualMode })).body.id;
const getGame = async (id) => (await call('GET', `/${id}`)).body;
const setManual = (id, enabled) => call('POST', `/${id}/manual`, { enabled });

/** Juega SANs en modo manual (los dos bandos) traduciéndolos a from/to. */
async function playSans(id, sans) {
  const chess = new Chess((await getGame(id)).fen);
  let last;
  for (const san of sans) {
    const move = chess.move(san);
    last = await call('POST', `/${id}/moves`, { from: move.from, to: move.to, promotion: move.promotion });
    assert.equal(last.status, 200, `${san}: ${JSON.stringify(last.body)}`);
    assert.equal(last.body.engineMove, null, `el motor no debe responder a ${san}`);
  }
  return last.body;
}

// ---------------------------------------------------------------------------

test('las partidas nuevas empiezan con el modo manual activado', async () => {
  const created = await call('POST', '', { playerColor: 'white', level: 1 });
  assert.equal(created.status, 201);
  assert.equal(created.body.manualMode, true);
  const id = created.body.id;
  assert.equal((await getGame(id)).manualMode, true);

  // El motor no responde: muevo yo las negras.
  await playSans(id, ['e4', 'e5']);
  assert.deepEqual((await getGame(id)).history, ['e4', 'e5']);
});

test('con negras y el modo manual por defecto, el motor no abre: muevo yo las blancas', async () => {
  const created = await call('POST', '', { playerColor: 'black', level: 1 });
  assert.equal(created.body.engineMove, null);
  assert.deepEqual(created.body.history, []);
  assert.equal(created.body.turn, 'w');
  await playSans(created.body.id, ['d4', 'd5']);
});

test('se puede crear una partida en modo clásico (manualMode: false)', async () => {
  const white = await call('POST', '', { playerColor: 'white', level: 1, manualMode: false });
  assert.equal(white.body.manualMode, false);
  assert.equal((await getGame(white.body.id)).manualMode, false);

  const black = await call('POST', '', { playerColor: 'black', level: 1, manualMode: false });
  assert.ok(black.body.engineMove, 'el motor abre con blancas');
});

test('con el modo desactivado, Stockfish responde solo como antes', async () => {
  const id = await newGame();
  const res = await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  assert.equal(res.status, 200);
  assert.ok(res.body.engineMove, 'el motor debería haber respondido');
  assert.equal(res.body.history.length, 2);
  assert.equal(res.body.turn, 'w');
});

test('modo manual: muevo los dos bandos, en orden, sin respuesta del motor', async () => {
  const id = await newGame('white');
  assert.equal((await setManual(id, true)).body.manualMode, true);

  const res = await playSans(id, ['e4', 'e5', 'Nf3', 'Nc6']);
  assert.deepEqual(res.history, ['e4', 'e5', 'Nf3', 'Nc6']);
  assert.equal(res.turn, 'w');

  // También jugando con negras: muevo las blancas del "rival".
  const black = await newGame('black');
  await setManual(black, true);
  const before = (await getGame(black)).history.length; // el motor abrió la partida
  const after = await playSans(black, ['e5', 'Nf3']);
  assert.equal(after.history.length, before + 2);
});

test('modo manual: se rechazan las jugadas fuera de turno y las ilegales', async () => {
  const id = await newGame();
  await setManual(id, true);
  await playSans(id, ['e4']);

  // Toca a negras: una jugada de blancas es ilegal aunque controle los dos bandos.
  assert.equal((await call('POST', `/${id}/moves`, { from: 'd2', to: 'd4' })).status, 400);
  // Movimiento imposible.
  assert.equal((await call('POST', `/${id}/moves`, { from: 'e7', to: 'e4' })).status, 400);

  // No se puede dejar el propio rey en jaque: tras 1.e4 d6 2.Bb5+ hay que
  // responder al jaque.
  const pin = await newGame();
  await setManual(pin, true);
  await playSans(pin, ['e4', 'd6', 'Bb5+']);
  assert.equal((await call('POST', `/${pin}/moves`, { from: 'a7', to: 'a6' })).status, 400, 'no resuelve el jaque');
  assert.equal((await call('POST', `/${pin}/moves`, { from: 'c7', to: 'c6' })).status, 200, 'tapar sí vale');

  // El historial no se ha movido con los intentos rechazados.
  assert.deepEqual((await getGame(id)).history, ['e4']);
});

test('una respuesta del motor en vuelo no se aplica si se activa el modo manual', async () => {
  // Nivel 10: el motor piensa ~1 s, tiempo de sobra para activar el modo.
  const id = await newGame('white', 10);
  const move = call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  await new Promise((r) => setTimeout(r, 150));
  const toggle = await setManual(id, true);
  const res = await move;

  assert.equal(toggle.body.manualMode, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.engineMove, null, 'la jugada del motor debía descartarse');
  assert.deepEqual(res.body.history, ['e4']);

  const g = await getGame(id);
  assert.deepEqual(g.history, ['e4']);
  assert.equal(g.turn, 'b');
  assert.equal(g.manualMode, true);

  // Y ahora el bando del motor lo muevo yo.
  await playSans(id, ['e5']);
});

test('desactivarlo devuelve el bando al motor sin perder ni duplicar jugadas', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  await playSans(id, ['e4', 'e5', 'Nf3']); // toca a negras = bando del motor

  const off = await setManual(id, false);
  assert.equal(off.status, 200);
  assert.equal(off.body.manualMode, false);
  assert.ok(off.body.engineMove, 'el motor debe jugar al recuperar su turno');
  assert.deepEqual(off.body.history.slice(0, 3), ['e4', 'e5', 'Nf3']);
  assert.equal(off.body.history.length, 4);

  // Repetirlo (doble clic, recarga) no hace jugar al motor otra vez.
  const again = await setManual(id, false);
  assert.equal(again.body.engineMove, null);
  assert.equal(again.body.history.length, 4);

  // Dos a la vez tampoco.
  await setManual(id, true);
  const g = await getGame(id);
  assert.equal(g.turn, 'w');
  await playSans(id, ['d4']);
  const [a, b] = await Promise.all([setManual(id, false), setManual(id, false)]);
  assert.equal([a.body.engineMove, b.body.engineMove].filter(Boolean).length, 1);
  assert.equal((await getGame(id)).history.length, 6);

  // Con el modo apagado vuelve el juego normal: el motor responde solo.
  const next = await call('POST', `/${id}/moves`, { from: 'b1', to: 'c3' });
  assert.ok(next.body.engineMove);
});

test('cambiar de modo en mi turno no toca el tablero ni el historial', async () => {
  const id = await newGame('white');
  await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  const before = await getGame(id);

  await setManual(id, true);
  const off = await setManual(id, false);
  assert.equal(off.body.engineMove, null);

  const after = await getGame(id);
  assert.equal(after.fen, before.fen);
  assert.deepEqual(after.history, before.history);
});

test('modo manual: jaque mate, PGN y fin de partida', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  const res = await playSans(id, ['f3', 'e5', 'g4', 'Qh4#']);
  assert.equal(res.over, true);
  assert.equal(res.result, '0-1');
  assert.equal(res.termination, 'checkmate');

  const pgn = (await call('GET', `/${id}/pgn`)).body;
  assert.match(pgn, /1\. f3 e5 2\. g4 Qh4# 0-1/);
  const replay = new Chess();
  replay.loadPgn(pgn);
  assert.equal(replay.isCheckmate(), true);

  // Terminada: ni se mueve ni se cambia el modo.
  assert.equal((await call('POST', `/${id}/moves`, { from: 'a2', to: 'a3' })).status, 409);
  assert.equal((await setManual(id, false)).status, 409);
});

test('modo manual: ahogado (Sam Loyd, 10 jugadas)', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  const res = await playSans(id, [
    'e3', 'a5', 'Qh5', 'Ra6', 'Qxa5', 'h5', 'h4', 'Rah6', 'Qxc7', 'f6',
    'Qxd7+', 'Kf7', 'Qxb7', 'Qd3', 'Qxb8', 'Qh7', 'Qxc8', 'Kg6', 'Qe6',
  ]);
  assert.equal(res.over, true);
  assert.equal(res.result, '1/2-1/2');
  assert.equal(res.termination, 'stalemate');
});

test('modo manual: al paso, enroques y coronación', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  const res = await playSans(id, [
    'e4', 'd5', 'e5', 'f5', 'exf6', // al paso
    'Nc6', 'Nf3', 'Bf5', 'Be2', 'Qd7',
    'O-O', 'O-O-O', // enroques corto y largo
    'fxg7', 'e5', 'gxh8=Q', // coronación capturando
  ]);
  assert.deepEqual(res.history.slice(4, 5), ['exf6']);
  assert.ok(res.history.includes('O-O') && res.history.includes('O-O-O'));
  assert.equal(res.history.at(-1), 'gxh8=Q');

  const board = new Chess(res.fen);
  assert.deepEqual(board.get('h8'), { type: 'q', color: 'w' });
  assert.equal(board.get('f5')?.type, 'b'); // el peón de f5 desapareció al paso; el alfil está ahí
  assert.deepEqual(board.get('g1'), { type: 'k', color: 'w' });
  assert.deepEqual(board.get('c8'), { type: 'k', color: 'b' });

  const pgn = (await call('GET', `/${id}/pgn`)).body;
  const replay = new Chess();
  replay.loadPgn(pgn);
  assert.equal(replay.fen(), res.fen);
});

test('"Mejor jugada" funciona en los dos modos, también para el bando del motor', async () => {
  const id = await newGame('white');
  const normal = (await call('GET', `/${id}/hint?depth=8`)).body;
  assert.equal(normal.sideToMove, 'w');
  assert.ok(normal.bestMove);

  await setManual(id, true);
  await playSans(id, ['e4']);
  const manual = (await call('GET', `/${id}/hint?depth=8`)).body;
  assert.equal(manual.sideToMove, 'b');
  const legal = new Chess(manual.fen).moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ''));
  assert.ok(legal.includes(manual.bestMove.uci));

  // Pedir la pista nunca juega la jugada.
  assert.deepEqual((await getGame(id)).history, ['e4']);
});

test('análisis automático y rival comparten motor sin chocar ni duplicar jugadas', async () => {
  // Un solo motor en el pool: el peor caso para la contención.
  const id = await newGame('white', 1);

  for (const [from, to] of [['e2', 'e4'], ['d2', 'd4'], ['g1', 'f3']]) {
    // Lo que hace el cliente: analizar la posición en la que le toca...
    const controller = new AbortController();
    const hint = fetch(`${base}/${id}/hint?depth=20`, { signal: controller.signal }).catch(() => null);
    await new Promise((r) => setTimeout(r, 50));
    // ...y, si juega antes de que termine, abandonar ese análisis.
    controller.abort();
    await hint;

    const started = Date.now();
    const res = await call('POST', `/${id}/moves`, { from, to });
    assert.equal(res.status, 200);
    assert.ok(res.body.engineMove, 'el rival responde');
    assert.ok(Date.now() - started < 3000, `el rival no espera al análisis cancelado (${Date.now() - started} ms)`);
  }

  const g = await getGame(id);
  assert.equal(g.history.length, 6, 'tres jugadas mías y tres del motor, ni una más');
  assert.equal(g.turn, 'w');

  // La pista de la posición actual sigue funcionando y no mueve nada.
  const hint = (await call('GET', `/${id}/hint?depth=8`)).body;
  assert.ok(hint.bestMove);
  assert.deepEqual((await getGame(id)).history, g.history);
});

// ---------------------------------------------------------------------------
// Cambio de bando en la partida en curso
// ---------------------------------------------------------------------------

const setSide = (id, color) => call('POST', `/${id}/side`, { color });

test('cambiar a negras al empezar: el motor pasa a blancas y abre la partida', async () => {
  const id = await newGame('white');
  const res = await setSide(id, 'black');
  assert.equal(res.status, 200);
  assert.equal(res.body.playerColor, 'black');
  assert.ok(res.body.engineMove, 'el motor, ahora con blancas, juega ya');
  assert.equal(res.body.engineMove.color, 'w');
  assert.equal(res.body.history.length, 1);
  assert.equal(res.body.turn, 'b');

  const g = await getGame(id);
  assert.equal(g.playerColor, 'black');
  assert.deepEqual(g.history, res.body.history);

  // Ahora muevo negras y el motor responde con blancas.
  const legal = new Chess(g.fen).moves({ verbose: true })[0];
  const move = await call('POST', `/${id}/moves`, { from: legal.from, to: legal.to });
  assert.equal(move.status, 200);
  assert.equal(move.body.playerMove.color, 'b');
  assert.equal(move.body.engineMove.color, 'w');
});

test('cambiar de bando a mitad de partida conserva tablero e historial', async () => {
  const id = await newGame('white');
  await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' }); // + respuesta del motor
  const before = await getGame(id);
  assert.equal(before.turn, 'w');

  // Paso a negras con el turno de blancas: ahora le toca al motor.
  const res = await setSide(id, 'black');
  assert.deepEqual(res.body.history.slice(0, 2), before.history);
  assert.equal(res.body.history.length, 3);
  assert.equal(res.body.turn, 'b');

  // Vuelvo a blancas con el turno de negras: le toca al motor otra vez.
  const back = await setSide(id, 'white');
  assert.equal(back.body.history.length, 4);
  assert.equal(back.body.turn, 'w');

  // Elegir el bando que ya tengo no hace jugar a nadie.
  const same = await setSide(id, 'white');
  assert.equal(same.body.engineMove, null);
  assert.equal(same.body.history.length, 4);
});

test('el bando del rival ya no se puede mover tras el cambio', async () => {
  const id = await newGame('white');
  await setSide(id, 'black'); // motor abre con blancas; toca a negras
  await call('POST', `/${id}/moves`, { from: 'e7', to: 'e5' }); // + respuesta con blancas
  // Toca a negras (yo): una jugada... de blancas no es mi turno ni legal.
  const g = await getGame(id);
  assert.equal(g.turn, 'b');
  const white = new Chess(g.fen.replace(' b ', ' w ')).moves({ verbose: true })[0];
  assert.equal((await call('POST', `/${id}/moves`, { from: white.from, to: white.to })).status, 400);
});

test('dos cambios simultáneos no hacen jugar al motor dos veces', async () => {
  const id = await newGame('white');
  const [a, b] = await Promise.all([setSide(id, 'black'), setSide(id, 'black')]);
  assert.equal([a.body.engineMove, b.body.engineMove].filter(Boolean).length, 1);
  assert.equal((await getGame(id)).history.length, 1);
});

test('con el modo manual activo, cambiar de bando no hace jugar al motor', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  const res = await setSide(id, 'black');
  assert.equal(res.body.engineMove, null);
  assert.equal(res.body.manualMode, true);
  assert.equal(res.body.history.length, 0);

  // Al apagar el modo manual, el motor (ahora con blancas) juega su turno.
  const off = await setManual(id, false);
  assert.ok(off.body.engineMove);
  assert.equal(off.body.engineMove.color, 'w');
});

test('el PGN refleja el bando final del jugador', async () => {
  const id = await newGame('white');
  await setSide(id, 'black');
  const pgn = (await call('GET', `/${id}/pgn`)).body;
  assert.match(pgn, /\[White "Stockfish/);
  assert.match(pgn, /\[Black "Jugador"\]/);
});

test('validación del cambio de bando', async () => {
  const id = await newGame('white');
  assert.equal((await setSide(id, 'red')).status, 400);
  assert.equal((await call('POST', `/${id}/side`, {})).status, 400);
  assert.equal((await setSide(999999, 'black')).status, 404);

  await call('POST', `/${id}/resign`);
  assert.equal((await setSide(id, 'black')).status, 409);
});

// ---------------------------------------------------------------------------
// Deshacer (flecha izquierda)
// ---------------------------------------------------------------------------

const undo = (id) => call('POST', `/${id}/undo`);

test('regla de deshacer: cuántas jugadas quedan', () => {
  const m = (colors) => [...colors].map((color) => ({ color }));
  // Contra el motor: mi jugada y su respuesta.
  assert.equal(pliesAfterUndo({ moves: m('wbwb'), playerColor: 'white', manual: false }), 2);
  // Mi jugada fue la última (p. ej. di mate): solo esa.
  assert.equal(pliesAfterUndo({ moves: m('wbw'), playerColor: 'white', manual: false }), 2);
  // Con negras: mi última jugada (…b) y la respuesta del motor (w).
  assert.equal(pliesAfterUndo({ moves: m('wbwbw'), playerColor: 'black', manual: false }), 3);
  // Con negras, partida acabada en una jugada mía: solo esa.
  assert.equal(pliesAfterUndo({ moves: m('wbwb'), playerColor: 'black', manual: false }), 3);
  // Solo jugó el motor: nada mío que deshacer.
  assert.equal(pliesAfterUndo({ moves: m('w'), playerColor: 'black', manual: false }), null);
  assert.equal(pliesAfterUndo({ moves: [], playerColor: 'white', manual: false }), null);
  // Manual: la última, sea de quien sea.
  assert.equal(pliesAfterUndo({ moves: m('wbw'), playerColor: 'white', manual: true }), 2);
  assert.equal(pliesAfterUndo({ moves: m('w'), playerColor: 'black', manual: true }), 0);
});

test('deshacer contra el motor quita mi jugada y su respuesta, y vuelve a ser mi turno', async () => {
  const id = await newGame('white');
  await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  const mid = await getGame(id);
  await call('POST', `/${id}/moves`, { from: 'd2', to: 'd4' });

  const res = await undo(id);
  assert.equal(res.status, 200);
  assert.equal(res.body.undone, 2);
  assert.deepEqual(res.body.history, mid.history);
  assert.equal(res.body.fen, mid.fen);
  assert.equal(res.body.turn, 'w');
  assert.deepEqual(res.body.lastMove, { from: mid.moves.at(-1).uci.slice(0, 2), to: mid.moves.at(-1).uci.slice(2, 4) });

  // Persistido, y el motor NO vuelve a jugar solo.
  const g = await getGame(id);
  assert.deepEqual(g.history, mid.history);
  assert.equal(g.turn, 'w');

  // Se puede seguir jugando con normalidad, incluso otra jugada distinta.
  const again = await call('POST', `/${id}/moves`, { from: 'g1', to: 'f3' });
  assert.equal(again.status, 200);
  assert.ok(again.body.engineMove);

  // Hasta el principio, y ahí ya no hay nada que deshacer.
  await undo(id);
  const start = await undo(id);
  assert.equal(start.body.history.length, 0);
  assert.equal(start.body.lastMove, null);
  assert.equal((await undo(id)).status, 409);
});

test('con negras no se deshace la apertura del motor', async () => {
  const id = await newGame('black');
  assert.equal((await getGame(id)).history.length, 1);
  assert.equal((await undo(id)).status, 409);
});

test('modo manual: deshace de una en una, de cualquier bando', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  await playSans(id, ['e4', 'e5', 'Nf3']);

  let res = await undo(id);
  assert.equal(res.body.undone, 1);
  assert.deepEqual(res.body.history, ['e4', 'e5']);
  assert.equal(res.body.turn, 'w');
  res = await undo(id);
  assert.deepEqual(res.body.history, ['e4']);
  assert.equal(res.body.turn, 'b');

  // Y se puede jugar otra cosa por negras.
  await playSans(id, ['c5']);
  assert.deepEqual((await getGame(id)).history, ['e4', 'c5']);
});

test('deshacer un jaque mate reabre la partida; el PGN y la revisión se ajustan', async () => {
  const id = await newGame('white');
  await setManual(id, true);
  await playSans(id, ['f3', 'e5', 'g4', 'Qh4#']);
  assert.equal((await getGame(id)).result, '0-1');

  const res = await undo(id);
  assert.equal(res.status, 200);
  assert.equal(res.body.over, false);
  assert.deepEqual(res.body.history, ['f3', 'e5', 'g4']);

  const g = await getGame(id);
  assert.equal(g.result, null);
  assert.equal(g.termination, null);

  const pgn = (await call('GET', `/${id}/pgn`)).body;
  assert.match(pgn, /1\. f3 e5 2\. g4 \*/);
  assert.doesNotMatch(pgn, /Qh4/);

  // Se puede jugar otra cosa en lugar del mate.
  await playSans(id, ['d5']);
  assert.equal((await getGame(id)).over, false);
});

test('una partida abandonada no se deshace', async () => {
  const id = await newGame('white');
  await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  await call('POST', `/${id}/resign`);
  assert.equal((await undo(id)).status, 409);
  assert.equal((await undo(999999)).status, 404);
});

test('deshacer mientras el motor piensa espera a su jugada y la quita junto a la mía', async () => {
  const id = await newGame('white', 10); // ~1 s de búsqueda
  const move = call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  await new Promise((r) => setTimeout(r, 100));
  const res = await undo(id);
  await move;
  assert.equal(res.status, 200);
  assert.equal(res.body.undone, 2, 'mi jugada y la respuesta del motor');
  assert.deepEqual((await getGame(id)).history, []);
});

// ---------------------------------------------------------------------------
// Rehacer (flecha derecha)
// ---------------------------------------------------------------------------

const redo = (id) => call('POST', `/${id}/redo`);

test('rehacer restaura exactamente lo deshecho, también la respuesta del motor', async () => {
  const id = await newGame('white');
  await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  await call('POST', `/${id}/moves`, { from: 'd2', to: 'd4' });
  const full = await getGame(id);

  await undo(id);
  const twice = await undo(id);
  assert.equal(twice.body.redoCount, 2);
  assert.equal((await getGame(id)).redoCount, 2);

  let res = await redo(id);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.history, full.history.slice(0, 2));
  assert.equal(res.body.redoCount, 1);
  assert.equal(res.body.engineMove, null, 'no se le pide otra jugada al motor');

  res = await redo(id);
  assert.deepEqual(res.body.history, full.history);
  assert.equal(res.body.fen, full.fen);
  assert.equal(res.body.redoCount, 0);
  assert.deepEqual(res.body.lastMove, {
    from: full.moves.at(-1).uci.slice(0, 2), to: full.moves.at(-1).uci.slice(2, 4),
  });

  assert.equal((await redo(id)).status, 409, 'nada más que rehacer');
  assert.deepEqual((await getGame(id)).history, full.history);
});

test('una jugada nueva tras deshacer vacía lo que se podía rehacer', async () => {
  const id = await newGame('white', 1, true);
  await playSans(id, ['e4', 'e5', 'Nf3']);
  await undo(id);
  await undo(id);
  assert.equal((await getGame(id)).redoCount, 2);

  await playSans(id, ['c5']); // otra rama
  assert.equal((await getGame(id)).redoCount, 0);
  assert.equal((await redo(id)).status, 409);
  assert.deepEqual((await getGame(id)).history, ['e4', 'c5']);
});

test('rehacer un mate vuelve a cerrar la partida; el PGN lo recoge', async () => {
  const id = await newGame('white', 1, true);
  await playSans(id, ['f3', 'e5', 'g4', 'Qh4#']);
  await undo(id);
  assert.equal((await getGame(id)).result, null);

  const res = await redo(id);
  assert.equal(res.body.over, true);
  assert.equal(res.body.result, '0-1');
  const g = await getGame(id);
  assert.equal(g.result, '0-1');
  assert.equal(g.termination, 'checkmate');
  assert.match((await call('GET', `/${id}/pgn`)).body, /Qh4# 0-1/);
});

test('reiniciar vacía lo que se podía rehacer', async () => {
  const id = await newGame('white', 1, true);
  await playSans(id, ['e4', 'e5']);
  await undo(id);
  await call('POST', `/${id}/restart`);
  assert.equal((await getGame(id)).redoCount, 0);
  assert.equal((await redo(id)).status, 409);
});

test('rehacer: partida inexistente', async () => {
  assert.equal((await redo(999999)).status, 404);
});

// ---------------------------------------------------------------------------
// Reiniciar
// ---------------------------------------------------------------------------

const restart = (id) => call('POST', `/${id}/restart`);
const START_FEN = new Chess().fen();

test('reiniciar vuelve a la posición inicial, misma partida y mismos ajustes', async () => {
  const id = await newGame('white', 2);
  await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  await call('POST', `/${id}/moves`, { from: 'd2', to: 'd4' });

  const res = await restart(id);
  assert.equal(res.status, 200);
  assert.equal(res.body.fen, START_FEN);
  assert.deepEqual(res.body.history, []);
  assert.equal(res.body.engineMove, null);
  assert.equal(res.body.playerColor, 'white');

  const g = await getGame(id);
  assert.equal(g.id, id);
  assert.equal(g.engineLevel, 2);
  assert.deepEqual(g.moves, []);
  assert.equal(g.fen, START_FEN);
  assert.equal(g.result, null);

  // Se juega con normalidad después.
  const move = await call('POST', `/${id}/moves`, { from: 'e2', to: 'e4' });
  assert.ok(move.body.engineMove);
});

test('reiniciar con negras: el motor vuelve a abrir (y solo una vez)', async () => {
  const id = await newGame('black');
  const [a, b] = await Promise.all([restart(id), restart(id)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const g = await getGame(id);
  assert.equal(g.history.length, 1, 'una sola apertura del motor');
  assert.equal(g.turn, 'b');
});

test('reiniciar en modo manual: el motor no abre, el modo se mantiene', async () => {
  const id = await newGame('black');
  await setManual(id, true);
  await playSans(id, ['e5']);
  const res = await restart(id);
  assert.deepEqual(res.body.history, []);
  assert.equal(res.body.manualMode, true);
  assert.equal(res.body.engineMove, null);
});

test('reiniciar tras abandonar o tras un mate reabre la partida y limpia el PGN', async () => {
  const resigned = await newGame('white');
  await call('POST', `/${resigned}/moves`, { from: 'e2', to: 'e4' });
  await call('POST', `/${resigned}/resign`);
  assert.equal((await restart(resigned)).status, 200);
  const g = await getGame(resigned);
  assert.equal(g.result, null);
  assert.equal(g.termination, null);
  assert.equal(g.over, false);

  const mated = await newGame('white');
  await setManual(mated, true);
  await playSans(mated, ['f3', 'e5', 'g4', 'Qh4#']);
  await restart(mated);
  const pgn = (await call('GET', `/${mated}/pgn`)).body;
  assert.doesNotMatch(pgn, /Qh4|0-1/);
  assert.match(pgn, /\*\s*$/);
});

test('reiniciar: partida inexistente', async () => {
  assert.equal((await restart(999999)).status, 404);
});

test('validación de la ruta de modo', async () => {
  const id = await newGame();
  assert.equal((await call('POST', `/${id}/manual`, {})).status, 400);
  assert.equal((await call('POST', `/${id}/manual`, { enabled: 'yes' })).status, 400);
  assert.equal((await setManual(999999, true)).status, 404);
});

// ---------------------------------------------------------------------------
// Reglas del cliente (sin DOM)
// ---------------------------------------------------------------------------

test('cliente: quién puede mover y qué bando se puede coger', () => {
  const base = { busy: false, over: false, switching: false, playerColor: 'white' };
  assert.equal(canMoveNow({ ...base, manual: false, turn: 'w' }), true);
  assert.equal(canMoveNow({ ...base, manual: false, turn: 'b' }), false);
  assert.equal(canMoveNow({ ...base, manual: true, turn: 'b' }), true);
  assert.equal(canMoveNow({ ...base, manual: true, turn: 'w', busy: true }), false);
  assert.equal(canMoveNow({ ...base, manual: true, turn: 'w', switching: true }), false);
  assert.equal(canMoveNow({ ...base, manual: true, turn: 'w', over: true }), false);

  assert.equal(movableColor({ manual: false, playerColor: 'black' }), 'black');
  assert.equal(movableColor({ manual: true, playerColor: 'black' }), 'both');
});

test('cliente: interruptor y reanudación del motor', () => {
  // Se puede activar con el motor pensando, pero no desactivar con una jugada manual en vuelo.
  assert.equal(toggleDisabled({ manual: false, busy: true, over: false, switching: false }), false);
  assert.equal(toggleDisabled({ manual: true, busy: true, over: false, switching: false }), true);
  assert.equal(toggleDisabled({ manual: false, busy: false, over: true, switching: false }), true);
  assert.equal(toggleDisabled({ manual: false, busy: false, over: false, switching: true }), true);

  assert.equal(engineShouldMove({ manual: false, over: false, turn: 'b', playerColor: 'white' }), true);
  assert.equal(engineShouldMove({ manual: true, over: false, turn: 'b', playerColor: 'white' }), false);
  assert.equal(engineShouldMove({ manual: false, over: false, turn: 'w', playerColor: 'white' }), false);
  assert.equal(engineShouldMove({ manual: false, over: true, turn: 'b', playerColor: 'white' }), false);
});
