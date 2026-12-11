/**
 * Tests de "Mejor jugada" en el servidor: explicaciones (sin motor), caché y
 * errores (con un pool falso) y recomendaciones reales con Stockfish.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';

import { EnginePool } from '../src/engine/pool.js';
import { analyzePosition, createPositionAnalyzer, explainMove, clampDepth, HINT_DEPTH } from '../src/review/hint.js';
import { hintShapes } from '../public/js/hint-state.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** ¿`uci` es legal en `fen`? */
function isLegal(fen, uci) {
  return new Chess(fen).moves({ verbose: true })
    .some((m) => `${m.from}${m.to}${m.promotion ?? ''}` === uci);
}

/** Pool que no arranca nada: responde con `lines` fijas o lanza un error. */
function fakePool({ bestmove, lines = [], error } = {}) {
  const calls = { go: 0 };
  const engine = {
    strengthMode: 'full',
    async setOptions() {},
    async go(args) {
      calls.go++;
      calls.last = args;
      if (error) throw error;
      return { bestmove, ponder: null, lines };
    },
  };
  return { calls, withEngine: (fn) => fn(engine) };
}

// ---------------------------------------------------------------------------
// Explicaciones
// ---------------------------------------------------------------------------

test('explica un mate en una', () => {
  const reasons = explainMove({
    fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
    uci: 'h5f7', pv: ['h5f7'], score: { type: 'mate', value: 1 },
  });
  assert.deepEqual(reasons, ['Da jaque mate.']);
});

test('explica una captura limpia con ganancia de material', () => {
  const reasons = explainMove({
    fen: '4k3/8/8/1n6/8/8/8/1Q2K3 w - - 0 1',
    uci: 'b1b5', pv: ['b1b5', 'e8e7', 'b5b4', 'e7e6'], score: { type: 'cp', value: 600 },
  });
  assert.match(reasons[0], /caballo de b5/);
  assert.match(reasons[0], /gana material \(\+3\)/);
});

test('un cambio no se vende como ganancia de material', () => {
  // 3.Nxe5 en la Petrov: el rival recupera con ...d6 y ...Nxe4.
  const reasons = explainMove({
    fen: 'rnbqkb1r/pppp1ppp/5n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
    uci: 'f3e5', pv: ['f3e5', 'd7d6', 'e5f3', 'f6e4'], score: { type: 'cp', value: 40 },
  });
  assert.ok(reasons.some((r) => /cambio/.test(r)), reasons.join(' | '));
  assert.ok(!reasons.some((r) => /gana material/.test(r)));
});

test('una jugada ilegal no se explica', () => {
  assert.deepEqual(explainMove({ fen: START, uci: 'e2e5', pv: [], score: null }), []);
});

test('detecta un ataque doble real (caballo que ataca rey y torre)', () => {
  const fork = explainMove({
    fen: 'r3k3/8/8/1N6/8/8/8/4K3 w - - 0 1',
    uci: 'b5c7', pv: ['b5c7', 'e8d7', 'c7a8'], score: { type: 'cp', value: 500 },
  });
  assert.ok(fork.some((r) => /ataca a la vez/.test(r) && /rey/.test(r) && /torre/.test(r)), fork.join(' | '));
});

test('en jaque explica cómo se responde', () => {
  // 3.c3 tapa el jaque del alfil de b4.
  const fen = 'rnbqk1nr/pppp1ppp/8/4p3/1b1PP3/8/PPP2PPP/RNBQKBNR w KQkq - 1 3';
  const block = explainMove({ fen, uci: 'c2c3', pv: ['c2c3'], score: { type: 'cp', value: 100 } });
  assert.match(block[0], /Tapa el jaque/);

  const king = explainMove({ fen, uci: 'e1e2', pv: ['e1e2'], score: { type: 'cp', value: -50 } });
  assert.match(king[0], /Saca al rey/);
});

test('jugadas tranquilas: desarrollo, centro y enroque', () => {
  assert.deepEqual(
    explainMove({ fen: START, uci: 'e2e4', pv: ['e2e4'], score: { type: 'cp', value: 30 } }),
    ['Ocupa el centro (e4).'],
  );
  const knight = explainMove({ fen: START, uci: 'g1f3', pv: ['g1f3'], score: { type: 'cp', value: 30 } });
  assert.match(knight[0], /Desarrolla el caballo/);

  const castle = explainMove({
    fen: 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4',
    uci: 'e1g1', pv: ['e1g1'], score: { type: 'cp', value: 30 },
  });
  assert.match(castle[0], /Enroca/);
});

test('coronación', () => {
  const reasons = explainMove({
    fen: '8/P7/8/8/8/8/k7/4K3 w - - 0 1', uci: 'a7a8q', pv: ['a7a8q'], score: { type: 'cp', value: 900 },
  });
  assert.ok(reasons.some((r) => /Corona el peón en dama/.test(r)));
});

test('sin nada concreto, lo dice en vez de inventar', () => {
  const reasons = explainMove({
    fen: '8/8/4k3/8/8/4K3/8/8 w - - 0 1', uci: 'e3d3', pv: ['e3d3', 'e6d6'], score: { type: 'cp', value: 0 },
  });
  assert.match(reasons[0], /posicional/);
});

test('la profundidad se acota y tiene valor por defecto', () => {
  assert.equal(clampDepth(undefined), HINT_DEPTH);
  assert.equal(clampDepth('abc'), HINT_DEPTH);
  assert.equal(clampDepth(2), 8);
  assert.equal(clampDepth(99), 20);
  assert.equal(clampDepth('12'), 12);
});

// ---------------------------------------------------------------------------
// Con pool falso: finales, errores, perspectiva, caché
// ---------------------------------------------------------------------------

test('posición de mate o ahogado: no se consulta al motor', async () => {
  const pool = fakePool();
  const mate = await analyzePosition({ fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', pool });
  assert.equal(mate.over, true);
  assert.equal(mate.bestMove, null);

  const stalemate = await analyzePosition({ fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', pool });
  assert.equal(stalemate.over, true);
  assert.equal(pool.calls.go, 0);
});

test('la evaluación se normaliza a blancas aunque muevan negras', async () => {
  // UCI da el score relativo al que mueve: +150 para negras = -1.50 desde blancas.
  const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2';
  const pool = fakePool({
    bestmove: 'g8f6',
    lines: [
      { multipv: 1, depth: 14, score: { type: 'cp', value: 150 }, pv: ['g8f6'] },
      { multipv: 2, depth: 14, score: { type: 'mate', value: -3 }, pv: ['b8c6'] },
    ],
  });
  const res = await analyzePosition({ fen, pool });
  assert.equal(res.sideToMove, 'b');
  assert.deepEqual(res.eval, { cp: -150, mate: null });
  assert.equal(res.evalText, '-1.50');
  assert.equal(res.bestMove.san, 'Nf6');
  assert.deepEqual(res.alternative.eval, { cp: null, mate: 3 });
  assert.ok(res.alternative.gap > 15);
  assert.match(res.explanation, /única buena/);
});

test('se analiza a fuerza máxima, con la profundidad pedida y MultiPV 2', async () => {
  const pool = fakePool({ bestmove: 'e2e4', lines: [{ multipv: 1, score: { type: 'cp', value: 30 }, pv: ['e2e4'] }] });
  await analyzePosition({ fen: START, pool, depth: 11 });
  assert.equal(pool.calls.last.fen, START);
  assert.equal(pool.calls.last.depth, 11);
  assert.equal(pool.calls.last.multipv, 2);
});

test('casillas a resaltar para jugadas especiales: enroque, al paso, coronación, pieza', async () => {
  const cases = [
    // Enroque corto: el rey va de e1 a g1 (UCI estándar), no a la torre.
    { fen: 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4', uci: 'e1g1', san: 'O-O', from: 'e1', to: 'g1' },
    // Enroque largo de negras.
    { fen: 'r3kbnr/pppqpppp/2n5/3p1b2/3P1B2/2N5/PPPQPPPP/R3KBNR b KQkq - 7 5', uci: 'e8c8', san: 'O-O-O', from: 'e8', to: 'c8' },
    // Al paso: el destino es la casilla vacía f6, no la del peón capturado.
    { fen: 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3', uci: 'e5f6', san: 'exf6', from: 'e5', to: 'f6' },
    // Coronación.
    { fen: '8/P7/8/8/8/8/k7/4K3 w - - 0 1', uci: 'a7a8q', san: 'a8=Q+', from: 'a7', to: 'a8', promotion: 'q' },
    // Torre que no es la última pieza movida: Rad1.
    { fen: 'r4rk1/ppp2ppp/8/8/8/8/PPP2PPP/R4RK1 w - - 0 1', uci: 'a1d1', san: 'Rad1', from: 'a1', to: 'd1' },
  ];

  for (const c of cases) {
    const pool = fakePool({ bestmove: c.uci, lines: [{ multipv: 1, depth: 10, score: { type: 'cp', value: 0 }, pv: [c.uci] }] });
    const res = await analyzePosition({ fen: c.fen, pool });
    assert.equal(res.bestMove.san, c.san);
    assert.equal(res.bestMove.from, c.from, c.san);
    assert.equal(res.bestMove.to, c.to, c.san);
    assert.equal(res.bestMove.promotion, c.promotion ?? null);
    // La pieza resaltada en origen es del bando que mueve.
    const board = new Chess(c.fen);
    assert.equal(board.get(c.from).color, board.turn());

    const { squares, shapes } = hintShapes(res.bestMove);
    assert.equal(squares.get(c.from), 'hint-from');
    assert.equal(squares.get(c.to), 'hint-to');
    assert.deepEqual(shapes, [{ orig: c.from, dest: c.to, brush: 'paleGreen' }]);
    // Analizar no toca la posición.
    assert.equal(board.fen(), c.fen);
  }
});

test('un fallo del motor se propaga como error', async () => {
  const pool = fakePool({ error: new Error('motor caído') });
  await assert.rejects(analyzePosition({ fen: START, pool }), /motor caído/);
});

test('una jugada ilegal del motor no se recomienda', async () => {
  const pool = fakePool({ bestmove: 'e2e5', lines: [{ multipv: 1, score: { type: 'cp', value: 0 }, pv: ['e2e5'] }] });
  await assert.rejects(analyzePosition({ fen: START, pool }), /jugada legal/);
});

test('caché: misma posición y profundidad no repite búsqueda; los errores no se cachean', async () => {
  let calls = 0;
  let fail = true;
  const analyze = async ({ fen, depth }) => {
    calls++;
    if (fail) throw new Error('boom');
    return { fen, depth };
  };
  const analyzer = createPositionAnalyzer({ getPool: async () => ({}), analyze });

  await assert.rejects(analyzer(START, { depth: 12 }), /boom/);
  fail = false;
  const [a, b] = await Promise.all([analyzer(START, { depth: 12 }), analyzer(START, { depth: 12 })]);
  assert.equal(a, b);
  await analyzer(START, { depth: 12 });
  assert.equal(calls, 2, 'una fallida + una compartida por las dos simultáneas');

  await analyzer(START, { depth: 14 });
  assert.equal(calls, 3, 'otra profundidad es otra entrada');
});

test('cancelación: una búsqueda solo se corta cuando nadie la espera ya', async () => {
  let seen;
  const analyze = ({ fen, signal }) => new Promise((resolve, reject) => {
    seen = signal;
    signal.addEventListener('abort', () => {
      const err = new Error('cancelado');
      err.name = 'AbortError';
      reject(err);
    });
    setTimeout(() => resolve({ fen }), 50);
  });
  const analyzer = createPositionAnalyzer({ getPool: async () => ({}), analyze });

  // Dos esperando; se va uno: la búsqueda sigue para el otro.
  const a = new AbortController();
  const first = analyzer(START, { signal: a.signal });
  const second = analyzer(START, { signal: new AbortController().signal });
  await new Promise((r) => setTimeout(r, 5));
  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(seen.aborted, false);
  assert.deepEqual(await second, { fen: START });

  // Se va el único que esperaba: se corta, y no queda nada en caché.
  const other = '8/8/4k3/8/8/4K3/8/8 w - - 0 1';
  const c = new AbortController();
  const lone = analyzer(other, { signal: c.signal });
  await new Promise((r) => setTimeout(r, 5));
  c.abort();
  await assert.rejects(lone, { name: 'AbortError' });
  assert.equal(seen.aborted, true);
  assert.deepEqual(await analyzer(other), { fen: other }, 'se vuelve a buscar de cero');
});

// ---------------------------------------------------------------------------
// Con Stockfish de verdad
// ---------------------------------------------------------------------------

test('con Stockfish', async (t) => {
  const pool = await new EnginePool({ size: 1 }).start();
  t.after(() => pool.stop());

  await t.test('recomienda una jugada legal en la posición inicial', async () => {
    const res = await analyzePosition({ fen: START, pool, depth: 10 });
    assert.ok(isLegal(START, res.bestMove.uci), res.bestMove.uci);
    assert.ok(res.explanation.length > 0);
    assert.ok(res.alternative && res.alternative.san !== res.bestMove.san);
  });

  await t.test('juega con negras: jugada legal de negras', async () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
    const res = await analyzePosition({ fen, pool, depth: 10 });
    assert.equal(res.sideToMove, 'b');
    assert.ok(isLegal(fen, res.bestMove.uci));
    assert.equal(new Chess(fen).get(res.bestMove.from).color, 'b');
  });

  await t.test('encuentra el mate en una y lo indica', async () => {
    const fen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    const res = await analyzePosition({ fen, pool, depth: 10 });
    assert.equal(res.bestMove.san, 'Qxf7#');
    assert.deepEqual(res.eval, { cp: null, mate: 1 });
    assert.match(res.explanation, /jaque mate/);
  });

  await t.test('en jaque, la recomendación lo resuelve', async () => {
    const fen = 'rnbqk1nr/pppp1ppp/8/4p3/1b1PP3/8/PPP2PPP/RNBQKBNR w KQkq - 1 3';
    const res = await analyzePosition({ fen, pool, depth: 10 });
    assert.ok(isLegal(fen, res.bestMove.uci));
    assert.match(res.explanation, /jaque/);
  });

  await t.test('stop corta una búsqueda larga y deja el motor listo', async () => {
    await pool.withEngine(async (engine) => {
      const started = Date.now();
      const search = engine.go({ fen: START, depth: 40 });
      setTimeout(() => engine.stop(), 100);
      const { bestmove } = await search;
      assert.ok(Date.now() - started < 2000, 'debería cortar casi al instante');
      assert.ok(isLegal(START, bestmove));
      assert.equal(engine.busy, false);
    });
  });

  await t.test('un análisis cancelado lanza AbortError y libera el motor', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = analyzePosition({ fen: START, pool, depth: 40, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(Date.now() - started < 3000);
    assert.equal(pool.stats.idle, 1);
  });

  await t.test('la jugada del rival se cuela delante de los análisis en cola', async () => {
    const order = [];
    let release;
    let held;
    const holding = new Promise((r) => { held = r; });
    const holder = pool.withEngine(() => new Promise((r) => { release = r; held(); }));
    await holding; // el motor ya está ocupado: lo que venga ahora hace cola
    const normal = pool.withEngine(async () => { order.push('análisis'); });
    const high = pool.withEngine(async () => { order.push('rival'); }, { priority: 'high' });
    release();
    await Promise.all([holder, normal, high]);
    assert.deepEqual(order, ['rival', 'análisis']);
  });

  await t.test('coronación y al paso salen en UCI y SAN correctos', async () => {
    const promo = '8/P7/8/8/8/8/k7/4K3 w - - 0 1';
    const p = await analyzePosition({ fen: promo, pool, depth: 10 });
    assert.ok(isLegal(promo, p.bestMove.uci));
    if (p.bestMove.from === 'a7') assert.equal(p.bestMove.promotion, p.bestMove.uci[4]);

    // Con captura al paso disponible (exd3).
    const ep = '8/8/8/2k5/3Pp3/8/8/4K3 b - d3 0 1';
    const e = await analyzePosition({ fen: ep, pool, depth: 10 });
    assert.ok(isLegal(ep, e.bestMove.uci));
  });
});
