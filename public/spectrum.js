// Spectrum editing: a spectrogram view with an eraser, and the processing that applies
// the erased regions to audio.
//
// What gets erased is stored as brush strokes, not pixels:
//   { m: 'e' | 'r',      erase or restore
//     s: 0..1,           strength
//     rt, rp,            brush radius in seconds and in frequency-position units
//     pts: [[t, p], …] } path; t = seconds in the file, p = position on the log frequency axis
// Strokes are tied to file time, so resizing a node only means applying them again.

const N = 2048;          // FFT size
const HOP = N / 4;       // 75% overlap
const FMIN = 20;         // bottom of the frequency axis (Hz)
const FREF = 24000;      // p = 1 at this frequency, whatever the sample rate
const MASK_ROWS = 512;   // vertical resolution of the rasterised mask
const TILE = 2048;       // frames rasterised at a time

/** Position of a frequency on the (log) axis: 0 at FMIN, 1 at FREF. */
export const posOfFreq = (f) => Math.log(Math.max(f, FMIN) / FMIN) / Math.log(FREF / FMIN);
export const freqOfPos = (p) => FMIN * (FREF / FMIN) ** p;

class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
  }

  /** In-place complex FFT (inverse includes the 1/n scaling). */
  transform(re, im, inverse = false) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const wr = cos[k], wi = inverse ? sin[k] : -sin[k];
          const tr = re[j + half] * wr - im[j + half] * wi;
          const ti = re[j + half] * wi + im[j + half] * wr;
          re[j + half] = re[j] - tr; im[j + half] = im[j] - ti;
          re[j] += tr; im[j] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

const fft = new FFT(N);
const WINDOW = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)); // periodic Hann
const WINDOW_SUM = WINDOW.reduce((a, b) => a + b, 0);
const OLA_NORM = 1 / 1.5; // Σ w² of a Hann window at 75% overlap

const hashCache = new WeakMap();
/** Cheap content hash of a stroke list, cached per array (stroke arrays are replaced, never mutated). */
export function strokesHash(strokes) {
  if (!strokes?.length) return '';
  let h = hashCache.get(strokes);
  if (h == null) {
    const text = JSON.stringify(strokes);
    let x = 5381;
    for (let i = 0; i < text.length; i++) x = ((x * 33) ^ text.charCodeAt(i)) >>> 0;
    h = `${strokes.length}.${x.toString(36)}`;
    hashCache.set(strokes, h);
  }
  return h;
}

/** Validate strokes read from a mask file. */
export function cleanStrokes(raw) {
  const out = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    const pts = (Array.isArray(s?.pts) ? s.pts : []).filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]);
    if (!pts.length || !(s.rt > 0) || !(s.rp > 0)) continue;
    out.push({ m: s.m === 'r' ? 'r' : 'e', s: Math.min(1, Math.max(0, Number(s.s) || 0)), rt: s.rt, rp: s.rp, pts });
  }
  return out;
}

/**
 * Paint the erased layer: opaque where audio is removed, transparent where untouched.
 * The view maps time t0..t1 to x = 0..w and frequency position 0..pTop to y = h..0.
 */
export function paintStrokes(g, strokes, { t0, t1, w, h, pTop }, color = '#000') {
  const span = t1 - t0;
  for (const s of strokes) {
    g.save();
    g.globalCompositeOperation = s.m === 'r' ? 'destination-out' : 'source-over';
    g.globalAlpha = s.s;
    g.strokeStyle = g.fillStyle = color;
    // Work in units of the brush radius, so the brush is a circle of radius 1 whatever the zoom.
    g.transform((s.rt / span) * w, 0, 0, (-s.rp / pTop) * h, (-t0 / span) * w, h);
    g.lineWidth = 2;
    g.lineCap = g.lineJoin = 'round';
    g.beginPath();
    if (s.pts.length === 1) {
      g.arc(s.pts[0][0] / s.rt, s.pts[0][1] / s.rp, 1, 0, 2 * Math.PI);
      g.fill();
    } else {
      s.pts.forEach(([t, p], i) => (i ? g.lineTo(t / s.rt, p / s.rp) : g.moveTo(t / s.rt, p / s.rp)));
      g.stroke();
    }
    g.restore();
  }
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

const pause = () => new Promise((r) => setTimeout(r));

/**
 * Apply strokes to the piece [start, end] of some audio and return the result,
 * one Float32Array per channel. Runs in slices so the page stays responsive.
 */
export async function applyMask({ chans, sampleRate: sr, start, end, strokes }) {
  const s0 = Math.round(start * sr);
  const len = Math.max(0, Math.round(end * sr) - s0);
  const out = chans.map(() => new Float32Array(len));
  if (!strokes?.length) {
    chans.forEach((d, c) => out[c].set(d.subarray(s0, s0 + len)));
    return out;
  }
  // Frame k covers samples [s0 - N + k·HOP, +N): the piece is padded by a window on both
  // sides (with the real surrounding audio) so its edges get full overlap.
  const frames = Math.ceil((len + N) / HOP) + 1;
  const pTop = posOfFreq(sr / 2);
  const bins = N / 2 + 1;
  const binRow = new Float32Array(bins);
  for (let b = 0; b < bins; b++) binRow[b] = (1 - Math.min(pTop, posOfFreq((b * sr) / N)) / pTop) * (MASK_ROWS - 1);
  const re = new Float64Array(N), im = new Float64Array(N), gain = new Float32Array(bins);
  let last = performance.now();

  for (let k0 = 0; k0 < frames; k0 += TILE) {
    const kw = Math.min(TILE, frames - k0);
    // one mask column per frame, centred on the middle of the frame
    const left = (s0 - N + k0 * HOP + N / 2 - HOP / 2) / sr;
    const canvas = makeCanvas(kw, MASK_ROWS);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    paintStrokes(g, strokes, { t0: left, t1: left + (kw * HOP) / sr, w: kw, h: MASK_ROWS, pTop });
    const alpha = g.getImageData(0, 0, kw, MASK_ROWS).data;

    for (let k = 0; k < kw; k++) {
      let touched = false;
      for (let r = 0, i = k * 4 + 3; r < MASK_ROWS; r++, i += kw * 4) if (alpha[i]) { touched = true; break; }
      if (touched) {
        for (let b = 0; b < bins; b++) {
          const r0 = Math.floor(binRow[b]), r1 = Math.min(MASK_ROWS - 1, r0 + 1), fr = binRow[b] - r0;
          const a = alpha[(r0 * kw + k) * 4 + 3] * (1 - fr) + alpha[(r1 * kw + k) * 4 + 3] * fr;
          gain[b] = 1 - a / 255;
        }
      }
      const fs = s0 - N + (k0 + k) * HOP; // first sample of this frame
      const from = Math.max(0, s0 - fs), to = Math.min(N, s0 + len - fs);
      for (let c = 0; c < chans.length; c++) {
        const d = chans[c], o = out[c];
        if (!touched) {
          // untouched frame: skip the transform, overlap-adding x·w² rebuilds the input exactly
          for (let i = from; i < to; i++) {
            const j = fs + i;
            if (j >= 0 && j < d.length) o[j - s0] += d[j] * WINDOW[i] * WINDOW[i] * OLA_NORM;
          }
          continue;
        }
        for (let i = 0; i < N; i++) {
          const j = fs + i;
          re[i] = j >= 0 && j < d.length ? d[j] * WINDOW[i] : 0;
          im[i] = 0;
        }
        fft.transform(re, im);
        for (let b = 0; b < bins; b++) {
          re[b] *= gain[b]; im[b] *= gain[b];
          if (b && b < N / 2) { re[N - b] *= gain[b]; im[N - b] *= gain[b]; }
        }
        fft.transform(re, im, true);
        for (let i = from; i < to; i++) o[fs + i - s0] += re[i] * WINDOW[i] * OLA_NORM;
      }
      if ((k & 31) === 0 && performance.now() - last > 24) { await pause(); last = performance.now(); }
    }
  }
  return out;
}

// magma-like colour ramp
const LUT = (() => {
  const stops = [[0, 0, 0, 4], [0.2, 28, 16, 68], [0.4, 100, 26, 128], [0.6, 183, 55, 121], [0.8, 248, 118, 92], [1, 252, 253, 191]];
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let s = 0;
    while (s < stops.length - 2 && v > stops[s + 1][0]) s++;
    const a = stops[s], b = stops[s + 1], f = (v - a[0]) / (b[0] - a[0]);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(a[c + 1] + (b[c + 1] - a[c + 1]) * f);
  }
  return lut;
})();

/** Spectrogram of t0..t1 as ImageData of w × h pixels (all channels mixed, log frequency axis). */
function renderSpectrogram(chans, sr, t0, t1, w, h) {
  const img = new ImageData(w, h);
  const px = img.data;
  const pTop = posOfFreq(sr / 2);
  const bins = N / 2 + 1;
  // each pixel row shows the strongest of the bins it spans (interpolated where rows are finer than bins)
  const rowLo = new Float32Array(h), rowHi = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    rowHi[y] = Math.min(bins - 1, (freqOfPos((1 - y / h) * pTop) * N) / sr);
    rowLo[y] = Math.min(bins - 1, (freqOfPos((1 - (y + 1) / h) * pTop) * N) / sr);
  }
  const re = new Float64Array(N), im = new Float64Array(N), mag = new Float32Array(bins);
  const scale = 2 / (WINDOW_SUM * chans.length);
  for (let x = 0; x < w; x++) {
    const first = Math.round((t0 + ((x + 0.5) / w) * (t1 - t0)) * sr) - N / 2;
    re.fill(0); im.fill(0);
    for (const d of chans) {
      for (let i = Math.max(0, -first), end = Math.min(N, d.length - first); i < end; i++) re[i] += d[first + i];
    }
    for (let i = 0; i < N; i++) re[i] *= WINDOW[i];
    fft.transform(re, im);
    for (let b = 0; b < bins; b++) mag[b] = Math.hypot(re[b], im[b]) * scale;
    for (let y = 0; y < h; y++) {
      const lo = rowLo[y], hi = rowHi[y];
      let m;
      if (hi - lo < 1) {
        const mid = (lo + hi) / 2, b0 = Math.floor(mid), fr = mid - b0;
        m = mag[b0] * (1 - fr) + mag[Math.min(bins - 1, b0 + 1)] * fr;
      } else {
        m = 0;
        for (let b = Math.ceil(lo); b <= hi; b++) if (mag[b] > m) m = mag[b];
      }
      const db = 20 * Math.log10(m + 1e-9);
      const v = Math.max(0, Math.min(255, Math.round(((db + 100) / 90) * 255)));
      const o = (y * w + x) * 4;
      px[o] = LUT[v * 3]; px[o + 1] = LUT[v * 3 + 1]; px[o + 2] = LUT[v * 3 + 2]; px[o + 3] = 255;
    }
  }
  return img;
}

// ---------------------------------------------------------------- editor UI
const $ = (sel) => document.querySelector(sel);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const AXIS = 50;   // width of the frequency axis on the left
const RULER = 20;  // height of the time ruler on top
const ERASED = '#1d2126'; // erased regions are drawn in a flat grey, unlike natural silence (black)

function fmtTime(t, digits = 3) {
  const p = 10 ** digits;
  t = Math.round(t * p) / p;
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(digits).padStart(digits ? digits + 3 : 2, '0')}`;
}
const fmtFreq = (f) => (f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 0 : 1)} kHz` : `${Math.round(f)} Hz`);

/**
 * The editor lives in #spectrum. open() shows it for one piece of audio and resolves when the
 * user leaves it: with the new stroke list if anything changed, otherwise with null.
 */
export function createSpectrumEditor({ getCtx, getOutputGain }) {
  const root = $('#spectrum'), wrap = $('#sp-wrap'), canvas = $('#sp-canvas');
  let job = null;        // { name, chans, sr, start, end, volume, original, resolve }
  let strokes = [];      // working copy
  let redoStack = [];
  let live = null;       // stroke being drawn
  let view = { t0: 0, t1: 1 };
  let tool = 'e';
  let hover = null;      // pointer position in canvas pixels
  let spec = null;       // { canvas, t0, t1 } last rendered spectrogram
  let specTimer = null;
  let preview = null;    // { src, startedAt, offset }
  let previewCache = null; // { hash, buffer }
  let raf = 0;

  const size = () => ({ W: wrap.clientWidth, H: wrap.clientHeight, w: Math.max(1, wrap.clientWidth - AXIS), h: Math.max(1, wrap.clientHeight - RULER) });
  const pTop = () => posOfFreq(job.sr / 2);
  const brush = () => Number($('#sp-size').value);

  function toPlot(ev) {
    const r = wrap.getBoundingClientRect();
    return { x: ev.clientX - r.left - AXIS, y: ev.clientY - r.top - RULER };
  }
  function toData({ x, y }) {
    const { w, h } = size();
    return [view.t0 + (x / w) * (view.t1 - view.t0), (1 - y / h) * pTop()];
  }

  // The spectrogram is expensive, so while zooming the previous image is stretched into
  // place and the sharp one is rendered once the view has settled.
  function scheduleSpectrogram(delay = 90) {
    clearTimeout(specTimer);
    specTimer = setTimeout(() => {
      if (!job) return;
      const { w, h } = size();
      const c = makeCanvas(w, h);
      c.getContext('2d').putImageData(renderSpectrogram(job.chans, job.sr, view.t0, view.t1, w, h), 0, 0);
      spec = { canvas: c, t0: view.t0, t1: view.t1 };
      $('#sp-msg').textContent = '';
      draw();
    }, delay);
  }

  function draw() {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(paint);
  }

  function paint() {
    if (!job) return;
    const { W, H, w, h } = size();
    if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);
    const span = view.t1 - view.t0;
    const xOf = (t) => AXIS + ((t - view.t0) / span) * w;

    g.save();
    g.beginPath(); g.rect(AXIS, RULER, w, h); g.clip();
    if (spec) {
      const x0 = xOf(spec.t0), x1 = xOf(spec.t1);
      g.imageSmoothingEnabled = true;
      g.drawImage(spec.canvas, x0, RULER, x1 - x0, h);
    }
    // erased layer, rendered at screen resolution so brush edges stay crisp at any zoom
    const layer = makeCanvas(Math.round(w * dpr), Math.round(h * dpr));
    const lg = layer.getContext('2d');
    lg.scale(dpr, dpr);
    paintStrokes(lg, live ? [...strokes, live] : strokes, { t0: view.t0, t1: view.t1, w, h, pTop: pTop() }, ERASED);
    g.drawImage(layer, AXIS, RULER, w, h);

    if (preview) {
      const t = preview.offset + (getCtx().currentTime - preview.startedAt);
      g.fillStyle = '#fff';
      g.fillRect(Math.round(xOf(t)), RULER, 1, h);
    }
    if (hover && hover.x >= 0 && hover.y >= 0 && !preview) {
      g.strokeStyle = tool === 'e' ? '#fff' : '#7fd68a';
      g.lineWidth = 1.2;
      g.beginPath(); g.arc(AXIS + hover.x, RULER + hover.y, brush(), 0, 2 * Math.PI); g.stroke();
    }
    g.restore();

    // axes
    g.font = '11px ui-monospace, monospace';
    g.textBaseline = 'middle';
    g.fillStyle = '#2f2f2f';
    g.fillRect(0, 0, W, RULER);
    g.fillRect(0, RULER, AXIS, h);
    const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => s >= (span / w) * 90) ?? 600;
    const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
    for (let i = Math.ceil(view.t0 / step); i * step <= view.t1; i++) {
      const x = Math.round(xOf(i * step));
      g.fillStyle = 'rgba(255, 255, 255, 0.12)';
      g.fillRect(x, RULER, 1, h);
      g.fillStyle = '#9a9a9a';
      g.fillText(fmtTime(i * step, digits), x + 4, RULER / 2);
    }
    g.textAlign = 'right';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      if (f > job.sr / 2) continue;
      const y = RULER + (1 - posOfFreq(f) / pTop()) * h;
      g.fillStyle = 'rgba(255, 255, 255, 0.12)';
      g.fillRect(AXIS, Math.round(y), w, 1);
      g.fillStyle = '#9a9a9a';
      g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), AXIS - 6, y);
    }
    g.textAlign = 'left';
    if (preview) draw();
  }

  function setView(t0, t1) {
    const full = job.end - job.start;
    const span = clamp(t1 - t0, Math.min(0.02, full), full);
    view.t0 = clamp(t0, job.start, job.end - span);
    view.t1 = view.t0 + span;
    scheduleSpectrogram();
    draw();
  }
  function zoom(factor, anchor = (view.t0 + view.t1) / 2) {
    const span = view.t1 - view.t0, next = span * factor;
    setView(anchor - ((anchor - view.t0) * next) / span, anchor - ((anchor - view.t0) * next) / span + next);
  }

  function syncButtons() {
    $('#sp-undo').disabled = !strokes.length;
    $('#sp-redo').disabled = !redoStack.length;
    $('#sp-clear').disabled = !strokes.length;
    for (const b of document.querySelectorAll('#sp-tools button')) b.classList.toggle('on', b.dataset.tool === tool);
    const p = $('#sp-play');
    p.textContent = preview ? '■ Stop' : '▶ Preview';
    p.classList.toggle('on', !!preview);
  }
  function changed() {
    previewCache = null;
    syncButtons();
    draw();
  }
  const undo = () => { if (strokes.length) { redoStack.push(strokes.at(-1)); strokes = strokes.slice(0, -1); changed(); } };
  const redo = () => { if (redoStack.length) { strokes = [...strokes, redoStack.pop()]; changed(); } };

  function stopPreview() {
    if (!preview) return;
    preview.src.onended = null;
    try { preview.src.stop(); } catch { /* already over */ }
    preview = null;
    syncButtons();
    draw();
  }

  /** Play the edited result from the left edge of the view. */
  async function togglePreview() {
    if (preview) return stopPreview();
    const mine = job;
    const hash = strokesHash(strokes);
    if (previewCache?.hash !== hash) {
      $('#sp-msg').textContent = 'Rendering preview…';
      const channels = await applyMask({ chans: mine.chans, sampleRate: mine.sr, start: mine.start, end: mine.end, strokes });
      if (job !== mine || strokesHash(strokes) !== hash) return;
      const buffer = getCtx().createBuffer(channels.length, Math.max(1, channels[0].length), mine.sr);
      channels.forEach((d, c) => buffer.copyToChannel(d, c));
      previewCache = { hash, buffer };
      $('#sp-msg').textContent = '';
    }
    const ctx = getCtx();
    ctx.resume();
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = previewCache.buffer;
    gain.gain.value = getOutputGain() * mine.volume;
    src.connect(gain); gain.connect(ctx.destination);
    const offset = view.t0;
    const it = (preview = { src, startedAt: ctx.currentTime + 0.02, offset });
    src.start(it.startedAt, offset - mine.start);
    src.onended = () => { if (preview === it) { preview = null; syncButtons(); draw(); } };
    syncButtons();
    draw();
  }

  function finish() {
    if (!job) return;
    stopPreview();
    clearTimeout(specTimer);
    const result = strokesHash(strokes) === strokesHash(job.original) ? null : strokes;
    const { resolve } = job;
    job = spec = live = previewCache = null;
    root.hidden = true;
    resolve(result);
  }

  // --- pointer: paint strokes
  wrap.addEventListener('pointerdown', (e) => {
    if (!job || e.button !== 0) return;
    const pos = toPlot(e);
    if (pos.x < 0 || pos.y < 0) return;
    e.preventDefault();
    stopPreview();
    const { w, h } = size();
    const r = brush();
    const point = (ev) => toData(toPlot(ev)).map((v) => Math.round(v * 1e5) / 1e5);
    live = { m: tool, s: Number($('#sp-strength').value) / 100, rt: (r / w) * (view.t1 - view.t0), rp: (r / h) * pTop(), pts: [point(e)] };
    let lastPx = pos;
    const move = (ev) => {
      const q = toPlot(ev);
      hover = q;
      if (Math.hypot(q.x - lastPx.x, q.y - lastPx.y) >= 2) { live.pts.push(point(ev)); lastPx = q; }
      draw();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      strokes = [...strokes, live];
      live = null;
      redoStack = [];
      changed();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
    draw();
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!job) return;
    hover = toPlot(e);
    const { w, h } = size();
    const inside = hover.x >= 0 && hover.y >= 0 && hover.x <= w && hover.y <= h;
    const [t, p] = toData(hover);
    $('#sp-info').textContent = inside ? `${fmtTime(t)} · ${fmtFreq(freqOfPos(p))}` : '';
    draw();
  });
  wrap.addEventListener('pointerleave', () => { hover = null; $('#sp-info').textContent = ''; draw(); });
  wrap.addEventListener('wheel', (e) => {
    if (!job) return;
    e.preventDefault();
    const span = view.t1 - view.t0, { w } = size();
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const dt = ((e.deltaX || e.deltaY) / w) * span;
      setView(view.t0 + dt, view.t1 + dt);
    } else zoom(Math.exp(e.deltaY * 0.002), toData(toPlot(e))[0]);
  }, { passive: false });
  new ResizeObserver(() => { if (job) { scheduleSpectrogram(); draw(); } }).observe(wrap);

  $('#sp-tools').addEventListener('click', (e) => {
    const t = e.target.closest('button')?.dataset.tool;
    if (t) { tool = t; syncButtons(); }
  });
  $('#sp-size').addEventListener('input', draw);
  $('#sp-undo').addEventListener('click', undo);
  $('#sp-redo').addEventListener('click', redo);
  $('#sp-clear').addEventListener('click', () => { if (strokes.length) { redoStack = []; strokes = []; changed(); } });
  $('#sp-play').addEventListener('click', togglePreview);
  $('#sp-zin').addEventListener('click', () => zoom(0.5));
  $('#sp-zout').addEventListener('click', () => zoom(2));
  $('#sp-fit').addEventListener('click', () => setView(job.start, job.end));
  $('#sp-done').addEventListener('click', finish);

  return {
    get isOpen() { return !!job; },

    open({ name, chans, sampleRate, start, end, volume, strokes: initial }) {
      return new Promise((resolve) => {
        job = { name, chans, sr: sampleRate, start, end, volume, original: initial, resolve };
        strokes = initial;
        redoStack = [];
        tool = 'e';
        spec = null;
        view = { t0: start, t1: end };
        root.hidden = false;
        $('#sp-name').textContent = name;
        $('#sp-range').textContent = `${fmtTime(start)} – ${fmtTime(end)}`;
        $('#sp-msg').textContent = 'Analysing…';
        syncButtons();
        scheduleSpectrogram(30);
        draw();
      });
    },

    /** Keyboard while the editor is open. Everything is swallowed so the graph underneath stays untouched. */
    key(e) {
      if (e.target.closest?.('input[type="text"], textarea')) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (k === 'escape' || k === 'enter') finish();
      else if (mod && k === 'z') (e.shiftKey ? redo : undo)();
      else if (mod && k === 'y') redo();
      else if (k === ' ') togglePreview();
      else if (k === 'e') { tool = 'e'; syncButtons(); draw(); }
      else if (k === 'r' && !mod) { tool = 'r'; syncButtons(); draw(); }
      else if (k === '[' || k === ']') {
        const s = $('#sp-size');
        s.value = String(clamp(Number(s.value) + (k === '[' ? -4 : 4), Number(s.min), Number(s.max)));
        draw();
      } else return;
      e.preventDefault();
    },
  };
}
