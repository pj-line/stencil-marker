/*
 * Inkline — app controller
 * Everything runs locally in the browser: no uploads, no backend.
 */
(function () {
  'use strict';

  const engine = window.StencilEngine;
  const SAMPLES = window.INKLINE_SAMPLES || [];

  /* ---------- Constants ---------- */
  const PREVIEW_MAX = 1100;   // longest side for live preview
  const SAVE_MAX = 2560;      // longest side for saved files
  const PRINT_MAX = 3200;     // longest side for print pages (keeps memory safe on phones)
  const PRINT_DPI = 300;
  const MM_PER_INCH = 25.4;
  const MAX_UPLOAD_SIDE = 4096; // cap huge camera files before processing
  const ZOOM_MIN = 1;
  const ZOOM_MAX = 6;

  const STYLES = {
    line: {
      name: 'เส้นสะอาด',
      note: 'โครงเส้นคมชัด เหมาะกับภาพถ่ายและลายเส้นละเอียด',
      defaults: { detail: 0.5, weight: 0.55, ink: 0.5 },
      showInk: false
    },
    balanced: {
      name: 'สมดุล',
      note: 'โครงเส้นพร้อมเงาดำบางส่วน ให้ความรู้สึกลายสักจริง',
      defaults: { detail: 0.52, weight: 0.5, ink: 0.5 },
      showInk: true
    },
    bold: {
      name: 'สายดำ',
      note: 'เน้นบล็อกหมึกหนาและเงาดำเข้ม เหมาะกับงาน blackwork',
      defaults: { detail: 0.5, weight: 0.5, ink: 0.5 },
      showInk: true
    }
  };

  /* ---------- Tiny DOM helpers ---------- */
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- Elements ---------- */
  const el = {
    emptyView: $('#emptyView'),
    studioView: $('#studioView'),
    newImageBtn: $('#newImageBtn'),
    helpBtn: $('#helpBtn'),
    sampleRow: $('#sampleRow'),
    dropZone: $('#dropZone'),
    pickBtn: $('#pickBtn'),
    cameraBtn: $('#cameraBtn'),
    fileInput: $('#fileInput'),
    cameraInput: $('#cameraInput'),
    stage: $('#stage'),
    stageHint: $('#stageHint'),
    sheet: $('#sheet'),
    resultCanvas: $('#resultCanvas'),
    originalCanvas: $('#originalCanvas'),
    processingChip: $('#processingChip'),
    processingText: $('#processingText'),
    viewSeg: $('.seg[aria-label="มุมมองภาพ"]'),
    zoomOut: $('#zoomOut'),
    zoomIn: $('#zoomIn'),
    zoomReset: $('#zoomReset'),
    fileName: $('#fileName'),
    fileDims: $('#fileDims'),
    cropBtn: $('#cropBtn'),
    styleGrid: $('.style-grid'),
    styleNote: $('#styleNote'),
    resetStyleBtn: $('#resetStyleBtn'),
    detailRange: $('#detailRange'),
    detailOut: $('#detailOut'),
    weightRange: $('#weightRange'),
    weightOut: $('#weightOut'),
    inkRange: $('#inkRange'),
    inkOut: $('#inkOut'),
    inkRow: $('#inkRow'),
    moreToggle: $('#moreToggle'),
    morePanel: $('#morePanel'),
    flipSwitch: $('#flipSwitch'),
    rotateLeft: $('#rotateLeft'),
    rotateRight: $('#rotateRight'),
    saveBtn: $('#saveBtn'),
    printBtn: $('#printBtn'),
    actionBar: $('#actionBar'),
    saveDialog: $('#saveDialog'),
    formatSeg: $('#formatSeg'),
    transparentRow: $('#transparentRow'),
    transparentSwitch: $('#transparentSwitch'),
    transparentHint: $('#transparentHint'),
    exportDims: $('#exportDims'),
    exportColorMode: $('#exportColorMode'),
    downloadBtn: $('#downloadBtn'),
    shareBtn: $('#shareBtn'),
    printDialog: $('#printDialog'),
    printWidth: $('#printWidth'),
    printHeight: $('#printHeight'),
    fitPageBtn: $('#fitPageBtn'),
    printSummary: $('#printSummary'),
    printSummaryTitle: $('#printSummaryTitle'),
    printSummaryText: $('#printSummaryText'),
    paperIcon: $('#printSummary .paper-icon'),
    paperIconLabel: $('#paperIconLabel'),
    doPrintBtn: $('#doPrintBtn'),
    cropDialog: $('#cropDialog'),
    cropArea: $('#cropArea'),
    cropFrame: $('#cropFrame'),
    cropCanvas: $('#cropCanvas'),
    cropBox: $('#cropBox'),
    cropCancel: $('#cropCancel'),
    cropApply: $('#cropApply'),
    helpDialog: $('#helpDialog'),
    installCard: $('#installCard'),
    installBtn: $('#installBtn'),
    printRoot: $('#printRoot'),
    printPageStyle: $('#printPageStyle'),
    dropOverlay: $('#dropOverlay'),
    toast: $('#toast'),
    toastText: $('#toastText')
  };

  /* ---------- State ---------- */
  const state = {
    // source
    source: null,          // HTMLCanvasElement with the loaded raster (or preview raster for samples)
    naturalW: 0,           // dimensions of `source`
    naturalH: 0,
    svg: null,             // SVG markup when a built-in sample is loaded
    svgInfo: null,         // { width, height } viewBox size of the sample
    svgRaster: null,       // cached raster of the sample at the last requested size
    fileName: '',
    crop: null,            // { x, y, w, h } normalised in oriented space, or null = full image
    rotation: 0,           // 0 / 90 / 180 / 270 clockwise
    flip: false,
    // look
    style: 'line',
    detail: 0.5,
    weight: 0.55,
    ink: 0.5,
    // view
    view: 'result',
    aspect: 0,             // output width / height
    sheetW: 0,
    sheetH: 0,
    zoom: 1,
    tx: 0,
    ty: 0,
    // export prefs
    saveFormat: 'png',
    saveTransparent: false,
    printWidth: 0,         // cm
    // misc
    exporting: false,
    printing: false
  };

  let previewJob = 0;
  let previewTimer = 0;
  let busyDepth = 0;
  let busyShowTimer = 0;
  let toastTimer = 0;
  let deferredInstall = null;
  let canShareFiles = false;

  /* ================================================================== */
  /* Source rendering helpers                                            */
  /* ================================================================== */

  /**
   * Draw `img` into ctx using orientation (rotation + flip) and an optional crop
   * rect expressed in oriented coordinates. Output fills outW x outH.
   */
  function drawOriented(ctx, img, o, outW, outH) {
    const rot = ((o.rotation % 360) + 360) % 360;
    const swapped = rot === 90 || rot === 270;
    const ow = swapped ? o.naturalH : o.naturalW;
    const oh = swapped ? o.naturalW : o.naturalH;
    const c = o.crop || { x: 0, y: 0, w: 1, h: 1 };
    const cx = c.x * ow;
    const cy = c.y * oh;
    const cw = Math.max(1e-4, c.w * ow);
    const ch = Math.max(1e-4, c.h * oh);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.scale(outW / cw, outH / ch);
    ctx.translate(-cx, -cy);
    // Canvas composes transforms right-to-left: whatever is set first runs last.
    // The mirror therefore has to be declared before the rotation so the visible
    // result is flip(rotate(image)) — i.e. the flip mirrors the *oriented* canvas
    // (width ow), not the raw source pixels. This keeps flip + 90°/270° exact.
    if (o.flip) {
      ctx.translate(ow, 0);
      ctx.scale(-1, 1);
    }
    if (rot === 90) ctx.transform(0, 1, -1, 0, o.naturalH, 0);
    else if (rot === 180) ctx.transform(-1, 0, 0, -1, o.naturalW, o.naturalH);
    else if (rot === 270) ctx.transform(0, -1, 1, 0, 0, o.naturalW);
    ctx.drawImage(img, 0, 0, o.naturalW, o.naturalH);
    ctx.restore();
  }

  /** Native (full-resolution) pixel dimensions of the oriented + cropped artwork. */
  function nativeOutputDims() {
    let nw = state.naturalW;
    let nh = state.naturalH;
    if (state.svg && state.svgInfo) {
      nw = state.svgInfo.width;
      nh = state.svgInfo.height;
    }
    const swapped = state.rotation === 90 || state.rotation === 270;
    const ow = swapped ? nh : nw;
    const oh = swapped ? nw : nh;
    const c = state.crop || { x: 0, y: 0, w: 1, h: 1 };
    return {
      w: Math.max(1, Math.round(c.w * ow)),
      h: Math.max(1, Math.round(c.h * oh))
    };
  }

  /** Rasterise the built-in sample SVG at a given longest side. */
  async function rasterizeSvg(targetLong) {
    const info = state.svgInfo;
    const scale = targetLong / Math.max(info.width, info.height);
    const w = Math.max(2, Math.round(info.width * scale));
    const h = Math.max(2, Math.round(info.height * scale));
    if (state.svgRaster && state.svgRaster.width === w && state.svgRaster.height === h) {
      return { canvas: state.svgRaster, w: w, h: h };
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const url = URL.createObjectURL(new Blob([state.svg], { type: 'image/svg+xml;charset=utf-8' }));
    try {
      const img = new Image();
      img.decoding = 'async';
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('โหลดภาพตัวอย่างไม่สำเร็จ'));
        img.src = url;
      });
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
    } finally {
      URL.revokeObjectURL(url);
    }
    state.svgRaster = canvas;
    return { canvas: canvas, w: w, h: h };
  }

  /**
   * Run the stencil engine on the current source.
   * @param {number} longSide desired longest side of the output in pixels
   * @param {{allowUpscale?: boolean}} [opts]
   * @returns {Promise<{mask: Uint8Array, width: number, height: number, coverage: number}>}
   */
  async function renderStencil(longSide, opts) {
    const allowUpscale = !!(opts && opts.allowUpscale);
    let raster, nw, nh;
    if (state.svg) {
      const r = await rasterizeSvg(longSide);
      raster = r.canvas;
      nw = r.w;
      nh = r.h;
    } else {
      raster = state.source;
      nw = state.naturalW;
      nh = state.naturalH;
    }
    if (!raster) throw new Error('ยังไม่มีภาพ');

    const rot = state.rotation;
    const swapped = rot === 90 || rot === 270;
    const ow = swapped ? nh : nw;
    const oh = swapped ? nw : nh;
    const c = state.crop || { x: 0, y: 0, w: 1, h: 1 };
    const cw = Math.max(1, c.w * ow);
    const ch = Math.max(1, c.h * oh);
    const cropLong = Math.max(cw, ch);

    let target = allowUpscale ? longSide : Math.min(longSide, cropLong);
    target = Math.max(32, target);
    const k = target / cropLong;
    const outW = Math.max(1, Math.round(cw * k));
    const outH = Math.max(1, Math.round(ch * k));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    drawOriented(ctx, raster, {
      naturalW: nw, naturalH: nh, rotation: rot, flip: state.flip, crop: state.crop
    }, outW, outH);

    const imageData = ctx.getImageData(0, 0, outW, outH);
    // Release the backing store early — the ImageData copy is what the engine needs.
    canvas.width = 0;
    canvas.height = 0;
    return engine.convert(imageData, {
      style: state.style, detail: state.detail, weight: state.weight, ink: state.ink
    });
  }

  /* ================================================================== */
  /* Preview pipeline                                                    */
  /* ================================================================== */

  function setBusy(on, text) {
    if (text) el.processingText.textContent = text;
    busyDepth = Math.max(0, busyDepth + (on ? 1 : -1));
    if (busyDepth > 0) {
      clearTimeout(busyShowTimer);
      busyShowTimer = setTimeout(() => el.processingChip.classList.add('is-on'), 110);
    } else {
      clearTimeout(busyShowTimer);
      el.processingChip.classList.remove('is-on');
    }
  }

  function schedulePreview(delay) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { processPreview(); }, delay == null ? 70 : delay);
  }

  async function processPreview() {
    if (!state.source) return;
    const job = ++previewJob;
    setBusy(true, 'กำลังปรับเส้น…');
    await nextFrame();
    if (job !== previewJob) { setBusy(false); return; }
    try {
      const res = await renderStencil(PREVIEW_MAX, { allowUpscale: false });
      if (job !== previewJob) return;

      const rc = el.resultCanvas;
      rc.width = res.width;
      rc.height = res.height;
      const rctx = rc.getContext('2d');
      const rgba = engine.render(res.mask, res.width, res.height, { transparent: false });
      rctx.putImageData(new ImageData(rgba, res.width, res.height), 0, 0);

      // Original view
      const oc = el.originalCanvas;
      oc.width = res.width;
      oc.height = res.height;
      const octx = oc.getContext('2d');
      octx.fillStyle = '#FFFFFF';
      octx.fillRect(0, 0, res.width, res.height);
      drawOriented(octx, state.source, {
        naturalW: state.naturalW, naturalH: state.naturalH,
        rotation: state.rotation, flip: state.flip, crop: state.crop
      }, res.width, res.height);

      state.aspect = res.width / res.height;
      fitSheet(false);
    } catch (err) {
      console.error(err);
      showToast('แปลงภาพไม่สำเร็จ ลองใช้ภาพอื่นหรือครอปใหม่', true);
    } finally {
      if (job === previewJob) setBusy(false);
    }
  }

  function syncInfo() {
    const d = nativeOutputDims();
    el.fileName.textContent = state.fileName || 'ภาพ';
    el.fileDims.textContent = d.w + ' × ' + d.h + ' px';
  }

  /* ================================================================== */
  /* Stage: fit · zoom · pan                                             */
  /* ================================================================== */

  function fitSheet(resetView) {
    if (!state.aspect) return;
    const rect = el.stage.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const pad = rect.width < 480 ? 26 : 52;
    const availW = Math.max(30, rect.width - pad);
    const availH = Math.max(30, rect.height - pad);
    let w, h;
    if (state.aspect >= 1) {
      w = Math.min(availW, availH * state.aspect);
      h = w / state.aspect;
    } else {
      h = Math.min(availH, availW / state.aspect);
      w = h * state.aspect;
    }
    state.sheetW = w;
    state.sheetH = h;
    el.sheet.style.width = w + 'px';
    el.sheet.style.height = h + 'px';
    if (resetView) {
      state.zoom = 1;
      state.tx = 0;
      state.ty = 0;
    }
    applyTransform();
  }

  function applyTransform() {
    el.sheet.style.transform =
      'translate(calc(-50% + ' + state.tx.toFixed(1) + 'px), calc(-50% + ' + state.ty.toFixed(1) + 'px)) scale(' + state.zoom.toFixed(4) + ')';
    el.zoomReset.textContent = Math.round(state.zoom * 100) + '%';
  }

  function clampPan() {
    if (state.zoom <= 1.001) { state.tx = 0; state.ty = 0; return; }
    const maxX = (state.sheetW * (state.zoom - 1)) / 2 + 30;
    const maxY = (state.sheetH * (state.zoom - 1)) / 2 + 30;
    state.tx = clamp(state.tx, -maxX, maxX);
    state.ty = clamp(state.ty, -maxY, maxY);
  }

  /** Zoom keeping the stage-relative point (cx, cy) (measured from stage centre) fixed. */
  function setZoom(z, cx, cy) {
    const px = cx || 0;
    const py = cy || 0;
    const next = clamp(z, ZOOM_MIN, ZOOM_MAX);
    if (Math.abs(next - state.zoom) < 0.0005) return;
    const ratio = next / state.zoom;
    state.tx = px - (px - state.tx) * ratio;
    state.ty = py - (py - state.ty) * ratio;
    state.zoom = next;
    if (next <= 1.001) { state.zoom = 1; state.tx = 0; state.ty = 0; }
    clampPan();
    applyTransform();
  }

  function resetZoom() {
    state.zoom = 1;
    state.tx = 0;
    state.ty = 0;
    applyTransform();
  }

  function hideStageHint() {
    if (el.stageHint) el.stageHint.classList.add('is-hidden');
  }

  function initStageGestures() {
    const stage = el.stage;
    const pointers = new Map();
    let panBase = null;
    let pinchBase = null;
    let tapInfo = null;
    let lastTap = { t: 0, x: 0, y: 0 };

    function beginPan() {
      const p = pointers.values().next().value;
      panBase = { x: p.x, y: p.y, tx: state.tx, ty: state.ty, moved: panBase ? panBase.moved : false };
      pinchBase = null;
    }

    function beginPinch() {
      const pts = Array.from(pointers.values());
      const a = pts[0];
      const b = pts[1];
      pinchBase = {
        dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        zoom: state.zoom,
        tx: state.tx,
        ty: state.ty
      };
      panBase = null;
    }

    stage.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      try { stage.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      hideStageHint();
      tapInfo = { t: performance.now(), x: e.clientX, y: e.clientY };
      if (pointers.size === 1) beginPan();
      else if (pointers.size === 2) { tapInfo = null; beginPinch(); }
      else { panBase = null; pinchBase = null; }
      stage.classList.add(pointers.size > 1 ? 'is-pinching' : 'is-dragging');
    });

    stage.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      p.x = e.clientX;
      p.y = e.clientY;

      if (pointers.size >= 2 && pinchBase) {
        const pts = Array.from(pointers.values());
        const a = pts[0];
        const b = pts[1];
        const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const z = clamp(pinchBase.zoom * (dist / pinchBase.dist), ZOOM_MIN, ZOOM_MAX);
        state.zoom = z;
        state.tx = pinchBase.tx + (midX - pinchBase.midX);
        state.ty = pinchBase.ty + (midY - pinchBase.midY);
        if (z <= 1.001) { state.zoom = 1; state.tx = 0; state.ty = 0; }
        clampPan();
        applyTransform();
      } else if (pointers.size === 1 && panBase) {
        const dx = e.clientX - panBase.x;
        const dy = e.clientY - panBase.y;
        if (Math.abs(dx) + Math.abs(dy) > 5) panBase.moved = true;
        if (state.zoom > 1.001) {
          state.tx = panBase.tx + dx;
          state.ty = panBase.ty + dy;
          clampPan();
          applyTransform();
        }
      }
    });

    function endPointer(e) {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      try { stage.releasePointerCapture(e.pointerId); } catch (err) { /* noop */ }

      if (pointers.size === 1) {
        beginPan();
        // Continue a pinch with one finger: allow panning from here.
        stage.classList.add('is-dragging');
        stage.classList.remove('is-pinching');
      } else if (pointers.size === 0) {
        const wasTap = e.type === 'pointerup' && tapInfo && !(panBase && panBase.moved) &&
          performance.now() - tapInfo.t < 320 &&
          Math.abs(e.clientX - tapInfo.x) < 8 && Math.abs(e.clientY - tapInfo.y) < 8;
        if (wasTap) {
          const now = performance.now();
          const near = Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 34;
          if (now - lastTap.t < 340 && near) {
            // Double tap: toggle zoom
            if (state.zoom > 1.05) resetZoom();
            else {
              const rect = stage.getBoundingClientRect();
              setZoom(2.4, e.clientX - (rect.left + rect.width / 2), e.clientY - (rect.top + rect.height / 2));
            }
            lastTap = { t: 0, x: 0, y: 0 };
          } else {
            lastTap = { t: now, x: e.clientX, y: e.clientY };
          }
        }
        panBase = null;
        pinchBase = null;
        tapInfo = null;
        stage.classList.remove('is-dragging', 'is-pinching');
      } else {
        panBase = null;
        pinchBase = null;
      }
    }
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    stage.addEventListener('lostpointercapture', (e) => {
      if (pointers.has(e.pointerId)) { pointers.delete(e.pointerId); if (pointers.size === 0) { panBase = null; pinchBase = null; stage.classList.remove('is-dragging', 'is-pinching'); } }
    });

    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      hideStageHint();
      const rect = stage.getBoundingClientRect();
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016));
      setZoom(state.zoom * factor, cx, cy);
    }, { passive: false });

    stage.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (state.zoom > 1.05) resetZoom();
      else {
        const rect = stage.getBoundingClientRect();
        setZoom(2.4, e.clientX - (rect.left + rect.width / 2), e.clientY - (rect.top + rect.height / 2));
      }
    });

    el.zoomIn.addEventListener('click', () => { hideStageHint(); setZoom(state.zoom * 1.35, 0, 0); });
    el.zoomOut.addEventListener('click', () => { hideStageHint(); setZoom(state.zoom / 1.35, 0, 0); });
    el.zoomReset.addEventListener('click', () => { hideStageHint(); resetZoom(); });

    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        if (el.studioView.hidden) return;
        fitSheet(false);
      });
      ro.observe(stage);
    }
    window.addEventListener('resize', () => { if (!el.studioView.hidden) fitSheet(false); });
  }

  function setView(view) {
    state.view = view === 'original' ? 'original' : 'result';
    el.sheet.dataset.view = state.view;
    $$('.seg-btn', el.viewSeg).forEach((btn) => {
      const on = btn.dataset.view === state.view;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  /* ================================================================== */
  /* Controls                                                            */
  /* ================================================================== */

  function setRange(input, out, value) {
    const n = Math.round(clamp(value, 0, 1) * 100);
    input.value = String(n);
    out.textContent = String(n);
    input.style.setProperty('--fill', n + '%');
  }

  function syncControls() {
    $$('.style-card', el.styleGrid).forEach((btn) => {
      const on = btn.dataset.style === state.style;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    el.styleNote.textContent = STYLES[state.style].note;
    el.inkRow.hidden = !STYLES[state.style].showInk;
    setRange(el.detailRange, el.detailOut, state.detail);
    setRange(el.weightRange, el.weightOut, state.weight);
    setRange(el.inkRange, el.inkOut, state.ink);
    el.flipSwitch.setAttribute('aria-checked', state.flip ? 'true' : 'false');
  }

  function applyStyleDefaults(style) {
    const d = STYLES[style].defaults;
    state.detail = d.detail;
    state.weight = d.weight;
    state.ink = d.ink;
  }

  function selectStyle(style) {
    if (!STYLES[style]) return;
    state.style = style;
    applyStyleDefaults(style);
    syncControls();
    schedulePreview(0);
  }

  function initControls() {
    el.styleGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('.style-card');
      if (!btn) return;
      if (btn.dataset.style === state.style) return;
      selectStyle(btn.dataset.style);
    });

    el.resetStyleBtn.addEventListener('click', () => {
      applyStyleDefaults(state.style);
      syncControls();
      schedulePreview(0);
    });

    const bindRange = (input, out, key) => {
      input.addEventListener('input', () => {
        const n = clamp(parseInt(input.value, 10) || 0, 0, 100);
        state[key] = n / 100;
        out.textContent = String(n);
        input.style.setProperty('--fill', n + '%');
        schedulePreview(64);
      });
    };
    bindRange(el.detailRange, el.detailOut, 'detail');
    bindRange(el.weightRange, el.weightOut, 'weight');
    bindRange(el.inkRange, el.inkOut, 'ink');

    el.moreToggle.addEventListener('click', () => {
      const open = el.moreToggle.getAttribute('aria-expanded') === 'true';
      el.moreToggle.setAttribute('aria-expanded', open ? 'false' : 'true');
      el.morePanel.hidden = open;
      if (!open) {
        // On phones the sticky action bar can cover the freshly opened panel:
        // nudge the page just enough to keep every option visible above it.
        setTimeout(() => {
          const panel = el.morePanel.getBoundingClientRect();
          const bar = el.actionBar.getBoundingClientRect();
          if (bar.top < window.innerHeight - 4 && panel.bottom > bar.top - 10) {
            window.scrollBy({ top: panel.bottom - bar.top + 18, behavior: 'smooth' });
          }
        }, 60);
      }
    });

    el.flipSwitch.addEventListener('click', () => {
      state.flip = !state.flip;
      el.flipSwitch.setAttribute('aria-checked', state.flip ? 'true' : 'false');
      schedulePreview(0);
    });

    const rotate = (dir) => {
      if (state.crop) {
        const c = state.crop;
        if (dir > 0) state.crop = { x: 1 - c.y - c.h, y: c.x, w: c.h, h: c.w };
        else state.crop = { x: c.y, y: 1 - c.x - c.w, w: c.h, h: c.w };
      }
      // Rotation is applied before the horizontal flip, so when the image is
      // mirrored the internal rotation runs the other way to make the visible
      // result turn clockwise / counter-clockwise as expected.
      const step = state.flip ? -90 : 90;
      state.rotation = ((state.rotation + step * dir) % 360 + 360) % 360;
      state.zoom = 1; state.tx = 0; state.ty = 0;
      syncInfo();
      schedulePreview(0);
    };
    el.rotateLeft.addEventListener('click', () => rotate(-1));
    el.rotateRight.addEventListener('click', () => rotate(1));

    // View toggle
    el.viewSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (btn) setView(btn.dataset.view);
    });

    // Dialogs: close buttons, backdrop click, lock scroll
    $$('dialog.sheet-dialog').forEach((dlg) => {
      dlg.addEventListener('close', syncBodyLock);
      dlg.addEventListener('cancel', () => { /* native close fires after */ });
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    });
    $$('[data-close-dialog]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dlg = btn.closest('dialog');
        if (dlg) dlg.close();
      });
    });
  }

  function syncBodyLock() {
    const anyOpen = !!document.querySelector('dialog.sheet-dialog[open]');
    document.body.classList.toggle('is-locked', anyOpen);
  }

  function openDialog(dlg) {
    if (dlg.open) return;
    dlg.showModal();
    syncBodyLock();
  }

  function closeDialog(dlg) {
    if (dlg.open) dlg.close();
  }

  /* ================================================================== */
  /* Toast                                                               */
  /* ================================================================== */

  function showToast(text, isError) {
    el.toastText.textContent = text;
    el.toast.classList.toggle('is-error', !!isError);
    el.toast.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('is-on'), 2600);
  }

  /* ================================================================== */
  /* Loading images & samples                                            */
  /* ================================================================== */

  function isImageFile(file) {
    if (!file) return false;
    return (file.type && file.type.indexOf('image/') === 0) ||
      /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(file.name || '');
  }

  function rasterToCanvas(src, w, h, close) {
    const scale = Math.min(1, MAX_UPLOAD_SIDE / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, cw, ch);
    if (close && typeof src.close === 'function') {
      try { src.close(); } catch (err) { /* noop */ }
    }
    return canvas;
  }

  async function decodeToCanvas(file) {
    // Preferred path: createImageBitmap (fast, honours EXIF orientation)
    if (typeof createImageBitmap === 'function') {
      let bmp = null;
      try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
      catch (err) { bmp = null; }
      if (!bmp) {
        try { bmp = await createImageBitmap(file); }
        catch (err) { bmp = null; }
      }
      if (bmp) {
        const canvas = rasterToCanvas(bmp, bmp.width, bmp.height, true);
        if (canvas.width >= 24 && canvas.height >= 24) return canvas;
        throw new Error('ภาพเล็กเกินไป');
      }
    }
    // Fallback: <img> element
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('decode failed'));
        img.src = url;
      });
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) throw new Error('decode failed');
      return rasterToCanvas(img, w, h, false);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function closeAllDialogs() {
    $$('dialog.sheet-dialog[open]').forEach((d) => d.close());
    syncBodyLock();
  }

  function resetGeometry() {
    state.crop = null;
    state.rotation = 0;
    state.flip = false;
    state.zoom = 1;
    state.tx = 0;
    state.ty = 0;
  }

  function enterStudio() {
    el.emptyView.hidden = true;
    el.studioView.hidden = false;
    el.newImageBtn.hidden = false;
    if (el.stageHint) el.stageHint.classList.remove('is-hidden');
    closeAllDialogs();
    window.scrollTo(0, 0);
  }

  async function loadImageCanvas(canvas, name) {
    state.source = canvas;
    state.naturalW = canvas.width;
    state.naturalH = canvas.height;
    state.svg = null;
    state.svgInfo = null;
    state.svgRaster = null;
    state.fileName = name || 'ภาพ';
    state.aspect = canvas.width / canvas.height;
    resetGeometry();
    selectStyle(state.style);   // re-applies current style defaults
    enterStudio();
    setView('result');
    syncInfo();
    schedulePreview(0);
  }

  async function loadSample(sample) {
    closeAllDialogs();
    try {
      state.svg = sample.svg;
      state.svgInfo = { width: sample.width, height: sample.height };
      state.svgRaster = null;
      const r = await rasterizeSvg(PREVIEW_MAX);
      state.source = r.canvas;
      state.naturalW = r.w;
      state.naturalH = r.h;
      state.fileName = sample.name;
      state.aspect = sample.width / sample.height;
      resetGeometry();
      if (sample.params) {
        state.style = STYLES[sample.params.style] ? sample.params.style : 'line';
        applyStyleDefaults(state.style);
        if (typeof sample.params.detail === 'number') state.detail = sample.params.detail;
        if (typeof sample.params.weight === 'number') state.weight = sample.params.weight;
        if (typeof sample.params.ink === 'number') state.ink = sample.params.ink;
      }
      syncControls();
      enterStudio();
      setView('result');
      syncInfo();
      schedulePreview(0);
    } catch (err) {
      console.error(err);
      showToast('โหลดภาพตัวอย่างไม่สำเร็จ', true);
    }
  }

  async function handleFile(file) {
    if (!file) return;
    if (!isImageFile(file)) {
      showToast('รองรับเฉพาะไฟล์รูปภาพ (JPG, PNG, WEBP)', true);
      return;
    }
    try {
      const canvas = await decodeToCanvas(file);
      const base = (file.name || 'ภาพ').replace(/\.[^.]+$/, '').trim() || 'ภาพ';
      await loadImageCanvas(canvas, base);
    } catch (err) {
      console.warn('Cannot decode image', err);
      showToast('เปิดไฟล์ภาพนี้ไม่ได้ ลองใช้ไฟล์ JPG, PNG หรือ WEBP', true);
    }
  }

  function initSamples() {
    if (!el.sampleRow) return;
    SAMPLES.forEach((s) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sample-card';
      btn.dataset.id = s.id;

      const thumb = document.createElement('span');
      thumb.className = 'sample-thumb';
      const img = document.createElement('img');
      img.alt = '';
      img.width = 900;
      img.height = 1100;
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s.svg);
      const tag = document.createElement('span');
      tag.className = 'sample-tag';
      tag.textContent = s.tag || (STYLES[s.style] && STYLES[s.style].name) || '';
      const go = document.createElement('span');
      go.className = 'sample-go';
      go.innerHTML = '<svg class="ico" aria-hidden="true"><use href="#i-arrow"/></svg>';
      thumb.appendChild(img);
      thumb.appendChild(tag);
      thumb.appendChild(go);

      const name = document.createElement('span');
      name.className = 'sample-name';
      name.textContent = s.name;

      btn.appendChild(thumb);
      btn.appendChild(name);
      btn.addEventListener('click', () => loadSample(s));
      el.sampleRow.appendChild(btn);
    });
  }

  function initLoaders() {
    el.pickBtn.addEventListener('click', (e) => { e.stopPropagation(); el.fileInput.click(); });
    el.cameraBtn.addEventListener('click', (e) => { e.stopPropagation(); el.cameraInput.click(); });
    el.dropZone.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      el.fileInput.click();
    });
    el.newImageBtn.addEventListener('click', () => el.fileInput.click());

    const onInput = (input) => {
      input.addEventListener('change', () => {
        const f = input.files && input.files[0];
        input.value = '';
        if (f) handleFile(f);
      });
    };
    onInput(el.fileInput);
    onInput(el.cameraInput);

    window.addEventListener('paste', (e) => {
      if (document.querySelector('dialog.sheet-dialog[open]')) return;
      const files = e.clipboardData && e.clipboardData.files;
      if (!files || !files.length) return;
      const f = Array.from(files).find(isImageFile);
      if (f) { e.preventDefault(); handleFile(f); }
    });

    // Drag & drop anywhere on the page
    let dragDepth = 0;
    const hasFiles = (e) => {
      const dt = e.dataTransfer;
      if (!dt) return false;
      if (dt.types && Array.from(dt.types).indexOf('Files') !== -1) return true;
      return false;
    };
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      el.dropOverlay.classList.add('is-on');
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) el.dropOverlay.classList.remove('is-on');
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      el.dropOverlay.classList.remove('is-on');
      const files = Array.from(e.dataTransfer.files || []);
      const f = files.find(isImageFile);
      if (f) handleFile(f);
      else if (files.length) showToast('รองรับเฉพาะไฟล์รูปภาพ (JPG, PNG, WEBP)', true);
    });

    // Dropping a file outside the handlers should never navigate away
    window.addEventListener('dragover', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') !== -1) e.preventDefault(); });
    window.addEventListener('drop', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') !== -1) e.preventDefault(); });
  }

  /* ================================================================== */
  /* Save / export                                                       */
  /* ================================================================== */

  function computeExportDims(maxSide) {
    // Mirrors renderStencil's sizing so the dialog can show exact dimensions.
    let nw, nh;
    if (state.svg && state.svgInfo) {
      const s = maxSide / Math.max(state.svgInfo.width, state.svgInfo.height);
      nw = Math.round(state.svgInfo.width * s);
      nh = Math.round(state.svgInfo.height * s);
    } else {
      nw = state.naturalW;
      nh = state.naturalH;
    }
    const swapped = state.rotation === 90 || state.rotation === 270;
    const ow = swapped ? nh : nw;
    const oh = swapped ? nw : nh;
    const c = state.crop || { x: 0, y: 0, w: 1, h: 1 };
    const cw = Math.max(1, c.w * ow);
    const ch = Math.max(1, c.h * oh);
    const cropLong = Math.max(cw, ch);
    const allowUpscale = !!state.svg;
    const target = Math.max(32, allowUpscale ? maxSide : Math.min(maxSide, cropLong));
    const k = target / cropLong;
    return { w: Math.max(1, Math.round(cw * k)), h: Math.max(1, Math.round(ch * k)) };
  }

  function syncSaveUI() {
    const fmt = state.saveFormat;
    const isPng = fmt === 'png';
    $$('.seg-btn', el.formatSeg).forEach((btn) => {
      const on = btn.dataset.format === fmt;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const transparent = isPng && state.saveTransparent;
    el.transparentSwitch.setAttribute('aria-checked', transparent ? 'true' : 'false');
    el.transparentSwitch.disabled = !isPng;
    el.transparentRow.classList.toggle('is-disabled', !isPng);
    el.transparentHint.textContent = isPng
      ? 'เฉพาะเส้นหมึก ไม่มีพื้นสีขาว (PNG)'
      : 'PNG เท่านั้นที่รองรับพื้นหลังโปร่งใส';
    const dims = computeExportDims(SAVE_MAX);
    el.exportDims.textContent = dims.w + ' × ' + dims.h + ' px';
    el.exportColorMode.textContent = transparent ? 'ขาว–ดำ · โปร่งใส' : 'ขาว–ดำ';
    const label = el.downloadBtn.querySelector('.btn-label');
    if (label) label.textContent = isPng ? 'ดาวน์โหลด PNG' : 'ดาวน์โหลด JPG';
    el.shareBtn.hidden = !canShareFiles;
  }

  function openSaveDialog() {
    if (!state.source) return;
    syncSaveUI();
    openDialog(el.saveDialog);
  }

  function safeBaseName() {
    const base = (state.fileName || 'stencil').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '').trim().slice(0, 40);
    return base || 'stencil';
  }

  function buildFileName(ext) {
    return 'inkline-' + safeBaseName() + '-' + state.style + '.' + ext;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function doExport(share) {
    if (state.exporting || !state.source) return;
    state.exporting = true;
    const btn = share ? el.shareBtn : el.downloadBtn;
    const label = btn.querySelector('span');
    const oldLabel = label ? label.textContent : '';
    btn.disabled = true;
    if (label) label.textContent = 'กำลังสร้างไฟล์…';
    const otherBtn = share ? el.downloadBtn : el.shareBtn;
    otherBtn.disabled = true;
    await nextFrame();
    await wait(30);
    try {
      const fmt = state.saveFormat;
      const transparent = fmt === 'png' && state.saveTransparent;
      const res = await renderStencil(SAVE_MAX, { allowUpscale: !!state.svg });
      const rgba = engine.render(res.mask, res.width, res.height, { transparent: transparent });
      const canvas = document.createElement('canvas');
      canvas.width = res.width;
      canvas.height = res.height;
      canvas.getContext('2d').putImageData(new ImageData(rgba, res.width, res.height), 0, 0);
      const mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), mime, 0.94);
      });
      canvas.width = 0;
      canvas.height = 0;
      const filename = buildFileName(fmt === 'png' ? 'png' : 'jpg');

      if (share) {
        let shared = false;
        try {
          const file = new File([blob], filename, { type: mime });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Inkline — ลายสักพร้อมลอก' });
            shared = true;
            showToast('แชร์ไฟล์เรียบร้อย');
          }
        } catch (err) {
          if (err && err.name === 'AbortError') { shared = true; }
          else { shared = false; }
        }
        if (!shared) {
          downloadBlob(blob, filename);
          showToast('บันทึกไฟล์ ' + (fmt === 'png' ? 'PNG' : 'JPG') + ' แล้ว');
        }
      } else {
        downloadBlob(blob, filename);
        showToast('บันทึกไฟล์ ' + (fmt === 'png' ? 'PNG' : 'JPG') + ' แล้ว');
      }
    } catch (err) {
      console.error(err);
      showToast('สร้างไฟล์ไม่สำเร็จ ลองปิดแท็บอื่นแล้วลองใหม่', true);
    } finally {
      state.exporting = false;
      btn.disabled = false;
      otherBtn.disabled = false;
      if (label) label.textContent = oldLabel || (share ? 'แชร์ไปยังแอปอื่น' : 'ดาวน์โหลด PNG');
      syncSaveUI();
    }
  }

  function initSave() {
    el.saveBtn.addEventListener('click', openSaveDialog);
    el.formatSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.saveFormat = btn.dataset.format === 'jpg' ? 'jpg' : 'png';
      syncSaveUI();
    });
    el.transparentSwitch.addEventListener('click', () => {
      if (state.saveFormat !== 'png') return;
      state.saveTransparent = !state.saveTransparent;
      syncSaveUI();
    });
    el.downloadBtn.addEventListener('click', () => doExport(false));
    el.shareBtn.addEventListener('click', () => doExport(true));

    canShareFiles = false;
    try {
      if (typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && typeof File === 'function') {
        const probe = new File([new Blob(['x'], { type: 'image/png' })], 'probe.png', { type: 'image/png' });
        canShareFiles = navigator.canShare({ files: [probe] });
      }
    } catch (err) { canShareFiles = false; }
  }

  /* ================================================================== */
  /* Crop                                                                */
  /* ================================================================== */

  function initCrop() {
    let drag = null;
    let pending = { x: 0, y: 0, w: 1, h: 1 };

    function renderBox() {
      el.cropBox.style.left = (pending.x * 100).toFixed(3) + '%';
      el.cropBox.style.top = (pending.y * 100).toFixed(3) + '%';
      el.cropBox.style.width = (pending.w * 100).toFixed(3) + '%';
      el.cropBox.style.height = (pending.h * 100).toFixed(3) + '%';
    }

    function openCrop() {
      if (!state.source) return;
      const rot = state.rotation;
      const swapped = rot === 90 || rot === 270;
      const ow = swapped ? state.naturalH : state.naturalW;
      const oh = swapped ? state.naturalW : state.naturalH;
      const longSide = Math.min(1100, Math.max(ow, oh));
      const k = longSide / Math.max(ow, oh);
      const w = Math.max(1, Math.round(ow * k));
      const h = Math.max(1, Math.round(oh * k));
      el.cropCanvas.width = w;
      el.cropCanvas.height = h;
      const ctx = el.cropCanvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, w, h);
      drawOriented(ctx, state.source, {
        naturalW: state.naturalW, naturalH: state.naturalH,
        rotation: state.rotation, flip: state.flip, crop: null
      }, w, h);
      pending = state.crop ? { x: state.crop.x, y: state.crop.y, w: state.crop.w, h: state.crop.h } : { x: 0, y: 0, w: 1, h: 1 };
      renderBox();
      drag = null;
      openDialog(el.cropDialog);
    }

    el.cropBtn.addEventListener('click', openCrop);
    el.cropCancel.addEventListener('click', () => closeDialog(el.cropDialog));

    el.cropBox.addEventListener('pointerdown', (e) => {
      const rect = el.cropFrame.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const handle = e.target.closest('.crop-handle');
      e.preventDefault();
      try { el.cropBox.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      drag = {
        id: e.pointerId,
        mode: handle ? handle.dataset.handle : 'move',
        px: e.clientX, py: e.clientY, rect: rect,
        start: { x: pending.x, y: pending.y, w: pending.w, h: pending.h }
      };
      el.cropBox.style.cursor = handle ? 'default' : 'grabbing';
    });

    el.cropBox.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = (e.clientX - drag.px) / drag.rect.width;
      const dy = (e.clientY - drag.py) / drag.rect.height;
      const s = drag.start;
      const MIN = 0.06;
      if (drag.mode === 'move') {
        pending.x = clamp(s.x + dx, 0, 1 - s.w);
        pending.y = clamp(s.y + dy, 0, 1 - s.h);
      } else {
        let l = s.x, t = s.y, r = s.x + s.w, b = s.y + s.h;
        if (drag.mode.indexOf('w') !== -1) l = clamp(s.x + dx, 0, r - MIN);
        if (drag.mode.indexOf('e') !== -1) r = clamp(s.x + s.w + dx, l + MIN, 1);
        if (drag.mode.indexOf('n') !== -1) t = clamp(s.y + dy, 0, b - MIN);
        if (drag.mode.indexOf('s') !== -1) b = clamp(s.y + s.h + dy, t + MIN, 1);
        pending = { x: l, y: t, w: r - l, h: b - t };
      }
      renderBox();
    });

    const endDrag = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      drag = null;
      el.cropBox.style.cursor = '';
    };
    el.cropBox.addEventListener('pointerup', endDrag);
    el.cropBox.addEventListener('pointercancel', endDrag);
    el.cropBox.addEventListener('lostpointercapture', endDrag);

    el.cropApply.addEventListener('click', () => {
      const p = pending;
      const isFull = p.x <= 0.002 && p.y <= 0.002 && p.w >= 0.996 && p.h >= 0.996;
      state.crop = isFull ? null : {
        x: +clamp(p.x, 0, 1).toFixed(5),
        y: +clamp(p.y, 0, 1).toFixed(5),
        w: +clamp(p.w, 0.02, 1).toFixed(5),
        h: +clamp(p.h, 0.02, 1).toFixed(5)
      };
      closeDialog(el.cropDialog);
      state.zoom = 1; state.tx = 0; state.ty = 0;
      syncInfo();
      schedulePreview(0);
    });
  }

  /* ================================================================== */
  /* Print: real-size A4 pages with auto tiling                          */
  /* ================================================================== */

  const PRINT_MARGIN = 10;   // mm
  const PRINT_GAP = 6;       // mm reserved around the artwork for crop marks
  const PRINT_FOOTER = 12;   // mm reserved for the footer / ruler
  const MARK_LEN = 4.2;      // mm
  const MARK_OFF = 1.2;      // mm
  const MAX_PRINT_PAGES = 24;

  function computePrintLayout(widthCm) {
    const aspect = state.aspect || 1;
    const wMm = widthCm * 10;
    const hMm = wMm / aspect;
    const landscape = wMm > hMm;
    const pageW = landscape ? 297 : 210;
    const pageH = landscape ? 210 : 297;
    const M = PRINT_MARGIN, gap = PRINT_GAP, footer = PRINT_FOOTER;
    const areaW = pageW - 2 * M - 2 * gap;
    const areaH = pageH - 2 * M - 2 * gap - footer;
    const single = wMm <= areaW + 0.01 && hMm <= areaH + 0.01;
    let cols = 1, rows = 1;
    if (!single) {
      cols = Math.max(1, Math.ceil(wMm / areaW - 1e-6));
      rows = Math.max(1, Math.ceil(hMm / areaH - 1e-6));
    }
    return {
      aspect: aspect, widthCm: widthCm, wMm: wMm, hMm: hMm,
      landscape: landscape, pageW: pageW, pageH: pageH,
      M: M, gap: gap, footer: footer, areaW: areaW, areaH: areaH,
      single: single, cols: cols, rows: rows, pages: cols * rows
    };
  }

  /** Largest width (cm, rounded down to 0.5) that still fits on a single A4 page. */
  function fitWidthCm() {
    const aspect = state.aspect || 1;
    const landscape = aspect > 1;
    const pageW = landscape ? 297 : 210;
    const pageH = landscape ? 210 : 297;
    const areaW = pageW - 2 * PRINT_MARGIN - 2 * PRINT_GAP;
    const areaH = pageH - 2 * PRINT_MARGIN - 2 * PRINT_GAP - PRINT_FOOTER;
    const wMm = Math.min(areaW, areaH * aspect);
    return Math.max(2.5, Math.floor((wMm / 10) * 2 + 1e-6) / 2);
  }

  function updatePrintUI(keepInput) {
    const w = state.printWidth;
    const aspect = state.aspect || 1;
    const lay = computePrintLayout(w);
    if (!keepInput) el.printWidth.value = String(Math.round(w * 10) / 10);
    el.printHeight.value = (w / aspect).toFixed(1);
    const fit = fitWidthCm();
    el.fitPageBtn.classList.toggle('is-active', Math.abs(w - fit) < 0.01);
    $$('.size-presets .chip[data-size]').forEach((chip) => {
      chip.classList.toggle('is-active', Math.abs(parseFloat(chip.dataset.size) - w) < 0.01);
    });
    el.paperIcon.classList.toggle('is-landscape', lay.landscape);
    el.paperIconLabel.textContent = 'A4';
    const orient = lay.landscape ? 'แนวนอน' : 'แนวตั้ง';
    const sizeTxt = w.toFixed(1) + ' × ' + (w / aspect).toFixed(1) + ' ซม.';
    if (lay.pages > MAX_PRINT_PAGES) {
      el.printSummaryTitle.textContent = 'ลายใหญ่เกินไป (' + lay.pages + ' แผ่น)';
      el.printSummaryText.textContent = 'ลดความกว้างลงเพื่อให้ไม่เกิน ' + MAX_PRINT_PAGES + ' แผ่น A4';
      el.printSummary.classList.add('is-warn');
      el.doPrintBtn.disabled = true;
    } else if (lay.single) {
      el.printSummaryTitle.textContent = '1 แผ่น A4 ' + orient;
      el.printSummaryText.textContent = sizeTxt + ' · พิมพ์จริง 100%';
      el.printSummary.classList.remove('is-warn');
      el.doPrintBtn.disabled = false;
    } else {
      el.printSummaryTitle.textContent = lay.pages + ' แผ่น A4 ' + orient + ' (' + lay.cols + ' × ' + lay.rows + ')';
      el.printSummaryText.textContent = sizeTxt + ' · ระบบแบ่งแผ่นพร้อมเครื่องหมายต่อแผ่นอัตโนมัติ';
      el.printSummary.classList.remove('is-warn');
      el.doPrintBtn.disabled = false;
    }
  }

  function setPrintWidth(w) {
    if (!isFinite(w)) w = state.printWidth || 15;
    w = clamp(w, 2.5, 40);
    state.printWidth = Math.round(w * 10) / 10;
    updatePrintUI(false);
  }

  function openPrintDialog() {
    if (!state.source) return;
    if (!state.printWidth || !isFinite(state.printWidth)) state.printWidth = 15;
    updatePrintUI(false);
    openDialog(el.printDialog);
  }

  async function buildPrintPages(stencil, layout) {
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
    } catch (err) { /* noop */ }
    const PX = PRINT_DPI / MM_PER_INCH;
    const px = (mm) => mm * PX;
    const pagePxW = Math.round(layout.pageW * PX);
    const pagePxH = Math.round(layout.pageH * PX);
    const tileW = layout.wMm / layout.cols;
    const tileH = layout.hMm / layout.rows;
    const ax = layout.M + layout.gap + (layout.areaW - tileW) / 2;
    const ay = layout.M + layout.gap + (layout.areaH - tileH) / 2;
    const x0 = ax, y0 = ay, x1 = ax + tileW, y1 = ay + tileH;
    const total = layout.pages;
    const name = (state.fileName || 'ลายสัก').slice(0, 16);
    const sizeTxt = layout.widthCm.toFixed(1) + ' × ' + (layout.widthCm / layout.aspect).toFixed(1) + ' ซม.';
    const parts = [];

    for (let r = 0; r < layout.rows; r++) {
      for (let c = 0; c < layout.cols; c++) {
        const idx = r * layout.cols + c + 1;
        const canvas = document.createElement('canvas');
        canvas.width = pagePxW;
        canvas.height = pagePxH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, pagePxW, pagePxH);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';

        // 1. Artwork tile
        const sx = (c / layout.cols) * stencil.width;
        const sy = (r / layout.rows) * stencil.height;
        const sw = stencil.width / layout.cols;
        const sh = stencil.height / layout.rows;
        ctx.drawImage(
          stencil, sx, sy, sw, sh,
          Math.round(px(x0)), Math.round(px(y0)), Math.round(px(tileW)), Math.round(px(tileH))
        );

        // 2. Crop marks at the four corners
        const L = MARK_LEN, O = MARK_OFF;
        const corners = [[x0, y0, -1, -1], [x1, y0, 1, -1], [x0, y1, -1, 1], [x1, y1, 1, 1]];
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = Math.max(2, Math.round(px(0.28)));
        ctx.lineCap = 'butt';
        ctx.setLineDash([]);
        ctx.beginPath();
        for (let i = 0; i < corners.length; i++) {
          const k = corners[i];
          ctx.moveTo(px(k[0] + k[2] * O), px(k[1]));
          ctx.lineTo(px(k[0] + k[2] * (O + L)), px(k[1]));
          ctx.moveTo(px(k[0]), px(k[1] + k[3] * O));
          ctx.lineTo(px(k[0]), px(k[1] + k[3] * (O + L)));
        }
        ctx.stroke();
        if (!layout.single) {
          ctx.save();
          ctx.strokeStyle = 'rgba(0,0,0,.36)';
          ctx.lineWidth = Math.max(1.5, px(0.2));
          ctx.setLineDash([px(1.4), px(1.6)]);
          ctx.strokeRect(px(x0), px(y0), px(tileW), px(tileH));
          ctx.restore();
        }

        // 3. Continuation arrows
        ctx.fillStyle = '#000000';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '700 ' + Math.round(px(4.4)) + 'px "Space Grotesk", "Anuphan", sans-serif';
        if (c < layout.cols - 1) ctx.fillText('→', px(x1 + (layout.gap + layout.M) / 2), px(y0 + tileH / 2));
        if (r < layout.rows - 1) ctx.fillText('↓', px(x0 + tileW / 2), px(y1 + (layout.gap + layout.M) / 2 + 0.4));

        // 4. Footer
        const footerY = layout.pageH - 6.2;
        ctx.fillStyle = '#111111';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.font = '600 ' + Math.round(px(2.9)) + 'px "Anuphan", sans-serif';
        ctx.fillText('Inkline · ' + name, px(layout.M), px(footerY));
        ctx.textAlign = 'right';
        ctx.fillText('A4 ' + (layout.landscape ? 'แนวนอน' : 'แนวตั้ง') + ' · ' + sizeTxt + ' · พิมพ์จริง 100%', px(layout.pageW - layout.M), px(footerY));
        if (!layout.single) {
          ctx.textAlign = 'center';
          ctx.font = '700 ' + Math.round(px(3.1)) + 'px "Anuphan", sans-serif';
          ctx.fillText('แผ่นที่ ' + idx + ' / ' + total + '  (คอลัมน์ ' + (c + 1) + ' แถว ' + (r + 1) + ')', px(layout.pageW / 2), px(footerY));
        }

        // 5. 5 cm scale ruler on single-page prints
        if (layout.single) {
          const ry = layout.pageH - 15.2;
          const rx = layout.pageW / 2 - 25;
          ctx.strokeStyle = '#111111';
          ctx.lineWidth = Math.max(1.5, px(0.25));
          ctx.beginPath();
          ctx.moveTo(px(rx), px(ry));
          ctx.lineTo(px(rx + 50), px(ry));
          for (let i = 0; i <= 10; i++) {
            const tx = rx + i * 5;
            const hgt = i % 2 === 0 ? 2.2 : 1.2;
            ctx.moveTo(px(tx), px(ry));
            ctx.lineTo(px(tx), px(ry - hgt));
          }
          ctx.stroke();
          ctx.textAlign = 'left';
          ctx.textBaseline = 'alphabetic';
          ctx.font = '600 ' + Math.round(px(2.6)) + 'px "Anuphan", sans-serif';
          ctx.fillText('5 ซม. (ตรวจสอบมาตราส่วน)', px(rx + 53), px(ry + 0.9));
        }

        const url = canvas.toDataURL('image/png');
        canvas.width = 0;
        canvas.height = 0;
        parts.push(
          '<section class="print-page" style="width:' + layout.pageW + 'mm;height:' + (layout.pageH - 0.4) +
          'mm"><img src="' + url + '" alt=""></section>'
        );
      }
    }
    return parts.join('');
  }

  function imagesReady(root) {
    const imgs = $$('img', root);
    return Promise.all(imgs.map((img) => {
      if (img.decode) return img.decode().catch(() => {});
      return Promise.resolve();
    }));
  }

  async function doPrint() {
    if (state.printing || !state.source) return;
    const layout = computePrintLayout(state.printWidth);
    if (layout.pages > MAX_PRINT_PAGES) return;
    state.printing = true;
    const label = el.doPrintBtn.querySelector('.btn-label');
    const oldLabel = label ? label.textContent : '';
    el.doPrintBtn.disabled = true;
    if (label) label.textContent = 'กำลังเตรียมแผ่นพิมพ์…';
    await nextFrame();
    await wait(30);
    try {
      const neededPx = Math.ceil((layout.wMm / MM_PER_INCH) * PRINT_DPI);
      const longSide = clamp(neededPx, 1200, PRINT_MAX);
      const res = await renderStencil(longSide, { allowUpscale: true });
      const rgba = engine.render(res.mask, res.width, res.height, { transparent: false, ink: [0, 0, 0] });
      const stencil = document.createElement('canvas');
      stencil.width = res.width;
      stencil.height = res.height;
      stencil.getContext('2d').putImageData(new ImageData(rgba, res.width, res.height), 0, 0);

      const html = await buildPrintPages(stencil, layout);
      stencil.width = 0;
      stencil.height = 0;
      el.printRoot.innerHTML = html;
      el.printPageStyle.textContent = '@page { size: A4 ' + (layout.landscape ? 'landscape' : 'portrait') + '; margin: 0; }';
      await imagesReady(el.printRoot);
      await nextFrame();
      await nextFrame();
      await wait(80);

      // Close dialogs so only the print pages remain visible to the print engine.
      closeAllDialogs();
      window.print();
    } catch (err) {
      console.error(err);
      showToast('เตรียมแผ่นพิมพ์ไม่สำเร็จ ลองลดความกว้างหรือปิดแท็บอื่น', true);
    } finally {
      state.printing = false;
      el.doPrintBtn.disabled = false;
      if (label) label.textContent = oldLabel || 'พิมพ์ / บันทึก PDF';
      updatePrintUI(false);
    }
  }

  function initPrint() {
    el.printBtn.addEventListener('click', openPrintDialog);
    el.printWidth.addEventListener('input', () => {
      const v = parseFloat(el.printWidth.value);
      if (isFinite(v) && v >= 2.5 && v <= 40) {
        state.printWidth = Math.round(v * 10) / 10;
        updatePrintUI(true);
      }
    });
    el.printWidth.addEventListener('change', () => {
      const v = parseFloat(el.printWidth.value);
      setPrintWidth(isFinite(v) ? v : (state.printWidth || 15));
    });
    el.printWidth.addEventListener('blur', () => {
      const v = parseFloat(el.printWidth.value);
      setPrintWidth(isFinite(v) ? v : (state.printWidth || 15));
    });
    $('.size-presets', el.printDialog).addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn === el.fitPageBtn) setPrintWidth(fitWidthCm());
      else if (btn.dataset.size) setPrintWidth(parseFloat(btn.dataset.size));
    });
    el.doPrintBtn.addEventListener('click', doPrint);
    el.printHeight.addEventListener('focus', () => el.printHeight.blur());
  }

  /* ================================================================== */
  /* Help, install & service worker                                      */
  /* ================================================================== */

  function initHelp() {
    el.helpBtn.addEventListener('click', () => openDialog(el.helpDialog));

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstall = e;
      el.installCard.hidden = false;
    });
    el.installBtn.addEventListener('click', async () => {
      if (!deferredInstall) return;
      const prompt = deferredInstall;
      deferredInstall = null;
      el.installCard.hidden = true;
      try {
        await prompt.prompt();
        const choice = await prompt.userChoice;
        if (choice && choice.outcome === 'accepted') showToast('ติดตั้ง Inkline แล้ว');
      } catch (err) { /* noop */ }
    });
    window.addEventListener('appinstalled', () => {
      el.installCard.hidden = true;
      deferredInstall = null;
      showToast('ติดตั้ง Inkline แล้ว');
    });

    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch((err) => {
          console.warn('SW registration failed', err);
        });
      });
    }
  }

  /* ================================================================== */
  /* Boot                                                                */
  /* ================================================================== */

  function init() {
    if (!engine) { console.error('StencilEngine missing'); return; }
    initSamples();
    initLoaders();
    initControls();
    initStageGestures();
    initSave();
    initCrop();
    initPrint();
    initHelp();
    syncControls();
    setView('result');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
