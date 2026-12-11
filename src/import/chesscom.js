/**
 * Cliente de la API pública de Chess.com.
 *
 * No hace falta cuenta de desarrollador, ni token, ni la contraseña del
 * usuario: todo lo que publica un perfil (partidas incluidas) es de lectura
 * libre en https://api.chess.com/pub. Solo piden un `User-Agent` que
 * identifique a la aplicación.
 *
 * Las partidas se sirven por meses completos ("archives"). Un mes de un usuario
 * activo puede ser de varios MB, así que se cachean unos minutos: navegar por
 * la lista y después importar no vuelve a descargarlo.
 */
import { parsePgnGame } from './pgn.js';

const API = 'https://api.chess.com/pub';
const USER_AGENT = 'chess-review/1.0 (aplicación local de análisis de partidas)';

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_MONTHS = 3;

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** Error con código HTTP, para que la ruta responda algo mejor que un 500. */
export class ChessComError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ChessComError';
    this.status = status;
  }
}

/** Códigos de resultado de Chess.com → terminación nuestra. */
const TERMINATION_BY_CODE = {
  checkmated: 'checkmate',
  resigned: 'resignation',
  timeout: 'timeout',
  abandoned: 'abandoned',
  agreed: 'agreed',
  repetition: 'threefold',
  stalemate: 'stalemate',
  insufficient: 'insufficient',
  '50move': 'fifty_moves',
  timevsinsufficient: 'timevsinsufficient',
};

const DRAW_CODES = new Set([
  'agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient',
]);

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export function normalizeUsername(username) {
  const name = String(username ?? '').trim().replace(/^@/, '');
  // Las cuentas de Chess.com son de 3 a 25 caracteres alfanuméricos, guion y
  // guion bajo. Validarlo evita además colar rutas en la URL de la API.
  if (!/^[A-Za-z0-9_-]{3,25}$/.test(name)) {
    throw new ChessComError(400, 'Nombre de usuario de Chess.com no válido');
  }
  return name.toLowerCase();
}

export function normalizeMonth(month) {
  const value = String(month ?? '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new ChessComError(400, 'El mes debe tener el formato AAAA-MM');
  }
  return value;
}

async function fetchJson(url, { optional = false } = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    throw new ChessComError(
      504,
      timedOut
        ? 'Chess.com tardó demasiado en responder. Inténtalo otra vez.'
        : 'No se pudo conectar con Chess.com. Comprueba tu conexión a internet.',
    );
  }

  if (res.status === 404) {
    if (optional) return null;
    throw new ChessComError(404, 'Chess.com no encuentra ese usuario');
  }
  if (res.status === 429) {
    throw new ChessComError(429, 'Chess.com está limitando las peticiones. Espera un momento y reinténtalo.');
  }
  if (!res.ok) {
    throw new ChessComError(502, `Chess.com respondió con un error (${res.status})`);
  }

  return res.json();
}

// ---------------------------------------------------------------------------
// Perfil y meses disponibles
// ---------------------------------------------------------------------------

/** Datos públicos de la cuenta, para confirmar que es la correcta. */
export async function fetchProfile(username) {
  const user = normalizeUsername(username);
  const [profile, stats] = await Promise.all([
    fetchJson(`${API}/player/${user}`),
    fetchJson(`${API}/player/${user}/stats`, { optional: true }),
  ]);

  return {
    username: profile.username ?? user,
    name: profile.name ?? null,
    avatar: profile.avatar ?? null,
    url: profile.url ?? `https://www.chess.com/member/${user}`,
    country: profile.country ?? null,
    ratings: {
      bullet: stats?.chess_bullet?.last?.rating ?? null,
      blitz: stats?.chess_blitz?.last?.rating ?? null,
      rapid: stats?.chess_rapid?.last?.rating ?? null,
      daily: stats?.chess_daily?.last?.rating ?? null,
    },
  };
}

/**
 * Meses con partidas, del más reciente al más antiguo.
 * @returns {Promise<string[]>} meses en formato 'AAAA-MM'
 */
export async function fetchArchives(username) {
  const user = normalizeUsername(username);
  const data = await fetchJson(`${API}/player/${user}/games/archives`);

  return (data.archives ?? [])
    .map((url) => {
      const match = /\/(\d{4})\/(\d{2})$/.exec(url);
      return match ? `${match[1]}-${match[2]}` : null;
    })
    .filter(Boolean)
    .reverse();
}

// ---------------------------------------------------------------------------
// Partidas de un mes
// ---------------------------------------------------------------------------

/** @type {Map<string, {at: number, games: object[]}>} */
const monthCache = new Map();

export async function fetchMonth(username, month) {
  const user = normalizeUsername(username);
  const value = normalizeMonth(month);
  const key = `${user}/${value}`;

  const cached = monthCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.games;

  const [year, mm] = value.split('-');
  const data = await fetchJson(`${API}/player/${user}/games/${year}/${mm}`);
  const games = data.games ?? [];

  monthCache.set(key, { at: Date.now(), games });
  // Un mes puede ocupar varios MB: se guardan solo los últimos consultados.
  while (monthCache.size > CACHE_MAX_MONTHS) {
    monthCache.delete(monthCache.keys().next().value);
  }

  return games;
}

/** Vacía la caché de meses (tests y reintentos manuales). */
export function clearCache() {
  monthCache.clear();
}

// ---------------------------------------------------------------------------
// Mapeo de una partida
// ---------------------------------------------------------------------------

/** '1-0' | '0-1' | '1/2-1/2' | null a partir de los códigos de cada jugador. */
export function resultOf(raw) {
  if (raw.white?.result === 'win') return '1-0';
  if (raw.black?.result === 'win') return '0-1';
  if (DRAW_CODES.has(raw.white?.result) || DRAW_CODES.has(raw.black?.result)) return '1/2-1/2';
  return null;
}

/**
 * Cómo terminó. El código del ganador es siempre 'win', así que lo que dice
 * cómo acabó la partida es el del otro jugador (o el compartido, en tablas).
 */
export function terminationOf(raw) {
  for (const code of [raw.white?.result, raw.black?.result]) {
    if (!code || code === 'win') continue;
    const termination = TERMINATION_BY_CODE[code];
    if (termination) return termination;
  }
  return null;
}

/** Fecha de fin en el formato de SQLite ('AAAA-MM-DD HH:MM:SS', UTC). */
export function playedAtOf(raw) {
  if (!Number.isFinite(raw.end_time)) return null;
  return new Date(raw.end_time * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function colorOf(raw, user) {
  const wanted = user.toLowerCase();
  if ((raw.white?.username ?? '').toLowerCase() === wanted) return 'white';
  if ((raw.black?.username ?? '').toLowerCase() === wanted) return 'black';
  return null;
}

/**
 * Motivo por el que una partida no se puede revisar aquí, o null si sí se puede.
 * Solo se admite ajedrez estándar desde la posición inicial: el análisis
 * reconstruye la partida desde ahí.
 */
export function unsupportedReason(raw) {
  if (raw.rules && raw.rules !== 'chess') return 'Variante no soportada';
  if (raw.initial_setup && raw.initial_setup !== START_FEN) return 'No empieza en la posición inicial';
  if (!raw.pgn) return 'La partida no trae PGN';
  return null;
}

/**
 * Metadatos de una partida para la lista de selección: lo justo para elegir,
 * sin arrastrar el PGN entero hasta el navegador.
 */
export function describeGame(raw, username) {
  const playerColor = colorOf(raw, username);
  const result = resultOf(raw);

  let outcome = null;
  if (result === '1/2-1/2') outcome = 'draw';
  else if (result && playerColor) outcome = (result === '1-0') === (playerColor === 'white') ? 'win' : 'loss';

  return {
    id: raw.url,
    url: raw.url,
    playerColor,
    outcome,
    result,
    termination: terminationOf(raw),
    white: { name: raw.white?.username ?? '?', rating: raw.white?.rating ?? null },
    black: { name: raw.black?.username ?? '?', rating: raw.black?.rating ?? null },
    timeClass: raw.time_class ?? null,
    timeControl: raw.time_control ?? null,
    rated: Boolean(raw.rated),
    playedAt: playedAtOf(raw),
    unsupported: unsupportedReason(raw),
  };
}

/**
 * Partida lista para insertar: el PGN analizado, con los metadatos de la API
 * por encima (son más fiables y más completos que las cabeceras del PGN).
 *
 * @throws {Error} si la partida no es importable
 */
export function toImportableGame(raw, username) {
  const reason = unsupportedReason(raw);
  if (reason) throw new Error(reason);

  const parsed = parsePgnGame(raw.pgn);

  return {
    ...parsed,
    source: 'chesscom',
    externalId: raw.url ?? parsed.externalId,
    playerColor: colorOf(raw, username) ?? 'white',
    result: resultOf(raw) ?? parsed.result,
    // El código de la API es más preciso que el texto libre de la cabecera
    // `Termination` ("Fulano won by resignation"), así que manda.
    termination: terminationOf(raw) ?? parsed.termination,
    whiteName: raw.white?.username ?? parsed.whiteName,
    blackName: raw.black?.username ?? parsed.blackName,
    whiteRating: raw.white?.rating ?? parsed.whiteRating,
    blackRating: raw.black?.rating ?? parsed.blackRating,
    timeControl: raw.time_control ?? parsed.timeControl,
    timeClass: raw.time_class ?? null,
    playedAt: playedAtOf(raw) ?? parsed.playedAt,
  };
}

// ---------------------------------------------------------------------------
// Resolver un enlace de partida suelto
//
// Lo natural, si a uno le pasan el enlace de UNA partida concreta, es pegar
// ese enlace tal cual en vez de acordarse del usuario y del mes. La API
// pública no tiene forma de pedir "esta partida" por su id -solo archivos
// mensuales de un jugador-, así que hace falta saber antes quién la jugó y
// cuándo. Eso sí lo sabe el propio visor de Chess.com, así que se usa su
// endpoint interno solo para ESO (identificar jugadores y fecha); la
// importación de verdad sigue yendo por `api.chess.com/pub`, que es la
// documentada. Si este endpoint cambia o no responde, se degrada con
// normalidad: se le pide al usuario su nombre de usuario, como siempre.
// ---------------------------------------------------------------------------

const GAME_LINK_RE = /chess\.com\/game\/(live|daily)\/(\d+)/i;

/**
 * Reconoce un enlace de partida de Chess.com y extrae su tipo e id.
 * @returns {{type: 'live'|'daily', id: string, url: string}|null}
 */
export function parseGameLink(input) {
  const match = GAME_LINK_RE.exec(String(input ?? ''));
  if (!match) return null;

  const type = match[1].toLowerCase();
  return { type, id: match[2], url: `https://www.chess.com/game/${type}/${match[2]}` };
}

/**
 * A partir del id de una partida, averigua quién la jugó y en qué mes, para
 * poder pedirla luego por la vía pública normal.
 * @returns {Promise<{white: string, black: string, month: string}|null>}
 */
export async function resolveGameLocation({ type, id }) {
  let data;
  try {
    const res = await fetch(`https://www.chess.com/callback/${type}/game/${id}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }

  const headers = data?.game?.pgnHeaders;
  const endTime = data?.game?.endTime;
  if (!headers?.White || !headers?.Black || !Number.isFinite(endTime)) return null;

  return {
    white: headers.White,
    black: headers.Black,
    month: new Date(endTime * 1000).toISOString().slice(0, 7),
  };
}
