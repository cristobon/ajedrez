/**
 * Conversión evaluación → probabilidad de victoria → precisión.
 *
 * Una evaluación en centipeones no dice por sí sola lo grave que es un error:
 * pasar de +9 a +6 es irrelevante, mientras que pasar de +0,3 a -0,3 cambia la
 * partida. Por eso todo se mide en "probabilidad de ganar" (0-100), que es una
 * escala donde las diferencias sí son comparables entre sí.
 *
 * Las fórmulas son las de Lichess, que dan cifras muy próximas a las de
 * chess.com.
 *
 * CONVENIO: una evaluación es `{ cp, mate }` SIEMPRE desde la perspectiva de
 * las blancas (positivo = mejor para blancas). Exactamente uno de los dos
 * campos va informado.
 */

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/**
 * Normaliza un score de UCI (que es relativo al lado que mueve) a la
 * perspectiva de las blancas. Mezclar ambos convenios es el error clásico al
 * implementar esto, así que la conversión vive en un único sitio.
 */
export function normalizeScore(score, sideToMove) {
  if (!score) return { cp: 0, mate: null };
  const sign = sideToMove === 'w' ? 1 : -1;
  return score.type === 'mate'
    ? { cp: null, mate: sign * score.value }
    : { cp: sign * score.value, mate: null };
}

/** Probabilidad de que ganen las blancas (0-100). */
export function evalToWinPercent(ev) {
  if (ev.mate != null) {
    if (ev.mate === 0) return 0; // ya es mate: el que mueve ha perdido
    return ev.mate > 0 ? 100 : 0;
  }
  // Más allá de ±10 peones la diferencia práctica es nula; acotar evita que
  // posiciones ya ganadas generen "errores" enormes por ruido del motor.
  const cp = clamp(ev.cp ?? 0, -1000, 1000);
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

/** Probabilidad de victoria vista por `color` ('w' | 'b'). */
export function winPercentFor(ev, color) {
  const white = evalToWinPercent(ev);
  return color === 'w' ? white : 100 - white;
}

/**
 * Precisión (0-100) de una jugada, a partir de cuánta probabilidad de victoria
 * perdió quien la jugó. Es una exponencial: los errores pequeños casi no
 * penalizan y los grandes se desploman rápido.
 */
export function moveAccuracy(winBefore, winAfter) {
  const lost = Math.max(0, winBefore - winAfter);
  return clamp(103.1668 * Math.exp(-0.04354 * lost) - 3.1669, 0, 100);
}

/** Evaluación legible para la UI: "+1.35", "-0.20", "M3", "-M2". */
export function formatEval(ev) {
  if (ev.mate != null) return `${ev.mate > 0 ? '' : '-'}M${Math.abs(ev.mate)}`;
  const pawns = (ev.cp ?? 0) / 100;
  return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

/**
 * Valor acotado en peones para dibujar la gráfica. Los mates se llevan a los
 * extremos para que la curva no se dispare al infinito.
 */
export function evalToGraphValue(ev, cap = 10) {
  if (ev.mate != null) return ev.mate > 0 ? cap : -cap;
  return clamp((ev.cp ?? 0) / 100, -cap, cap);
}

export { clamp };
