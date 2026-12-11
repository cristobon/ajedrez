/**
 * Tests de `explainAlternative`: la explicación concreta de por qué la
 * jugada recomendada era mejor. Los tres primeros son casos reales,
 * encontrados revisando partidas de verdad (ver el historial de cambios de
 * este archivo si hace falta contexto).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { explainAlternative } from '../src/review/explain.js';

test('explica una pieza que se deja colgada y el rival se lleva gratis', () => {
  // Posición real: 7...Nc6?? deja el alfil de h6 sin defensa (atacado por el
  // alfil de c1, que tampoco tenía defensor propio salvo la dama/torre); lo
  // correcto era resolverlo con Bxc1. Blancas responde Bxh6 y gana la pieza.
  const result = explainAlternative({
    fenBefore: 'rnbq3r/ppp2k1p/3ppnpb/8/2BPP3/2N5/PPP2PPP/R1BQK2R b KQ - 0 7',
    playedUci: 'b8c6', playedSan: 'Nc6',
    bestUci: 'h6c1', bestSan: 'Bxc1',
    recommendedPv: ['h6c1', 'd1c1', 'f7g7', 'c1e3', 'h8f8', 'h2h4'],
    punishPv: ['c1h6', 'd6d5', 'e4d5', 'e6d5', 'c4e2', 'h8e8'],
    color: 'b',
  });
  assert.match(result, /Bxc1/);
  assert.match(result, /Bxh6/);
  assert.match(result, /alfil/);
  assert.match(result, /h6/);
});

test('no dice que "se dejó escapar" un mate si la propia jugada también daba mate', () => {
  // Posición real: había dos mates en uno distintos (Qf2# y Nxe3#); el motor
  // solo puede señalar uno como `bestmove`, pero jugar el otro no es un error.
  const result = explainAlternative({
    fenBefore: 'r3kb1r/ppp2pp1/2n5/3pp2p/3P1Pn1/2P1P1q1/PP1NB3/R1BQ1KN1 b kq - 1 11',
    playedUci: 'g3f2', playedSan: 'Qf2#',
    bestUci: 'g4e3', bestSan: 'Nxe3#',
    recommendedPv: ['g4e3'],
    punishPv: [],
    color: 'b',
  });
  assert.equal(result, null);
});

test('explica un mate forzado que sí se deja escapar de verdad', () => {
  // Mate del pastor: 3...Nf6?? deja mate en una jugada (Dxf7#) y en su lugar
  // se juega otra cosa cualquiera que no lo evita ni lo da.
  const result = explainAlternative({
    fenBefore: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
    playedUci: 'g1f3', playedSan: 'Nf3', // una jugada normal, no el mate
    bestUci: 'h5f7', bestSan: 'Qxf7#',
    recommendedPv: ['h5f7'],
    punishPv: [],
    color: 'w',
  });
  assert.match(result, /Qxf7#/);
  assert.match(result, /mate/);
  assert.match(result, /Nf3/);
});

test('sin motivo material o de mate concreto, no inventa una explicación', () => {
  // Posición inicial: 1.a3 en vez de 1.e4 es una diferencia puramente
  // posicional (o de mérito relativo entre aperturas), no hay una captura ni
  // un mate que lo explique con hechos verificables.
  const result = explainAlternative({
    fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    playedUci: 'a2a3', playedSan: 'a3',
    bestUci: 'e2e4', bestSan: 'e4',
    recommendedPv: ['e2e4', 'c7c5', 'g1f3', 'd7d6'],
    punishPv: ['e7e5', 'g1f3', 'b8c6'],
    color: 'w',
  });
  assert.equal(result, null);
});

test('gana una pieza que la jugada deja pasar (caso inverso)', () => {
  // La recomendada capturaba un caballo suelto del rival de forma limpia
  // (nada lo defiende); jugar otra cosa deja escapar esa ganancia de material.
  const result = explainAlternative({
    fenBefore: '4k3/8/8/1n6/8/8/8/1Q2K3 w - - 0 1',
    playedUci: 'e1e2', playedSan: 'Ke2', // el rey se mueve, ignorando la pieza suelta
    bestUci: 'b1b5', bestSan: 'Qxb5+',
    recommendedPv: ['b1b5'],
    punishPv: [],
    color: 'w',
  });
  assert.match(result, /Qxb5\+/);
  assert.match(result, /caballo/);
  assert.match(result, /b5/);
  assert.match(result, /Ke2/);
});

test('devuelve null si se jugó exactamente la recomendada', () => {
  const result = explainAlternative({
    fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    playedUci: 'e2e4', playedSan: 'e4',
    bestUci: 'e2e4', bestSan: 'e4',
    recommendedPv: ['e2e4'], punishPv: [], color: 'w',
  });
  assert.equal(result, null);
});

test('concuerda en género con piezas femeninas (torre, dama)', () => {
  // "la torre" / "la dama" son femeninas: el pronombre debe ser "recuperarLA",
  // no "recuperarLO" (que es lo que salía antes de corregirlo).
  const result = explainAlternative({
    fenBefore: '4k3/8/8/1r6/8/8/8/1Q2K3 w - - 0 1',
    playedUci: 'e1e2', playedSan: 'Ke2',
    bestUci: 'b1b5', bestSan: 'Qxb5+',
    recommendedPv: ['b1b5'],
    punishPv: [],
    color: 'w',
  });
  assert.match(result, /la torre/);
  assert.match(result, /recuperarla/);
  assert.doesNotMatch(result, /recuperarlo/);
});

test('no afirma una captura "limpia" si el rival la recupera después', () => {
  // El alfil se cambia (Bxc1 Qxc1): es un cambio, no una pieza ganada gratis.
  // No debería salir "gana el alfil ... sin que puedan recuperarlo".
  const result = explainAlternative({
    fenBefore: 'rnbq3r/ppp2k1p/3ppnpb/8/2BPP3/2N5/PPP2PPP/R1BQK2R b KQ - 0 7',
    playedUci: 'g8f6', playedSan: 'algo-distinto', // cualquier otra jugada, no Bxc1
    bestUci: 'h6c1', bestSan: 'Bxc1',
    recommendedPv: ['h6c1', 'd1c1'], // Bxc1 Qxc1: se recupera enseguida
    punishPv: [],
    color: 'b',
  });
  // No debe decir "Bxc1 gana el alfil ... sin que puedan recuperarlo",
  // porque si de hecho SE recupera (Qxc1).
  assert.ok(result === null || !/sin que .* puedan recuperarlo/.test(result));
});
