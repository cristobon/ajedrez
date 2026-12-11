import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';

import { buildMoveRows, gameStatus, resignationStatus, toUci, legalDestinations } from '../src/game.js';

test('buildMoveRows numera, colorea y guarda los FEN de cada jugada', () => {
  const rows = buildMoveRows(['e4', 'e5', 'Nf3']);

  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.ply), [1, 2, 3]);
  assert.deepEqual(rows.map((r) => r.color), ['w', 'b', 'w']);
  assert.deepEqual(rows.map((r) => r.uci), ['e2e4', 'e7e5', 'g1f3']);

  // El encadenado es lo que permite analizar N+1 posiciones en una pasada.
  assert.equal(rows[0].fen_after, rows[1].fen_before);
  assert.equal(rows[1].fen_after, rows[2].fen_before);
});

test('toUci incluye la pieza de coronación', () => {
  const chess = new Chess('8/P7/8/8/8/8/8/K6k w - - 0 1');
  const move = chess.move({ from: 'a7', to: 'a8', promotion: 'q' });
  assert.equal(toUci(move), 'a7a8q');
});

test('detecta el jaque mate y a quién da la victoria', () => {
  // Mate del pastor.
  const chess = new Chess();
  for (const san of ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']) chess.move(san);

  const status = gameStatus(chess);
  assert.equal(status.over, true);
  assert.equal(status.result, '1-0');
  assert.equal(status.termination, 'checkmate');
  assert.match(status.reason, /blancas/);
});

test('detecta el mate del loco a favor de las negras', () => {
  const chess = new Chess();
  for (const san of ['f3', 'e5', 'g4', 'Qh4#']) chess.move(san);

  const status = gameStatus(chess);
  assert.equal(status.result, '0-1');
  assert.equal(status.termination, 'checkmate');
});

test('detecta el rey ahogado como tablas', () => {
  const chess = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
  const status = gameStatus(chess);

  assert.equal(status.over, true);
  assert.equal(status.result, '1/2-1/2');
  assert.equal(status.termination, 'stalemate');
});

test('detecta el material insuficiente', () => {
  const status = gameStatus(new Chess('7k/8/6K1/8/8/8/8/8 w - - 0 1'));
  assert.equal(status.result, '1/2-1/2');
  assert.equal(status.termination, 'insufficient');
});

test('una partida en curso no se da por terminada', () => {
  const status = gameStatus(new Chess());
  assert.deepEqual(status, { over: false, result: null, termination: null, reason: null });
});

test('abandonar da la victoria al rival', () => {
  assert.equal(resignationStatus('white').result, '0-1');
  assert.equal(resignationStatus('black').result, '1-0');
  assert.equal(resignationStatus('white').termination, 'resignation');
});

test('legalDestinations agrupa los destinos por casilla de origen', () => {
  const dests = legalDestinations(new Chess());

  assert.deepEqual(dests.e2.sort(), ['e3', 'e4']);
  assert.deepEqual(dests.g1.sort(), ['f3', 'h3']);
  assert.equal(dests.e1, undefined, 'el rey no tiene jugadas en la posición inicial');
});
