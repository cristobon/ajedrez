/**
 * Ruta del entrenador: valora una jugada concreta.
 *
 * Es SIN ESTADO a propósito: recibe el historial (SAN) y la jugada, y no lee
 * ni escribe la partida. Así el análisis nunca puede alterar el historial real
 * y sirve igual para la jugada recién hecha, para una antigua del historial o
 * para un intento en el tablero de exploración del modo entrenador.
 *
 * Cada posición se analiza una sola vez por profundidad: la caché por FEN (y
 * la búsqueda compartida entre peticiones simultáneas) es la misma que usa
 * "Mejor jugada", `createPositionAnalyzer`.
 */
import { Router } from 'express';

import { getPool } from '../engine/pool.js';
import { createPositionAnalyzer } from '../review/hint.js';
import { evaluateMove, searchPosition, clampCoachDepth } from '../review/coach.js';

export const router = Router();

/** Búsqueda cacheada por FEN + profundidad. Exportada para los tests. */
export function createCoachSearch({ getPool: pool = getPool, cacheSize = 500 } = {}) {
  return createPositionAnalyzer({ getPool: pool, analyze: searchPosition, cacheSize });
}

const search = createCoachSearch();

/**
 * Manejador separado del router para poder probarlo con una búsqueda falsa.
 * Un fallo del motor (no arranca, se cuelga) es un 503: el cliente lo muestra
 * como "no disponible" en vez de inventarse una valoración.
 */
export function evaluateHandler({ search: searchFn }) {
  return async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    try {
      const result = await evaluateMove({
        moves: req.body?.moves ?? [],
        uci: req.body?.uci,
        depth: clampCoachDepth(req.body?.depth),
        search: searchFn,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) res.json(result);
    } catch (err) {
      if (err.name === 'AbortError' || controller.signal.aborted) return; // nadie espera ya
      if (err.status === 400) return res.status(400).json({ error: err.message });
      console.error('[coach]', err);
      res.status(503).json({ error: `El motor no está disponible: ${err.message}` });
    }
  };
}

router.post('/evaluate', evaluateHandler({ search }));
