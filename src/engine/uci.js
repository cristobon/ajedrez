/**
 * Envoltorio con promesas sobre Stockfish, hablando UCI por stdin/stdout.
 *
 * Stockfish aquí es WASM mono-hilo: mientras busca, bloquea por completo el
 * hilo donde corre. Por eso cada motor vive en su PROPIO PROCESO hijo:
 *
 *   - el event loop de Express nunca se bloquea, por larga que sea la búsqueda;
 *   - varios motores analizan en paralelo de verdad, repartidos entre núcleos;
 *   - un motor colgado se puede matar sin arrastrar al servidor.
 *
 * (Se intentó antes con `worker_threads`, pero el glue de `stockfish` detecta
 * el entorno con `isMainThread` y dentro de un worker exporta un objeto en vez
 * de la factoría, así que no llega a inicializarse. Como proceso hijo expone
 * justamente el protocolo UCI estándar, que es la vía más probada.)
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// El nombre del build lleva la versión dentro, así que se lee del package.json
// en vez de codificarla a mano.
const { buildVersion } = require('stockfish/package.json');

// `single` (sin "lite"): la red NNUE COMPLETA, mono-hilo. El paquete también
// trae `lite-single` (~7 MB, pensada para cargar rápido en un navegador o
// móvil), pero aquí se corre en un servidor local, no en una pestaña con
// memoria limitada, así que no hay motivo para conformarse con la red
// recortada. Es la misma red que usan los binarios oficiales de Stockfish (y,
// por lo que documenta Chess.com, la que corre en su propio servidor de
// análisis): evalúa mejor, a cambio de arrancar más despacio (~0.5 s en vez de
// ~0.15 s) y de un hueco de memoria bastante mayor por proceso (~450 MB frente
// a ~180 MB, medido). Con el tope de 4 motores en paralelo (`pool.js`) son unos
// 1,8 GB en el peor caso, asumible en cualquier máquina de desarrollo.
// Empaquetado con Electron, el motor se deja fuera del .asar (`asarUnpack`):
// el glue de Stockfish lee el .wasm del disco y un proceso aparte no debe
// depender del sistema de archivos virtual de Electron.
const ENGINE_PATH = require
  .resolve(`stockfish/bin/stockfish-${buildVersion}-single.js`)
  .replace(`app.asar${require('node:path').sep}`, `app.asar.unpacked${require('node:path').sep}`);

/**
 * Parsea una línea `info ... score ... pv ...` del motor.
 * Devuelve null si la línea no aporta una evaluación utilizable.
 */
export function parseInfo(line) {
  if (!line.startsWith('info ')) return null;
  // `info string ...` es diagnóstico y `currmove` es progreso de la búsqueda,
  // no evaluaciones.
  if (line.startsWith('info string') || line.includes(' currmove ')) return null;

  const t = line.split(/\s+/);
  const out = { depth: 0, multipv: 1, pv: [] };

  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': out.depth = Number(t[++i]); break;
      case 'seldepth': out.seldepth = Number(t[++i]); break;
      case 'multipv': out.multipv = Number(t[++i]); break;
      case 'nodes': out.nodes = Number(t[++i]); break;
      case 'time': out.time = Number(t[++i]); break;
      case 'score':
        if (t[i + 1] === 'cp') { out.score = { type: 'cp', value: Number(t[i + 2]) }; i += 2; }
        else if (t[i + 1] === 'mate') { out.score = { type: 'mate', value: Number(t[i + 2]) }; i += 2; }
        break;
      // Un score acotado es provisional (fail-high/fail-low de la ventana de
      // aspiración); tomarlo como evaluación final daría cifras erróneas.
      case 'upperbound': case 'lowerbound': out.bound = t[i]; break;
      case 'pv': out.pv = t.slice(i + 1); i = t.length; break;
      default: break;
    }
  }

  return out.score ? out : null;
}

export class Engine {
  #proc;
  #listeners = new Set();
  #buffer = '';
  #busy = false;
  #dead = false;

  constructor(proc) {
    this.#proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.#onData(chunk));
    proc.on('exit', () => { this.#dead = true; });
  }

  #onData(chunk) {
    this.#buffer += chunk;
    const lines = this.#buffer.split('\n');
    this.#buffer = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      for (const fn of [...this.#listeners]) fn(line);
    }
  }

  static async create() {
    // Dentro de la app de escritorio `process.execPath` es el binario de
    // Electron; con ELECTRON_RUN_AS_NODE se comporta como un `node` normal.
    // En Node puro la variable no tiene ningún efecto.
    const proc = spawn(process.execPath, [ENGINE_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
    });
    proc.unref();

    const engine = new Engine(proc);
    await engine.#handshake();
    return engine;
  }

  get busy() { return this.#busy; }
  get dead() { return this.#dead; }

  send(cmd) {
    if (this.#dead) throw new Error('El proceso del motor ya terminó');
    // El glue encola los comandos que llegan antes de que el WASM acabe de
    // cargar, así que no hace falta esperar para escribir.
    this.#proc.stdin.write(cmd + '\n');
  }

  /** Espera a que aparezca una línea que satisfaga `predicate`. */
  #await(predicate, { onLine, timeout = 120_000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Tiempo de espera agotado esperando al motor'));
      }, timeout);

      const listener = (line) => {
        onLine?.(line);
        const result = predicate(line);
        if (result !== undefined && result !== false) {
          cleanup();
          resolve(result);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.#listeners.delete(listener);
      };
      this.#listeners.add(listener);
    });
  }

  async #handshake() {
    // Cargar el WASM lleva ~1 s la primera vez; margen amplio.
    const done = this.#await((l) => (l === 'uciok' ? true : undefined), { timeout: 60_000 });
    this.send('uci');
    await done;
  }

  async ready() {
    const done = this.#await((l) => (l === 'readyok' ? true : undefined), { timeout: 60_000 });
    this.send('isready');
    await done;
  }

  async setOption(name, value) {
    this.send(`setoption name ${name} value ${value}`);
    await this.ready();
  }

  async setOptions(options = {}) {
    for (const [name, value] of Object.entries(options)) {
      await this.setOption(name, value);
    }
  }

  async newGame() {
    this.send('ucinewgame');
    await this.ready();
  }

  /**
   * Busca en una posición y devuelve la mejor jugada con sus líneas principales.
   *
   * @returns {Promise<{bestmove: string|null, ponder: string|null, lines: Array}>}
   *   `lines` va ordenado por multipv (1 = mejor). Cada línea trae
   *   `{ multipv, score: {type,value}, pv: string[], depth }` con el score
   *   RELATIVO AL LADO QUE MUEVE, que es como lo define UCI.
   */
  async go({ fen, depth, movetime, nodes, multipv = 1, timeout } = {}) {
    if (this.#busy) throw new Error('El motor ya está buscando');
    this.#busy = true;

    try {
      await this.setOption('MultiPV', multipv);
      this.send(fen ? `position fen ${fen}` : 'position startpos');

      // Nos quedamos con la línea más profunda vista para cada índice multipv.
      const best = new Map();
      const collect = (line) => {
        const info = parseInfo(line);
        if (!info || info.bound) return;
        const prev = best.get(info.multipv);
        if (!prev || info.depth >= prev.depth) best.set(info.multipv, info);
      };

      const limit = [];
      if (depth != null) limit.push(`depth ${depth}`);
      if (movetime != null) limit.push(`movetime ${movetime}`);
      if (nodes != null) limit.push(`nodes ${nodes}`);
      if (limit.length === 0) limit.push('depth 12');

      // El WASM es bastante más lento que un binario nativo: margen generoso.
      const waitFor = timeout ?? Math.max(60_000, (movetime ?? 0) * 6 + 30_000);

      const done = this.#await(
        (line) => {
          if (!line.startsWith('bestmove')) return undefined;
          const [, bestmove, , ponder] = line.split(/\s+/);
          return { bestmove: bestmove === '(none)' ? null : bestmove, ponder: ponder ?? null };
        },
        { onLine: collect, timeout: waitFor },
      );

      this.send(`go ${limit.join(' ')}`);
      const { bestmove, ponder } = await done;

      const lines = [...best.values()].sort((a, b) => a.multipv - b.multipv);
      return { bestmove, ponder, lines };
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Corta la búsqueda en curso: Stockfish responde enseguida con `bestmove`,
   * así que `go` termina sin esperar a la profundidad pedida. Sin búsqueda en
   * curso no hace nada.
   */
  stop() {
    if (this.#busy && !this.#dead) this.send('stop');
  }

  async destroy() {
    this.#listeners.clear();
    if (this.#dead) return;
    try { this.send('quit'); } catch { /* ya estaba muerto */ }
    // Si no se cierra por las buenas en 2 s, se mata.
    await new Promise((resolve) => {
      const timer = setTimeout(() => { this.#proc.kill('SIGKILL'); resolve(); }, 2000);
      this.#proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

export { ENGINE_PATH };
