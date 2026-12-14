// Read a chess position from a shared screen, for Shadow mode.
//
// The work runs in a worker (vision/worker.js):
// 1. Find the board: vision/detect.js, a port of MilanWhite/ChessBoardDetection (Canny edges →
//    horizontal and vertical lines → contours → the grid's squares → the board's box).
// 2. Classify each of the 64 squares with the rookognition CNN (vision/rookognition.js, weights
//    in vision/pieces.*), skipping squares that look the same as in an earlier frame.

let worker = null;
let nextId = 1;
const waiting = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("vision/worker.js", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }) => {
    const request = waiting.get(data.id);
    if (!request) return;
    if (data.progress) {
      request.onProgress?.(data);
      return;
    }
    waiting.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data);
  };
  worker.onerror = event => {
    for (const request of waiting.values()) request.reject(new Error(event.message || "Vision worker failed."));
    waiting.clear();
    worker.terminate();
    worker = null;
  };
  return worker;
}

/**
 * Find and read the board in one frame (ImageData). `box` ({x, y, size}, frame pixels) is where
 * the board was in an earlier frame, or null to search the whole frame.
 * Resolves to {box: null} when there is no board, otherwise {box, grid, confidence}: grid[row][col]
 * is "" or a code such as "wN", as displayed (row 0 at the top), with the model's probability in
 * confidence[row][col]. The frame's pixel buffer is handed to the worker and becomes unusable.
 * onProgress({progress: "reading", box}) is called once the board is located, before its pieces
 * are classified.
 */
export function analyzeFrame(image, box, onProgress) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject, onProgress });
    const frame = { data: image.data, width: image.width, height: image.height };
    getWorker().postMessage({ id, image: frame, box }, [image.data.buffer]);
  });
}

/** FEN piece placement for a grid as displayed (rotated when the board was seen from Black's side). */
export function placementFen(grid, flipped) {
  const rows = flipped ? grid.slice().reverse().map(r => r.slice().reverse()) : grid;
  return rows.map(cells => {
    let out = "", empty = 0;
    for (const code of cells) {
      if (!code) {
        empty++;
        continue;
      }
      if (empty) out += empty;
      empty = 0;
      out += code[0] === "w" ? code[1] : code[1].toLowerCase();
    }
    return out + (empty || "");
  }).join("/");
}

/**
 * The squares lit up as the last move: the squares (as displayed, [row, col] with row 0 at the
 * top) whose background is yellower than the other squares of their colour. Sites mark the last
 * move's two squares with a yellow tint (chess.com, this app) or a yellow-green one (Lichess).
 * `image` is ImageData holding the board at `box` ({x, y, size}). The background of a square is
 * sampled near its four corners, which pieces rarely cover; the median of the four keeps a
 * coordinate label in one corner from counting.
 */
export function highlightedSquares(image, box) {
  const { data, width, height } = image;
  const step = box.size / 8;
  const middle = values => {
    const sorted = values.slice().sort((a, b) => a - b);
    return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
  };
  const colours = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const samples = [];
      for (const [fx, fy] of [[0.07, 0.07], [0.93, 0.07], [0.07, 0.93], [0.93, 0.93]]) {
        const px = Math.round(box.x + (col + fx) * step), py = Math.round(box.y + (row + fy) * step);
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const j = (py * width + px) * 4;
        samples.push([data[j], data[j + 1], data[j + 2]]);
      }
      if (!samples.length) return [];
      colours.push({ row, col, rgb: [0, 1, 2].map(c => middle(samples.map(s => s[c]))) });
    }
  }
  // How yellow a colour is: red and green above blue.
  const yellowness = ([r, g, b]) => (r + g) / 2 - b;
  const typical = [0, 1].map(parity => {
    const own = colours.filter(s => (s.row + s.col) % 2 === parity);
    return [0, 1, 2].map(c => middle(own.map(s => s.rgb[c])));
  });
  return colours.filter(({ row, col, rgb }) => {
    const usual = typical[(row + col) % 2];
    return yellowness(rgb) - yellowness(usual) >= 25 && isYellowHue(rgb);
  }).map(({ row, col }) => [row, col]);
}

/** Whether a colour is a fairly saturated yellow or yellow-green (hue 40°–85°). */
function isYellowHue([r, g, b]) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max === 0 || (max - min) / max < 0.25 || b === max) return false;
  const hue = r === max ? 60 * ((g - b) / (max - min)) : 60 * (2 + (b - r) / (max - min));
  return hue >= 40 && hue <= 85;
}
