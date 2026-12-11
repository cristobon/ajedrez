/**
 * Reglas del modo "rival manual" en el cliente, sin DOM.
 *
 * Distingue QUIÉN controla las piezas de A QUIÉN le toca: en modo manual el
 * jugador controla los dos bandos, pero solo puede mover el que tiene el turno
 * (los destinos legales salen de chess.js y solo existen para ese bando).
 */

/** ¿Puede el jugador mover ahora mismo? */
export function canMoveNow({ manual, busy, over, switching = false, turn, playerColor }) {
  if (busy || over || switching) return false;
  return manual || turn === (playerColor === 'white' ? 'w' : 'b');
}

/** Bando que chessground deja arrastrar: los dos en modo manual. */
export function movableColor({ manual, playerColor }) {
  return manual ? 'both' : playerColor;
}

/**
 * ¿Se puede pulsar el interruptor? Activarlo se permite incluso con el motor
 * pensando (su respuesta se descartará); desactivarlo, no mientras viaja una
 * jugada manual, para no cruzar su respuesta con la del motor.
 */
export function toggleDisabled({ manual, busy, over, switching }) {
  return over || switching || (busy && manual);
}

/** ¿Hay que pedirle al motor que juegue? Solo con el modo apagado y en su turno. */
export function engineShouldMove({ manual, over, turn, playerColor }) {
  return !manual && !over && turn !== (playerColor === 'white' ? 'w' : 'b');
}
