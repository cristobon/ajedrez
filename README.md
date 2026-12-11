# ♞ Ajedrez con revisión de partida

Aplicación web en Node.js para jugar contra Stockfish y, al terminar, **revisar la
partida jugada a jugada** al estilo del "Game Review" de chess.com: cada jugada
clasificada, precisión por jugador, gráfico de evaluación y la mejor alternativa
señalada con una flecha en el tablero.

## Puesta en marcha

```bash
npm install
npm start          # http://localhost:3000
```

No hay paso de compilación: el servidor sirve las librerías del cliente
directamente desde `node_modules`.

| Comando | Qué hace |
|---|---|
| `npm start` | Arranca el servidor en el puerto 3000 (`PORT` para cambiarlo) |
| `npm run dev` | Igual, recargando al guardar cambios |
| `npm test` | Tests unitarios y de integración |
| `npm run engine:check` | Comprueba que Stockfish arranca y responde |

## App de escritorio (Mac y Windows)

La misma aplicación se empaqueta con Electron: el servidor corre dentro de la
app, solo en `127.0.0.1` y en un puerto libre, y las partidas se guardan en la
carpeta de datos del usuario (`~/Library/Application Support/Ajedrez` en Mac,
`%APPDATA%\Ajedrez` en Windows).

| Comando | Qué hace |
|---|---|
| `npm run desktop` | Abre la app de escritorio sin empaquetar |
| `npm run dist:mac` | Genera los `.dmg` (Apple Silicon e Intel) en `dist/` |
| `npm run dist:win` | Genera el instalador `.exe` de Windows en `dist/` |
| `npm run dist` | Ambos (se puede hacer todo desde un Mac) |

Sin firma de código, macOS y Windows avisan al abrir la app por primera vez.

## Cómo funciona la revisión

Al terminar una partida, el botón **Revisar partida** analiza todas las
posiciones con Stockfish y devuelve:

- **Clasificación de cada jugada** — Brillante, Excelente, Mejor jugada, Muy
  buena, Buena, Libro, Forzada, Imprecisión, Error, Oportunidad perdida y Error
  grave.
- **Precisión por jugador** (0-100 %) y un Elo estimado orientativo.
- **Gráfico de evaluación** de toda la partida, con marcas en los errores
  grandes; se puede pinchar para saltar a ese momento.
- **Flecha verde** con la mejor jugada en cada posición, más la línea que
  proponía el motor.
- **Momentos clave**: las jugadas que más cambiaron el resultado.

El análisis se guarda en SQLite, así que volver a abrir una partida ya revisada
es instantáneo.

## Importar partidas

No hace falta jugar aquí para poder revisar: desde la portada, **Importar
partidas** trae partidas ya jugadas por dos vías, sin necesidad de Chess.com
Premium ni de ninguna contraseña:

- **Chess.com** — se lee con la API pública de solo lectura
  (`api.chess.com/pub`), la misma que usa el propio sitio para mostrar el
  perfil: solo pide el nombre de usuario. Se listan los meses con partidas, se
  eligen una o varias y se importan con su PGN, resultado, Elo de cada jugador
  y fecha real de la partida.
- **PGN** — pegando el texto o subiendo uno o varios archivos `.pgn`, de
  Chess.com, Lichess o cualquier otro sitio. Un archivo puede traer varias
  partidas seguidas; si alguna no se puede importar, el resto se importan
  igual y se avisa cuál falló y por qué.

Las partidas importadas se guardan como `engine_level = 0` (no hay rival de
motor) y arrastran los nombres y el Elo reales de ambos jugadores
(`source · external_id · white_name · black_name · white_rating · black_rating
· time_control · time_class · played_at` en `games`, ver `sql.sql`). Reimportar
la misma partida no la duplica: cada una lleva un identificador estable (su
URL en Chess.com, o un hash del propio PGN si no lo trae) con un índice único
sobre `external_id`. A partir de ahí el pipeline de revisión no distingue una
partida importada de una jugada aquí: mismo análisis con Stockfish, misma
clasificación de jugadas, mismo Game Review — solo que la cabecera muestra a
los dos jugadores de verdad en vez de "Tú" y "Stockfish".

### Cómo se clasifica una jugada

Una evaluación en centipeones no dice por sí sola cómo de grave es un error:
pasar de +9 a +6 da igual, pero pasar de +0,3 a −0,3 cambia la partida. Por eso
todo se mide en **probabilidad de victoria** (0-100), donde las diferencias sí
son comparables:

```
win%  = 50 + 50 · (2 / (1 + e^(−0.00368208 · cp)) − 1)
precisión = 103.1668 · e^(−0.04354 · Δwin%) − 3.1669
```

La categoría sale de cuánta probabilidad de victoria perdió la jugada respecto
de la mejor disponible. Los umbrales están todos juntos en `THRESHOLDS`
([src/review/classify.js](src/review/classify.js)) por si quieres afinarlos:

| Pierde… | Categoría |
|---|---|
| — (coincide con el motor) | Mejor jugada |
| < 2 puntos | Muy buena |
| < 5 | Buena |
| < 10 | Imprecisión |
| < 20 | Error |
| ≥ 20 | Error grave |

"Brillante", "Excelente" y "Oportunidad perdida" son heurísticas aparte
(sacrificio sano, jugada única, y ventaja decisiva desaprovechada). Como
chess.com no publica sus criterios, en casos límite puede discrepar.

La precisión global no es la media simple: combina una media ponderada por la
volatilidad de la posición con una media armónica, para que un error grave no se
diluya entre cincuenta jugadas obvias.

## Estructura

```
src/
  server.js          Express: estáticos, /vendor y rutas
  db.js              SQLite (aplica sql.sql al arrancar)
  game.js            Reglas y estado de la partida (autoridad del servidor)
  engine/
    uci.js           Stockfish por stdin/stdout, con promesas
    pool.js          Pool de procesos y reparto del trabajo
    levels.js        Niveles de dificultad del rival
  review/
    analyze.js       Pipeline de análisis
    winrate.js       Evaluación → probabilidad de victoria → precisión
    accuracy.js      Precisión de la partida y Elo estimado
    classify.js      Clasificación de jugadas (umbrales aquí)
    openings.js      Detección de apertura (ECO) y jugadas de libro
  import/
    pgn.js           Parseo de PGN (una o varias partidas) a filas importables
    chesscom.js      Cliente de la API pública de Chess.com
  routes/            games.js · review.js · import.js
public/              Interfaz (HTML/CSS/JS sin empaquetar)
sql.sql              Esquema de la base de datos
```

## Decisiones técnicas

**Se usa la red NNUE completa de Stockfish, no la "lite".** El paquete
`stockfish` trae dos variantes: `lite` (~7 MB, pensada para cargar rápido en
un navegador o un móvil) y la completa (~108 MB, la misma que llevan los
binarios oficiales de Stockfish y, según documenta el propio Chess.com, la que
corre en su servidor de análisis). Aquí se corre en un servidor local, no en
una pestaña con memoria limitada, así que no hay motivo para conformarse con
la recortada: arranca más despacio (~0,5 s en vez de ~0,15 s) y cada proceso
ocupa bastante más memoria (~450 MB frente a ~180 MB, medido), pero evalúa
mejor y de forma más estable. Con el tope de 4 motores en paralelo son unos
1,8 GB en el peor caso — asumible en cualquier máquina de desarrollo. El
cambio de variante es una sola línea en `ENGINE_PATH`
([src/engine/uci.js](src/engine/uci.js)).

**Stockfish corre en procesos hijo, no en el hilo principal.** El build WASM es
mono-hilo y bloquea el event loop mientras busca: en el hilo principal
congelaría el servidor durante todo el análisis. Como procesos aparte, Express
sigue respondiendo y varios motores analizan en paralelo de verdad. (Con
`worker_threads` no funciona: el glue de `stockfish` detecta el entorno con
`isMainThread` y dentro de un worker no exporta la factoría del motor.)

**Una sola pasada de análisis.** Para una partida de N jugadas se evalúan N+1
posiciones, no 2N: la evaluación "después de la jugada i" es la misma que
"antes de la jugada i+1". Con `MultiPV 2` se obtiene además la segunda mejor
jugada, necesaria para detectar las jugadas "Excelente".

**El servidor manda.** Toda jugada se revalida en el servidor con chess.js. El
cliente usa chess.js solo para pintar los destinos válidos y responder al
instante.

**Sin bundler.** `chess.js` y `chessground` publican un ESM ya empaquetado, y las
piezas del tablero van embebidas como data URI dentro del propio CSS, así que
basta con servir esos archivos bajo `/vendor`.

**Las evaluaciones se normalizan una sola vez.** UCI informa el score relativo al
lado que mueve; todo se pasa a la perspectiva de las blancas en `normalizeScore`
y se guarda así. Mezclar ambos convenios es el error clásico al implementar
esto.

## Niveles del rival

Stockfish no admite `UCI_Elo` por debajo de 1320, así que los niveles bajos usan
`Skill Level` (que introduce errores deliberados) con poca profundidad, y a
partir del nivel 5 se usa el Elo simulado.

| Nivel | Elo aprox. |
|---|---|
| 1-4 | 250 – 1100 |
| 5-9 | 1400 – 2800 |
| 10 | Máximo |

## Licencia

GPL-3.0 o posterior (ver [LICENSE](LICENSE)), la misma licencia de Stockfish y
chessground, que la app incluye. Créditos de terceros en [CREDITOS.md](CREDITOS.md).
