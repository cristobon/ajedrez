import test from 'node:test';
import assert from 'node:assert/strict';

import { playerAccuracy, estimateRating, harmonicMean, stdev } from '../src/review/accuracy.js';

/** Serie de probabilidad de victoria plana, para aislar el efecto estudiado. */
const flatSeries = (n, value = 50) => Array.from({ length: n }, () => value);
const indexes = (n) => Array.from({ length: n }, (_, i) => i * 2);

test('una partida impecable ronda el 100 % de precisión', () => {
  const accuracies = Array.from({ length: 20 }, () => 100);
  const result = playerAccuracy(accuracies, flatSeries(40), indexes(20));
  assert.ok(result > 99, `esperaba casi 100, dio ${result}`);
});

test('una partida llena de errores graves da una precisión baja', () => {
  const accuracies = Array.from({ length: 20 }, () => 15);
  const result = playerAccuracy(accuracies, flatSeries(40), indexes(20));
  assert.ok(result < 30, `esperaba menos de 30, dio ${result}`);
});

test('la media armónica castiga los errores puntuales más que la aritmética', () => {
  // 19 jugadas perfectas y un desastre.
  const accuracies = [...Array.from({ length: 19 }, () => 100), 0];
  const arithmetic = accuracies.reduce((a, b) => a + b, 0) / accuracies.length; // 95
  const result = playerAccuracy(accuracies, flatSeries(40), indexes(20));

  assert.ok(result < arithmetic, `${result} debería quedar por debajo de la media aritmética ${arithmetic}`);
});

test('el resultado siempre queda dentro de 0-100', () => {
  for (const value of [0, 1, 50, 99, 100]) {
    const result = playerAccuracy(flatSeries(10, value), flatSeries(20), indexes(10));
    assert.ok(result >= 0 && result <= 100, `fuera de rango: ${result}`);
  }
});

test('sin jugadas propias la precisión es 100 y no falla', () => {
  assert.equal(playerAccuracy([], [], []), 100);
});

test('una precisión de 0 no rompe la media armónica', () => {
  const result = playerAccuracy([0, 0, 0], flatSeries(6), indexes(3));
  assert.ok(Number.isFinite(result), 'el resultado debe ser finito');
  assert.ok(result >= 0);
});

test('harmonicMean queda por debajo de la media aritmética con valores dispares', () => {
  assert.ok(harmonicMean([100, 1]) < 50.5);
});

test('stdev vale 0 en una serie constante', () => {
  assert.equal(stdev([5, 5, 5, 5]), 0);
  assert.ok(stdev([0, 100]) > 0);
});

test('el Elo estimado crece con la precisión y está acotado', () => {
  const ratings = [0, 40, 60, 75, 85, 95, 100].map(estimateRating);
  for (let i = 1; i < ratings.length; i++) {
    assert.ok(ratings[i] >= ratings[i - 1], 'debería ser monótono');
  }
  assert.equal(estimateRating(0), 100);
  assert.equal(estimateRating(100), 2800);
  assert.ok(Number.isInteger(estimateRating(73.4)));
});
