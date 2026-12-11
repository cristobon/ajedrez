/**
 * Rutas de partida: crear, mover, abandonar, listar, exportar PGN.
 */
import { Router } from 'express';
import { Chess } from 'chess.js';

import * as db from '../db.js';
import { getPool } from '../engine/pool.js';
import { applyLevel, getLevel, LEVELS, DEFAULT_LEVEL } from '../engine/levels.js';
import { toUci, chessFromSans, gameStatus, resignationStatus, serializeState, legalDestinations } from '../game.js';
import { analyzeOpening } from '../review/openings.js';
import { DEPTHS, DEFAULT_DEPTH } from '../review/analyze.js';
import { createPositionAnalyzer, clampDepth } from '../review/hint.js';

export const router = Router();

/** "Mejor jugada" en la partida: comparte pool con el rival, con caché propia. */
const analyzeHint = createPositionAnalyzer({ getPool });

/**
 * Un candado por partida. Sin esto, dos peticiones simultáneas sobre la misma
 * partida (por ejemplo, doble clic) podrían aplicar jugadas sobre el mismo
 * estado y descuadrar el historial.
 */
const locks = new Map();

async function withGameLock(id, fn) {
  const previous = locks.get(id) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  locks.set(id, previous.then(() => current));

  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (locks.get(id) === current) locks.delete(id);
  }
}

/** Carga la partida y reconstruye el tablero desde las jugadas guardadas. */
function loadGame(id) {
  const game = db.getGame(id);
  if (!game) return null;
  const moves = db.getMoves(id);
  const chess = chessFromSans(moves.map((m) => m.san));
  return { game, moves, chess };
}

/** Pide una jugada al motor y la aplica sobre el tablero. */
async function playEngineMove({ chess, gameId, level }) {
  const pool = await getPool();

  const uci = await pool.withEngine(async (engine) => {
    await applyLevel(engine, level);
    const { bestmove } = await engine.go({ fen: chess.fen(), ...getLevel(level).limit });
    return bestmove;
  }, { priority: 'high' });

  if (!uci) return null;

  // Si mientras el motor pensaba se activó el modo manual, su jugada ya no
  // vale: el jugador ha tomado el control de ese bando. Se descarta.
  if (db.getGame(gameId)?.manual_mode) return null;

  const fenBefore = chess.fen();
  const color = chess.turn();
  const move = chess.move({
    from: uci.slice(0, 2),
    to: uci.slice(2, 4),
    promotion: uci.length > 4 ? uci[4] : undefined,
  });
  if (!move) return null;

  const ply = chess.history().length;
  db.addMove({
    gameId, ply, san: move.san, uci: toUci(move), color,
    fenBefore, fenAfter: chess.fen(),
  });
  // Una jugada nueva abre otra rama: lo deshecho ya no se puede rehacer.
  db.setRedo(gameId, []);

  return { ply, san: move.san, uci: toUci(move), from: move.from, to: move.to, color };
}

/** Guarda el estado tras una jugada: cierra la partida si terminó. */
function persistState({ gameId, chess }) {
  const status = gameStatus(chess);
  if (status.over) persistFinish({ gameId, chess, status });
  else db.updateGameState({ id: gameId, pgn: chess.pgn(), fen: chess.fen() });
  return status;
}

/**
 * Si le toca al motor (modo manual apagado, partida en curso), juega su
 * jugada. Hay que llamarla BAJO el candado de la partida: comprueba el turno
 * dentro, así que repetirla nunca hace jugar al motor dos veces seguidas.
 */
async function engineTurnIfDue(id) {
  const { game, chess } = loadGame(id);
  const engineTurn = chess.turn() !== (game.player_color === 'white' ? 'w' : 'b');

  let engineMove = null;
  if (!game.manual_mode && !game.result && engineTurn && !gameStatus(chess).over) {
    engineMove = await playEngineMove({ chess, gameId: id, level: game.engine_level });
    if (engineMove) persistState({ gameId: id, chess });
  }

  const current = db.getGame(id);
  return {
    playerColor: current.player_color,
    manualMode: Boolean(current.manual_mode),
    redoCount: db.getRedo(current).length,
    engineMove,
    dests: legalDestinations(chess),
    ...serializeState(chess),
  };
}

/** Cierra la partida en la base de datos, con apertura incluida. */
function persistFinish({ gameId, chess, status }) {
  const rows = db.getMoves(gameId);
  const { eco, name } = analyzeOpening(rows.map((m) => m.fen_after));
  db.finishGame({
    id: gameId,
    result: status.result,
    termination: status.termination,
    pgn: chess.pgn(),
    fen: chess.fen(),
    eco,
    opening: name,
  });
}

// --------------------------------------------------------------------------

// Debe ir ANTES de `/:id`: Express resuelve por orden de registro y, si no,
// "config" se interpretaría como un identificador de partida.
router.get('/config', (_req, res) => {
  res.json({
    levels: LEVELS.map(({ level, label, elo }) => ({ level, label, elo })),
    defaultLevel: DEFAULT_LEVEL,
    depths: [
      { key: 'fast', label: 'Rápido', depth: DEPTHS.fast },
      { key: 'normal', label: 'Normal', depth: DEPTHS.normal },
      { key: 'deep', label: 'Profundo', depth: DEPTHS.deep },
    ],
    defaultDepth: DEFAULT_DEPTH,
  });
});

router.get('/', (_req, res) => {
  res.json(db.listGames());
});

router.post('/', async (req, res, next) => {
  try {
    const playerColor = req.body?.playerColor === 'black' ? 'black' : 'white';
    const engineLevel = Number(req.body?.level ?? DEFAULT_LEVEL);
    getLevel(engineLevel); // valida el nivel

    // Las partidas nuevas empiezan en modo "rival manual" (mueves los dos
    // bandos); se puede pedir lo contrario con `manualMode: false`.
    const manualMode = req.body?.manualMode !== false;

    const chess = new Chess();
    const game = db.createGame({ playerColor, engineLevel, fen: chess.fen(), manualMode });

    // Si el jugador lleva negras, el motor abre la partida (salvo en modo
    // manual, donde las blancas también las mueve el jugador).
    let engineMove = null;
    if (playerColor === 'black' && !manualMode) {
      engineMove = await playEngineMove({ chess, gameId: game.id, level: engineLevel });
      db.updateGameState({ id: game.id, pgn: chess.pgn(), fen: chess.fen() });
    }

    res.status(201).json({
      id: game.id,
      playerColor,
      engineLevel,
      manualMode,
      engineMove,
      dests: legalDestinations(chess),
      ...serializeState(chess),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', (req, res) => {
  const loaded = loadGame(Number(req.params.id));
  if (!loaded) return res.status(404).json({ error: 'Partida no encontrada' });

  const { game, moves, chess } = loaded;
  res.json({
    id: game.id,
    playerColor: game.player_color,
    engineLevel: game.engine_level,
    manualMode: Boolean(game.manual_mode),
    redoCount: db.getRedo(game).length,
    result: game.result,
    termination: game.termination,
    eco: game.eco,
    opening: game.opening,
    moves: moves.map((m) => ({ ply: m.ply, san: m.san, uci: m.uci, color: m.color, fen: m.fen_after })),
    dests: legalDestinations(chess),
    ...serializeState(chess),
  });
});

router.post('/:id/moves', async (req, res, next) => {
  const id = Number(req.params.id);

  try {
    const result = await withGameLock(id, async () => {
      const loaded = loadGame(id);
      if (!loaded) return { status: 404, body: { error: 'Partida no encontrada' } };

      const { game, chess } = loaded;
      if (game.result) return { status: 409, body: { error: 'La partida ya terminó' } };

      // En modo manual el jugador mueve los dos bandos; aun así solo puede
      // mover el bando al que le toca, porque chess.js rechaza cualquier
      // jugada del otro como ilegal.
      const playerTurn = game.player_color === 'white' ? 'w' : 'b';
      const mover = chess.turn();
      if (!game.manual_mode && mover !== playerTurn) {
        return { status: 409, body: { error: 'No es tu turno' } };
      }

      // El servidor es la autoridad: se revalida siempre lo que manda el cliente.
      const fenBefore = chess.fen();
      let move;
      try {
        move = chess.move({
          from: req.body?.from,
          to: req.body?.to,
          promotion: req.body?.promotion || undefined,
        });
      } catch {
        move = null;
      }
      if (!move) return { status: 400, body: { error: 'Jugada ilegal' } };

      const ply = chess.history().length;
      db.addMove({
        gameId: id, ply, san: move.san, uci: toUci(move), color: mover,
        fenBefore, fenAfter: chess.fen(),
      });

      db.setRedo(id, []); // jugada nueva: lo deshecho ya no se puede rehacer
      const playerMove = { ply, san: move.san, uci: toUci(move), from: move.from, to: move.to, color: mover };

      let engineMove = null;
      if (!gameStatus(chess).over && !game.manual_mode) {
        engineMove = await playEngineMove({ chess, gameId: id, level: game.engine_level });
      }
      persistState({ gameId: id, chess });

      return {
        status: 200,
        body: {
          playerMove,
          engineMove,
          dests: legalDestinations(chess),
          ...serializeState(chess),
        },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/**
 * Mejor jugada para la posición ACTUAL de la partida. La posición se toma del
 * servidor (reconstruida desde las jugadas guardadas, con enroques y al paso
 * correctos); el cliente compara el `fen` devuelto con el suyo y descarta la
 * respuesta si la partida ya avanzó.
 */
router.get('/:id/hint', async (req, res, next) => {
  try {
    const loaded = loadGame(Number(req.params.id));
    if (!loaded) return res.status(404).json({ error: 'Partida no encontrada' });

    const { game, chess } = loaded;
    const status = gameStatus(chess);
    if (game.result || status.over) {
      return res.json({ fen: chess.fen(), sideToMove: chess.turn(), over: true, bestMove: null, alternative: null });
    }

    // Si el cliente se va (cambió de posición, ocultó el panel), se avisa al
    // analizador para cortar la búsqueda en vez de terminarla para nadie.
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    const result = await analyzeHint(chess.fen(), { depth: clampDepth(req.query.depth), signal: controller.signal });
    if (!controller.signal.aborted) res.json(result);
  } catch (err) {
    if (err.name === 'AbortError') return; // el cliente ya no espera respuesta
    next(err);
  }
});

/**
 * Activa o desactiva el modo "rival manual".
 *
 * Activarlo surte efecto al instante, sin esperar al candado de la partida: si
 * el motor está pensando su respuesta en ese momento, `playEngineMove` verá la
 * marca al terminar y descartará su jugada.
 *
 * Desactivarlo devuelve el bando al motor y, si le toca a él, juega ya. Esto sí
 * va bajo el candado y comprueba el turno dentro, así que repetirlo (doble
 * clic, recarga) nunca produce dos jugadas del motor seguidas.
 */
router.post('/:id/manual', async (req, res, next) => {
  const id = Number(req.params.id);
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Falta "enabled" (true/false)' });

  try {
    const game = db.getGame(id);
    if (!game) return res.status(404).json({ error: 'Partida no encontrada' });
    if (game.result) return res.status(409).json({ error: 'La partida ya terminó' });

    db.setManualMode(id, enabled);
    res.json(await withGameLock(id, () => engineTurnIfDue(id)));
  } catch (err) {
    next(err);
  }
});

/**
 * Cambia el bando del jugador en la partida en curso: mismo tablero y mismo
 * historial, el motor pasa a llevar el otro color. Si con el cambio le toca al
 * motor (y no está el modo manual), juega ya.
 *
 * Va entero bajo el candado: si el motor estaba pensando la respuesta a una
 * jugada, el cambio espera a que termine en vez de cruzarse con ella.
 */
router.post('/:id/side', async (req, res, next) => {
  const id = Number(req.params.id);
  const color = req.body?.color;
  if (color !== 'white' && color !== 'black') {
    return res.status(400).json({ error: 'El bando debe ser "white" o "black"' });
  }

  try {
    const result = await withGameLock(id, async () => {
      const game = db.getGame(id);
      if (!game) return { status: 404, body: { error: 'Partida no encontrada' } };
      if (game.result) return { status: 409, body: { error: 'La partida ya terminó' } };
      if (game.source && game.source !== 'local') {
        return { status: 409, body: { error: 'Las partidas importadas no se juegan aquí' } };
      }

      db.setPlayerColor(id, color);
      return { status: 200, body: await engineTurnIfDue(id) };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/**
 * Cuántas jugadas quedan tras deshacer, o null si no hay nada que deshacer.
 *
 * - Modo manual: se quita solo la última jugada, sea del bando que sea.
 * - Contra el motor: se quita hasta la última jugada PROPIA incluida (su
 *   respuesta va detrás), para que vuelva a ser tu turno. Quitar solo la del
 *   motor no serviría: le tocaría a él y repetiría la misma jugada al instante.
 *
 * @param {{color: 'w'|'b'}[]} moves  jugadas en orden
 */
export function pliesAfterUndo({ moves, playerColor, manual }) {
  if (moves.length === 0) return null;
  if (manual) return moves.length - 1;
  const own = playerColor === 'white' ? 'w' : 'b';
  const lastOwn = moves.findLastIndex((m) => m.color === own);
  return lastOwn === -1 ? null : lastOwn;
}

/**
 * Deshace la última jugada (ver `pliesAfterUndo`). Si la partida había
 * terminado por mate o tablas, se reabre; un abandono no se deshace.
 */
router.post('/:id/undo', async (req, res, next) => {
  const id = Number(req.params.id);

  try {
    const result = await withGameLock(id, async () => {
      const loaded = loadGame(id);
      if (!loaded) return { status: 404, body: { error: 'Partida no encontrada' } };

      const { game, moves } = loaded;
      if (game.source && game.source !== 'local') {
        return { status: 409, body: { error: 'Las partidas importadas no se pueden modificar' } };
      }
      if (game.termination === 'resignation') {
        return { status: 409, body: { error: 'Una partida abandonada no se puede deshacer' } };
      }

      const keep = pliesAfterUndo({
        moves, playerColor: game.player_color, manual: Boolean(game.manual_mode),
      });
      if (keep === null) return { status: 409, body: { error: 'No hay jugadas que deshacer' } };

      const chess = chessFromSans(moves.slice(0, keep).map((m) => m.san));
      const redo = [...db.getRedo(game), moves.slice(keep).map((m) => m.san)];
      db.undoMoves({ gameId: id, keepPlies: keep, pgn: chess.pgn(), fen: chess.fen(), redo });

      const last = moves[keep - 1];
      return {
        status: 200,
        body: {
          undone: moves.length - keep,
          redoCount: redo.length,
          lastMove: last ? { from: last.uci.slice(0, 2), to: last.uci.slice(2, 4) } : null,
          dests: legalDestinations(chess),
          ...serializeState(chess),
        },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/**
 * Rehace lo último que se deshizo (flecha derecha): vuelve a poner EXACTAMENTE
 * las mismas jugadas, también la respuesta que había dado el motor, en vez de
 * pedirle otra que podría ser distinta. Si con ellas la partida termina (un
 * mate que se había deshecho), se vuelve a cerrar.
 */
router.post('/:id/redo', async (req, res, next) => {
  const id = Number(req.params.id);

  try {
    const result = await withGameLock(id, async () => {
      const loaded = loadGame(id);
      if (!loaded) return { status: 404, body: { error: 'Partida no encontrada' } };

      const { game, chess } = loaded;
      if (game.result) return { status: 409, body: { error: 'La partida ya terminó' } };

      const stack = db.getRedo(game);
      const group = stack.pop();
      if (!group?.length) return { status: 409, body: { error: 'No hay jugadas que rehacer' } };

      const redone = [];
      for (const san of group) {
        const fenBefore = chess.fen();
        const color = chess.turn();
        let move;
        try {
          move = chess.move(san);
        } catch {
          move = null;
        }
        if (!move) {
          // No debería pasar (cualquier jugada nueva vacía la pila), pero si
          // la pila no casa con el tablero, se descarta entera.
          db.setRedo(id, []);
          return { status: 409, body: { error: 'Ya no se puede rehacer' } };
        }
        db.addMove({
          gameId: id, ply: chess.history().length, san: move.san, uci: toUci(move), color,
          fenBefore, fenAfter: chess.fen(),
        });
        redone.push({ san: move.san, from: move.from, to: move.to, color });
      }

      db.setRedo(id, stack);
      persistState({ gameId: id, chess });

      // Si al rehacer le toca al motor (p. ej. se cambió de bando entretanto),
      // juega, igual que en cualquier otro punto en que le cede el turno.
      const body = await engineTurnIfDue(id);
      const last = body.engineMove ?? redone.at(-1);
      return {
        status: 200,
        body: { ...body, redone, lastMove: { from: last.from, to: last.to } },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/**
 * Reinicia la partida: la misma (mismo id, bando, nivel y modo) desde la
 * posición inicial. Sirve también tras un abandono o un mate. Si llevas
 * negras y el modo manual está apagado, el motor abre ya.
 */
router.post('/:id/restart', async (req, res, next) => {
  const id = Number(req.params.id);

  try {
    const result = await withGameLock(id, async () => {
      const game = db.getGame(id);
      if (!game) return { status: 404, body: { error: 'Partida no encontrada' } };
      if (game.source && game.source !== 'local') {
        return { status: 409, body: { error: 'Las partidas importadas no se pueden modificar' } };
      }

      const chess = new Chess();
      db.undoMoves({ gameId: id, keepPlies: 0, pgn: chess.pgn(), fen: chess.fen() });
      db.setGameOpening({ id, eco: null, opening: null });
      return { status: 200, body: await engineTurnIfDue(id) };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/resign', (req, res) => {
  const id = Number(req.params.id);
  const loaded = loadGame(id);
  if (!loaded) return res.status(404).json({ error: 'Partida no encontrada' });

  const { game, chess } = loaded;
  if (game.result) return res.status(409).json({ error: 'La partida ya terminó' });

  const status = resignationStatus(game.player_color);
  persistFinish({ gameId: id, chess, status });

  res.json({ ...serializeState(chess), ...status });
});

router.get('/:id/pgn', (req, res) => {
  const loaded = loadGame(Number(req.params.id));
  if (!loaded) return res.status(404).json({ error: 'Partida no encontrada' });

  const { game, chess } = loaded;

  // Una partida importada no tiene rival de motor (engine_level = 0, que
  // `getLevel` no reconoce): sus cabeceras se rellenan con los nombres reales
  // guardados al importarla, no con "Jugador vs Stockfish".
  let white;
  let black;
  let event;
  if (game.source && game.source !== 'local') {
    white = game.white_name || 'Blancas';
    black = game.black_name || 'Negras';
    event = game.source === 'chesscom' ? 'Partida de Chess.com' : 'Partida importada';
  } else {
    const level = getLevel(game.engine_level);
    white = game.player_color === 'white' ? 'Jugador' : `Stockfish (${level.label})`;
    black = game.player_color === 'black' ? 'Jugador' : `Stockfish (${level.label})`;
    event = 'Partida contra Stockfish';
  }

  const date = ((game.played_at || game.created_at) ?? '').slice(0, 10).replace(/-/g, '.');

  chess.header(
    'Event', event,
    'Date', date,
    'White', white,
    'Black', black,
    'Result', game.result ?? '*',
  );
  if (game.eco) chess.header('ECO', game.eco);

  res.type('text/plain').send(chess.pgn());
});

router.delete('/:id', (req, res) => {
  db.deleteGame(Number(req.params.id));
  res.status(204).end();
});
