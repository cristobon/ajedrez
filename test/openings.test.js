import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';

import { lookupPosition, analyzeOpening, positionKey } from '../src/review/openings.js';
import { buildMoveRows } from '../src/game.js';

/** FEN resultante de cada jugada de una línea en SAN. */
function fensFor(sans) {
  return buildMoveRows(sans).map((m) => m.fen_after);
}

test('la clave de posición ignora casilla al paso y contadores', () => {
  // Es justo el motivo de reindexar: chess.js solo informa la casilla al paso
  // cuando la captura es posible, y la base ECO la escribe siempre.
  const conEnPassant = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
  const sinEnPassant = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  assert.equal(positionKey(conEnPassant), positionKey(sinEnPassant));
});

test('reconoce aperturas a partir de posiciones generadas por chess.js', () => {
  const chess = new Chess();
  chess.move('e4');
  const hit = lookupPosition(chess.fen());

  assert.ok(hit, 'debería encontrar 1.e4 pese a la diferencia en la casilla al paso');
  assert.equal(hit.eco, 'B00');
});

test('identifica líneas conocidas con su código ECO', () => {
  const cases = [
    [['e4', 'c5'], 'B20'],
    [['e4', 'e5', 'Nf3', 'Nc6', 'Bb5'], 'C60'],
    [['d4', 'd5', 'c4'], 'D06'],
  ];

  for (const [sans, eco] of cases) {
    const { eco: found } = analyzeOpening(fensFor(sans));
    assert.equal(found, eco, `${sans.join(' ')} debería ser ${eco}`);
  }
});

test('devuelve la apertura más profunda reconocida y cuántas jugadas son teoría', () => {
  const { name, bookPlies } = analyzeOpening(fensFor(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6']));

  assert.ok(name?.includes('Ruy Lopez') || name?.includes('Spanish'), `nombre inesperado: ${name}`);
  assert.ok(bookPlies >= 5, `esperaba al menos 5 jugadas de libro, dio ${bookPlies}`);
});

test('el libro se corta en la primera jugada fuera de teoría', () => {
  // 1.a4 no está en la base: el libro debe terminar de inmediato.
  const { bookPlies, eco } = analyzeOpening(fensFor(['a4', 'h5', 'a5']));
  assert.ok(bookPlies <= 1, `no debería seguir en libro tras 1.a4, dio ${bookPlies}`);
  assert.ok(eco === null || typeof eco === 'string');
});

test('una partida sin jugadas no tiene apertura', () => {
  assert.deepEqual(analyzeOpening([]), { eco: null, name: null, bookPlies: 0 });
});

test('reconoce transposiciones aunque cambie el orden de jugadas', () => {
  // 1.d4 Nf6 2.c4 y 1.c4 Nf6 2.d4 llegan a la misma posición.
  const a = analyzeOpening(fensFor(['d4', 'Nf6', 'c4']));
  const b = analyzeOpening(fensFor(['c4', 'Nf6', 'd4']));
  assert.equal(a.eco, b.eco);
});
