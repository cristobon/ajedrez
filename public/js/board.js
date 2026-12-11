/** Utilidades compartidas para el tablero (chessground). */
import { Chessground } from '/vendor/chessground.min.js';

export const COLOR_NAME = { w: 'white', b: 'black' };
export const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Glifos Unicode para las piezas capturadas. */
const GLYPHS = { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛', k: '♚' };

/** Glifos Unicode de piezas por bando, para escribir SAN "con dibujitos". */
const PIECE_GLYPHS = {
  w: { K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘' },
  b: { K: '♚', Q: '♛', R: '♜', B: '♝', N: '♞' },
};

/**
 * SAN con la letra de la pieza sustituida por su glifo unicode, al estilo
 * chess.com ("♛f2#" en vez de "Qf2#"). Las jugadas de peón (sin letra) y los
 * enroques ("O-O"/"O-O-O") quedan tal cual.
 */
export function sanWithGlyph(san, color) {
  if (!san) return san;
  const map = PIECE_GLYPHS[color] ?? PIECE_GLYPHS.w;
  return san.replace(/^[KQRBN]/, (letter) => map[letter] ?? letter);
}


/** chessground espera un Map, pero por JSON llega un objeto plano. */
export function destsToMap(dests = {}) {
  return new Map(Object.entries(dests));
}

export function createBoard(el, config = {}) {
  return Chessground(el, {
    animation: { enabled: true, duration: 180 },
    highlight: { lastMove: true, check: true },
    movable: { free: false, showDests: true },
    drawable: { enabled: false, visible: true },
    ...config,
  });
}

/** Casillas de origen y destino de una jugada UCI, para resaltarla. */
export function uciToSquares(uci) {
  if (!uci || uci.length < 4) return undefined;
  return [uci.slice(0, 2), uci.slice(2, 4)];
}

/**
 * Cuenta el material que falta en el tablero respecto de la posición inicial.
 * @returns {{w: object, b: object, balance: number}} balance en peones (+ = blancas)
 */
export function capturedFromFen(fen) {
  const initial = { p: 8, n: 2, b: 2, r: 2, q: 1 };
  const onBoard = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };

  for (const ch of fen.split(' ')[0]) {
    const lower = ch.toLowerCase();
    if (!(lower in initial)) continue;
    onBoard[ch === lower ? 'b' : 'w'][lower]++;
  }

  const captured = { w: {}, b: {} };
  let balance = 0;

  for (const type of Object.keys(initial)) {
    // Capturadas AL blanco = las que le faltan a las blancas. Se muestran junto
    // al rival, que es quien se las comió.
    captured.b[type] = Math.max(0, initial[type] - onBoard.w[type]);
    captured.w[type] = Math.max(0, initial[type] - onBoard.b[type]);
    balance += (onBoard.w[type] - onBoard.b[type]) * PIECE_VALUES[type];
  }

  return { ...captured, balance };
}

/** Texto con las piezas capturadas por un bando: "♟♟♞". */
export function capturedText(captured) {
  return Object.entries(captured)
    .filter(([, n]) => n > 0)
    .map(([type, n]) => GLYPHS[type].repeat(n))
    .join('');
}

/**
 * Diálogo de coronación. chessground no la gestiona, así que hay que
 * preguntar antes de confirmar la jugada.
 * @returns {Promise<'q'|'r'|'b'|'n'|null>} null si se cancela
 */
export function askPromotion(color) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal">
        <h2>Corona el peón</h2>
        <p class="sub">Elige la pieza</p>
        <div class="row" style="justify-content:center;gap:.5rem">
          ${['q', 'r', 'b', 'n'].map((p) => `
            <button class="btn promo" data-piece="${p}" style="padding:.5rem;line-height:1;display:inline-flex;align-items:center;justify-content:center;width:60px;height:60px">
              <img src="/pieces/cburnett/${color}${p}.svg" alt="${p}" style="width:46px;height:46px;pointer-events:none">
            </button>`).join('')}
        </div>
      </div>`;

    const finish = (value) => {
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (e) => { if (e.key === 'Escape') finish(null); };

    backdrop.addEventListener('click', (e) => {
      const button = e.target.closest('.promo');
      if (button) finish(button.dataset.piece);
      else if (e.target === backdrop) finish(null);
    });

    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
  });
}
