import { api } from '/js/api.js';

const $ = (sel) => document.querySelector(sel);

const levelSelect = $('#level');
const colorSelect = $('#color');
const startButton = $('#start');
const startError = $('#start-error');
const gamesEl = $('#games');

// --- Nueva partida ---------------------------------------------------------

const config = await api.config().catch(() => null);

if (config) {
  levelSelect.innerHTML = config.levels
    .map((l) => `<option value="${l.level}"${l.level === config.defaultLevel ? ' selected' : ''}>
        ${l.level}. ${l.label} · ~${l.elo} Elo
      </option>`)
    .join('');
} else {
  levelSelect.innerHTML = '<option>No se pudo cargar</option>';
}

startButton.addEventListener('click', async () => {
  startButton.disabled = true;
  startError.hidden = true;
  startButton.textContent = 'Creando partida…';

  try {
    const choice = colorSelect.value;
    const playerColor = choice === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : choice;

    const game = await api.createGame({ level: Number(levelSelect.value), playerColor });
    location.href = `/play.html?id=${game.id}`;
  } catch (err) {
    startError.textContent = err.message;
    startError.hidden = false;
    startButton.disabled = false;
    startButton.textContent = 'Empezar a jugar';
  }
});

// --- Historial -------------------------------------------------------------

/** Resultado visto desde el jugador: 'win' | 'loss' | 'draw' | null. */
function outcomeFor(game) {
  if (!game.result) return null;
  if (game.result === '1/2-1/2') return 'draw';
  const playerWon = (game.result === '1-0') === (game.player_color === 'white');
  return playerWon ? 'win' : 'loss';
}

const OUTCOME_LABEL = { win: 'G', loss: 'P', draw: '½' };

const TERMINATION_LABEL = {
  checkmate: 'jaque mate',
  resignation: 'abandono',
  stalemate: 'rey ahogado',
  threefold: 'repetición',
  insufficient: 'material insuficiente',
  fifty_moves: '50 jugadas',
  draw: 'tablas',
};

function formatDate(value) {
  if (!value) return '';
  // SQLite devuelve 'YYYY-MM-DD HH:MM:SS' en UTC.
  const date = new Date(value.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const SOURCE_LABEL = { chesscom: 'Chess.com', pgn: 'PGN' };

/** Título de la fila: rival y nivel si es local, o "vs Fulano" si es importada. */
function titleFor(game) {
  if (game.source && game.source !== 'local') {
    const opponent = game.player_color === 'white' ? game.black_name : game.white_name;
    return opponent ? `vs ${opponent}` : (game.player_color === 'white' ? 'Blancas' : 'Negras');
  }
  return `${game.player_color === 'white' ? 'Blancas' : 'Negras'} · nivel ${game.engine_level}`;
}

function renderGames(games) {
  if (games.length === 0) {
    gamesEl.innerHTML = '<p class="empty-state">Todavía no has jugado ninguna partida.<br>Empieza una, o importa tus partidas de Chess.com, y podrás revisarlas aquí.</p>';
    return;
  }

  gamesEl.innerHTML = games.map((game) => {
    const outcome = outcomeFor(game);
    const moves = Math.ceil(game.move_count / 2);
    const finished = Boolean(game.result);
    const sourceLabel = SOURCE_LABEL[game.source];

    return `
      <div class="game-row" data-id="${game.id}">
        <div class="result ${outcome ?? ''}">${outcome ? OUTCOME_LABEL[outcome] : '·'}</div>
        <div class="info">
          <div class="title">
            ${titleFor(game)}
            ${sourceLabel ? `<span class="tag-source">${sourceLabel}</span>` : ''}
            ${game.opening ? `<span class="muted small">— ${game.opening}</span>` : ''}
          </div>
          <div class="sub">
            ${formatDate(game.created_at)} · ${moves} jugada${moves === 1 ? '' : 's'}
            ${game.termination ? ` · ${TERMINATION_LABEL[game.termination] ?? game.termination}` : ' · en curso'}
          </div>
        </div>
        <div>${game.has_review ? '<span class="reviewed">Revisada</span>' : ''}</div>
        <div class="actions">
          ${finished
            ? `<a class="btn btn-sm btn-primary" href="/review.html?id=${game.id}">Revisar</a>`
            : `<a class="btn btn-sm" href="/play.html?id=${game.id}">Continuar</a>`}
          <button class="btn btn-sm btn-danger delete" title="Borrar partida">✕</button>
        </div>
      </div>`;
  }).join('');
}

gamesEl.addEventListener('click', async (e) => {
  const button = e.target.closest('.delete');
  if (!button) return;

  const row = button.closest('.game-row');
  if (!confirm('¿Borrar esta partida y su revisión?')) return;

  await api.deleteGame(row.dataset.id);
  await loadGames();
});

async function loadGames() {
  try {
    renderGames(await api.listGames());
  } catch (err) {
    gamesEl.innerHTML = `<p class="empty-state">No se pudo cargar el historial: ${err.message}</p>`;
  }
}

// --- Importar ---------------------------------------------------------------
//
// Dos pestañas independientes (Chess.com / PGN) dentro de un mismo modal.
// Ninguna de las dos pide contraseña: Chess.com se lee de su API pública de
// solo lectura, y el PGN es el texto que el usuario ya tiene.

const importEls = {
  modal: $('#import-modal'),
  close: $('#import-close'),
  tabs: document.querySelectorAll('.tab'),
  panels: document.querySelectorAll('.tab-panel'),
  result: $('#import-result'),

  ccUsername: $('#cc-username'),
  ccConnect: $('#cc-connect'),
  ccStatus: $('#cc-status'),
  ccProfile: $('#cc-profile'),
  ccAvatar: $('#cc-avatar'),
  ccName: $('#cc-name'),
  ccRatings: $('#cc-ratings'),
  ccMonth: $('#cc-month'),
  ccGames: $('#cc-games'),
  ccSelectAll: $('#cc-select-all'),
  ccImport: $('#cc-import'),

  pgnText: $('#pgn-text'),
  pgnFile: $('#pgn-file'),
  pgnUsername: $('#pgn-username'),
  pgnColor: $('#pgn-color'),
  pgnImport: $('#pgn-import'),
};

const MONTH_NAMES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

function monthLabel(month) {
  const [year, mm] = month.split('-');
  return `${MONTH_NAMES[Number(mm) - 1]} ${year}`;
}

const CC_TERMINATION_LABEL = {
  ...TERMINATION_LABEL,
  timeout: 'tiempo',
  agreed: 'tablas acordadas',
  abandoned: 'abandonada',
  timevsinsufficient: 'tiempo vs. material insuficiente',
};

function openImportModal() {
  importEls.modal.hidden = false;
  clearImportResult();
}

function closeImportModal() {
  importEls.modal.hidden = true;
}

$('#open-import').addEventListener('click', openImportModal);
importEls.close.addEventListener('click', closeImportModal);
importEls.modal.addEventListener('click', (e) => {
  if (e.target === importEls.modal) closeImportModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !importEls.modal.hidden) closeImportModal();
});

for (const tab of importEls.tabs) {
  tab.addEventListener('click', () => {
    for (const t of importEls.tabs) t.classList.toggle('active', t === tab);
    for (const panel of importEls.panels) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
    clearImportResult();
  });
}

function clearImportResult() {
  importEls.result.hidden = true;
  importEls.result.className = 'import-result';
  importEls.result.textContent = '';
}

function showImportResult({ imported = [], duplicates = [], failed = [] }) {
  const lines = [];
  if (imported.length) lines.push(`✓ Importadas ${imported.length} partida${imported.length === 1 ? '' : 's'}.`);
  if (duplicates.length) lines.push(`· ${duplicates.length} ya estaban importadas, se han omitido.`);
  if (failed.length) {
    lines.push(`✕ ${failed.length} no se pudieron importar:`);
    for (const f of failed.slice(0, 8)) lines.push(`  – ${f.label}: ${f.reason}`);
    if (failed.length > 8) lines.push(`  … y ${failed.length - 8} más.`);
  }
  if (lines.length === 0) lines.push('No había nada que importar.');

  importEls.result.textContent = lines.join('\n');
  importEls.result.classList.toggle('err', imported.length === 0 && failed.length > 0);
  importEls.result.hidden = false;
}

// --- Chess.com ---------------------------------------------------------

let ccUsername = null;
let ccMonthGames = [];
const ccSelected = new Set();

/**
 * Cuando se conecta pegando el enlace de una partida concreta, se marca aquí
 * para preseleccionarla en cuanto se cargue el mes al que pertenece. Se
 * consume una sola vez: `renderCcGames` la limpia después de usarla, para que
 * cambiar de mes a mano más tarde no la vuelva a aplicar.
 */
let pendingGameUrl = null;

importEls.ccConnect.addEventListener('click', connectChesscom);
importEls.ccUsername.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') connectChesscom();
});

async function connectChesscom() {
  const raw = importEls.ccUsername.value.trim();
  if (!raw) return;

  importEls.ccConnect.disabled = true;
  importEls.ccStatus.textContent = 'Conectando…';
  importEls.ccStatus.style.color = '';
  importEls.ccProfile.hidden = true;

  let username = raw;
  let targetMonth = null;

  try {
    // Si han pegado el enlace de una partida concreta (lo más natural si es
    // solo esa la que se quiere revisar) en vez de un usuario, se identifica
    // primero quién la jugó y cuándo, y se conecta con uno de los dos.
    const link = /chess\.com\/game\//i.test(raw) ? raw : null;
    if (link) {
      importEls.ccStatus.textContent = 'Identificando la partida…';
      const location = await api.chesscomResolveGame(link);
      username = location.white;
      targetMonth = location.month;
      pendingGameUrl = location.url;
      importEls.ccStatus.textContent = 'Conectando…';
    }

    const { profile, months } = await api.chesscomProfile(username);
    ccUsername = profile.username;
    importEls.ccUsername.value = profile.username;

    importEls.ccStatus.textContent = '';
    importEls.ccProfile.hidden = false;
    if (profile.avatar) {
      importEls.ccAvatar.src = profile.avatar;
      importEls.ccAvatar.hidden = false;
    } else {
      importEls.ccAvatar.hidden = true;
    }
    importEls.ccName.textContent = profile.name ? `${profile.name} (${profile.username})` : profile.username;

    const ratings = Object.entries(profile.ratings)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k} ${v}`)
      .join(' · ');
    importEls.ccRatings.textContent = ratings || 'Sin partidas puntuadas todavía';

    if (months.length === 0) {
      importEls.ccMonth.innerHTML = '<option>Sin partidas</option>';
      importEls.ccGames.innerHTML = '<p class="empty-state small">Esta cuenta no tiene partidas.</p>';
      return;
    }

    importEls.ccMonth.innerHTML = months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join('');
    if (targetMonth && months.includes(targetMonth)) importEls.ccMonth.value = targetMonth;
    await loadChesscomMonth();
  } catch (err) {
    pendingGameUrl = null;
    importEls.ccStatus.textContent = err.message;
    importEls.ccStatus.style.color = 'var(--danger)';
  } finally {
    importEls.ccConnect.disabled = false;
  }
}

importEls.ccMonth.addEventListener('change', loadChesscomMonth);

async function loadChesscomMonth() {
  const month = importEls.ccMonth.value;
  if (!ccUsername || !month) return;

  ccSelected.clear();
  importEls.ccGames.innerHTML = '<p class="empty-state small">Cargando…</p>';
  updateCcImportButton();

  try {
    const { games, truncated } = await api.chesscomMonth(ccUsername, month);
    ccMonthGames = games;
    renderCcGames(truncated);
  } catch (err) {
    importEls.ccGames.innerHTML = `<p class="empty-state small">${err.message}</p>`;
  }
}

function renderCcGames(truncated) {
  if (ccMonthGames.length === 0) {
    importEls.ccGames.innerHTML = '<p class="empty-state small">Sin partidas ese mes.</p>';
    updateCcImportButton();
    return;
  }

  // Partida a la que se llegó pegando su enlace directamente: se marca y se
  // resalta, en vez de dejar que el usuario la busque a mano en la lista.
  if (pendingGameUrl) {
    const target = ccMonthGames.find((g) => g.id === pendingGameUrl);
    if (target && !target.unsupported && !target.importedId) ccSelected.add(target.id);
  }

  importEls.ccGames.innerHTML = ccMonthGames.map((game) => {
    const opponent = game.playerColor === 'black' ? game.white : game.black;
    const you = game.playerColor === 'black' ? game.black : game.white;
    const blocked = Boolean(game.unsupported) || Boolean(game.importedId);
    const date = game.playedAt ? formatDate(game.playedAt) : '';
    const termination = game.termination ? (CC_TERMINATION_LABEL[game.termination] ?? game.termination) : '';
    const isTarget = game.id === pendingGameUrl;

    return `
      <label class="cc-game ${blocked ? 'disabled' : ''} ${isTarget ? 'highlight' : ''}">
        <input type="checkbox" data-id="${game.id}" ${blocked ? 'disabled' : ''} ${ccSelected.has(game.id) ? 'checked' : ''}>
        <div class="cc-result ${game.outcome ?? ''}">${game.outcome ? OUTCOME_LABEL[game.outcome] : '·'}</div>
        <div class="cc-info">
          <div class="cc-opponent">vs ${opponent?.name ?? '?'} ${opponent?.rating ? `(${opponent.rating})` : ''}
            <span class="muted small">· ${you?.rating ? `tú ${you.rating}` : ''}</span></div>
          <div class="cc-meta">${date}${game.timeClass ? ` · ${game.timeClass}` : ''}${termination ? ` · ${termination}` : ''}</div>
        </div>
        <div>
          ${game.importedId ? '<span class="cc-already">Ya importada</span>' : ''}
          ${game.unsupported ? `<span class="cc-reason">${game.unsupported}</span>` : ''}
        </div>
      </label>`;
  }).join('') + (truncated ? '<p class="empty-state small">Hay más partidas este mes de las que se pueden listar a la vez.</p>' : '');

  updateCcImportButton();

  if (pendingGameUrl) {
    importEls.ccGames.querySelector('.cc-game.highlight')?.scrollIntoView({ block: 'center' });
    pendingGameUrl = null; // ya se aplicó: no repetirlo si luego cambian de mes a mano
  }
}

importEls.ccGames.addEventListener('change', (e) => {
  const box = e.target.closest('input[type="checkbox"]');
  if (!box) return;
  if (box.checked) ccSelected.add(box.dataset.id);
  else ccSelected.delete(box.dataset.id);
  updateCcImportButton();
});

importEls.ccSelectAll.addEventListener('click', () => {
  const selectable = ccMonthGames.filter((g) => !g.unsupported && !g.importedId);
  const allSelected = selectable.length > 0 && selectable.every((g) => ccSelected.has(g.id));

  ccSelected.clear();
  if (!allSelected) for (const g of selectable) ccSelected.add(g.id);

  renderCcGames(false);
});

function updateCcImportButton() {
  importEls.ccImport.disabled = ccSelected.size === 0;
  importEls.ccImport.textContent = ccSelected.size > 0
    ? `Importar seleccionadas (${ccSelected.size})`
    : 'Importar seleccionadas';
}

importEls.ccImport.addEventListener('click', async () => {
  if (ccSelected.size === 0 || !ccUsername) return;

  importEls.ccImport.disabled = true;
  importEls.ccImport.textContent = 'Importando…';
  clearImportResult();

  try {
    const body = { username: ccUsername, month: importEls.ccMonth.value, ids: [...ccSelected] };
    const outcome = await api.importChesscom(body);
    showImportResult(outcome);
    ccSelected.clear();
    await loadChesscomMonth();
    await loadGames();
  } catch (err) {
    showImportResult({ failed: [{ label: 'Importación', reason: err.message }] });
  } finally {
    updateCcImportButton();
  }
});

// --- PGN -----------------------------------------------------------------

importEls.pgnFile.addEventListener('change', async () => {
  const files = [...importEls.pgnFile.files];
  if (files.length === 0) return;

  const texts = await Promise.all(files.map((f) => f.text()));
  const joined = texts.join('\n\n');
  importEls.pgnText.value = importEls.pgnText.value.trim()
    ? `${importEls.pgnText.value.trim()}\n\n${joined}`
    : joined;
});

importEls.pgnImport.addEventListener('click', async () => {
  const pgn = importEls.pgnText.value;
  if (!pgn.trim()) {
    showImportResult({ failed: [{ label: 'PGN', reason: 'No has pegado ni subido ningún PGN' }] });
    return;
  }

  importEls.pgnImport.disabled = true;
  importEls.pgnImport.textContent = 'Importando…';
  clearImportResult();

  try {
    const outcome = await api.importPgn({
      pgn,
      playerName: importEls.pgnUsername.value.trim() || undefined,
      playerColor: importEls.pgnColor.value,
    });
    showImportResult(outcome);
    if (outcome.imported?.length) {
      importEls.pgnText.value = '';
      importEls.pgnFile.value = '';
    }
    await loadGames();
  } catch (err) {
    showImportResult({ failed: [{ label: 'PGN', reason: err.message }] });
  } finally {
    importEls.pgnImport.disabled = false;
    importEls.pgnImport.textContent = 'Importar';
  }
});

await loadGames();
