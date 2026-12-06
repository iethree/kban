import { deflateSync } from "node:zlib";

// The app icon is the web app's favicon (packages/shared/src/colors.ts): a dark rounded square with three
// white bars, on a 20-unit grid. Drawn here rather than loaded from a file so the menu bar icon, the dock
// icon in development and the packaged app's icon all come from one place.

type Rect = { x: number; y: number; w: number; h: number; r: number };

const SQUARE: Rect = { x: 1, y: 1, w: 18, h: 18, r: 5 };
const BARS: Rect[] = [
  { x: 5, y: 5, w: 2.6, h: 10, r: 1.3 },
  { x: 8.7, y: 5, w: 2.6, h: 6.5, r: 1.3 },
  { x: 12.4, y: 5, w: 2.6, h: 8, r: 1.3 },
];
/** The favicon's own ink; the dock icon can be another colour (Settings › Appearance). */
export const DEFAULT_ICON_COLOR = "#1a1a19";

const rgb = (hex: string): [number, number, number] => {
  const n = /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : parseInt(DEFAULT_ICON_COLOR.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
};

function inside(rect: Rect, x: number, y: number): boolean {
  if (x < rect.x || y < rect.y || x > rect.x + rect.w || y > rect.y + rect.h) return false;
  // Distance past the nearest corner's centre, for the rounded corners.
  const dx = Math.max(rect.x + rect.r - x, 0, x - (rect.x + rect.w - rect.r));
  const dy = Math.max(rect.y + rect.r - y, 0, y - (rect.y + rect.h - rect.r));
  return dx * dx + dy * dy <= rect.r * rect.r;
}

export interface IconOptions {
  /** Width and height in pixels. */
  size: number;
  /** The square's side as a share of the image; the rest is transparent margin. Default: the favicon's 18/20. */
  fill?: number;
  /**
   * A menu bar template: black where the square is and clear where the bars are, so macOS can tint it.
   * Otherwise the favicon's own colours.
   */
  template?: boolean;
  /** The square's colour as #rrggbb, like a project's favicon. Default: the app's ink. */
  color?: string;
}

/** The icon as straight-alpha RGBA pixels, anti-aliased with 4×4 samples a pixel. */
export function drawIcon({ size, fill = 18 / 20, template = false, color = DEFAULT_ICON_COLOR }: IconOptions): Uint8Array {
  const DARK = rgb(color);
  const pixels = new Uint8Array(size * size * 4);
  const unit = (size * fill) / SQUARE.w; // pixels per grid unit
  const offset = (size - SQUARE.w * unit) / 2;
  const S = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let square = 0;
      let bar = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const x = SQUARE.x + (px + (sx + 0.5) / S - offset) / unit;
          const y = SQUARE.y + (py + (sy + 0.5) / S - offset) / unit;
          if (!inside(SQUARE, x, y)) continue;
          if (BARS.some((b) => inside(b, x, y))) bar++;
          else square++;
        }
      }
      const i = (py * size + px) * 4;
      if (template) {
        pixels[i + 3] = Math.round((square / (S * S)) * 255);
        continue;
      }
      const covered = square + bar;
      if (covered === 0) continue;
      const white = bar / covered;
      pixels[i] = Math.round(DARK[0] + (255 - DARK[0]) * white);
      pixels[i + 1] = Math.round(DARK[1] + (255 - DARK[1]) * white);
      pixels[i + 2] = Math.round(DARK[2] + (255 - DARK[2]) * white);
      pixels[i + 3] = Math.round((covered / (S * S)) * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** Encodes straight-alpha RGBA pixels as a PNG. */
export function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 4 + 1)] = 0; // no filter
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(rows, y * (width * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** The app icon on Apple's grid: an 824-pixel square in a 1024-pixel image, in `color` or the app's ink. */
export function appIconPng(size = 1024, color?: string): Buffer {
  return encodePng(drawIcon({ size, fill: 824 / 1024, color }), size, size);
}

/** The menu bar icon at 2x (16 points), as a template PNG. */
export function trayIconPng(): Buffer {
  const size = 32;
  return encodePng(drawIcon({ size, template: true }), size, size);
}
