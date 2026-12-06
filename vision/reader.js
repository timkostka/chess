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
 * changed go through the network.
 */
export function readBoard(model, image, box, cache = new Map()) {
  const size = model.meta.size, step = box.size / 8;
  const grid = [...Array(8)].map(() => Array(8).fill(""));
  const confidence = [...Array(8)].map(() => Array(8).fill(1));
  if (cache.size > 4096) cache.clear();
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const x0 = box.x + col * step, y0 = box.y + row * step;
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
