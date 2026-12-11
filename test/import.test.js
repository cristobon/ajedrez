/**
 * Tests de la importación de partidas: parseo de PGN, mapeo de la API de
 * Chess.com y persistencia. No hacen peticiones de red: los datos de
 * Chess.com se simulan con objetos como los que devuelve su API.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// `db.js` fija la ruta del fichero al cargarse, así que hay que apuntarla a un
// fichero temporal ANTES de importarlo. Se usa un directorio recién creado
// (no basta con el pid: se reciclan y una corrida anterior podía dejar filas
// con el mismo external_id, rompiendo el test de índice único) para que cada
// ejecución empiece de una base vacía.
//
// OJO: tiene que ser un `import()` dinámico, no un `import` estático. Los
// `import` estáticos se izan por encima de CUALQUIER otro código del módulo
// -incluida esta asignación a `process.env`, aunque esté escrita antes-, así
// que `db.js` se evaluaría con `CHESS_DB` todavía sin fijar y acabaría
// escribiendo en la base de datos real del proyecto en vez de en la de test.
process.env.CHESS_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chess-import-test-')), 'chess.db');

const {
  splitPgnGames, parsePgnGame, parsePgnFile,
  colorOfPlayer, pgnPlayedAt, terminationFromText,
} = await import('../src/import/pgn.js');
const {
  ChessComError, normalizeUsername, normalizeMonth,
  resultOf, terminationOf, playedAtOf, unsupportedReason, describeGame, parseGameLink,
} = await import('../src/import/chesscom.js');
const db = await import('../src/db.js');

const SIMPLE_PGN = `[Event "Live Chess"]
[Site "Chess.com"]
[Date "2024.03.11"]
[White "alice"]
[Black "bob"]
[Result "1-0"]
[WhiteElo "1234"]
[BlackElo "1180"]
[TimeControl "600"]
[Termination "alice won by resignation"]
[UTCDate "2024.03.11"]
[UTCTime "18:22:01"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0`;

// --------------------------------------------------------------------------
// splitPgnGames
// --------------------------------------------------------------------------

test('splitPgnGames deja un PGN de una partida en un solo bloque', () => {
  const blocks = splitPgnGames(SIMPLE_PGN);
  assert.equal(blocks.length, 1);
});

test('splitPgnGames separa varias partidas pegadas', () => {
  const second = SIMPLE_PGN.replace('bob', 'carol').replace('1-0', '0-1');
  const blocks = splitPgnGames(`${SIMPLE_PGN}\n\n${second}`);

  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /"bob"/);
  assert.match(blocks[1], /"carol"/);
});

test('splitPgnGames ignora líneas en blanco sueltas dentro de una partida', () => {
  const withGaps = SIMPLE_PGN.replace('\n\n1.', '\n\n\n1.');
  assert.equal(splitPgnGames(withGaps).length, 1);
});

// --------------------------------------------------------------------------
// parsePgnGame
// --------------------------------------------------------------------------

test('parsePgnGame extrae jugadas, resultado y metadatos', () => {
  const parsed = parsePgnGame(SIMPLE_PGN);

  assert.equal(parsed.moves.length, 6);
  assert.equal(parsed.result, '1-0');
  assert.equal(parsed.whiteName, 'alice');
  assert.equal(parsed.blackName, 'bob');
  assert.equal(parsed.whiteRating, 1234);
  assert.equal(parsed.blackRating, 1180);
  assert.equal(parsed.opening, 'Ruy Lopez (Spanish opening)');
  assert.equal(parsed.eco, 'C60');
  assert.equal(parsed.playedAt, '2024-03-11 18:22:01');
});

test('parsePgnGame deduce la terminación de la partida en curso, no del texto libre', () => {
  // La partida termina en mate, así que manda eso aunque la cabecera diga otra cosa.
  const mate = SIMPLE_PGN
    .replace('[Termination "alice won by resignation"]', '[Termination "alice won"]')
    .replace('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0', '1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0');
  const parsed = parsePgnGame(mate);
  assert.equal(parsed.termination, 'checkmate');
});

test('parsePgnGame usa el texto de Termination cuando la partida no acabó en mate/tablas', () => {
  const parsed = parsePgnGame(SIMPLE_PGN);
  assert.equal(parsed.termination, 'resignation');
});

test('parsePgnGame rechaza partidas que no empiezan en la posición inicial', () => {
  const withFen = SIMPLE_PGN.replace(
    '[Termination "alice won by resignation"]',
    '[Termination "alice won by resignation"]\n[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/8/4K3 w - - 0 1"]',
  );
  assert.throws(() => parsePgnGame(withFen), /posición inicial/);
});

test('parsePgnGame SÍ importa una partida con SetUp/FEN si el FEN es la posición inicial', () => {
  // Caso real: algunas partidas de Chess.com traen `SetUp "1"` y un FEN que es
  // exactamente la posición inicial (visto en una partida real al probar la
  // importación). Rechazarla de plano sería un falso positivo.
  const standardFen = SIMPLE_PGN.replace(
    '[Termination "alice won by resignation"]',
    '[Termination "alice won by resignation"]\n[SetUp "1"]'
      + '\n[FEN "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"]',
  );
  const parsed = parsePgnGame(standardFen);
  assert.equal(parsed.moves.length, 6);
});

test('parsePgnGame rechaza variantes distintas del ajedrez estándar', () => {
  const chess960 = SIMPLE_PGN.replace(
    '[Termination "alice won by resignation"]',
    '[Termination "alice won by resignation"]\n[Variant "Chess960"]',
  );
  assert.throws(() => parsePgnGame(chess960), /[Vv]ariante/);
});

test('parsePgnGame rechaza un PGN vacío de jugadas', () => {
  const noMoves = SIMPLE_PGN.replace('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0', '*');
  assert.throws(() => parsePgnGame(noMoves), /jugadas/);
});

test('parsePgnGame usa la cabecera Link como identificador cuando existe', () => {
  const withLink = SIMPLE_PGN.replace(
    '[Termination "alice won by resignation"]',
    '[Termination "alice won by resignation"]\n[Link "https://www.chess.com/game/live/123456"]',
  );
  const parsed = parsePgnGame(withLink);
  assert.equal(parsed.externalId, 'https://www.chess.com/game/live/123456');
});

test('parsePgnGame genera el mismo identificador para el mismo PGN sin Link', () => {
  const a = parsePgnGame(SIMPLE_PGN);
  const b = parsePgnGame(SIMPLE_PGN);
  assert.equal(a.externalId, b.externalId);
  assert.match(a.externalId, /^pgn:/);

  const different = parsePgnGame(SIMPLE_PGN.replace('bob', 'carol'));
  assert.notEqual(a.externalId, different.externalId);
});

// --------------------------------------------------------------------------
// Utilidades sueltas de pgn.js
// --------------------------------------------------------------------------

test('colorOfPlayer identifica el color por nombre, sin distinguir mayúsculas', () => {
  const game = { whiteName: 'Alice', blackName: 'Bob' };
  assert.equal(colorOfPlayer(game, 'alice'), 'white');
  assert.equal(colorOfPlayer(game, 'BOB'), 'black');
  assert.equal(colorOfPlayer(game, 'carol'), null);
  assert.equal(colorOfPlayer(game, undefined), null);
});

test('pgnPlayedAt combina fecha y hora UTC en formato SQLite', () => {
  assert.equal(pgnPlayedAt({ UTCDate: '2024.03.11', UTCTime: '18:22:01' }), '2024-03-11 18:22:01');
  assert.equal(pgnPlayedAt({ Date: '2024.03.11' }), '2024-03-11 00:00:00');
});

test('pgnPlayedAt devuelve null cuando la fecha no se conoce', () => {
  assert.equal(pgnPlayedAt({ Date: '????.??.??' }), null);
  assert.equal(pgnPlayedAt({}), null);
});

test('terminationFromText reconoce los motivos más comunes en español e inglés', () => {
  assert.equal(terminationFromText('alice won by resignation'), 'resignation');
  assert.equal(terminationFromText('bob ganó por abandono'), 'resignation');
  assert.equal(terminationFromText('Game drawn by agreement'), 'agreed');
  assert.equal(terminationFromText(''), null);
  assert.equal(terminationFromText(null), null);
});

// --------------------------------------------------------------------------
// parsePgnFile
// --------------------------------------------------------------------------

test('parsePgnFile importa varias partidas y no descarta el archivo si una falla', () => {
  // Misma cabecera, pero con una jugada ilegal: rompe solo a esta partida.
  const broken = SIMPLE_PGN
    .replace('[White "alice"]', '[White "carol"]')
    .replace('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0', '1. e4 e5 2. Zz9 a6 1-0');

  const { games, failed } = parsePgnFile(`${SIMPLE_PGN}\n\n${broken}`);
  assert.equal(games.length, 1);
  assert.equal(games[0].whiteName, 'alice');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].index, 1);
});

test('parsePgnFile detecta el color del jugador por nombre cuando se indica', () => {
  const { games } = parsePgnFile(SIMPLE_PGN, { playerName: 'bob' });
  assert.equal(games[0].playerColor, 'black');
});

test('parsePgnFile usa el color por defecto si el nombre no aparece en la partida', () => {
  const { games } = parsePgnFile(SIMPLE_PGN, { playerName: 'nadie', playerColor: 'black' });
  assert.equal(games[0].playerColor, 'black');
});

// --------------------------------------------------------------------------
// Persistencia (src/db.js)
// --------------------------------------------------------------------------

test('insertImportedGame guarda la partida y sus jugadas, y getGameByExternalId la encuentra', () => {
  const parsed = parsePgnGame(SIMPLE_PGN);
  const id = db.insertImportedGame({
    game: { ...parsed, source: 'pgn', playerColor: 'white', timeClass: null },
    moves: parsed.moves,
  });

  const game = db.getGame(id);
  assert.equal(game.source, 'pgn');
  assert.equal(game.white_name, 'alice');
  assert.equal(game.black_name, 'bob');
  assert.equal(game.result, '1-0');
  assert.equal(game.engine_level, 0);
  assert.equal(game.played_at, '2024-03-11 18:22:01');

  const moves = db.getMoves(id);
  assert.equal(moves.length, 6);
  assert.equal(moves[0].san, 'e4');

  const found = db.getGameByExternalId(parsed.externalId);
  assert.equal(found.id, id);
});

test('el índice único sobre external_id impide duplicar la misma partida importada', () => {
  const parsed = parsePgnGame(SIMPLE_PGN.replace('bob', 'dave'));
  const game = { ...parsed, source: 'pgn', playerColor: 'white', timeClass: null };

  db.insertImportedGame({ game, moves: parsed.moves });
  assert.throws(() => db.insertImportedGame({ game, moves: parsed.moves }));
});

// --------------------------------------------------------------------------
// Chess.com: mapeo puro (sin red)
// --------------------------------------------------------------------------

function rawGame(overrides = {}) {
  return {
    url: 'https://www.chess.com/game/live/1',
    time_control: '180',
    time_class: 'blitz',
    rated: true,
    rules: 'chess',
    initial_setup: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    end_time: 1710000000,
    pgn: SIMPLE_PGN,
    white: { username: 'alice', rating: 1500, result: 'win' },
    black: { username: 'bob', rating: 1400, result: 'resigned' },
    ...overrides,
  };
}

test('normalizeUsername limpia la @ y rechaza nombres imposibles', () => {
  assert.equal(normalizeUsername('@Hikaru'), 'hikaru');
  assert.throws(() => normalizeUsername('a'), ChessComError);
  assert.throws(() => normalizeUsername('nombre con espacios'), ChessComError);
});

test('normalizeMonth exige el formato AAAA-MM', () => {
  assert.equal(normalizeMonth('2024-03'), '2024-03');
  assert.throws(() => normalizeMonth('2024-3'), ChessComError);
  assert.throws(() => normalizeMonth('marzo'), ChessComError);
});

test('resultOf lee el ganador de los códigos de cada jugador', () => {
  assert.equal(resultOf(rawGame()), '1-0');
  assert.equal(resultOf(rawGame({ white: { result: 'resigned' }, black: { result: 'win' } })), '0-1');
  assert.equal(resultOf(rawGame({ white: { result: 'agreed' }, black: { result: 'agreed' } })), '1/2-1/2');
  assert.equal(resultOf(rawGame({ white: { result: 'timeout' }, black: { result: 'win' } })), '0-1');
});

test('terminationOf toma el código del que NO ganó', () => {
  assert.equal(terminationOf(rawGame()), 'resignation');
  assert.equal(terminationOf(rawGame({ white: { result: 'timeout' }, black: { result: 'win' } })), 'timeout');
  assert.equal(terminationOf(rawGame({ white: { result: 'stalemate' }, black: { result: 'stalemate' } })), 'stalemate');
});

test('playedAtOf convierte el timestamp a formato SQLite en UTC', () => {
  assert.equal(playedAtOf({ end_time: 1710000000 }), '2024-03-09 16:00:00');
  assert.equal(playedAtOf({}), null);
});

test('unsupportedReason marca variantes y posiciones no estándar', () => {
  assert.equal(unsupportedReason(rawGame()), null);
  assert.match(unsupportedReason(rawGame({ rules: 'chess960' })), /[Vv]ariante/);
  assert.match(unsupportedReason(rawGame({ initial_setup: '8/8/8/8/8/8/8/8 w - - 0 1' })), /posición/);
  assert.match(unsupportedReason(rawGame({ pgn: undefined })), /PGN/);
});

test('describeGame resuelve el resultado visto desde el usuario consultado', () => {
  const described = describeGame(rawGame(), 'alice');
  assert.equal(described.playerColor, 'white');
  assert.equal(described.outcome, 'win');

  const fromBlack = describeGame(rawGame(), 'bob');
  assert.equal(fromBlack.playerColor, 'black');
  assert.equal(fromBlack.outcome, 'loss');

  const draw = describeGame(rawGame({ white: { username: 'alice', result: 'agreed' }, black: { username: 'bob', result: 'agreed' } }), 'alice');
  assert.equal(draw.outcome, 'draw');
});

test('parseGameLink reconoce enlaces de partida en vivo y por correspondencia', () => {
  assert.deepEqual(
    parseGameLink('https://www.chess.com/game/live/184180166860'),
    { type: 'live', id: '184180166860', url: 'https://www.chess.com/game/live/184180166860' },
  );
  // También si viene pegado con basura alrededor (por ejemplo, con ruta de análisis).
  assert.deepEqual(
    parseGameLink('chess.com/game/daily/999/analysis'),
    { type: 'daily', id: '999', url: 'https://www.chess.com/game/daily/999' },
  );
});

test('parseGameLink devuelve null para lo que no es un enlace de partida', () => {
  assert.equal(parseGameLink('kumpel01'), null);
  assert.equal(parseGameLink('https://www.chess.com/member/kumpel01'), null);
  assert.equal(parseGameLink(''), null);
  assert.equal(parseGameLink(undefined), null);
});
