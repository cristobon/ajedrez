/**
 * "Mejor jugada" durante la partida: analiza la posición actual y explica por
 * qué la jugada recomendada es buena.
 *
 * Reutiliza el pool de motores del servidor (el mismo que hace de rival y que
 * revisa partidas), así que no se arranca ningún Stockfish adicional.
 *
 * Las explicaciones salen SOLO de hechos comprobables con el propio tablero o
 * con la línea principal del motor: si la jugada captura, si la línea acaba en
 * mate, si el material queda a favor al final de la línea, qué casillas o
 * piezas ataca la pieza tras moverse... Cuando no hay nada concreto, se dice
 * que la ventaja es posicional en vez de inventar un motivo.
 */
import { Chess } from 'chess.js';

import { normalizeScore, winPercentFor, formatEval } from './winrate.js';
import { applyUci, materialBalance, PIECE_VALUES } from './classify.js';
import { setFullStrength } from '../engine/levels.js';

/** Profundidad por defecto: ~0,5 s por posición con la red NNUE completa. */
export const HINT_DEPTH = 14;
export const HINT_DEPTH_RANGE = { min: 8, max: 20 };
/** Tope de tiempo por búsqueda, para que una posición rara no se eternice. */
export const HINT_MOVETIME = 3000;

const CACHE_SIZE = 100;

const PIECE_NAME = {
  p: { name: 'peón', article: 'el' },
  n: { name: 'caballo', article: 'el' },
  b: { name: 'alfil', article: 'el' },
  r: { name: 'torre', article: 'la' },
  q: { name: 'dama', article: 'la' },
  k: { name: 'rey', article: 'el' },
};

const CENTER = ['d4', 'e4', 'd5', 'e5'];
/** Plies de la línea principal que se miran para decidir si se gana material. */
const MATERIAL_PLIES = 6;
/** Pérdida de probabilidad de victoria a partir de la cual la alternativa "es peor". */
const ONLY_MOVE_GAP = 15;

function pieceRef(type, square) {
  const info = PIECE_NAME[type];
  return `${info.article} ${info.name}${square ? ` de ${square}` : ''}`;
}

export function clampDepth(value) {
  const depth = Number(value);
  if (!Number.isFinite(depth)) return HINT_DEPTH;
  return Math.max(HINT_DEPTH_RANGE.min, Math.min(HINT_DEPTH_RANGE.max, Math.round(depth)));
}

/** Jugada de chess.js para un UCI en una posición, o null si no es legal. */
function moveFromUci(fen, uci) {
  if (!uci || uci.length < 4) return null;
  try {
    return new Chess(fen).move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4] : undefined,
    });
  } catch {
    return null;
  }
}

/** Línea principal en SAN numerada: "2.Nf3 d5 3.exd5". */
export function pvToSan(fen, pv = [], max = 6) {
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
 * Cambio de material para `color` a lo largo de la línea, mirando solo
 * posiciones en las que el rival ya ha podido responder (número par de plies):
 * así un cambio de piezas no cuenta como "ganar material".
 */
function materialSwing(fen, pv, color) {
  const chess = new Chess(fen);
  const start = materialBalance(chess, color);
  let plies = 0;
  let lastEven = start;
  for (const uci of pv.slice(0, MATERIAL_PLIES)) {
    if (!applyUci(chess, uci)) break;
    plies++;
    if (plies % 2 === 0 || chess.isGameOver()) lastEven = materialBalance(chess, color);
  }
  // Una sola jugada en la línea (p. ej. el motor cortó la búsqueda): no hay
  // respuesta del rival en la que fiarse.
  return plies >= 2 ? lastEven - start : 0;
}

/** Piezas enemigas valiosas (o el rey) atacadas por la pieza que hay en `square`. */
export function attackedTargets(chess, square, color) {
  const enemy = color === 'w' ? 'b' : 'w';
  const targets = [];
  for (const row of chess.board()) {
    for (const cell of row) {
      if (!cell || cell.color !== enemy) continue;
      if (cell.type !== 'k' && PIECE_VALUES[cell.type] < 3) continue;
      if (chess.attackers(cell.square, color).includes(square)) targets.push(cell);
    }
  }
  return targets;
}

/** ¿La pieza de `square` estaba en peligro (atacada sin defensa o por algo más barato)? */
export function wasThreatened(chess, square, color) {
  const piece = chess.get(square);
  if (!piece || piece.type === 'k' || PIECE_VALUES[piece.type] < 3) return false;
  const enemy = color === 'w' ? 'b' : 'w';
  const attackers = chess.attackers(square, enemy);
  if (attackers.length === 0) return false;
  const defenders = chess.attackers(square, color);
  const cheapest = Math.min(...attackers.map((sq) => PIECE_VALUES[chess.get(sq).type] || 0));
  return defenders.length === 0 || cheapest < PIECE_VALUES[piece.type];
}

/**
 * Motivos concretos por los que `uci` es buena en `fen`, de más a menos
 * importante. Nunca vacío: si no hay nada concreto, el último es posicional.
 *
 * @param {object} p
 * @param {string} p.fen
 * @param {string} p.uci       jugada a explicar
 * @param {string[]} p.pv      línea principal que empieza por `uci`
 * @param {{type:'cp'|'mate', value:number}} p.score  score UCI (relativo al que mueve)
 * @returns {string[]}
 */
export function explainMove({ fen, uci, pv = [], score }) {
  const before = new Chess(fen);
  const color = before.turn();
  const move = moveFromUci(fen, uci);
  if (!move) return [];

  const after = new Chess(fen);
  after.move(move.san);

  const reasons = [];
  const line = pv.length && pv[0] === uci ? pv : [uci];

  // --- Mate --------------------------------------------------------------
  if (after.isCheckmate()) return ['Da jaque mate.'];
  if (score?.type === 'mate' && score.value > 0) {
    reasons.push(`Lleva a un mate forzado en ${score.value}${score.value <= 4 ? `: ${pvToSan(fen, line, score.value * 2 - 1)}` : ''}.`);
  } else if (score?.type === 'mate' && score.value < 0) {
    reasons.push(`La posición está perdida (el rival tiene mate en ${-score.value}), pero es la defensa que más lo retrasa.`);
  }

  // --- Respuesta a un jaque ----------------------------------------------
  if (before.isCheck()) {
    const kingSquare = before.board().flat().find((c) => c?.type === 'k' && c.color === color).square;
    const checkers = before.attackers(kingSquare, color === 'w' ? 'b' : 'w');
    if (move.piece === 'k') reasons.push('Saca al rey del jaque a una casilla segura.');
    else if (move.captured && checkers.includes(move.to)) reasons.push(`Responde al jaque capturando la pieza que lo daba (${move.to}).`);
    else reasons.push('Tapa el jaque interponiendo una pieza.');
  }

  // --- Material ----------------------------------------------------------
  const swing = materialSwing(fen, line, color);
  if (move.promotion) {
    reasons.push(`Corona el peón en ${PIECE_NAME[move.promotion].name}.`);
  } else if (move.captured && swing >= 1) {
    reasons.push(`Captura ${pieceRef(move.captured, move.to)} y, según la línea del motor, gana material (+${swing}).`);
  } else if (swing >= 2) {
    reasons.push(`La línea del motor (${pvToSan(fen, line)}) termina ganando material (+${swing}).`);
  } else if (move.captured && swing === 0 && line.length >= 2) {
    reasons.push(`Captura ${pieceRef(move.captured, move.to)}; el rival recupera el material, así que es un cambio.`);
  }

  // --- Pieza propia en peligro --------------------------------------------
  if (move.piece !== 'k' && !move.captured && wasThreatened(before, move.from, color)
      && !wasThreatened(after, move.to, color)) {
    reasons.push(`Pone a salvo ${pieceRef(move.piece, move.from)}, que estaba atacad${PIECE_NAME[move.piece].article === 'la' ? 'a' : 'o'}.`);
  }

  // --- Ataques que crea la jugada ------------------------------------------
  const targets = attackedTargets(after, move.to, color);
  if (targets.length >= 2) {
    const names = targets.slice(0, 2).map((t) => pieceRef(t.type, t.square));
    reasons.push(`${PIECE_NAME[move.piece].article === 'la' ? 'La' : 'El'} ${PIECE_NAME[move.piece].name} ataca a la vez ${names.join(' y ')} (ataque doble).`);
  } else if (after.isCheck()) {
    reasons.push('Da jaque y obliga al rival a responder.');
  } else if (targets.length === 1 && PIECE_VALUES[targets[0].type] > PIECE_VALUES[move.piece]) {
    reasons.push(`Ataca ${pieceRef(targets[0].type, targets[0].square)}, una pieza más valiosa.`);
  }

  // --- Ideas de apertura y posicionales -------------------------------------
  // Solo para jugadas tranquilas: junto a una captura o un mate, "controla el
  // centro" es ruido que tapa lo importante.
  const quiet = reasons.length === 0;
  if (move.flags.includes('k') || move.flags.includes('q')) {
    reasons.push('Enroca: pone al rey a salvo y conecta las torres.');
  }
  const backRank = color === 'w' ? '1' : '8';
  if ((move.piece === 'n' || move.piece === 'b') && move.from[1] === backRank && before.moveNumber() <= 15) {
    reasons.push(`Desarrolla ${pieceRef(move.piece)}.`);
  }
  const controlled = CENTER.filter((sq) => sq === move.to || after.attackers(sq, color).includes(move.to));
  if (quiet && controlled.length && ['p', 'n', 'b'].includes(move.piece)) {
    reasons.push(move.piece === 'p' && CENTER.includes(move.to)
      ? `Ocupa el centro (${move.to}).`
      : `Controla casillas centrales (${controlled.join(', ')}).`);
  }

  if (reasons.length === 0) {
    reasons.push(`No hay una ganancia táctica inmediata: la ventaja es posicional. Línea esperada: ${pvToSan(fen, line)}.`);
  }
  return reasons;
}

/**
 * Analiza una posición y devuelve la recomendación lista para la interfaz.
 *
 * `eval` va SIEMPRE desde la perspectiva de las blancas (el convenio del resto
 * del proyecto); el cliente lo traduce a la del jugador.
 */
function abortError() {
  const err = new Error('Análisis cancelado');
  err.name = 'AbortError';
  return err;
}

export { abortError };

export async function analyzePosition({ fen, pool, depth = HINT_DEPTH, signal }) {
  const chess = new Chess(fen);
  const sideToMove = chess.turn();

  if (chess.isGameOver()) {
    return { fen, sideToMove, over: true, bestMove: null, alternative: null };
  }

  if (signal?.aborted) throw abortError();
  const result = await pool.withEngine(async (engine) => {
    // Cancelado mientras esperaba turno en la cola: ni se empieza.
    if (signal?.aborted) throw abortError();
    // El motor puede venir de jugar como rival a un nivel bajo.
    await setFullStrength(engine);
    const stop = () => engine.stop();
    signal?.addEventListener('abort', stop);
    try {
      return await engine.go({ fen, depth, movetime: HINT_MOVETIME, multipv: 2 });
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  });
  // Una búsqueda cortada da un resultado poco profundo: no se usa ni se cachea.
  if (signal?.aborted) throw abortError();

  const [first, second] = result.lines;
  const bestUci = result.bestmove ?? first?.pv?.[0];
  const best = moveFromUci(fen, bestUci);
  if (!best) throw new Error('El motor no devolvió una jugada legal');

  const ev = normalizeScore(first?.score, sideToMove);
  const bestWin = winPercentFor(ev, sideToMove);

  let alternative = null;
  const altMove = second?.pv?.[0] && second.pv[0] !== bestUci ? moveFromUci(fen, second.pv[0]) : null;
  if (altMove) {
    const altEv = normalizeScore(second.score, sideToMove);
    const gap = bestWin - winPercentFor(altEv, sideToMove);
    const reasons = explainMove({ fen, uci: second.pv[0], pv: second.pv, score: second.score });
    alternative = {
      uci: second.pv[0],
      san: altMove.san,
      eval: altEv,
      evalText: formatEval(altEv),
      gap: Number(gap.toFixed(1)),
      explanation: reasons[0] ?? null,
    };
  }

  const reasons = explainMove({ fen, uci: bestUci, pv: first?.pv ?? [bestUci], score: first?.score });
  // "Única jugada": la segunda opción ya pierde mucho. Es un hecho del propio
  // análisis, así que se puede afirmar.
  if (alternative && alternative.gap >= ONLY_MOVE_GAP) {
    reasons.push(`Es prácticamente la única buena: la alternativa (${alternative.san}) ya es claramente peor.`);
  } else if (!alternative && chess.moves().length === 1) {
    reasons.unshift('Es la única jugada legal.');
  }

  return {
    fen,
    sideToMove,
    over: false,
    depth: first?.depth ?? depth,
    bestMove: {
      uci: bestUci,
      san: best.san,
      from: best.from,
      to: best.to,
      promotion: best.promotion ?? null,
    },
    eval: ev,
    evalText: formatEval(ev),
    explanation: reasons.slice(0, 3).join(' '),
    line: pvToSan(fen, first?.pv ?? [bestUci]),
    alternative,
  };
}

/**
 * Analizador con caché: la misma posición a la misma profundidad no vuelve a
 * gastar motor, y dos peticiones simultáneas comparten búsqueda.
 */
export function createPositionAnalyzer({ getPool, analyze = analyzePosition, cacheSize = CACHE_SIZE }) {
  const cache = new Map();
  const inFlight = new Map();

  // La búsqueda compartida solo se cancela cuando TODOS los que la esperan se
  // han ido; si alguno sigue interesado, termina para él.
  return async function analyzeCached(fen, { depth = HINT_DEPTH, signal } = {}) {
    const key = `${fen}|${depth}`;
    if (cache.has(key)) return cache.get(key);
    if (signal?.aborted) throw abortError();

    let entry = inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, waiters: 0 };
      entry.promise = (async () => {
        const pool = await getPool();
        return analyze({ fen, pool, depth, signal: controller.signal });
      })();
      inFlight.set(key, entry);
      const current = entry;
      entry.promise
        .then((result) => {
          cache.set(key, result);
          if (cache.size > cacheSize) cache.delete(cache.keys().next().value);
        }, () => {})
        .finally(() => { if (inFlight.get(key) === current) inFlight.delete(key); });
    }

    const shared = entry;
    shared.waiters++;
    let done = false;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (done) return;
        done = true;
        shared.waiters--;
        if (shared.waiters === 0) {
          shared.controller.abort();
          // Una búsqueda cancelada no puede servir a quien llegue después.
          if (inFlight.get(key) === shared) inFlight.delete(key);
        }
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        (value) => { if (!done) { done = true; resolve(value); } },
        (err) => { if (!done) { done = true; reject(err); } },
      ).finally(() => signal?.removeEventListener('abort', onAbort));
    });
  };
}
