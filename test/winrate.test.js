import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeScore, evalToWinPercent, winPercentFor,
  moveAccuracy, formatEval, evalToGraphValue,
} from '../src/review/winrate.js';

test('normalizeScore lleva el score de UCI a la perspectiva de las blancas', () => {
  // UCI siempre informa relativo al que mueve: +50 con negras al turno
  // significa que van mejor LAS NEGRAS, o sea -50 para las blancas.
  assert.deepEqual(normalizeScore({ type: 'cp', value: 50 }, 'w'), { cp: 50, mate: null });
  assert.deepEqual(normalizeScore({ type: 'cp', value: 50 }, 'b'), { cp: -50, mate: null });

  assert.deepEqual(normalizeScore({ type: 'mate', value: 3 }, 'w'), { cp: null, mate: 3 });
  assert.deepEqual(normalizeScore({ type: 'mate', value: 3 }, 'b'), { cp: null, mate: -3 });
});

test('una posición igualada vale 50 % de probabilidad de victoria', () => {
  assert.equal(evalToWinPercent({ cp: 0, mate: null }), 50);
});

test('la probabilidad de victoria crece de forma monótona con la evaluación', () => {
  const values = [-900, -300, -100, 0, 100, 300, 900].map((cp) => evalToWinPercent({ cp, mate: null }));
  for (let i = 1; i < values.length; i++) {
    assert.ok(values[i] > values[i - 1], `${values[i]} debería superar a ${values[i - 1]}`);
  }
});

test('el mate se traduce en certeza absoluta', () => {
  assert.equal(evalToWinPercent({ cp: null, mate: 3 }), 100);
  assert.equal(evalToWinPercent({ cp: null, mate: -1 }), 0);
});

test('las evaluaciones extremas se acotan: +50 no vale más que +10', () => {
  const big = evalToWinPercent({ cp: 5000, mate: null });
  const capped = evalToWinPercent({ cp: 1000, mate: null });
  assert.equal(big, capped);
  assert.ok(big < 100, 'una ventaja material nunca debe dar 100 % de certeza');
});

test('winPercentFor invierte la perspectiva para las negras', () => {
  const ev = { cp: 200, mate: null };
  assert.ok(Math.abs(winPercentFor(ev, 'w') + winPercentFor(ev, 'b') - 100) < 1e-9);
  assert.ok(winPercentFor(ev, 'w') > 50);
  assert.ok(winPercentFor(ev, 'b') < 50);
});

test('no perder nada de ventaja es precisión ~100', () => {
  assert.ok(moveAccuracy(50, 50) > 99.9);
});

test('la precisión cae al perder probabilidad de victoria', () => {
  const perfect = moveAccuracy(60, 60);
  const small = moveAccuracy(60, 58);
  const big = moveAccuracy(60, 20);

  assert.ok(small < perfect);
  assert.ok(big < small);
  assert.ok(big < 30, `un desplome de 40 puntos debería hundir la precisión, dio ${big}`);
});

test('mejorar la posición no penaliza ni supera el 100', () => {
  const accuracy = moveAccuracy(40, 80);
  assert.ok(accuracy <= 100);
  assert.ok(accuracy > 99.9);
});

test('formatEval produce el texto que espera la interfaz', () => {
  assert.equal(formatEval({ cp: 135, mate: null }), '+1.35');
  assert.equal(formatEval({ cp: -20, mate: null }), '-0.20');
  assert.equal(formatEval({ cp: 0, mate: null }), '+0.00');
  assert.equal(formatEval({ cp: null, mate: 3 }), 'M3');
  assert.equal(formatEval({ cp: null, mate: -2 }), '-M2');
});

test('el valor de la gráfica se acota y los mates van a los extremos', () => {
  assert.equal(evalToGraphValue({ cp: 250, mate: null }), 2.5);
  assert.equal(evalToGraphValue({ cp: 99999, mate: null }), 10);
  assert.equal(evalToGraphValue({ cp: null, mate: 2 }), 10);
  assert.equal(evalToGraphValue({ cp: null, mate: -2 }), -10);
});
