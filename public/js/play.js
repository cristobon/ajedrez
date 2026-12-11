import { Chess } from '/vendor/chess.js';
import { api } from '/js/api.js';
import { createBoard, destsToMap, uciToSquares, capturedFromFen, capturedText, askPromotion, COLOR_NAME } from '/js/board.js';
import { audio } from '/js/audio.js';
import { mountSoundControl } from '/js/sound-control.js';
import {
  liveMoveSoundKey, basicMoveSoundKey, gameEndSoundKey, moveEventId, gameEndEventId, classificationSoundKey,
} from '/js/sound-events.js';
import {
  createHintController, evalForPlayer, alternativeNote, hintShapes,
  shouldAutoAnalyze, loadHintVisible, saveHintVisible,
} from '/js/hint-state.js';
import { canMoveNow, movableColor, toggleDisabled, engineShouldMove } from '/js/manual-mode.js';
import { classInfo, CLASSIFICATION_ORDER } from '/js/classifications.js';
import {
  createCoachController, historyRecords, moveKey, moveLabel, lineSans, isBad, needsTraining,
  createTrainerSession, trainerStartTrying, trainerAttempt, trainerHint, trainerReveal,
  buildCoachSummary, evalTextFor, loadCoachPrefs, saveCoachPrefs,
} from '/js/coach-state.js';
import { createExplorer } from '/js/coach-explorer.js';

const $ = (sel) => document.querySelector(sel);

const gameId = new URLSearchParams(location.search).get('id');
if (!gameId) location.href = '/';

const els = {
  board: $('#board'),
  status: $('#status-pill'),
  movelist: $('#movelist'),
  title: $('#game-title'),
  topName: $('#top-name'),
  bottomName: $('#bottom-name'),
  topCaptured: $('#top-captured'),
  bottomCaptured: $('#bottom-captured'),
  flip: $('#flip'),
  resign: $('#resign'),
  restart: $('#restart'),
  endRestart: $('#end-restart'),
  pgn: $('#pgn'),
  modal: $('#end-modal'),
  endTitle: $('#end-title'),
  endReason: $('#end-reason'),
  endReview: $('#end-review'),
  sideButtons: [...document.querySelectorAll('#side-picker [data-color]')],
  manualToggle: $('#manual-toggle'),
  manualState: $('#manual-state'),
  hintToggle: $('#hint-toggle'),
  hintState: $('#hint-state'),
  hintPanel: $('#hint-panel'),
  hintBody: $('#hint-body'),
  coachToggle: $('#coach-toggle'),
  coachState: $('#coach-state'),
  trainerToggle: $('#trainer-toggle'),
  trainerState: $('#trainer-state'),
  coachCard: $('#coach-card'),
  coachSummary: $('#coach-summary'),
  endCoach: $('#end-coach'),
  summaryModal: $('#summary-modal'),
  summaryBody: $('#summary-body'),
  summaryClose: $('#summary-close'),
};

const state = {
  playerColor: 'white',
  orientation: 'white',
  chess: new Chess(),
  // Se lleva aparte del tablero porque `chess.load(fen)` restaura la posición
  // pero borra el historial, y la partida se recarga siempre desde un FEN.
  moves: [],
  lastMove: undefined,
  busy: false,
  over: false,
  // Modo "rival manual": el jugador mueve los dos bandos y el motor no
  // responde. Lo guarda el servidor; esto es solo su reflejo.
  manual: false,
  // Mientras se cambia el modo no se puede mover: el servidor aún no lo sabe.
  switching: false,
  // Grupos de jugadas deshechas que la flecha derecha puede rehacer. Lo guarda
  // el servidor; esto es su reflejo para no llamar en balde.
  redoCount: 0,
  // Panel "Mejor jugada" visible (y analizando solo). Preferencia del usuario,
  // no de la partida: se recuerda entre recargas.
  hintVisible: loadHintVisible(),
  // Jugadas propias del historial (las que valora el entrenador).
  coachRecords: [],
  // Entrenador: `feedback` valora cada jugada propia; `trainer` convierte los
  // errores en un ejercicio antes de dar la solución. Preferencias del
  // usuario, como el sonido.
  coachPrefs: loadCoachPrefs(),
};

// Jugadas hechas por el usuario en esta sesión. En modo manual mueve los dos
// bandos, así que no basta con mirar el color para saber cuáles son suyas.
const userMoveKeys = new Set();

// Estado de la tarjeta del entrenador que no es del análisis en sí.
const coachUi = {
  expanded: null,          // clave de la jugada con "¿Por qué era mejor?" abierto
  sessions: new Map(),     // clave → sesión del modo entrenador
  attempt: null,           // AbortController del intento en curso
  explorerKey: null,       // jugada que se está explorando
  summaryOpen: false,
  summaryLoading: false,
  lastMoveCount: -1,       // para auto-desplazar la lista solo con jugadas nuevas
};

let board;

// Deshacer o reiniciar vuelve a pasar por números de jugada ya usados. El audio
// no repite un mismo identificador, así que cada "rama" de la partida lleva el
// suyo: sin esto, rehacer la misma jugada (o un nuevo final) no sonaría.
let soundBranch = 0;
const soundScope = () => `${gameId}.${soundBranch}`;

// Panel "Mejor jugada": su estado vive aparte de la partida y solo se pinta
// encima del tablero; nunca mueve piezas ni toca el historial.
const hint = createHintController({
  fetchHint: ({ signal }) => api.hint(gameId, { signal }),
  onChange: () => renderHint(),
});

// Entrenador: valora las jugadas propias en el servidor (que analiza con
// Stockfish a fuerza completa) y avisa al llegar cada resultado. Nunca toca
// el estado de la partida.
let coachFrame = 0;
const coach = createCoachController({
  evaluate: ({ moves, uci, signal }) => api.coachEvaluate({ moves, uci }, { signal }),
  onChange: () => {
    // Varias respuestas seguidas se pintan una sola vez.
    if (coachFrame) return;
    coachFrame = requestAnimationFrame(() => {
      coachFrame = 0;
      renderCoach();
      renderMoves();
      if (coachUi.summaryOpen) renderSummary();
    });
  },
  onResult: (key, result) => onCoachResult(key, result),
});

const explorer = createExplorer({
  root: $('#explorer'),
  onClose: () => {
    coachUi.attempt?.abort();
    coachUi.attempt = null;
    coachUi.explorerKey = null;
    // Un ejercicio a medias vuelve a "intentarlo" desde la tarjeta.
    for (const [key, session] of coachUi.sessions) {
      if (session.phase === 'trying') coachUi.sessions.set(key, { ...session, phase: 'prompt' });
    }
    renderCoach();
  },
  onAttempt: (uci, san) => onTrainerAttempt(uci, san),
});

mountSoundControl($('#sound-slot'), audio);

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function playerTurn() {
  return state.playerColor === 'white' ? 'w' : 'b';
}

function canMove() {
  return canMoveNow({ ...state, turn: state.chess.turn() });
}

/**
 * Solo se pueden mover las piezas propias, y solo cuando toca. En modo manual
 * se pueden coger las de los dos bandos, pero los destinos legales (chess.js)
 * solo existen para el que tiene el turno.
 */
function movableConfig() {
  const allowed = canMove();
  return {
    free: false,
    color: allowed ? movableColor(state) : undefined,
    dests: allowed ? legalDests() : new Map(),
    showDests: true,
    events: { after: onUserMove },
  };
}

function legalDests() {
  const dests = new Map();
  for (const move of state.chess.moves({ verbose: true })) {
    if (!dests.has(move.from)) dests.set(move.from, []);
    dests.get(move.from).push(move.to);
  }
  return dests;
}

function syncBoard() {
  // Una recomendación solo vale para la posición en la que se pidió.
  hint.sync(state.chess.fen());
  syncCoach();
  board.set({
    fen: state.chess.fen(),
    turnColor: COLOR_NAME[state.chess.turn()],
    lastMove: state.lastMove,
    check: state.chess.isCheck() ? COLOR_NAME[state.chess.turn()] : false,
    movable: movableConfig(),
  });
  renderCaptured();
  renderMoves();
  renderStatus();
  renderManual();
  renderSide();
  refreshHint();
}

/** Analiza sola la posición si toca, y pinta el panel. */
function refreshHint() {
  if (shouldAutoAnalyze({ visible: state.hintVisible, over: state.over, canMove: canMove() })) {
    // Si ya está analizada (o en ello) no repite: el controlador deduplica.
    hint.request(state.chess.fen());
  }
  renderHint();
}

function renderManual() {
  els.manualToggle.checked = state.manual;
  els.manualToggle.disabled = toggleDisabled(state);
  els.manualState.textContent = state.manual ? 'Activado' : 'Desactivado';
  els.manualState.classList.toggle('on', state.manual);
}

function renderCaptured() {
  const { w, b, balance } = capturedFromFen(state.chess.fen());
  const playerIsWhite = state.playerColor === 'white';

  // Abajo siempre va el jugador.
  const bottom = playerIsWhite ? w : b;
  const top = playerIsWhite ? b : w;
  const bottomBalance = playerIsWhite ? balance : -balance;

  const suffix = (value) => (value > 0 ? ` <span class="material">+${value}</span>` : '');
  els.bottomCaptured.innerHTML = capturedText(bottom) + suffix(bottomBalance);
  els.topCaptured.innerHTML = capturedText(top) + suffix(-bottomBalance);
}

function renderMoves() {
  const history = state.moves;
  if (history.length === 0) {
    els.movelist.innerHTML = '<div class="faint small" style="padding:.75rem 1rem">Sin jugadas todavía.</div>';
    coachUi.lastMoveCount = 0;
    return;
  }

  // Las jugadas propias llevan su valoración y se pueden pulsar para ver su
  // feedback; las de Stockfish no se valoran.
  const own = new Map(state.coachRecords.map((r) => [r.ply, r]));
  const focused = state.coachPrefs.feedback ? coach.view().record?.key : null;
  const cell = (ply) => {
    const san = escapeHtml(history[ply - 1]);
    const record = state.coachPrefs.feedback ? own.get(ply) : null;
    if (!record) return `<div class="mv empty">${san}</div>`;
    const status = coach.statusOf(record.key);
    const result = coach.resultOf(record.key);
    let badge = '';
    if (result) {
      const info = classInfo(result.classification);
      badge = `<span class="badge" style="background:${info.color}" title="${escapeHtml(info.label)}">${escapeHtml(info.symbol)}</span>`;
    } else if (status === 'loading' || status === 'queued') {
      badge = '<span class="coach-dot" title="Analizando…"></span>';
    }
    const active = record.key === focused ? ' active' : '';
    return `<button type="button" class="mv coach-mv${active}" data-coach-key="${escapeHtml(record.key)}"
      aria-label="Ver la valoración de ${escapeHtml(moveLabel(record))}">${san}${badge}</button>`;
  };

  let html = '';
  for (let i = 0; i < history.length; i += 2) {
    html += '<div class="mv-row">';
    html += `<div class="num">${i / 2 + 1}.</div>`;
    html += cell(i + 1);
    html += history[i + 1] ? cell(i + 2) : '<div></div>';
    html += '</div>';
  }
  const scrollTop = els.movelist.scrollTop;
  els.movelist.innerHTML = html;
  // Solo se baja al final cuando hay jugadas nuevas: un análisis que llega no
  // debe mover la lista que el usuario está mirando.
  if (history.length !== coachUi.lastMoveCount) els.movelist.scrollTop = els.movelist.scrollHeight;
  else els.movelist.scrollTop = scrollTop;
  coachUi.lastMoveCount = history.length;
}

function renderStatus() {
  const pill = els.status;
  pill.className = 'status-pill';

  if (state.over) {
    pill.classList.add('over');
    pill.textContent = 'Partida terminada';
  } else if (state.busy && !state.manual) {
    pill.classList.add('thinking');
    pill.textContent = 'Stockfish está pensando…';
  } else if (state.manual) {
    pill.classList.add('your-turn');
    const side = state.chess.turn() === 'w' ? 'blancas' : 'negras';
    pill.textContent = `${state.chess.isCheck() ? '¡Jaque! ' : ''}Manual · mueven ${side}`;
  } else if (state.chess.turn() === playerTurn()) {
    pill.classList.add('your-turn');
    pill.textContent = state.chess.isCheck() ? '¡Jaque! Te toca' : 'Te toca';
  } else {
    pill.textContent = 'Turno de Stockfish';
  }
}

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function renderHint() {
  const { status, result, error, shown } = hint.state;
  const body = els.hintBody;

  els.hintToggle.checked = state.hintVisible;
  els.hintState.textContent = state.hintVisible ? 'Activado' : 'Desactivado';
  els.hintState.classList.toggle('on', state.hintVisible);
  els.hintPanel.hidden = !state.hintVisible;

  if (!state.hintVisible) {
    body.innerHTML = '';
  } else if (state.over || result?.over) {
    body.hidden = false;
    body.innerHTML = '<p class="hint-msg">La partida ha terminado: no hay jugada que recomendar.</p>';
  } else if (status === 'loading') {
    body.hidden = false;
    body.innerHTML = '<p class="hint-msg">Analizando posición…</p>';
  } else if (status === 'error') {
    body.hidden = false;
    body.innerHTML = `<p class="hint-msg hint-error">No se pudo analizar la posición. ${escapeHtml(error)}</p>
      <div class="hint-actions"><button class="btn btn-sm" data-hint="retry">Reintentar</button></div>`;
  } else if (status === 'ready' && result?.bestMove) {
    const ev = evalForPlayer(result.eval, state.playerColor);
    const alt = result.alternative;
    body.hidden = false;
    body.innerHTML = `
      <div class="hint-move">Jugada recomendada: <strong>${escapeHtml(result.bestMove.san)}</strong></div>
      <div class="hint-eval">
        Evaluación: <strong>${escapeHtml(ev.text)}</strong>
        <span class="faint">(desde blancas)</span> · ${escapeHtml(ev.label)}
      </div>
      <p class="hint-text">${escapeHtml(result.explanation)}</p>
      ${alt ? `<p class="hint-alt">Alternativa: <strong>${escapeHtml(alt.san)}</strong>
        (${escapeHtml(evalForPlayer(alt.eval, state.playerColor).text)}), ${alternativeNote(alt.gap)}.
        ${alt.explanation ? escapeHtml(alt.explanation) : ''}</p>` : ''}
      <div class="hint-actions">
        <button class="btn btn-sm" data-hint="show" ${shown ? 'disabled' : ''}>Ver en el tablero</button>
        <button class="btn btn-sm" data-hint="hide" ${shown ? '' : 'disabled'}>Ocultar</button>
      </div>`;
  } else if (state.busy && !state.manual) {
    body.hidden = false;
    body.innerHTML = '<p class="hint-msg">Esperando la jugada de Stockfish…</p>';
  } else {
    body.hidden = true;
    body.innerHTML = '';
  }

  if (board) {
    // Solo la recomendación de la posición que hay en el tablero: mientras se
    // analiza otra, `result` es null y no queda ninguna marca vieja.
    const current = shown && state.hintVisible && !state.over && status === 'ready'
      && result?.fen === state.chess.fen() ? result.bestMove : null;
    const { shapes, squares } = hintShapes(current);
    board.setAutoShapes(shapes);
    board.set({ highlight: { custom: squares } });
  }
}

// ---------------------------------------------------------------------------
// Entrenador
//
// Todo lo de aquí solo LEE la partida: el análisis se pide al servidor con el
// historial y la jugada, y la exploración ocurre en otro tablero. La partida
// real solo cambia si el usuario pulsa "Deshacer jugada", que es el mismo
// deshacer de siempre.
// ---------------------------------------------------------------------------

/** Jugadas propias del historial: las del bando del jugador y las que movió él en modo manual. */
function ownMoveRecords() {
  const own = playerTurn();
  return historyRecords(state.moves, Chess).filter((r) => r.color === own || userMoveKeys.has(r.key));
}

/** Ajusta el entrenador al historial actual y pide la valoración de la última jugada propia. */
function syncCoach() {
  state.coachRecords = ownMoveRecords();
  coach.sync(state.coachRecords);

  const present = new Set(state.coachRecords.map((r) => r.key));
  // La exploración y los ejercicios pertenecen a una jugada: si se deshizo, fuera.
  if (coachUi.explorerKey && !present.has(coachUi.explorerKey)) explorer.close();
  for (const key of coachUi.sessions.keys()) if (!present.has(key)) coachUi.sessions.delete(key);

  const latest = state.coachRecords.at(-1);
  if (state.coachPrefs.feedback && latest) coach.request(latest, { urgent: true });
}

/** Llega la valoración de la última jugada propia (una sola vez por jugada). */
function onCoachResult(key, result) {
  if (!state.coachPrefs.feedback) return;
  if (state.coachPrefs.trainer && needsTraining(result) && !coachUi.sessions.has(key)) {
    coachUi.sessions.set(key, createTrainerSession(key));
  }
  // Mismo control de sonido que el resto: si está silenciado, no suena.
  const sound = classificationSoundKey(result.classification);
  if (sound) audio.play(sound, { eventId: `coach.${soundScope()}.${key}` });
}

const TAG_LABELS = {
  onlyMove: 'Única jugada',
  bestDefense: 'Mejor defensa',
  equivalent: 'Equivalente a la mejor',
};

function badgeHtml(classification) {
  const info = classInfo(classification);
  return `<span class="badge coach-badge" style="background:${info.color}" aria-hidden="true">${escapeHtml(info.symbol)}</span>`;
}

/** Evaluación antes → después, vista por quien hizo la jugada. */
function coachEvalLine(r) {
  const after = r.evalAfterText === '#' || r.evalAfterText === '½-½' ? r.evalAfterText : evalTextFor(r.evalAfter, r.color);
  return `${evalTextFor(r.evalBefore, r.color)} → ${after}`;
}

function canUndoFromCoach(isLatest) {
  return isLatest && !state.busy && !state.switching && state.moves.length > 0;
}

function feedbackHtml(r, { record, isLatest, session }) {
  const f = r.feedback;
  const info = classInfo(r.classification);
  const bad = isBad(r.classification);
  const label = escapeHtml(moveLabel(record));
  const expanded = coachUi.expanded === record.key;

  const chips = (r.tags ?? []).filter((t) => TAG_LABELS[t])
    .map((t) => `<span class="coach-chip">${TAG_LABELS[t]}</span>`).join('');

  let banner = '';
  if (session?.phase === 'solved' && session.lastAttempt) {
    const a = session.lastAttempt;
    banner = `<p class="coach-banner good">¡Bien encontrado! ${escapeHtml(a.san)} es ${escapeHtml(classInfo(a.classification).label.toLowerCase())}.</p>`;
  } else if (session?.phase === 'revealed') {
    banner = `<p class="coach-banner">Solución: <strong>${escapeHtml(r.best?.san ?? '')}</strong>.</p>`;
  }

  // En las jugadas buenas, el consejo solo si aporta algo de esta posición.
  const showTip = f.tip && (bad || r.tags?.includes('onlyMove') || r.tags?.includes('bestDefense'));

  const actions = [];
  if (bad && r.best && !r.best.isPlayed) {
    actions.push(`<button class="btn btn-sm" data-coach="why" aria-expanded="${expanded}">${expanded ? 'Ocultar explicación' : '¿Por qué era mejor?'}</button>`);
    actions.push('<button class="btn btn-sm" data-coach="explore">Ver la mejor jugada</button>');
    if (canUndoFromCoach(isLatest)) actions.push('<button class="btn btn-sm" data-coach="undo" title="Deshace tu jugada en la partida real (←)">Deshacer jugada</button>');
  }
  if (!isLatest) actions.push('<button class="btn btn-sm" data-coach="latest">Volver a la última</button>');

  return `
    <div class="coach-head">
      ${badgeHtml(r.classification)}
      <div class="coach-titles">
        <div class="coach-headline">${escapeHtml(f.headline)}</div>
        <div class="coach-sub">${label} · ${escapeHtml(info.label)} · ${escapeHtml(coachEvalLine(r))}${isLatest ? '' : ' · jugada anterior'}</div>
      </div>
      <button type="button" class="icon-btn coach-x" data-coach="dismiss" aria-label="Cerrar valoración" title="Cerrar">✕</button>
    </div>
    ${chips ? `<div class="coach-chips">${chips}</div>` : ''}
    ${banner}
    <p class="coach-text">${escapeHtml(f.explanation)}</p>
    ${bad && f.alternative ? `<p class="coach-alt">${escapeHtml(f.alternative)}${r.best?.line ? ` <span class="coach-line">${escapeHtml(r.best.line)}</span>` : ''}</p>` : ''}
    ${showTip ? `<p class="coach-tip">💡 ${escapeHtml(f.tip)}</p>` : ''}
    ${actions.length ? `<div class="coach-actions">${actions.join('')}</div>` : ''}
    ${expanded && f.why ? `<p class="coach-why">${escapeHtml(f.why)}</p>` : ''}`;
}

function trainerHtml(r, { record, session }) {
  const info = classInfo(r.classification);
  const hints = r.feedback.hints ?? [];
  const severe = r.classification === 'blunder' || r.classification === 'miss';
  let text = severe
    ? 'Tu jugada tiene un problema serio. ¿Encuentras algo mejor?'
    : 'Había una jugada mejor. ¿Quieres intentar encontrarla?';
  if (session.phase === 'trying') {
    text = `Mueve en el tablero de análisis. Intento ${session.attempts + 1} de 2.`;
    if (session.lastAttempt) {
      text = `${session.lastAttempt.san} tampoco lo arregla (${classInfo(session.lastAttempt.classification).label.toLowerCase()}). ${text}`;
    }
  }

  const shownHints = hints.slice(0, session.hintLevel)
    .map((h) => `<li>${escapeHtml(h.text)}</li>`).join('');

  const actions = [];
  if (session.phase === 'prompt') actions.push('<button class="btn btn-sm btn-primary" data-coach="try">Intentarlo</button>');
  if (session.hintLevel < hints.length) actions.push(`<button class="btn btn-sm" data-coach="hint">${session.hintLevel ? 'Otra pista' : 'Pista'}</button>`);
  actions.push('<button class="btn btn-sm" data-coach="reveal">Ver solución</button>');
  actions.push('<button class="btn btn-sm" data-coach="dismiss">Seguir jugando</button>');

  return `
    <div class="coach-head">
      ${badgeHtml(r.classification)}
      <div class="coach-titles">
        <div class="coach-headline">${escapeHtml(info.label)}</div>
        <div class="coach-sub">${escapeHtml(moveLabel(record))} · Modo entrenador</div>
      </div>
    </div>
    <p class="coach-text">${escapeHtml(text)}</p>
    ${shownHints ? `<ul class="coach-hints">${shownHints}</ul>` : ''}
    <div class="coach-actions">${actions.join('')}</div>`;
}

function renderCoach() {
  const prefs = state.coachPrefs;
  els.coachToggle.checked = prefs.feedback;
  els.coachState.textContent = prefs.feedback ? 'Activado' : 'Desactivado';
  els.coachState.classList.toggle('on', prefs.feedback);
  els.trainerToggle.checked = prefs.trainer;
  els.trainerToggle.disabled = !prefs.feedback;
  els.trainerState.textContent = prefs.trainer ? 'Activado' : 'Desactivado';
  els.trainerState.classList.toggle('on', prefs.trainer && prefs.feedback);

  const card = els.coachCard;
  if (!prefs.feedback) {
    card.hidden = true;
    card.innerHTML = '';
    return;
  }
  card.hidden = false;

  const { record, entry, isLatest, dismissed } = coach.view();
  card.dataset.key = record?.key ?? '';
  card.dataset.tone = '';
  if (!record) {
    card.innerHTML = '<p class="coach-msg">Haz tu jugada: Stockfish la valorará aquí.</p>';
    return;
  }

  const label = escapeHtml(moveLabel(record));
  const back = isLatest ? '' : '<div class="coach-actions"><button class="btn btn-sm" data-coach="latest">Volver a la última</button></div>';

  if (!entry || entry.status === 'queued' || entry.status === 'loading') {
    card.innerHTML = `<p class="coach-msg"><span class="coach-spinner" aria-hidden="true"></span>Analizando ${label}…</p>${back}`;
    return;
  }
  if (entry.status === 'error') {
    // Sin motor no hay valoración: se dice, no se inventa.
    card.dataset.tone = 'error';
    card.innerHTML = `<p class="coach-msg coach-error">No se pudo valorar ${label}. ${escapeHtml(entry.error)}</p>
      <div class="coach-actions"><button class="btn btn-sm" data-coach="retry">Reintentar</button>${isLatest ? '' : '<button class="btn btn-sm" data-coach="latest">Volver a la última</button>'}</div>`;
    return;
  }

  const r = entry.result;
  card.dataset.tone = r.feedback.tone;
  if (dismissed) {
    card.innerHTML = `<button type="button" class="coach-collapsed" data-coach="open">
      ${badgeHtml(r.classification)}<span>${label} · ${escapeHtml(r.feedback.headline)}</span><span class="faint">Ver</span></button>`;
    return;
  }

  const session = coachUi.sessions.get(record.key);
  if (prefs.trainer && session && (session.phase === 'prompt' || session.phase === 'trying')) {
    card.dataset.tone = 'trainer';
    card.innerHTML = trainerHtml(r, { record, session });
    return;
  }
  card.innerHTML = feedbackHtml(r, { record, isLatest, session });
}

/** Abre la línea recomendada (y la de la jugada real) en el tablero de exploración. */
function openBestLine(record, r, status) {
  if (!r.best) return;
  const played = [r.uci, ...(r.punish?.pv ?? [])];
  coachUi.explorerKey = record.key;
  explorer.openView({
    fen: r.fenBefore,
    orientation: state.orientation,
    title: `Mejor jugada: ${r.best.san}`,
    lines: {
      best: { moves: r.best.pv, sans: lineSans(r.fenBefore, r.best.pv, Chess) },
      played: { moves: played, sans: lineSans(r.fenBefore, played, Chess) },
    },
  });
  if (status) explorer.setStatus(status);
}

function currentCoachEntry() {
  const key = els.coachCard.dataset.key;
  const record = state.coachRecords.find((r) => r.key === key) ?? null;
  return { key, record, result: record ? coach.resultOf(key) : null };
}

function startTrainer(record, r) {
  let session = coachUi.sessions.get(record.key) ?? createTrainerSession(record.key);
  session = trainerStartTrying(session);
  coachUi.sessions.set(record.key, session);
  coachUi.explorerKey = record.key;
  explorer.openTry({
    fen: r.fenBefore,
    orientation: state.orientation,
    title: `Busca algo mejor que ${r.san}`,
    status: `Juegan las ${r.color === 'w' ? 'blancas' : 'negras'}.`,
  });
  const square = r.feedback.hints.find((h) => h.level <= session.hintLevel && h.square)?.square;
  if (square) explorer.highlightSquare(square);
  renderCoach();
}

/** Intento del modo entrenador: se valora con el mismo análisis, sin tocar la partida. */
async function onTrainerAttempt(uci, san) {
  const key = coachUi.explorerKey;
  const record = state.coachRecords.find((r) => r.key === key);
  const original = record ? coach.resultOf(key) : null;
  if (!record || !original || !coachUi.sessions.has(key)) return;

  explorer.setStatus(`Analizando ${san}…`);
  coachUi.attempt?.abort();
  const controller = new AbortController();
  coachUi.attempt = controller;

  let res;
  try {
    res = await api.coachEvaluate({ moves: record.movesBefore, uci }, { signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) return;
    coachUi.attempt = null;
    explorer.resetTry(`No se pudo analizar el intento: ${err.message}`);
    return;
  }
  if (controller.signal.aborted || coachUi.explorerKey !== key) return;
  coachUi.attempt = null;

  const session = trainerAttempt(coachUi.sessions.get(key), res);
  coachUi.sessions.set(key, session);
  const label = classInfo(res.classification).label.toLowerCase();

  if (session.phase === 'solved') {
    explorer.setStatus(`¡Bien encontrado! ${san}: ${label}.`);
    audio.play('great');
  } else if (session.phase === 'revealed') {
    openBestLine(record, original, `${san}: ${label}. Esta es la solución.`);
  } else {
    explorer.resetTry(`${san}: ${label}. Prueba otra vez.`);
  }
  renderCoach();
}

els.coachCard.addEventListener('click', (e) => {
  const action = e.target.closest('[data-coach]')?.dataset.coach;
  if (!action) return;
  const { key, record, result } = currentCoachEntry();

  switch (action) {
    case 'dismiss':
      if (key) coach.dismiss(key);
      if (coachUi.explorerKey === key) explorer.close();
      break;
    case 'open': coach.focus(key); break;
    case 'latest': coach.focus(null); break;
    case 'retry': coach.retry(key); break;
    case 'why':
      coachUi.expanded = coachUi.expanded === key ? null : key;
      renderCoach();
      break;
    case 'explore': if (record && result) openBestLine(record, result); break;
    case 'undo': undoMove(); break;
    case 'try': if (record && result) startTrainer(record, result); break;
    case 'hint': {
      const session = coachUi.sessions.get(key);
      if (!session || !result) break;
      const next = trainerHint(session, result.feedback.hints.length);
      coachUi.sessions.set(key, next);
      const square = result.feedback.hints.find((h) => h.level === next.hintLevel)?.square;
      if (square && explorer.mode === 'try') explorer.highlightSquare(square);
      renderCoach();
      break;
    }
    case 'reveal': {
      const session = coachUi.sessions.get(key);
      if (session) coachUi.sessions.set(key, trainerReveal(session));
      if (record && result) openBestLine(record, result);
      renderCoach();
      break;
    }
    default: break;
  }
});

els.movelist.addEventListener('click', (e) => {
  const key = e.target.closest('[data-coach-key]')?.dataset.coachKey;
  if (!key) return;
  const record = state.coachRecords.find((r) => r.key === key);
  if (!record) return;
  // Pulsar la que ya se está viendo vuelve a la última.
  if (coach.view().record?.key === key && !coach.view().isLatest) {
    coach.focus(null);
    return;
  }
  coach.request(record, { urgent: true });
  coach.focus(key);
});

els.coachToggle.addEventListener('change', () => {
  state.coachPrefs = { ...state.coachPrefs, feedback: els.coachToggle.checked };
  saveCoachPrefs(state.coachPrefs);
  if (!state.coachPrefs.feedback) explorer.close();
  syncCoach();
  renderCoach();
  renderMoves();
});

els.trainerToggle.addEventListener('change', () => {
  state.coachPrefs = { ...state.coachPrefs, trainer: els.trainerToggle.checked };
  saveCoachPrefs(state.coachPrefs);
  // Apagarlo no esconde nada: los ejercicios pendientes pasan a mostrar la solución.
  if (!state.coachPrefs.trainer && explorer.mode === 'try') explorer.close();
  renderCoach();
});

// --- Resumen de la partida ------------------------------------------------------

function summaryItemHtml(item, extra = '') {
  return `<button type="button" class="summary-item" data-summary-ply="${item.ply}">
    ${badgeHtml(item.classification)}
    <span class="summary-item-main">
      <strong>${escapeHtml(item.label)}</strong> · ${escapeHtml(item.headline)}
      <span class="summary-item-sub">${escapeHtml(item.evalBefore)} → ${escapeHtml(item.evalAfter)}${item.bestSan ? ` · Mejor: ${escapeHtml(item.bestSan)}` : ''}${extra}</span>
    </span>
  </button>`;
}

function renderSummary() {
  const s = buildCoachSummary(coach.items());
  const body = els.summaryBody;

  if (s.total === 0) {
    body.innerHTML = '<p class="coach-msg">Todavía no has hecho ninguna jugada que analizar.</p>';
    return;
  }

  const progress = s.pending > 0
    ? `<p class="coach-msg"><span class="coach-spinner" aria-hidden="true"></span>Analizando tus jugadas… ${s.analyzed} de ${s.total}</p>`
    : '';
  const failed = s.failed > 0
    ? `<p class="coach-msg coach-error">${s.failed} ${s.failed === 1 ? 'jugada no se pudo' : 'jugadas no se pudieron'} analizar (el motor no respondió). No se incluyen en el resumen.</p>`
    : '';

  const distribution = CLASSIFICATION_ORDER.filter((k) => s.counts[k])
    .map((k) => `<li>${badgeHtml(k)}<span>${escapeHtml(classInfo(k).label)}</span><strong>${s.counts[k]}</strong></li>`)
    .join('');

  const section = (title, items, render = (i) => summaryItemHtml(i), empty = '') => (items.length || empty
    ? `<h3>${title}</h3>${items.length ? `<div class="summary-list">${items.map(render).join('')}</div>` : `<p class="faint small">${empty}</p>`}`
    : '');

  body.innerHTML = `
    ${progress}${failed}
    <div class="summary-stats">
      <div><strong>${s.analyzed}</strong><span>de ${s.total} jugadas analizadas</span></div>
      <div><strong>${s.accuracy == null ? '—' : `${s.accuracy} %`}</strong><span>precisión media</span></div>
    </div>
    ${distribution ? `<h3>Tus jugadas</h3><ul class="summary-dist">${distribution}</ul>` : ''}
    ${section('Errores principales', s.errors, undefined, s.analyzed ? 'Ninguna imprecisión ni error. ¡Muy bien!' : '')}
    ${section('Momentos críticos', s.critical, (i) => summaryItemHtml(i, i.found ? ' · acertaste' : ''))}
    ${section('Oportunidades desaprovechadas', s.missed)}
    ${s.analyzed ? `<h3>Para mejorar</h3><ol class="summary-recs">${s.recommendations.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ol>` : ''}
    <p class="faint small summary-note">Solo se valoran tus jugadas, no las de Stockfish. Para ver las de ambos bandos, abre la
      <a href="/review.html?id=${encodeURIComponent(gameId)}">revisión completa</a>.</p>`;
}

async function openSummary() {
  els.modal.hidden = true;
  coachUi.summaryOpen = true;
  els.summaryModal.hidden = false;
  renderSummary();
  if (coachUi.summaryLoading) return;
  coachUi.summaryLoading = true;
  try {
    await coach.analyzeAll();
  } finally {
    coachUi.summaryLoading = false;
    if (coachUi.summaryOpen) renderSummary();
  }
}

function closeSummary() {
  coachUi.summaryOpen = false;
  els.summaryModal.hidden = true;
}

els.coachSummary.addEventListener('click', openSummary);
els.endCoach.addEventListener('click', openSummary);
els.summaryClose.addEventListener('click', closeSummary);
els.summaryModal.addEventListener('click', (e) => {
  if (e.target === els.summaryModal) { closeSummary(); return; }
  const ply = Number(e.target.closest('[data-summary-ply]')?.dataset.summaryPly);
  const record = state.coachRecords.find((r) => r.ply === ply);
  if (!record) return;
  closeSummary();
  if (!state.coachPrefs.feedback) {
    state.coachPrefs = { ...state.coachPrefs, feedback: true };
    saveCoachPrefs(state.coachPrefs);
  }
  coach.focus(record.key);
  renderMoves();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && coachUi.summaryOpen) closeSummary();
});

window.addEventListener('pagehide', () => coach.dispose());

function showEndModal({ reason, result }) {
  const playerIsWhite = state.playerColor === 'white';
  let title = 'Tablas';
  if (result === '1-0') title = playerIsWhite ? '¡Has ganado!' : 'Has perdido';
  else if (result === '0-1') title = playerIsWhite ? 'Has perdido' : '¡Has ganado!';

  els.endTitle.textContent = title;
  els.endReason.textContent = reason ?? '';
  els.endReview.href = `/review.html?id=${gameId}`;
  els.modal.hidden = false;
}

// ---------------------------------------------------------------------------
// Sonido
//
// Cada jugada suena UNA vez, en el momento en que se aplica al estado de la
// partida: la propia al soltarla (antes de esperar al servidor) y la del
// motor al llegar su respuesta. La confirmación del servidor de la jugada
// propia pasa por el mismo identificador (partida + nº de jugada + SAN), así
// que no vuelve a sonar. Cargar o recargar la partida no suena nunca.
// ---------------------------------------------------------------------------

/** Final que deja la posición actual según las reglas, o null si sigue. */
function localGameEnd(chess) {
  if (!chess.isGameOver()) return null;
  if (chess.isCheckmate()) {
    // Mueve el que NO tiene el turno: es quien acaba de dar mate.
    return { result: chess.turn() === 'w' ? '0-1' : '1-0', termination: 'checkmate' };
  }
  return { result: '1/2-1/2', termination: 'draw' };
}

/**
 * Hace sonar una jugada ya aplicada. Si terminó la partida suena el final (y
 * se marca como sonado, para que la respuesta del servidor no lo repita).
 */
function announceMove(move, ply, end) {
  const key = liveMoveSoundKey({ move, end, perspective: state.playerColor });
  audio.play(key, { eventId: moveEventId(soundScope(), ply, move.san) });
  if (end) audio.play(null, { eventId: gameEndEventId(soundScope()) });
}

/** Final de partida que no viene de una jugada (abandono, tablas del servidor). */
function announceGameEnd({ result, termination }) {
  const key = gameEndSoundKey({ result, termination, perspective: state.playerColor });
  audio.play(key, { eventId: gameEndEventId(soundScope()) });
}

// ---------------------------------------------------------------------------
// Jugadas
// ---------------------------------------------------------------------------

/** ¿Este movimiento corona? Hay que preguntar la pieza antes de enviarlo. */
function isPromotion(from, to) {
  const piece = state.chess.get(from);
  if (!piece || piece.type !== 'p') return false;
  const rank = to[1];
  return (piece.color === 'w' && rank === '8') || (piece.color === 'b' && rank === '1');
}

/** Jugada del motor con sus flags de chess.js (para el sonido), sobre `fenBefore`. */
function rebuildMove(fenBefore, san) {
  try {
    return new Chess(fenBefore).move(san);
  } catch {
    return { san };
  }
}

async function onUserMove(from, to) {
  if (!canMove()) {
    syncBoard();
    return;
  }

  let promotion;
  if (isPromotion(from, to)) {
    promotion = await askPromotion(state.chess.turn());
    if (!promotion) {
      // Cancelado: se repinta para devolver la pieza a su casilla.
      syncBoard();
      return;
    }
  }

  state.busy = true;

  // Se aplica en local primero para que el tablero responda al instante; si el
  // servidor la rechaza, se revierte con su estado.
  try {
    const fenBefore = state.chess.fen();
    const local = state.chess.move({ from, to, promotion });
    userMoveKeys.add(moveKey({ fenBefore, uci: `${local.from}${local.to}${local.promotion ?? ''}` }));
    state.moves.push(local.san);
    state.lastMove = [from, to];
    // Solo una jugada legal y ya aplicada suena; una ilegal cae al catch.
    announceMove(local, state.moves.length, localGameEnd(state.chess));
  } catch {
    syncBoard();
    state.busy = false;
    return;
  }
  syncBoard();

  try {
    const res = await api.move(gameId, { from, to, promotion });

    // La jugada del motor se reconstruye sobre la posición previa a ella (la
    // que hay ahora, tras la propia) para tener sus flags de chess.js:
    // captura, al paso, enroque, coronación.
    const engineMove = res.engineMove ? rebuildMove(state.chess.fen(), res.engineMove.san) : null;

    state.chess.load(res.fen);
    // El servidor manda: se reemplaza la jugada propia por su SAN canónico y se
    // añade la respuesta del motor.
    state.moves[state.moves.length - 1] = res.playerMove.san;
    state.redoCount = 0; // jugada nueva: lo deshecho ya no se rehace
    if (res.engineMove) state.moves.push(res.engineMove.san);

    state.lastMove = res.engineMove
      ? [res.engineMove.from, res.engineMove.to]
      : uciToSquares(res.playerMove.uci);
    state.over = res.over;
    state.busy = false;
    syncBoard();

    const end = res.over ? { result: res.result, termination: res.termination } : null;
    // Confirmación de la propia: mismo identificador, no vuelve a sonar.
    const playerPly = res.engineMove ? state.moves.length - 1 : state.moves.length;
    announceMove({ san: res.playerMove.san }, playerPly, null);
    // El final suena con la jugada que lo provocó; si fue la propia, ya sonó
    // al soltarla y `announceGameEnd` queda deduplicado.
    if (engineMove) announceMove(engineMove, state.moves.length, end);
    else if (end) announceGameEnd(end);

    if (res.over) showEndModal(res);
  } catch (err) {
    state.busy = false;
    // El servidor manda: se recarga su versión de la partida.
    await loadGame();
    els.status.textContent = err.message;
    els.status.className = 'status-pill over';
  }
}

// ---------------------------------------------------------------------------
// Carga
// ---------------------------------------------------------------------------

async function loadGame({ resume = true } = {}) {
  const game = await api.getGame(gameId);

  applyPlayerColor(game.playerColor);
  state.chess = new Chess();
  state.chess.load(game.fen);
  state.moves = game.moves.map((m) => m.san);
  state.over = Boolean(game.result) || game.over;
  state.manual = Boolean(game.manualMode);
  state.redoCount = game.redoCount ?? 0;

  const last = game.moves.at(-1);
  state.lastMove = last ? uciToSquares(last.uci) : undefined;

  els.title.textContent = `Nivel ${game.engineLevel}`;
  els.topName.textContent = `Stockfish · nivel ${game.engineLevel}`;
  els.pgn.href = api.pgnUrl(gameId);
  els.pgn.download = `partida-${gameId}.pgn`;
  els.resign.disabled = state.over;

  if (!board) {
    board = createBoard(els.board, {
      fen: state.chess.fen(),
      orientation: state.orientation,
      movable: movableConfig(),
    });
  } else {
    board.set({ orientation: state.orientation });
  }

  syncBoard();

  if (state.over) {
    showEndModal({ result: game.result, reason: game.reason ?? terminationReason(game.termination) });
  } else if (resume && engineShouldMove({ ...state, turn: state.chess.turn() })) {
    // Se desactivó el modo manual (o se recargó) con el turno del motor:
    // se le devuelve el bando para que juegue. Es idempotente en el servidor.
    await setManualMode(false);
  }
}

/**
 * Cambia el modo en el servidor (que es quien decide si el motor responde) y
 * aplica lo que devuelva: al desactivarlo, puede traer ya la jugada del motor.
 */
async function setManualMode(enabled) {
  // Solo hace falta esperar al motor si, al devolverle el bando, le toca.
  const engineMayMove = !enabled && !state.busy
    && engineShouldMove({ ...state, manual: false, turn: state.chess.turn() });
  state.manual = enabled;
  state.switching = true;
  if (engineMayMove) state.busy = true;
  syncBoard();

  try {
    const res = await api.setManual(gameId, enabled);
    state.manual = res.manualMode;

    // Al activarlo con una jugada en vuelo, el tablero lo actualiza la
    // respuesta de esa jugada, no esta.
    if (engineMayMove) applyEngineTurn(res);
  } catch (err) {
    state.switching = false;
    if (engineMayMove) state.busy = false;
    await loadGame({ resume: false });
    els.status.textContent = err.message;
    els.status.className = 'status-pill over';
    return;
  }

  state.switching = false;
  if (engineMayMove) state.busy = false;
  syncBoard();
}

/** Aplica la posición que devuelve el servidor tras darle el turno al motor. */
function applyEngineTurn(res) {
  if ('redoCount' in res) state.redoCount = res.redoCount;
  const engineMove = res.engineMove ? rebuildMove(state.chess.fen(), res.engineMove.san) : null;
  state.chess.load(res.fen);
  state.moves = res.history;
  if (res.engineMove) state.lastMove = [res.engineMove.from, res.engineMove.to];
  state.over = res.over;

  const end = res.over ? { result: res.result, termination: res.termination } : null;
  if (engineMove) announceMove(engineMove, state.moves.length, end);
  if (res.over) showEndModal(res);
}

/** Pone el tablero y los nombres del lado del jugador. */
function applyPlayerColor(color) {
  state.playerColor = color;
  state.orientation = color;
  board?.set({ orientation: color });
  els.bottomName.textContent = `Tú · ${color === 'white' ? 'blancas' : 'negras'}`;
}

/**
 * Cambia de bando en la partida en curso. El tablero y el historial no se
 * tocan; si con el cambio le toca al motor, el servidor lo hace jugar.
 */
async function setSide(color) {
  if (color === state.playerColor || state.over || state.busy || state.switching) return;

  const engineMayMove = engineShouldMove({ ...state, playerColor: color, turn: state.chess.turn() });
  applyPlayerColor(color);
  state.switching = true;
  if (engineMayMove) state.busy = true;
  syncBoard();

  try {
    const res = await api.setSide(gameId, color);
    applyPlayerColor(res.playerColor);
    applyEngineTurn(res);
  } catch (err) {
    state.switching = false;
    state.busy = false;
    await loadGame({ resume: false });
    els.status.textContent = err.message;
    els.status.className = 'status-pill over';
    return;
  }

  state.switching = false;
  state.busy = false;
  syncBoard();
}

function renderSide() {
  els.restart.disabled = state.busy || state.switching;
  els.resign.disabled = state.over;
  const locked = state.over || state.busy || state.switching;
  for (const button of els.sideButtons) {
    const active = button.dataset.color === state.playerColor;
    button.setAttribute('aria-checked', String(active));
    button.classList.toggle('active', active);
    button.disabled = locked;
  }
}

function terminationReason(termination) {
  return {
    checkmate: 'Jaque mate.',
    resignation: 'Abandono.',
    stalemate: 'Tablas por rey ahogado.',
    threefold: 'Tablas por repetición.',
    insufficient: 'Tablas por material insuficiente.',
    fifty_moves: 'Tablas por la regla de las 50 jugadas.',
  }[termination] ?? '';
}

// ---------------------------------------------------------------------------
// Controles
// ---------------------------------------------------------------------------

els.flip.addEventListener('click', () => {
  state.orientation = state.orientation === 'white' ? 'black' : 'white';
  board.set({ orientation: state.orientation });
  explorer.setOrientation(state.orientation);
  renderCaptured();
});

for (const button of els.sideButtons) {
  button.addEventListener('click', () => setSide(button.dataset.color));
}

els.manualToggle.addEventListener('change', () => {
  setManualMode(els.manualToggle.checked);
});

els.hintToggle.addEventListener('change', () => {
  state.hintVisible = els.hintToggle.checked;
  saveHintVisible(state.hintVisible);
  // Oculto: se corta el análisis en curso y no se lanza ninguno más.
  // Visible otra vez: se analiza ya la posición actual.
  if (!state.hintVisible) hint.clear();
  refreshHint();
});

els.hintBody.addEventListener('click', (e) => {
  const action = e.target.closest('[data-hint]')?.dataset.hint;
  if (action === 'show') hint.show();
  else if (action === 'hide') hint.hide();
  else if (action === 'retry') refreshHint();
});

window.addEventListener('pagehide', () => hint.dispose());

/**
 * Deshace la última jugada (contra el motor, también su respuesta, para que
 * vuelva a ser tu turno). El servidor decide cuántas; aquí solo se aplica la
 * posición que devuelve. Si la partida había terminado, se reabre.
 */
async function undoMove() {
  if (state.busy || state.switching || state.moves.length === 0) return;
  state.busy = true;
  renderStatus();

  // Lo que suena es la última jugada que se deshace, sin jaque ni final, igual
  // que al retroceder en la revisión.
  const undoneSan = state.moves[state.moves.length - 1];

  try {
    const res = await api.undo(gameId);
    soundBranch++;
    audio.play(basicMoveSoundKey({ san: undoneSan }));
    state.redoCount = res.redoCount;
    state.chess.load(res.fen);
    state.moves = res.history;
    state.lastMove = res.lastMove ? [res.lastMove.from, res.lastMove.to] : undefined;
    state.over = res.over;
    els.modal.hidden = true;
    els.resign.disabled = state.over;
  } catch (err) {
    state.busy = false;
    syncBoard();
    els.status.textContent = err.message;
    els.status.className = 'status-pill over';
    return;
  }

  state.busy = false;
  syncBoard();
}

/**
 * Reinicia la partida desde la posición inicial, con el mismo bando, nivel y
 * modo. Si llevas negras (y no estás en modo manual), el motor abre.
 */
async function restartGame() {
  if (state.busy || state.switching) return;
  if (state.moves.length > 0 && !state.over && !confirm('¿Reiniciar la partida desde el principio?')) return;

  state.busy = true;
  els.modal.hidden = true;
  state.chess = new Chess();
  state.moves = [];
  state.lastMove = undefined;
  state.over = false;
  soundBranch++;
  syncBoard();

  try {
    const res = await api.restart(gameId);
    state.manual = res.manualMode;
    applyPlayerColor(res.playerColor);
    applyEngineTurn(res);
    els.resign.disabled = state.over;
  } catch (err) {
    state.busy = false;
    await loadGame({ resume: false });
    els.status.textContent = err.message;
    els.status.className = 'status-pill over';
    return;
  }

  state.busy = false;
  syncBoard();
}

/**
 * Rehace lo último deshecho: el servidor vuelve a poner exactamente las mismas
 * jugadas (también la respuesta del motor). Suena la última; si con ella
 * termina la partida, suena el final y sale el aviso.
 */
async function redoMove() {
  if (state.busy || state.switching || state.redoCount === 0) return;
  state.busy = true;
  renderStatus();

  try {
    const res = await api.redo(gameId);
    // Se rehacen en local para tener las jugadas con sus flags (sonido).
    const before = new Chess(state.chess.fen());
    let lastPlayed = null;
    for (const { san } of res.redone) lastPlayed = before.move(san);

    state.chess.load(res.fen);
    state.moves = res.history;
    state.lastMove = [res.lastMove.from, res.lastMove.to];
    state.over = res.over;
    state.redoCount = res.redoCount;

    const end = res.over ? { result: res.result, termination: res.termination } : null;
    if (res.engineMove) {
      announceMove(rebuildMove(before.fen(), res.engineMove.san), state.moves.length, end);
    } else if (lastPlayed) {
      announceMove(lastPlayed, state.moves.length, end);
    }
    if (res.over) showEndModal(res);
  } catch (err) {
    state.busy = false;
    await loadGame({ resume: false });
    els.status.textContent = err.message;
    els.status.className = 'status-pill over';
    return;
  }

  state.busy = false;
  syncBoard();
}

els.restart.addEventListener('click', restartGame);
els.endRestart.addEventListener('click', restartGame);

// ← deshace, → rehace.
document.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  // No robar la flecha a donde tiene uso propio: texto, desplegables y el
  // deslizador de volumen. Un interruptor (checkbox) con foco no la usa.
  if (e.target.closest?.('input:not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable]')) return;
  // Con el tablero de exploración abierto, las flechas son suyas: nunca
  // deshacen ni rehacen la partida real.
  if (explorer.isOpen || coachUi.summaryOpen) return;
  e.preventDefault();
  if (e.key === 'ArrowLeft') undoMove();
  else redoMove();
});

els.resign.addEventListener('click', async () => {
  if (state.over || !confirm('¿Seguro que quieres abandonar?')) return;

  const res = await api.resign(gameId);
  state.over = true;
  els.resign.disabled = true;
  syncBoard();
  announceGameEnd(res);
  showEndModal(res);
});

await loadGame();
