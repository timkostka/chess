// Shadow-mode vision, off the main thread.
//
// Message in:  {id, image: ImageData-like {data, width, height}, box: {x, y, size} | null}
// Messages out: {id, progress: "reading", box} once the board is located and its squares are
//               being classified; then {id, box, grid, confidence} when a board was read,
//               {id, box: null} when no board was found, or {id, error}.
//
// With a box from an earlier frame, the board is first checked to still be there (its squares
// still alternate between two colours); if not, or with no box, the whole frame is searched.

import { detectBoard, checkerScore } from "./detect.js";
import { fetchModel, readBoard } from "./reader.js";

const STILL_THERE = 0.7;  // checkerScore needed to keep using the previous box
const LOOKS_LIKE_BOARD = 0.6;  // checkerScore needed to accept a newly detected box
let modelPromise = null;
const cache = new Map();

self.onmessage = async ({ data: { id, image, box } }) => {
  try {
    modelPromise ??= fetchModel();
    let found = box && checkerScore(image, box) >= STILL_THERE ? box : null;
    if (!found) {
      const detected = detectBoard(image);
      found = detected && { x: detected.x, y: detected.y, size: detected.size };
      if (found && checkerScore(image, found) < LOOKS_LIKE_BOARD) found = null;
    }
    if (!found) {
      self.postMessage({ id, box: null });
      return;
    }
    self.postMessage({ id, progress: "reading", box: found });
    const { grid, confidence } = readBoard(await modelPromise, image, found, cache);
    self.postMessage({ id, box: found, grid, confidence });
  } catch (error) {
    modelPromise = null;
    self.postMessage({ id, error: error.message || String(error) });
  }
};
