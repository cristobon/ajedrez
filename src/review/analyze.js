/**
 * Pipeline de revisión de una partida.
 *
 * Idea central: para una partida de N jugadas se evalúan N+1 POSICIONES, no 2N.
 * La evaluación "después de la jugada i" es exactamente la misma que la de
 * "antes de la jugada i+1", así que una sola pasada por las posiciones da todos
 * los pares antes/después. Con MultiPV 2 se obtiene además la segunda mejor
 * jugada, necesaria para detectar las jugadas "Excelente" (la única que valía).
 */
import { Chess } from 'chess.js';
import { createRequire } from 'node:module';

import { normalizeScore, winPercentFor, moveAccuracy, evalToGraphValue, formatEval } from './winrate.js';
import { playerAccuracy, estimateRating } from './accuracy.js';
import { classifyMove, describeMove, CLASSIFICATION_ORDER, applyUci, THRESHOLDS } from './classify.js';
import { explainAlternative } from './explain.js';
import { analyzeOpening } from './openings.js';
import { setFullStrength } from '../engine/levels.js';

const require = createRequire(import.meta.url);
const { buildVersion } = require('stockfish/package.json');

export const ENGINE_NAME = `Stockfish ${buildVersion}`;
export const DEPTHS = { fast: 12, normal: 16, deep: 20 };
export const DEFAULT_DEPTH = DEPTHS.normal;

/**
 * Evaluación de una posición ya terminada.
 *
 * Se usa `mate: ±1` para decir "el mate ya está dado". El valor solo alimenta
 * el cálculo de probabilidad de victoria (que da 100 o 0, que es lo correcto);
 * la UI no muestra evaluación en la posición final, muestra el resultado.
 */
export function terminalEval(chess) {
  if (chess.isCheckmate()) {
    const winner = chess.turn() === 'w' ? 'b' : 'w'; // el que mueve está mateado
    return { cp: null, mate: winner === 'w' ? 1 : -1 };
  }
  return { cp: 0, mate: null }; // tablas de cualquier tipo
}

/** Convierte una jugada UCI a notación algebraica (SAN) en una posición dada. */
function uciToSan(fen, uci) {
  if (!uci) return null;
  try {
    const chess = new Chess(fen);
    const move = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4] : undefined,
    });
    return move?.san ?? null;
  } catch {
    return null;
  }
}

/** Convierte una línea principal en UCI a una secuencia legible en SAN. */
function pvToSan(fen, pv = [], max = 8) {
  const chess = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, max)) {
    const before = chess.turn();
    const number = chess.moveNumber();
    if (!applyUci(chess, uci)) break;
    const san = chess.history().at(-1);
    out.push(before === 'w' ? `${number}.${san}` : (out.length === 0 ? `${number}...${san}` : san));
  }
  return out.join(' ');
}

/**
 * Analiza una partida completa.
 *
 * @param {object[]} moves   filas de `moves` en orden (ply, san, uci, color, fen_before, fen_after)
 * @param {object}   pool    EnginePool
 * @param {number}   depth   profundidad de búsqueda
 * @param {function} onProgress  ({done, total}) => void
 */
export async function analyzeGame({ moves, pool, depth = DEFAULT_DEPTH, onProgress }) {
  if (moves.length === 0) throw new Error('La partida no tiene jugadas que analizar');

  // N+1 posiciones: la inicial más la resultante de cada jugada.
  const positions = [moves[0].fen_before, ...moves.map((m) => m.fen_after)];

  const total = positions.length;
  let done = 0;

  const evaluated = await pool.map(positions, async (fen, _i, engine) => {
    const chess = new Chess(fen);

    // En una posición terminada no hay nada que buscar: el motor devolvería
    // `bestmove (none)` y ninguna evaluación.
    if (chess.isGameOver()) {
      done++;
      onProgress?.({ done, total });
      return { fen, sideToMove: chess.turn(), terminal: true, ev: terminalEval(chess), lines: [], bestmove: null };
    }

    // El pool se comparte con la partida, donde el motor puede haber quedado
    // limitado a un nivel bajo. Analizar con fuerza reducida daría "mejores
    // jugadas" sin sentido.
    await setFullStrength(engine);

    const result = await engine.go({ fen, depth, multipv: 2 });
    done++;
    onProgress?.({ done, total });

    return {
      fen,
      sideToMove: chess.turn(),
      terminal: false,
      // El score de UCI es relativo al lado que mueve: se normaliza aquí, una
      // sola vez, a la perspectiva de las blancas.
      ev: normalizeScore(result.lines[0]?.score, chess.turn()),
      lines: result.lines,
      bestmove: result.bestmove,
    };
  });

  // Probabilidad de victoria de las blancas en cada posición: alimenta tanto la
  // gráfica como el peso por volatilidad de la precisión.
  const winSeries = evaluated.map((p) => winPercentFor(p.ev, 'w'));

  const { eco, name: openingName, bookPlies } = analyzeOpening(moves.map((m) => m.fen_after));

  const analysed = moves.map((move, i) => {
    const before = evaluated[i];
    const after = evaluated[i + 1];
    const color = move.color;

    const winBefore = winPercentFor(before.ev, color);
    const winAfter = winPercentFor(after.ev, color);

    const bestUci = before.bestmove;
    const bestSan = uciToSan(move.fen_before, bestUci);

    // La segunda línea viene con el score relativo al que mueve, que es
    // justamente `color`, así que basta normalizar y volver a su perspectiva.
    const secondLine = before.lines[1];
    const secondBestWin = secondLine
      ? winPercentFor(normalizeScore(secondLine.score, color), color)
      : null;
    const secondBestSan = secondLine?.pv?.[0] ? uciToSan(move.fen_before, secondLine.pv[0]) : null;
    // La segunda línea es la jugada que se hizo y vale lo mismo que la primera:
    // es tan "mejor jugada" como la que el motor puso arriba.
    const equivalentUcis = secondLine?.pv?.[0] === move.uci && secondBestWin != null
      && winBefore - secondBestWin < THRESHOLDS.equivalent ? [move.uci] : [];

    const chessBefore = new Chess(move.fen_before);
    const legalMoveCount = chessBefore.moves().length;

    const classification = classifyMove({
      winBefore,
      winAfter,
      playedUci: move.uci,
      bestUci,
      secondBestWin,
      isBook: move.ply <= bookPlies,
      legalMoveCount,
      evalBeforeMover: moverEval(before.ev, color),
      evalAfterMover: moverEval(after.ev, color),
      fenBefore: move.fen_before,
      // La línea principal DESDE la posición ya jugada: sirve para ver si el
      // material entregado se recupera o no (detección de sacrificio).
      pvAfter: after.lines[0]?.pv ?? [],
      color,
      equivalentUcis,
    });

    return {
      ply: move.ply,
      san: move.san,
      uci: move.uci,
      color,
      fenBefore: move.fen_before,
      fenAfter: move.fen_after,

      evalBefore: before.ev,
      evalAfter: after.ev,
      evalBeforeText: formatEval(before.ev),
      evalAfterText: formatEval(after.ev),
      graphValue: evalToGraphValue(after.ev),

      winBefore,
      winAfter,
      lost: Math.max(0, winBefore - winAfter),

      bestMoveUci: bestUci,
      bestMoveSan: bestSan,
      bestPv: pvToSan(move.fen_before, before.lines[0]?.pv ?? []),
      secondBestSan,

      classification,
      accuracy: moveAccuracy(winBefore, winAfter),
      comment: describeMove({ classification, san: move.san, bestSan }),
      // Motivo concreto (mate que se da/deja escapar, pieza que se gana o se
      // pierde limpiamente), o null si la diferencia es posicional y no hay
      // nada verificable que afirmar. Necesita las líneas EN UCI (no las ya
      // formateadas a SAN de arriba), así que se calcula aquí, no al vuelo en
      // cada carga de la revisión.
      explanation: explainAlternative({
        fenBefore: move.fen_before,
        playedUci: move.uci,
        playedSan: move.san,
        bestUci,
        bestSan,
        recommendedPv: before.lines[0]?.pv ?? [],
        punishPv: after.lines[0]?.pv ?? [],
        color,
      }),
    };
  });

  // -----------------------------------------------------------------------
  // Agregados por jugador
  // -----------------------------------------------------------------------
  const accuracy = {};
  for (const color of ['w', 'b']) {
    const own = analysed.filter((m) => m.color === color);
    // Índice de la posición ANTERIOR a cada jugada dentro de `winSeries`.
    const indexes = own.map((m) => m.ply - 1);
    const value = playerAccuracy(own.map((m) => m.accuracy), winSeries, indexes);

    const key = color === 'w' ? 'white' : 'black';
    accuracy[key] = Number(value.toFixed(1));
    accuracy[`${key}Rating`] = estimateRating(value);
  }

  const counts = { w: {}, b: {} };
  for (const key of CLASSIFICATION_ORDER) {
    counts.w[key] = 0;
    counts.b[key] = 0;
  }
  for (const m of analysed) counts[m.color][m.classification]++;

  // Momentos clave: las jugadas que más cambiaron la partida. Las de libro se
  // excluyen porque su evaluación oscila por ruido, no por mérito.
  const keyMoments = analysed
    .filter((m) => m.classification !== 'book' && m.lost >= 10)
    .sort((a, b) => b.lost - a.lost)
    .slice(0, 5)
    .map((m) => ({
      ply: m.ply,
      san: m.san,
      color: m.color,
      lost: Number(m.lost.toFixed(1)),
      classification: m.classification,
      comment: m.comment,
    }))
    .sort((a, b) => a.ply - b.ply);

  return {
    depth,
    engineName: ENGINE_NAME,
    accuracy,
    moves: analysed,
    summary: {
      counts,
      keyMoments,
      opening: { eco, name: openingName, bookPlies },
      // La gráfica necesita también la posición inicial, de ahí el 0 al frente.
      graph: [evalToGraphValue(evaluated[0].ev), ...analysed.map((m) => m.graphValue)],
      winSeries,
    },
  };
}

/** Pasa una evaluación en perspectiva de blancas a la de `color`. */
function moverEval(ev, color) {
  if (color === 'w') return ev;
  return {
    cp: ev.cp == null ? null : -ev.cp,
    mate: ev.mate == null ? null : -ev.mate,
  };
}
