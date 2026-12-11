import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyMove, isSacrifice, materialBalance, applyUci,
  THRESHOLDS, CLASSIFICATIONS, CLASSIFICATION_ORDER,
} from '../src/review/classify.js';
import { Chess } from 'chess.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** Caso base: jugada normal, no de libro, con alternativas. */
function base(overrides = {}) {
  return {
    winBefore: 50,
    winAfter: 50,
    playedUci: 'e2e4',
    bestUci: 'd2d4',
    secondBestWin: null,
    isBook: false,
    legalMoveCount: 20,
    evalBeforeMover: { cp: 0, mate: null },
    evalAfterMover: { cp: 0, mate: null },
    fenBefore: START,
    pvAfter: [],
    color: 'w',
    ...overrides,
  };
}

test('el libro y las jugadas forzadas mandan sobre cualquier otra etiqueta', () => {
  // Aunque la evaluación se desplome, si es teoría o es la única legal se dice.
  assert.equal(classifyMove(base({ isBook: true, winAfter: 10 })), 'book');
  assert.equal(classifyMove(base({ legalMoveCount: 1, winAfter: 10 })), 'forced');
});

test('coincidir con el motor es "mejor jugada"', () => {
  assert.equal(classifyMove(base({ playedUci: 'e2e4', bestUci: 'e2e4' })), 'best');
});

test('los umbrales por pérdida de ventaja caen en el lado correcto', () => {
  const at = (lost) => classifyMove(base({ winBefore: 60, winAfter: 60 - lost }));

  assert.equal(at(1.9), 'excellent');
  assert.equal(at(2.1), 'good');
  assert.equal(at(4.9), 'good');
  assert.equal(at(5.1), 'inaccuracy');
  assert.equal(at(9.9), 'inaccuracy');
  assert.equal(at(10.1), 'mistake');
  assert.equal(at(19.9), 'mistake');
  assert.equal(at(20.1), 'blunder');
});

test('los umbrales declarados coinciden con el comportamiento', () => {
  assert.equal(THRESHOLDS.excellent, 2);
  assert.equal(THRESHOLDS.good, 5);
  assert.equal(THRESHOLDS.inaccuracy, 10);
  assert.equal(THRESHOLDS.mistake, 20);
});

test('la inestabilidad del motor no convierte una mejora en error', () => {
  // Si la evaluación sube tras la jugada, la pérdida es 0, no negativa.
  assert.equal(classifyMove(base({ winBefore: 40, winAfter: 55 })), 'excellent');
});

test('"excelente" exige ser la única jugada que valía', () => {
  const onlyMove = base({
    playedUci: 'e2e4', bestUci: 'e2e4',
    winBefore: 55, winAfter: 55,
    secondBestWin: 30, // la alternativa es 25 puntos peor
  });
  assert.equal(classifyMove(onlyMove), 'great');

  // Con una segunda opción parecida, es simplemente la mejor jugada.
  assert.equal(classifyMove({ ...onlyMove, secondBestWin: 52 }), 'best');
});

test('en posición ya ganada, encontrar "la única" no cuenta como excelente', () => {
  const won = base({
    playedUci: 'e2e4', bestUci: 'e2e4',
    winBefore: 98, winAfter: 98, secondBestWin: 60,
  });
  assert.equal(classifyMove(won), 'best');
});

test('dejar escapar algo decisivo se marca como oportunidad perdida', () => {
  const missed = base({
    winBefore: 95, winAfter: 60,
    playedUci: 'a2a3', bestUci: 'd1h5',
    evalBeforeMover: { cp: null, mate: 2 },   // había mate forzado
    evalAfterMover: { cp: 40, mate: null },    // y se quedó en casi nada
  });
  assert.equal(classifyMove(missed), 'miss');
});

test('rematar es "mejor jugada" aunque el motor haya señalado otro jaque mate distinto', () => {
  // Caso real: varias jugadas dan mate en la misma posición (p. ej. Qf2# y
  // Nxe3#). El motor solo puede reportar UNA como `bestmove`, pero cualquiera
  // que remate es, por definición, tan buena como la que señaló: ambas ganan
  // la partida en el acto, así que "lost" es 0 para las dos.
  const otherMate = base({
    playedUci: 'g3f2',        // Qf2#: la que se jugó
    bestUci: 'g4e3',          // Nxe3#: la que el motor reportó como bestmove
    winBefore: 100, winAfter: 100,
    evalBeforeMover: { cp: null, mate: 1 },
    evalAfterMover: { cp: null, mate: 1 }, // remató: mate ya entregado
  });
  assert.equal(classifyMove(otherMate), 'best');
});

test('un error normal sin ventaja decisiva previa no es oportunidad perdida', () => {
  const plain = base({
    winBefore: 52, winAfter: 30,
    evalBeforeMover: { cp: 20, mate: null },
    evalAfterMover: { cp: -180, mate: null },
  });
  assert.equal(classifyMove(plain), 'blunder');
});

test('materialBalance cuenta desde la perspectiva pedida', () => {
  const chess = new Chess(START);
  assert.equal(materialBalance(chess, 'w'), 0);

  // Sin la dama negra, las blancas van 9 arriba.
  const noQueen = new Chess('rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.equal(materialBalance(noQueen, 'w'), 9);
  assert.equal(materialBalance(noQueen, 'b'), -9);
});

test('un cambio normal no se considera sacrificio', () => {
  // Posición donde un cambio de caballos se reequilibra dentro de la línea.
  const fen = 'rnbqkb1r/pppp1ppp/5n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3';
  const sacrificed = isSacrifice({
    fenBefore: fen,
    playedUci: 'f3e5',        // Cxe5 captura un peón
    pvAfter: ['b8c6', 'e5c6', 'd7c6'], // se recaptura, material equilibrado
    color: 'w',
  });
  assert.equal(sacrificed, false);
});

test('entregar material que no se recupera sí es sacrificio', () => {
  // Las blancas entregan la dama y nada la compensa dentro de la línea.
  // Posición tras 1.e4 e5, con la diagonal d1-h5 despejada.
  const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
  const sacrificed = isSacrifice({
    fenBefore: fen,
    playedUci: 'd1h5',       // Dh5
    pvAfter: ['g7g6', 'h5g6', 'h7g6'], // ...g6 y la dama cae por un peón
    color: 'w',
  });
  assert.equal(sacrificed, true);
});

test('applyUci entiende la coronación y rechaza lo ilegal', () => {
  const promo = new Chess('8/P7/8/8/8/8/8/K6k w - - 0 1');
  assert.equal(applyUci(promo, 'a7a8q'), true);
  assert.equal(promo.fen().startsWith('Q7/'), true);

  assert.equal(applyUci(new Chess(START), 'e2e5'), false);
  assert.equal(applyUci(new Chess(START), 'zz'), false);
});

test('el catálogo de clasificaciones está completo y ordenado', () => {
  assert.equal(CLASSIFICATION_ORDER.length, Object.keys(CLASSIFICATIONS).length);
  // De mejor a peor: la primera es brillante y la última, error grave.
  assert.equal(CLASSIFICATION_ORDER[0], 'brilliant');
  assert.equal(CLASSIFICATION_ORDER.at(-1), 'blunder');
});
