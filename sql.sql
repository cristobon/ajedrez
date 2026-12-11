-- Esquema de la base de datos (SQLite).
-- Se aplica al arrancar el servidor; es idempotente, así que se puede ejecutar
-- tantas veces como haga falta sin perder datos.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Partidas
--
-- Una partida puede venir de tres sitios (`source`): jugada aquí contra
-- Stockfish ('local'), traída de la API pública de Chess.com ('chesscom') o
-- importada desde un PGN ('pgn'). Las importadas no tienen rival del motor, así
-- que guardan `engine_level = 0` y rellenan los campos de jugador.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS games (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  finished_at   TEXT,

  player_color  TEXT    NOT NULL CHECK (player_color IN ('white', 'black')),
  engine_level  INTEGER NOT NULL,

  -- '1-0' | '0-1' | '1/2-1/2' | NULL mientras la partida sigue en curso
  result        TEXT    CHECK (result IN ('1-0', '0-1', '1/2-1/2')),
  -- checkmate | resignation | stalemate | threefold | insufficient | fifty_moves
  -- y, en las importadas, timeout | agreed | abandoned | timevsinsufficient
  termination   TEXT,

  pgn           TEXT    NOT NULL DEFAULT '',
  final_fen     TEXT    NOT NULL,
  eco           TEXT,
  opening       TEXT,

  -- Importación. Ojo: estas columnas también están en MIGRATIONS (src/db.js)
  -- para las bases creadas antes de que existieran; hay que tocar los dos sitios.
  source        TEXT    NOT NULL DEFAULT 'local',
  external_id   TEXT,
  white_name    TEXT,
  black_name    TEXT,
  white_rating  INTEGER,
  black_rating  INTEGER,
  time_control  TEXT,
  time_class    TEXT,
  played_at     TEXT,

  -- Modo "rival manual": el jugador mueve las piezas de los dos bandos y el
  -- motor no responde solo. También está en MIGRATIONS (src/db.js).
  manual_mode   INTEGER NOT NULL DEFAULT 0,

  -- Jugadas deshechas que se pueden rehacer (flecha derecha): pila JSON de
  -- grupos de SAN, uno por cada "deshacer". Se vacía con cualquier jugada
  -- nueva. También está en MIGRATIONS (src/db.js).
  redo_json     TEXT
);

CREATE INDEX IF NOT EXISTS idx_games_created ON games (created_at DESC);

-- Una partida importada no se duplica al volver a importarla.
CREATE UNIQUE INDEX IF NOT EXISTS idx_games_external
  ON games (external_id) WHERE external_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Jugadas de cada partida, con la posición antes y después de cada una.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS moves (
  game_id     INTEGER NOT NULL REFERENCES games (id) ON DELETE CASCADE,
  ply         INTEGER NOT NULL,
  san         TEXT    NOT NULL,
  uci         TEXT    NOT NULL,
  color       TEXT    NOT NULL CHECK (color IN ('w', 'b')),
  fen_before  TEXT    NOT NULL,
  fen_after   TEXT    NOT NULL,
  PRIMARY KEY (game_id, ply)
);

-- ---------------------------------------------------------------------------
-- Revisión de una partida (resultado agregado del análisis).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviews (
  game_id           INTEGER PRIMARY KEY REFERENCES games (id) ON DELETE CASCADE,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  depth             INTEGER NOT NULL,
  engine_name       TEXT,

  white_accuracy    REAL    NOT NULL,
  black_accuracy    REAL    NOT NULL,
  white_rating_est  INTEGER,
  black_rating_est  INTEGER,

  -- Conteo por clasificación, momentos clave y apertura, en JSON.
  summary_json      TEXT    NOT NULL
);

-- ---------------------------------------------------------------------------
-- Análisis de cada jugada dentro de una revisión.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS move_analysis (
  game_id         INTEGER NOT NULL REFERENCES games (id) ON DELETE CASCADE,
  ply             INTEGER NOT NULL,

  eval_before_cp    INTEGER,
  eval_before_mate  INTEGER,
  eval_after_cp     INTEGER,
  eval_after_mate   INTEGER,

  -- Probabilidad de victoria (0-100) desde la perspectiva del que mueve.
  win_before      REAL    NOT NULL,
  win_after       REAL    NOT NULL,

  best_move_uci   TEXT,
  best_move_san   TEXT,
  best_pv         TEXT,
  second_best_san TEXT,

  classification  TEXT    NOT NULL,
  accuracy        REAL    NOT NULL,
  -- Motivo concreto de por qué `best_move_san` era mejor (mate, pieza que se
  -- gana o se pierde limpiamente), o NULL si la diferencia es posicional y no
  -- hay un hecho verificable con el que explicarla. Ver src/review/explain.js.
  -- Esta columna también está en MIGRATIONS (src/db.js) para las bases
  -- creadas antes de que existiera; hay que tocar los dos sitios.
  explanation     TEXT,

  PRIMARY KEY (game_id, ply)
);
