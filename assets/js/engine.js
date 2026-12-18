/*
 * Inkline stencil engine
 * Pure client-side raster -> binary stencil conversion.
 * No dependencies. Exposes window.StencilEngine (browser) and module.exports (Node).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.StencilEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STYLES = /** @type {const} */ (['line', 'balanced', 'bold']);

  const DEFAULTS = {
    style: 'line',
    detail: 0.5,
    weight: 0.55,
    ink: 0.5
  };

  const STYLE_DEFAULTS = {
    line: { detail: 0.5, weight: 0.55, ink: 0.5 },
    balanced: { detail: 0.52, weight: 0.5, ink: 0.5 },
    bold: { detail: 0.5, weight: 0.5, ink: 0.5 }
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  /* ------------------------------------------------------------------ */
  /* Raster helpers                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * Convert RGBA pixels to float luminance (0..1), compositing transparency on white.
   */
  function toGrayscale(rgba, width, height) {
    const n = width * height;
    const gray = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const a = rgba[p + 3] / 255;
      const luma = (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) / 255;
      gray[i] = luma * a + (1 - a);
    }
    return gray;
  }

  function boxPassH(src, dst, w, h, r) {
    const inv = 1 / (2 * r + 1);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      for (let k = -r; k <= r; k++) {
        const x = k < 0 ? 0 : k >= w ? w - 1 : k;
        sum += src[row + x];
      }
      for (let x = 0; x < w; x++) {
        dst[row + x] = sum * inv;
        const addX = x + r + 1;
        const subX = x - r;
        sum += src[row + (addX < w ? addX : w - 1)] - src[row + (subX >= 0 ? subX : 0)];
      }
    }
  }

  function boxPassV(src, dst, w, h, r) {
    const inv = 1 / (2 * r + 1);
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) {
        const y = k < 0 ? 0 : k >= h ? h - 1 : k;
        sum += src[y * w + x];
      }
      for (let y = 0; y < h; y++) {
        dst[y * w + x] = sum * inv;
        const addY = y + r + 1;
        const subY = y - r;
        sum += src[(addY < h ? addY : h - 1) * w + x] - src[(subY >= 0 ? subY : 0) * w + x];
      }
    }
  }

  function boxSizesForGauss(sigma, n) {
    const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    if (wl < 1) wl = 1;
    const wu = wl + 2;
    const mIdeal =
      (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
    const m = Math.round(mIdeal);
    const sizes = [];
    for (let i = 0; i < n; i++) sizes.push(i < m ? wl : wu);
    return sizes;
  }

  /**
   * Fast 3-pass box blur approximation of a Gaussian.
   */
  function gaussianBlur(src, w, h, sigma) {
    if (!(sigma > 0.25)) return new Float32Array(src);
    const n = w * h;
    let a = new Float32Array(src);
    let b = new Float32Array(n);
    const sizes = boxSizesForGauss(sigma, 3);
    for (let pass = 0; pass < 3; pass++) {
      const r = Math.max(0, (sizes[pass] - 1) >> 1);
      if (r === 0) continue;
      // Clamp radius to something sensible for tiny images
      const rr = Math.min(r, Math.max(1, Math.floor(Math.max(w, h) / 2)));
      boxPassH(a, b, w, h, rr);
      boxPassV(b, a, w, h, rr);
    }
    return a;
  }

  /**
   * Quantile threshold from a histogram. Returns v such that measure(values <= v) ~= q.
   */
  function quantile(values, q, lo, hi, bins) {
    const hist = new Uint32Array(bins);
    const scale = (bins - 1) / (hi - lo);
    let below = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v <= lo) below++;
      else if (v < hi) hist[((v - lo) * scale) | 0]++;
    }
    const target = q * values.length;
    let acc = below;
    if (acc >= target) return lo;
    for (let b = 0; b < bins; b++) {
      acc += hist[b];
      if (acc >= target) return lo + (b / scale);
    }
    return hi;
  }

  /**
   * Remove connected ink islands smaller than minArea pixels (4-connectivity).
   */
  function removeSmallIslands(mask, w, h, minArea) {
    if (minArea <= 1) return 0;
    const n = w * h;
    const stack = new Int32Array(n);
    const comp = new Int32Array(n);
    let removed = 0;
    for (let start = 0; start < n; start++) {
      if (mask[start] !== 1) continue;
      let sp = 0;
      let count = 0;
      stack[sp++] = start;
      mask[start] = 2;
      while (sp > 0) {
        const p = stack[--sp];
        comp[count++] = p;
        const x = p % w;
        const y = (p / w) | 0;
        if (x > 0 && mask[p - 1] === 1) { mask[p - 1] = 2; stack[sp++] = p - 1; }
        if (x < w - 1 && mask[p + 1] === 1) { mask[p + 1] = 2; stack[sp++] = p + 1; }
        if (y > 0 && mask[p - w] === 1) { mask[p - w] = 2; stack[sp++] = p - w; }
        if (y < h - 1 && mask[p + w] === 1) { mask[p + w] = 2; stack[sp++] = p + w; }
      }
      if (count < minArea) {
        for (let i = 0; i < count; i++) mask[comp[i]] = 0;
        removed += count;
      }
    }
    for (let i = 0; i < n; i++) if (mask[i] === 2) mask[i] = 1;
    return removed;
  }

  /**
   * Light 3x3 majority smoothing to round off single-pixel jaggies.
   */
  function polish(mask, w, h) {
    const out = new Uint8Array(mask);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        const c =
          mask[i - w - 1] + mask[i - w] + mask[i - w + 1] +
          mask[i - 1] + mask[i] + mask[i + 1] +
          mask[i + w - 1] + mask[i + w] + mask[i + w + 1];
        if (mask[i]) {
          if (c <= 2) out[i] = 0;
        } else if (c >= 7) {
          out[i] = 1;
        }
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Core conversion                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * @param {{data: Uint8ClampedArray|Uint8Array, width: number, height: number}} imageData
   * @param {{style?: string, detail?: number, weight?: number, ink?: number}} [options]
   * @returns {{mask: Uint8Array, width: number, height: number, coverage: number}}
   */
  function convert(imageData, options) {
    const w = imageData.width;
    const h = imageData.height;
    const n = w * h;
    const opts = Object.assign({}, DEFAULTS, options || {});
    const style = STYLES.includes(opts.style) ? opts.style : 'line';
    const detail = clamp(+opts.detail, 0, 1);
    const weight = clamp(+opts.weight, 0, 1);
    const ink = clamp(+opts.ink, 0, 1);

    const scale = Math.max(w, h) / 1000;
    const gray = toGrayscale(imageData.data, w, h);

    // Detail: smaller sigma keeps fine edges, larger sigma keeps only bold shapes.
    let sigma;
    if (style === 'line') sigma = lerp(2.05, 0.62, detail);
    else if (style === 'balanced') sigma = lerp(2.25, 0.72, detail);
    else sigma = lerp(2.4, 0.85, detail);
    sigma = Math.max(0.45, sigma * scale);

    // XDoG response (dark-side edges are negative).
    const g1 = gaussianBlur(gray, w, h, sigma);
    const g2 = gaussianBlur(gray, w, h, sigma * 1.6);
    const tau = style === 'bold' ? 0.992 : style === 'balanced' ? 0.988 : 0.984;
    const dog = new Float32Array(n);
    for (let i = 0; i < n; i++) dog[i] = g1[i] - tau * g2[i];

    // Detail decides how many weak/fine edges are allowed in; weight then
    // adds ink around them. Both end up as a single XDoG quantile.
    let baseCoverage;
    let thickCoverage;
    if (style === 'line') {
      baseCoverage = lerp(0.006, 0.034, Math.pow(detail, 1.15));
      thickCoverage = lerp(0.004, 0.07, Math.pow(weight, 1.1));
    } else if (style === 'balanced') {
      baseCoverage = lerp(0.004, 0.02, detail);
      thickCoverage = lerp(0.003, 0.042, Math.pow(weight, 1.1));
    } else {
      baseCoverage = lerp(0.003, 0.016, detail);
      thickCoverage = lerp(0.002, 0.034, Math.pow(weight, 1.1));
    }
    const coverage = baseCoverage + thickCoverage;

    const edgeEps = quantile(dog, coverage, -0.4, 0.2, 1024);
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (dog[i] < edgeEps) mask[i] = 1;
    }

    if (style !== 'line') {
      // Solid ink regions from tone. Instead of a fixed brightness cutoff
      // (which swallows dark photo backgrounds), cap how much of the frame
      // may become solid black. This keeps the result readable on any photo.
      const fillSigma = style === 'balanced' ? sigma * 0.9 : sigma * 1.15;
      const toSmoothed = gaussianBlur(gray, w, h, fillSigma);
      const fillShare =
        style === 'balanced' ? lerp(0.02, 0.2, ink) : lerp(0.08, 0.4, ink);
      const fillThreshold = quantile(toSmoothed, fillShare, 0, 1, 512);
      for (let i = 0; i < n; i++) {
        if (toSmoothed[i] < fillThreshold) mask[i] = 1;
      }
    }

    // Cleanup: drop tiny specks. Thresholds are in 1000px-reference pixels.
    const minArea = Math.max(2, Math.round(lerp(7, 3, detail) * scale * scale));
    removeSmallIslands(mask, w, h, minArea);
    const polished = polish(mask, w, h);
    removeSmallIslands(polished, w, h, Math.max(2, Math.round(minArea * 0.7)));

    let inkCount = 0;
    for (let i = 0; i < n; i++) inkCount += polished[i];
    return { mask: polished, width: w, height: h, coverage: inkCount / n };
  }

  /**
   * Paint a mask into an RGBA buffer.
   * @param {Uint8Array} mask
   * @param {number} width
   * @param {number} height
   * @param {{transparent?: boolean, ink?: [number, number, number]}} [opts]
   */
  function render(mask, width, height, opts) {
    const o = opts || {};
    const ink = o.ink || [12, 12, 11];
    const out = new Uint8ClampedArray(width * height * 4);
    if (o.transparent) {
      for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
        if (mask[i]) {
          out[p] = ink[0]; out[p + 1] = ink[1]; out[p + 2] = ink[2]; out[p + 3] = 255;
        }
      }
    } else {
      for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
        if (mask[i]) {
          out[p] = ink[0]; out[p + 1] = ink[1]; out[p + 2] = ink[2];
        } else {
          out[p] = 255; out[p + 1] = 255; out[p + 2] = 255;
        }
        out[p + 3] = 255;
      }
    }
    return out;
  }

  return {
    STYLES,
    DEFAULTS,
    STYLE_DEFAULTS,
    convert,
    render,
    // exported for tests / tuning
    _internals: { toGrayscale, gaussianBlur, quantile, removeSmallIslands, polish }
  };
});
