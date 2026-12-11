/**
 * Lógica de partida del lado del servidor.
 *
 * El servidor es la ÚNICA autoridad sobre la legalidad de las jugadas. El
 * cliente también usa chess.js, pero solo para pintar los destinos válidos y
 * dar respuesta inmediata; todo lo que llega se vuelve a validar aquí.
 */
import { Chess } from 'chess.js';

/** Notación UCI de una jugada de chess.js: "e2e4", "e7e8q". */
export function toUci(move) {
  return `${move.from}${move.to}${move.promotion ?? ''}`;
}

/** Reconstruye una partida a partir de sus jugadas en SAN. */
export function chessFromSans(sans = []) {
  const chess = new Chess();
  for (const san of sans) chess.move(san);
  return chess;
}

/**
 * Filas listas para la tabla `moves` (y para el pipeline de análisis) a partir
 * de una lista de jugadas en SAN.
 */
export function buildMoveRows(sans = []) {
  const chess = new Chess();
  return sans.map((san, i) => {
    const fenBefore = chess.fen();
    const color = chess.turn();
    const move = chess.move(san);
    return {
      ply: i + 1,
      san: move.san,
      uci: toUci(move),
      color,
      fen_before: fenBefore,
      fen_after: chess.fen(),
    };
  });
}

/**
 * Estado de la partida: si terminó, con qué resultado y por qué.
 * @returns {{over: boolean, result: string|null, termination: string|null, reason: string|null}}
 */
export function gameStatus(chess) {
  if (!chess.isGameOver()) {
    return { over: false, result: null, termination: null, reason: null };
  }

  if (chess.isCheckmate()) {
    // Está mateado el que tiene el turno, así que gana el otro.
    const winner = chess.turn() === 'w' ? 'b' : 'w';
    return {
      over: true,
      result: winner === 'w' ? '1-0' : '0-1',
      termination: 'checkmate',
      reason: `Jaque mate. Ganan las ${winner === 'w' ? 'blancas' : 'negras'}.`,
    };
  }

  if (chess.isStalemate()) {
    return { over: true, result: '1/2-1/2', termination: 'stalemate', reason: 'Tablas por rey ahogado.' };
  }
  if (chess.isInsufficientMaterial()) {
    return { over: true, result: '1/2-1/2', termination: 'insufficient', reason: 'Tablas por material insuficiente.' };
  }
  if (chess.isThreefoldRepetition()) {
    return { over: true, result: '1/2-1/2', termination: 'threefold', reason: 'Tablas por repetición de jugadas.' };
  }
  if (chess.isDrawByFiftyMoves()) {
    return { over: true, result: '1/2-1/2', termination: 'fifty_moves', reason: 'Tablas por la regla de las 50 jugadas.' };
  }

  return { over: true, result: '1/2-1/2', termination: 'draw', reason: 'Tablas.' };
}

/** Resultado cuando alguien abandona. */
export function resignationStatus(playerColor) {
  const winner = playerColor === 'white' ? 'b' : 'w';
  return {
    over: true,
    result: winner === 'w' ? '1-0' : '0-1',
    termination: 'resignation',
    reason: 'Has abandonado la partida.',
  };
}

/** Estado que se envía al cliente. */
export function serializeState(chess) {
  const status = gameStatus(chess);
  return {
    fen: chess.fen(),
    turn: chess.turn(),
    history: chess.history(),
    inCheck: chess.isCheck(),
    moveNumber: chess.moveNumber(),
    ...status,
  };
}

/** Destinos legales por casilla de origen: { e2: ['e3','e4'], ... }. */
export function legalDestinations(chess) {
  const dests = {};
  for (const move of chess.moves({ verbose: true })) {
    (dests[move.from] ??= []).push(move.to);
  }
  return dests;
}
