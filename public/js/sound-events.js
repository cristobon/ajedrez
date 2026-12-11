/**
 * Qué sonido corresponde a cada acontecimiento de la partida.
 *
 * Módulo puro (sin DOM ni audio) para poder probarlo en Node: recibe datos de
 * jugada que ya calculan las reglas (los `flags` de chess.js y los sufijos
 * `+`/`#` de su SAN) y devuelve la CLAVE del sonido a reproducir. Nunca se
 * deduce nada de cambios visuales del tablero.
 *
 * Política de prioridad (un único sonido por jugada; el primero que aplique):
 *   1. Fin de partida (mate, tablas, abandono) → win / loss / draw / checkmate
 *   2. Jaque                                   → check
 *   3. Captura (incluida al paso)              → capture
 *   4. Coronación / enroque                    → promote / castle
 *   5. Jugada normal                           → move
 *   6. Navegación sin jugada (volver al inicio) → nav
 * Una captura con jaque suena como jaque; un mate suena solo como final, no
 * como "captura + jaque + final" encadenados.
 */

export const SOUND_KEYS = Object.freeze([
  'move', 'capture', 'castle', 'promote', 'check', 'checkmate', 'win', 'loss', 'draw', 'nav',
  'move-opp', 'select', 'illegal', 'start', 'hint',
  'brilliant', 'great', 'mistake', 'blunder', 'done', 'error',
]);

/**
 * Una jugada normal del rival suena distinta de la propia. Capturas, jaques y
 * demás avisos son iguales para los dos bandos.
 */
function opponentVariant(key, byOpponent) {
  return byOpponent && key === 'move' ? 'move-opp' : key;
}

/** ¿La jugada es del bando contrario al del usuario? Sin bando conocido, no. */
function isOpponentMove(move, perspective) {
  if (perspective !== 'white' && perspective !== 'black') return false;
  if (move?.color !== 'w' && move?.color !== 'b') return false;
  return (move.color === 'w' ? 'white' : 'black') !== perspective;
}

/** Clasificaciones de la revisión que tienen sonido propio. */
const CLASSIFICATION_SOUNDS = Object.freeze({
  brilliant: 'brilliant',
  great: 'great',
  mistake: 'mistake',
  miss: 'mistake',
  blunder: 'blunder',
});

export function classificationSoundKey(classification) {
  return CLASSIFICATION_SOUNDS[classification] ?? null;
}

/**
 * Rasgos de una jugada a partir de lo que calculan las reglas.
 *
 * @param {{san?: string, flags?: string}} move  jugada de chess.js (verbose) o
 *   registro con al menos su SAN. Los `flags` mandan si están; el SAN (que
 *   también genera chess.js) sirve de respaldo y siempre da jaque/mate.
 */
export function moveTraits(move = {}) {
  const san = move.san ?? '';
  const flags = typeof move.flags === 'string' ? move.flags : null;

  return {
    // 'c' captura normal, 'e' al paso. En SAN, ambas llevan "x".
    capture: flags ? /[ce]/.test(flags) : san.includes('x'),
    enPassant: flags ? flags.includes('e') : false,
    // 'k' enroque corto, 'q' largo.
    castle: flags ? /[kq]/.test(flags) : /^O-O/.test(san),
    promotion: flags ? flags.includes('p') : san.includes('='),
    checkmate: san.endsWith('#'),
    check: san.endsWith('+') || san.endsWith('#'),
  };
}

/** Clave del sonido de una jugada, sin tener en cuenta el fin de partida. */
export function moveSoundKey(move) {
  const t = moveTraits(move);
  if (t.checkmate) return 'checkmate';
  if (t.check) return 'check';
  if (t.capture) return 'capture';
  if (t.promotion) return 'promote';
  if (t.castle) return 'castle';
  return 'move';
}

/**
 * Sonido "físico" de una jugada (pieza que se mueve, captura, enroque o
 * coronación), sin avisos de jaque ni de final. Es el que suena al deshacer
 * una jugada hacia atrás en la revisión.
 */
export function basicMoveSoundKey(move) {
  const t = moveTraits(move);
  if (t.capture) return 'capture';
  if (t.promotion) return 'promote';
  if (t.castle) return 'castle';
  return 'move';
}

const DRAW_RESULTS = new Set(['1/2-1/2', '½-½']);

/**
 * Sonido de final de partida.
 *
 * @param {object} p
 * @param {string|null} p.result       '1-0' | '0-1' | '1/2-1/2' (otra cosa → null)
 * @param {'white'|'black'|null} [p.perspective]  bando del usuario, si se sabe
 * @param {string|null} [p.termination] 'checkmate', 'resignation', ...
 * @returns {'win'|'loss'|'draw'|'checkmate'|null}
 */
export function gameEndSoundKey({ result, perspective = null, termination = null } = {}) {
  if (DRAW_RESULTS.has(result)) return 'draw';
  if (result !== '1-0' && result !== '0-1') return null;

  if (perspective === 'white' || perspective === 'black') {
    const winner = result === '1-0' ? 'white' : 'black';
    return winner === perspective ? 'win' : 'loss';
  }
  // Sin bando propio (p. ej. una partida ajena): final neutro y decisivo.
  return termination === 'checkmate' ? 'checkmate' : 'win';
}

/**
 * Sonido de una jugada recién hecha en una partida en vivo.
 *
 * @param {object} p
 * @param {object} p.move           jugada de chess.js (con flags y SAN)
 * @param {object|null} [p.end]     si esta jugada terminó la partida:
 *                                  { result, termination }
 * @param {'white'|'black'} [p.perspective]
 * @param {boolean} [p.byOpponent]  la jugó el rival (el motor)
 */
export function liveMoveSoundKey({ move, end = null, perspective = null, byOpponent = false }) {
  if (end) {
    const key = gameEndSoundKey({ ...end, perspective });
    if (key) return key;
  }
  return opponentVariant(moveSoundKey(move), byOpponent);
}

/**
 * Identificador estable de "esta jugada de esta partida", para que una misma
 * jugada nunca suene dos veces (aplicación local + confirmación del servidor,
 * repintados, recargas...). Una jugada idéntica en otra partida u otro número
 * de jugada tiene otro identificador y sí vuelve a sonar.
 */
export function moveEventId(gameId, ply, san) {
  return `game:${gameId}:ply:${ply}:${san}`;
}

export function gameEndEventId(gameId) {
  return `game:${gameId}:end`;
}

/**
 * Sonido al navegar por la revisión.
 *
 * - Un paso adelante: el sonido de la jugada a la que se llega; si es la
 *   última y la partida tiene resultado, el sonido de final (en vez del de la
 *   jugada). Así el final suena al LLEGAR reproduciendo, nunca al abrir la
 *   revisión ya en la última jugada ni al saltar a ella.
 * - Un paso atrás: el sonido físico de la jugada que se deshace.
 * - Un salto (clic en la lista, gráfico, ⏮ ⏭, momentos clave): el sonido de
 *   la jugada de destino, sin final; el mate se oye como jaque.
 * - Ir a la posición inicial: un "tic" suave de navegación.
 * - Si la jugada a la que se llega (paso adelante o salto) es brillante,
 *   excelente, un error o un error grave, suena su clasificación en lugar de
 *   la jugada. El final de partida sigue mandando sobre ella.
 * - Las jugadas normales del rival suenan con su variante (`move-opp`).
 *
 * @param {object} p
 * @param {number} p.from   ply antes de navegar (0 = posición inicial)
 * @param {number} p.to     ply después de navegar
 * @param {object[]} p.moves  jugadas de la revisión, moves[i] = ply i+1; con
 *   `classification` si se quiere su sonido
 * @param {object|null} [p.end]  { result, termination } de la partida
 * @param {'white'|'black'|null} [p.perspective]
 * @returns {string|null}  clave o null si no debe sonar nada
 */
export function reviewNavSoundKey({ from, to, moves, end = null, perspective = null }) {
  if (from === to) return null;
  if (to === 0) return 'nav';

  const target = moves[to - 1];
  if (!target) return null;

  if (to === from - 1) return basicMoveSoundKey(moves[from - 1]);

  if (to === from + 1 && to === moves.length && end) {
    const key = gameEndSoundKey({ ...end, perspective });
    if (key) return key;
  }

  const classified = classificationSoundKey(target.classification);
  if (classified) return classified;

  let key = moveSoundKey(target);
  if (to !== from + 1 && key === 'checkmate') key = 'check';
  return opponentVariant(key, isOpponentMove(target, perspective));
}
