/** Cliente de la API. Centraliza fetch y el manejo de errores. */

async function request(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });

  if (res.status === 204) return null;

  const text = await res.text();

  // Toda ruta de la API responde JSON, siempre; si llega otra cosa (típicamente
  // la página de error HTML de Express) es que esta ruta no existe en el
  // servidor que está corriendo — el caso más habitual es tener el servidor
  // arrancado desde antes de la última actualización del código, que Node no
  // recarga solo. Se detecta así en vez de dejar que reviente el JSON.parse
  // con un mensaje críptico.
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(
      `El servidor no devolvió una respuesta válida (código ${res.status}). `
      + 'Si acabas de actualizar la app, reinicia el servidor (para el "npm start" '
      + 'que tengas corriendo y vuelve a lanzarlo) y recarga esta página.',
    );
  }

  if (!res.ok) throw new Error(data?.error ?? `Error ${res.status}`);
  return data;
}

export const api = {
  config: () => request('/api/games/config'),

  listGames: () => request('/api/games'),
  getGame: (id) => request(`/api/games/${id}`),
  createGame: (body) => request('/api/games', { method: 'POST', body: JSON.stringify(body) }),
  move: (id, body) => request(`/api/games/${id}/moves`, { method: 'POST', body: JSON.stringify(body) }),
  restart: (id) => request(`/api/games/${id}/restart`, { method: 'POST' }),
  redo: (id) => request(`/api/games/${id}/redo`, { method: 'POST' }),
  undo: (id) => request(`/api/games/${id}/undo`, { method: 'POST' }),
  setSide: (id, color) =>
    request(`/api/games/${id}/side`, { method: 'POST', body: JSON.stringify({ color }) }),
  setManual: (id, enabled) =>
    request(`/api/games/${id}/manual`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  resign: (id) => request(`/api/games/${id}/resign`, { method: 'POST' }),
  deleteGame: (id) => request(`/api/games/${id}`, { method: 'DELETE' }),
  pgnUrl: (id) => `/api/games/${id}/pgn`,
  hint: (id, { depth, signal } = {}) =>
    request(`/api/games/${id}/hint${depth ? `?depth=${depth}` : ''}`, { signal }),

  getReview: (id) => request(`/api/games/${id}/review`),

  /** Valora una jugada (entrenador). No lee ni modifica la partida. */
  coachEvaluate: ({ moves, uci, depth }, { signal } = {}) =>
    request('/api/coach/evaluate', { method: 'POST', body: JSON.stringify({ moves, uci, depth }), signal }),

  // --- Importación -----------------------------------------------------
  chesscomResolveGame: (url) => request(`/api/import/chesscom/resolve?url=${encodeURIComponent(url)}`),
  chesscomProfile: (username) => request(`/api/import/chesscom/${encodeURIComponent(username)}`),
  chesscomMonth: (username, month) =>
    request(`/api/import/chesscom/${encodeURIComponent(username)}/games?month=${encodeURIComponent(month)}`),
  importChesscom: (body) => request('/api/import/chesscom', { method: 'POST', body: JSON.stringify(body) }),
  importPgn: (body) => request('/api/import/pgn', { method: 'POST', body: JSON.stringify(body) }),

  /**
   * Lanza la revisión y sigue su progreso por SSE.
   * @returns {Promise<object>} el payload completo de la revisión
   */
  streamReview(id, { depth, force = false, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const params = new URLSearchParams();
      if (depth) params.set('depth', depth);
      if (force) params.set('force', '1');

      const source = new EventSource(`/api/games/${id}/review/stream?${params}`);

      source.addEventListener('progress', (e) => onProgress?.(JSON.parse(e.data)));

      source.addEventListener('done', (e) => {
        source.close();
        resolve(JSON.parse(e.data));
      });

      source.addEventListener('error', (e) => {
        source.close();
        // Un `error` con datos viene del servidor; sin datos es caída de conexión.
        let message = 'Se perdió la conexión con el servidor';
        try {
          if (e.data) message = JSON.parse(e.data).message;
        } catch { /* se queda el mensaje genérico */ }
        reject(new Error(message));
      });
    });
  },
};
