/**
 * Detección de apertura (código ECO) y de jugadas "de libro".
 *
 * La base (`chess-eco-codes`, 2010 posiciones) viene indexada por FEN COMPLETO,
 * pero no sirve tal cual: chess.js solo informa la casilla de paso cuando la
 * captura al paso es realmente posible, mientras que la base la escribe siempre.
 * Tras 1.e4, chess.js dice `... - 0 1` y la base `... e3 0 1`, así que ninguna
 * clave coincidiría.
 *
 * Por eso se reindexa con los tres primeros campos del FEN (piezas, turno y
 * enroques), ignorando la casilla al paso y los contadores. Comprobado sobre
 * las 2010 entradas: no se produce ni una sola colisión, y además así se
 * reconocen las transposiciones.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let index = null;

function getIndex() {
  if (index) return index;

  const codes = require('chess-eco-codes/codes.json');
  index = new Map();
  for (const [fen, entry] of Object.entries(codes)) {
    index.set(positionKey(fen), entry);
  }
  return index;
}

/** Clave estable de una posición: piezas + turno + enroques. */
export function positionKey(fen) {
  return fen.split(' ').slice(0, 3).join(' ');
}

/** @returns {{eco: string, name: string, moves: string}|null} */
export function lookupPosition(fen) {
  return getIndex().get(positionKey(fen)) ?? null;
}

/**
 * Recorre las posiciones de la partida y devuelve la apertura más profunda
 * reconocida, junto con cuántas jugadas iniciales son teoría.
 *
 * El libro se corta en la PRIMERA jugada que se sale de él: a partir de ahí los
 * jugadores están por su cuenta, aunque más tarde se vuelva a una posición
 * conocida por transposición.
 *
 * @param {string[]} fensAfterMove FEN resultante de cada jugada, en orden
 */
export function analyzeOpening(fensAfterMove) {
  let last = null;
  let bookPlies = 0;

  for (const fen of fensAfterMove) {
    const hit = lookupPosition(fen);
    if (!hit) break;
    last = hit;
    bookPlies++;
  }

  return {
    eco: last?.eco ?? null,
    name: last?.name ?? null,
    bookPlies,
  };
}
