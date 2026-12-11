/**
 * Test de integración: analiza partidas conocidas con Stockfish de verdad.
 *
 * Es el único test que arranca el motor, así que usa profundidad baja y un pool
 * pequeño. Aun así tarda unos segundos.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { EnginePool } from '../src/engine/pool.js';
import { analyzeGame } from '../src/review/analyze.js';
import { buildMoveRows } from '../src/game.js';

const DEPTH = 10;
let pool;

test.before(async () => {
  pool = await new EnginePool({ size: 2 }).start();
});

test.after(async () => {
  await pool?.stop();
});

test('el mate del pastor: castiga la jugada que permite el mate y premia el remate', async () => {
  // 1.e4 e5 2.Ac4 Cc6 3.Dh5 Cf6?? 4.Dxf7#
  const moves = buildMoveRows(['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']);
  const review = await analyzeGame({ moves, pool, depth: DEPTH });

  const byPly = Object.fromEntries(review.moves.map((m) => [m.ply, m]));

  // 6. ...Cf6?? permite mate en uno: es el error más grave de la partida.
  assert.equal(byPly[6].san, 'Nf6');
  assert.equal(byPly[6].classification, 'blunder');
  assert.ok(byPly[6].lost > 40, `debería perder mucha ventaja, perdió ${byPly[6].lost}`);

  // 7. Dxf7# es forzosamente la mejor jugada.
  assert.equal(byPly[7].san, 'Qxf7#');
  assert.equal(byPly[7].classification, 'best');

  // Quien da mate acaba con mucha mejor precisión que quien lo permite.
  assert.ok(
    review.accuracy.white > review.accuracy.black,
    `blancas ${review.accuracy.white} vs negras ${review.accuracy.black}`,
  );

  // La apertura se reconoce y las primeras jugadas son teoría.
  assert.ok(review.summary.opening.eco, 'debería identificar un código ECO');
  assert.ok(review.summary.opening.bookPlies >= 2);
  assert.equal(byPly[1].classification, 'book');

  // El error aparece entre los momentos clave.
  assert.ok(review.summary.keyMoments.some((m) => m.ply === 6));
});

test('la gráfica cubre todas las posiciones, incluida la inicial', async () => {
  const moves = buildMoveRows(['e4', 'e5', 'Nf3', 'Nc6']);
  const review = await analyzeGame({ moves, pool, depth: DEPTH });

  assert.equal(review.summary.graph.length, moves.length + 1);
  assert.equal(review.summary.winSeries.length, moves.length + 1);
  assert.equal(review.moves.length, moves.length);
});

test('informa del progreso hasta completar todas las posiciones', async () => {
  const moves = buildMoveRows(['d4', 'd5', 'c4']);
  const updates = [];

  const review = await analyzeGame({
    moves, pool, depth: DEPTH,
    onProgress: (p) => updates.push(p),
  });

  assert.equal(updates.length, moves.length + 1);
  assert.equal(updates.at(-1).done, updates.at(-1).total);
  assert.equal(updates.at(-1).total, moves.length + 1);
  assert.ok(review.accuracy.white >= 0);
});

test('una jugada única se marca como forzada', async () => {
  // Tras 1.f4 Ca6 2.e3 f5 3.Dh5+, el jaque por la diagonal h5-e8 solo admite
  // el bloqueo con ...g6: es la ÚNICA jugada legal de la posición.
  const sans = ['f4', 'Na6', 'e3', 'f5', 'Qh5+', 'g6'];
  const moves = buildMoveRows(sans);
  const review = await analyzeGame({ moves, pool, depth: DEPTH });

  const last = review.moves.at(-1);
  assert.equal(last.san, 'g6');
  assert.equal(last.classification, 'forced');
});

test('toda jugada sale clasificada y con su precisión en rango', async () => {
  const moves = buildMoveRows(['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6']);
  const review = await analyzeGame({ moves, pool, depth: DEPTH });

  for (const move of review.moves) {
    assert.ok(move.classification, `ply ${move.ply} sin clasificar`);
    assert.ok(move.accuracy >= 0 && move.accuracy <= 100, `precisión fuera de rango: ${move.accuracy}`);
    assert.ok(move.winBefore >= 0 && move.winBefore <= 100);
    assert.ok(move.comment.length > 0);
  }

  // El conteo por clasificación debe cuadrar con el número de jugadas.
  const total = Object.values(review.summary.counts.w).reduce((a, b) => a + b, 0)
    + Object.values(review.summary.counts.b).reduce((a, b) => a + b, 0);
  assert.equal(total, moves.length);
});

test('el análisis usa la fuerza máxima aunque el motor venga de jugar débil', async () => {
  // Los motores del pool se comparten con la partida. Si un nivel bajo dejara
  // puesto su `Skill Level`, el análisis propondría disparates.
  await pool.withEngine(async (engine) => {
    await engine.setOptions({ 'UCI_LimitStrength': false, 'Skill Level': 0 });
    engine.strengthMode = 'level:1';
  });

  const moves = buildMoveRows(['e4']);
  const review = await analyzeGame({ moves, pool, depth: 12 });

  // Desde la posición inicial, a fuerza plena, la mejor jugada es una apertura
  // normal, nunca un movimiento de peón de flanco.
  assert.ok(
    ['e4', 'd4', 'Nf3', 'c4', 'g3', 'e3'].includes(review.moves[0].bestMoveSan),
    `mejor jugada sospechosa: ${review.moves[0].bestMoveSan}`,
  );
});
