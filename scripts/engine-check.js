/**
 * Smoke test del motor: valida que Stockfish arranca como proceso hijo,
 * responde UCI, devuelve jugadas sensatas y no bloquea el hilo principal.
 *
 *   npm run engine:check
 */
import { Engine } from '../src/engine/uci.js';

const t0 = Date.now();
console.log('Arrancando Stockfish en un proceso hijo…');

const engine = await Engine.create();
console.log(`✓ Motor listo en ${Date.now() - t0} ms`);

await engine.setOption('Hash', 32);
await engine.newGame();

// 1) Posición inicial: cualquier motor decente propone una apertura normal.
const t1 = Date.now();
const start = await engine.go({ depth: 12, multipv: 2 });
console.log(`✓ Posición inicial (depth 12, multipv 2) en ${Date.now() - t1} ms`);
console.log('  bestmove:', start.bestmove);
for (const l of start.lines) {
  console.log(`  pv${l.multipv}: ${l.score.type} ${l.score.value} · depth ${l.depth} · ${l.pv.slice(0, 6).join(' ')}`);
}

if (!start.bestmove) throw new Error('No se obtuvo bestmove en la posición inicial');
if (start.lines.length !== 2) throw new Error(`MultiPV 2 devolvió ${start.lines.length} líneas`);

// 2) Mate en uno: comprueba que detecta mate y lo reporta como score de mate.
//    Posición tras 1.e4 e5 2.Ac4 Cc6 3.Dh5 Cf6?? — las blancas dan mate con Dxf7#.
const mateFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
const mate = await engine.go({ fen: mateFen, depth: 12 });
console.log('✓ Mate en uno → bestmove:', mate.bestmove, '| score:', JSON.stringify(mate.lines[0]?.score));

if (mate.bestmove !== 'h5f7') throw new Error(`Esperaba h5f7 (Dxf7#), obtuve ${mate.bestmove}`);
if (mate.lines[0]?.score.type !== 'mate') throw new Error('No reportó un score de mate');

// 3) El hilo principal sigue vivo mientras el motor piensa. Esta es LA razón
//    de sacar Stockfish a otro proceso, así que conviene comprobarlo de verdad:
//    se usa una posición compleja y `movetime` para garantizar una búsqueda larga.
const complexFen = 'r1bq1rk1/pp2bppp/2n2n2/2pp4/3P4/2N1PN2/PPQ1BPPP/R1B2RK1 w - - 0 9';
let ticks = 0;
const ticker = setInterval(() => ticks++, 10);
const t2 = Date.now();
await engine.go({ fen: complexFen, movetime: 1000 });
clearInterval(ticker);
const elapsed = Date.now() - t2;
console.log(`✓ El hilo principal siguió respondiendo: ${ticks} ticks durante ${elapsed} ms de búsqueda`);
if (ticks < 10) throw new Error(`El event loop quedó bloqueado (solo ${ticks} ticks en ${elapsed} ms)`);

// 4) Dos motores a la vez: valida el paralelismo real que usará la revisión.
const t3 = Date.now();
const [a, b] = await Promise.all([Engine.create(), Engine.create()]);
const both = await Promise.all([
  a.go({ fen: complexFen, movetime: 700 }),
  b.go({ fen: mateFen, movetime: 700 }),
]);
console.log(`✓ Dos motores en paralelo en ${Date.now() - t3} ms → ${both.map((r) => r.bestmove).join(', ')}`);
await Promise.all([a.destroy(), b.destroy()]);

await engine.destroy();
console.log(`\nTodo correcto en ${Date.now() - t0} ms.`);
process.exit(0);
