/**
 * Clasificación de jugadas al estilo de chess.com.
 *
 * chess.com no publica sus criterios, así que esto es una aproximación
 * razonada. Las categorías por pérdida de probabilidad de victoria (desde
 * "Muy buena" hasta "Error grave") son bastante objetivas; "Brillante",
 * "Excelente" y "Oportunidad perdida" son heurísticas y es normal que discrepen
 * en casos límite.
 *
 * TODOS los umbrales viven en `THRESHOLDS` para poder afinarlos sin tocar la
 * lógica.
 */
import { Chess } from 'chess.js';

export const THRESHOLDS = {
  // Pérdida de probabilidad de victoria (puntos porcentuales) que separa cada
  // categoría. Una jugada que pierde menos de `excellent` es prácticamente
  // perfecta aunque no coincida con la del motor.
  excellent: 2,
  good: 5,
  inaccuracy: 10,
  mistake: 20,

  // Dos jugadas que el motor valora a menos de esto (en la MISMA búsqueda, con
  // MultiPV) son equivalentes: jugar la segunda no debe contar como peor que
  // jugar la primera, que el motor elige casi al azar entre ambas.
  equivalent: 1,

  // "Excelente": la jugada era la única que mantenía la posición, es decir, la
  // segunda mejor del motor era MUCHO peor.
  greatGap: 15,
  // Si la posición ya estaba decidida, encontrar "la única" no tiene mérito.
  greatMaxWin: 92,

  // "Brillante": sacrificio sano. Hay que entregar material de verdad...
  sacrificeMin: 1.5,
  // ...seguir sin estar perdido después...
  brilliantMinWinAfter: 45,
  // ...y que la posición no estuviera ya ganada de calle.
  brilliantMaxWinBefore: 97,

  // "Oportunidad perdida": había algo decisivo y se dejó escapar.
  missWinningCp: 300,
  missRemainingCp: 100,
};

/** Valor material clásico. El rey no puntúa: nunca se captura. */
export const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/**
 * Catálogo de clasificaciones. `order` fija el orden de la tabla resumen,
 * igual que en chess.com (de mejor a peor).
 */
export const CLASSIFICATIONS = {
  brilliant:  { key: 'brilliant',  label: 'Brillante',           symbol: '!!', color: '#26c2a3', order: 0 },
  great:      { key: 'great',      label: 'Excelente',           symbol: '!',  color: '#749bbf', order: 1 },
  best:       { key: 'best',       label: 'Mejor jugada',        symbol: '',   color: '#81b64c', order: 2 },
  excellent:  { key: 'excellent',  label: 'Muy buena',           symbol: '',   color: '#95b776', order: 3 },
  good:       { key: 'good',       label: 'Buena',               symbol: '',   color: '#95b776', order: 4 },
  book:       { key: 'book',       label: 'Teórica',             symbol: '',   color: '#a88865', order: 5 },
  forced:     { key: 'forced',     label: 'Forzada',             symbol: '',   color: '#9e9e9e', order: 6 },
  inaccuracy: { key: 'inaccuracy', label: 'Imprecisión',         symbol: '?!', color: '#f7c631', order: 7 },
  mistake:    { key: 'mistake',    label: 'Error',               symbol: '?',  color: '#ffa459', order: 8 },
  miss:       { key: 'miss',       label: 'Oportunidad perdida', symbol: '×',  color: '#ff7769', order: 9 },
  blunder:    { key: 'blunder',    label: 'Error grave',         symbol: '??', color: '#fa412d', order: 10 },
};

/** Lista ordenada, para pintar la tabla resumen. */
export const CLASSIFICATION_ORDER = Object.values(CLASSIFICATIONS)
  .sort((a, b) => a.order - b.order)
  .map((c) => c.key);

/** Balance material visto por `color` (positivo = va ganando material). */
export function materialBalance(chess, color) {
  let balance = 0;
  for (const row of chess.board()) {
    for (const square of row) {
      if (!square) continue;
      balance += (square.color === color ? 1 : -1) * PIECE_VALUES[square.type];
    }
  }
  return balance;
}

/**
 * ¿La jugada entregó material que no se recupera?
 *
 * Se compara el material ANTES de la jugada con el que queda al final de la
 * línea principal que el motor propone DESPUÉS de ella. Así un simple cambio
 * (se captura y te recapturan) no cuenta como sacrificio, porque el material
 * se reequilibra dentro de la propia línea; un sacrificio de verdad sigue en
 * números rojos al final.
 */
export function isSacrifice({ fenBefore, playedUci, pvAfter = [], color, maxPlies = 8 }) {
  try {
    const before = new Chess(fenBefore);
    const materialBefore = materialBalance(before, color);

    const board = new Chess(fenBefore);
    if (!applyUci(board, playedUci)) return false;

    for (const uci of pvAfter.slice(0, maxPlies)) {
      if (!applyUci(board, uci)) break;
    }

    return materialBefore - materialBalance(board, color) >= THRESHOLDS.sacrificeMin;
  } catch {
    return false;
  }
}

/** Aplica una jugada en notación UCI ("e2e4", "e7e8q"). */
export function applyUci(chess, uci) {
  if (!uci || uci.length < 4) return false;
  try {
    const move = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4] : undefined,
    });
    return Boolean(move);
  } catch {
    return false;
  }
}

/** Ventaja decisiva desde la perspectiva del que mueve. */
function isWinning(evalMover, cpThreshold) {
  if (evalMover.mate != null) return evalMover.mate > 0;
  return (evalMover.cp ?? 0) >= cpThreshold;
}

/**
 * Clasifica una jugada.
 *
 * Todas las evaluaciones y probabilidades llegan ya desde la perspectiva de
 * QUIEN MUEVE, para no tener que razonar aquí sobre colores.
 *
 * @returns {string} clave de `CLASSIFICATIONS`
 */
export function classifyMove({
  winBefore,
  winAfter,
  playedUci,
  bestUci,
  secondBestWin = null,
  isBook = false,
  legalMoveCount = 0,
  evalBeforeMover = { cp: 0, mate: null },
  evalAfterMover = { cp: 0, mate: null },
  fenBefore,
  pvAfter = [],
  color,
  // Jugadas que el motor considera tan buenas como `bestUci` (ver
  // `THRESHOLDS.equivalent`). Quien juegue una de ellas ha jugado la mejor.
  equivalentUcis = [],
}) {
  if (isBook) return 'book';
  if (legalMoveCount === 1) return 'forced';

  // La inestabilidad de la búsqueda puede dar deltas negativos diminutos.
  const lost = Math.max(0, winBefore - winAfter);

  // Coincidir con la ÚNICA jugada que Stockfish reporta como `bestmove` es solo
  // un atajo para detectar la mejor jugada, y falla cuando hay varias igual de
  // buenas: el caso más claro es una posición con más de un jaque mate en un
  // solo movimiento. El motor solo puede señalar UNA de ellas como `bestmove`,
  // pero dar jaque mate es, por definición, tan bueno como se puede jugar -no
  // hay forma de rematar "mejor" que rematando-, así que cualquier jugada que
  // remate cuenta como mejor jugada, la haya señalado el motor o no.
  const deliveredMate = evalAfterMover.mate != null && evalAfterMover.mate > 0;
  const isBest = Boolean(bestUci)
    && (playedUci === bestUci || deliveredMate || equivalentUcis.includes(playedUci));

  if (isBest) {
    const sacrificed = isSacrifice({ fenBefore, playedUci, pvAfter, color });
    if (
      sacrificed &&
      winAfter >= THRESHOLDS.brilliantMinWinAfter &&
      winBefore <= THRESHOLDS.brilliantMaxWinBefore
    ) {
      return 'brilliant';
    }

    if (
      secondBestWin != null &&
      winBefore <= THRESHOLDS.greatMaxWin &&
      winAfter - secondBestWin >= THRESHOLDS.greatGap
    ) {
      return 'great';
    }

    return 'best';
  }

  // Dejar escapar algo decisivo se señala aparte: duele más que un error
  // normal del mismo tamaño, porque la partida estaba ganada.
  const hadWin = isWinning(evalBeforeMover, THRESHOLDS.missWinningCp);
  const keptWin = isWinning(evalAfterMover, THRESHOLDS.missRemainingCp);
  if (hadWin && !keptWin && lost >= THRESHOLDS.inaccuracy) return 'miss';

  if (lost < THRESHOLDS.excellent) return 'excellent';
  if (lost < THRESHOLDS.good) return 'good';
  if (lost < THRESHOLDS.inaccuracy) return 'inaccuracy';
  if (lost < THRESHOLDS.mistake) return 'mistake';
  return 'blunder';
}

/** Frase para el panel de comentario de la revisión. */
export function describeMove({ classification, san, bestSan }) {
  const info = CLASSIFICATIONS[classification];
  const alternative = bestSan && bestSan !== san ? ` La mejor jugada era ${bestSan}.` : '';

  switch (classification) {
    case 'brilliant':  return `¡${san} es una jugada brillante! Un sacrificio que el motor aprueba.`;
    case 'great':      return `${san} es una jugada excelente: era prácticamente la única que servía.`;
    case 'best':       return `${san} es la mejor jugada de la posición.`;
    case 'excellent':  return `${san} es una jugada muy buena.`;
    case 'good':       return `${san} es una jugada buena.`;
    case 'book':       return `${san} es una jugada de libro, teoría conocida de la apertura.`;
    case 'forced':     return `${san} era la única jugada legal.`;
    case 'inaccuracy': return `${san} es una imprecisión.${alternative}`;
    case 'mistake':    return `${san} es un error.${alternative}`;
    case 'miss':       return `${san} deja escapar una oportunidad decisiva.${alternative}`;
    case 'blunder':    return `${san} es un error grave.${alternative}`;
    default:           return `${san}: ${info?.label ?? ''}`;
  }
}
