/**
 * Rutas de revisión de partida.
 *
 * Analizar tarda de segundos a decenas de segundos, así que el progreso va por
 * SSE y el resultado se cachea en SQLite: reabrir una partida ya revisada es
 * instantáneo y no vuelve a gastar CPU.
 */
import { Router } from 'express';

import * as db from '../db.js';
import { getPool } from '../engine/pool.js';
import { analyzeGame, DEPTHS, DEFAULT_DEPTH } from '../review/analyze.js';
import { formatEval, evalToGraphValue } from '../review/winrate.js';
import { describeMove } from '../review/classify.js';
import { getLevel } from '../engine/levels.js';

export const router = Router();

/** Análisis en curso por partida, para que dos pestañas no lo dupliquen. */
const inFlight = new Map();

function parseDepth(value) {
  const depth = Number(value);
  if (!Number.isFinite(depth)) return DEFAULT_DEPTH;
  // Acotado: por debajo de 8 el análisis no vale nada y por encima de 22 el
  // WASM tarda demasiado para el poco detalle que añade.
  return Math.max(8, Math.min(22, Math.round(depth)));
}

/**
 * Reconstruye el payload completo de la revisión desde la base de datos.
 * Los campos derivados (texto de evaluación, comentario, valor de la gráfica)
 * se recalculan en vez de guardarse: son baratos y así no se duplica estado.
 */
export function loadReviewPayload(gameId) {
  const game = db.getGame(gameId);
  if (!game) return null;

  const stored = db.getReview(gameId);
  if (!stored) return null;

  const moveRows = db.getMoves(gameId);
  const byPly = new Map(moveRows.map((m) => [m.ply, m]));

  const moves = stored.moves.map((a) => {
    const move = byPly.get(a.ply);
    const evalBefore = { cp: a.eval_before_cp, mate: a.eval_before_mate };
    const evalAfter = { cp: a.eval_after_cp, mate: a.eval_after_mate };

    return {
      ply: a.ply,
      san: move?.san ?? '',
      uci: move?.uci ?? '',
      color: move?.color ?? (a.ply % 2 === 1 ? 'w' : 'b'),
      fenBefore: move?.fen_before ?? null,
      fenAfter: move?.fen_after ?? null,

      evalBefore,
      evalAfter,
      evalBeforeText: formatEval(evalBefore),
      evalAfterText: formatEval(evalAfter),
      graphValue: evalToGraphValue(evalAfter),

      winBefore: a.win_before,
      winAfter: a.win_after,
      lost: Math.max(0, a.win_before - a.win_after),

      bestMoveUci: a.best_move_uci,
      bestMoveSan: a.best_move_san,
      bestPv: a.best_pv,
      secondBestSan: a.second_best_san,

      classification: a.classification,
      accuracy: a.accuracy,
      comment: describeMove({
        classification: a.classification,
        san: move?.san ?? '',
        bestSan: a.best_move_san,
      }),
      // Motivo concreto de por qué `bestMoveSan` era mejor (mate, pieza que se
      // gana o se pierde), o null si no hay uno verificable. Ver
      // src/review/explain.js.
      explanation: a.explanation ?? null,
    };
  });

  return {
    gameId,
    depth: stored.depth,
    engineName: stored.engine_name,
    playerColor: game.player_color,
    engineLevel: game.engine_level,
    engineLabel: safeLevelLabel(game.engine_level),
    result: game.result,
    termination: game.termination,

    // Partidas importadas: la cabecera muestra los jugadores de verdad en vez
    // de "Tú" y "Stockfish".
    source: game.source ?? 'local',
    externalUrl: /^https?:\/\//.test(game.external_id ?? '') ? game.external_id : null,
    players: {
      white: { name: game.white_name, rating: game.white_rating },
      black: { name: game.black_name, rating: game.black_rating },
    },
    timeControl: game.time_control,
    timeClass: game.time_class,
    playedAt: game.played_at,
    accuracy: {
      white: stored.white_accuracy,
      black: stored.black_accuracy,
      whiteRating: stored.white_rating_est,
      blackRating: stored.black_rating_est,
    },
    ...stored.summary,
    moves,
  };
}

function safeLevelLabel(level) {
  try {
    return getLevel(level).label;
  } catch {
    return `Nivel ${level}`;
  }
}

/** Ejecuta el análisis y lo guarda. Devuelve el payload ya reconstruido. */
async function runAnalysis({ gameId, depth, onProgress }) {
  const moves = db.getMoves(gameId);
  if (moves.length === 0) throw new Error('La partida no tiene jugadas que analizar');

  const pool = await getPool();
  const review = await analyzeGame({ moves, pool, depth, onProgress });

  db.saveReview({
    gameId,
    depth: review.depth,
    engineName: review.engineName,
    accuracy: review.accuracy,
    summary: review.summary,
    moves: review.moves,
  });

  return loadReviewPayload(gameId);
}

/**
 * Lanza (o reutiliza) el análisis de una partida.
 * `onProgress` solo recibe eventos si esta llamada es la que arranca el trabajo.
 */
function analyzeOnce({ gameId, depth, onProgress }) {
  const existing = inFlight.get(gameId);
  if (existing) return existing.promise;

  const entry = { depth, listeners: new Set() };
  if (onProgress) entry.listeners.add(onProgress);

  entry.promise = runAnalysis({
    gameId,
    depth,
    onProgress: (p) => { for (const fn of entry.listeners) fn(p); },
  }).finally(() => inFlight.delete(gameId));

  inFlight.set(gameId, entry);
  return entry.promise;
}

// --------------------------------------------------------------------------

/** Revisión ya calculada, si existe. */
router.get('/:id/review', (req, res) => {
  const payload = loadReviewPayload(Number(req.params.id));
  if (!payload) return res.status(404).json({ error: 'Esta partida aún no tiene revisión' });
  res.json(payload);
});

/** Progreso del análisis por Server-Sent Events. */
router.get('/:id/review/stream', async (req, res) => {
  const gameId = Number(req.params.id);
  const depth = parseDepth(req.query.depth);
  const force = req.query.force === '1';

  const game = db.getGame(gameId);
  if (!game) return res.status(404).json({ error: 'Partida no encontrada' });

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    // Si ya está analizada a una profundidad suficiente, se devuelve tal cual.
    const cached = loadReviewPayload(gameId);
    if (cached && !force && cached.depth >= depth) {
      send('done', cached);
      return res.end();
    }

    if (db.getMoves(gameId).length === 0) {
      send('error', { message: 'La partida no tiene jugadas que analizar' });
      return res.end();
    }

    let closed = false;
    req.on('close', () => { closed = true; });

    const payload = await analyzeOnce({
      gameId,
      depth,
      onProgress: (p) => { if (!closed) send('progress', p); },
    });

    if (!closed) {
      send('done', payload);
      res.end();
    }
  } catch (err) {
    send('error', { message: err.message ?? 'Fallo al analizar la partida' });
    res.end();
  }
});

// Nota: las profundidades disponibles se sirven desde `games.js` (/api/games/config).
// Aquí colisionarían con la ruta `/:id` de ese router, que se monta en el mismo prefijo.
