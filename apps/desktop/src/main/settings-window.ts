/** A rectangle in screen points, as Electron's `Display.workArea` gives it. */
export type Rect = { x: number; y: number; width: number; height: number };

/** The settings window's smallest size, when the screen has room for it. */
export const SETTINGS_MIN = { width: 620, height: 420 } as const;

/** Its largest starting size: most of a laptop screen, without filling a big monitor. */
const SETTINGS_MAX = { width: 960, height: 760 } as const;

/**
 * Where the settings window opens: min(960, 90% of the work area) wide and min(760, 85%) tall,
 * centred in the work area. Never below the minimum size unless the screen itself is smaller,
 * and never larger than the work area.
 */
export function settingsBounds(workArea: Rect): Rect {
  const fit = (max: number, share: number, min: number, room: number) =>
    Math.round(Math.min(room, Math.max(min, Math.min(max, room * share))));
  const width = fit(SETTINGS_MAX.width, 0.9, SETTINGS_MIN.width, workArea.width);
  const height = fit(SETTINGS_MAX.height, 0.85, SETTINGS_MIN.height, workArea.height);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height,
  };
}
