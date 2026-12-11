/**
 * Servidor Express.
 *
 * Sirve la interfaz estática y la API. No hay paso de compilación: las tres
 * librerías del cliente se sirven directamente desde node_modules bajo
 * /vendor, porque ambas publican un ESM ya empaquetado y las piezas del
 * tablero van embebidas como data URI dentro del propio CSS.
 */
import express from 'express';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { getDb } from './db.js';
import { getPool, stopPool } from './engine/pool.js';
import { router as gamesRouter } from './routes/games.js';
import { router as reviewRouter } from './routes/review.js';
import { router as importRouter } from './routes/import.js';
import { router as coachRouter } from './routes/coach.js';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

const PORT = Number(process.env.PORT ?? 3000);

const app = express();
// El límite por defecto (100 kB) se queda corto para un archivo PGN con varias
// partidas, que es justo lo que se sube para importar.
app.use(express.json({ limit: '25mb' }));

// --------------------------------------------------------------------------
// Librerías del cliente. Se exponen archivo a archivo en vez de abrir
// node_modules entero.
// --------------------------------------------------------------------------
// Ojo con los subpaths: el `exports` de chessground mapea "./*" a "./dist/*.js",
// así que la ruta correcta es "chessground.min" (sin carpeta ni extensión).
// Ese archivo es el bundle de esbuild, autocontenido y sin imports relativos,
// que es justo lo que permite servirlo al navegador sin empaquetar nada.
const VENDOR = {
  '/vendor/chess.js': require.resolve('chess.js/dist/esm/chess.js'),
  '/vendor/chessground.min.js': require.resolve('@lichess-org/chessground/chessground.min'),
  '/vendor/chessground.base.css': require.resolve('@lichess-org/chessground/assets/chessground.base.css'),
  '/vendor/chessground.brown.css': require.resolve('@lichess-org/chessground/assets/chessground.brown.css'),
  '/vendor/chessground.cburnett.css': require.resolve('@lichess-org/chessground/assets/chessground.cburnett.css'),
};

for (const [url, file] of Object.entries(VENDOR)) {
  app.get(url, (_req, res) => res.sendFile(file));
}

app.use(express.static(PUBLIC_DIR));

// --------------------------------------------------------------------------
// API
// --------------------------------------------------------------------------
app.use('/api/games', gamesRouter);
app.use('/api/games', reviewRouter);
app.use('/api/import', importRouter);
app.use('/api/coach', coachRouter);

app.get('/api/health', async (_req, res) => {
  const pool = await getPool();
  res.json({ ok: true, engine: pool.stats });
});

app.use((err, _req, res, _next) => {
  // Los errores previsibles (usuario que no existe, PGN inválido, Chess.com
  // caído) traen su propio código; el resto son fallos nuestros.
  const status = Number.isInteger(err.status) ? err.status : 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({ error: err.message ?? 'Error interno del servidor' });
});

// --------------------------------------------------------------------------
// Arranque
// --------------------------------------------------------------------------
getDb(); // aplica el esquema antes de aceptar peticiones

/**
 * Arranca el servidor. Resuelve con el puerto real (útil con `port: 0`, que
 * elige uno libre, como hace la app de escritorio).
 */
export function startServer({ port = PORT, host, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    // Sin host explícito, Express escucha en todas las interfaces, así que el
    // celular puede entrar por la IP de la red local (misma wifi).
    const server = app.listen(port, host, () => {
      const actual = server.address().port;
      if (!quiet) {
        console.log(`\n  ♟  Ajedrez con revisión de partida`);
        console.log(`     http://localhost:${actual}`);
        for (const ip of lanAddresses()) console.log(`     http://${ip}:${actual}  (red local)`);
        // El nombre Bonjour (.local) no cambia aunque el router reasigne la IP.
        console.log(`     http://${os.hostname().replace(/\.local$/, '')}.local:${actual}  (red local)`);
        console.log();
      }
      resolve({ server, port: actual });
    });
    server.on('error', reject);

    // Precalentar el pool: arrancar Stockfish cuesta ~150 ms por proceso y así
    // la primera jugada del motor no se hace esperar.
    getPool()
      .then((pool) => !quiet && console.log(`     Motor listo · ${pool.stats.size} proceso(s) de Stockfish\n`))
      .catch((err) => console.error('     No se pudo arrancar el motor:', err.message));
  });
}

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
}

export { stopPool };

// Ejecutado directamente (`npm start`): servidor normal con cierre por señal.
// Importado (app de escritorio): quien lo importa decide cuándo arrancar.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { server } = await startServer();

  async function shutdown(signal) {
    console.log(`\n${signal}: cerrando…`);
    server.close();
    await stopPool();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

export { app };
