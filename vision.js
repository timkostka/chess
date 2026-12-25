// Read a chess position from a shared screen, for Shadow mode.
//
// The work runs in a worker (vision/worker.js):
// 1. Find the board: vision/detect.js, a port of MilanWhite/ChessBoardDetection (Canny edges →
//    horizontal and vertical lines → contours → the grid's squares → the board's box).
// 2. Classify each of the 64 squares with the rookognition CNN (vision/rookognition.js, weights
//    in vision/pieces.*), skipping squares that look the same as in an earlier frame and empty
//    squares (one flat colour in the middle).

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
 * the board was in an earlier frame: it is read there without searching, and the answer is
 * {box: null, lost: true} if it is no longer there (or doesn't read as a board with one king a
 * side). With box null the whole frame is searched. Otherwise resolves to {box: null} when there
 * is no board, or {box, grid, confidence, searched}: grid[row][col] is "" or a code such as "wN",
 * as displayed (row 0 at the top), with the model's probability in confidence[row][col];
 * searched says whether the board was found by searching the frame. The frame's pixel buffer is handed to the worker and becomes unusable.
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

/** Two colours count as the same when no channel differs by more than this. */
const COLOUR_TOLERANCE = 10;

/** Whether two [r, g, b] colours are the same, allowing for noise in the captured frame. */
function sameColour(a, b, tolerance = COLOUR_TOLERANCE) {
  return a.every((value, c) => Math.abs(value - b[c]) <= tolerance);
}

/**
 * The most common of some [r, g, b] colours, counting colours that are the same as one another
 * (sameColour) together: {rgb, count}, rgb being the average of that group. null when there are
 * none, when fewer than `least` share the most common colour, or when another colour is as common.
 */
function mostCommonColour(colours, least) {
  let best = null, bestGroup = null;
  for (const colour of colours) {
    const group = colours.filter(other => sameColour(colour, other));
    if (!best || group.length > bestGroup.length) [best, bestGroup] = [colour, group];
  }
  if (!best || bestGroup.length < least) return null;
  // A tie: another colour, not part of this group, as common as it.
  const tied = colours.some(colour => !sameColour(colour, best) &&
    colours.filter(other => sameColour(colour, other)).length === bestGroup.length);
  if (tied) return null;
  const rgb = [0, 1, 2].map(c => Math.round(bestGroup.reduce((sum, colour) => sum + colour[c], 0) / bestGroup.length));
  return { rgb, count: bestGroup.length };
}

/**
 * The colour overlay ({rgb, alpha}) that, painted over the square colours `bases` (one per square),
 * gives the colours `results`; null when no single overlay does. With one base colour any opaque
 * enough overlay would do; the one with the least alpha is given.
 */
function overlayBetween(bases, results) {
  const tolerance = COLOUR_TOLERANCE + 2;
  if (sameColour(bases[0], bases[1], 2 * COLOUR_TOLERANCE)) {
    if (!sameColour(results[0], results[1])) return null;
    const base = bases[0], result = results[0].map((v, c) => (v + results[1][c]) / 2);
    // The least alpha that keeps every channel of the overlay within 0–255.
    const alpha = Math.max(...result.map((v, c) =>
      v > base[c] ? (v - base[c]) / (255 - base[c] || 1) : v < base[c] ? (base[c] - v) / (base[c] || 1) : 0));
    if (alpha <= 0) return null;
    return { rgb: result.map((v, c) => clampByte((v - (1 - alpha) * base[c]) / alpha)), alpha };
  }
  // result = alpha × overlay + (1 − alpha) × base for both squares: the difference between the two
  // results is (1 − alpha) times the difference between the two bases.
  const db = [0, 1, 2].map(c => bases[0][c] - bases[1][c]);
  const dr = [0, 1, 2].map(c => results[0][c] - results[1][c]);
  const keep = db.reduce((sum, d, c) => sum + d * dr[c], 0) / db.reduce((sum, d) => sum + d * d, 0);
  const alpha = 1 - keep;
  if (!(alpha > 0.02 && alpha <= 1.05)) return null;
  const a = Math.min(alpha, 1);
  const rgb = [0, 1, 2].map(c => ((results[0][c] + results[1][c]) - (1 - a) * (bases[0][c] + bases[1][c])) / (2 * a));
  if (rgb.some(v => v < -tolerance || v > 255 + tolerance)) return null;
  const fits = [0, 1].every(i => [0, 1, 2].every(c =>
    Math.abs(a * rgb[c] + (1 - a) * bases[i][c] - results[i][c]) <= tolerance));
  return fits ? { rgb: rgb.map(clampByte), alpha: a } : null;
}

function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * The square colours of a board, and the squares lit up as the last move. `image` is ImageData
 * holding the board at `box` ({x, y, size}). Squares are as displayed: [row, col], row 0 at the top;
 * the top-left square is always a light one.
 *
 * Each square's background is the most common colour of 8 points just inside its border (corners
 * and edge middles), which pieces rarely cover; none when fewer than 3 points agree or two colours
 * tie. The light (dark) square colour is the most common background of the light (dark) squares,
 * when at least 24 of the 32 share it. Squares whose background is neither are compared: the overlay
 * colour turning each one's square colour into its background is worked out, and when exactly two
 * squares share an overlay, and no other square has it, those are the last move. With `grid`
 * (the pieces read, as displayed: grid[row][col] a code like "wN", or empty), only pairs with a
 * piece on exactly one of the two squares count: a move leaves its first square empty.
 *
 * Returns {light, dark, highlight, lastMove}: light and dark as [r, g, b] or null; highlight as
 * {rgb, alpha} or null; lastMove as the two squares or null.
 */
export function squareColours(image, box, grid = null) {
  const { data, width, height } = image;
  const step = box.size / 8;
  const inset = 0.05;
  const points = [[inset, inset], [0.5, inset], [1 - inset, inset], [inset, 0.5],
    [1 - inset, 0.5], [inset, 1 - inset], [0.5, 1 - inset], [1 - inset, 1 - inset]];
  const squares = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const samples = [];
      for (const [fx, fy] of points) {
        const px = Math.floor(box.x + (col + fx) * step), py = Math.floor(box.y + (row + fy) * step);
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const j = (py * width + px) * 4;
        samples.push([data[j], data[j + 1], data[j + 2]]);
      }
      squares.push({ row, col, light: (row + col) % 2 === 0, background: mostCommonColour(samples, 3)?.rgb ?? null });
    }
  }
  const squareColour = light => mostCommonColour(
    squares.filter(s => s.light === light && s.background).map(s => s.background), 24)?.rgb ?? null;
  const light = squareColour(true), dark = squareColour(false);
  const none = { light, dark, highlight: null, lastMove: null };
  if (!light || !dark) return none;
  const changed = squares.filter(s => s.background && !sameColour(s.background, s.light ? light : dark));
  // Which changed squares share an overlay: group them.
  const groups = [];
  for (const square of changed) {
    const base = square.light ? light : dark;
    const group = groups.find(g => overlayBetween([g.bases[0], base], [g.results[0], square.background]));
    if (group) {
      group.squares.push(square);
      group.bases.push(base);
      group.results.push(square.background);
    } else {
      groups.push({ squares: [square], bases: [base], results: [square.background] });
    }
  }
  const occupied = ({ row, col }) => Boolean(grid[row][col]);
  const pairs = groups.filter(g => g.squares.length === 2 &&
    (!grid || g.squares.filter(occupied).length === 1));
  if (pairs.length !== 1) return none;
  const [pair] = pairs;
  return {
    light, dark,
    highlight: overlayBetween(pair.bases, pair.results),
    lastMove: pair.squares.map(({ row, col }) => [row, col]),
  };
}
