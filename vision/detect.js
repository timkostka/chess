// Find a chessboard in a screenshot: a JavaScript port of detect.py from
// MilanWhite/ChessBoardDetection (https://github.com/MilanWhite/ChessBoardDetection, commit 410b8fa).
//
// The algorithm, as in the original:
//   1. Canny edges, a 3×1 Gaussian blur, then a morphological opening with a long horizontal and
//      a long vertical line (1/45 of the image) to keep only horizontal and vertical lines.
//   2. Threshold that lines image at several levels (plus a Canny pass), find all contours, and
//      keep the convex quadrilaterals of area > 1000 whose corners are all close to 90°.
//   3. Keep the axis-aligned ones, take the most common size (the board's squares), keep squares
//      within ±3 px of it, and take the outermost of them as the board's edges.
// The OpenCV functions it uses (Canny, GaussianBlur, erode/dilate, threshold, findContours,
// arcLength, approxPolyDP, contourArea, isContourConvex) are ported below, following OpenCV's
// implementations so the port finds the same squares.
//
// Changes from the original:
//   - mk_coord() is meant to return the outermost edge that at least two squares share, but
//     always returned the outermost one; the port does what it means.
//   - Where the original loops forever if the result is not square, the port returns null.
//   - Added: squares must have about equal sides (the original only checked that they are
//     axis-aligned), and only the largest group of touching squares is used.
//   - Added: the result is snapped to a full 8×8 grid. When the outer ranks or files were not
//     found (a board flush with the window edge, or with no contrast to the page), the missing
//     lines are added on the side where the squares keep the checkerboard pattern.

/**
 * Find the board in RGBA image data {data, width, height}.
 * Returns {x, y, size, squares, region}, or null: the board's box in image pixels, the number of
 * squares the detector found, and the box as detect.py reports it ([x, y, width, height] of the
 * outermost squares' insides, plus 4). `minArea`: the least area, in pixels, of a square.
 */
export function detectBoard(image, { minArea = 1000 } = {}) {
  const { width: W, height: H } = image;
  const gray = toGray(image);
  const lines = linesImage(gray, W, H);
  const squares = findSquares(lines, W, H, minArea);
  return locate(squares, image);
}

// ------------------------------------------------------------ fast search

const SEARCH_SIDE = 1280;  // large frames are first searched shrunk to about this size

/**
 * detectBoard, faster on large frames. The board is first looked for in a copy shrunk by a whole
 * factor f (the longer side becomes about SEARCH_SIDE: f is 2 for 1080p and 1440p, 3 for 4K),
 * which is about f² times less work. If the box found there passes checkerScore (at least
 * minScore), it is scaled up and fitted to the grid lines of the full frame (fitGrid), and kept if
 * it passes checkerScore there too. Otherwise, or if the small copy shows no board (it finds about
 * 4 in 5 of the boards the full search does), the full frame is searched as before. Same result
 * shape as detectBoard; `quick: true` marks a box from the small copy.
 */
export function findBoard(image, { minScore = 0.6 } = {}) {
  const f = Math.round(Math.max(image.width, image.height) / SEARCH_SIDE);
  if (f >= 2) {
    // The same squares in the small copy have 1/f² of the area.
    const shrunk = downscale(image, f);
    const small = detectBoard(shrunk, { minArea: 1000 / (f * f) });
    if (small && checkerScore(shrunk, small) >= minScore) {
      const box = fitGrid(image, { x: small.x * f, y: small.y * f, size: small.size * f }, 2 * f + small.size * f / 40);
      if (box && checkerScore(image, box) >= minScore) {
        return { ...box, squares: small.squares, region: small.region.map(v => v * f), quick: true };
      }
    }
  }
  return detectBoard(image);
}

/**
 * The box within `reach` pixels of `rough` (in position and size) whose seven inner grid lines,
 * across and down, lie on the strongest colour changes of the image. The outer edges are left out,
 * as a board need not stand out from the page around it. Returns null if the box leaves the image.
 */
function fitGrid({ data, width, height }, rough, reach) {
  const lum = j => data[j] * 0.299 + data[j + 1] * 0.587 + data[j + 2] * 0.114;
  // profile[i]: summed change in brightness across the boundary at coordinate start + i, i.e.
  // between pixels start + i - 1 and start + i, along the middle of the board.
  const profile = (across) => {
    const lo = Math.max(1, Math.floor((across ? rough.x : rough.y) - reach)), hi = Math.min(across ? width : height, Math.ceil((across ? rough.x : rough.y) + rough.size + reach) + 1);
    const along0 = Math.max(0, Math.round((across ? rough.y : rough.x) + 0.1 * rough.size));
    const along1 = Math.min(across ? height : width, Math.round((across ? rough.y : rough.x) + 0.9 * rough.size));
    const sums = new Float64Array(Math.max(0, hi - lo));
    for (let a = along0; a < along1; a++) {
      for (let i = 0; i < sums.length; i++) {
        const c = lo + i;
        const j = across ? (a * width + c) * 4 : (c * width + a) * 4;
        const k = across ? j - 4 : j - width * 4;
        sums[i] += Math.abs(lum(j) - lum(k));
      }
    }
    return { lo, sums };
  };
  const at = ({ lo, sums }, p) => {
    const i = p - lo, i0 = Math.floor(i);
    if (i0 < 0 || i0 + 1 >= sums.length) return 0;
    return sums[i0] + (i - i0) * (sums[i0 + 1] - sums[i0]);
  };
  const cols = profile(true), rows = profile(false);
  const score = (prof, start, size) => {
    let s = 0;
    for (let k = 1; k < 8; k++) s += at(prof, start + k * size / 8);
    return s;
  };
  // For a size, the best start along one axis, searched in steps of `step` around `centre`.
  const bestStart = (prof, centre, size, range, step) => {
    let best = centre, top = -1;
    for (let p = centre - range; p <= centre + range + 1e-9; p += step) {
      const s = score(prof, p, size);
      if (s > top) [best, top] = [p, s];
    }
    return [best, top];
  };
  const search = (x, y, size, range, sizeRange, step) => {
    let best = null;
    for (let s = size - sizeRange; s <= size + sizeRange + 1e-9; s += step) {
      const [bx, sx] = bestStart(cols, x, s, range, step), [by, sy] = bestStart(rows, y, s, range, step);
      if (!best || sx + sy > best.score) best = { x: bx, y: by, size: s, score: sx + sy };
    }
    return best;
  };
  let box = search(rough.x, rough.y, rough.size, reach, reach, 1);
  box = search(box.x, box.y, box.size, 1, 1, 0.125);
  const { x, y, size } = box;
  if (x < -2 || y < -2 || x + size > width + 2 || y + size > height + 2) return null;
  return { x, y, size };
}

/** RGBA image shrunk by a whole factor f, each pixel the mean of an f×f block. */
function downscale({ data, width, height }, f) {
  const w = Math.floor(width / f), h = Math.floor(height / f);
  const sums = new Uint32Array(w * 3);
  const out = new Uint8ClampedArray(w * h * 4);
  const n = f * f;
  for (let y = 0; y < h; y++) {
    sums.fill(0);
    for (let sy = 0; sy < f; sy++) {
      let j = ((y * f + sy) * width) * 4;
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0;
        for (let sx = 0; sx < f; sx++, j += 4) {
          r += data[j];
          g += data[j + 1];
          b += data[j + 2];
        }
        sums[x * 3] += r;
        sums[x * 3 + 1] += g;
        sums[x * 3 + 2] += b;
      }
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      out[o] = Math.round(sums[x * 3] / n);
      out[o + 1] = Math.round(sums[x * 3 + 1] / n);
      out[o + 2] = Math.round(sums[x * 3 + 2] / n);
      out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

// ------------------------------------------------------------------ detect.py

/** mk_lines_img: keep only the long horizontal and vertical edges. */
function linesImage(gray, W, H) {
  const edges = canny(gray, W, H, 100, 200, 3);
  const blurred = blurHorizontal3(edges, W, H);
  const hSize = Math.max(1, Math.floor(W / 45));
  const vSize = Math.max(1, Math.floor(H / 45));
  const horizontal = morph(morph(blurred, W, H, hSize, true, false), W, H, hSize, true, true);
  const vertical = morph(morph(blurred, W, H, vSize, false, false), W, H, vSize, false, true);
  const out = new Uint8Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(horizontal[i], vertical[i]);
  return out;
}

/** find_squares: right-angled quadrilaterals among the contours at several thresholds. */
function findSquares(lines, W, H, minArea) {
  const found = [];
  const cache = new Map();  // the same binary image gives the same squares
  const present = new Set(lines);
  for (let thrs = 0; thrs < 255; thrs += 26) {
    let binary, key;
    if (thrs === 0) {
      key = "canny";
      if (!cache.has(key)) binary = dilate3x3(canny(lines, W, H, 0, 50, 5), W, H);
    } else {
      // threshold(gray, thrs, 255, THRESH_BINARY): which values pass decides the image.
      key = [...present].filter(v => v > thrs).sort((a, b) => a - b)[0] ?? "none";
      if (!cache.has(key)) {
        binary = new Uint8Array(W * H);
        for (let i = 0; i < binary.length; i++) binary[i] = lines[i] > thrs ? 255 : 0;
      }
    }
    if (!cache.has(key)) {
      const squares = [];
      for (const contour of findContours(binary, W, H)) {
        const poly = approxPolyDP(contour, 0.02 * arcLength(contour), true);
        if (poly.length === 4 && contourArea(poly) > minArea && isContourConvex(poly)) {
          let maxCos = 0;
          for (let i = 0; i < 4; i++) maxCos = Math.max(maxCos, angleCos(poly[i], poly[(i + 1) % 4], poly[(i + 2) % 4]));
          if (maxCos < 0.1) squares.push(poly);
        }
      }
      cache.set(key, squares);
    }
    found.push(...cache.get(key));
  }
  return found;
}

function angleCos(p0, p1, p2) {
  const d1x = p0[0] - p1[0], d1y = p0[1] - p1[1], d2x = p2[0] - p1[0], d2y = p2[1] - p1[1];
  return Math.abs((d1x * d2x + d1y * d2y) / Math.sqrt((d1x * d1x + d1y * d1y) * (d2x * d2x + d2y * d2y)));
}

/** locate(): the board's box from the squares, snapped to an 8×8 grid. */
function locate(squares, image) {
  // Corners as top-left, top-right, bottom-right, bottom-left (the order OpenCV gives them in).
  const quads = squares.map(orderCorners);
  const pps = q => Math.abs((Math.abs(q[1][0] - q[0][0]) + Math.abs(q[3][1] - q[0][1])) / 2);
  // Added: the sides must be about equal, not just average to the board's square size.
  const square = q => Math.abs(Math.abs(q[1][0] - q[0][0]) - Math.abs(q[3][1] - q[0][1])) <= Math.max(4, 0.08 * pps(q));
  const unfiltered = quads.filter(q => Math.abs((q[0][0] - q[3][0]) - (q[0][1] - q[1][1])) < 10 && square(q));
  if (!unfiltered.length) return null;
  const counts = new Map();
  for (const q of unfiltered) counts.set(pps(q), (counts.get(pps(q)) ?? 0) + 1);
  let mode = 0, best = 0;
  for (const [size, count] of counts) if (count > best || (count === best && size < mode)) [mode, best] = [size, count];
  const all = largestGroup(unfiltered.filter(q => pps(q) > mode - 3 && pps(q) < mode + 3), mode);

  const x = mkCoord(all, 0, 0), x2 = mkCoord(all, 1, 0, true);
  const y = mkCoord(all, 0, 1), y2 = mkCoord(all, 3, 1, true);
  if (x === null || x2 === null || y === null || y2 === null) return null;
  const dimx = x2 - x + 4, dimy = y2 - y + 4;
  if (Math.abs(dimx - dimy) > 30) return null;
  const board = snapToBoard(all, { x, y, x2, y2 }, image);
  return board && { ...board, region: [x, y, dimx, dimy] };
}

/**
 * Added: the biggest set of squares that touch one another (side or corner), so a lone
 * square-shaped thing elsewhere on the screen does not stretch the board.
 */
function largestGroup(squares, size) {
  const parent = squares.map((_, i) => i);
  const find = i => parent[i] === i ? i : (parent[i] = find(parent[i]));
  const reach = 1.6 * size;
  for (let i = 0; i < squares.length; i++) {
    for (let j = i + 1; j < squares.length; j++) {
      const a = squares[i][0], b = squares[j][0];
      if (Math.abs(a[0] - b[0]) <= reach && Math.abs(a[1] - b[1]) <= reach) parent[find(i)] = find(j);
    }
  }
  const groups = new Map();
  squares.forEach((q, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(q);
  });
  return [...groups.values()].reduce((a, b) => b.length > a.length ? b : a, []);
}

/** mk_coord: the outermost coordinate (corner `corner`, axis `axis`) shared by two squares. */
function mkCoord(squares, corner, axis, reverse = false) {
  const values = squares.map(q => q[corner][axis]).sort((a, b) => reverse ? b - a : a - b);
  for (const coord of values) {
    let count = 0;
    for (const other of values) if (other - 2 < coord && other + 2 > coord) count++;
    if (count >= 2) return coord;
  }
  return null;
}

function orderCorners(poly) {
  const by = f => poly.reduce((a, b) => f(b) < f(a) ? b : a);
  return [by(p => p[0] + p[1]), by(p => p[1] - p[0]), by(p => -p[0] - p[1]), by(p => p[0] - p[1])];
}

// ------------------------------------------------------------- 8×8 grid

/**
 * The squares found are the insides of the grid lines. Work out the grid pitch, count the
 * files and ranks between the outermost squares, and add any missing ones to reach 8×8.
 */
function snapToBoard(squares, { x, y, x2, y2 }, image) {
  const pitchX = latticePitch(squares.map(q => q[0][0]));
  const pitchY = latticePitch(squares.map(q => q[0][1]));
  const pitch = pitchX && pitchY ? (pitchX + pitchY) / 2 : pitchX || pitchY;
  if (!pitch) return null;
  // Square insides are a little smaller than the pitch; centre the grid on them.
  const inner = median(squares.map(q => (q[1][0] - q[0][0] + q[3][1] - q[0][1]) / 2));
  // (Canny marks the last pixel before a colour change, so lines sit half a pixel early.)
  const pad = (pitch - inner) / 2 - 0.5;
  const files = Math.round((x2 - x - inner) / pitch) + 1;
  const ranks = Math.round((y2 - y - inner) / pitch) + 1;
  if (files > 8 || ranks > 8 || files < 4 || ranks < 4) return null;
  const left0 = x - pad, top0 = y - pad;
  let best = null;
  for (let dx = files - 8; dx <= 0; dx++) {
    for (let dy = ranks - 8; dy <= 0; dy++) {
      const box = { x: left0 + dx * pitch, y: top0 + dy * pitch, size: 8 * pitch };
      const score = checkerScore(image, box) - (inside(box, image) ? 0 : 0.5);
      if (!best || score > best.score) best = { ...box, score };
    }
  }
  return { x: best.x, y: best.y, size: best.size, squares: squares.length };
}

function inside(box, image) {
  return box.x >= -2 && box.y >= -2 && box.x + box.size <= image.width + 2 && box.y + box.size <= image.height + 2;
}

/** The spacing of a set of positions that sit on a regular lattice. */
function latticePitch(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const centres = [];
  for (const v of sorted) {
    const last = centres[centres.length - 1];
    if (last && v - last.max <= 3) {
      last.sum += v;
      last.n++;
      last.max = v;
    } else {
      centres.push({ sum: v, n: 1, max: v });
    }
  }
  const pos = centres.map(c => c.sum / c.n);
  const gaps = [];
  for (let i = 1; i < pos.length; i++) gaps.push(pos[i] - pos[i - 1]);
  if (!gaps.length) return null;
  const step = Math.min(...gaps.filter(g => g > 8));
  if (!isFinite(step)) return null;
  // Gaps over missing columns are multiples of the pitch.
  const ests = gaps.map(g => g / Math.max(1, Math.round(g / step)));
  return median(ests);
}

function median(list) {
  const s = list.slice().sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/**
 * How much the box looks like a board's squares, 0..1: each square is sampled near its four
 * corners (where pieces rarely reach), and a sample counts if it matches the typical colour of
 * its shade (light or dark square), with the two shades clearly different.
 */
export function checkerScore(image, box) {
  const { data, width, height } = image;
  const step = box.size / 8;
  const samples = [[], []];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      for (const [fx, fy] of [[0.12, 0.12], [0.88, 0.12], [0.12, 0.88], [0.88, 0.88]]) {
        const px = Math.round(box.x + (col + fx) * step), py = Math.round(box.y + (row + fy) * step);
        if (px < 0 || py < 0 || px >= width || py >= height) {
          samples[(row + col) % 2].push(null);
          continue;
        }
        const j = (py * width + px) * 4;
        samples[(row + col) % 2].push([data[j], data[j + 1], data[j + 2]]);
      }
    }
  }
  const typical = samples.map(list => {
    const seen = list.filter(Boolean);
    return seen.length ? [0, 1, 2].map(c => median(seen.map(s => s[c]))) : null;
  });
  if (!typical[0] || !typical[1]) return 0;
  const dist = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
  if (dist(typical[0], typical[1]) < 40) return 0;
  let good = 0;
  for (let k = 0; k < 2; k++) for (const s of samples[k]) if (s && dist(s, typical[k]) < 30) good++;
  return good / 256;
}

// ------------------------------------------------------------------ OpenCV

/** cvtColor(BGR2GRAY) on RGBA data. */
function toGray({ data, width, height }) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    gray[i] = (data[j] * 4899 + data[j + 1] * 9617 + data[j + 2] * 1868 + 8192) >> 14;
  }
  return gray;
}

/** Canny(src, low, high, apertureSize) with the L1 gradient, as OpenCV does by default. */
function canny(src, W, H, low, high, aperture) {
  const { dx, dy } = sobel(src, W, H, aperture);
  const mag = new Int32Array(W * H);
  for (let i = 0; i < mag.length; i++) mag[i] = Math.abs(dx[i]) + Math.abs(dy[i]);
  low = Math.floor(low);
  high = Math.floor(high);
  const TAN22 = 0.4142135623730950, TAN67 = TAN22 + 2;
  const at = (x, y) => x < 0 || y < 0 || x >= W || y >= H ? 0 : mag[y * W + x];
  // 0: not an edge, 1: weak candidate, 2: strong edge
  const map = new Uint8Array(W * H);
  const stack = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, m = mag[i];
      if (m <= low) continue;
      const ax = Math.abs(dx[i]), ay = Math.abs(dy[i]);
      let keep;
      if (ay < ax * TAN22) keep = m > at(x - 1, y) && m >= at(x + 1, y);
      else if (ay > ax * TAN67) keep = m > at(x, y - 1) && m >= at(x, y + 1);
      else {
        const s = (dx[i] ^ dy[i]) < 0 ? -1 : 1;
        keep = m > at(x - s, y - 1) && m > at(x + s, y + 1);
      }
      if (!keep) continue;
      if (m > high) {
        map[i] = 2;
        stack.push(i);
      } else {
        map[i] = 1;
      }
    }
  }
  // Hysteresis: weak edges connected (8-way) to a strong one.
  while (stack.length) {
    const i = stack.pop(), x = i % W, y = (i - x) / W;
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const nx = x + ox, ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (map[j] === 1) {
          map[j] = 2;
          stack.push(j);
        }
      }
    }
  }
  const out = new Uint8Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = map[i] === 2 ? 255 : 0;
  return out;
}

/** Sobel derivatives with OpenCV's 3×3 or 5×5 kernels and replicated borders. */
function sobel(src, W, H, aperture) {
  const smooth = aperture === 5 ? [1, 4, 6, 4, 1] : [1, 2, 1];
  const deriv = aperture === 5 ? [-1, -2, 0, 2, 1] : [-1, 0, 1];
  const r = smooth.length >> 1;
  const clampX = x => x < 0 ? 0 : x >= W ? W - 1 : x;
  const clampY = y => y < 0 ? 0 : y >= H ? H - 1 : y;
  // dx = smooth (vertical) ∘ deriv (horizontal); dy = deriv (vertical) ∘ smooth (horizontal)
  const hd = new Int32Array(W * H), hs = new Int32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let d = 0, s = 0;
      for (let k = -r; k <= r; k++) {
        const v = src[y * W + clampX(x + k)];
        d += deriv[k + r] * v;
        s += smooth[k + r] * v;
      }
      hd[y * W + x] = d;
      hs[y * W + x] = s;
    }
  }
  const dx = new Int32Array(W * H), dy = new Int32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let a = 0, b = 0;
      for (let k = -r; k <= r; k++) {
        const j = clampY(y + k) * W + x;
        a += smooth[k + r] * hd[j];
        b += deriv[k + r] * hs[j];
      }
      dx[y * W + x] = a;
      dy[y * W + x] = b;
    }
  }
  return { dx, dy };
}

/** GaussianBlur(src, (3, 1), 0): the kernel [1/4, 1/2, 1/4] along rows, reflect-101 borders. */
function blurHorizontal3(src, W, H) {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const l = src[row + (x > 0 ? x - 1 : Math.min(1, W - 1))];
      const r = src[row + (x < W - 1 ? x + 1 : Math.max(0, W - 2))];
      out[row + x] = Math.round((l + 2 * src[row + x] + r) / 4);
    }
  }
  return out;
}

/**
 * erode (max = false) or dilate (max = true) with a 1-pixel-thick line of length k along rows
 * (horizontal) or columns, anchored at its centre. Pixels outside the image are ignored.
 * Uses the van Herk / Gil-Werman running min/max, so the cost does not grow with k.
 */
function morph(src, W, H, k, horizontal, max) {
  const out = new Uint8Array(W * H);
  const n = horizontal ? W : H, lines = horizontal ? H : W;
  const stride = horizontal ? 1 : W;
  const anchor = k >> 1;
  const op = max ? Math.max : Math.min;
  const fill = max ? 0 : 255;
  const padded = n + k;
  const g = new Uint8Array(padded), h = new Uint8Array(padded), line = new Uint8Array(padded);
  for (let l = 0; l < lines; l++) {
    const base = horizontal ? l * W : l;
    // line[t] = src[t - anchor], padded with the neutral value
    line.fill(fill);
    for (let t = 0; t < n; t++) line[t + anchor] = src[base + t * stride];
    for (let t = 0; t < padded; t++) g[t] = t % k === 0 ? line[t] : op(g[t - 1], line[t]);
    for (let t = padded - 1; t >= 0; t--) h[t] = (t + 1) % k === 0 || t === padded - 1 ? line[t] : op(h[t + 1], line[t]);
    // window [t, t + k - 1] in line coordinates is output t
    for (let t = 0; t < n; t++) {
      const end = t + k - 1;
      out[base + t * stride] = end < padded ? op(h[t], g[end]) : h[t];
    }
  }
  return out;
}

/** dilate(src, None): 3×3 maximum. */
function dilate3x3(src, W, H) {
  return morph(morph(src, W, H, 3, true, true), W, H, 3, false, true);
}

// Neighbour directions, counter-clockwise from east, in (dx, dy) with y pointing down.
const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, -1, -1, -1, 0, 1, 1, 1];

/**
 * findContours(binary, RETR_LIST, CHAIN_APPROX_SIMPLE): every outer and hole border, by the
 * Suzuki–Abe border following OpenCV uses. Each contour is a list of [x, y] points.
 */
function findContours(binary, W, H) {
  const PW = W + 2, PH = H + 2;
  const img = new Int8Array(PW * PH);  // 0 background, 1 foreground, 2 / -2 visited border
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) if (binary[y * W + x]) img[(y + 1) * PW + x + 1] = 1;
  }
  const offsets = DX.map((dx, s) => DY[s] * PW + dx);
  const contours = [];
  for (let y = 1; y < PH - 1; y++) {
    let prev = 0;
    for (let x = 1; x < PW - 1; x++) {
      const p = img[y * PW + x];
      if (p === prev) continue;
      let isHole = false;
      if (!(prev === 0 && p === 1)) {
        if (p !== 0 || prev < 1) {
          prev = p;
          continue;
        }
        isHole = true;
      }
      const start = y * PW + x - (isHole ? 1 : 0);
      contours.push(traceBorder(img, start, isHole, offsets, PW));
      // OpenCV resumes with the pixel's label after tracing (2 or -2 for an outer border).
      prev = isHole ? p : img[y * PW + x];
    }
  }
  return contours;
}

function traceBorder(img, i0, isHole, offsets, PW) {
  const point = i => [(i % PW) - 1, Math.floor(i / PW) - 1];
  const points = [];
  let s = isHole ? 0 : 4, sEnd = s;
  let i1 = -1;
  do {
    s = (s - 1) & 7;
    if (img[i0 + offsets[s]] !== 0) {
      i1 = i0 + offsets[s];
      break;
    }
  } while (s !== sEnd);
  if (i1 < 0) {
    img[i0] = -2;
    return [point(i0)];
  }
  let i3 = i0, prevS = s ^ 4;
  for (;;) {
    sEnd = s;
    let i4;
    for (;;) {
      s++;
      i4 = i3 + offsets[s & 7];
      if (img[i4] !== 0) break;
    }
    s &= 7;
    // The pixel to the east was checked and is background: mark as a right edge.
    if (s - 1 >= 0 && s - 1 < sEnd) img[i3] = -2;
    else if (img[i3] === 1) img[i3] = 2;
    if (s !== prevS) {
      points.push(point(i3));
      prevS = s;
    }
    if (i4 === i0 && i3 === i1) break;
    i3 = i4;
    s = (s + 4) & 7;
  }
  return points;
}

function arcLength(points) {
  let len = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    len += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return len;
}

function contourArea(points) {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i], q = points[(i + 1) % points.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a / 2);
}

/** isContourConvex: every turn the same way (a straight angle counts as not convex). */
function isContourConvex(points) {
  const n = points.length;
  let orientation = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n], c = points[(i + 2) % n];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    orientation |= cross > 0 ? 1 : cross < 0 ? 2 : 3;
    if (orientation === 3) return false;
  }
  return true;
}

/** approxPolyDP for a closed curve: Douglas–Peucker, as OpenCV runs it. */
function approxPolyDP(src, epsilon) {
  const count = src.length;
  if (!count) return [];
  const eps = epsilon * epsilon;
  const dst = [];
  const stack = [];
  // 1. find two roughly farthest-apart points to split the closed curve at
  let pos = 0, rightStart = 0, leEps = false, startPt;
  for (let it = 0; it < 3; it++) {
    let maxDist = 0;
    pos = (pos + rightStart) % count;
    startPt = src[pos];
    pos = (pos + 1) % count;
    for (let j = 1; j < count; j++) {
      const pt = src[pos];
      pos = (pos + 1) % count;
      const dx = pt[0] - startPt[0], dy = pt[1] - startPt[1];
      const dist = dx * dx + dy * dy;
      if (dist > maxDist) {
        maxDist = dist;
        rightStart = j;
      }
    }
    leEps = maxDist <= eps;
  }
  if (!leEps) {
    const sliceStart = pos % count;
    const sliceEnd = (rightStart + sliceStart) % count;
    stack.push([sliceEnd, sliceStart]);  // right slice
    stack.push([sliceStart, sliceEnd]);
  } else {
    dst.push(startPt);
  }
  // 2. recursive split
  while (stack.length) {
    const [start, end] = stack.pop();
    const endPt = src[end];
    let p = start;
    let first = src[p];
    p = (p + 1) % count;
    let split = -1;
    if (p !== end) {
      const dx = endPt[0] - first[0], dy = endPt[1] - first[1];
      let maxDist = 0;
      while (p !== end) {
        const pt = src[p];
        p = (p + 1) % count;
        const dist = Math.abs((pt[1] - first[1]) * dx - (pt[0] - first[0]) * dy);
        if (dist > maxDist) {
          maxDist = dist;
          split = (p + count - 1) % count;
        }
      }
      leEps = maxDist * maxDist <= eps * (dx * dx + dy * dy);
    } else {
      leEps = true;
      first = src[start];
    }
    if (leEps) {
      dst.push(first);
    } else {
      stack.push([split, end]);
      stack.push([start, split]);
    }
  }
  // 3. drop points that lie on (nearly) straight lines between their neighbours
  const n = dst.length;
  let newCount = n;
  let rpos = n - 1;
  const read = () => {
    const pt = dst[rpos];
    rpos = (rpos + 1) % n;
    return pt;
  };
  let start = read();
  let wpos = rpos;
  let pt = read();
  for (let i = 0; i < n && newCount > 2; i++) {
    const endPt = read();
    const dx = endPt[0] - start[0], dy = endPt[1] - start[1];
    const dist = Math.abs((pt[0] - start[0]) * dy - (pt[1] - start[1]) * dx);
    const inner = (pt[0] - start[0]) * (endPt[0] - pt[0]) + (pt[1] - start[1]) * (endPt[1] - pt[1]);
    if (dist * dist <= 0.5 * eps * (dx * dx + dy * dy) && dx !== 0 && dy !== 0 && inner >= 0) {
      newCount--;
      dst[wpos] = start = endPt;
      wpos = (wpos + 1) % n;
      pt = read();
      i++;
      continue;
    }
    dst[wpos] = start = pt;
    wpos = (wpos + 1) % n;
    pt = endPt;
  }
  return dst.slice(0, newCount);
}
