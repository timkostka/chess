// The rookognition square classifier (PieceNet from ../rookognition) in plain JavaScript.
//
// Weights come from vision/pieces.{json,bin}, written by tools/export_rookognition.py: float16,
// batch norm folded into the convolutions. The network is four blocks of
// (conv3x3 → ReLU → conv3x3 → ReLU → maxpool 2), global average pooling and a linear layer.
// Input: an RGB square resized to meta.size × meta.size, scaled to 0..1 and normalised with
// (x - mean) / std, like rookognition's eval_transform. Output: one probability per class in
// meta.classes ("bB" … "wR", and "none" for an empty square).

/** Build a model from the JSON metadata and the raw .bin contents (ArrayBuffer). */
export function loadModel(meta, buffer) {
  const half = new Uint16Array(buffer);
  const weights = new Float32Array(half.length);
  for (let i = 0; i < half.length; i++) weights[i] = halfToFloat(half[i]);
  return { meta, weights };
}

function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

/**
 * Classify one square. `input` is a Float32Array of 3 × size × size pixel values in 0..1,
 * channel-planar (all red, then all green, then all blue), as cropSquare() makes.
 * Returns {label, confidence, probabilities}.
 */
export function classify(model, input) {
  const logits = forward(model, input);
  const probabilities = softmax(logits);
  let best = 0;
  for (let k = 1; k < probabilities.length; k++) if (probabilities[k] > probabilities[best]) best = k;
  return { label: model.meta.classes[best], confidence: probabilities[best], probabilities };
}

/** The network's raw class scores for one input (see classify). */
export function forward(model, input) {
  const { meta, weights } = model;
  let x = new Float32Array(input.length);
  for (let i = 0; i < x.length; i++) x[i] = (input[i] - meta.mean) / meta.std;
  let channels = 3, side = meta.size;
  for (const layer of meta.layers) {
    if (layer.type === "conv") {
      x = conv3x3Relu(x, side, layer.cin, layer.cout, weights, layer.w, layer.b);
      channels = layer.cout;
    } else if (layer.type === "maxpool") {
      x = maxPool2(x, side, channels);
      side >>= 1;
    } else if (layer.type === "gap") {
      const pooled = new Float32Array(channels), area = side * side;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let i = 0; i < area; i++) sum += x[c * area + i];
        pooled[c] = sum / area;
      }
      x = pooled;
    } else if (layer.type === "linear") {
      const out = new Float32Array(layer.cout);
      for (let o = 0; o < layer.cout; o++) {
        let sum = weights[layer.b + o];
        const row = layer.w + o * layer.cin;
        for (let i = 0; i < layer.cin; i++) sum += weights[row + i] * x[i];
        out[o] = sum;
      }
      x = out;
    }
  }
  return x;
}

function softmax(logits) {
  let max = -Infinity;
  for (const v of logits) max = Math.max(max, v);
  const out = new Float32Array(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) sum += (out[i] = Math.exp(logits[i] - max));
  for (let i = 0; i < out.length; i++) out[i] /= sum;
  return out;
}

/** 3×3 convolution, padding 1, bias, then ReLU. Tensors are channel-planar, side × side. */
function conv3x3Relu(input, side, cin, cout, weights, wOffset, bOffset) {
  const P = side + 2, PP = P * P, S2 = side * side;
  const padded = new Float32Array(cin * PP);
  for (let c = 0; c < cin; c++) {
    for (let y = 0; y < side; y++) {
      padded.set(input.subarray(c * S2 + y * side, c * S2 + (y + 1) * side), c * PP + (y + 1) * P + 1);
    }
  }
  const out = new Float32Array(cout * S2);
  let co = 0;
  // Two output channels per pass share the nine input reads.
  for (; co + 1 < cout; co += 2) {
    const o = co * S2, q = o + S2;
    out.fill(weights[bOffset + co], o, q);
    out.fill(weights[bOffset + co + 1], q, q + S2);
    for (let ci = 0; ci < cin; ci++) {
      const k = wOffset + (co * cin + ci) * 9, m = k + cin * 9;
      const w0 = weights[k], w1 = weights[k + 1], w2 = weights[k + 2];
      const w3 = weights[k + 3], w4 = weights[k + 4], w5 = weights[k + 5];
      const w6 = weights[k + 6], w7 = weights[k + 7], w8 = weights[k + 8];
      const v0 = weights[m], v1 = weights[m + 1], v2 = weights[m + 2];
      const v3 = weights[m + 3], v4 = weights[m + 4], v5 = weights[m + 5];
      const v6 = weights[m + 6], v7 = weights[m + 7], v8 = weights[m + 8];
      const base = ci * PP;
      for (let y = 0; y < side; y++) {
        let a = base + y * P, i = o + y * side;
        for (let x = 0; x < side; x++, a++, i++) {
          const p0 = padded[a], p1 = padded[a + 1], p2 = padded[a + 2];
          const p3 = padded[a + P], p4 = padded[a + P + 1], p5 = padded[a + P + 2];
          const p6 = padded[a + 2 * P], p7 = padded[a + 2 * P + 1], p8 = padded[a + 2 * P + 2];
          out[i] += w0 * p0 + w1 * p1 + w2 * p2 + w3 * p3 + w4 * p4 + w5 * p5 + w6 * p6 + w7 * p7 + w8 * p8;
          out[i + S2] += v0 * p0 + v1 * p1 + v2 * p2 + v3 * p3 + v4 * p4 + v5 * p5 + v6 * p6 + v7 * p7 + v8 * p8;
        }
      }
    }
  }
  for (; co < cout; co++) {
    const o = co * S2;
    out.fill(weights[bOffset + co], o, o + S2);
    for (let ci = 0; ci < cin; ci++) {
      const k = wOffset + (co * cin + ci) * 9;
      const base = ci * PP;
      for (let y = 0; y < side; y++) {
        let a = base + y * P, i = o + y * side;
        for (let x = 0; x < side; x++, a++, i++) {
          out[i] += weights[k] * padded[a] + weights[k + 1] * padded[a + 1] + weights[k + 2] * padded[a + 2]
                  + weights[k + 3] * padded[a + P] + weights[k + 4] * padded[a + P + 1] + weights[k + 5] * padded[a + P + 2]
                  + weights[k + 6] * padded[a + 2 * P] + weights[k + 7] * padded[a + 2 * P + 1] + weights[k + 8] * padded[a + 2 * P + 2];
        }
      }
    }
  }
  for (let i = 0; i < out.length; i++) if (out[i] < 0) out[i] = 0;
  return out;
}

function maxPool2(input, side, channels) {
  const half = side >> 1, out = new Float32Array(channels * half * half);
  for (let c = 0; c < channels; c++) {
    for (let y = 0; y < half; y++) {
      for (let x = 0; x < half; x++) {
        const i = c * side * side + 2 * y * side + 2 * x;
        out[c * half * half + y * half + x] = Math.max(input[i], input[i + 1], input[i + side], input[i + side + 1]);
      }
    }
  }
  return out;
}

/**
 * Cut the box [x0, y0, x1, y1] (image pixels, may be fractional) out of RGBA image data
 * {data, width, height} and resize it to size × size with an antialiased bilinear (triangle)
 * filter, as PIL and torchvision's Resize(antialias=True) do. Returns channel-planar RGB
 * values in 0..1.
 */
export function cropSquare(image, box, size) {
  const [x0, y0, x1, y1] = box;
  const xs = filterTaps(x0, x1, size, image.width);
  const ys = filterTaps(y0, y1, size, image.height);
  const { data, width } = image;
  // Horizontal pass over the rows the vertical pass needs.
  const rowLo = ys.lo, rowHi = ys.hi;
  const rows = rowHi - rowLo;
  const tmp = new Float32Array(3 * rows * size);
  for (let r = 0; r < rows; r++) {
    const src = (rowLo + r) * width;
    for (let ox = 0; ox < size; ox++) {
      const { start, w } = xs.taps[ox];
      let sr = 0, sg = 0, sb = 0;
      for (let k = 0; k < w.length; k++) {
        const j = (src + start + k) * 4;
        sr += w[k] * data[j];
        sg += w[k] * data[j + 1];
        sb += w[k] * data[j + 2];
      }
      tmp[r * size + ox] = sr;
      tmp[rows * size + r * size + ox] = sg;
      tmp[2 * rows * size + r * size + ox] = sb;
    }
  }
  const out = new Float32Array(3 * size * size);
  for (let c = 0; c < 3; c++) {
    for (let oy = 0; oy < size; oy++) {
      const { start, w } = ys.taps[oy];
      for (let ox = 0; ox < size; ox++) {
        let s = 0;
        for (let k = 0; k < w.length; k++) s += w[k] * tmp[c * rows * size + (start - rowLo + k) * size + ox];
        out[c * size * size + oy * size + ox] = Math.min(1, Math.max(0, s / 255));
      }
    }
  }
  return out;
}

/** Triangle-filter taps mapping [lo, hi) of a length-`limit` axis onto `size` outputs. */
function filterTaps(lo, hi, size, limit) {
  const scale = (hi - lo) / size;
  const support = Math.max(1, scale);
  const taps = [];
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < size; i++) {
    const center = lo + (i + 0.5) * scale;
    const start = Math.max(0, Math.floor(center - support + 0.5));
    const end = Math.min(limit, Math.floor(center + support + 0.5));
    const w = [];
    let total = 0;
    for (let j = start; j < end; j++) {
      const t = Math.max(0, 1 - Math.abs((j + 0.5 - center) / support));
      w.push(t);
      total += t;
    }
    if (!total) {
      // The box lies outside the image: repeat the nearest edge pixel.
      const edge = Math.min(limit - 1, Math.max(0, Math.floor(center)));
      taps.push({ start: edge, w: [1] });
      min = Math.min(min, edge);
      max = Math.max(max, edge + 1);
      continue;
    }
    taps.push({ start, w: w.map(t => t / total) });
    min = Math.min(min, start);
    max = Math.max(max, end);
  }
  return { taps, lo: min, hi: max };
}
