/**
 * App de escritorio (Electron).
 *
 * Arranca el mismo servidor Express que `npm start`, pero solo en 127.0.0.1 y
 * en un puerto libre, y lo muestra en una ventana propia. La base de datos va
 * a la carpeta de datos del usuario, porque el paquete de la app es de solo
 * lectura (y se reemplaza entero al actualizar).
 */
import { app, BrowserWindow, dialog, shell } from 'electron';
import path from 'node:path';

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow = null;
let stopPool = async () => {};

async function boot() {
  // Debe fijarse ANTES de importar el servidor: db.js lee la ruta al cargarse.
  process.env.CHESS_DB ??= path.join(app.getPath('userData'), 'chess.db');

  const server = await import('../src/server.js');
  stopPool = server.stopPool;
  const { port } = await server.startServer({ port: 0, host: '127.0.0.1', quiet: true });
  const origin = `http://127.0.0.1:${port}`;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#302e2b',
    title: 'Ajedrez',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Los enlaces externos (p. ej. a chess.com) se abren en el navegador.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(origin)) shell.openExternal(url);
    return { action: url.startsWith(origin) ? 'allow' : 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(origin)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
  await mainWindow.loadURL(origin);
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(boot).catch((err) => {
  dialog.showErrorBox('No se pudo iniciar', String(err?.stack ?? err));
  app.quit();
});

app.on('window-all-closed', () => app.quit());

// Cerrar los procesos de Stockfish antes de salir para no dejar huérfanos.
let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  Promise.race([stopPool(), new Promise((r) => setTimeout(r, 2000))])
    .finally(() => app.exit(0));
});
