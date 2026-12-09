import { svg } from 'lit';

/** Small media icons drawn as SVG: symbol characters (⏵ ⏸ ⏹) are missing or turn into emoji on some phones. */
const icon = (body: ReturnType<typeof svg>) =>
  svg`<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true" style="vertical-align:-2px">${body}</svg>`;

export const playIcon = icon(svg`<path d="M4 2.5v11l9-5.5z"/>`);
export const pauseIcon = icon(svg`<rect x="3.5" y="2.5" width="3" height="11" rx="1"/><rect x="9.5" y="2.5" width="3" height="11" rx="1"/>`);
export const stopIcon = icon(svg`<rect x="3" y="3" width="10" height="10" rx="1.5"/>`);
export const backIcon = icon(svg`<rect x="2.5" y="3" width="2" height="10" rx="0.8"/><path d="M13.5 3v10L5.5 8z"/>`);
export const forwardIcon = icon(svg`<rect x="11.5" y="3" width="2" height="10" rx="0.8"/><path d="M2.5 3v10l8-5z"/>`);
export const layersIcon = svg`<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true" style="display:block;margin:auto"><path d="M12 3 2 8.5l10 5.5 10-5.5z"/><path d="m4.3 11.7-2.3 1.3 10 5.5 10-5.5-2.3-1.3L12 15.9z" opacity=".75"/><path d="m4.3 15.7-2.3 1.3 10 5.5 10-5.5-2.3-1.3L12 19.9z" opacity=".5"/></svg>`;
export const homeIcon = svg`<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true" style="display:block;margin:auto"><path d="M12 3 2 11.5h3V20h5.5v-5.5h3V20H19v-8.5h3z"/></svg>`;
