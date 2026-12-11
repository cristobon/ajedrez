/**
 * Tests del parser UCI sobre líneas reales capturadas del motor.
 * No arranca Stockfish: solo comprueba el análisis del texto.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseInfo } from '../src/engine/uci.js';

test('extrae profundidad, score y línea principal', () => {
  const info = parseInfo(
    'info depth 12 seldepth 16 multipv 1 score cp 38 nodes 145238 nps 720000 hashfull 12 time 201 pv e2e4 e7e5 g1f3 d7d5',
  );

  assert.equal(info.depth, 12);
  assert.equal(info.seldepth, 16);
  assert.equal(info.multipv, 1);
  assert.equal(info.nodes, 145238);
  assert.equal(info.time, 201);
  assert.deepEqual(info.score, { type: 'cp', value: 38 });
  assert.deepEqual(info.pv, ['e2e4', 'e7e5', 'g1f3', 'd7d5']);
});

test('entiende los scores de mate, también negativos', () => {
  assert.deepEqual(parseInfo('info depth 10 multipv 1 score mate 1 pv h5f7').score, { type: 'mate', value: 1 });
  assert.deepEqual(parseInfo('info depth 10 multipv 1 score mate -2 pv e1e2').score, { type: 'mate', value: -2 });
});

test('conserva el índice multipv', () => {
  const second = parseInfo('info depth 14 multipv 2 score cp 21 pv d2d4 d7d5');
  assert.equal(second.multipv, 2);
  assert.deepEqual(second.pv, ['d2d4', 'd7d5']);
});

test('marca los scores acotados para poder descartarlos', () => {
  // Un fail-high de la ventana de aspiración: el valor no es fiable todavía.
  const info = parseInfo('info depth 18 multipv 1 score cp 120 lowerbound nodes 900 pv e2e4');
  assert.equal(info.bound, 'lowerbound');
});

test('ignora las líneas que no aportan evaluación', () => {
  assert.equal(parseInfo('info string NNUE evaluation using nn-xxx.nnue'), null);
  assert.equal(parseInfo('info depth 5 currmove e2e4 currmovenumber 1'), null);
  assert.equal(parseInfo('bestmove e2e4 ponder e7e5'), null);
  assert.equal(parseInfo('readyok'), null);
  assert.equal(parseInfo('info depth 1 seldepth 1 nodes 20'), null, 'sin score no sirve');
});

test('acepta una línea principal vacía sin romperse', () => {
  const info = parseInfo('info depth 1 multipv 1 score cp 0');
  assert.deepEqual(info.pv, []);
});

test('la coronación se conserva en la línea principal', () => {
  const info = parseInfo('info depth 20 multipv 1 score mate 1 pv a7a8q');
  assert.deepEqual(info.pv, ['a7a8q']);
});
