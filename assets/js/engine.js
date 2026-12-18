/*
 * Inkline stencil engine (v2)
 * Pure client-side raster -> binary stencil conversion.
 * No dependencies. Exposes window.StencilEngine (browser) and module.exports (Node).
 *
 * Pipeline
 *   1. Grayscale (transparency composited on white)
 *   2. XDoG edge response at a detail-dependent scale
 *   3. Adaptive local gain — equalises faint detail in low-contrast areas
 *   4. Structure-tensor coherence — weak pixels are only kept along line-like
 *      structures (isotropic grain / speckle is rejected)
 *   5. Hysteresis threshold — strong strokes seed weak, connected detail
 *   6. Optional solid ink fills for the "balanced" and "bold" styles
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

  // Tuning block (kept together so the look can be adjusted safely).
  const TUNE = {
    sigmaMax: { line: 2.05, balanced: 2.25, bold: 2.4 },   // σ at detail 0 (× scale)
    sigmaMin: { line: 1.0, balanced: 1.0, bold: 1.1 },     // σ at detail 1 (× scale)
    sigmaFloorPx: 0.7,                                     // never blur less than this (tiny images)
    tau: { line: 0.984, balanced: 0.988, bold: 0.992 },
    gainRadius: 16,        // × scale, neighbourhood for local response RMS
    gainFloor: 0.4,        // noise floor as a fraction of the global RMS
    gainMin: 0.5, gainMax: 2.4,
    cohRadius: 3.5,        // × scale, structure-tensor window
    cohLo: 0.22, cohHi: 0.8, // coherence remap to 0..1
    gateLow: 0.45,         // weak-pixel coherence gate at detail 0
    gateHigh: 0.16,        // … and at detail 1
    seedLow: 0.5,          // strong-seed fraction of coverage at detail 0
    seedHigh: 0.64,        // … and at detail 1
    coverageBoost: 1.12,   // hysteresis spends part of the quantile on seeds
    polish: true
  };

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }

  /* ------------------------------------------------------------------ */
  /* Raster helpers                                                      */
  /* ------------------------------------------------------------------ */

  /** RGBA -> float luminance (0..1), compositing transparency on white. */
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

  // Bounds checks are split out of the hot interior loops: only the first
  // and last `r` pixels of each row/column need edge clamping.
  function boxPassH(src, dst, w, h, r) {
    const inv = 1 / (2 * r + 1);
    const last = w - 1;
    const xIn0 = Math.min(r, w);
    const xIn1 = Math.max(xIn0, w - 1 - r);
    for (let y = 0; y < h; y++) {
      const base = y * w;
      let sum = (r + 1) * src[base];
      for (let k = 1; k <= r; k++) sum += src[base + (k <= last ? k : last)];
      let x = 0;
      for (; x < xIn0; x++) {
        dst[base + x] = sum * inv;
        const ax = x + r + 1;
        sum += (ax <= last ? src[base + ax] : src[base + last]) - src[base];
      }
      for (; x < xIn1; x++) {
        dst[base + x] = sum * inv;
        sum += src[base + x + r + 1] - src[base + x - r];
      }
      for (; x < w; x++) {
        dst[base + x] = sum * inv;
        sum += src[base + last] - src[base + x - r];
      }
    }
  }

  function boxPassV(src, dst, w, h, r) {
    const inv = 1 / (2 * r + 1);
    const lastY = h - 1;
    const lastRow = lastY * w;
    const yIn0 = Math.min(r, h);
    const yIn1 = Math.max(yIn0, h - 1 - r);
    const step = w;
    const addStep = (r + 1) * step;
    const subStep = r * step;
    for (let x = 0; x < w; x++) {
      let sum = (r + 1) * src[x];
      for (let k = 1; k <= r; k++) sum += src[(k <= lastY ? k : lastY) * step + x];
      let y = 0;
      let row = x;
      for (; y < yIn0; y++, row += step) {
        dst[row] = sum * inv;
        const ay = y + r + 1;
        sum += (ay <= lastY ? src[ay * step + x] : src[lastRow + x]) - src[x];
      }
      for (; y < yIn1; y++, row += step) {
        dst[row] = sum * inv;
        sum += src[row + addStep] - src[row - subStep];
      }
      const lastVal = src[lastRow + x];
      for (; y < h; y++, row += step) {
        dst[row] = sum * inv;
        sum += lastVal - src[row - subStep];
      }
    }
  }

  /**
   * Box mean with clamped borders. A reusable `scratch` buffer halves the
   * allocations; `out` may be the same array as `src` (smoothed in place).
   */
  function boxMeanInto(src, w, h, r, scratch, out) {
    if (r < 1) {
      if (out !== src) out.set(src);
      return out;
    }
    boxPassH(src, scratch, w, h, r);
    boxPassV(scratch, out, w, h, r);
    return out;
  }

  function boxMean(src, w, h, r) {
    const out = new Float32Array(w * h);
    if (r < 1) { out.set(src); return out; }
    boxMeanInto(src, w, h, r, new Float32Array(w * h), out);
    return out;
  }

  function boxSizesForGauss(sigma, n) {
    const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    if (wl < 1) wl = 1;
    const wu = wl + 2;
    const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
    const m = Math.round(mIdeal);
    const sizes = [];
    for (let i = 0; i < n; i++) sizes.push(i < m ? wl : wu);
    return sizes;
  }

  /**
   * Fast 3-pass box approximation of a Gaussian. `scratch` (optional) is a
   * Float32Array(w*h) reused across calls to cut allocations.
   */
  function gaussianBlur(src, w, h, sigma, scratch) {
    if (!(sigma > 0.25)) return new Float32Array(src);
    const a = new Float32Array(src);
    const b = scratch || new Float32Array(w * h);
    const sizes = boxSizesForGauss(sigma, 3);
    for (let pass = 0; pass < 3; pass++) {
      const r = Math.max(0, (sizes[pass] - 1) >> 1);
      if (r === 0) continue;
      const rr = Math.min(r, Math.max(1, Math.floor(Math.max(w, h) / 2)));
      boxPassH(a, b, w, h, rr);
      boxPassV(b, a, w, h, rr);
    }
    return a;
  }

  /** Threshold v such that roughly q of values[0..len) are <= v. */
  function quantile(values, q, lo, hi, bins) {
    const nBins = bins || 2048;
    const hist = new Uint32Array(nBins);
    const scale = (nBins - 1) / (hi - lo);
    let below = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v <= lo) below++;
      else if (v < hi) hist[((v - lo) * scale) | 0]++;
    }
    const target = clamp(q, 0, 1) * values.length;
    let acc = below;
    if (acc >= target) return lo;
    for (let b = 0; b < nBins; b++) {
      acc += hist[b];
      if (acc >= target) return lo + (b / scale);
    }
    return hi;
  }

  function quantileAuto(values, q) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!(hi > lo)) return lo;
    return quantile(values, q, lo, hi, 2048);
  }

  /** Remove connected ink islands smaller than minArea pixels (4-connectivity). */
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

  /** Light 3x3 majority smoothing to round off single-pixel jaggies. */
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

  /**
   * Hysteresis thresholding.
   * Strong pixels (dog < epsHi) always survive and act as seeds; weaker
   * pixels (dog < epsLo) join only when 8-connected to a seed. When `gate`
   * is given, weak pixels additionally need gate[i] === 1.
   */
  function hysteresis(dog, epsHi, epsLo, w, h, gate) {
    const n = w * h;
    const weak = new Uint8Array(n);
    const res = new Uint8Array(n);
    const stack = new Int32Array(n);
    let sp = 0;
    for (let i = 0; i < n; i++) {
      const v = dog[i];
      if (v < epsLo) {
        const strong = v < epsHi;
        if (strong || !gate || gate[i]) {
          weak[i] = 1;
          if (strong) { res[i] = 1; stack[sp++] = i; }
        }
      }
    }
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p / w) | 0;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < h - 1 ? y + 1 : h - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < w - 1 ? x + 1 : w - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const q = row + nx;
          if (weak[q] && !res[q]) { res[q] = 1; stack[sp++] = q; }
        }
      }
    }
    return res;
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

    // 1) XDoG response. Detail lowers σ (thinner, more local lines); the
    //    floor keeps smooth photos from dissolving into pixel noise.
    const sigmaBase = lerp(TUNE.sigmaMax[style], TUNE.sigmaMin[style], detail);
    const sigma = Math.max(TUNE.sigmaFloorPx, sigmaBase * scale);
    const tau = TUNE.tau[style];
    const scratch = new Float32Array(n);
    const g1 = gaussianBlur(gray, w, h, sigma, scratch);
    const g2 = gaussianBlur(gray, w, h, sigma * 1.6, scratch);
    const dog = g1;
    for (let i = 0; i < n; i++) dog[i] = g1[i] - tau * g2[i];

    // 2) Adaptive local gain: compare the local response RMS to the global
    //    RMS. Quiet areas are lifted (faint detail becomes visible) while
    //    very busy areas are damped so they do not use up the ink budget.
    let sum = 0, sum2 = 0;
    for (let i = 0; i < n; i++) { const v = dog[i]; sum += v; sum2 += v * v; }
    const mu = sum / n;
    const rms = Math.sqrt(Math.max(sum2 / n - mu * mu, 1e-12));
    {
      const R = Math.max(4, Math.round(TUNE.gainRadius * scale));
      // dog is high-pass, so its local mean is ~0 and the local RMS is well
      // approximated by sqrt(boxMean(dog²)). Buffer reuse: g2 -> sq, then m2.
      const sq = g2;
      for (let i = 0; i < n; i++) sq[i] = dog[i] * dog[i];
      const m2 = new Float32Array(n);
      boxMeanInto(sq, w, h, R, scratch, m2);
      const floor = rms * TUNE.gainFloor;
      for (let i = 0; i < n; i++) {
        const v = m2[i];
        const loc = Math.sqrt(v > 0 ? v : 0);
        const g = clamp(rms / (loc + floor), TUNE.gainMin, TUNE.gainMax);
        dog[i] *= g;
      }
    }

    // 3) Coherence gate for weak pixels. Structure tensor of the input:
    //    line-like edges have one dominant eigenvalue (high coherence),
    //    grain / speckle is isotropic (low coherence).
    const gate = new Uint8Array(n);
    {
      const R = Math.max(2, Math.round(TUNE.cohRadius * scale));
      const jxx = new Float32Array(n);
      const jyy = new Float32Array(n);
      const jxy = new Float32Array(n);
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const i = row + x;
          const dx = (gray[i + 1] - gray[i - 1]) * 0.5;
          const dy = (gray[i + w] - gray[i - w]) * 0.5;
          jxx[i] = dx * dx;
          jyy[i] = dy * dy;
          jxy[i] = dx * dy;
        }
      }
      // Smooth each tensor component in place.
      boxMeanInto(jxx, w, h, R, scratch, jxx);
      boxMeanInto(jyy, w, h, R, scratch, jyy);
      boxMeanInto(jxy, w, h, R, scratch, jxy);
      const lo = TUNE.cohLo, hi = TUNE.cohHi, span = hi - lo;
      const gateMin = lerp(TUNE.gateLow, TUNE.gateHigh, detail);
      for (let i = 0; i < n; i++) {
        const tr = jxx[i] + jyy[i];
        if (tr <= 1e-12) continue;
        const df = jxx[i] - jyy[i];
        const coh = Math.sqrt(df * df + 4 * jxy[i] * jxy[i]) / tr;
        if ((coh - lo) / span >= gateMin) gate[i] = 1;
      }
    }

    // 4) Ink budget from the sliders (same shape as v1). Hysteresis spends
    //    part of the quantile on seeds and grows connected lines into the
    //    rest, so the final coverage stays close to the requested budget.
    let baseCoverage, thickCoverage;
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
    const coverage = clamp((baseCoverage + thickCoverage) * TUNE.coverageBoost, 0.0005, 0.6);
    const seedFrac = lerp(TUNE.seedLow, TUNE.seedHigh, detail);
    const epsLo = quantileAuto(dog, coverage);
    const epsHi = quantileAuto(dog, coverage * seedFrac);
    const mask = hysteresis(dog, epsHi, epsLo, w, h, gate);

    // 5) Solid ink regions from tone (balanced / bold only).
    if (style !== 'line') {
      const fillSigma = style === 'balanced' ? sigma * 0.9 : sigma * 1.15;
      const toSmoothed = gaussianBlur(gray, w, h, fillSigma, scratch);
      const fillShare = style === 'balanced' ? lerp(0.02, 0.2, ink) : lerp(0.08, 0.4, ink);
      const fillThreshold = quantileAuto(toSmoothed, fillShare);
      for (let i = 0; i < n; i++) if (toSmoothed[i] < fillThreshold) mask[i] = 1;
    }

    // 6) Cleanup.
    const minArea = Math.max(2, Math.round(lerp(7, 3, detail) * scale * scale));
    removeSmallIslands(mask, w, h, minArea);
    let polished = mask;
    if (TUNE.polish) {
      polished = polish(mask, w, h);
      removeSmallIslands(polished, w, h, Math.max(2, Math.round(minArea * 0.7)));
    }

    let inkCount = 0;
    for (let i = 0; i < n; i++) inkCount += polished[i];
    return { mask: polished, width: w, height: h, coverage: inkCount / n };
  }

  /**
   * Paint a mask into an RGBA buffer.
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
    _internals: {
      toGrayscale, gaussianBlur, quantile, quantileAuto, removeSmallIslands,
      polish, hysteresis, boxMean, boxMeanInto, TUNE
    }
  };
});
