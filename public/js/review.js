import { api } from '/js/api.js';
import { createBoard, uciToSquares, sanWithGlyph } from '/js/board.js';
import { classInfo, CLASSIFICATION_ORDER } from '/js/classifications.js';
import { Chess } from '/vendor/chess.js';
import { audio } from '/js/audio.js';
import { mountSoundControl } from '/js/sound-control.js';
import { reviewNavSoundKey } from '/js/sound-events.js';

const $ = (sel) => document.querySelector(sel);
const gameId = new URLSearchParams(location.search).get('id');
if (!gameId) location.href = '/';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// Debe reflejar `TERMINATION_LABEL` de home.js: no se comparte módulo por lo
// poco que pesa, igual que ya hace home.js con su propia copia.
const TERMINATION_LABEL = {
  checkmate: 'jaque mate',
  resignation: 'abandono',
  stalemate: 'rey ahogado',
  threefold: 'repetición',
  insufficient: 'material insuficiente',
  fifty_moves: '50 jugadas',
  draw: 'tablas',
};

/** Clasificaciones "elogiables" y "a mejorar", para la burbuja del coach. */
const PRAISE_CLASSES = new Set(['best', 'brilliant', 'great']);
const ISSUE_CLASSES = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

const els = {
  loading: $('#loading'),
  loadingSub: $('#loading-sub'),
  progressBar: $('#progress-bar'),
  progressText: $('#progress-text'),
  errorBox: $('#error'),
  errorText: $('#error-text'),
  review: $('#review'),

  board: $('#board'),
  evalbarWhite: $('#evalbar-white'),
  graph: $('#graph'),
  movelist: $('#movelist'),
  counts: $('#counts'),
  moments: $('#moments'),
  momentsCard: $('#moments-card'),
  momentsTab: $('#tab-moments'),

  accWhite: $('#acc-white'),
  accBlack: $('#acc-black'),
  ratingWhite: $('#rating-white'),
  ratingBlack: $('#rating-black'),
  openingName: $('#opening-name'),

  topName: $('#top-name'),
  topMeta: $('#top-meta'),
  topAvatar: $('#top-avatar'),
  bottomName: $('#bottom-name'),
  bottomMeta: $('#bottom-meta'),
  bottomAvatar: $('#bottom-avatar'),

  resultBar: $('#result-bar'),

  coachBadge: $('#coach-badge'),
  coachTitle: $('#coach-title'),
  coachResultPill: $('#coach-result-pill'),
  coachSub: $('#coach-sub'),
  coachDetail: $('#coach-detail'),
  coachBubble: $('#coach-bubble'),
  coachMore: $('#coach-more'),

  scrubPrev: $('#scrub-prev'),
  scrubCurrent: $('#scrub-current'),
  scrubNext: $('#scrub-next'),

  actLegend: $('#act-legend'),
  actToggleBest: $('#act-toggle-best'),
  actToggleBestLabel: $('#act-toggle-best-label'),
  actJumpIssue: $('#act-jump-issue'),
  actNext: $('#act-next'),
  legendPop: $('#legend-pop'),

  backToGame: $('#back-to-game'),
};

let review = null;
/**
 * Jugadas de chess.js (con flags) reconstruidas una vez a partir de
 * fenBefore + uci, para elegir el sonido con las reglas y no con el SAN solo.
 */
let soundMoves = [];

/**
 * Opciones de `goTo` para la navegación que hace el usuario (botones, teclas,
 * clics en lista/gráfico/momentos): solo esa suena. Cargar la revisión,
 * voltear el tablero o repintar llaman a `goTo` sin ellas y no suenan.
 */
const USER_NAV = Object.freeze({ sound: true });

mountSoundControl($('#sound-slot'), audio);
let board = null;
let orientation = 'white';
/** Índice 0 = posición inicial; i = posición después de la jugada i. */
let cursor = 0;
/**
 * La jugada recomendada empieza OCULTA en el tablero, como en chess.com: así
 * conviene intentar verla uno mismo antes de pedirla con el botón "Mostrar".
 */
let showBestOverlay = false;

// ---------------------------------------------------------------------------
// Render principal
// ---------------------------------------------------------------------------

function render() {
  orientation = review.playerColor === 'black' ? 'black' : 'white';

  // "Ver la partida" solo tiene sentido para una partida jugada aquí; una
  // importada no tiene sesión de juego a la que volver, así que el botón
  // enlaza a la partida original en Chess.com (si la hay) o se oculta.
  if (review.source === 'local') {
    els.backToGame.textContent = 'Ver la partida';
    els.backToGame.href = `/play.html?id=${gameId}`;
  } else if (review.externalUrl) {
    els.backToGame.textContent = 'Ver en Chess.com';
    els.backToGame.href = review.externalUrl;
    els.backToGame.target = '_blank';
    els.backToGame.rel = 'noopener';
  } else {
    els.backToGame.hidden = true;
  }

  board = createBoard(els.board, {
    fen: START_FEN,
    orientation,
    viewOnly: true,
    drawable: { enabled: false, visible: true },
  });

  soundMoves = review.moves.map(moveForSound);

  renderHeader();
  renderResultBar();
  renderGraph();
  renderMoveList();
  renderCounts();
  renderMoments();

  cursor = 0;
  goTo(review.moves.length > 0 ? 1 : 0);
}

/**
 * Jugada de chess.js con flags (si no se puede reconstruir, al menos su SAN),
 * más su clasificación, que también tiene sonido.
 */
function moveForSound(move) {
  const { classification } = move;
  try {
    const chess = new Chess(move.fenBefore);
    const [from, to] = uciToSquares(move.uci);
    const played = chess.move({ from, to, promotion: move.uci[4] });
    return { san: played.san, flags: played.flags, color: played.color, classification };
  } catch {
    return { san: move.san, classification };
  }
}

/**
 * Tarjeta de un lado del tablero (avatar + nombre).
 *
 * En una partida jugada aquí, uno de los dos lados es siempre "Tú" y el otro
 * Stockfish. En una partida importada (Chess.com o PGN) los dos lados son
 * jugadores de verdad, así que se muestran sus nombres y su Elo; el lado que
 * corresponde a `playerColor` lleva además la marca "· tú" cuando se pudo
 * identificar (en Chess.com siempre; en un PGN pegado, solo si el nombre
 * coincidía con el indicado al importar).
 */
function playerCardFor(color) {
  const { engineLabel, engineLevel, playerColor, source, players } = review;
  const isPlayerSide = color === playerColor;

  if (source === 'local') {
    return isPlayerSide
      ? { name: `Tú · ${color === 'white' ? 'blancas' : 'negras'}`, avatar: '🧑' }
      : { name: `Stockfish · ${engineLabel ?? `nivel ${engineLevel}`}`, avatar: '🤖' };
  }

  const info = players?.[color] ?? {};
  const rating = info.rating ? ` (${info.rating})` : '';
  const name = (info.name || (color === 'white' ? 'Blancas' : 'Negras')) + rating;
  return { name: isPlayerSide ? `${name} · tú` : name, avatar: '🧑' };
}

function renderHeader() {
  const { accuracy, opening } = review;

  els.accWhite.textContent = `${accuracy.white}%`;
  els.accBlack.textContent = `${accuracy.black}%`;
  els.accWhite.style.color = accuracyColor(accuracy.white);
  els.accBlack.style.color = accuracyColor(accuracy.black);
  els.ratingWhite.textContent = `~${accuracy.whiteRating} Elo`;
  els.ratingBlack.textContent = `~${accuracy.blackRating} Elo`;
  els.ratingWhite.title = els.ratingBlack.title = 'Elo estimado a partir de la precisión';

  // El nombre se recorta con puntos suspensivos si no cabe; el completo queda
  // en el tooltip.
  els.openingName.textContent = opening?.name
    ? `${opening.eco} · ${opening.name}`
    : 'Apertura desconocida';
  els.openingName.title = els.openingName.textContent;

  const whiteCard = playerCardFor('white');
  const blackCard = playerCardFor('black');

  const bottomIsWhite = orientation === 'white';
  const bottom = bottomIsWhite ? whiteCard : blackCard;
  const top = bottomIsWhite ? blackCard : whiteCard;

  els.bottomName.textContent = bottom.name;
  els.bottomAvatar.textContent = bottom.avatar;
  els.topName.textContent = top.name;
  els.topAvatar.textContent = top.avatar;

  const whiteMeta = `Precisión ${accuracy.white}%`;
  const blackMeta = `Precisión ${accuracy.black}%`;
  els.bottomMeta.textContent = bottomIsWhite ? whiteMeta : blackMeta;
  els.topMeta.textContent = bottomIsWhite ? blackMeta : whiteMeta;
}

function accuracyColor(value) {
  if (value >= 85) return 'var(--c-best)';
  if (value >= 70) return 'var(--c-excellent)';
  if (value >= 55) return 'var(--c-inaccuracy)';
  return 'var(--c-mistake)';
}

/** Franja superior con el resultado final, como la de chess.com. */
function renderResultBar() {
  const { result, termination } = review;
  if (!result) {
    els.resultBar.hidden = true;
    return;
  }
  const label = TERMINATION_LABEL[termination];
  els.resultBar.innerHTML = label ? `${result} <span class="term">· ${label}</span>` : result;
  els.resultBar.hidden = false;
}

// ---------------------------------------------------------------------------
// Gráfico de evaluación
// ---------------------------------------------------------------------------

// El viewBox se ajusta al tamaño real del <svg> en cada render (y al cambiar
// de tamaño), así `preserveAspectRatio="none"` no deforma marcas ni trazos.
const GRAPH = { width: 520, height: 72, cap: 10 };

function renderGraph() {
  const values = review.graph ?? [];
  if (values.length < 2) return;

  const rect = els.graph.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    GRAPH.width = Math.round(rect.width);
    GRAPH.height = Math.round(rect.height);
  }

  const { width: W, height: H, cap } = GRAPH;
  const x = (i) => (i / (values.length - 1)) * W;
  // Ventaja de las blancas hacia arriba; se rellena en blanco hacia abajo, así
  // el área clara crece cuando las blancas mandan (como en chess.com).
  const y = (v) => H / 2 - (Math.max(-cap, Math.min(cap, v)) / cap) * (H / 2);

  const points = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `0,${H} ${points} ${W},${H}`;

  // Marcas en los errores importantes.
  const marks = review.moves
    .filter((m) => ['blunder', 'mistake', 'miss'].includes(m.classification))
    .map((m) => {
      const info = classInfo(m.classification);
      return `<circle cx="${x(m.ply).toFixed(1)}" cy="${y(values[m.ply] ?? 0).toFixed(1)}"
                r="3.2" fill="${info.color}" stroke="#21201d" stroke-width="1"/>`;
    })
    .join('');

  els.graph.setAttribute('viewBox', `0 0 ${W} ${H}`);
  els.graph.innerHTML = `
    <polygon points="${area}" fill="#e8e6e3"/>
    <line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#8a8784" stroke-width=".5" stroke-dasharray="3 3"/>
    <polyline points="${points}" fill="none" stroke="#9aa0a6" stroke-width=".8"/>
    ${marks}
    <line id="graph-cursor" x1="0" y1="0" x2="0" y2="${H}" stroke="#81b64c" stroke-width="1.5" opacity="0"/>
  `;
}

function updateGraphCursor() {
  const line = els.graph.querySelector('#graph-cursor');
  const values = review.graph ?? [];
  if (!line || values.length < 2) return;

  const x = (cursor / (values.length - 1)) * GRAPH.width;
  line.setAttribute('x1', x);
  line.setAttribute('x2', x);
  line.setAttribute('opacity', '1');
}

new ResizeObserver(() => {
  if (!review) return;
  renderGraph();
  updateGraphCursor();
}).observe(els.graph);

els.graph.addEventListener('click', (e) => {
  const values = review.graph ?? [];
  if (values.length < 2) return;

  const rect = els.graph.getBoundingClientRect();
  const ratio = (e.clientX - rect.left) / rect.width;
  goTo(Math.round(ratio * (values.length - 1)), USER_NAV);
});

// ---------------------------------------------------------------------------
// Lista de jugadas
// ---------------------------------------------------------------------------

function badgeHtml(classification) {
  const info = classInfo(classification);
  return `<span class="badge" style="background:${info.color}" title="${info.label}">${info.symbol}</span>`;
}

function renderMoveList() {
  const moves = review.moves;
  let html = '';

  for (let i = 0; i < moves.length; i += 2) {
    const white = moves[i];
    const black = moves[i + 1];
    html += '<div class="mv-row">';
    html += `<div class="num">${i / 2 + 1}.</div>`;
    html += `<div class="mv" data-ply="${white.ply}">${badgeHtml(white.classification)}${white.san}</div>`;
    html += black
      ? `<div class="mv" data-ply="${black.ply}">${badgeHtml(black.classification)}${black.san}</div>`
      : '<div></div>';
    html += '</div>';
  }

  els.movelist.innerHTML = html;
}

els.movelist.addEventListener('click', (e) => {
  const cell = e.target.closest('.mv[data-ply]');
  if (cell) goTo(Number(cell.dataset.ply), USER_NAV);
});

// ---------------------------------------------------------------------------
// Resumen y momentos clave
// ---------------------------------------------------------------------------

function renderCounts() {
  const { counts } = review;

  els.counts.innerHTML = CLASSIFICATION_ORDER
    .filter((key) => counts.w[key] > 0 || counts.b[key] > 0)
    .map((key) => {
      const info = classInfo(key);
      const w = counts.w[key] ?? 0;
      const b = counts.b[key] ?? 0;
      return `
        <div class="count-row">
          <span class="n ${w === 0 ? 'zero' : ''}" style="${w ? `color:${info.color}` : ''}">${w}</span>
          <span class="name">${badgeHtml(key)} ${info.label}</span>
          <span class="n ${b === 0 ? 'zero' : ''}" style="${b ? `color:${info.color}` : ''}">${b}</span>
        </div>`;
    })
    .join('');
}

function renderMoments() {
  const moments = review.keyMoments ?? [];
  if (moments.length === 0) {
    els.momentsCard.hidden = true;
    els.momentsTab.hidden = true;
    return;
  }

  els.moments.innerHTML = moments.map((m) => {
    const number = Math.ceil(m.ply / 2);
    const dots = m.color === 'w' ? '.' : '...';
    return `
      <div class="moment" data-ply="${m.ply}">
        ${badgeHtml(m.classification)}
        <span class="txt"><b>${number}${dots}${m.san}</b> — ${m.comment}</span>
      </div>`;
  }).join('');
}

els.moments.addEventListener('click', (e) => {
  const row = e.target.closest('.moment[data-ply]');
  if (row) goTo(Number(row.dataset.ply), USER_NAV);
});

// ---------------------------------------------------------------------------
// Pestañas del panel (Análisis · Resumen · Momentos)
// ---------------------------------------------------------------------------

function showTab(name) {
  for (const tab of document.querySelectorAll('.ap-tab')) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const pane of document.querySelectorAll('[data-pane]')) {
    pane.hidden = pane.dataset.pane !== name;
  }
  if (name === 'analysis') {
    highlightActive();
    syncCoachMore();
  }
}

for (const tab of document.querySelectorAll('.ap-tab')) {
  tab.addEventListener('click', () => showTab(tab.dataset.tab));
}

// ---------------------------------------------------------------------------
// Burbuja del "coach" (motor de recomendación)
// ---------------------------------------------------------------------------

/**
 * Título corto de la burbuja.
 *
 * - Si la jugada era la mejor (o brillante/excelente): se elogia.
 * - Si la jugada tiene un error real (imprecisión o peor) Y el motor registró
 *   una alternativa: se señala esa alternativa — este es justo el caso que
 *   motivó el rediseño ("con esa jugada el motor decía que había una mejor").
 * - En cualquier otro caso (buena, de libro, forzada...) no hay nada que
 *   reprochar ni que sugerir, así que solo se nombra la jugada y su categoría.
 */
function coachHeadline(move) {
  const info = classInfo(move.classification);
  const playedGlyph = sanWithGlyph(move.san, move.color);

  if (PRAISE_CLASSES.has(move.classification)) {
    return `${playedGlyph} es la mejor jugada`;
  }
  if (ISSUE_CLASSES.has(move.classification) && move.bestMoveSan) {
    return `${sanWithGlyph(move.bestMoveSan, move.color)} era la mejor jugada`;
  }
  return `${playedGlyph} · ${info.label}`;
}

function updateCoachDetail(move) {
  const parts = [`Evaluación: <b>${move.evalAfterText}</b>`];
  if (ISSUE_CLASSES.has(move.classification) && move.bestPv) {
    parts.push(`<span class="pv">${move.bestPv}</span>`);
  }
  els.coachDetail.innerHTML = parts.join(' &nbsp;·&nbsp; ');
  els.coachDetail.title = els.coachDetail.textContent;
  els.coachDetail.hidden = false;
}

// ---------------------------------------------------------------------------
// Comentario plegable: por defecto se ven ~2 líneas de comentario y una de
// evaluación/variante. "Ver más" despliega todo y se recuerda entre jugadas.
// ---------------------------------------------------------------------------

let coachExpanded = false;

function syncCoachMore() {
  els.coachBubble.classList.toggle('expanded', coachExpanded);
  const overflowing = coachExpanded
    || els.coachSub.scrollHeight > els.coachSub.clientHeight + 1
    || (!els.coachDetail.hidden && els.coachDetail.scrollWidth > els.coachDetail.clientWidth + 1);
  els.coachMore.hidden = !overflowing;
  els.coachMore.textContent = coachExpanded ? 'Ver menos' : 'Ver más';
  els.coachMore.setAttribute('aria-expanded', String(coachExpanded));
}

els.coachMore.addEventListener('click', () => {
  coachExpanded = !coachExpanded;
  syncCoachMore();
  // La lista se acorta o alarga: que la jugada activa siga a la vista.
  highlightActive();
});

function updateCoach(move) {
  if (!move) {
    els.coachBadge.style.background = 'var(--border)';
    els.coachBadge.textContent = '';
    els.coachTitle.textContent = 'Posición inicial';
    els.coachSub.textContent = 'Usa las flechas ← → para recorrer la partida.';
    els.coachDetail.hidden = true;
    els.coachResultPill.hidden = true;
    syncCoachMore();
    return;
  }

  const info = classInfo(move.classification);
  els.coachBadge.style.background = info.color;
  els.coachBadge.textContent = info.symbol;
  els.coachTitle.textContent = coachHeadline(move);
  // El motivo concreto (`explanation`) solo existe cuando es verificable con
  // el propio tablero (mate, pieza que se gana o se pierde limpiamente); si
  // no lo hay, se cae al comentario general en vez de inventar un motivo.
  els.coachSub.textContent = move.explanation ?? move.comment;
  els.coachSub.title = els.coachSub.textContent;

  updateCoachDetail(move);
  syncCoachMore();

  const isLastMove = cursor === review.moves.length;
  if (isLastMove && review.result) {
    els.coachResultPill.textContent = review.result;
    els.coachResultPill.hidden = false;
  } else {
    els.coachResultPill.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Navegación
// ---------------------------------------------------------------------------

function moveLabel(move) {
  const number = Math.ceil(move.ply / 2);
  const dots = move.color === 'w' ? '.' : '...';
  return `${number}${dots}${sanWithGlyph(move.san, move.color)}`;
}

function updateMoveScrub() {
  const moves = review.moves;
  const current = cursor > 0 ? moves[cursor - 1] : null;
  const prev = cursor > 1 ? moves[cursor - 2] : null;
  const next = cursor < moves.length ? moves[cursor] : null;

  els.scrubCurrent.textContent = current ? moveLabel(current) : 'Inicio';
  els.scrubPrev.textContent = prev ? moveLabel(prev) : '';
  els.scrubNext.textContent = next ? moveLabel(next) : '';
}

function updateActNext() {
  const atEnd = cursor >= review.moves.length;
  els.actNext.textContent = atEnd ? 'Volver al inicio' : 'Siguiente';
}

/** Flecha + circulo verdes sobre la jugada recomendada, si se pidió verla. */
function bestMoveShapes(move) {
  if (!showBestOverlay || !move?.bestMoveUci || move.bestMoveUci === move.uci) return [];
  const [orig, dest] = uciToSquares(move.bestMoveUci);
  return [
    { orig, dest, brush: 'green' },
    { orig: dest, brush: 'green' },
  ];
}

function goTo(ply, { sound = false } = {}) {
  const max = review.moves.length;
  const from = cursor;
  cursor = Math.max(0, Math.min(max, ply));

  // Un sonido por navegación; uno nuevo corta al anterior (audio.js), así que
  // pulsar o mantener → deprisa nunca encola sonidos.
  if (sound) {
    audio.play(reviewNavSoundKey({
      from,
      to: cursor,
      moves: soundMoves,
      end: review.result ? { result: review.result, termination: review.termination } : null,
      perspective: review.playerColor ?? null,
    }));
  }

  const move = cursor > 0 ? review.moves[cursor - 1] : null;
  const fen = move ? move.fenAfter : START_FEN;

  board.set({
    fen,
    lastMove: move ? uciToSquares(move.uci) : undefined,
  });
  board.setAutoShapes(bestMoveShapes(move));

  updateEvalBar(move);
  updateCoach(move);
  updateMoveScrub();
  updateActNext();
  updateGraphCursor();
  highlightActive();
}

function updateEvalBar(move) {
  // Sin jugada seleccionada, la barra queda a la mitad.
  const value = move ? move.graphValue : 0;
  const ratio = (Math.max(-GRAPH.cap, Math.min(GRAPH.cap, value)) + GRAPH.cap) / (2 * GRAPH.cap);
  const percent = orientation === 'white' ? ratio * 100 : (1 - ratio) * 100;
  els.evalbarWhite.style.height = `${percent}%`;
  els.evalbarWhite.style.background = orientation === 'white' ? '#f0f0f0' : '#f0f0f0';
}

function highlightActive() {
  for (const cell of els.movelist.querySelectorAll('.mv')) {
    cell.classList.toggle('active', Number(cell.dataset.ply) === cursor);
  }
  // Se desplaza solo la lista, no la página: `scrollIntoView` también movería
  // la ventana y, en móvil, saltaría por encima del tablero al cargar.
  const active = els.movelist.querySelector('.mv.active');
  if (!active) return;
  const list = els.movelist.getBoundingClientRect();
  const cell = active.getBoundingClientRect();
  if (cell.top < list.top) els.movelist.scrollTop -= list.top - cell.top;
  else if (cell.bottom > list.bottom) els.movelist.scrollTop += cell.bottom - list.bottom;
}

/** Salta al siguiente (o anterior) momento a mejorar, desde el cursor actual. */
function jumpToNextIssue(dir = 1) {
  const moves = review.moves;
  if (!moves.length) return;

  for (let step = 1, i = cursor; step <= moves.length; step++) {
    i += dir;
    if (i < 1) i = moves.length;
    if (i > moves.length) i = 1;
    if (ISSUE_CLASSES.has(moves[i - 1].classification)) {
      goTo(i, USER_NAV);
      return;
    }
  }
}

function buildLegendHtml() {
  return CLASSIFICATION_ORDER.map((key) => {
    const info = classInfo(key);
    return `<div class="legend-row">${badgeHtml(key)} <b>${info.label}</b></div>`;
  }).join('');
}

$('#nav-first').addEventListener('click', () => goTo(0, USER_NAV));
$('#nav-prev').addEventListener('click', () => goTo(cursor - 1, USER_NAV));
$('#nav-next').addEventListener('click', () => goTo(cursor + 1, USER_NAV));
$('#nav-last').addEventListener('click', () => goTo(review.moves.length, USER_NAV));

els.scrubPrev.addEventListener('click', () => goTo(cursor - 1, USER_NAV));
els.scrubNext.addEventListener('click', () => goTo(cursor + 1, USER_NAV));

$('#nav-flip').addEventListener('click', () => {
  orientation = orientation === 'white' ? 'black' : 'white';
  board.set({ orientation });
  renderHeader();
  goTo(cursor);
});

els.actLegend.addEventListener('click', () => {
  const show = els.legendPop.hidden;
  if (show) els.legendPop.innerHTML = buildLegendHtml();
  els.legendPop.hidden = !show;
  els.actLegend.classList.toggle('active', show);
});

els.actToggleBest.addEventListener('click', () => {
  showBestOverlay = !showBestOverlay;
  els.actToggleBestLabel.textContent = showBestOverlay ? 'Ocultar' : 'Mostrar';
  els.actToggleBest.classList.toggle('active', showBestOverlay);
  const move = cursor > 0 ? review.moves[cursor - 1] : null;
  board.setAutoShapes(bestMoveShapes(move));
});

els.actJumpIssue.addEventListener('click', () => jumpToNextIssue(1));

els.actNext.addEventListener('click', () => {
  goTo(cursor >= review.moves.length ? 0 : cursor + 1, USER_NAV);
});

document.addEventListener('keydown', (e) => {
  if (!review) return;
  const keys = {
    ArrowLeft: () => goTo(cursor - 1, USER_NAV),
    ArrowRight: () => goTo(cursor + 1, USER_NAV),
    Home: () => goTo(0, USER_NAV),
    End: () => goTo(review.moves.length, USER_NAV),
  };
  if (keys[e.key]) {
    e.preventDefault();
    keys[e.key]();
  }
});

// ---------------------------------------------------------------------------
// Arranque
//
// Va al FINAL del módulo a propósito: tiene `await` de nivel superior y, si
// estuviera arriba, `render()` se ejecutaría antes de que las constantes
// declaradas más abajo (como GRAPH) estuvieran inicializadas, y fallaría con un
// error de zona muerta temporal.
// ---------------------------------------------------------------------------

try {
  els.loadingSub.textContent = 'Evaluando cada posición con Stockfish…';

  review = await api.streamReview(gameId, {
    onProgress: ({ done, total }) => {
      const pct = total ? Math.round((done / total) * 100) : 0;
      els.progressBar.style.width = `${pct}%`;
      els.progressText.textContent = `${done} / ${total} posiciones`;
    },
  });

  els.loading.hidden = true;
  els.review.hidden = false;
  render();
} catch (err) {
  console.error('Fallo al preparar la revisión:', err);
  els.loading.hidden = true;
  els.review.hidden = true;
  els.errorBox.hidden = false;
  els.errorText.textContent = err.message;
}
