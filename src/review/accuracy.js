/**
 * Precisión global de la partida y Elo estimado.
 *
 * No basta con promediar la precisión de cada jugada: en una partida larga y
 * tranquila, un único error grave quedaría diluido entre cincuenta jugadas
 * obvias. Se combinan dos medidas que corrigen eso, igual que hace Lichess:
 *
 *   1. Media ponderada por VOLATILIDAD: las jugadas en posiciones tensas (donde
 *      la evaluación oscila) pesan más que las de posiciones ya decididas.
 *   2. Media ARMÓNICA: penaliza con fuerza los valores bajos, de modo que un
 *      error grave sí se nota en el total.
 *
 * El resultado es la media de ambas.
 */
import { clamp } from './winrate.js';

/** Desviación típica de una lista de números. */
function stdev(values) {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Peso de cada jugada según lo volátil que fuera la posición a su alrededor.
 *
 * @param {number[]} winSeries probabilidad de victoria (blancas) en cada posición
 * @param {number[]} plies     índice dentro de `winSeries` de cada jugada a pesar
 */
function volatilityWeights(winSeries, plies) {
  // Ventana proporcional a la longitud de la partida, entre 2 y 8 jugadas.
  const window = Math.max(2, Math.min(8, Math.floor(winSeries.length / 10)));

  return plies.map((i) => {
    const from = Math.max(0, i - window);
    const to = Math.min(winSeries.length, i + window + 1);
    // Acotado: sin suelo, las fases muertas pesarían 0 y desaparecerían; sin
    // techo, una sola posición caótica dominaría toda la media.
    return clamp(stdev(winSeries.slice(from, to)), 0.5, 12);
  });
}

function weightedMean(values, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total === 0) return values.reduce((a, b) => a + b, 0) / (values.length || 1);
  return values.reduce((acc, v, i) => acc + v * weights[i], 0) / total;
}

function harmonicMean(values) {
  if (values.length === 0) return 0;
  // Un 0 haría infinito el denominador; el suelo de 1 mantiene la media finita
  // sin dejar de castigar el error.
  const sum = values.reduce((acc, v) => acc + 1 / Math.max(1, v), 0);
  return values.length / sum;
}

/**
 * Precisión de un jugador en la partida.
 *
 * @param {number[]} accuracies precisión de cada jugada suya
 * @param {number[]} winSeries  probabilidad de victoria en TODAS las posiciones
 * @param {number[]} plyIndexes posición dentro de `winSeries` de cada jugada suya
 */
export function playerAccuracy(accuracies, winSeries, plyIndexes) {
  if (accuracies.length === 0) return 100;

  const weights = volatilityWeights(winSeries, plyIndexes);
  const weighted = weightedMean(accuracies, weights);
  const harmonic = harmonicMean(accuracies);

  return clamp((weighted + harmonic) / 2, 0, 100);
}

/**
 * Elo aproximado a partir de la precisión.
 *
 * chess.com no publica su fórmula, así que esto es una interpolación lineal por
 * tramos calibrada a ojo sobre rangos conocidos. Es orientativo y la UI lo
 * etiqueta como "estimado"; no pretende ser un rating real.
 */
export function estimateRating(accuracy) {
  const points = [
    [0, 100], [50, 500], [60, 800], [70, 1200],
    [80, 1600], [85, 1900], [90, 2200], [95, 2500], [100, 2800],
  ];

  if (accuracy <= points[0][0]) return points[0][1];

  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i - 1];
    const [x2, y2] = points[i];
    if (accuracy <= x2) {
      const t = (accuracy - x1) / (x2 - x1);
      return Math.round(y1 + t * (y2 - y1));
    }
  }
  return points.at(-1)[1];
}

export { stdev, harmonicMean, weightedMean };
