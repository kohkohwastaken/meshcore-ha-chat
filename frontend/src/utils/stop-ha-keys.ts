/**
 * Home Assistant listens for single-key shortcuts (e: entity search,
 * c: commands, a: Assist, m: my link) on the whole page. Inside our own
 * windows the key press comes from a text box HA can't see through the
 * shadow DOM, so it opens its search instead of typing. Keep key events
 * inside our windows; Escape still closes them (that's not a bubbling event).
 */
export const stopHaKeys = (e: Event): void => { e.stopPropagation(); };
