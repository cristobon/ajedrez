/**
 * Estado del entrenador en el cliente, sin DOM ni red: se le inyecta cómo pedir
 * la valoración de una jugada y avisa de cada cambio. Así se puede probar en
 * Node (ver test/coach-state.test.js).
 *
 * Cada valoración pertenece a UNA jugada concreta, identificada por la
 * posición previa y la jugada (`moveKey`), no por su número: deshacer y volver
 * a jugar lo mismo reutiliza el resultado, y una jugada distinta en el mismo
 * número nunca hereda el de otra.
 *
 * Reglas de visualización:
 *   - Se muestra la valoración de la ÚLTIMA jugada propia del historial, salvo
 *     que el usuario haya elegido otra en la lista de jugadas.
 *   - Una respuesta que llega tarde (de una jugada que ya no es la última) se
 *     guarda para el resumen, pero no se anuncia ni se muestra.
 *   - Lo deshecho se cancela; si se rehace, se vuelve a pedir (o sale de caché).
 */

/** Clasificaciones "malas": las que muestran alternativa y activan el entrenador. */
export const BAD_CLASSIFICATIONS = Object.freeze(['inaccuracy', 'mistake', 'miss', 'blunder']);

export function isBad(classification) {
  return BAD_CLASSIFICATIONS.includes(classification);
}

/** Identificador estable de una jugada: posición previa + jugada en UCI. */
export function moveKey({ fenBefore, uci }) {
  return `${fenBefore}|${uci}`;
}

/**
 * Registros de cada jugada del historial, reproduciéndolo desde el inicio.
 * `Chess` se inyecta: el navegador lo importa de /vendor y los tests de npm.
 *
 * @param {string[]} sans
 * @returns {{ply, san, uci, color, fenBefore, movesBefore: string[], key}[]}
 */
export function historyRecords(sans, Chess) {
  const chess = new Chess();
  const out = [];
  for (let i = 0; i < sans.length; i++) {
    const fenBefore = chess.fen();
    let move;
    try {
      move = chess.move(sans[i]);
    } catch {
      break; // historial que no casa: se corta aquí en vez de inventar
    }
    const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
    out.push({
      ply: i + 1,
      san: move.san,
      uci,
      color: move.color,
      fenBefore,
      movesBefore: sans.slice(0, i),
      key: moveKey({ fenBefore, uci }),
    });
  }
  return out;
}

/**
 * Etiquetas numeradas de cada jugada de una línea UCI ("4.Ng5", "4...d5"),
 * para el tablero de exploración. Se corta en la primera jugada ilegal.
 */
export function lineSans(fen, ucis, Chess) {
  const chess = new Chess(fen);
  const out = [];
  for (const uci of ucis) {
    const number = chess.moveNumber();
    const turn = chess.turn();
    let move;
    try {
      move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      break;
    }
    out.push(turn === 'w' ? `${number}.${move.san}` : `${number}...${move.san}`);
  }
  return out;
}

/** "12." o "12..." delante de una jugada, según el bando. */
export function moveLabel({ ply, san }) {
  const n = Math.ceil(ply / 2);
  return ply % 2 === 1 ? `${n}.${san}` : `${n}...${san}`;
}

/**
 * @param {object} deps
 * @param {(req: {moves: string[], uci: string, signal: AbortSignal}) => Promise<object>} deps.evaluate
 * @param {(state: object) => void} [deps.onChange]
 * @param {(key: string, result: object) => void} [deps.onResult]
 *   UNA vez por jugada, solo si al llegar sigue siendo la última (para el sonido)
 * @param {number} [deps.maxConcurrent] peticiones a la vez, para no acaparar
 *   los motores que también juegan de rival
 */
export function createCoachController({ evaluate, onChange, onResult, maxConcurrent = 2 }) {
  /** @type {Map<string, {status: string, result: object|null, error: string|null, controller: AbortController|null, record: object}>} */
  const entries = new Map();
  let tracked = [];
  let pinned = null;
  const dismissed = new Set();
  const announced = new Set();
  const queue = [];
  let running = 0;

  const idleWaiters = [];
  const changed = () => {
    onChange?.(api);
    notifyIdle();
  };
  const latestKey = () => tracked.at(-1)?.key ?? null;
  const isTracked = (key) => tracked.some((r) => r.key === key);

  function pump() {
    while (running < maxConcurrent && queue.length) {
      const key = queue.shift();
      const entry = entries.get(key);
      if (!entry || entry.status !== 'queued') continue;
      run(key, entry);
    }
  }

  async function run(key, entry) {
    running++;
    entry.status = 'loading';
    entry.controller = new AbortController();
    const { signal } = entry.controller;
    changed();
    try {
      const result = await evaluate({ moves: entry.record.movesBefore, uci: entry.record.uci, signal });
      if (signal.aborted || entries.get(key) !== entry) return;
      // La respuesta tiene que ser de ESTA jugada; si no, no vale.
      if (result?.uci !== entry.record.uci || result?.fenBefore !== entry.record.fenBefore) {
        throw new Error('La respuesta del análisis no corresponde a la jugada');
      }
      Object.assign(entry, { status: 'ready', result, error: null, controller: null });
      if (!announced.has(key) && key === latestKey()) {
        announced.add(key);
        onResult?.(key, result);
      }
    } catch (err) {
      if (signal.aborted || entries.get(key) !== entry || err?.name === 'AbortError') return;
      Object.assign(entry, { status: 'error', error: err?.message || 'No se pudo analizar la jugada', controller: null });
    } finally {
      running--;
      if (entries.get(key) === entry) changed();
      pump();
    }
  }

  /** Pide la valoración de una jugada (si no está ya hecha o en marcha). */
  function request(record, { urgent = false } = {}) {
    const existing = entries.get(record.key);
    if (existing && existing.status !== 'error') {
      // Ya en cola: la más reciente se adelanta.
      if (urgent && existing.status === 'queued') {
        const i = queue.indexOf(record.key);
        if (i > 0) { queue.splice(i, 1); queue.unshift(record.key); }
      }
      return;
    }
    entries.set(record.key, { status: 'queued', result: null, error: null, controller: null, record });
    if (urgent) queue.unshift(record.key);
    else queue.push(record.key);
    changed();
    pump();
  }

  /**
   * Fija las jugadas propias que hay ahora en el historial. Lo que ya no está
   * (deshecho, otra rama) se cancela si estaba en marcha; lo ya valorado se
   * conserva en caché por si se rehace.
   */
  function sync(records) {
    tracked = records;
    for (const [key, entry] of entries) {
      if (isTracked(key)) continue;
      if (entry.status === 'loading' || entry.status === 'queued') {
        entry.controller?.abort();
        entries.delete(key);
        const i = queue.indexOf(key);
        if (i >= 0) queue.splice(i, 1);
      }
    }
    if (pinned && !isTracked(pinned)) pinned = null;
    changed();
  }

  /** Muestra la valoración de una jugada concreta del historial (null = la última). */
  function focus(key) {
    pinned = key && key !== latestKey() && isTracked(key) ? key : null;
    if (key) dismissed.delete(key);
    changed();
  }

  /** Cierra la tarjeta de esa jugada: no vuelve a salir hasta que se pida. */
  function dismiss(key) {
    dismissed.add(key);
    if (pinned === key) pinned = null;
    changed();
  }

  function retry(key) {
    const entry = entries.get(key);
    if (entry?.status !== 'error') return;
    entries.delete(key);
    request(entry.record, { urgent: true });
  }

  /** Pide todas las jugadas propias pendientes; se resuelve cuando no queda ninguna en marcha. */
  function analyzeAll() {
    for (const record of tracked) {
      const entry = entries.get(record.key);
      if (!entry || entry.status === 'error') {
        if (entry) entries.delete(record.key);
        request(record);
      }
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
      notifyIdle();
    });
  }

  function notifyIdle() {
    if (!idleWaiters.length) return;
    const pending = tracked.some((r) => ['queued', 'loading'].includes(entries.get(r.key)?.status));
    if (pending) return;
    for (const resolve of idleWaiters.splice(0)) resolve(items());
  }

  /** Jugada que hay que mostrar ahora, con su estado. */
  function view() {
    const key = pinned ?? latestKey();
    if (!key) return { record: null, entry: null, isLatest: true, dismissed: false };
    const record = tracked.find((r) => r.key === key) ?? null;
    return {
      record,
      entry: entries.get(key) ?? null,
      isLatest: key === latestKey(),
      dismissed: dismissed.has(key),
    };
  }

  /** Jugadas propias del historial con su valoración (o null), para el resumen. */
  function items() {
    return tracked.map((record) => ({ record, entry: entries.get(record.key) ?? null }));
  }

  function statusOf(key) {
    return entries.get(key)?.status ?? null;
  }

  function resultOf(key) {
    return entries.get(key)?.result ?? null;
  }

  function dispose() {
    for (const entry of entries.values()) entry.controller?.abort();
    queue.length = 0;
  }

  const api = {
    request, sync, focus, dismiss, retry, analyzeAll, view, items, statusOf, resultOf, dispose,
    get latestKey() { return latestKey(); },
  };
  return api;
}

// ---------------------------------------------------------------------------
// Modo entrenador
// ---------------------------------------------------------------------------

/** Intentos fallidos tras los que se revela la solución. */
export const MAX_ATTEMPTS = 2;

/** ¿Merece esta jugada un ejercicio? Solo si era mala y hay una mejor que mostrar. */
export function needsTraining(result) {
  return Boolean(result && isBad(result.classification) && result.best && !result.best.isPlayed);
}

export function createTrainerSession(key) {
  return { key, phase: 'prompt', attempts: 0, hintLevel: 0, lastAttempt: null };
}

/** Un intento vale si no es imprecisión ni peor: no se exige la jugada exacta del motor. */
export function isGoodAttempt(result) {
  return Boolean(result && !isBad(result.classification));
}

export function trainerStartTrying(session) {
  if (session.phase === 'solved' || session.phase === 'revealed') return session;
  return { ...session, phase: 'trying' };
}

export function trainerAttempt(session, attemptResult) {
  if (session.phase === 'solved' || session.phase === 'revealed') return session;
  if (isGoodAttempt(attemptResult)) return { ...session, phase: 'solved', lastAttempt: attemptResult };
  const attempts = session.attempts + 1;
  return {
    ...session,
    attempts,
    lastAttempt: attemptResult,
    phase: attempts >= MAX_ATTEMPTS ? 'revealed' : 'trying',
  };
}

export function trainerHint(session, available) {
  if (session.phase === 'solved' || session.phase === 'revealed') return session;
  return { ...session, hintLevel: Math.min(available, session.hintLevel + 1) };
}

export function trainerReveal(session) {
  return session.phase === 'solved' ? session : { ...session, phase: 'revealed' };
}

// ---------------------------------------------------------------------------
// Resumen de la partida
// ---------------------------------------------------------------------------

/** "+1.20" desde la perspectiva de `color` ('w' | 'b'). */
export function evalTextFor(ev, color) {
  if (!ev) return '';
  const sign = color === 'b' ? -1 : 1;
  if (ev.mate != null) {
    const m = sign * ev.mate;
    return `${m > 0 ? '' : '-'}M${Math.abs(m)}`;
  }
  const pawns = (sign * (ev.cp ?? 0)) / 100;
  return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

const hasMotif = (result, type) => Boolean(result?.motifs?.some((m) => m.type === type));

/**
 * Resumen de las jugadas PROPIAS valoradas.
 * @param {{record: object, entry: object|null}[]} items  salida de `controller.items()`
 */
export function buildCoachSummary(items) {
  const ready = items.filter((i) => i.entry?.status === 'ready').map((i) => i.entry.result);
  const pending = items.filter((i) => !i.entry || ['queued', 'loading'].includes(i.entry.status)).length;
  const failed = items.filter((i) => i.entry?.status === 'error').length;

  const counts = {};
  for (const r of ready) counts[r.classification] = (counts[r.classification] ?? 0) + 1;

  const brief = (r) => ({
    ply: r.ply,
    label: moveLabel(r),
    classification: r.classification,
    lost: r.lost,
    evalBefore: evalTextFor(r.evalBefore, r.color),
    evalAfter: r.evalAfterText === '#' || r.evalAfterText === '½-½' ? r.evalAfterText : evalTextFor(r.evalAfter, r.color),
    bestSan: r.best && !r.best.isPlayed ? r.best.san : null,
    headline: r.feedback?.headline ?? r.label,
  });

  const bad = ready.filter((r) => isBad(r.classification));
  const errors = [...bad].sort((a, b) => b.lost - a.lost).slice(0, 5).map(brief);

  // Momentos críticos: donde más cambió la partida, y donde había que acertar
  // (única jugada o mejor defensa) y se acertó.
  const critical = ready
    .filter((r) => r.lost >= 10 || r.tags?.includes('onlyMove') || r.tags?.includes('bestDefense'))
    .sort((a, b) => a.ply - b.ply)
    .slice(0, 6)
    .map((r) => ({ ...brief(r), found: !isBad(r.classification) }));

  const missed = ready
    .filter((r) => r.classification === 'miss'
      || (isBad(r.classification) && ['missedMate', 'missedCapture', 'missedFork'].some((t) => hasMotif(r, t))))
    .sort((a, b) => b.lost - a.lost)
    .slice(0, 5)
    .map(brief);

  const accuracy = ready.length
    ? Math.round((ready.reduce((acc, r) => acc + (r.accuracy ?? 0), 0) / ready.length) * 10) / 10
    : null;

  return {
    total: items.length,
    analyzed: ready.length,
    pending,
    failed,
    counts,
    accuracy,
    errors,
    critical,
    missed,
    recommendations: recommendations(ready),
  };
}

/** Tres recomendaciones, ordenadas por lo que más se repite en la partida. */
export function recommendations(ready) {
  const count = (pred) => ready.filter(pred).length;
  const bad = (r) => isBad(r.classification);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  const candidates = [];
  const hanging = count((r) => bad(r) && (hasMotif(r, 'hangsPiece') || hasMotif(r, 'losesMaterial')));
  if (hanging) {
    candidates.push({ weight: hanging * 3, text: `Revisa la seguridad de tus piezas antes de cada jugada: en ${plural(hanging, 'jugada', 'jugadas')} dejaste material al alcance del rival.` });
  }
  const mates = count((r) => bad(r) && hasMotif(r, 'allowsMate'));
  if (mates) {
    candidates.push({ weight: mates * 4, text: `Vigila tu rey: ${mates === 1 ? 'permitiste un mate' : `permitiste ${mates} mates`}. Antes de mover, mira qué jaques tiene el rival.` });
  }
  const tactics = count((r) => bad(r) && (r.classification === 'miss'
    || ['missedMate', 'missedCapture', 'missedFork'].some((t) => hasMotif(r, t))));
  if (tactics) {
    candidates.push({ weight: tactics * 3, text: `Busca tácticas: hubo ${plural(tactics, 'oportunidad', 'oportunidades')} (capturas, jaques o ataques dobles) que no aprovechaste. Empieza cada jugada buscando jaques, capturas y amenazas.` });
  }
  const opening = count((r) => bad(r) && r.phase === 'opening');
  if (opening) {
    candidates.push({ weight: opening * 2, text: `Cuida la apertura: ${plural(opening, 'fallo', 'fallos')} en las primeras jugadas. Desarrolla caballos y alfiles y enroca antes de atacar.` });
  }
  const endgame = count((r) => bad(r) && r.phase === 'endgame');
  if (endgame) {
    candidates.push({ weight: endgame * 2, text: `Practica finales: ${plural(endgame, 'fallo', 'fallos')} con poco material. Activa el rey y calcula las carreras de peones.` });
  }
  const inaccuracies = count((r) => r.classification === 'inaccuracy');
  if (inaccuracies >= 2) {
    candidates.push({ weight: inaccuracies, text: `Compara candidatas: ${inaccuracies} imprecisiones cedieron terreno poco a poco. Antes de mover, piensa al menos dos opciones.` });
  }

  const fallback = [
    'Después de cada jugada del rival, pregúntate qué amenaza: es la forma más rápida de evitar errores.',
    'Repasa la partida completa en la revisión para ver también las jugadas de Stockfish.',
    'Juega con calma las posiciones críticas: cuando la evaluación está en juego, calcula antes de mover.',
  ];

  const texts = candidates.sort((a, b) => b.weight - a.weight).map((c) => c.text);
  for (const text of fallback) {
    if (texts.length >= 3) break;
    texts.push(text);
  }
  return texts.slice(0, 3);
}

// ---------------------------------------------------------------------------
// Preferencias (localStorage, como sonido y "Mejor jugada")
// ---------------------------------------------------------------------------

export const COACH_PREF_KEY = 'chess.coach.v1';
export const DEFAULT_COACH_PREFS = Object.freeze({ feedback: true, trainer: false });

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadCoachPrefs(storage = defaultStorage()) {
  try {
    const raw = storage?.getItem(COACH_PREF_KEY);
    if (!raw) return { ...DEFAULT_COACH_PREFS };
    const parsed = JSON.parse(raw);
    return {
      feedback: parsed.feedback !== false,
      trainer: parsed.trainer === true,
    };
  } catch {
    return { ...DEFAULT_COACH_PREFS };
  }
}

export function saveCoachPrefs(prefs, storage = defaultStorage()) {
  try {
    storage?.setItem(COACH_PREF_KEY, JSON.stringify({ feedback: Boolean(prefs.feedback), trainer: Boolean(prefs.trainer) }));
  } catch { /* modo privado o almacenamiento lleno: se queda en memoria */ }
}

/**
 * Formas para chessground en el tablero de exploración: flecha de la jugada
 * siguiente de la línea, verde si es la recomendada y roja si es la respuesta
 * que castiga la jugada real.
 */
export function explorerShapes(uci, kind) {
  if (!uci || uci.length < 4) return [];
  const brush = { best: 'green', played: 'yellow', punish: 'red', line: 'paleBlue' }[kind] ?? 'paleGreen';
  return [{ orig: uci.slice(0, 2), dest: uci.slice(2, 4), brush }];
}

