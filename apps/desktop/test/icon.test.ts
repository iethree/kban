import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { appIconPng, drawIcon, encodePng, trayIconPng } from "../src/main/icon";

const at = (pixels: Uint8Array, size: number, x: number, y: number) => Array.from(pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4));

test("draws the favicon: a dark square with white bars and a clear margin", () => {
  const size = 200; // 10 pixels a unit, the square from 10 to 190
  const pixels = drawIcon({ size });
  expect(at(pixels, size, 3, 100)[3]).toBe(0); // margin
  expect(at(pixels, size, 100, 175)).toEqual([0x1a, 0x1a, 0x19, 255]); // square
  expect(at(pixels, size, 62, 100)).toEqual([255, 255, 255, 255]); // first bar
});

test("the template is opaque on the square and clear on the bars", () => {
  const size = 200;
  const pixels = drawIcon({ size, template: true });
  expect(at(pixels, size, 100, 175)).toEqual([0, 0, 0, 255]);
  expect(at(pixels, size, 62, 100)[3]).toBe(0);
});

test("encodes a PNG that decodes back to the same pixels", () => {
  const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 9, 9, 9, 9]);
  const png = encodePng(rgba, 2, 2);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  expect(png.readUInt32BE(16)).toBe(2);
  const idat = png.indexOf("IDAT");
  const rows = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  expect(Array.from(rows)).toEqual([0, ...rgba.subarray(0, 8), 0, ...rgba.subarray(8)]);
  expect(appIconPng(64).readUInt32BE(16)).toBe(64);
  expect(trayIconPng().readUInt32BE(16)).toBe(32);
});

test("draws the square in another colour, keeping the bars white", () => {
  const size = 200;
  const pixels = drawIcon({ size, color: "#386de6" });
  expect(at(pixels, size, 100, 175)).toEqual([0x38, 0x6d, 0xe6, 255]);
  expect(at(pixels, size, 62, 100)).toEqual([255, 255, 255, 255]);
  // Anything that isn't #rrggbb is drawn in the app's ink.
  expect(at(drawIcon({ size, color: "blue" }), size, 100, 175)).toEqual([0x1a, 0x1a, 0x19, 255]);
});
