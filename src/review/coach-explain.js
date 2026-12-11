/**
 * Textos del entrenador: titular, explicación, alternativa, por qué, consejo y
 * pistas para una jugada ya clasificada.
 *
 * Misma regla que `explain.js` y `hint.js`: solo se afirma lo que se puede
 * comprobar con el tablero o con las líneas del motor. Los "motivos"
 * (`detectMotifs`) son hechos verificados (deja una pieza que el rival gana,
 * había mate, la mejor jugada da jaque…); los textos se montan a partir de
 * ellos y, si no hay ninguno, se habla de la evaluación en vez de inventar un
 * motivo que suene bien.
 */
import { Chess } from 'chess.js';

import { formatEval, winPercentFor } from './winrate.js';
import { applyUci, materialBalance, PIECE_VALUES } from './classify.js';
import { walkLine, capturedStands, pieceWithArticle, explainAlternative } from './explain.js';
import { explainMove, attackedTargets, wasThreatened, pvToSan } from './hint.js';

/** Valor mínimo (en peones) para que una captura merezca nombrarse. */
const MIN_NAMED_VALUE = 2;
/** Plies de cada línea que se miran para comparar material. */
const MATERIAL_PLIES = 6;

const BAD = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

export function isBadClassification(key) {
  return BAD.has(key);
}

const rivalOf = (color) => (color === 'w' ? 'las negras' : 'las blancas');
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Evaluación vista por `color`. */
function moverEval(ev, color) {
  if (!ev || color === 'w') return ev;
  return { cp: ev.cp == null ? null : -ev.cp, mate: ev.mate == null ? null : -ev.mate };
}

/** "+1.20" visto por quien mueve. */
function moverEvalText(ev, color) {
  return formatEval(moverEval(ev, color));
}

/** Descripción corta de una evaluación vista por quien mueve. */
export function evalLabel(ev, color) {
  const e = moverEval(ev, color);
  if (e.mate != null) return e.mate > 0 ? `tienes mate en ${e.mate}` : `el rival tiene mate en ${-e.mate}`;
  const pawns = (e.cp ?? 0) / 100;
  const size = Math.abs(pawns);
  if (size < 0.3) return 'posición igualada';
  const who = pawns > 0 ? 'tuya' : 'del rival';
  if (size < 1) return `ligera ventaja ${who}`;
  if (size < 2.5) return `clara ventaja ${who}`;
  return `ventaja decisiva ${who}`;
}

/** Jugada de chess.js para un UCI, o null. */
function moveOf(fen, uci) {
  if (!uci) return null;
  try {
    return new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Motivos verificables
// ---------------------------------------------------------------------------

/**
 * Hechos tácticos comprobados de la jugada y de la alternativa del motor.
 * Cada motivo es `{ type, ...datos }`. Todas las evaluaciones llegan en
 * perspectiva de blancas.
 */
export function detectMotifs({
  fenBefore, fenAfter, color, playedUci, bestUci, bestPv = [], bestEv,
  punishPv = [], evalBefore, evalAfter, afterTerminal = false,
}) {
  const motifs = [];
  const afterBoard = new Chess(fenAfter);

  // --- La jugada da mate ------------------------------------------------------
  if (afterTerminal && afterBoard.isCheckmate()) {
    motifs.push({ type: 'deliversMate' });
    return motifs;
  }

  const before = moverEval(evalBefore, color);
  const after = moverEval(evalAfter, color);
  const best = moverEval(bestEv ?? evalBefore, color);

  // --- La jugada permite un mate --------------------------------------------
  if (!afterTerminal && after?.mate != null && after.mate < 0 && !(before?.mate != null && before.mate < 0)) {
    const n = -after.mate;
    motifs.push({ type: 'allowsMate', in: n, line: pvToSan(fenAfter, punishPv, Math.min(n * 2 - 1, 7)) });
  }

  // --- Había mate y se dejó escapar -------------------------------------------
  const keptMate = after?.mate != null && after.mate > 0;
  if (best?.mate != null && best.mate > 0 && !keptMate && playedUci !== bestUci) {
    motifs.push({ type: 'missedMate', in: best.mate, line: pvToSan(fenBefore, bestPv, Math.min(best.mate * 2 - 1, 7)) });
  }

  // --- La jugada deja material que el rival gana limpiamente -----------------
  // Misma comprobación que `explainAlternative`: la primera respuesta del
  // rival captura y el material no se recupera dentro de la línea del motor.
  if (playedUci !== bestUci) {
    const played = walkLine(fenBefore, [playedUci, ...punishPv]);
    const reply = played[1];
    if (reply?.captured && (PIECE_VALUES[reply.captured.type] ?? 0) >= MIN_NAMED_VALUE
        && capturedStands(played, 2, reply.captured.square, true)) {
      // "Sin defensa" solo si de verdad no la defendía nadie tras la jugada.
      const undefended = afterBoard.attackers(reply.captured.square, color).length === 0;
      motifs.push({
        type: 'hangsPiece',
        piece: reply.captured.type,
        square: reply.captured.square,
        replySan: reply.san,
        undefended,
      });
    }
  }

  // --- Pérdida de material sin una pieza "colgada" concreta -----------------
  // Se compara con lo que conserva la mejor línea: si el material se perdía
  // igual con la mejor jugada (pérdida forzada), no es culpa de esta.
  if (playedUci !== bestUci && !has(motifs, 'hangsPiece')) {
    const deficit = lineMaterial(fenBefore, bestPv.length ? bestPv : [bestUci], color)
      - lineMaterial(fenBefore, [playedUci, ...punishPv], color);
    if (deficit >= MIN_NAMED_VALUE) motifs.push({ type: 'losesMaterial', amount: deficit });
  }

  // --- Lo que ofrecía la mejor jugada ---------------------------------------
  if (bestUci && bestUci !== playedUci) {
    const bestMove = moveOf(fenBefore, bestUci);
    const recommended = walkLine(fenBefore, bestPv.length ? bestPv : [bestUci]);
    const first = recommended[0];

    if (first?.captured && (PIECE_VALUES[first.captured.type] ?? 0) >= MIN_NAMED_VALUE
        && capturedStands(recommended, 1, first.captured.square, false)) {
      motifs.push({ type: 'missedCapture', piece: first.captured.type, square: first.captured.square, bestSan: first.san });
    }

    if (bestMove) {
      const boardBefore = new Chess(fenBefore);
      const boardBest = new Chess(fenBefore);
      applyUci(boardBest, bestUci);

      if (bestMove.san.includes('+')) motifs.push({ type: 'bestChecks', bestSan: bestMove.san });

      const targets = attackedTargets(boardBest, bestMove.to, color);
      if (targets.length >= 2) {
        motifs.push({ type: 'missedFork', bestSan: bestMove.san, targets: targets.slice(0, 2).map((t) => t.square) });
      }

      if (bestMove.piece !== 'k' && wasThreatened(boardBefore, bestMove.from, color)) {
        motifs.push({ type: 'savesPiece', piece: bestMove.piece, square: bestMove.from });
      }

      const backRank = color === 'w' ? '1' : '8';
      if ((bestMove.piece === 'n' || bestMove.piece === 'b') && bestMove.from[1] === backRank
          && boardBefore.moveNumber() <= 15) {
        motifs.push({ type: targets.length ? 'developsAttacking' : 'develops', piece: bestMove.piece });
      }
      if (bestMove.flags.includes('k') || bestMove.flags.includes('q')) motifs.push({ type: 'castles' });
    }
  }

  return motifs;
}

const has = (motifs, type) => motifs.find((m) => m.type === type) ?? null;

/**
 * Balance material de `color` al final de una línea, mirado solo tras una
 * respuesta del rival (plies pares), para que un cambio a medias no cuente.
 */
function lineMaterial(fen, line, color, maxPlies = MATERIAL_PLIES) {
  const chess = new Chess(fen);
  let last = materialBalance(chess, color);
  let plies = 0;
  for (const uci of line.slice(0, maxPlies)) {
    if (!uci || !applyUci(chess, uci)) break;
    plies++;
    if (plies % 2 === 0 || chess.isGameOver()) last = materialBalance(chess, color);
  }
  return last;
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

const HEADLINES = {
  brilliant: '¡Brillante!',
  great: '¡Excelente!',
  best: '¡Mejor jugada!',
  excellent: '¡Muy buena jugada!',
  good: '¡Buena jugada!',
  book: 'Jugada teórica',
  forced: 'Jugada forzada',
  inaccuracy: 'Imprecisión',
  mistake: 'Error',
  miss: 'Oportunidad perdida',
  blunder: 'Error grave',
};

function headline(r) {
  const m = r.motifs;
  if (has(m, 'deliversMate')) return '¡Jaque mate!';
  if (isBadClassification(r.classification)) {
    const hang = has(m, 'hangsPiece');
    if (has(m, 'allowsMate') && r.classification !== 'inaccuracy') return '¡Cuidado! Permites un jaque mate.';
    if (has(m, 'missedMate')) return '¡Tenías mate!';
    if (hang && r.classification !== 'inaccuracy') {
      const piece = pieceWithArticle(hang.piece);
      return hang.undefended ? `¡Cuidado! Has dejado ${piece} sin defensa.` : `¡Cuidado! Pierdes ${piece}.`;
    }
    return HEADLINES[r.classification];
  }
  if (r.tags.includes('bestDefense') && ['best', 'great'].includes(r.classification)) return '¡La mejor defensa!';
  if (r.classification === 'great' && r.tags.includes('onlyMove')) return '¡Excelente! Era la única jugada.';
  return HEADLINES[r.classification] ?? r.label;
}

/** Score UCI (relativo al que mueve) de la posición tras la jugada. */
function playedScore(r) {
  const e = moverEval(r.evalAfter, r.color);
  if (!e) return undefined;
  return e.mate != null ? { type: 'mate', value: e.mate } : { type: 'cp', value: e.cp ?? 0 };
}

/** Motivos de explainMove sin la frase de relleno "ventaja posicional". */
function concreteReasons(reasons) {
  return reasons.filter((s) => !s.startsWith('No hay una ganancia táctica inmediata'));
}

function goodExplanation(r) {
  const parts = [];
  const isBest = ['best', 'great', 'brilliant'].includes(r.classification);

  if (r.classification === 'forced') return 'Era la única jugada legal.';
  if (r.classification === 'book') {
    parts.push(r.opening ? `Es teoría conocida (${r.opening}).` : 'Es una jugada conocida de la teoría de aperturas.');
  }
  if (r.classification === 'brilliant') {
    parts.push('Entregas material y Stockfish confirma que la compensación es más que suficiente.');
  }

  let score = playedScore(r);
  // "Es la defensa que más retrasa el mate" solo vale si de verdad es la mejor.
  if (!isBest && score?.type === 'mate' && score.value < 0) score = undefined;
  const reasons = concreteReasons(explainMove({ fen: r.fenBefore, uci: r.uci, pv: [r.uci, ...(r.punish?.pv ?? [])], score }));
  if (r.classification !== 'book') parts.push(...reasons.slice(0, 2));

  if (r.tags.includes('bestDefense')) {
    parts.push(isBest
      ? 'Tu posición es difícil, pero es la defensa más resistente: cualquier otra jugada empeoraba las cosas.'
      : 'Tu posición es difícil, pero esta jugada resiste prácticamente igual que la mejor.');
  } else if (r.tags.includes('onlyMove') && r.secondBest?.san && !has(r.motifs, 'deliversMate')) {
    // Se describe lo que dice el motor de la alternativa, sin exagerarlo.
    const altWin = winPercentFor(r.secondBest.ev, r.color);
    let consequence = 'tu posición habría empeorado claramente';
    if (altWin <= 20) consequence = `${rivalOf(r.color)} habrían conseguido una ventaja decisiva`;
    else if (altWin <= 40) consequence = `${rivalOf(r.color)} habrían conseguido ventaja`;
    parts.push(`Era prácticamente la única buena: con ${r.secondBest.san}, ${consequence}.`);
  }

  if (r.tags.includes('equivalent') && r.best) {
    parts.push(`Stockfish la valora igual que ${r.best.san}.`);
  } else if (r.classification === 'excellent' && r.best && !r.best.isPlayed) {
    parts.push(`Casi tan precisa como ${r.best.san}, la favorita del motor.`);
  } else if (r.classification === 'good' && r.best && !r.best.isPlayed) {
    parts.push(`Stockfish prefería ${r.best.san}, algo más precisa.`);
  }

  if (parts.length === 0) {
    parts.push(r.lost < 1 ? 'Mantiene la evaluación de la posición.' : 'Apenas cambia la evaluación de la posición.');
  }
  return parts.join(' ');
}

function badExplanation(r) {
  const m = r.motifs;
  const rival = rivalOf(r.color);
  const parts = [];

  const allows = has(m, 'allowsMate');
  const missedMate = has(m, 'missedMate');
  const hang = has(m, 'hangsPiece');
  const capture = has(m, 'missedCapture');

  if (allows) {
    parts.push(`Tras ${r.san}, ${rival} tienen mate en ${allows.in}${allows.line ? `: ${allows.line}` : ''}.`);
  } else if (missedMate) {
    parts.push(`Tenías mate en ${missedMate.in}${missedMate.in <= 3 && missedMate.line ? ` (${missedMate.line})` : ''}.`);
  }
  if (hang && !allows) {
    parts.push(`${capitalize(rival)} pueden responder ${hang.replySan} y ganar ${pieceWithArticle(hang.piece)} `
      + `de ${hang.square} sin compensación suficiente.`);
  }
  const material = has(m, 'losesMaterial');
  if (material && !allows && !missedMate) {
    parts.push(`Según la línea del motor, te quedas con ${material.amount} ${material.amount === 1 ? 'punto' : 'puntos'} de material menos que con la mejor jugada.`);
  }
  if (capture && !missedMate) {
    parts.push(`${capture.bestSan} ganaba ${pieceWithArticle(capture.piece)} de ${capture.square}.`);
  }

  if (parts.length === 0) {
    parts.push({
      inaccuracy: 'No es un error grave, pero cedes algo de terreno.',
      mistake: 'Esta jugada empeora claramente tu posición.',
      miss: 'Tenías una ventaja decisiva y la dejas escapar.',
      blunder: 'Esta jugada cambia el signo de la partida.',
    }[r.classification]);
  }

  const before = moverEvalText(r.evalBefore, r.color);
  const after = moverEvalText(r.evalAfter, r.color);
  if (before !== after) {
    parts.push(`Tu evaluación pasa de ${before} (${evalLabel(r.evalBefore, r.color)}) a ${after} (${evalLabel(r.evalAfter, r.color)}).`);
  }
  return parts.join(' ');
}

function alternativeText(r) {
  if (!r.best || r.best.isPlayed) return null;
  return `Mejor era ${r.best.san} (${moverEvalText(r.best.ev, r.color)}).`;
}

/** "¿Por qué era mejor?": hechos de la alternativa y la línea que propone el motor. */
function whyText(r) {
  if (!r.best || r.best.isPlayed) return null;
  const parts = [];
  const concrete = explainAlternative({
    fenBefore: r.fenBefore,
    playedUci: r.uci,
    playedSan: r.san,
    bestUci: r.best.uci,
    bestSan: r.best.san,
    recommendedPv: r.best.pv,
    punishPv: r.punish?.pv ?? [],
    color: r.color,
  });
  if (concrete) parts.push(concrete);

  const bestScore = (() => {
    const e = moverEval(r.best.ev, r.color);
    return e.mate != null ? { type: 'mate', value: e.mate } : { type: 'cp', value: e.cp ?? 0 };
  })();
  const reasons = concreteReasons(explainMove({ fen: r.fenBefore, uci: r.best.uci, pv: r.best.pv, score: bestScore }));
  for (const reason of reasons.slice(0, 2)) {
    if (!concrete || !concrete.includes(reason)) parts.push(`${r.best.san}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`);
  }
  if (r.punish?.line) parts.push(`Tras tu jugada, el motor espera ${r.punish.line}.`);
  if (r.best.line) parts.push(`Línea recomendada: ${r.best.line}.`);
  return parts.join(' ');
}

function tipText(r) {
  const m = r.motifs;
  if (isBadClassification(r.classification)) {
    if (has(m, 'allowsMate')) return 'Antes de mover, mira qué jaques puede darte el rival, sobre todo cerca de tu rey.';
    if (has(m, 'hangsPiece')) return 'Antes de soltar una pieza, comprueba qué piezas quedan sin protección y qué puede capturar el rival.';
    if (has(m, 'missedMate')) return 'Cuando el rey rival está expuesto, revisa primero todos los jaques: a veces hay mate.';
    if (has(m, 'losesMaterial')) return 'Cuando el rival te captura una pieza, comprueba primero si puedes recuperar el material.';
    if (has(m, 'missedCapture')) return 'En cada jugada repasa capturas, jaques y amenazas: busca piezas del rival que estén indefensas.';
    if (has(m, 'missedFork')) return 'Busca casillas desde las que una pieza ataque dos objetivos a la vez.';
    if (has(m, 'savesPiece')) return 'Antes de lanzar tu plan, mira si alguna de tus piezas está atacada.';
    if (r.phase === 'opening') return 'En la apertura: desarrolla caballos y alfiles, controla el centro y enroca pronto.';
    if (r.phase === 'endgame') return 'En el final, activa el rey y empuja los peones pasados.';
    return 'Compara al menos dos jugadas candidatas antes de decidir.';
  }
  if (has(m, 'deliversMate')) return null;
  if (r.tags.includes('bestDefense')) return 'En posiciones difíciles, busca la jugada que más complique al rival en vez de rendirte.';
  if (r.tags.includes('onlyMove')) return 'En posiciones críticas, calcula las amenazas del rival antes de mover.';
  if (r.phase === 'opening') return 'Sigue desarrollando piezas y no muevas dos veces la misma sin motivo.';
  if (r.phase === 'endgame') return 'En el final, cada tiempo cuenta: el rey es una pieza más.';
  return null;
}

/** Pistas para el modo entrenador, de la más general a la más concreta. */
function hintsFor(r) {
  if (!isBadClassification(r.classification) || !r.best || r.best.isPlayed) return [];
  const m = r.motifs;
  let pattern;
  if (has(m, 'missedMate')) pattern = 'Hay un mate forzado. Revisa todos los jaques posibles.';
  else if (has(m, 'savesPiece')) pattern = 'Una de tus piezas está atacada: ¿cómo la pones a salvo?';
  else if (has(m, 'missedCapture')) pattern = '¿Qué pieza de tu rival está indefensa?';
  else if (has(m, 'missedFork')) pattern = 'Busca una jugada que ataque dos piezas a la vez.';
  else if (has(m, 'bestChecks')) pattern = 'Busca una amenaza de jaque.';
  else if (has(m, 'developsAttacking')) pattern = '¿Puedes desarrollar una pieza atacando otra?';
  else if (has(m, 'allowsMate')) pattern = 'Tu jugada permitía un mate. ¿Qué amenaza el rival contra tu rey?';
  else if (has(m, 'hangsPiece')) pattern = 'Antes de mover, comprueba qué piezas quedan sin protección.';
  else if (has(m, 'castles')) pattern = 'Tu rey sigue en el centro: ¿puedes ponerlo a salvo?';
  else if (has(m, 'develops')) pattern = '¿Qué pieza tuya sigue sin desarrollar?';
  else pattern = 'Revisa primero jaques, capturas y amenazas; después, qué pieza puedes mejorar.';

  const move = moveOf(r.fenBefore, r.best.uci);
  const piece = move?.piece === 'k' ? 'el rey' : pieceWithArticle(move?.piece);
  const pieceHint = move ? `Mueve ${piece} de ${move.from}.` : null;
  return [
    { level: 1, text: pattern },
    ...(pieceHint ? [{ level: 2, text: pieceHint, square: move.from }] : []),
  ];
}

/**
 * Feedback completo de una jugada ya evaluada (salida de `evaluateMove`).
 * @returns {{headline, tone, explanation, alternative, why, tip, hints}}
 */
export function buildFeedback(r) {
  const bad = isBadClassification(r.classification);
  return {
    headline: headline(r),
    tone: bad ? (r.classification === 'inaccuracy' ? 'warn' : 'bad') : 'good',
    explanation: bad ? badExplanation(r) : goodExplanation(r),
    alternative: bad ? alternativeText(r) : null,
    why: bad ? whyText(r) : null,
    tip: tipText(r),
    hints: hintsFor(r),
  };
}
