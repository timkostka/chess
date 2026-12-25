// Read the 64 squares of a found board with the rookognition classifier.

import { loadModel, classify, cropSquare } from "./rookognition.js";

/** Fetch vision/pieces.{json,bin} and build the classifier. */
export async function fetchModel(base = new URL(".", import.meta.url)) {
  const [meta, bin] = await Promise.all([
    fetch(new URL("pieces.json", base)).then(r => r.json()),
    fetch(new URL("pieces.bin", base)).then(r => r.arrayBuffer()),
  ]);
  return loadModel(meta, bin);
}

/**
 * Classify every square of the board box {x, y, size} in RGBA image data.
 * Returns {grid, confidence}: grid[row][col] is "" or a piece code such as "wN", as displayed
 * (row 0 at the top); confidence[row][col] is the model's probability for it.
 *
 * `cache` (a Map) remembers squares already classified, so between moves only the squares that
 * changed go through the network. Squares whose middle is one flat colour (plainSquare) are empty
 * and skip it altogether.
 */
export function readBoard(model, image, box, cache = new Map()) {
  const size = model.meta.size, step = box.size / 8;
  const grid = [...Array(8)].map(() => Array(8).fill(""));
  const confidence = [...Array(8)].map(() => Array(8).fill(1));
  if (cache.size > 4096) cache.clear();
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const x0 = box.x + col * step, y0 = box.y + row * step;
      if (plainSquare(image, x0, y0, step)) continue;  // empty: grid "" with confidence 1
      const input = cropSquare(image, [x0, y0, x0 + step, y0 + step], size);
      const key = inputKey(input);
      let result = cache.get(key);
      if (!result) {
        const { label, confidence } = classify(model, input);
        result = { code: label === "none" ? "" : label, confidence };
        cache.set(key, result);
      }
      grid[row][col] = result.code;
      confidence[row][col] = result.confidence;
    }
  }
  return { grid, confidence };
}

/**
 * How far into a square (share of its side) plainSquare starts looking, across and down: a band
 * through the middle, clear of coordinates, which every piece crosses.
 */
const PLAIN_INSET_X = 0.2;
const PLAIN_INSET_Y = 0.45;
/** How far a pixel of a plain square may be from the square's average, in each channel. */
const PLAIN_TOLERANCE = 12;

/**
 * Whether the middle of the square at (x0, y0), `step` pixels a side, is one flat colour: an empty
 * square, whatever its colour (light, dark, or tinted as the last move). Every piece has outlines
 * and shading there; marks such as move dots or arrows also break it up, and those squares go
 * through the network as usual.
 */
function plainSquare(image, x0, y0, step) {
  const { data, width, height } = image;
  const left = Math.max(0, Math.ceil(x0 + step * PLAIN_INSET_X));
  const right = Math.min(width, Math.floor(x0 + step * (1 - PLAIN_INSET_X)));
  const top = Math.max(0, Math.ceil(y0 + step * PLAIN_INSET_Y));
  const bottom = Math.min(height, Math.floor(y0 + step * (1 - PLAIN_INSET_Y)));
  if (right - left < 4 || bottom - top < 2) return false;
  const first = (top * width + left) * 4;
  const r = data[first], g = data[first + 1], b = data[first + 2];
  // Pixels within 2 × tolerance of the first pixel's colour; then within tolerance of their average.
  let sr = 0, sg = 0, sb = 0, count = 0;
  for (let y = top; y < bottom; y++) {
    for (let j = (y * width + left) * 4, end = (y * width + right) * 4; j < end; j += 4) {
      if (Math.abs(data[j] - r) > 2 * PLAIN_TOLERANCE || Math.abs(data[j + 1] - g) > 2 * PLAIN_TOLERANCE ||
          Math.abs(data[j + 2] - b) > 2 * PLAIN_TOLERANCE) return false;
      sr += data[j]; sg += data[j + 1]; sb += data[j + 2]; count++;
    }
  }
  const mr = sr / count, mg = sg / count, mb = sb / count;
  for (let y = top; y < bottom; y++) {
    for (let j = (y * width + left) * 4, end = (y * width + right) * 4; j < end; j += 4) {
      if (Math.abs(data[j] - mr) > PLAIN_TOLERANCE || Math.abs(data[j + 1] - mg) > PLAIN_TOLERANCE ||
          Math.abs(data[j + 2] - mb) > PLAIN_TOLERANCE) return false;
    }
  }
  return true;
}

/** A hash of a square's pixels (to 1/64 of the colour range). */
function inputKey(input) {
  let h1 = 2166136261, h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const v = (input[i] * 63 + 0.5) | 0;
    h1 = Math.imul(h1 ^ v, 16777619);
    h2 = Math.imul(h2 ^ v, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return `${h1 >>> 0}:${h2 >>> 0}`;
}
