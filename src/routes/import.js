/**
 * Rutas de importación de partidas.
 *
 * Dos vías, las dos acaban en el mismo sitio (una fila en `games` con sus
 * jugadas, lista para revisar):
 *
 *   - Chess.com: se lee el perfil público con la API de https://api.chess.com/pub.
 *     No pide credenciales, así que aquí no se guarda ninguna.
 *   - PGN: texto pegado o archivo subido, de Chess.com, Lichess o cualquier otro.
 */
import { Router } from 'express';

import * as db from '../db.js';
import * as chesscom from '../import/chesscom.js';
import { parsePgnFile } from '../import/pgn.js';

export const router = Router();

/** Cuántas partidas de un mes se mandan al navegador de una vez. */
const MAX_LISTED = 500;
/** Tope por importación, para no bloquear el proceso con un archivo enorme. */
const MAX_PER_IMPORT = 200;

/**
 * Inserta partidas ya analizadas, saltándose las que ya estaban.
 * @returns {{imported: object[], duplicates: object[], failed: object[]}}
 */
function insertAll(games) {
  const imported = [];
  const duplicates = [];

  for (const game of games) {
    const existing = game.externalId ? db.getGameByExternalId(game.externalId) : null;
    if (existing) {
      duplicates.push({ id: existing.id, label: labelOf(game) });
      continue;
    }

    const id = db.insertImportedGame({ game, moves: game.moves });
    imported.push({ id, label: labelOf(game) });
  }

  return { imported, duplicates };
}

function labelOf(game) {
  return `${game.whiteName ?? '?'} vs ${game.blackName ?? '?'}`;
}

/** Marca de las que ya están importadas, para pintarlo en la lista. */
function markImported(games) {
  return games.map((game) => {
    const existing = db.getGameByExternalId(game.id);
    return { ...game, importedId: existing?.id ?? null };
  });
}

// --------------------------------------------------------------------------
// Chess.com
// --------------------------------------------------------------------------

// Debe ir ANTES de `/chesscom/:username`: si no, "resolve" se interpretaría
// como un nombre de usuario (mismo motivo que `/config` en games.js).
router.get('/chesscom/resolve', async (req, res, next) => {
  try {
    const link = chesscom.parseGameLink(req.query.url);
    if (!link) {
      return res.status(400).json({ error: 'Eso no parece un enlace de partida de Chess.com' });
    }

    const location = await chesscom.resolveGameLocation(link);
    if (!location) {
      return res.status(404).json({
        error: 'No se pudo identificar esa partida automáticamente. Prueba a conectar con el usuario de alguno de los dos jugadores.',
      });
    }

    res.json({ ...location, url: link.url });
  } catch (err) {
    next(err);
  }
});

/** Perfil + meses con partidas: lo que se pide al "conectar" la cuenta. */
router.get('/chesscom/:username', async (req, res, next) => {
  try {
    const [profile, months] = await Promise.all([
      chesscom.fetchProfile(req.params.username),
      chesscom.fetchArchives(req.params.username),
    ]);
    res.json({ profile, months });
  } catch (err) {
    next(err);
  }
});

/** Partidas de un mes (solo metadatos; el PGN se queda en el servidor). */
router.get('/chesscom/:username/games', async (req, res, next) => {
  try {
    const username = chesscom.normalizeUsername(req.params.username);
    const month = chesscom.normalizeMonth(req.query.month);

    const raw = await chesscom.fetchMonth(username, month);
    const described = raw
      .map((game) => chesscom.describeGame(game, username))
      .sort((a, b) => String(b.playedAt ?? '').localeCompare(String(a.playedAt ?? '')));

    res.json({
      month,
      total: described.length,
      truncated: described.length > MAX_LISTED,
      games: markImported(described.slice(0, MAX_LISTED)),
    });
  } catch (err) {
    next(err);
  }
});

/** Importa las partidas elegidas de un mes. */
router.post('/chesscom', async (req, res, next) => {
  try {
    const username = chesscom.normalizeUsername(req.body?.username);
    const month = chesscom.normalizeMonth(req.body?.month);

    const wanted = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
    if (wanted.size === 0) return res.status(400).json({ error: 'No has elegido ninguna partida' });
    if (wanted.size > MAX_PER_IMPORT) {
      return res.status(400).json({
        error: `Demasiadas partidas de una vez (máximo ${MAX_PER_IMPORT}). Ve por tandas.`,
      });
    }

    const monthGames = await chesscom.fetchMonth(username, month);
    const selected = monthGames.filter((game) => wanted.has(game.url));

    const games = [];
    const failed = [];
    for (const raw of selected) {
      try {
        games.push(chesscom.toImportableGame(raw, username));
      } catch (err) {
        failed.push({ label: raw.url, reason: err.message });
      }
    }

    const notFound = wanted.size - selected.length;
    if (notFound > 0) {
      failed.push({
        label: `${notFound} partida(s)`,
        reason: 'Ya no están en ese mes; vuelve a cargar la lista',
      });
    }

    res.status(201).json({ ...insertAll(games), failed });
  } catch (err) {
    next(err);
  }
});

// --------------------------------------------------------------------------
// PGN
// --------------------------------------------------------------------------

router.post('/pgn', (req, res, next) => {
  try {
    const text = typeof req.body?.pgn === 'string' ? req.body.pgn : '';
    if (text.trim() === '') return res.status(400).json({ error: 'No has pegado ningún PGN' });

    const { games, failed } = parsePgnFile(text, {
      playerName: req.body?.playerName,
      playerColor: req.body?.playerColor,
    });

    if (games.length === 0 && failed.length > 0) {
      return res.status(400).json({ error: failed[0].reason, failed });
    }
    if (games.length > MAX_PER_IMPORT) {
      return res.status(400).json({
        error: `El archivo trae ${games.length} partidas (máximo ${MAX_PER_IMPORT} por importación).`,
      });
    }

    res.status(201).json({ ...insertAll(games), failed });
  } catch (err) {
    next(err);
  }
});
