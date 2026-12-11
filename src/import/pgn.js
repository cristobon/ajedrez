/**
 * Importación de partidas en PGN.
 *
 * Es la base de las dos vías de importación: el PGN que pega o sube el usuario
 * y el que devuelve la API de Chess.com para cada partida. Convierte el texto
 * en el mismo formato que produce una partida jugada aquí, de modo que el
 * pipeline de revisión no distingue unas de otras.
 */
import { createHash } from 'node:crypto';
import { Chess } from 'chess.js';

import { buildMoveRows, gameStatus } from '../game.js';
import { analyzeOpening } from '../review/openings.js';

const RESULTS = new Set(['1-0', '0-1', '1/2-1/2']);
const START_BOARD = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

/**
 * ¿Es esta cadena FEN la posición inicial estándar? Solo mira la colocación de
 * las piezas (el primer campo), no el resto: algunas partidas de Chess.com
 * traen `SetUp "1"` y una cabecera `FEN` que en realidad ES la posición
 * inicial (parece un resabio de alguna función interna suya, como los
 * hándicaps de tiempo), y rechazarlas de plano sería un falso positivo.
 */
function isStandardStartFen(fen) {
  return String(fen ?? '').trim().split(/\s+/)[0] === START_BOARD;
}

/** Terminaciones reconocibles por el texto de la cabecera `Termination`. */
const TERMINATION_PATTERNS = [
  [/checkmate|jaque mate|mate\b/i, 'checkmate'],
  [/resign|abandon[oó]|rendi/i, 'resignation'],
  [/time|tiempo|reloj/i, 'timeout'],
  [/agree|acuerdo|mutuo/i, 'agreed'],
  [/stalemate|ahogad/i, 'stalemate'],
  [/repetition|repetici/i, 'threefold'],
  [/insufficient|material/i, 'insufficient'],
  [/50|fifty|cincuenta/i, 'fifty_moves'],
];

/**
 * Separa un archivo PGN en partidas sueltas.
 *
 * No vale con cortar por línea en blanco: dentro del movimiento también las hay.
 * La regla es que una partida nueva empieza en la primera cabecera que aparece
 * después del texto de jugadas (o en un segundo `[Event ...]`, por si la
 * anterior venía sin jugadas).
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitPgnGames(text) {
  const games = [];
  let current = [];
  let seenMoves = false;
  let seenEvent = false;

  const flush = () => {
    const block = current.join('\n').trim();
    if (block) games.push(block);
    current = [];
    seenMoves = false;
    seenEvent = false;
  };

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const isTag = line.startsWith('[') && line.endsWith(']');
    const isEvent = isTag && /^\[Event\b/i.test(line);

    if (isTag && (seenMoves || (isEvent && seenEvent))) flush();

    if (isEvent) seenEvent = true;
    if (!isTag && line !== '') seenMoves = true;
    current.push(rawLine);
  }
  flush();

  return games;
}

/**
 * Lee solo las cabeceras `[Clave "Valor"]` de un PGN, sin validar las jugadas.
 *
 * Se usa antes de `chess.loadPgn` para poder rechazar con un mensaje claro las
 * partidas que no se pueden importar (posición inicial distinta, variante) sin
 * depender de que chess.js consiga interpretar el movetext: una partida de
 * Chess960, por ejemplo, tiene jugadas ilegales sobre el tablero estándar y
 * `loadPgn` fallaría con un "jugada inválida" que no explica el motivo real.
 */
function peekHeaders(pgn) {
  const headers = {};
  for (const line of String(pgn ?? '').split(/\r?\n/)) {
    const match = /^\s*\[(\w+)\s+"([^"]*)"\]\s*$/.exec(line);
    if (match) headers[match[1]] = match[2];
    else if (line.trim() !== '' && !line.trim().startsWith('[')) break; // fin del bloque de cabeceras
  }
  return headers;
}

/** Entero de una cabecera, o null si no viene o no es un número. */
function headerInt(value) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Fecha de la partida en el mismo formato que usa SQLite ('YYYY-MM-DD HH:MM:SS',
 * UTC). Se prefieren las cabeceras `UTC*` porque `Date`/`StartTime` van en la
 * zona horaria de quien exportó el PGN.
 */
export function pgnPlayedAt(headers = {}) {
  const date = headers.UTCDate ?? headers.Date;
  if (!date) return null;

  const [year, month, day] = date.split('.');
  if (!/^\d{4}$/.test(year ?? '') || !/^\d{2}$/.test(month ?? '') || !/^\d{2}$/.test(day ?? '')) {
    return null; // los PGN usan "????.??.??" cuando no se conoce la fecha
  }

  const time = headers.UTCTime ?? headers.StartTime ?? '00:00:00';
  const hhmmss = /^\d{2}:\d{2}:\d{2}$/.test(time) ? time : '00:00:00';
  return `${year}-${month}-${day} ${hhmmss}`;
}

/** Terminación deducida del texto libre de la cabecera `Termination`. */
export function terminationFromText(text) {
  if (!text) return null;
  for (const [pattern, termination] of TERMINATION_PATTERNS) {
    if (pattern.test(text)) return termination;
  }
  return null;
}

/**
 * Analiza el PGN de UNA partida.
 *
 * @param {string} pgn
 * @returns {{
 *   headers: Record<string,string>, moves: object[], result: string|null,
 *   termination: string|null, finalFen: string, pgn: string, eco: string|null,
 *   opening: string|null, whiteName: string|null, blackName: string|null,
 *   whiteRating: number|null, blackRating: number|null, timeControl: string|null,
 *   playedAt: string|null, externalId: string
 * }}
 * @throws {Error} si el PGN no es válido o la partida no se puede revisar
 */
export function parsePgnGame(pgn) {
  // Se comprueba ANTES de pedirle a chess.js que valide las jugadas: si la
  // partida empieza en una posición distinta de la inicial (Chess960, un
  // estudio con FEN propio…), las jugadas del PGN no son legales sobre el
  // tablero estándar y `loadPgn` fallaría con un "jugada inválida" que no
  // explica el motivo real. Se detecta con una lectura ligera de cabeceras,
  // sin necesidad de que el PGN sea válido todavía.
  const headers = peekHeaders(pgn);
  if ((headers.SetUp === '1' || headers.FEN) && !isStandardStartFen(headers.FEN)) {
    throw new Error('Solo se pueden importar partidas que empiecen en la posición inicial');
  }
  if (headers.Variant && !/^(standard|chess)$/i.test(headers.Variant.trim())) {
    throw new Error(`Variante no soportada: ${headers.Variant}`);
  }

  const chess = new Chess();
  try {
    chess.loadPgn(pgn);
  } catch (err) {
    throw new Error(`PGN no válido: ${err.message}`);
  }

  const sans = chess.history();
  if (sans.length === 0) throw new Error('La partida no tiene jugadas');

  const moves = buildMoveRows(sans);
  const status = gameStatus(chess);
  const result = RESULTS.has(headers.Result) ? headers.Result : (status.result ?? null);

  // La posición final manda sobre la cabecera: si hay mate en el tablero, la
  // partida terminó por mate diga lo que diga el texto de `Termination`.
  const termination = status.over ? status.termination : terminationFromText(headers.Termination);

  const { eco, name } = analyzeOpening(moves.map((m) => m.fen_after));

  return {
    headers,
    moves,
    result,
    termination,
    finalFen: chess.fen(),
    pgn: chess.pgn(),
    eco: eco ?? headers.ECO ?? null,
    opening: name,
    whiteName: headers.White || null,
    blackName: headers.Black || null,
    whiteRating: headerInt(headers.WhiteElo),
    blackRating: headerInt(headers.BlackElo),
    timeControl: headers.TimeControl || null,
    playedAt: pgnPlayedAt(headers),
    // Identificador estable para no duplicar al reimportar el mismo archivo.
    // Los PGN de Chess.com y Lichess traen la URL de la partida en `Link`/`Site`.
    externalId: externalIdFor(headers, sans),
  };
}

function externalIdFor(headers, sans) {
  const link = headers.Link ?? (/^https?:\/\//i.test(headers.Site ?? '') ? headers.Site : null);
  if (link) return link;

  const fingerprint = [
    headers.Event ?? '', headers.UTCDate ?? headers.Date ?? '',
    headers.UTCTime ?? headers.StartTime ?? '',
    headers.White ?? '', headers.Black ?? '', headers.Result ?? '',
    sans.join(' '),
  ].join('|');

  return `pgn:${createHash('sha1').update(fingerprint).digest('hex')}`;
}

/** Color con el que jugó el usuario, comparando su nombre con las cabeceras. */
export function colorOfPlayer({ whiteName, blackName }, playerName) {
  if (!playerName) return null;
  const wanted = playerName.trim().toLowerCase();
  if ((whiteName ?? '').toLowerCase() === wanted) return 'white';
  if ((blackName ?? '').toLowerCase() === wanted) return 'black';
  return null;
}

/**
 * Convierte un archivo PGN completo (una o varias partidas) en partidas listas
 * para insertar. Las que no se pueden importar se devuelven aparte con el
 * motivo, en vez de tumbar toda la importación.
 *
 * @param {string} text
 * @param {{playerName?: string, playerColor?: string}} options
 * @returns {{games: object[], failed: {index: number, reason: string, label: string}[]}}
 */
export function parsePgnFile(text, { playerName, playerColor } = {}) {
  const blocks = splitPgnGames(text);
  if (blocks.length === 0) throw new Error('El PGN está vacío');

  const games = [];
  const failed = [];

  blocks.forEach((block, index) => {
    try {
      const parsed = parsePgnGame(block);
      games.push({
        ...parsed,
        source: 'pgn',
        playerColor:
          colorOfPlayer(parsed, playerName)
          ?? (playerColor === 'black' ? 'black' : 'white'),
        timeClass: null,
      });
    } catch (err) {
      failed.push({ index, reason: err.message, label: labelOf(block, index) });
    }
  });

  return { games, failed };
}

/** Nombre corto de una partida que no se pudo importar, para el mensaje de error. */
function labelOf(block, index) {
  const white = /\[White\s+"([^"]*)"/i.exec(block)?.[1];
  const black = /\[Black\s+"([^"]*)"/i.exec(block)?.[1];
  return white && black ? `${white} vs ${black}` : `Partida ${index + 1}`;
}
