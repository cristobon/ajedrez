/**
 * Metadatos de las clasificaciones para la interfaz.
 * Debe mantenerse en sintonía con `src/review/classify.js`.
 */
export const CLASSIFICATIONS = {
  brilliant:  { label: 'Brillante',           symbol: '!!', color: '#26c2a3' },
  great:      { label: 'Excelente',           symbol: '!',  color: '#749bbf' },
  best:       { label: 'Mejor jugada',        symbol: '★',  color: '#81b64c' },
  excellent:  { label: 'Muy buena',           symbol: '✓',  color: '#95b776' },
  good:       { label: 'Buena',               symbol: '✓',  color: '#95b776' },
  book:       { label: 'Teórica',             symbol: '📖', color: '#a88865' },
  forced:     { label: 'Forzada',             symbol: '=',  color: '#9e9e9e' },
  inaccuracy: { label: 'Imprecisión',         symbol: '?!', color: '#f7c631' },
  mistake:    { label: 'Error',               symbol: '?',  color: '#ffa459' },
  miss:       { label: 'Oportunidad perdida', symbol: '×',  color: '#ff7769' },
  blunder:    { label: 'Error grave',         symbol: '??', color: '#fa412d' },
};

/** Orden de la tabla resumen, de mejor a peor. */
export const CLASSIFICATION_ORDER = [
  'brilliant', 'great', 'best', 'excellent', 'good',
  'book', 'forced', 'inaccuracy', 'mistake', 'miss', 'blunder',
];

export function classInfo(key) {
  return CLASSIFICATIONS[key] ?? { label: key, symbol: '', color: '#9e9e9e' };
}
