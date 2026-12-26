// Shadow-mode vision, off the main thread.
//
// Message in:  {id, image: ImageData-like {data, width, height}, box: {x, y, size} | null}
// Messages out: {id, progress: "reading", box} once the board is located and its squares are
//               being classified; then {id, box, grid, confidence, searched} when a board was
//               read, {id, box: null} when no board was found, {id, box: null, lost: true} when
//               the board is no longer at the given box, or {id, error}.
//
// With a box from an earlier frame, the whole frame is not searched: the board is read at that
// box, provided it is still there (its squares still alternate between two colours) and the
// reading has one king of each colour; otherwise the answer is `lost`, and the caller searches.
// With no box, the whole frame is searched (`searched` is then true), at a reduced size first
// (findBoard).

import { findBoard, checkerScore } from "./detect.js";
import { fetchModel, readBoard } from "./reader.js";

const STILL_THERE = 0.7;  // checkerScore needed to keep using the previous box
const LOOKS_LIKE_BOARD = 0.6;  // checkerScore needed to accept a newly detected box
let modelPromise = null;
const cache = new Map();

self.onmessage = async ({ data: { id, image, box } }) => {
  try {
    modelPromise ??= fetchModel();
    if (box) {
      if (checkerScore(image, box) < STILL_THERE) {
        self.postMessage({ id, box: null, lost: true });
        return;
      }
      self.postMessage({ id, progress: "reading", box });
      const { grid, confidence } = readBoard(await modelPromise, image, box, cache);
      const kings = grid.flat().filter(code => code[1] === "K");
      if (kings.length !== 2 || kings[0] === kings[1]) {
        self.postMessage({ id, box: null, lost: true });
        return;
      }
      self.postMessage({ id, box, grid, confidence, searched: false });
      return;
    }
    const detected = findBoard(image, { minScore: LOOKS_LIKE_BOARD });
    let found = detected && { x: detected.x, y: detected.y, size: detected.size };
    if (found && checkerScore(image, found) < LOOKS_LIKE_BOARD) found = null;
    if (!found) {
      self.postMessage({ id, box: null });
      return;
    }
    self.postMessage({ id, progress: "reading", box: found });
    const { grid, confidence } = readBoard(await modelPromise, image, found, cache);
    self.postMessage({ id, box: found, grid, confidence, searched: true });
  } catch (error) {
    modelPromise = null;
    self.postMessage({ id, error: error.message || String(error) });
  }
};
