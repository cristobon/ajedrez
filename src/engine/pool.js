/**
 * Pool de procesos Stockfish con cola FIFO.
 *
 * Arrancar un motor cuesta ~150 ms y cada uno consume su propia tabla hash, así
 * que se crean una vez y se reparten entre peticiones. Analizar una partida
 * entera lanza decenas de búsquedas: repartirlas entre varios procesos es lo
 * que hace que la revisión tarde segundos y no minutos.
 */
import os from 'node:os';
import { Engine } from './uci.js';

// Un motor por núcleo, dejando uno libre para el propio servidor y el SO.
// El techo de 4 evita que la memoria se dispare en máquinas grandes.
// `ENGINE_POOL_SIZE` permite fijarlo (los tests arrancan uno solo).
const DEFAULT_SIZE = Number(process.env.ENGINE_POOL_SIZE)
  || Math.max(1, Math.min(4, os.cpus().length - 1));

export class EnginePool {
  #all = [];
  #idle = [];
  #waiting = [];
  #closed = false;

  constructor({ size = DEFAULT_SIZE, hash = 32 } = {}) {
    this.size = size;
    this.hash = hash;
  }

  async start() {
    const engines = await Promise.all(
      Array.from({ length: this.size }, () => Engine.create()),
    );
    for (const engine of engines) {
      await engine.setOption('Hash', this.hash);
      this.#all.push(engine);
      this.#idle.push(engine);
    }
    return this;
  }

  get stats() {
    return { size: this.#all.length, idle: this.#idle.length, waiting: this.#waiting.length };
  }

  #acquire(priority) {
    if (this.#closed) return Promise.reject(new Error('El pool de motores está cerrado'));
    const idle = this.#idle.pop();
    if (idle) return Promise.resolve(idle);
    // Alta prioridad (la jugada del rival) se cuela delante de los análisis en
    // cola: una pista nunca debe hacer esperar a la partida.
    return new Promise((resolve) => {
      if (priority === 'high') this.#waiting.unshift(resolve);
      else this.#waiting.push(resolve);
    });
  }

  #release(engine) {
    const next = this.#waiting.shift();
    if (next) next(engine);
    else this.#idle.push(engine);
  }

  /**
   * Toma un motor del pool, ejecuta `fn` con él y lo devuelve pase lo que pase.
   * Si `fn` falla, el motor se recicla igualmente para no desangrar el pool.
   */
  async withEngine(fn, { priority = 'normal' } = {}) {
    const engine = await this.#acquire(priority);
    try {
      return await fn(engine);
    } finally {
      this.#release(engine);
    }
  }

  /** Ejecuta `fn` sobre cada elemento repartiendo el trabajo entre los motores. */
  async map(items, fn) {
    const results = new Array(items.length);
    let next = 0;

    const run = async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await this.withEngine((engine) => fn(items[i], i, engine));
      }
    };

    await Promise.all(Array.from({ length: Math.min(this.size, items.length) }, run));
    return results;
  }

  async stop() {
    this.#closed = true;
    await Promise.all(this.#all.map((e) => e.destroy()));
    this.#all = [];
    this.#idle = [];
  }
}

let shared = null;

/** Pool compartido por todo el servidor (se arranca una sola vez). */
export async function getPool() {
  if (!shared) shared = await new EnginePool().start();
  return shared;
}

export async function stopPool() {
  if (shared) {
    await shared.stop();
    shared = null;
  }
}
