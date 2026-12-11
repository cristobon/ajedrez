/**
 * Entrenador: valoración inmediata de UNA jugada durante la partida.
 *
 * Se analiza la posición ANTES de la jugada (con MultiPV, para conocer la mejor
 * jugada y las alternativas) y la posición DESPUÉS (para saber cómo queda y
 * cuál es la respuesta más fuerte del rival). Con eso se clasifica la jugada
 * con el MISMO `classifyMove` que usa la revisión de partida, para que el
 * feedback en vivo y el Game Review nunca se contradigan.
 *
 * Convenios:
 *   - Las evaluaciones guardadas van SIEMPRE desde la perspectiva de las
 *     blancas (`normalizeScore`), como en el resto del proyecto.
 *   - Toda comparación se hace en probabilidad de victoria vista por QUIEN
 *     MUEVE (`winPercentFor(ev, color)`), nunca restando puntuaciones de
 *     perspectivas opuestas.
 *
 * El análisis para el entrenador NO tiene nada que ver con el nivel del rival:
 * se analiza siempre a fuerza completa (`setFullStrength`) y a la profundidad
 * del entrenador, aunque el rival juegue en nivel 1.
 */
import { Chess } from 'chess.js';

import { normalizeScore, winPercentFor, formatEval, moveAccuracy } from './winrate.js';
import { classifyMove, CLASSIFICATIONS, THRESHOLDS, PIECE_VALUES } from './classify.js';
import { analyzeOpening } from './openings.js';
import { terminalEval } from './analyze.js';
import { pvToSan, abortError } from './hint.js';
import { buildFeedback, detectMotifs } from './coach-explain.js';
import { setFullStrength } from '../engine/levels.js';
import { chessFromSans, toUci } from '../game.js';

/** Profundidad por defecto: ~0,5 s por posición con la red NNUE completa. */
export const COACH_DEPTH = Number(process.env.COACH_DEPTH) || 14;
export const COACH_DEPTH_RANGE = { min: 8, max: 20 };
/** Tope de tiempo por búsqueda: el feedback tiene que llegar enseguida. */
export const COACH_MOVETIME = 2500;
/** Tres líneas: la mejor, y dos más para reconocer jugadas equivalentes. */
export const COACH_MULTIPV = 3;
/** Partidas más largas que esto no son razonables y solo servirían para abusar. */
export const MAX_HISTORY = 600;

/** Ajustes propios del entrenador (los de clasificación están en `THRESHOLDS`). */
export const COACH_THRESHOLDS = {
  // Por debajo de esta probabilidad de victoria, el que mueve está perdiendo:
  // encontrar la mejor jugada ahí es "la mejor defensa".
  bestDefenseMaxWin: 30,
};

export function clampCoachDepth(value) {
  const depth = Number(value);
  if (!Number.isFinite(depth)) return COACH_DEPTH;
  return Math.max(COACH_DEPTH_RANGE.min, Math.min(COACH_DEPTH_RANGE.max, Math.round(depth)));
}

/** Error con código HTTP, para que la ruta distinga culpa del cliente de fallo del motor. */
function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Jugada de chess.js para un UCI en una posición, o null si no es legal. */
function moveFromUci(chess, uci) {
  if (typeof uci !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return null;
  try {
    return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  } catch {
    return null;
  }
}

/**
 * Busca en una posición y devuelve sus líneas YA normalizadas a la perspectiva
 * de las blancas. Es la función que se cachea por FEN.
 *
 * @returns {Promise<{fen, sideToMove, terminal, ev, bestmove, depth, lines: {uci, pv, ev}[]}>}
 */
export async function searchPosition({ fen, pool, depth = COACH_DEPTH, signal }) {
  const chess = new Chess(fen);
  const sideToMove = chess.turn();

  // Posición terminada: no hay nada que buscar y el motor no devolvería score.
  if (chess.isGameOver()) {
    return { fen, sideToMove, terminal: true, ev: terminalEval(chess), bestmove: null, depth: 0, lines: [] };
  }

  if (signal?.aborted) throw abortError();
  const result = await pool.withEngine(async (engine) => {
    if (signal?.aborted) throw abortError();
    // El motor puede venir de hacer de rival a nivel bajo.
    await setFullStrength(engine);
    const stop = () => engine.stop();
    signal?.addEventListener('abort', stop);
    try {
      return await engine.go({ fen, depth, movetime: COACH_MOVETIME, multipv: COACH_MULTIPV });
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  });
  // Una búsqueda cortada es poco profunda: ni se usa ni se cachea.
  if (signal?.aborted) throw abortError();

  const lines = result.lines
    .filter((l) => l.pv?.length && l.score)
    .map((l) => ({ uci: l.pv[0], pv: l.pv, ev: normalizeScore(l.score, sideToMove), depth: l.depth }));

  // Sin una sola línea con evaluación no hay nada fiable que decir. Mejor
  // fallar que inventarse una evaluación de 0.00.
  if (lines.length === 0) throw new Error('El motor no devolvió ninguna evaluación');

  return {
    fen,
    sideToMove,
    terminal: false,
    ev: lines[0].ev,
    bestmove: result.bestmove ?? lines[0].uci,
    depth: lines[0].depth ?? depth,
    lines,
  };
}

/** Fase de la partida, para afinar consejos ("en la apertura…"). */
export function gamePhase(chess, ply) {
  let pieces = 0;
  for (const row of chess.board()) {
    for (const sq of row) if (sq && sq.type !== 'p' && sq.type !== 'k') pieces += PIECE_VALUES[sq.type];
  }
  if (pieces <= 26) return 'endgame';
  return ply <= 20 ? 'opening' : 'middlegame';
}

/**
 * ¿La jugada es teoría? Se mira la partida entera: el libro se corta en la
 * primera salida, igual que en la revisión.
 */
function bookInfo(sans, ply) {
  const chess = new Chess();
  const fens = [];
  for (const san of sans) {
    chess.move(san);
    fens.push(chess.fen());
  }
  const { bookPlies, name } = analyzeOpening(fens);
  return { isBook: bookPlies >= ply, opening: bookPlies >= ply ? name : null };
}

/** Evaluación vista por `color`, en el mismo formato `{cp, mate}`. */
export function evalForColor(ev, color) {
  if (color === 'w') return ev;
  return { cp: ev.cp == null ? null : -ev.cp, mate: ev.mate == null ? null : -ev.mate };
}

/**
 * Valora una jugada.
 *
 * @param {object} p
 * @param {string[]} p.moves   jugadas en SAN desde la posición inicial, ANTES de la jugada
 * @param {string}   p.uci     jugada a valorar
 * @param {(fen: string, opts: {depth: number, signal?: AbortSignal}) => Promise<object>} p.search
 *   búsqueda (cacheada) que devuelve lo mismo que `searchPosition`
 * @param {number}   [p.depth]
 * @param {AbortSignal} [p.signal]
 */
export async function evaluateMove({ moves = [], uci, search, depth = COACH_DEPTH, signal }) {
  if (!Array.isArray(moves) || moves.length > MAX_HISTORY || moves.some((m) => typeof m !== 'string')) {
    throw httpError(400, 'Historial de jugadas no válido');
  }

  let board;
  try {
    board = chessFromSans(moves);
  } catch {
    throw httpError(400, 'Historial de jugadas no válido');
  }
  if (board.isGameOver()) throw httpError(400, 'La partida ya había terminado en esa posición');

  const fenBefore = board.fen();
  const color = board.turn();
  const legalMoveCount = board.moves().length;
  const played = moveFromUci(board, uci);
  if (!played) throw httpError(400, 'Jugada ilegal');
  const playedUci = toUci(played);
  const fenAfter = board.fen();
  const ply = moves.length + 1;

  // Las dos búsquedas van en paralelo: el pool las reparte entre motores.
  const [before, after] = await Promise.all([
    search(fenBefore, { depth, signal }),
    search(fenAfter, { depth, signal }),
  ]);

  const bestLine = before.lines[0];
  const playedLine = before.lines.find((l) => l.uci === playedUci) ?? null;

  const winBefore = winPercentFor(before.ev, color);
  const winAfterSearch = winPercentFor(after.ev, color);

  // Pérdida de probabilidad de victoria. Si la jugada aparece entre las líneas
  // de la búsqueda ANTERIOR se compara dentro de esa misma búsqueda (misma
  // profundidad, sin ruido entre búsquedas); si no, contra la posición
  // resultante, analizada desde la perspectiva del que movió.
  const lost = playedLine && !after.terminal
    ? Math.max(0, winBefore - winPercentFor(playedLine.ev, color))
    : Math.max(0, winBefore - winAfterSearch);
  const winAfter = winBefore - lost;

  const equivalentUcis = playedLine && playedLine !== bestLine && lost < THRESHOLDS.equivalent
    ? [playedUci] : [];

  // "Segunda mejor" = la mejor de las DEMÁS jugadas (las líneas van ordenadas),
  // para saber si la jugada era la única que mantenía la posición.
  const secondLine = before.lines.find((l) => l.uci !== playedUci) ?? null;
  const secondBestWin = secondLine ? winPercentFor(secondLine.ev, color) : null;

  const sans = [...moves, played.san];
  const book = bookInfo(sans, ply);
  const classification = classifyMove({
    winBefore,
    winAfter,
    playedUci,
    bestUci: before.bestmove,
    secondBestWin,
    isBook: book.isBook,
    legalMoveCount,
    evalBeforeMover: evalForColor(before.ev, color),
    evalAfterMover: evalForColor(after.ev, color),
    fenBefore,
    pvAfter: after.lines[0]?.pv ?? [],
    color,
    equivalentUcis,
  });

  const isBest = playedUci === before.bestmove || equivalentUcis.length > 0
    || ['best', 'great', 'brilliant'].includes(classification);
  const onlyMoveGap = isBest && secondBestWin != null ? winAfter - secondBestWin : 0;

  // Etiquetas factuales, complementarias a la categoría (nunca la contradicen).
  const tags = [];
  if (playedUci === before.bestmove) tags.push('engineTop');
  if (equivalentUcis.length) tags.push('equivalent');
  if (isBest && onlyMoveGap >= THRESHOLDS.greatGap && legalMoveCount > 1) tags.push('onlyMove');
  if (winBefore < COACH_THRESHOLDS.bestDefenseMaxWin && (isBest || lost < THRESHOLDS.excellent)
      && legalMoveCount > 1) {
    tags.push('bestDefense');
  }

  const bestMove = bestLine ? moveFromUci(new Chess(fenBefore), bestLine.uci) : null;
  const showBest = bestMove && !isBest;

  const motifs = detectMotifs({
    fenBefore,
    fenAfter,
    color,
    playedUci,
    bestUci: bestLine?.uci ?? null,
    bestPv: bestLine?.pv ?? [],
    bestEv: bestLine?.ev ?? before.ev,
    punishPv: after.lines[0]?.pv ?? [],
    evalBefore: before.ev,
    evalAfter: after.ev,
    afterTerminal: after.terminal,
  });

  const result = {
    fenBefore,
    fenAfter,
    ply,
    color,
    uci: playedUci,
    san: played.san,
    depth: Math.min(before.depth || depth, after.terminal ? Infinity : (after.depth || depth)),
    phase: gamePhase(new Chess(fenBefore), ply),

    classification,
    label: CLASSIFICATIONS[classification].label,
    opening: book.opening,
    tags,
    motifs,

    evalBefore: before.ev,
    evalAfter: after.ev,
    evalBeforeText: formatEval(before.ev),
    evalAfterText: after.terminal ? (new Chess(fenAfter).isCheckmate() ? '#' : '½-½') : formatEval(after.ev),
    winBefore: round1(winBefore),
    winAfter: round1(winAfter),
    lost: round1(lost),
    accuracy: round1(moveAccuracy(winBefore, winAfter)),

    best: bestMove ? {
      uci: bestLine.uci,
      san: bestMove.san,
      from: bestMove.from,
      to: bestMove.to,
      pv: bestLine.pv.slice(0, 10),
      line: pvToSan(fenBefore, bestLine.pv, 8),
      ev: bestLine.ev,
      evalText: formatEval(bestLine.ev),
      isPlayed: !showBest,
    } : null,
    secondBest: secondLine ? {
      uci: secondLine.uci,
      san: moveFromUci(new Chess(fenBefore), secondLine.uci)?.san ?? null,
      ev: secondLine.ev,
      evalText: formatEval(secondLine.ev),
    } : null,
    // Lo que el motor espera tras la jugada real: la respuesta del rival y su
    // continuación. Es la base de "¿qué pasa si juego esto?".
    punish: after.lines[0] ? {
      pv: after.lines[0].pv.slice(0, 10),
      line: pvToSan(fenAfter, after.lines[0].pv, 8),
    } : null,
  };

  result.feedback = buildFeedback(result);
  return result;
}

function round1(x) {
  return Math.round(x * 10) / 10;
}
