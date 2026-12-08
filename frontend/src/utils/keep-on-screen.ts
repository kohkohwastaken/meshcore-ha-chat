/**
 * Nudge open dropdown menus sideways so they stay inside the screen.
 * Menus are lined up with an edge of their button, which on a phone can
 * leave them hanging off the left or right; call this after each render.
 */
export function keepMenusOnScreen(root: ParentNode, selector = '.more-menu', margin = 8): void {
  const vw = window.innerWidth;
  root.querySelectorAll<HTMLElement>(selector).forEach((m) => {
    m.style.translate = '';
    m.style.maxWidth = `${vw - margin * 2}px`;
    const r = m.getBoundingClientRect();
    let dx = 0;
    if (r.right > vw - margin) dx = vw - margin - r.right;
    if (r.left + dx < margin) dx = margin - r.left;
    if (dx) m.style.translate = `${Math.round(dx)}px 0`;
  });
}
