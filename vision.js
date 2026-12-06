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
