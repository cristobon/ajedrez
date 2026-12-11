/**
 * Explicación concreta de por qué la jugada recomendada era mejor que la que
 * se jugó de verdad.
 *
 * "Mejor: Bxc1" ya dice CUÁL era la jugada, pero no POR QUÉ. La diferencia se
 * explica solo cuando hay un motivo verificable con el propio tablero:
 *
 *   - la recomendada daba mate forzado y la jugada lo deja escapar;
 *   - la jugada deja una pieza propia sin proteger y el rival se la lleva
 *     gratis en su respuesta;
 *   - la recomendada ganaba una pieza del rival de forma limpia y la jugada
 *     deja pasar esa oportunidad.
 *
 * Si nada de esto se cumple (la diferencia es posicional: actividad,
 * estructura, seguridad del rey...) se devuelve `null` a propósito: es mejor
 * no explicar nada a inventar un motivo que suene convincente pero sea falso.
 * Detectar esos casos posicionales en prosa fiable está fuera del alcance de
 * esta heurística.
 */
import { Chess } from 'chess.js';
import { applyUci, materialBalance, PIECE_VALUES } from './classify.js';

// Género gramatical incluido: "torre" y "dama" son femeninas, el resto no.
const PIECE_NAME = {
  p: { name: 'peón', article: 'el' },
  n: { name: 'caballo', article: 'el' },
  b: { name: 'alfil', article: 'el' },
  r: { name: 'torre', article: 'la' },
  q: { name: 'dama', article: 'la' },
};

/** "el alfil" / "la torre" / "la pieza", con el artículo correcto. */
export function pieceWithArticle(type) {
  const info = PIECE_NAME[type];
  return info ? `${info.article} ${info.name}` : 'la pieza';
}

/** Pronombre ("recuperarLO" / "recuperarLA") que concuerda con la pieza. */
function pieceHimHer(type) {
  return PIECE_NAME[type]?.article === 'la' ? 'la' : 'lo';
}

/** Valor mínimo (en peones) para que merezca la pena nombrar una captura. */
const MIN_NAMED_VALUE = 2;
/** Longitud máxima de una línea de mate para citarla entera en el texto. */
const MAX_MATE_PLIES = 8;

/**
 * Aplica una secuencia de jugadas UCI desde una posición y anota cada paso:
 * quién movió (`byMover` = el que está siendo evaluado, en las posiciones
 * impares del turno = el rival), su SAN y qué capturó, si algo.
 */
export function walkLine(fenBefore, uciSequence) {
  const chess = new Chess(fenBefore);
  const steps = [];

  for (let i = 0; i < uciSequence.length; i++) {
    const uci = uciSequence[i];
    if (chess.isGameOver() || !uci || uci.length < 4) break;

    const targetSquare = uci.slice(2, 4);
    const capturedBefore = chess.get(targetSquare);
    if (!applyUci(chess, uci)) break;

    steps.push({
      byMover: i % 2 === 0,
      san: chess.history().at(-1),
      captured: capturedBefore ? { type: capturedBefore.type, square: targetSquare } : null,
      isMate: chess.isCheckmate(),
    });
  }

  return steps;
}

/** ¿La captura en `step` sigue "ganada" más adelante en la línea, o se recupera? */
export function capturedStands(steps, fromIndex, square, byMoverThatRecaptures) {
  return !steps.slice(fromIndex).some(
    (s) => s.byMover === byMoverThatRecaptures && s.captured?.square === square,
  );
}

export function explainAlternative({
  fenBefore, playedUci, playedSan, bestUci, bestSan,
  recommendedPv = [], punishPv = [], color,
}) {
  if (!fenBefore || !bestUci || !playedUci || bestUci === playedUci) return null;

  const opponent = color === 'w' ? 'negras' : 'blancas';

  // La línea recomendada ya viene completa (empieza por `bestUci`); la que
  // sigue a la jugada real hay que montarla: la jugada más lo que responde
  // el rival según el propio motor.
  const recommended = walkLine(fenBefore, recommendedPv.length ? recommendedPv : [bestUci]);
  const played = walkLine(fenBefore, [playedUci, ...punishPv]);

  // La jugada que se jugó también da mate (con otra pieza, por ejemplo): no
  // "dejó escapar" nada ni "permitió" ninguna captura, así que no hay
  // diferencia real que explicar aunque no coincida con la que señaló el
  // motor. (Es el mismo caso que corrige `deliveredMate` en classify.js.)
  if (played[0]?.isMate) return null;

  // --- 1) Mate forzado que se deja escapar ----------------------------------
  const lastRecommended = recommended.at(-1);
  if (lastRecommended?.isMate && recommended.length <= MAX_MATE_PLIES) {
    const line = recommended.map((s) => s.san).join(' ');
    return `${bestSan} da jaque mate forzado (${line}); ${playedSan} deja escapar esa oportunidad.`;
  }

  // --- 2) La jugada deja una pieza propia sin proteger ----------------------
  const opponentReply = played[1]; // primera respuesta del rival tras la jugada
  if (opponentReply?.captured) {
    const value = PIECE_VALUES[opponentReply.captured.type] ?? 0;
    const clean = capturedStands(played, 2, opponentReply.captured.square, true);
    if (clean && value >= MIN_NAMED_VALUE) {
      const piece = pieceWithArticle(opponentReply.captured.type);
      return `${bestSan} evitaba esto: tras ${playedSan}, ${opponentReply.san} gana ${piece} `
        + `de ${opponentReply.captured.square} sin compensación.`;
    }
  }

  // --- 3) La recomendada ganaba una pieza del rival que la jugada deja pasar ---
  const bestFirst = recommended[0];
  if (bestFirst?.captured) {
    const value = PIECE_VALUES[bestFirst.captured.type] ?? 0;
    const clean = capturedStands(recommended, 1, bestFirst.captured.square, false);
    if (clean && value >= MIN_NAMED_VALUE) {
      const piece = pieceWithArticle(bestFirst.captured.type);
      const pronoun = pieceHimHer(bestFirst.captured.type);
      return `${bestSan} gana ${piece} de ${bestFirst.captured.square} sin que ${opponent} `
        + `puedan recuperar${pronoun}; ${playedSan} deja pasar esa oportunidad.`;
    }
  }

  return null;
}
