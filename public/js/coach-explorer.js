/**
 * Tablero de exploración del entrenador.
 *
 * Es un SEGUNDO tablero (otra instancia de chessground y su propio chess.js)
 * superpuesto al de la partida, así que nada de lo que pase aquí puede tocar
 * la partida real: ni el historial, ni el turno, ni la posición del servidor.
 *
 *   - Modo "ver": recorre la línea recomendada por el motor o la que sigue a
 *     la jugada real (tu jugada + la respuesta que la castiga), con flechas.
 *   - Modo "intentar": desde la posición previa al error, deja mover el bando
 *     que jugó y entrega cada intento a `onAttempt`; quien llama decide.
 */
import { Chess } from '/vendor/chess.js';
import { createBoard, askPromotion, COLOR_NAME } from '/js/board.js';
import { explorerShapes } from '/js/coach-state.js';

/** Aplica una jugada UCI; devuelve la jugada de chess.js o null. */
function play(chess, uci) {
  try {
    return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  } catch {
    return null;
  }
}

/**
 * @param {object} p
 * @param {HTMLElement} p.root  contenedor del overlay (ver play.html, #explorer)
 * @param {() => void} [p.onClose]
 * @param {(uci: string) => void} [p.onAttempt]
 */
export function createExplorer({ root, onClose, onAttempt }) {
  const els = {
    title: root.querySelector('[data-explorer="title"]'),
    step: root.querySelector('[data-explorer="step"]'),
    board: root.querySelector('[data-explorer="board"]'),
    lines: root.querySelector('[data-explorer="lines"]'),
    nav: root.querySelector('[data-explorer="nav"]'),
    status: root.querySelector('[data-explorer="status"]'),
    close: root.querySelector('[data-explorer="close"]'),
  };

  let board = null;
  let view = null; // { mode, fen, orientation, lines, active, index, color }

  function ensureBoard() {
    if (board) return;
    // No se crea con `viewOnly`: chessground solo engancha el ratón al
    // crearse, y el modo "intentar" necesita mover. En modo "ver" se bloquea
    // con `movable.color` vacío.
    board = createBoard(els.board, {
      coordinates: true,
      movable: { free: false, color: undefined, dests: new Map() },
    });
  }

  function currentLine() {
    return view?.lines?.[view.active] ?? null;
  }

  /** Posición tras `index` jugadas de la línea activa, con la última jugada. */
  function positionAt(index) {
    const chess = new Chess(view.fen);
    let last = null;
    const line = currentLine()?.moves ?? [];
    for (const uci of line.slice(0, index)) {
      const move = play(chess, uci);
      if (!move) break;
      last = move;
    }
    return { chess, last };
  }

  function arrowKind(index) {
    if (view.active === 'best') return index === 0 ? 'best' : 'line';
    if (index === 0) return 'played';
    return index === 1 ? 'punish' : 'line';
  }

  function render() {
    if (!view) return;
    ensureBoard();

    if (view.mode === 'try') {
      const chess = new Chess(view.fen);
      const dests = new Map();
      for (const m of chess.moves({ verbose: true })) {
        if (!dests.has(m.from)) dests.set(m.from, []);
        dests.get(m.from).push(m.to);
      }
      board.set({
        fen: view.fen,
        orientation: view.orientation,
        turnColor: COLOR_NAME[chess.turn()],
        lastMove: undefined,
        check: chess.isCheck() ? COLOR_NAME[chess.turn()] : false,
        movable: {
          free: false,
          color: view.locked ? undefined : COLOR_NAME[chess.turn()],
          dests: view.locked ? new Map() : dests,
          showDests: true,
          events: { after: onTryMove },
        },
        highlight: { custom: view.hintSquare ? new Map([[view.hintSquare, 'hint-from']]) : new Map() },
      });
      board.setAutoShapes([]);
      els.lines.hidden = true;
      els.nav.hidden = true;
      els.step.textContent = '';
      return;
    }

    const line = currentLine()?.moves ?? [];
    view.index = Math.max(0, Math.min(view.index, line.length));
    const { chess, last } = positionAt(view.index);
    board.set({
      fen: chess.fen(),
      orientation: view.orientation,
      turnColor: COLOR_NAME[chess.turn()],
      lastMove: last ? [last.from, last.to] : undefined,
      check: chess.isCheck() ? COLOR_NAME[chess.turn()] : false,
      movable: { color: undefined, dests: new Map() },
      highlight: { custom: new Map() },
    });
    const next = line[view.index];
    const kind = arrowKind(view.index);
    board.setAutoShapes(next ? explorerShapes(next, kind) : []);

    const sans = currentLine()?.sans ?? [];
    els.step.textContent = view.index === 0
      ? `Posición antes de tu jugada · ${sans.length} jugadas`
      : `${view.index}/${line.length} · ${sans[view.index - 1] ?? ''}`;

    els.lines.hidden = !view.lines.played;
    for (const button of els.lines.querySelectorAll('[data-line]')) {
      const active = button.dataset.line === view.active;
      button.classList.toggle('active', active);
      button.setAttribute('aria-checked', String(active));
    }
    els.nav.hidden = false;
    els.nav.querySelector('[data-nav="first"]').disabled = view.index === 0;
    els.nav.querySelector('[data-nav="prev"]').disabled = view.index === 0;
    els.nav.querySelector('[data-nav="next"]').disabled = view.index >= line.length;
    els.nav.querySelector('[data-nav="last"]').disabled = view.index >= line.length;
  }

  async function onTryMove(from, to) {
    if (!view || view.mode !== 'try' || view.locked) return;
    const chess = new Chess(view.fen);
    const piece = chess.get(from);
    let promotion;
    if (piece?.type === 'p' && (to[1] === '8' || to[1] === '1')) {
      promotion = await askPromotion(piece.color);
      if (!promotion) { render(); return; }
    }
    const move = play(chess, `${from}${to}${promotion ?? ''}`);
    if (!move) { render(); return; }
    view.locked = true;
    // Se deja la pieza donde la soltó el usuario mientras se analiza.
    board.set({ fen: chess.fen(), lastMove: [from, to], movable: { color: undefined, dests: new Map() } });
    onAttempt?.(`${move.from}${move.to}${move.promotion ?? ''}`, move.san);
  }

  function show() {
    root.hidden = false;
    // chessground mide el contenedor al crearse: hay que crearlo ya visible.
    ensureBoard();
    board.redrawAll();
    render();
  }

  const api = {
    get isOpen() { return Boolean(view) && !root.hidden; },
    get mode() { return view?.mode ?? null; },

    /**
     * Recorre líneas del motor.
     * @param {{fen, orientation, title, lines: {best: {moves, sans}, played?: {moves, sans}}, active?}} opts
     */
    openView({ fen, orientation, title, lines, active = 'best' }) {
      view = { mode: 'view', fen, orientation, lines, active, index: 0 };
      els.title.textContent = title;
      els.status.textContent = '';
      show();
    },

    /** Deja buscar una jugada mejor desde `fen`. */
    openTry({ fen, orientation, title, status }) {
      view = { mode: 'try', fen, orientation, locked: false, hintSquare: null };
      els.title.textContent = title;
      els.status.textContent = status ?? '';
      show();
    },

    /** Vuelve a dejar mover tras un intento fallido. */
    resetTry(status) {
      if (view?.mode !== 'try') return;
      view.locked = false;
      if (status != null) els.status.textContent = status;
      render();
    },

    setStatus(text) {
      els.status.textContent = text ?? '';
    },

    highlightSquare(square) {
      if (view?.mode !== 'try') return;
      view.hintSquare = square ?? null;
      render();
    },

    setOrientation(orientation) {
      if (!view) return;
      view.orientation = orientation;
      render();
    },

    close() {
      if (!view) return;
      view = null;
      root.hidden = true;
      board?.setAutoShapes([]);
      onClose?.();
    },
  };

  // --- Controles ---------------------------------------------------------------
  els.close.addEventListener('click', () => api.close());
  els.lines.addEventListener('click', (e) => {
    const line = e.target.closest('[data-line]')?.dataset.line;
    if (!line || !view || view.mode !== 'view' || !view.lines[line]) return;
    view.active = line;
    view.index = 0;
    render();
  });
  els.nav.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-nav]')?.dataset.nav;
    if (!nav || !view || view.mode !== 'view') return;
    const length = currentLine()?.moves.length ?? 0;
    view.index = { first: 0, prev: view.index - 1, next: view.index + 1, last: length }[nav];
    render();
  });

  // Con el explorador abierto, las flechas recorren la línea y Escape lo
  // cierra. Se captura antes que el atajo de deshacer/rehacer de la partida
  // (que play.js ignora mientras esté abierto).
  document.addEventListener('keydown', (e) => {
    if (!api.isOpen) return;
    if (e.key === 'Escape') { api.close(); return; }
    if (view.mode !== 'view' || e.altKey || e.ctrlKey || e.metaKey) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const length = currentLine()?.moves.length ?? 0;
    if (e.key === 'ArrowLeft') view.index--;
    else if (e.key === 'ArrowRight') view.index++;
    else if (e.key === 'Home') view.index = 0;
    else view.index = length;
    render();
  });

  return api;
}
