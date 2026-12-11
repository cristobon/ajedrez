/**
 * Síntesis de los efectos de sonido del tablero.
 *
 * No se usa ningún archivo de audio: cada efecto se genera una sola vez como
 * muestras PCM y se guarda en un AudioBuffer reutilizable (ver audio.js). Así
 * no hay recursos externos que puedan faltar ni activos con licencia ajena.
 *
 * Técnica: síntesis modal. Un golpe de madera o una campana suenan como una
 * suma de resonancias (modos) que se apagan exponencialmente, más un pequeño
 * transitorio de ruido en el instante del impacto. Con modos inarmónicos y
 * caídas muy cortas se obtiene el "toc" seco de una pieza sobre el tablero;
 * con caídas largas y parciales casi armónicos, campanillas suaves para los
 * avisos. Nada de ondas cuadradas ni pitidos.
 *
 * Módulo puro: no toca la Web Audio API, solo devuelve Float32Array. Por eso
 * se puede probar en Node (duración, ausencia de saturación, determinismo).
 */

/** PRNG determinista (mulberry32): el mismo ruido en cada render y en tests. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 * 2 - 1;
  };
}

/**
 * Golpe de madera: modos amortiguados + transitorio de ruido paso-alto.
 *
 * @param {Float32Array} out
 * @param {number} sr       frecuencia de muestreo
 * @param {number} at       instante de inicio (s)
 * @param {object} o
 * @param {Array<[number, number, number]>} o.modes  [frecuencia Hz, amplitud, caída ms]
 * @param {number} [o.click]    amplitud del transitorio de ruido
 * @param {number} [o.clickMs]  caída del transitorio
 * @param {number} [o.gain]
 * @param {number} [o.seed]
 */
function knock(out, sr, at, { modes, click = 0.35, clickMs = 2.2, gain = 1, seed = 1 }) {
  const start = Math.round(at * sr);
  const noise = rng(seed);
  const longest = Math.max(...modes.map((m) => m[2]), clickMs);
  const len = Math.min(out.length - start, Math.round((longest * 7 / 1000) * sr));
  const attack = Math.max(1, Math.round(0.0004 * sr)); // 0,4 ms: sin chasquido digital

  let prevNoise = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let s = 0;
    for (const [f, a, ms] of modes) s += a * Math.exp(-t / (ms / 1000)) * Math.sin(2 * Math.PI * f * t);

    // Ruido diferenciado (paso-alto de primer orden): el "clic" de contacto.
    const n = noise();
    s += click * (n - prevNoise) * 0.5 * Math.exp(-t / (clickMs / 1000));
    prevNoise = n;

    const env = i < attack ? i / attack : 1;
    out[start + i] += gain * env * s;
  }
}

/**
 * Campanilla suave: fundamental + parciales tenues, ataque de 5 ms.
 * Los parciales llevan una ligera inarmonía para que suene a metal y no a
 * oscilador.
 */
function bell(out, sr, at, { freq, gain = 1, decayMs = 260 }) {
  const start = Math.round(at * sr);
  const partials = [[1, 1, 1], [2.01, 0.28, 0.6], [3.03, 0.09, 0.4], [4.1, 0.04, 0.3]];
  const len = Math.min(out.length - start, Math.round((decayMs * 6 / 1000) * sr));
  const attack = Math.round(0.005 * sr);

  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let s = 0;
    for (const [ratio, a, decayScale] of partials) {
      s += a * Math.exp(-t / ((decayMs * decayScale) / 1000)) * Math.sin(2 * Math.PI * freq * ratio * t);
    }
    const env = i < attack ? i / attack : 1;
    out[start + i] += gain * env * s;
  }
}

// Timbres de pieza: "toc" principal y variantes.
const WOOD = [[240, 0.45, 32], [640, 0.8, 20], [1380, 0.42, 11], [2950, 0.2, 4.5]];
const WOOD_HEAVY = [[185, 0.7, 42], [510, 0.95, 28], [1120, 0.5, 14], [2480, 0.28, 6]];
const WOOD_LIGHT = [[760, 0.4, 14], [1780, 0.22, 6]];
const WOOD_TICK = [[1650, 0.5, 6], [3300, 0.2, 2.5]];

/**
 * Receta de cada efecto: duración y cómo se compone. Las alturas de las
 * campanillas usan notas de una misma tonalidad para que los avisos encajen
 * entre sí.
 */
const RECIPES = {
  // Pieza que se posa.
  move: { duration: 0.22, peak: 0.55, draw: (o, sr) => knock(o, sr, 0, { modes: WOOD, seed: 11 }) },

  // Golpe más pesado + la pieza capturada que cae un instante después.
  capture: {
    duration: 0.3,
    peak: 0.7,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD_HEAVY, click: 0.55, seed: 21 });
      knock(o, sr, 0.042, { modes: WOOD_LIGHT, click: 0.2, gain: 0.45, seed: 22 });
    },
  },

  // Rey y torre: dos toques cercanos, el segundo algo más agudo y suave.
  castle: {
    duration: 0.32,
    peak: 0.55,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 31 });
      knock(o, sr, 0.095, { modes: WOOD.map(([f, a, d]) => [f * 1.12, a, d]), gain: 0.8, seed: 32 });
    },
  },

  // Toque de pieza + dos notas ascendentes muy suaves.
  promote: {
    duration: 0.62,
    peak: 0.55,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 41 });
      bell(o, sr, 0.05, { freq: 1046.5, gain: 0.32, decayMs: 120 }); // C6
      bell(o, sr, 0.13, { freq: 1568, gain: 0.3, decayMs: 160 });    // G6
    },
  },

  // Toque de pieza + campanilla corta y clara: el aviso más reconocible.
  check: {
    duration: 0.55,
    peak: 0.6,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD_HEAVY, click: 0.45, seed: 51 });
      bell(o, sr, 0.012, { freq: 1318.5, gain: 0.55, decayMs: 110 }); // E6
    },
  },

  // Mate sin bando propio: golpe firme + dos campanadas graves que resuelven.
  checkmate: {
    duration: 1.0,
    peak: 0.62,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD_HEAVY, click: 0.5, seed: 61 });
      bell(o, sr, 0.02, { freq: 784, gain: 0.5, decayMs: 160 });  // G5
      bell(o, sr, 0.2, { freq: 523.3, gain: 0.55, decayMs: 260 }); // C5
    },
  },

  // Victoria: arpegio mayor ascendente, suave.
  win: {
    duration: 1.05,
    peak: 0.5,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 71 });
      bell(o, sr, 0.04, { freq: 523.3, gain: 0.5, decayMs: 200 }); // C5
      bell(o, sr, 0.15, { freq: 659.3, gain: 0.45, decayMs: 200 }); // E5
      bell(o, sr, 0.26, { freq: 784, gain: 0.5, decayMs: 280 });    // G5
    },
  },

  // Derrota: dos notas descendentes en menor, apagadas.
  loss: {
    duration: 0.98,
    peak: 0.45,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 81 });
      bell(o, sr, 0.04, { freq: 466.2, gain: 0.5, decayMs: 200 }); // A#4
      bell(o, sr, 0.2, { freq: 392, gain: 0.5, decayMs: 300 });    // G4
    },
  },

  // Tablas: quinta justa simultánea, neutra.
  draw: {
    duration: 0.95,
    peak: 0.45,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 91 });
      bell(o, sr, 0.04, { freq: 523.3, gain: 0.45, decayMs: 260 }); // C5
      bell(o, sr, 0.04, { freq: 784, gain: 0.3, decayMs: 260 });   // G5
    },
  },

  // Tic casi imperceptible para navegar sin jugada.
  nav: { duration: 0.06, peak: 0.18, draw: (o, sr) => knock(o, sr, 0, { modes: WOOD_TICK, click: 0.15, seed: 101 }) },

  // Jugada del rival: el mismo toque de madera, algo más grave y apagado, para
  // saber sin mirar que ya te toca.
  'move-opp': {
    duration: 0.24,
    peak: 0.5,
    draw: (o, sr) => knock(o, sr, 0, { modes: WOOD.map(([f, a, d]) => [f * 0.84, a, d * 1.1]), click: 0.28, seed: 111 }),
  },

  // Coger una pieza: roce mínimo, más agudo y corto que la navegación.
  select: { duration: 0.05, peak: 0.12, draw: (o, sr) => knock(o, sr, 0, { modes: [[2200, 0.4, 4], [4100, 0.15, 2]], click: 0.1, seed: 121 }) },

  // Jugada ilegal: dos golpecitos sordos y graves, sin campanilla. Avisa sin
  // regañar.
  illegal: {
    duration: 0.24,
    peak: 0.4,
    draw: (o, sr) => {
      const dull = [[150, 0.8, 22], [330, 0.5, 14]];
      knock(o, sr, 0, { modes: dull, click: 0.12, seed: 131 });
      knock(o, sr, 0.085, { modes: dull, click: 0.12, gain: 0.8, seed: 132 });
    },
  },

  // Empieza la partida: piezas que se colocan + quinta abierta.
  start: {
    duration: 0.8,
    peak: 0.5,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD_LIGHT, click: 0.2, gain: 0.6, seed: 141 });
      knock(o, sr, 0.06, { modes: WOOD, seed: 142 });
      bell(o, sr, 0.1, { freq: 784, gain: 0.35, decayMs: 200 });    // G5
      bell(o, sr, 0.1, { freq: 1174.7, gain: 0.25, decayMs: 200 }); // D6
    },
  },

  // Pista: una sola campanilla alta y breve, como una idea.
  hint: { duration: 0.5, peak: 0.4, draw: (o, sr) => bell(o, sr, 0, { freq: 1760, gain: 0.5, decayMs: 90 }) }, // A6

  // Clasificaciones de la revisión. Todas empiezan con el toque de pieza, así
  // sustituyen al sonido de la jugada en vez de sumarse a él.
  brilliant: {
    duration: 0.8,
    peak: 0.55,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 151 });
      bell(o, sr, 0.04, { freq: 1318.5, gain: 0.4, decayMs: 110 }); // E6
      bell(o, sr, 0.11, { freq: 1568, gain: 0.4, decayMs: 120 });   // G6
      bell(o, sr, 0.18, { freq: 2093, gain: 0.45, decayMs: 170 });  // C7
    },
  },
  great: {
    duration: 0.55,
    peak: 0.55,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 161 });
      bell(o, sr, 0.04, { freq: 1568, gain: 0.4, decayMs: 130 }); // G6
    },
  },
  mistake: {
    duration: 0.6,
    peak: 0.5,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD, seed: 171 });
      bell(o, sr, 0.05, { freq: 415.3, gain: 0.45, decayMs: 160 }); // G#4
    },
  },
  blunder: {
    duration: 0.85,
    peak: 0.55,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: WOOD_HEAVY, click: 0.45, seed: 181 });
      bell(o, sr, 0.05, { freq: 370, gain: 0.5, decayMs: 150 });  // F#4
      bell(o, sr, 0.19, { freq: 311.1, gain: 0.5, decayMs: 230 }); // D#4
    },
  },

  // Importación terminada: dos notas ascendentes; con fallos, una sola grave.
  done: {
    duration: 0.7,
    peak: 0.45,
    draw: (o, sr) => {
      bell(o, sr, 0, { freq: 784, gain: 0.45, decayMs: 160 });     // G5
      bell(o, sr, 0.11, { freq: 1046.5, gain: 0.45, decayMs: 220 }); // C6
    },
  },
  error: {
    duration: 0.6,
    peak: 0.4,
    draw: (o, sr) => {
      knock(o, sr, 0, { modes: [[150, 0.8, 22], [330, 0.5, 14]], click: 0.12, seed: 191 });
      bell(o, sr, 0.03, { freq: 349.2, gain: 0.45, decayMs: 200 }); // F4
    },
  },
};

export const SYNTH_KEYS = Object.freeze(Object.keys(RECIPES));

/**
 * Genera las muestras de un efecto.
 *
 * Se normaliza cada efecto a su propio pico (todos por debajo de 0,75) para que
 * la familia suene homogénea y nunca sature, y se aplica un fundido final de
 * 15 ms para que no termine en seco.
 *
 * @param {string} key
 * @param {number} sampleRate
 * @returns {Float32Array}
 */
export function renderSound(key, sampleRate) {
  const recipe = RECIPES[key];
  if (!recipe) throw new Error(`Sonido desconocido: ${key}`);

  const out = new Float32Array(Math.round(recipe.duration * sampleRate));
  recipe.draw(out, sampleRate);

  let max = 0;
  for (let i = 0; i < out.length; i++) max = Math.max(max, Math.abs(out[i]));
  const scale = max > 0 ? recipe.peak / max : 0;

  const fade = Math.min(out.length, Math.round(0.015 * sampleRate));
  for (let i = 0; i < out.length; i++) {
    const tail = out.length - i;
    const env = tail < fade ? tail / fade : 1;
    out[i] *= scale * env;
  }
  return out;
}
