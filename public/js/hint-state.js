/**
 * Estado del panel "Mejor jugada", sin DOM ni red: se le inyecta cómo pedir el
 * análisis y avisa de cada cambio. Así se puede probar en Node.
 *
 * La recomendación pertenece a UNA posición (su FEN). En cuanto el tablero
 * cambia, se invalida: la petición en curso se aborta y, si aun así llega una
 * respuesta tarde, se descarta por el número de petición y por su FEN. Nunca
 * toca el estado de la partida; solo dice qué pintar encima.
 */

const CACHE_SIZE = 20;

export const IDLE = Object.freeze({ status: 'idle', fen: null, result: null, error: null, shown: false });

/**
 * @param {object} deps
 * @param {(opts: {signal: AbortSignal}) => Promise<object>} deps.fetchHint
 *   pide el análisis de la posición actual de la partida en el servidor
 * @param {(state: object) => void} [deps.onChange]
 */
export function createHintController({ fetchHint, onChange }) {
  let state = IDLE;
  let token = 0;
  let controller = null;
  const cache = new Map();

  const set = (patch) => {
    state = { ...state, ...patch };
    onChange?.(state);
  };

  const cancel = () => {
    token++;
    controller?.abort();
    controller = null;
  };

  /** Pide la mejor jugada para `fen`, reutilizando un resultado ya obtenido. */
  async function request(fen) {
    if (state.fen === fen && (state.status === 'loading' || state.status === 'ready')) return;

    cancel();
    const cached = cache.get(fen);
    if (cached) {
      set({ status: 'ready', fen, result: cached, error: null, shown: Boolean(cached.bestMove) });
      return;
    }

    const mine = token;
    controller = new AbortController();
    set({ status: 'loading', fen, result: null, error: null, shown: false });

    try {
      const result = await fetchHint({ signal: controller.signal });
      if (mine !== token) return; // la posición cambió mientras tanto
      if (result?.fen !== fen) {
        // El servidor ya está en otra posición (p. ej. respondió el rival):
        // esta respuesta no vale para lo que hay en el tablero.
        set({ ...IDLE });
        return;
      }
      cache.set(fen, result);
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
      // La recomendación se pinta en el tablero en cuanto llega; el usuario
      // puede ocultarla para esta posición con "Ocultar".
      set({ status: 'ready', result, shown: Boolean(result.bestMove) });
    } catch (err) {
      if (mine !== token || err?.name === 'AbortError') return;
      set({ status: 'error', error: err?.message || 'No se pudo analizar la posición' });
    } finally {
      if (mine === token) controller = null;
    }
  }

  /** Llamar cada vez que se pinta el tablero: invalida si la posición cambió. */
  function sync(fen) {
    if (state.fen !== null && state.fen !== fen) {
      cancel();
      set({ ...IDLE });
    }
  }

  /** Olvida la recomendación y corta la petición en curso (panel oculto). */
  function clear() {
    cancel();
    if (state !== IDLE) set({ ...IDLE });
  }

  function show() {
    if (state.status === 'ready' && state.result?.bestMove) set({ shown: true });
  }

  function hide() {
    if (state.shown) set({ shown: false });
  }

  return {
    request,
    sync,
    show,
    hide,
    clear,
    dispose: cancel,
    get state() { return state; },
  };
}

/**
 * ¿Hay que analizar ya la posición, sin que nadie lo pida? Solo con el panel
 * visible, la partida en curso y la posición estable (el jugador puede mover):
 * mientras viaja una jugada o piensa el rival, la posición está a punto de
 * cambiar y el análisis sería para nada, además de competir con el motor.
 */
export function shouldAutoAnalyze({ visible, over, canMove }) {
  return Boolean(visible && !over && canMove);
}

// ---------------------------------------------------------------------------
// Preferencia de mostrar/ocultar, en localStorage como la del sonido.
// ---------------------------------------------------------------------------

export const HINT_PREF_KEY = 'chess.hint.v1';

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Visible salvo que el usuario lo haya ocultado alguna vez. */
export function loadHintVisible(storage = defaultStorage()) {
  try {
    const raw = storage?.getItem(HINT_PREF_KEY);
    if (!raw) return true;
    return JSON.parse(raw).visible !== false;
  } catch {
    return true;
  }
}

export function saveHintVisible(visible, storage = defaultStorage()) {
  try {
    storage?.setItem(HINT_PREF_KEY, JSON.stringify({ visible: Boolean(visible) }));
  } catch { /* modo privado o almacenamiento lleno: se queda solo en memoria */ }
}

/**
 * Evaluación (perspectiva de blancas, `{cp, mate}`) vista por el jugador.
 * @returns {{text: string, label: string}} p. ej. `{ text: '+0.40', label: 'Ligera ventaja para ti' }`
 */
export function evalForPlayer(ev, playerColor) {
  if (!ev) return { text: '', label: '' };
  const sign = playerColor === 'black' ? -1 : 1;

  if (ev.mate != null) {
    const mine = sign * ev.mate > 0;
    const n = Math.abs(ev.mate);
    return {
      text: `${ev.mate > 0 ? '' : '-'}M${n}`,
      label: mine ? `Tienes mate en ${n}` : `El rival tiene mate en ${n}`,
    };
  }

  const pawns = (ev.cp ?? 0) / 100;
  const mine = sign * pawns;
  const size = Math.abs(mine);
  const who = mine > 0 ? 'para ti' : 'para el rival';

  let label;
  if (size < 0.3) label = 'Posición igualada';
  else if (size < 1) label = `Ligera ventaja ${who}`;
  else if (size < 2.5) label = `Clara ventaja ${who}`;
  else label = `Ventaja decisiva ${who}`;

  return { text: `${pawns >= 0 ? '+' : ''}${pawns.toFixed(2)}`, label };
}

/** Frase corta sobre la alternativa según cuánto peor es (en % de victoria). */
export function alternativeNote(gap) {
  if (gap < 2) return 'prácticamente igual de buena';
  if (gap < 6) return 'algo inferior';
  return 'claramente peor';
}

/**
 * Formas para chessground: flecha + casillas de origen (pieza a mover, ámbar)
 * y destino (verde). Salen de `from`/`to` de la jugada que devolvió el motor,
 * ya resueltos por chess.js en el servidor: el enroque es rey e1→g1, la
 * captura al paso va a la casilla vacía de destino y la coronación a la
 * octava. Solo se pintan encima; no son jugadas ni cambian el turno.
 */
export function hintShapes(bestMove) {
  if (!bestMove) return { shapes: [], squares: new Map() };
  const { from, to } = bestMove;
  return {
    shapes: [{ orig: from, dest: to, brush: 'paleGreen' }],
    squares: new Map([[from, 'hint-from'], [to, 'hint-to']]),
  };
}
