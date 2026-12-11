/**
 * Niveles de dificultad del rival.
 *
 * Stockfish ofrece dos mandos distintos para bajar su fuerza, y hay que usar
 * cada uno en su rango (valores comprobados con `uci` en el build lite-single):
 *
 *   - `UCI_Elo` (1320-3190) simula un Elo concreto, pero NO baja de 1320.
 *   - `Skill Level` (0-20) introduce errores deliberados y es lo único que
 *     sirve por debajo de ese suelo. Se combina con poca profundidad.
 *
 * Cada nivel declara su juego de opciones COMPLETO (no solo lo que cambia),
 * porque los motores del pool se reutilizan entre partidas y, si no, la
 * configuración de una partida anterior se filtraría a la siguiente.
 */

/** @type {ReadonlyArray<{level:number,label:string,elo:number,options:Record<string,string|number|boolean>,limit:object}>} */
export const LEVELS = [
  {
    level: 1, label: 'Principiante', elo: 250,
    options: { 'UCI_LimitStrength': false, 'Skill Level': 0 }, limit: { depth: 1 },
  },
  {
    level: 2, label: 'Muy fácil', elo: 500,
    options: { 'UCI_LimitStrength': false, 'Skill Level': 1 }, limit: { depth: 2 },
  },
  {
    level: 3, label: 'Fácil', elo: 800,
    options: { 'UCI_LimitStrength': false, 'Skill Level': 3 }, limit: { depth: 3 },
  },
  {
    level: 4, label: 'Casual', elo: 1100,
    options: { 'UCI_LimitStrength': false, 'Skill Level': 5 }, limit: { depth: 5 },
  },
  {
    level: 5, label: 'Intermedio', elo: 1400,
    options: { 'UCI_LimitStrength': true, 'UCI_Elo': 1400, 'Skill Level': 20 }, limit: { movetime: 200 },
  },
  {
    level: 6, label: 'Avanzado', elo: 1700,
    options: { 'UCI_LimitStrength': true, 'UCI_Elo': 1700, 'Skill Level': 20 }, limit: { movetime: 300 },
  },
  {
    level: 7, label: 'Fuerte', elo: 2000,
    options: { 'UCI_LimitStrength': true, 'UCI_Elo': 2000, 'Skill Level': 20 }, limit: { movetime: 400 },
  },
  {
    level: 8, label: 'Experto', elo: 2400,
    options: { 'UCI_LimitStrength': true, 'UCI_Elo': 2400, 'Skill Level': 20 }, limit: { movetime: 500 },
  },
  {
    level: 9, label: 'Maestro', elo: 2800,
    options: { 'UCI_LimitStrength': true, 'UCI_Elo': 2800, 'Skill Level': 20 }, limit: { movetime: 700 },
  },
  {
    level: 10, label: 'Máximo', elo: 3190,
    options: { 'UCI_LimitStrength': false, 'Skill Level': 20 }, limit: { movetime: 1000 },
  },
];

export const DEFAULT_LEVEL = 4;

export function getLevel(n) {
  const level = LEVELS.find((l) => l.level === Number(n));
  if (!level) throw new Error(`Nivel desconocido: ${n}`);
  return level;
}

/** Opciones de fuerza máxima, sin ninguna limitación artificial. */
export const FULL_STRENGTH = { 'UCI_LimitStrength': false, 'Skill Level': 20 };

/**
 * Deja el motor configurado para jugar a un nivel dado.
 *
 * Se marca el modo en el propio motor para poder saltarse los `setoption`
 * repetidos, que obligan a un ida y vuelta de `isready` cada uno.
 */
export async function applyLevel(engine, n) {
  const level = getLevel(n);
  if (engine.strengthMode !== `level:${n}`) {
    await engine.setOptions(level.options);
    engine.strengthMode = `level:${n}`;
  }
  return level;
}

/**
 * Devuelve el motor a su fuerza máxima.
 *
 * IMPRESCINDIBLE antes de analizar: los motores del pool se comparten entre la
 * partida y la revisión, así que un motor que acaba de hacer de rival en el
 * nivel 3 sigue con `Skill Level 3` puesto. Si no se resetea, el análisis se
 * haría con un motor que juega mal a propósito y propondría "mejores jugadas"
 * absurdas.
 */
export async function setFullStrength(engine) {
  if (engine.strengthMode === 'full') return;
  await engine.setOptions(FULL_STRENGTH);
  engine.strengthMode = 'full';
}
