import { describe, expect, test } from "bun:test";
import { SETTINGS_MIN, settingsBounds } from "../src/main/settings-window";

describe("settingsBounds", () => {
  test("caps the size on a big screen and centres it", () => {
    expect(settingsBounds({ x: 0, y: 25, width: 2560, height: 1415 })).toEqual({ x: 800, y: 353, width: 960, height: 760 });
  });

  test("takes most of a laptop screen", () => {
    // 1440×900 with the menu bar: 85% of 875 is under the 760 cap.
    expect(settingsBounds({ x: 0, y: 25, width: 1440, height: 875 })).toEqual({ x: 240, y: 91, width: 960, height: 744 });
  });

  test("keeps to the minimum on a small screen, and fits a tiny one", () => {
    expect(settingsBounds({ x: 0, y: 0, width: 680, height: 470 })).toMatchObject({ width: SETTINGS_MIN.width, height: SETTINGS_MIN.height });
    expect(settingsBounds({ x: 0, y: 0, width: 500, height: 400 })).toEqual({ x: 0, y: 0, width: 500, height: 400 });
  });

  test("centres on a display that isn't at the origin", () => {
    expect(settingsBounds({ x: -1920, y: 0, width: 1920, height: 1080 })).toEqual({ x: -1440, y: 160, width: 960, height: 760 });
  });
});
