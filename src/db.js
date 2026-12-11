/**
 * Acceso a SQLite. Aplica `sql.sql` al arrancar y expone las consultas como
 * funciones con nombre, para que el resto del código no escriba SQL suelto.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCHEMA_PATH = path.join(ROOT, 'sql.sql');
const DB_PATH = process.env.CHESS_DB ?? path.join(ROOT, 'data', 'chess.db');

let db;

/**
 * Columnas añadidas a las tablas después de la primera versión del esquema.
 *
 * `CREATE TABLE IF NOT EXISTS` no toca una tabla que ya existe, así que una
 * base creada antes de un cambio de esquema se quedaría sin las columnas
 * nuevas (y, en el caso de `games`, `sql.sql` fallaría al crear el índice
 * único sobre `external_id`). Por eso se añaden antes de aplicar el esquema.
 * Deben coincidir con lo que declara `sql.sql`.
 */
const MIGRATIONS = {
  games: [
    ['source', "TEXT NOT NULL DEFAULT 'local'"],
    ['external_id', 'TEXT'],
    ['white_name', 'TEXT'],
    ['black_name', 'TEXT'],
    ['white_rating', 'INTEGER'],
    ['black_rating', 'INTEGER'],
    ['time_control', 'TEXT'],
    ['time_class', 'TEXT'],
    ['played_at', 'TEXT'],
    ['manual_mode', 'INTEGER NOT NULL DEFAULT 0'],
    ['redo_json', 'TEXT'],
  ],
  move_analysis: [
    ['explanation', 'TEXT'],
  ],
};

function migrate(database) {
  for (const [table, columnsToAdd] of Object.entries(MIGRATIONS)) {
    const exists = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) continue; // tabla nueva: `sql.sql` ya la crea con todo

    const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, definition] of columnsToAdd) {
      if (!columns.has(name)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

function open(database) {
  migrate(database);
  database.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  return database;
}

export function getDb() {
  if (db) return db;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = open(new Database(DB_PATH));
  return db;
}

/** Base en memoria para los tests, con el mismo esquema. */
export function createMemoryDb() {
  return open(new Database(':memory:'));
}

// --------------------------------------------------------------------------
// Partidas
// --------------------------------------------------------------------------

export function createGame({ playerColor, engineLevel, fen, manualMode = false }) {
  const info = getDb()
    .prepare(
      `INSERT INTO games (player_color, engine_level, final_fen, manual_mode)
       VALUES (?, ?, ?, ?)`,
    )
    .run(playerColor, engineLevel, fen, manualMode ? 1 : 0);
  return getGame(info.lastInsertRowid);
}

export function getGame(id) {
  return getDb().prepare('SELECT * FROM games WHERE id = ?').get(id);
}

export function listGames({ limit = 50 } = {}) {
  return getDb()
    .prepare(
      `SELECT g.*,
              (SELECT COUNT(*) FROM moves m WHERE m.game_id = g.id)   AS move_count,
              (SELECT COUNT(*) FROM reviews r WHERE r.game_id = g.id) AS has_review
         FROM games g
        ORDER BY g.created_at DESC, g.id DESC
        LIMIT ?`,
    )
    .all(limit);
}

export function updateGameState({ id, pgn, fen }) {
  getDb().prepare('UPDATE games SET pgn = ?, final_fen = ? WHERE id = ?').run(pgn, fen, id);
}

export function finishGame({ id, result, termination, pgn, fen, eco, opening }) {
  getDb()
    .prepare(
      `UPDATE games
          SET result = ?, termination = ?, pgn = ?, final_fen = ?,
              eco = ?, opening = ?, finished_at = datetime('now')
        WHERE id = ?`,
    )
    .run(result, termination, pgn, fen, eco ?? null, opening ?? null, id);
}

export function setPlayerColor(id, color) {
  getDb().prepare('UPDATE games SET player_color = ? WHERE id = ?').run(color, id);
}

export function setManualMode(id, enabled) {
  getDb().prepare('UPDATE games SET manual_mode = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

export function setGameOpening({ id, eco, opening }) {
  getDb().prepare('UPDATE games SET eco = ?, opening = ? WHERE id = ?').run(eco ?? null, opening ?? null, id);
}

export function deleteGame(id) {
  getDb().prepare('DELETE FROM games WHERE id = ?').run(id);
}

// --------------------------------------------------------------------------
// Partidas importadas
// --------------------------------------------------------------------------

export function getGameByExternalId(externalId) {
  return getDb().prepare('SELECT * FROM games WHERE external_id = ?').get(externalId);
}

/**
 * Inserta una partida ya terminada con todas sus jugadas, en una transacción.
 *
 * `created_at` toma la fecha en que se jugó (no la de importación) para que el
 * historial quede en orden cronológico real.
 *
 * @param {object}   game   partida importable (ver src/import/pgn.js)
 * @param {object[]} moves  filas de `moves` sin `game_id`
 * @returns {number} id de la partida creada
 */
export function insertImportedGame({ game, moves }) {
  const database = getDb();

  const insertGame = database.prepare(
    `INSERT INTO games
       (created_at, finished_at, played_at, player_color, engine_level, result, termination,
        pgn, final_fen, eco, opening, source, external_id,
        white_name, black_name, white_rating, black_rating, time_control, time_class)
     VALUES
       (COALESCE(@playedAt, datetime('now')), @playedAt, @playedAt, @playerColor, 0, @result, @termination,
        @pgn, @finalFen, @eco, @opening, @source, @externalId,
        @whiteName, @blackName, @whiteRating, @blackRating, @timeControl, @timeClass)`,
  );

  const insertMove = database.prepare(
    `INSERT INTO moves (game_id, ply, san, uci, color, fen_before, fen_after)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = database.transaction(() => {
    const info = insertGame.run({
      playedAt: game.playedAt ?? null,
      playerColor: game.playerColor,
      result: game.result ?? null,
      termination: game.termination ?? null,
      pgn: game.pgn,
      finalFen: game.finalFen,
      eco: game.eco ?? null,
      opening: game.opening ?? null,
      source: game.source,
      externalId: game.externalId ?? null,
      whiteName: game.whiteName ?? null,
      blackName: game.blackName ?? null,
      whiteRating: game.whiteRating ?? null,
      blackRating: game.blackRating ?? null,
      timeControl: game.timeControl ?? null,
      timeClass: game.timeClass ?? null,
    });

    const gameId = Number(info.lastInsertRowid);
    for (const move of moves) {
      insertMove.run(gameId, move.ply, move.san, move.uci, move.color, move.fen_before, move.fen_after);
    }
    return gameId;
  });

  return tx();
}

// --------------------------------------------------------------------------
// Jugadas
// --------------------------------------------------------------------------

export function addMove({ gameId, ply, san, uci, color, fenBefore, fenAfter }) {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO moves (game_id, ply, san, uci, color, fen_before, fen_after)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(gameId, ply, san, uci, color, fenBefore, fenAfter);
}

/**
 * Deshace jugadas: borra las posteriores a `keepPlies` y deja la partida en
 * curso (sin resultado) con el PGN y la posición nuevos. La revisión, si la
 * había, ya no corresponde a la partida y se borra. Todo en una transacción.
 */
/** Pila de grupos de jugadas deshechas (cada grupo, una lista de SAN). */
export function getRedo(game) {
  try {
    const stack = JSON.parse(game?.redo_json ?? '[]');
    return Array.isArray(stack) ? stack : [];
  } catch {
    return [];
  }
}

export function setRedo(gameId, stack = []) {
  getDb().prepare('UPDATE games SET redo_json = ? WHERE id = ?')
    .run(stack.length ? JSON.stringify(stack) : null, gameId);
}

export function undoMoves({ gameId, keepPlies, pgn, fen, redo = [] }) {
  const database = getDb();
  database.transaction(() => {
    database.prepare('DELETE FROM moves WHERE game_id = ? AND ply > ?').run(gameId, keepPlies);
    database.prepare('DELETE FROM move_analysis WHERE game_id = ?').run(gameId);
    database.prepare('DELETE FROM reviews WHERE game_id = ?').run(gameId);
    database
      .prepare(
        `UPDATE games
            SET result = NULL, termination = NULL, finished_at = NULL, pgn = ?, final_fen = ?,
                redo_json = ?
          WHERE id = ?`,
      )
      .run(pgn, fen, redo.length ? JSON.stringify(redo) : null, gameId);
  })();
}

export function getMoves(gameId) {
  return getDb().prepare('SELECT * FROM moves WHERE game_id = ? ORDER BY ply').all(gameId);
}

// --------------------------------------------------------------------------
// Revisión
// --------------------------------------------------------------------------

export function getReview(gameId) {
  const review = getDb().prepare('SELECT * FROM reviews WHERE game_id = ?').get(gameId);
  if (!review) return null;

  const moves = getDb()
    .prepare('SELECT * FROM move_analysis WHERE game_id = ? ORDER BY ply')
    .all(gameId);

  return { ...review, summary: JSON.parse(review.summary_json), moves };
}

/** Guarda review + análisis por jugada en una sola transacción. */
export function saveReview({ gameId, depth, engineName, accuracy, summary, moves }) {
  const database = getDb();

  const insertReview = database.prepare(
    `INSERT OR REPLACE INTO reviews
       (game_id, depth, engine_name, white_accuracy, black_accuracy,
        white_rating_est, black_rating_est, summary_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  );

  const clearMoves = database.prepare('DELETE FROM move_analysis WHERE game_id = ?');

  const insertMove = database.prepare(
    `INSERT INTO move_analysis
       (game_id, ply, eval_before_cp, eval_before_mate, eval_after_cp, eval_after_mate,
        win_before, win_after, best_move_uci, best_move_san, best_pv, second_best_san,
        classification, accuracy, explanation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = database.transaction(() => {
    insertReview.run(
      gameId, depth, engineName ?? null,
      accuracy.white, accuracy.black,
      accuracy.whiteRating ?? null, accuracy.blackRating ?? null,
      JSON.stringify(summary),
    );
    clearMoves.run(gameId);
    for (const m of moves) {
      insertMove.run(
        gameId, m.ply,
        m.evalBefore.cp ?? null, m.evalBefore.mate ?? null,
        m.evalAfter.cp ?? null, m.evalAfter.mate ?? null,
        m.winBefore, m.winAfter,
        m.bestMoveUci ?? null, m.bestMoveSan ?? null,
        m.bestPv ?? null, m.secondBestSan ?? null,
        m.classification, m.accuracy, m.explanation ?? null,
      );
    }
  });

  tx();
}
