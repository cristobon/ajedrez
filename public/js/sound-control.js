/**
 * Control de sonido compacto (altavoz + volumen) para la barra superior.
 *
 * El mismo componente en la partida y en la revisión. Montarlo dos veces en
 * el mismo contenedor no duplica nada: devuelve el ya existente. La tecla "M"
 * silencia o reactiva al instante (salvo escribiendo en un campo de texto).
 */

const ICON_ON = `
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
    <path fill="currentColor" d="M4 9v6h4l5 4V5L8 9H4z"/>
    <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M16 9.2a4 4 0 0 1 0 5.6M18.6 6.6a7.6 7.6 0 0 1 0 10.8"/>
  </svg>`;
const ICON_OFF = `
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
    <path fill="currentColor" d="M4 9v6h4l5 4V5L8 9H4z"/>
    <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M16.5 9.5l5 5M21.5 9.5l-5 5"/>
  </svg>`;

let shortcutInstalled = false;

/**
 * @param {HTMLElement} container
 * @param {ReturnType<import('./audio.js').createAudio>} audio
 * @returns {HTMLElement} el control
 */
export function mountSoundControl(container, audio) {
  const existing = container.querySelector(':scope > .sound-control');
  if (existing) return existing;

  const root = document.createElement('div');
  root.className = 'sound-control';
  root.innerHTML = `
    <button type="button" class="sound-toggle"></button>
    <input type="range" class="sound-volume" min="0" max="100" step="5" aria-label="Volumen de los sonidos">`;
  container.prepend(root);

  const toggle = root.querySelector('.sound-toggle');
  const slider = root.querySelector('.sound-volume');

  function render({ enabled, volume }) {
    const on = enabled && volume > 0;
    root.classList.toggle('muted', !on);
    toggle.innerHTML = on ? ICON_ON : ICON_OFF;
    toggle.setAttribute('aria-pressed', String(!enabled));
    const label = enabled ? 'Silenciar sonidos (M)' : 'Activar sonidos (M)';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    slider.value = String(Math.round(volume * 100));
    slider.disabled = !enabled;
    slider.setAttribute('aria-valuetext', `${Math.round(volume * 100)} %`);
  }

  toggle.addEventListener('click', () => audio.setEnabled(!audio.getSettings().enabled));
  slider.addEventListener('input', () => audio.setVolume(Number(slider.value) / 100));
  // Al soltar el deslizador se oye un toque de muestra con el volumen elegido.
  slider.addEventListener('change', () => audio.play('move'));

  audio.subscribe(render);
  render(audio.getSettings());

  if (!shortcutInstalled) {
    shortcutInstalled = true;
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'm' && e.key !== 'M') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      audio.setEnabled(!audio.getSettings().enabled);
    });
  }

  return root;
}
