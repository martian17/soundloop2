import { createEngine, compileScript, nodeName, volumeOf, channelVolumes, channelGains, channelMuted, channelLinks, channelPans, channelLayout, isScripted, isWait } from './engine.js';
import { createMixer } from './mixer.js';
import { createSpectrumEditor, applyMask, strokesHash, cleanStrokes } from './spectrum.js';

// ---------------------------------------------------------------- helpers
const $ = (sel, el = document) => el.querySelector(sel);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const uid = () => Math.random().toString(36).slice(2, 10);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.filter((k) => k != null));
  return el;
}
function svg(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function fmt(t, digits = 3) {
  if (t == null || !Number.isFinite(t)) return '–';
  const p = 10 ** digits;
  t = Math.round(t * p) / p;
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(digits).padStart(digits ? digits + 3 : 2, '0')}`;
}
function parseTime(text) {
  const m = /^\s*(?:(\d+):)?(\d+(?:\.\d*)?|\.\d+)\s*$/.exec(text);
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : null;
}
const fmtSize = (bytes) => (bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} kB`);

// ---------------------------------------------------------------- state
const DEFAULT_FN = `// Stateless: called every time playback reaches this node.
//   sources      nodes wired into the input: { id, type, name, active }
//                (active = the one that just finished)
//   destinations one entry per output:        { index, targets }
// Return the number of the output to take.
function (sources, destinations) {
  return Math.floor(Math.random() * destinations.length);
}
`;
const DEFAULT_CLS = `// Stateful: built once when playback first starts, rebuilt after Reset.
// next() is called every time playback reaches this node and
// returns the number of the output to take.
class Branch {
  constructor(sources, destinations) {
    this.calls = 0;
  }
  next(sources, destinations) {
    return this.calls++ % destinations.length; // round-robin
  }
}
`;

const DEFAULT_WAIT_FN = `// Stateless: called every time playback reaches this node.
// Return how many seconds to wait before playback continues.
//   sources      nodes wired into the input: { id, type, name, active }
//   destinations what follows:                [{ index, targets }]
function (sources, destinations) {
  return 0.5 + Math.random();
}
`;
const DEFAULT_WAIT_CLS = `// Stateful: built once when playback first starts, rebuilt after Reset.
// next() returns how many seconds to wait before playback continues.
class Wait {
  constructor(sources, destinations) {
    this.calls = 0;
  }
  next(sources, destinations) {
    return 0.25 * (1 + (this.calls++ % 4)); // 0.25, 0.5, 0.75, 1, 0.25, …
  }
}
`;

const make = {
  audio: (asset) => ({ type: 'audio', asset, start: 0, end: null }),
  counter: () => ({ type: 'counter', count: 3 }),
  prob: () => ({ type: 'prob', branches: [{ id: uid(), weight: 1 }, { id: uid(), weight: 1 }] }),
  script: () => ({ type: 'script', mode: 'function', fn: DEFAULT_FN, cls: DEFAULT_CLS, outs: [uid(), uid()] }),
  wait: () => ({ type: 'wait', seconds: 1 }),
  waitrand: () => ({ type: 'waitrand', min: 0.5, max: 2 }),
  waitscript: () => ({ type: 'waitscript', mode: 'function', fn: DEFAULT_WAIT_FN, cls: DEFAULT_WAIT_CLS }),
};

// `baked` maps node id -> { file, sig } for nodes that were baked out to an audio file.
// It is kept apart from nodes/edges so that undo never un-links a file that exists on disk.
let graph = { nodes: [], edges: [], view: { x: 60, y: 60, k: 1 }, baked: {} };
let generatedDir = 'soundloop-generated';
let serverOutdated = false; // the server process predates this page: no baking, no mask files
let selected = null; // primary selection, shown in the bottom panel: { kind: 'node' | 'edge', id }
const multi = new Set(); // ids of every selected node (Shift+click adds); includes the primary one
const waveMemory = new Map(); // node id -> waveform view + cursor, so reselecting a node restores them
let clipboard = null; // JSON of copied nodes and the lines between them
let pasteCount = 0;
let pointerInGraph = null; // last pointer position over the graph (client coords), or null
const assets = new Map(); // path -> { path, name, size, state, buffer, chans, peaks, promise, error }
const wave = { t0: 0, t1: 0, cursor: null, target: 'cursor' };
const RULER = 20; // height of the time ruler above the waveform; clicking it seeks
const MARKER = 14; // height of the strip at the bottom where other nodes' cut markers sit
let audition = null; // { src, t0, offset }

let audioCtx = null;
const ctx = () => (audioCtx ??= new AudioContext());

const graphEl = $('#graph');
const worldEl = $('#world');
const edgesEl = $('#edges');
const nodesEl = $('#nodes');
const nodeEls = new Map();

/** Nodes a front stays on for a while (audio plays, waits count down); branch nodes pass it on at once. */
const holdsFronts = (n) => n.type === 'audio' || isWait(n);
const seconds = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
const nodeById = (id) => graph.nodes.find((n) => n.id === id);
const selNode = () => (selected?.kind === 'node' ? nodeById(selected.id) : null);

const engine = createEngine({
  getCtx: ctx,
  getGraph: () => graph,
  getBuffer: (node) => pieceBuffer(node),
  onChange: () => kick(),
});

// ---------------------------------------------------------------- persistence
// Undo history: snapshots of the graph (not the view). Changes that arrive in quick
// succession, such as a drag or typing, are folded into one step.
const history = { undo: [], redo: [], last: null, at: 0 };
const snapshot = () => JSON.stringify({ nodes: graph.nodes, edges: graph.edges });

function recordHistory() {
  const cur = snapshot();
  if (history.last == null) { history.last = cur; return; }
  if (cur === history.last) return;
  const t = performance.now();
  if (t - history.at > 500) {
    history.undo.push(history.last);
    if (history.undo.length > 300) history.undo.shift();
  }
  history.redo = [];
  history.last = cur;
  history.at = t;
}

function timeTravel(from, to) {
  if (!from.length) return;
  to.push(history.last);
  history.last = from.pop();
  history.at = 0;
  const g = JSON.parse(history.last);
  const gone = graph.nodes.filter((n) => !g.nodes.some((m) => m.id === n.id));
  graph.nodes = g.nodes;
  graph.edges = g.edges;
  for (const n of gone) engine.forget(n.id);
  for (const n of graph.nodes) { // a snapshot taken while a file was still decoding has no end yet
    const a = n.type === 'audio' ? assets.get(n.asset) : null;
    if (a?.state === 'ready' && n.end == null) n.end = a.buffer.duration;
    else if (a && !a.promise) loadAsset(n.asset);
  }
  history.last = snapshot();
  for (const id of [...multi]) if (!nodeById(id)) multi.delete(id);
  const alive = selected?.kind === 'node' ? nodeById(selected.id) : graph.edges.some((e) => e.id === selected?.id);
  if (selected && !alive) selected = multi.size ? { kind: 'node', id: [...multi].at(-1) } : null;
  stopAudition();
  const n = selNode();
  if (n?.type !== 'audio' || n.end == null || !(wave.t1 > wave.t0)) resetWave();
  else if (wave.cursor != null && !(wave.cursor > n.start && wave.cursor < n.end)) wave.cursor = null;
  renderNodes();
  renderEdges();
  renderDetail();
  scheduleSave();
  kick();
}
const undo = () => timeTravel(history.undo, history.redo);
const redo = () => timeTravel(history.redo, history.undo);

let saveTimer = null;
function scheduleSave() {
  recordHistory();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
  scheduleSync();
}
/** What goes into .soundloop.json. */
function projectFile() {
  const live = new Set(graph.nodes.map((n) => n.id));
  const baked = Object.fromEntries(Object.entries(graph.baked).filter(([id]) => live.has(id)));
  // Spectrum strokes are not stored here: they live in a mask file next to the baked audio,
  // and the node only records which file that is.
  const nodes = graph.nodes.map((n) => {
    if (n.type !== 'audio') return n;
    const { strokes, mask, ...rest } = n;
    if (strokes === undefined) return mask ? { ...rest, mask } : rest; // mask file not loaded: keep the link as it was
    return strokes.length ? { ...rest, mask: `${generatedDir}/${maskFileName(n)}` } : rest;
  });
  return { version: 1, nodes, edges: graph.edges, view: graph.view, baked };
}

const maskWritten = new Map(); // node id -> mask file content last written
const maskFileName = (n) => bakeFileName(n).replace(/\.wav$/, '.mask.json');
const maskFileBody = (n) => JSON.stringify({ version: 1, asset: n.asset, strokes: n.strokes });

async function saveMasks() {
  for (const n of graph.nodes) {
    if (n.type !== 'audio' || !n.strokes?.length) continue;
    const body = maskFileBody(n);
    if (maskWritten.get(n.id) === body) continue;
    const res = await fetch('/api/generated/' + encodeURIComponent(maskFileName(n)), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    });
    if (!res.ok) throw new Error(generatedError(res.status, await res.text()));
    maskWritten.set(n.id, body);
  }
}

/** A server started before generated files existed answers 404/405 here. */
function generatedError(status, text) {
  if (status === 404 || status === 405) {
    serverOutdated = true;
    return 'the running soundloop server is older than this page and cannot store generated files — restart it';
  }
  return text || `HTTP ${status}`;
}

/** Read the strokes of every node that links to a mask file. */
async function loadMasks() {
  await Promise.all(graph.nodes.map(async (n) => {
    if (n.type !== 'audio' || typeof n.mask !== 'string') return;
    try {
      const res = await fetch('/generated/' + encodeURIComponent(n.mask.split('/').pop()));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      n.strokes = cleanStrokes((await res.json()).strokes);
      maskWritten.set(n.id, maskFileBody(n));
    } catch { /* leave strokes undefined: the node plays unedited and keeps its link */ }
  }));
}

async function save() {
  const el = $('#save');
  const show = (text, tip, bad) => { el.textContent = text; el.title = tip; el.className = bad ? 'bad' : 'dim'; };
  // A mask that cannot be written must not hold back the rest of the project.
  let maskError = null;
  try { await saveMasks(); } catch (e) { maskError = String(e.message || e); }
  try {
    const res = await fetch('/api/project', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(projectFile(), null, 1),
    });
    if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
    if (maskError) show('spectrum edits not saved', `The graph was saved, but a spectrum mask was not: ${maskError}`, true);
    else show('saved', '', false);
  } catch (e) {
    const why = e instanceof TypeError ? 'the soundloop server is not reachable — is it still running?' : String(e.message || e);
    show('not saved', `Changes are only in this tab until saving works again: ${why}`, true);
  }
}

function sanitize(p) {
  const g = { nodes: [], edges: [], view: { x: 60, y: 60, k: 1 }, baked: {} };
  if (!p || typeof p !== 'object') return g;
  for (const raw of Array.isArray(p.nodes) ? p.nodes : []) {
    if (!raw || typeof raw.id !== 'string' || !make[raw.type]) continue;
    const n = { ...make[raw.type](String(raw.asset ?? '')), ...raw, x: Number(raw.x) || 0, y: Number(raw.y) || 0 };
    if (n.type === 'prob') {
      n.branches = (Array.isArray(raw.branches) ? raw.branches : [])
        .filter((b) => b && typeof b.id === 'string')
        .map((b) => ({ id: b.id, weight: Number(b.weight) || 0 }));
    }
    if (n.type === 'script') n.outs = (Array.isArray(raw.outs) ? raw.outs : []).filter((o) => typeof o === 'string');
    if (isScripted(n)) {
      n.mode = raw.mode === 'class' ? 'class' : 'function';
      n.fn = String(n.fn ?? '');
      n.cls = String(n.cls ?? '');
    }
    for (const field of { wait: ['seconds'], waitrand: ['min', 'max'] }[n.type] ?? []) n[field] = seconds(n[field]);
    if (n.type === 'audio') {
      n.start = Math.max(0, Number(raw.start) || 0);
      n.end = Number.isFinite(raw.end) ? raw.end : null;
      cleanMix(n, raw);
      delete n.strokes; // strokes only ever come from the mask file
      if (typeof n.mask !== 'string') delete n.mask;
    }
    g.nodes.push(n);
  }
  const ids = new Set(g.nodes.map((n) => n.id));
  for (const e of Array.isArray(p.edges) ? p.edges : []) {
    if (e && ids.has(e.from) && ids.has(e.to) && typeof e.port === 'string') {
      g.edges.push({ id: typeof e.id === 'string' ? e.id : uid(), from: e.from, port: e.port, to: e.to });
    }
  }
  for (const [id, b] of Object.entries(p.baked && typeof p.baked === 'object' ? p.baked : {})) {
    if (ids.has(id) && b && typeof b.file === 'string' && typeof b.sig === 'string') g.baked[id] = { file: b.file, sig: b.sig };
  }
  const v = p.view || {};
  if ([v.x, v.y, v.k].every(Number.isFinite)) g.view = { x: v.x, y: v.y, k: clamp(v.k, 0.25, 2) };
  return g;
}

// ---------------------------------------------------------------- assets
const BLOCK = 256;

/** Block-wise min/max of every channel (`ch`), plus the envelope over all of them (`mins`/`maxs`). */
function buildPeaks(buffer) {
  const n = Math.ceil(buffer.length / BLOCK);
  const mins = new Float32Array(n).fill(1);
  const maxs = new Float32Array(n).fill(-1);
  const ch = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    const cmin = new Float32Array(n), cmax = new Float32Array(n);
    for (let b = 0; b < n; b++) {
      let lo = 1, hi = -1;
      for (let i = b * BLOCK, end = Math.min(d.length, i + BLOCK); i < end; i++) {
        const v = d[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      cmin[b] = lo;
      cmax[b] = hi;
      if (lo < mins[b]) mins[b] = lo;
      if (hi > maxs[b]) maxs[b] = hi;
    }
    ch.push({ mins: cmin, maxs: cmax });
  }
  return { mins, maxs, ch };
}

/** Short lane labels in the usual WAV channel order. */
function channelNames(count) {
  const known = { 1: [''], 2: ['L', 'R'], 3: ['L', 'R', 'C'], 4: ['L', 'R', 'Ls', 'Rs'], 5: ['L', 'R', 'C', 'Ls', 'Rs'],
    6: ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'], 8: ['L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs'] };
  return known[count] ?? Array.from({ length: count }, (_, i) => `ch ${i + 1}`);
}

function loadAsset(path) {
  const a = assets.get(path);
  if (!a) return Promise.resolve(null);
  if (a.promise) return a.promise;
  a.state = 'loading';
  renderAssets();
  a.promise = (async () => {
    try {
      const res = await fetch('/audio/' + path.split('/').map(encodeURIComponent).join('/'));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      a.buffer = await ctx().decodeAudioData(await res.arrayBuffer());
      a.chans = Array.from({ length: a.buffer.numberOfChannels }, (_, c) => a.buffer.getChannelData(c));
      a.peaks = buildPeaks(a.buffer);
      a.state = 'ready';
    } catch (e) {
      a.state = 'error';
      a.error = e?.message || String(e);
    }
    if (a.state === 'ready') {
      for (const n of graph.nodes) {
        if (n.type !== 'audio' || n.asset !== path) continue;
        n.end = Math.min(n.end ?? a.buffer.duration, a.buffer.duration);
        n.start = Math.min(n.start, n.end);
      }
      history.last = snapshot();
    }
    renderAssets();
    renderNodes();
    renderEdges();
    scheduleSync(); // spectrum-edited pieces get rendered in the background
    if (selNode()?.asset === path) { resetWave(); renderDetail(); }
    kick();
    return a;
  })();
  return a.promise;
}

function renderAssets() {
  const list = $('#asset-list');
  if (!assets.size) {
    list.replaceChildren(h('li', { class: 'empty', text: 'No .mp3 or .wav files in this folder.' }));
    return;
  }
  list.replaceChildren(...[...assets.values()].map((a) => h('li', {
    draggable: 'true',
    'data-path': a.path,
    title: a.state === 'error' ? `Could not decode: ${a.error}` : `${a.path} — drag onto the graph`,
  },
  h('span', { class: 'ico', text: '♪' }),
  h('span', { class: 'name', text: a.path }),
  h('span', {
    class: 'dur',
    text: a.state === 'ready' ? fmt(a.buffer.duration, 0) : a.state === 'loading' ? '…' : a.state === 'error' ? '⚠' : fmtSize(a.size),
  }))));
}

/** min/max over a sample range: of one channel, or across all of them when ch < 0. */
function peakRange(a, s0, s1, ch = -1) {
  const len = a.buffer.length;
  s0 = clamp(Math.floor(s0), 0, len - 1);
  s1 = clamp(Math.ceil(s1), s0 + 1, len);
  let lo = 1, hi = -1;
  if (s1 - s0 >= BLOCK * 2) {
    const { mins, maxs } = ch < 0 ? a.peaks : a.peaks.ch[ch];
    for (let b = Math.floor(s0 / BLOCK), end = Math.ceil(s1 / BLOCK); b < end; b++) {
      if (mins[b] < lo) lo = mins[b];
      if (maxs[b] > hi) hi = maxs[b];
    }
  } else {
    for (const d of ch < 0 ? a.chans : [a.chans[ch]]) {
      for (let i = s0; i < s1; i++) {
        const v = d[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
  }
  return lo <= hi ? [lo, hi] : [0, 0];
}

/**
 * Draws a waveform; with `lit` = [from, to] only that time range gets `color`, the rest `dim`.
 * `ch` picks one channel (-1: all together), `gain` scales the drawn amplitude.
 */
function paintWave(g, a, t0, t1, x, y, w, hgt, color, lit = null, dim = color, ch = -1, gain = 1) {
  const sr = a.buffer.sampleRate;
  const mid = y + hgt / 2, amp = (hgt / 2) * 0.94;
  const spp = ((t1 - t0) * sr) / w;
  for (let i = 0; i < w; i++) {
    const tc = t0 + ((i + 0.5) * spp) / sr;
    g.fillStyle = !lit || (tc >= lit[0] && tc < lit[1]) ? color : dim;
    const [lo, hi] = peakRange(a, t0 * sr + i * spp, t0 * sr + (i + 1) * spp, ch);
    const top = mid - Math.min(1, hi * gain) * amp;
    g.fillRect(x + i, top, 1, Math.max(1, mid - Math.max(-1, lo * gain) * amp - top));
  }
}

function sizeCanvas(cv, w, hgt) {
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hgt * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(hgt * dpr);
  }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hgt);
  return g;
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// ---------------------------------------------------------------- errors shown on nodes
const compileCache = new Map();
function staticError(n) {
  if (n.type === 'audio') {
    const a = assets.get(n.asset);
    if (!a) return `File not found: ${n.asset}`;
    if (a.state === 'error') return `Could not decode: ${a.error}`;
    return null;
  }
  if (!isScripted(n)) return null;
  const code = n.mode === 'class' ? n.cls : n.fn;
  const key = `${n.mode}\n${code}`;
  if (!compileCache.has(key)) {
    if (compileCache.size > 200) compileCache.clear();
    compileCache.set(key, compileScript(code, n.mode).error ?? null);
  }
  return compileCache.get(key);
}

// ---------------------------------------------------------------- graph rendering
function titleOf(n) {
  if (isScripted(n)) return `${nodeName(n)} · ${n.mode}`;
  return nodeName(n);
}

function buildNode(n) {
  const el = h('div', { class: `node ${n.type}${multi.has(n.id) ? ' selected' : ''}`, 'data-id': n.id, style: `left:${n.x}px;top:${n.y}px` });
  const port = (id) => h('div', { class: 'port out', 'data-port': id, title: 'Drag to another node to connect' });
  const row = (...kids) => h('div', { class: 'row' }, ...kids);
  const body = h('div', { class: 'body' });

  el.append(
    h('div', { class: 'port in' }),
    h('div', { class: 'head' },
      h('button', { class: 'play', title: 'Play from this node', text: '▶' }),
      h('span', { class: 'title', text: titleOf(n), title: n.type === 'audio' ? n.asset : null }),
      n.type === 'audio' ? h('span', { class: 'mixflag' }) : null,
      holdsFronts(n) ? h('button', { class: 'stop', title: 'Remove the playing front on this node', text: '■', hidden: true }) : null,
      h('button', { class: 'del', title: 'Remove node', text: '×' })),
    body,
  );

  if (n.type === 'audio') {
    const a = assets.get(n.asset);
    const ready = a?.state === 'ready' && n.end != null;
    body.append(
      h('div', { class: 'thumb' }, h('canvas'), h('div', { class: 'progress' })),
      h('div', { class: 'meta', text: ready ? metaText(n) : a?.state === 'error' || !a ? 'unavailable' : 'decoding…' }),
    );
    el.append(port('out'));
  } else if (n.type === 'counter') {
    body.append(
      row(h('span', { class: 'label lead', text: 'count' }),
        h('input', { class: 'num count', type: 'number', min: '0', step: '1', value: String(n.count), title: 'How many times the second branch is taken' })),
      row(h('span', { class: 'label', text: '1 · when it runs out' }), port('first')),
      row(h('span', { class: 'left' }), h('span', { class: 'label', text: '2 · while counting' }), port('second')),
    );
  } else if (n.type === 'prob') {
    for (const b of n.branches) {
      body.append(row(
        h('span', { class: 'share' }),
        h('input', { class: 'num weight', type: 'number', min: '0', step: 'any', value: String(b.weight), 'data-branch': b.id, title: 'Weight' }),
        h('button', { class: 'rm', 'data-port': b.id, title: 'Remove branch', text: '×' }),
        port(b.id),
      ));
    }
    body.append(h('button', { class: 'add', title: 'Add branch', text: '+' }));
    updateShares(n, body);
  } else if (n.type === 'script') {
    n.outs.forEach((p, i) => body.append(row(
      h('span', { class: 'label lead', text: `output ${i}` }),
      h('button', { class: 'rm', 'data-port': p, title: 'Remove output', text: '×' }),
      port(p),
    )));
    body.append(h('button', { class: 'add', title: 'Add output', text: '+' }));
  } else if (isWait(n)) {
    const field = (label, key, title) => row(
      h('span', { class: 'label lead', text: label }),
      h('input', { class: 'num secs', type: 'number', min: '0', step: 'any', value: String(n[key]), 'data-field': key, title }),
      h('span', { class: 'label', text: 's' }));
    if (n.type === 'wait') body.append(field('wait', 'seconds', 'Seconds to wait before playback continues'));
    else if (n.type === 'waitrand') body.append(field('at least', 'min', 'Shortest wait, in seconds'), field('at most', 'max', 'Longest wait, in seconds'));
    else body.append(row(h('span', { class: 'label lead', text: 'code returns seconds' })));
    body.append(h('div', { class: 'waitbar' }, h('div', { class: 'progress' })));
    el.append(port('out'));
  }
  el.append(h('div', { class: 'errline', hidden: true }));
  return el;
}

function updateShares(n, root) {
  const w = n.branches.map((b) => (Number.isFinite(b.weight) && b.weight > 0 ? b.weight : 0));
  const total = w.reduce((a, b) => a + b, 0);
  root.querySelectorAll('.share').forEach((el, i) => {
    el.textContent = `${Math.round((total > 0 ? w[i] / total : 1 / w.length) * 100)}%`;
  });
}

function drawThumb(n, el) {
  const a = assets.get(n.asset);
  if (a?.state !== 'ready' || n.end == null) return;
  const cv = el.querySelector('canvas');
  const w = cv.clientWidth || 178, hgt = cv.clientHeight || 40;
  paintWave(sizeCanvas(cv, w, hgt), a, n.start, n.end, 0, 0, w, hgt, css('--audio'), null, undefined, -1, volumeOf(n));
}

function renderNodes() {
  nodesEl.replaceChildren();
  nodeEls.clear();
  for (const n of graph.nodes) {
    const el = buildNode(n);
    nodeEls.set(n.id, el);
    nodesEl.append(el);
    if (n.type === 'audio') drawThumb(n, el);
  }
  $('#graph-hint').hidden = graph.nodes.length > 0;
  paintMix();
  mixer.render();
  updateLive();
}

function applyView() {
  const { x, y, k } = graph.view;
  worldEl.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
}

function toWorld(clientX, clientY) {
  const r = graphEl.getBoundingClientRect();
  const { x, y, k } = graph.view;
  return { x: (clientX - r.left - x) / k, y: (clientY - r.top - y) / k };
}

function portPos(el) {
  const r = el.getBoundingClientRect();
  return toWorld(r.left + r.width / 2, r.top + r.height / 2);
}

function edgePath(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  // Forward edges are a plain S-curve; backward ones (loops) swing out and dip underneath.
  const back = clamp((40 - dx) / 80, 0, 1);
  const c = Math.max(40, Math.abs(dx) * 0.5) * (1 - back) + Math.min(240, 80 + Math.abs(dx) * 0.3) * back;
  const lift = 130 * back * clamp(1 - Math.abs(dy) / 160, 0, 1);
  return `M${a.x},${a.y} C${a.x + c},${a.y + lift} ${b.x - c},${b.y + lift} ${b.x},${b.y}`;
}

function renderEdges() {
  const temp = edgesEl.querySelector('path.temp');
  edgesEl.replaceChildren();
  for (const e of graph.edges) {
    const fromEl = nodeEls.get(e.from), toEl = nodeEls.get(e.to);
    const out = fromEl && [...fromEl.querySelectorAll('.port.out')].find((p) => p.dataset.port === e.port);
    if (!out || !toEl) continue;
    const d = edgePath(portPos(out), portPos(toEl.querySelector('.port.in')));
    const sel = selected?.kind === 'edge' && selected.id === e.id;
    const g = svg('g', { class: `edge ${nodeById(e.from)?.type ?? ''}${sel ? ' selected' : ''}`, 'data-id': e.id });
    g.append(svg('path', { class: 'hit', d }), svg('path', { class: 'line', d }));
    edgesEl.append(g);
  }
  if (temp) edgesEl.append(temp);
}

/** Re-render after a structural change and save. */
function commit() {
  renderNodes();
  renderEdges();
  scheduleSave();
  kick();
}

// ---------------------------------------------------------------- graph editing
function paintSelection() {
  for (const [id, el] of nodeEls) el.classList.toggle('selected', multi.has(id));
  for (const g of edgesEl.querySelectorAll('g.edge')) g.classList.toggle('selected', selected?.kind === 'edge' && selected.id === g.dataset.id);
  mixer.render(); // one strip per selected audio node
}

/**
 * Select a node or a line (or nothing). With `additive` (Shift+click) a node is added to,
 * or taken out of, the group of selected nodes instead of replacing it.
 */
function select(sel, additive = false) {
  if (sel?.kind === 'node') {
    if (additive && multi.has(sel.id) && multi.size > 1) {
      multi.delete(sel.id);
      sel = { kind: 'node', id: [...multi].at(-1) };
    } else if (additive) multi.add(sel.id);
    else if (!multi.has(sel.id)) { multi.clear(); multi.add(sel.id); }
    // a plain press on a member of a group keeps the group, so it can be dragged as one
  } else multi.clear();
  setPrimary(sel);
}

/** Replace the whole selection with these nodes. */
function selectNodes(ids) {
  multi.clear();
  for (const id of ids) multi.add(id);
  setPrimary(ids.length ? { kind: 'node', id: ids.at(-1) } : null);
}

function setPrimary(sel) {
  const same = sel?.kind === selected?.kind && sel?.id === selected?.id;
  if (!same) rememberWave();
  selected = sel;
  paintSelection();
  if (same) return;
  stopAudition();
  recallWave();
  renderDetail();
  kick();
}

/** Keep the waveform zoom, scroll position and cursor of the node being left. */
function rememberWave() {
  const n = selNode();
  if (readyAsset(n) && wave.t1 > wave.t0) waveMemory.set(n.id, { ...wave });
}

function recallWave() {
  const n = selNode();
  const m = n && waveMemory.get(n.id);
  const a = readyAsset(n);
  // only reuse a remembered view if it still shows part of the piece
  if (!m || !a || m.t1 > a.buffer.duration + 1e-6 || m.t1 <= n.start || m.t0 >= n.end) return resetWave();
  Object.assign(wave, m);
  if (wave.cursor != null && !(wave.cursor > n.start && wave.cursor < n.end)) wave.cursor = null;
}

function addNode(partial, x, y) {
  const n = { id: uid(), x: Math.round(x), y: Math.round(y), ...partial };
  const known = n.type === 'audio' ? assets.get(n.asset) : null;
  if (known?.state === 'ready') n.end = known.buffer.duration; // file already decoded
  graph.nodes.push(n);
  commit();
  select({ kind: 'node', id: n.id });
  if (n.type === 'audio') loadAsset(n.asset);
  return n;
}

function removeNodes(ids) {
  const gone = new Set(ids);
  if (!gone.size) return;
  graph.nodes = graph.nodes.filter((n) => !gone.has(n.id));
  graph.edges = graph.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to));
  for (const id of gone) { engine.forget(id); multi.delete(id); waveMemory.delete(id); }
  if (selected && (gone.has(selected.id) || !graph.edges.some((e) => e.id === selected.id) && selected.kind === 'edge')) {
    setPrimary(multi.size ? { kind: 'node', id: [...multi].at(-1) } : null);
  }
  commit();
}
const removeNode = (id) => removeNodes([id]);

// --- copy / paste
function copySelection() {
  const nodes = graph.nodes.filter((n) => multi.has(n.id));
  if (!nodes.length) return false;
  // lines are copied only when both of their ends are part of the selection
  const edges = graph.edges.filter((e) => multi.has(e.from) && multi.has(e.to));
  clipboard = JSON.stringify({ nodes, edges });
  pasteCount = 0;
  return true;
}

function paste() {
  if (!clipboard) return;
  const data = JSON.parse(clipboard);
  pasteCount++;
  // under the pointer when it is over the graph, otherwise stepped away from the originals
  let dx = 30 * pasteCount, dy = 30 * pasteCount;
  if (pointerInGraph) {
    const p = toWorld(pointerInGraph.x, pointerInGraph.y);
    dx = p.x - 20 - Math.min(...data.nodes.map((n) => n.x));
    dy = p.y - 15 - Math.min(...data.nodes.map((n) => n.y));
  }
  const ids = new Map(data.nodes.map((n) => [n.id, uid()]));
  for (const n of data.nodes) {
    const copy = { ...n, id: ids.get(n.id), x: Math.round(n.x + dx), y: Math.round(n.y + dy) };
    const a = copy.type === 'audio' ? assets.get(copy.asset) : null;
    if (a?.state === 'ready' && copy.end == null) copy.end = a.buffer.duration;
    graph.nodes.push(copy);
  }
  for (const e of data.edges) graph.edges.push({ id: uid(), from: ids.get(e.from), port: e.port, to: ids.get(e.to) });
  commit();
  selectNodes([...ids.values()]);
}

function removeEdge(id) {
  graph.edges = graph.edges.filter((e) => e.id !== id);
  if (selected?.id === id) select(null);
  commit();
}

function addEdge(from, port, to) {
  if (graph.edges.some((e) => e.from === from && e.port === port && e.to === to)) return;
  graph.edges.push({ id: uid(), from, port, to });
  commit();
}

function removePort(n, port) {
  if (n.type === 'prob') n.branches = n.branches.filter((b) => b.id !== port);
  else if (n.type === 'script') n.outs = n.outs.filter((p) => p !== port);
  graph.edges = graph.edges.filter((e) => !(e.from === n.id && e.port === port));
  commit();
}

function addPort(n) {
  if (n.type === 'prob') n.branches.push({ id: uid(), weight: 1 });
  else if (n.type === 'script') n.outs.push(uid());
  commit();
}

function splitNode(n, t) {
  const a = assets.get(n.asset);
  if (a?.state !== 'ready') return;
  const sr = a.buffer.sampleRate;
  t = Math.round(t * sr) / sr; // cut on a sample boundary so the two halves join seamlessly
  if (!(t > n.start && t < n.end)) return;
  const b = { id: uid(), type: 'audio', asset: n.asset, start: t, end: n.end, x: n.x + 250, y: n.y };
  cleanMix(b, n);
  if (n.strokes?.length) b.strokes = n.strokes; // strokes are in file time, so both halves keep their share
  // drop it to the right of the first half, sliding down past anything already there
  const boxes = graph.nodes.map((o) => {
    const el = nodeEls.get(o.id);
    return { x: o.x, y: o.y, w: el?.offsetWidth ?? 200, h: el?.offsetHeight ?? 100 };
  });
  const blocked = () => boxes.some((o) => b.x < o.x + o.w + 20 && b.x + 220 > o.x && b.y < o.y + o.h + 16 && b.y + 116 > o.y);
  while (blocked()) b.y += 24;
  n.end = t;
  for (const e of graph.edges) if (e.from === n.id) e.from = b.id; // whatever followed now follows the second half
  graph.edges.push({ id: uid(), from: n.id, port: 'out', to: b.id });
  graph.nodes.push(b);
  commit();
  resetWave();
  renderDetail();
}

/** Start a front on a node; `at` (seconds of the file) starts inside an audio node instead of at its beginning. */
async function playNode(id, at = null) {
  ctx().resume();
  const used = new Set(graph.nodes.filter((n) => n.type === 'audio').map((n) => n.asset));
  await Promise.all([...used].map(loadAsset));
  await Promise.all(graph.nodes.filter((n) => n.strokes?.length).map((n) => ensureProcessed(n).catch(() => {})));
  if (!nodeById(id)) return;
  engine.play(id, at);
  kick();
}

/** Move the front on an audio node to a position, or start one there if the node isn't playing. */
function seekNode(n, t) {
  if (!engine.seek(n.id, t)) playNode(n.id, t);
  kick();
}

// node interactions (delegated)
nodesEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const el = e.target.closest('.node');
  const n = el && nodeById(el.dataset.id);
  if (!n) return;
  e.stopPropagation();
  const out = e.target.closest('.port.out');
  if (out) { e.preventDefault(); return startConnect(n, out); }
  if (e.target.closest('input, button')) return;
  select({ kind: 'node', id: n.id }, e.shiftKey);
  if (multi.has(n.id)) startDrag(n, e);
});

/** Drag a node; if it is part of a group of selected nodes, the whole group moves. */
function startDrag(n, e) {
  const group = graph.nodes.filter((o) => multi.has(o.id)).map((o) => ({ o, x: o.x, y: o.y, el: nodeEls.get(o.id) }));
  const sx = e.clientX, sy = e.clientY;
  let moved = false;
  const move = (ev) => {
    moved = true;
    for (const { o, x, y, el } of group) {
      o.x = Math.round(x + (ev.clientX - sx) / graph.view.k);
      o.y = Math.round(y + (ev.clientY - sy) / graph.view.k);
      if (el) { el.style.left = `${o.x}px`; el.style.top = `${o.y}px`; }
    }
    renderEdges();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    if (moved) scheduleSave();
    else if (!e.shiftKey && multi.size > 1) selectNodes([n.id]); // plain click inside a group picks just that node
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up, { once: true });
}

function startConnect(n, portEl) {
  const from = portPos(portEl);
  const temp = svg('path', { class: 'temp' });
  edgesEl.append(temp);
  graphEl.classList.add('connecting');
  const move = (ev) => temp.setAttribute('d', edgePath(from, toWorld(ev.clientX, ev.clientY)));
  const up = (ev) => {
    window.removeEventListener('pointermove', move);
    temp.remove();
    graphEl.classList.remove('connecting');
    const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('.node');
    if (target && nodeById(target.dataset.id)) addEdge(n.id, portEl.dataset.port, target.dataset.id);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up, { once: true });
}

nodesEl.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  const n = btn && nodeById(btn.closest('.node')?.dataset.id);
  if (!n) return;
  if (btn.classList.contains('play')) playNode(n.id);
  else if (btn.classList.contains('stop')) { engine.removeFronts(n.id); kick(); }
  else if (btn.classList.contains('del')) removeNode(n.id);
  else if (btn.classList.contains('rm')) removePort(n, btn.dataset.port);
  else if (btn.classList.contains('add')) addPort(n);
});

nodesEl.addEventListener('input', (e) => {
  const el = e.target.closest('.node');
  const n = el && nodeById(el.dataset.id);
  if (!n) return;
  const v = Number(e.target.value);
  if (e.target.classList.contains('count')) n.count = Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
  else if (e.target.classList.contains('secs')) n[e.target.dataset.field] = seconds(v);
  else if (e.target.classList.contains('weight')) {
    const b = n.branches.find((x) => x.id === e.target.dataset.branch);
    if (b) b.weight = Number.isFinite(v) && v > 0 ? v : 0;
    updateShares(n, el);
  }
  scheduleSave();
  kick();
});

// edges
edgesEl.addEventListener('pointerdown', (e) => {
  const g = e.target.closest?.('g.edge');
  if (!g || e.button !== 0) return;
  e.stopPropagation();
  select({ kind: 'edge', id: g.dataset.id });
});
edgesEl.addEventListener('dblclick', (e) => {
  const g = e.target.closest?.('g.edge');
  if (g) removeEdge(g.dataset.id);
});

// pan / zoom
graphEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.button !== 1) return;
  e.preventDefault();
  document.activeElement?.blur?.();
  const v = graph.view, sx = e.clientX, sy = e.clientY, ox = v.x, oy = v.y;
  let moved = false;
  const move = (ev) => {
    if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 4) return;
    moved = true;
    graphEl.classList.add('panning');
    v.x = ox + ev.clientX - sx;
    v.y = oy + ev.clientY - sy;
    applyView();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    graphEl.classList.remove('panning');
    if (moved) scheduleSave(); else if (e.button === 0) select(null);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up, { once: true });
});

graphEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  const v = graph.view, r = graphEl.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  const k = clamp(v.k * Math.exp(-e.deltaY * 0.0015), 0.25, 2);
  v.x = mx - ((mx - v.x) * k) / v.k;
  v.y = my - ((my - v.y) * k) / v.k;
  v.k = k;
  applyView();
  scheduleSave();
}, { passive: false });

graphEl.addEventListener('pointermove', (e) => { pointerInGraph = { x: e.clientX, y: e.clientY }; });
graphEl.addEventListener('pointerleave', () => { pointerInGraph = null; });

// drag & drop from the left column
const DND = 'application/x-soundloop';
$('#left').addEventListener('dragstart', (e) => {
  const li = e.target.closest?.('li[draggable]');
  if (!li) return;
  const data = li.dataset.path != null ? { kind: 'asset', path: li.dataset.path } : { kind: 'node', type: li.dataset.type };
  e.dataTransfer.setData(DND, JSON.stringify(data));
  e.dataTransfer.effectAllowed = 'copy';
});
$('#left').addEventListener('dblclick', (e) => {
  const li = e.target.closest?.('li[draggable]');
  if (!li) return;
  const r = graphEl.getBoundingClientRect();
  const p = toWorld(r.left + r.width / 2, r.top + r.height / 2);
  const jitter = (graph.nodes.length % 6) * 24;
  if (li.dataset.path != null) addNode(make.audio(li.dataset.path), p.x - 100 + jitter, p.y - 45 + jitter);
  else addNode(make[li.dataset.type](), p.x - 90 + jitter, p.y - 45 + jitter);
});
graphEl.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes(DND)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  graphEl.classList.add('drop');
});
graphEl.addEventListener('dragleave', () => graphEl.classList.remove('drop'));
graphEl.addEventListener('drop', (e) => {
  graphEl.classList.remove('drop');
  let data;
  try { data = JSON.parse(e.dataTransfer.getData(DND)); } catch { return; }
  e.preventDefault();
  const p = toWorld(e.clientX, e.clientY);
  if (data.kind === 'asset' && assets.has(data.path)) addNode(make.audio(data.path), p.x - 100, p.y - 20);
  else if (data.kind === 'node' && make[data.type] && data.type !== 'audio') addNode(make[data.type](), p.x - 90, p.y - 20);
});

// keyboard
window.addEventListener('keydown', (e) => {
  if (spectrum.isOpen) return spectrum.key(e); // the editor covers everything else
  const typing = e.target.closest?.('input, textarea');
  if (typing) return; // text fields keep their own undo and arrow keys
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (mod && !e.altKey && e.key.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && selNode()?.type === 'audio') {
    e.preventDefault();
    return nudge(e.key === 'ArrowLeft' ? -1 : 1, e);
  }
  if (mod && !e.altKey && !e.shiftKey && e.key.length === 1 && 'cxva'.includes(e.key.toLowerCase())) {
    const key = e.key.toLowerCase();
    if (key === 'v') { if (clipboard) { e.preventDefault(); paste(); } return; }
    if (key === 'a') { e.preventDefault(); return selectNodes(graph.nodes.map((n) => n.id)); }
    if (String(window.getSelection?.() ?? '') || !copySelection()) return; // let normal text copy through
    e.preventDefault();
    if (key === 'x') removeNodes([...multi]);
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
    e.preventDefault();
    if (selected.kind === 'node') removeNodes([...multi]); else removeEdge(selected.id);
  } else if (e.key === 'Escape') {
    select(null);
  } else if (e.key === ' ' && selNode()?.type === 'audio' && !e.target.closest?.('button')) {
    e.preventDefault();
    toggleAudition();
  }
});

$('#undo').addEventListener('click', undo);
$('#redo').addEventListener('click', redo);

$('#pause').addEventListener('click', () => {
  if (engine.stats().paused) engine.resume(); else engine.pause();
  kick();
});

$('#reset').addEventListener('click', () => {
  stopAudition();
  engine.reset();
  kick();
});

// ---------------------------------------------------------------- bottom panel
const NOTES = {
  edge: 'Connection selected. Press Delete (or double-click the line) to remove it.',
  wait: 'Wait. Holds playback for the set number of seconds, then continues along its outgoing lines. Pause freezes the countdown; ■ on the node removes a front that is waiting in it.',
  waitrand: 'Random wait. Each time playback arrives it waits a random time between the two values (picked evenly), then continues.',
  counter: 'Counter branch. Each time playback arrives it takes branch 2 and uses up one count; once the counter has run out it takes branch 1 instead. Typical use: wire branch 2 back to the start of a section to repeat it N times, and branch 1 onward. The counter refills when you press Reset.',
  prob: 'Random branch. Each time playback arrives one branch is picked at random, in proportion to its weight (the percentages show the resulting odds). Use + to add a branch and × to remove one. If every weight is 0 the branches are treated as equal.',
};

function renderDetail() {
  const n = selNode();
  const mode = n?.type === 'audio' ? 'wave' : isScripted(n) ? 'script' : 'text';
  $('#d-text').hidden = mode !== 'text';
  $('#d-wave').hidden = mode !== 'wave';
  $('#d-script').hidden = mode !== 'script';

  if (mode === 'text') {
    const note = selected?.kind === 'edge' ? NOTES.edge : NOTES[n?.type];
    $('#d-help').hidden = !!note;
    $('#d-note').hidden = !note;
    $('#d-note').textContent = note ?? '';
  } else if (mode === 'wave') {
    const a = assets.get(n.asset);
    const ready = a?.state === 'ready' && n.end != null;
    $('#w-name').textContent = nodeName(n);
    $('#w-range').textContent = ready ? rangeText(n) : '';
    $('#w-msg').textContent = ready ? '' : !a ? `File not found: ${n.asset}` : a.state === 'error' ? `Could not decode this file: ${a.error}` : 'Decoding…';
    for (const id of ['#w-cursor', '#w-prev', '#w-next', '#w-seek', '#w-audition', '#w-bake', '#w-spectrum', '#w-zin', '#w-zout', '#w-fit']) $(id).disabled = !ready;
    syncTarget(true);
    drawWave();
  } else {
    $('#s-code').value = n.mode === 'class' ? n.cls : n.fn;
    for (const b of document.querySelectorAll('#d-script .seg button')) b.classList.toggle('on', b.dataset.mode === n.mode);
    const returns = n.type === 'waitscript' ? 'seconds to wait' : 'output number';
    $('#s-title').textContent = n.type === 'waitscript' ? 'Custom wait' : 'Custom branch';
    $('#s-hint').textContent = n.mode === 'class'
      ? `stateful · constructed when playback first starts, again after Reset · next(sources, destinations) → ${returns}`
      : `stateless · (sources, destinations) → ${returns}`;
  }
}

// --- waveform
// The panel shows the whole file; the selected node's piece is lit and bounded by a
// start and an end handle. Three things can be positioned: the split cursor and the
// two handles. Whichever was touched last is the "target" of the time box and nudges.
const MIN_PIECE = 0.001; // shortest piece a boundary move may leave, in seconds
const TARGET_LABEL = { cursor: 'Split at', start: 'Start', end: 'End' };

function readyAsset(n) {
  const a = n?.type === 'audio' ? assets.get(n.asset) : null;
  return a?.state === 'ready' && n.end != null ? a : null;
}
const rangeText = (n) => `${fmt(n.start)} – ${fmt(n.end)}  (${fmt(n.end - n.start)} long)`;

/** The piece plus a small margin of the surrounding audio on each side. */
function paddedRange(n, a) {
  const pad = Math.max((n.end - n.start) * 0.06, 0.1);
  return [Math.max(0, n.start - pad), Math.min(a.buffer.duration, n.end + pad)];
}

function fitWave() {
  const n = selNode();
  const a = readyAsset(n);
  if (!a) { wave.t0 = wave.t1 = 0; return; }
  [wave.t0, wave.t1] = paddedRange(n, a);
}

/** After a boundary moved: don't leave more than the small margin showing outside the piece. */
function tightenWave() {
  const n = selNode();
  const a = readyAsset(n);
  if (!a) return;
  const [lo, hi] = paddedRange(n, a);
  const t0 = Math.max(wave.t0, lo), t1 = Math.min(wave.t1, hi);
  if (t1 - t0 > 0.002) { wave.t0 = t0; wave.t1 = t1; } else fitWave();
  drawWave();
}

function resetWave() {
  wave.cursor = null;
  wave.target = 'cursor';
  fitWave();
}

/** Cut points (starts and ends) of the other nodes made from the same file. */
function otherCuts(n) {
  const a = readyAsset(n);
  const times = new Set();
  if (!a) return [];
  for (const o of graph.nodes) {
    if (o === n || o.type !== 'audio' || o.asset !== n.asset || o.end == null) continue;
    for (const t of [o.start, o.end]) if (t > 0 && t < a.buffer.duration) times.add(t);
  }
  return [...times];
}

/** Nodes whose piece touches this boundary from the other side: the two halves of a split. */
function linked(n, which) {
  const other = which === 'end' ? 'start' : 'end';
  return graph.nodes.filter((o) => o !== n && o.type === 'audio' && o.asset === n.asset && o.end != null
    && Math.abs(o[other] - n[which]) < 1e-7);
}

function boundaryLimits(n, which, links) {
  let lo = 0, hi = readyAsset(n).buffer.duration;
  if (which === 'end') {
    lo = n.start + MIN_PIECE;
    for (const o of links) hi = Math.min(hi, o.end - MIN_PIECE);
  } else {
    hi = n.end - MIN_PIECE;
    for (const o of links) lo = Math.max(lo, o.start + MIN_PIECE);
  }
  return [lo, hi];
}

/** Move the start or end of a piece; `links` (the neighbours sharing that cut) move with it. */
function moveBoundary(n, which, t, links, writeInput) {
  const a = readyAsset(n);
  if (!a) return;
  const [lo, hi] = boundaryLimits(n, which, links);
  const sr = a.buffer.sampleRate;
  t = clamp(Math.round(t * sr) / sr, lo, hi);
  if (lo <= hi && t !== n[which]) {
    n[which] = t;
    for (const o of links) o[which === 'end' ? 'start' : 'end'] = t;
    if (wave.cursor != null && !(wave.cursor > n.start && wave.cursor < n.end)) wave.cursor = null;
    for (const o of [n, ...links]) refreshAudioNode(o);
    $('#w-range').textContent = rangeText(n);
    scheduleSave();
  }
  syncTarget(writeInput);
  drawWave();
}

function refreshAudioNode(n) {
  const el = nodeEls.get(n.id);
  if (!el) return;
  el.querySelector('.meta').textContent = metaText(n);
  drawThumb(n, el);
}

const targetTime = (n) => (wave.target === 'cursor' ? wave.cursor : n[wave.target]);

function syncTarget(writeInput) {
  const n = selNode();
  const input = $('#w-cursor');
  const audio = n?.type === 'audio' && n.end != null;
  $('#w-target').textContent = TARGET_LABEL[wave.target];
  if (writeInput) {
    const t = audio ? targetTime(n) : null;
    input.value = t == null ? '' : fmt(t, 4);
  }
  input.classList.remove('bad');
  $('#w-split').disabled = !(audio && wave.cursor != null && wave.cursor > n.start && wave.cursor < n.end);
}

function setCursor(t, writeInput) {
  const n = selNode();
  if (!readyAsset(n)) return;
  wave.target = 'cursor';
  wave.cursor = clamp(t, n.start, n.end);
  syncTarget(writeInput);
  if (audition) { stopAudition(); toggleAudition(); }
  drawWave();
}

/** Step the current target: 1 ms, 10 ms with Shift, a single sample with Ctrl. */
function nudge(dir, ev) {
  const n = selNode();
  const a = readyAsset(n);
  if (!a) return;
  const step = ev.ctrlKey || ev.metaKey ? 1 / a.buffer.sampleRate : ev.shiftKey ? 0.01 : 0.001;
  if (wave.target === 'cursor') {
    if (wave.cursor != null) setCursor(wave.cursor + dir * step, true);
  } else {
    moveBoundary(n, wave.target, n[wave.target] + dir * step, linked(n, wave.target), true);
  }
  reveal(targetTime(n));
}

/** Scroll the view so that t is visible. */
function reveal(t) {
  const a = readyAsset(selNode());
  if (!a || t == null || (t >= wave.t0 && t <= wave.t1)) return;
  const span = wave.t1 - wave.t0;
  wave.t0 = clamp(t - span / 2, 0, a.buffer.duration - span);
  wave.t1 = wave.t0 + span;
  drawWave();
}

function zoomWave(factor, anchor) {
  const a = readyAsset(selNode());
  const old = wave.t1 - wave.t0;
  if (!a || !(old > 0)) return;
  const dur = a.buffer.duration;
  const span = clamp(old * factor, Math.min(0.004, dur), dur);
  anchor = clamp(anchor ?? (wave.t0 + wave.t1) / 2, wave.t0, wave.t1);
  wave.t0 = clamp(anchor - ((anchor - wave.t0) * span) / old, 0, dur - span);
  wave.t1 = wave.t0 + span;
  drawWave();
}

function panWave(dt) {
  const a = readyAsset(selNode());
  if (!a) return;
  const span = wave.t1 - wave.t0;
  wave.t0 = clamp(wave.t0 + dt, 0, a.buffer.duration - span);
  wave.t1 = wave.t0 + span;
  drawWave();
}

function niceStep(raw) {
  const steps = [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  return steps.find((s) => s >= raw) ?? 600;
}

function drawWave() {
  const n = selNode();
  if (n?.type !== 'audio') return;
  const wrap = $('#w-wrap');
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) return;
  const g = sizeCanvas($('#w-canvas'), W, H);
  const a = readyAsset(n);
  if (!a || !(wave.t1 > wave.t0)) return;

  const { t0, t1 } = wave, span = t1 - t0;
  const xOf = (t) => ((t - t0) / span) * W;
  const visible = (t) => t >= t0 && t <= t1;
  const xs = clamp(xOf(n.start), 0, W), xe = clamp(xOf(n.end), 0, W);

  // the piece itself sits on a lighter band; the rest of the file is dimmed
  g.fillStyle = '#16191d';
  g.fillRect(xs, RULER, xe - xs, H - RULER);
  g.fillStyle = css('--panel2');
  g.fillRect(0, 0, W, RULER);

  // ruler
  const step = niceStep((span / W) * 90);
  const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : step >= 0.001 ? 3 : 4;
  g.font = `11px ${css('--mono')}`;
  g.textBaseline = 'middle';
  for (let i = Math.ceil(t0 / step); i * step <= t1; i++) {
    const x = Math.round(xOf(i * step));
    g.fillStyle = css('--line');
    g.fillRect(x, 0, 1, H);
    g.fillStyle = css('--dim');
    g.fillText(fmt(i * step, digits), x + 4, RULER / 2);
  }
  g.fillStyle = css('--line');
  g.fillRect(0, RULER, W, 1);

  // one lane per channel
  const lanes = a.buffer.numberOfChannels, laneTop = RULER + 2, laneH = (H - RULER - 4) / lanes;
  const names = channelNames(lanes);
  const gains = channelGains(n, lanes); // a muted channel is drawn silent
  for (let c = 0; c < lanes; c++) {
    const y = laneTop + c * laneH;
    paintWave(g, a, t0, t1, 0, y, W, laneH, css('--audio'), [n.start, n.end], '#2b4257', c, gains[c]);
    if (c) { g.fillStyle = css('--line'); g.fillRect(0, Math.round(y), W, 1); }
  }

  g.fillStyle = 'rgba(0, 0, 0, 0.45)'; // shade what lies outside the piece
  g.fillRect(0, RULER + 1, xs, H - RULER - 1);
  g.fillRect(xe, RULER + 1, W - xe, H - RULER - 1);

  // cut points of other nodes made from the same file: dashed line + marker at the bottom
  for (const c of otherCuts(n)) {
    if (!visible(c) || c === n.start || c === n.end) continue;
    const x = Math.round(xOf(c)) + 0.5;
    g.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    g.lineWidth = 1;
    g.setLineDash([3, 4]);
    g.beginPath(); g.moveTo(x, RULER + 1); g.lineTo(x, H); g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#d0d0d0';
    g.beginPath(); g.moveTo(x - 7, H); g.lineTo(x + 7, H); g.lineTo(x, H - MARKER + 2); g.fill();
  }

  g.fillStyle = 'rgba(255, 255, 255, 0.6)';
  for (let c = 0; c < lanes; c++) if (names[c]) g.fillText(names[c], 14, laneTop + c * laneH + 10);

  // start / end handles of this piece
  for (const which of ['start', 'end']) {
    if (!visible(n[which])) continue;
    const x = Math.round(xOf(n[which]));
    const dir = which === 'start' ? 1 : -1;
    g.fillStyle = wave.target === which ? '#fff' : css('--script');
    g.fillRect(x - 1, RULER + 1, 2, H - RULER - 1);
    g.fillRect(dir > 0 ? x : x - 9, RULER + 1, 9, 3);
    g.fillRect(dir > 0 ? x : x - 9, H - 3, 9, 3);
    g.fillRect(dir > 0 ? x : x - 7, (H + RULER) / 2 - 10, 7, 20); // grip
  }

  // playheads
  const now = audioCtx ? engine.now() : 0;
  const heads = [];
  for (const v of engine.voices()) if (v.node === n.id && v.t0 <= now && now < v.t1) heads.push(v.offset + now - v.t0);
  if (audition) heads.push(audition.offset + Math.max(0, audioCtx.currentTime - audition.t0));
  g.fillStyle = '#fff';
  for (const t of heads) {
    if (!visible(t)) continue;
    const x = Math.round(xOf(t));
    g.fillRect(x, 0, 1, H);
    g.beginPath(); // marker in the ruler
    g.moveTo(x - 5, 0); g.lineTo(x + 6, 0); g.lineTo(x + 0.5, 9);
    g.fill();
  }

  // split cursor
  if (wave.cursor != null && visible(wave.cursor)) {
    const x = Math.round(xOf(wave.cursor));
    g.fillStyle = css('--counter');
    g.fillRect(x - 1, RULER, 2, H - RULER);
    const label = fmt(wave.cursor);
    const tw = g.measureText(label).width + 8;
    const lx = x + 3 + tw > W ? x - 3 - tw : x + 3;
    g.fillRect(lx, RULER + 4, tw, 16);
    g.fillStyle = '#000';
    g.fillText(label, lx + 4, RULER + 12.5);
  }
}

{
  const wrap = $('#w-wrap');
  const input = $('#w-cursor');
  const timeAt = (ev) => {
    const r = wrap.getBoundingClientRect();
    return wave.t0 + clamp((ev.clientX - r.left) / r.width, 0, 1) * (wave.t1 - wave.t0);
  };
  const inRuler = (ev) => ev.clientY - wrap.getBoundingClientRect().top < RULER;
  /** What is under the pointer: a handle ('start' | 'end'), the 'cursor', or nothing. */
  const hitTest = (ev) => {
    const n = selNode();
    if (!readyAsset(n) || !(wave.t1 > wave.t0)) return null;
    const r = wrap.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const xOf = (t) => ((t - wave.t0) / (wave.t1 - wave.t0)) * r.width;
    const ds = Math.abs(x - xOf(n.start)), de = Math.abs(x - xOf(n.end));
    if (Math.min(ds, de) <= 8) return ds <= de ? 'start' : 'end';
    if (wave.cursor != null && Math.abs(x - xOf(wave.cursor)) <= 5) return 'cursor';
    return null;
  };
  /** The other-node cut marker (bottom strip) under the pointer, if any. */
  const markerAt = (ev) => {
    const n = selNode();
    const r = wrap.getBoundingClientRect();
    if (!readyAsset(n) || !(wave.t1 > wave.t0) || ev.clientY < r.bottom - MARKER - 2) return null;
    const x = ev.clientX - r.left;
    let best = null, bestD = 9;
    for (const c of otherCuts(n)) {
      if (c === n.start || c === n.end) continue;
      const d = Math.abs(x - ((c - wave.t0) / (wave.t1 - wave.t0)) * r.width);
      if (d < bestD) { best = c; bestD = d; }
    }
    return best;
  };
  /** Jump the current target (the handle or cursor touched last) onto a marker. */
  const jumpTo = (n, c) => {
    if (wave.target === 'cursor') {
      if (c > n.start && c < n.end) setCursor(c, true);
      return;
    }
    const links = linked(n, wave.target);
    const [lo, hi] = boundaryLimits(n, wave.target, links);
    if (c >= lo && c <= hi) { moveBoundary(n, wave.target, c, links, true); tightenWave(); }
  };
  /** While dragging near the left/right edge, scroll so a boundary can be pulled further out. */
  const edgeScroll = (ev) => {
    const r = wrap.getBoundingClientRect();
    const span = wave.t1 - wave.t0;
    if (ev.clientX < r.left + 24) panWave(-span * 0.02);
    else if (ev.clientX > r.right - 24) panWave(span * 0.02);
  };
  let dragging = false;
  wrap.addEventListener('pointermove', (e) => {
    if (dragging) return;
    const hit = inRuler(e) ? 'ruler' : markerAt(e) != null ? 'marker' : hitTest(e);
    wrap.style.cursor = hit === 'ruler' || hit === 'marker' ? 'pointer' : hit ? 'ew-resize' : '';
  });

  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    input.blur();
    const n = selNode();
    if (!readyAsset(n) || !(wave.t1 > wave.t0)) return;
    if (inRuler(e)) return seekNode(n, timeAt(e)); // the ruler moves playback
    const marker = markerAt(e);
    if (marker != null) return jumpTo(n, marker);

    const hit = hitTest(e);
    let move;
    if (hit === 'start' || hit === 'end') {
      // Both halves of a split share the cut and move together; Alt moves this piece alone.
      const links = e.altKey ? [] : linked(n, hit);
      wave.target = hit;
      syncTarget(true);
      drawWave();
      move = (ev) => {
        edgeScroll(ev);
        moveBoundary(n, hit, timeAt(ev), links, true);
      };
    } else {
      const t = timeAt(e);
      if (hit !== 'cursor' && (t < n.start || t > n.end)) return; // outside the piece
      move = (ev) => setCursor(timeAt(ev), true);
      move(e);
    }
    dragging = true;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', () => {
      window.removeEventListener('pointermove', move);
      dragging = false;
      if (hit === 'start' || hit === 'end') tightenWave();
    }, { once: true });
  });

  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const span = wave.t1 - wave.t0;
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) panWave(((e.deltaX || e.deltaY) / wrap.clientWidth) * span);
    else zoomWave(Math.exp(e.deltaY * 0.002), timeAt(e));
  }, { passive: false });
  new ResizeObserver(() => drawWave()).observe(wrap);

  const anchor = () => {
    const n = selNode();
    const t = n?.type === 'audio' ? targetTime(n) : null;
    return t != null && t >= wave.t0 && t <= wave.t1 ? t : undefined;
  };
  $('#w-zin').addEventListener('click', () => zoomWave(0.5, anchor()));
  $('#w-zout').addEventListener('click', () => zoomWave(2, anchor()));
  $('#w-fit').addEventListener('click', () => { fitWave(); drawWave(); });
  $('#w-prev').addEventListener('click', (e) => nudge(-1, e));
  $('#w-next').addEventListener('click', (e) => nudge(1, e));

  // The time box edits the current target. The cursor follows as you type;
  // a start/end boundary moves when the value is confirmed (Enter or leaving the box).
  input.addEventListener('input', () => {
    const n = selNode();
    if (!readyAsset(n) || wave.target !== 'cursor') return;
    const t = parseTime(input.value);
    if (t == null || t <= n.start || t >= n.end) {
      wave.cursor = null;
      syncTarget(false);
      input.classList.toggle('bad', input.value.trim() !== '');
      input.title = `Enter a time between ${fmt(n.start)} and ${fmt(n.end)} (m:ss.mmm or seconds)`;
      return drawWave();
    }
    setCursor(t, false);
    reveal(t);
  });
  input.addEventListener('change', () => {
    const n = selNode();
    if (!readyAsset(n) || wave.target === 'cursor') return;
    const links = linked(n, wave.target);
    const [lo, hi] = boundaryLimits(n, wave.target, links);
    const t = parseTime(input.value);
    if (t == null || t < lo - 1e-9 || t > hi + 1e-9) {
      input.classList.add('bad');
      input.title = `Enter a time between ${fmt(lo)} and ${fmt(hi)} (m:ss.mmm or seconds)`;
      return;
    }
    moveBoundary(n, wave.target, t, links, true);
    tightenWave();
    reveal(n[wave.target]);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });

  $('#w-split').addEventListener('click', () => {
    const n = selNode();
    if (n?.type === 'audio' && wave.cursor != null) { stopAudition(); splitNode(n, wave.cursor); }
  });
  $('#w-audition').addEventListener('click', () => toggleAudition());
  $('#w-seek').addEventListener('click', () => {
    const n = selNode();
    if (readyAsset(n)) seekNode(n, wave.cursor ?? n.start);
  });
}

// --- mixer: master strip plus one strip per selected audio node
// Node settings (channel volumes, mutes and pans, couplings, mute, solo) live on the nodes
// and so are saved and undoable; the master strip belongs to this browser, not to the project.
const MASTER_KEY = 'soundloop.mixer';
const MIX_KEYS = ['volume', 'chMute', 'unlink', 'pan', 'mute', 'solo', 'leak']; // leak: only in files of an earlier version

/** Copy the mixer settings of `raw` onto `o`, keeping only valid, non-default values. */
function cleanMix(o, raw, { solo = true } = {}) {
  const indices = (v) => [...new Set((Array.isArray(v) ? v : []).filter((i) => Number.isInteger(i) && i >= 0 && i < 64))].sort((x, y) => x - y);
  for (const key of MIX_KEYS) delete o[key];
  if (Array.isArray(raw?.volume) && raw.volume.length) {
    const v = channelVolumes(raw, raw.volume.length).map((x) => Math.round(x * 1e5) / 1e5);
    if (v.some((x) => x !== v[0])) o.volume = v;
    else if (v[0] !== 1) o.volume = v[0];
  } else if (raw?.volume != null && volumeOf(raw) !== 1) o.volume = Math.round(volumeOf(raw) * 1e5) / 1e5;
  for (const key of ['chMute', 'unlink']) if (indices(raw?.[key]).length) o[key] = indices(raw[key]);
  // pan: one entry per channel, null where the channel sits in its usual place
  // (the single pan value of an earlier version has no per-channel meaning and is dropped)
  if (Array.isArray(raw?.pan) && raw.pan.some(Number.isFinite)) {
    o.pan = raw.pan.slice(0, 64).map((p) => (Number.isFinite(p) ? Math.round(Math.min(1, Math.max(-1, p)) * 100) / 100 : null));
  }
  if (raw?.mute === true) o.mute = true;
  if (solo && raw?.solo === true) o.solo = true;
  return o;
}
/** Flip one index in a list of indices kept on `o[key]`. */
function toggleIndex(o, key, index) {
  const set = new Set(Array.isArray(o[key]) ? o[key] : []);
  if (!set.delete(index)) set.add(index);
  if (set.size) o[key] = [...set].sort((x, y) => x - y); else delete o[key];
}

const masterMix = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(MASTER_KEY) ?? 'null');
    if (saved && typeof saved === 'object') return cleanMix({}, saved, { solo: false });
    const pct = Number(localStorage.getItem('soundloop.master')); // setting of earlier versions, in percent
    if (pct > 0 && pct < 100) return { volume: pct / 100 };
  } catch { /* defaults */ }
  return {};
})();
engine.setMaster(masterMix);

/** How many channels a node's audio has (two is assumed until its file is decoded). */
const channelsOf = (n) => assets.get(n.asset)?.chans?.length ?? 2;
/** What each channel of a node is multiplied by: its volume, or 0 when muted. */
const nodeGains = (n) => channelGains(n, channelsOf(n));

/** Is this audio node heard, given mutes and solos? (Same rule as the engine.) */
const anySolo = () => graph.nodes.some((n) => n.type === 'audio' && n.solo);
const isAudible = (n, solo = anySolo()) => !n.mute && (!!n.solo || !solo);

/** Show mute / solo on the node boxes and hand the mix to the engine. */
function paintMix() {
  const solo = anySolo();
  for (const n of graph.nodes) {
    const el = n.type === 'audio' ? nodeEls.get(n.id) : null;
    if (!el) continue;
    el.classList.toggle('silenced', !isAudible(n, solo));
    const flag = el.querySelector('.mixflag');
    flag.textContent = n.mute ? 'M' : n.solo ? 'S' : '';
    flag.className = `mixflag ${n.mute ? 'm' : n.solo ? 's' : ''}`;
    flag.title = n.mute ? 'Muted' : n.solo ? 'Soloed' : '';
  }
  engine.refreshMix();
}

/** A change to what a node's channels sound like: redraw its waveforms too. */
function nodeMixChanged(n, channels = false) {
  if (channels) {
    refreshAudioNode(n);
    if (selNode() === n) drawWave();
  }
  paintMix();
  mixer.render();
  scheduleSave();
  kick();
}

/** M and S buttons: toggle this node, clear the flag everywhere, or leave it on this node only. */
function flagNode(n, key, mode) {
  const was = !!n[key];
  if (mode !== 'toggle') for (const o of graph.nodes) delete o[key];
  if (mode === 'only' || (mode === 'toggle' && !was)) n[key] = true;
  else delete n[key];
  nodeMixChanged(n);
}

function masterChanged() {
  engine.setMaster(masterMix);
  localStorage.setItem(MASTER_KEY, JSON.stringify(masterMix));
  mixer.render();
  kick();
}

/** The part of a strip descriptor that reads and writes mixer settings kept on `o`. */
function stripControls(o, count, changed) {
  const defaults = channelLayout(count).map((d) => d.pan);
  return {
    state: () => ({
      gains: channelVolumes(o, count),
      chMute: Array.from({ length: count }, (_, c) => channelMuted(o, c)),
      links: channelLinks(o, count),
      pans: channelPans(o, count), panDefaults: defaults,
      mute: !!o.mute, solo: !!o.solo,
    }),
    set(patch) {
      const next = { ...o };
      if (patch.gains) next.volume = patch.gains;
      if (patch.pans) next.pan = patch.pans.map((p, c) => (p === defaults[c] ? null : p)); // only what was moved is stored
      cleanMix(o, next);
      changed(!!patch.gains);
    },
    toggleChannelMute(c) { toggleIndex(o, 'chMute', c); changed(true); },
    toggleLink(i) { toggleIndex(o, 'unlink', i); changed(false); },
  };
}

const mixer = createMixer({
  root: $('#mixer'),
  getLevels: (id) => (audioCtx ? engine.levels(id) : null),
  getStrips() {
    const solo = anySolo();
    const master = stripControls(masterMix, 2, masterChanged);
    const list = [{
      id: 'master', name: 'MASTER', title: 'Everything you hear passes through this strip', master: true, channels: ['L', 'R'],
      ...master,
      state: () => ({ ...master.state(), solo: false, silenced: !!masterMix.mute }),
      flag() { if (masterMix.mute) delete masterMix.mute; else masterMix.mute = true; masterChanged(); },
    }];
    for (const n of graph.nodes) {
      if (n.type !== 'audio' || !multi.has(n.id)) continue;
      const count = channelsOf(n);
      const controls = stripControls(n, count, (channels) => nodeMixChanged(n, channels));
      list.push({
        id: n.id, name: nodeName(n), title: n.end == null ? n.asset : `${n.asset}  ${fmt(n.start)} – ${fmt(n.end)}`,
        channels: count === 1 ? ['M'] : channelNames(count),
        ...controls,
        state: () => ({ ...controls.state(), silenced: !isAudible(n, solo) }),
        flag: (key, mode) => flagNode(n, key, mode),
      });
    }
    return list;
  },
});

// --- baking: write a node's piece out as its own audio file
// A baked node is linked to its file (graph.baked). When the node later changes
// (resized, volume), the file is out of date and gets re-baked in the background.
const bakeJobs = new Map(); // node id -> 'baking' | { error, sig }

/** Everything the baked file depends on; a different signature means the file is stale. */
function bakeSig(n) {
  return [n.asset, n.start, n.end, nodeGains(n).join(','), strokesHash(n.strokes)].join('|');
}

function bakeFileName(n) {
  const base = n.asset.split('/').pop().replace(/\.[^.]+$/, '').replace(/[\\/\0]/g, '_');
  return `${base}.${n.id}.wav`;
}

/** The audio of a node's piece, one Float32Array per channel, before volume is applied. */
async function renderPiece(n) {
  const a = readyAsset(n);
  const sr = a.buffer.sampleRate;
  if (n.strokes?.length) return { sampleRate: sr, channels: (await ensureProcessed(n)).channels };
  const from = Math.round(n.start * sr), to = Math.round(n.end * sr);
  return { sampleRate: sr, channels: a.chans.map((d) => d.subarray(from, to)) };
}

/** 16-bit PCM WAV. */
function encodeWav(channels, sampleRate, gains = []) {
  const count = channels.length, frames = channels[0]?.length ?? 0;
  const bytes = frames * count * 2;
  const view = new DataView(new ArrayBuffer(44 + bytes));
  const text = (at, str) => { for (let i = 0; i < str.length; i++) view.setUint8(at + i, str.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, count, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * count * 2, true);
  view.setUint16(32, count * 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, bytes, true);
  const out = new Int16Array(view.buffer, 44, frames * count);
  for (let c = 0; c < count; c++) {
    const d = channels[c], gain = gains[c] ?? 1;
    for (let i = 0, o = c; i < frames; i++, o += count) {
      const v = d[i] * gain;
      out[o] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
    }
  }
  return view.buffer;
}

async function bakeNode(id) {
  const n = nodeById(id);
  if (!readyAsset(n) || bakeJobs.get(id) === 'baking') return;
  const sig = bakeSig(n);
  bakeJobs.set(id, 'baking');
  kick();
  try {
    const piece = await renderPiece(n);
    const name = bakeFileName(n);
    const res = await fetch('/api/generated/' + encodeURIComponent(name), {
      method: 'PUT',
      headers: { 'content-type': 'audio/wav' },
      body: encodeWav(piece.channels, piece.sampleRate, nodeGains(n)),
    });
    if (!res.ok) throw new Error(generatedError(res.status, await res.text()));
    bakeJobs.delete(id);
    if (nodeById(id)) {
      graph.baked[id] = { file: `${generatedDir}/${name}`, sig };
      scheduleSave();
    }
  } catch (e) {
    bakeJobs.set(id, { error: e?.message || String(e), sig });
  }
  kick();
}

/** 'none' | 'baking' | 'fresh' | 'stale' | 'error' */
function bakeStatus(n) {
  const job = bakeJobs.get(n.id);
  if (job === 'baking') return 'baking';
  if (job?.error && job.sig === bakeSig(n)) return 'error';
  const b = graph.baked[n.id];
  return !b ? 'none' : b.sig === bakeSig(n) ? 'fresh' : 'stale';
}

// Lazy re-bake: a little after the last change, refresh the files of baked nodes that changed.
let syncTimer = null;
let syncing = false;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncBakes, 1500);
}
async function syncBakes() {
  if (syncing) return scheduleSync();
  syncing = true;
  try {
    for (const { id } of [...graph.nodes]) {
      const n = nodeById(id);
      if (n?.type !== 'audio' || !readyAsset(n)) continue;
      const edited = n.strokes?.length > 0;
      if (edited) await ensureProcessed(n).catch(() => {});
      const status = bakeStatus(n);
      // spectrum-edited nodes always have a baked file; others only once they were baked by hand
      // (a bake that failed is tried again with the next change)
      if (status === 'stale' || status === 'error' || (status === 'none' && edited)) await bakeNode(id);
    }
  } finally { syncing = false; }
}

$('#w-bake').addEventListener('click', async () => {
  // bake every selected audio node, not just the one shown
  const ids = graph.nodes.filter((n) => n.type === 'audio' && multi.has(n.id)).map((n) => n.id);
  for (const id of ids) await bakeNode(id);
});

function syncBakeLabel() {
  const n = selNode();
  const el = $('#w-baked');
  if (n?.type !== 'audio') return;
  const status = bakeStatus(n);
  const file = graph.baked[n.id]?.file;
  // kept short so the toolbar stays on one line; the tooltip has the details
  const text = { none: '', baking: 'baking…', fresh: 'baked ✓', stale: 'rebaking…', error: 'bake failed' }[status];
  const tip = { none: '', baking: '', fresh: `Baked to ${file}`, stale: `${file} is out of date and is being rewritten`, error: `Bake failed: ${bakeJobs.get(n.id)?.error}` }[status];
  if (el.textContent !== text) el.textContent = text;
  if (el.title !== tip) el.title = tip;
  el.className = status === 'error' ? 'bad' : 'dim';
}

// --- spectrum editing
// A node edited in the spectrum editor carries brush strokes (n.strokes). Its sound is the
// original piece with those strokes applied; that render is cached here and redone when
// the node's range or strokes change.
const processed = new Map(); // node id -> { sig, promise, channels, buffer }
const procSig = (n) => [n.asset, n.start, n.end, strokesHash(n.strokes)].join('|');
const metaText = (n) => `${fmt(n.start)} – ${fmt(n.end)}${n.strokes?.length ? '  ✎' : ''}`;

function ensureProcessed(n) {
  const a = readyAsset(n);
  if (!a || !n.strokes?.length) return Promise.resolve(null);
  const sig = procSig(n);
  let p = processed.get(n.id);
  if (p?.sig === sig) return p.promise;
  p = { sig, channels: null, buffer: null };
  p.promise = (async () => {
    const sr = a.buffer.sampleRate;
    const channels = await applyMask({ chans: a.chans, sampleRate: sr, start: n.start, end: n.end, strokes: n.strokes });
    const buffer = ctx().createBuffer(channels.length, Math.max(1, channels[0].length), sr);
    channels.forEach((d, c) => buffer.copyToChannel(d, c));
    p.channels = channels;
    p.buffer = buffer;
    return p;
  })();
  processed.set(n.id, p);
  return p.promise;
}

/**
 * What a node plays: { buffer, base }, where base is the file time of the buffer's first sample.
 * An edited node plays its rendered piece; while that render is missing or out of date
 * (it is redone lazily after a resize) the original audio is used instead.
 */
function pieceBuffer(node) {
  const p = processed.get(node.id);
  if (node.strokes?.length && p?.buffer && p.sig === procSig(node)) return { buffer: p.buffer, base: node.start };
  const buffer = assets.get(node.asset)?.buffer;
  return buffer ? { buffer, base: 0 } : null;
}

const spectrum = createSpectrumEditor({ getCtx: ctx });

$('#w-spectrum').addEventListener('click', async () => {
  const n = selNode();
  const a = readyAsset(n);
  if (!a || spectrum.isOpen) return;
  stopAudition();
  const id = n.id;
  const strokes = await spectrum.open({
    name: nodeName(n), chans: a.chans, sampleRate: a.buffer.sampleRate,
    start: n.start, end: n.end, strokes: n.strokes ?? [],
    getOutput: () => engine.previewInput(id, a.chans.length), // the node's own channel volumes and pans
  });
  const node = nodeById(id);
  if (!strokes || !node) return;
  node.strokes = strokes;
  if (!strokes.length) delete node.mask;
  refreshAudioNode(node);
  scheduleSave();          // writes the mask file
  await bakeNode(id);      // and the edited audio next to it
});

// --- audition: listen to the selected piece without touching graph playback state
function stopAudition() {
  if (!audition) return;
  audition.src.onended = null;
  try { audition.src.stop(); } catch { /* already ended */ }
  audition = null;
  syncAudition();
}
function syncAudition() {
  const b = $('#w-audition');
  b.textContent = audition ? '■ Stop' : '▶ Listen';
  b.classList.toggle('on', !!audition);
}
function toggleAudition() {
  if (audition) return stopAudition();
  const n = selNode();
  const a = n?.type === 'audio' ? assets.get(n.asset) : null;
  if (a?.state !== 'ready' || n.end == null) return;
  const c = ctx();
  c.resume();
  const from = wave.cursor != null && wave.cursor < n.end ? wave.cursor : n.start;
  if (!(n.end - from > 0)) return;
  const piece = pieceBuffer(n);
  const src = c.createBufferSource();
  src.buffer = piece.buffer;
  // through a strip with the node's channel volumes and pans (but not its mute or solo), then the master
  src.connect(engine.previewInput(n.id, piece.buffer.numberOfChannels));
  const mine = (audition = { src, t0: c.currentTime + 0.02, offset: from });
  src.start(mine.t0, from - piece.base, n.end - from);
  src.onended = () => { if (audition === mine) { audition = null; syncAudition(); kick(); } };
  syncAudition();
  kick();
}

// --- script editor
{
  const code = $('#s-code');
  code.addEventListener('input', () => {
    const n = selNode();
    if (!isScripted(n)) return;
    n[n.mode === 'class' ? 'cls' : 'fn'] = code.value;
    engine.clearError(n.id);
    scheduleSave();
    kick();
  });
  code.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey) return;
    e.preventDefault();
    code.setRangeText('  ', code.selectionStart, code.selectionEnd, 'end');
    code.dispatchEvent(new Event('input'));
  });
  $('#d-script .seg').addEventListener('click', (e) => {
    const n = selNode();
    const mode = e.target.closest('button')?.dataset.mode;
    if (!isScripted(n) || !mode || mode === n.mode) return;
    n.mode = mode;
    engine.clearError(n.id);
    commit();
    renderDetail();
  });
}

// ---------------------------------------------------------------- live state (playing, counters, errors)
function updateLive() {
  const now = audioCtx ? engine.now() : 0;
  const voices = engine.voices();
  const flashes = audioCtx ? engine.flashes() : [];
  let layoutChanged = false;

  for (const n of graph.nodes) {
    const el = nodeEls.get(n.id);
    if (!el) continue;
    const info = engine.info(n);
    let playing = false;

    if (holdsFronts(n)) {
      let cur = null, count = 0;
      for (const v of voices) {
        if (v.node !== n.id || v.t0 > now || now >= v.t1) continue;
        count++;
        if (!cur || v.t0 > cur.t0) cur = v;
      }
      playing = !!cur;
      if (cur) {
        const frac = cur.silent ? (now - cur.t0) / (cur.t1 - cur.t0) : (cur.offset + now - cur.t0 - n.start) / (n.end - n.start);
        el.querySelector('.progress').style.width = `${clamp(frac, 0, 1) * 100}%`;
      }
      const stop = el.querySelector('.stop');
      stop.hidden = !count;
      stop.textContent = count > 1 ? `■ ${count}` : '■';
      stop.title = count > 1 ? `Remove the ${count} playing fronts on this node` : 'Remove the playing front on this node';
    } else {
      const f = flashes.findLast((x) => x.node === n.id && x.time <= now && now < x.time + 0.3);
      playing = !!f;
      for (const p of el.querySelectorAll('.port.out')) p.classList.toggle('hot', !!f && p.dataset.port === f.port);
      if (n.type === 'counter') el.querySelector('.left').textContent = `${Math.max(0, n.count - info.used)} left`;
    }
    el.classList.toggle('playing', playing);

    const fixed = staticError(n);
    const err = fixed ?? (info.error ? `${info.error}${info.errors > 1 ? ` (×${info.errors})` : ''}` : null);
    const line = el.querySelector('.errline');
    if (line.hidden !== !err) { line.hidden = !err; layoutChanged = true; }
    if (err && line.textContent !== `⚠ ${err}`) { line.textContent = `⚠ ${err}`; line.title = err; }
    el.classList.toggle('error', !!err);
  }
  if (layoutChanged) renderEdges();

  syncBakeLabel();

  const s = engine.stats();
  const status = $('#status');
  const fronts = `${s.fronts} front${s.fronts === 1 ? '' : 's'}`;
  status.textContent = s.paused ? `Paused · ${fronts}`
    : s.active ? `Playing · ${fronts}`
      : s.initialized ? 'Finished · state kept until Reset' : 'Idle';
  status.classList.toggle('on', s.active && !s.paused);
  const pause = $('#pause');
  pause.disabled = !s.active;
  pause.textContent = s.paused ? '▶ Resume' : '⏸ Pause';
  pause.classList.toggle('armed', s.paused);
  $('#app').classList.toggle('paused', s.paused);
  const warning = s.warning || (serverOutdated ? 'Restart soundloop: the running server is older than this page, so baked audio and spectrum edits cannot be saved' : null);
  $('#warning').textContent = warning ? `⚠ ${warning}` : '';
  $('#reset').classList.toggle('armed', s.initialized);
  $('#undo').disabled = !history.undo.length;
  $('#redo').disabled = !history.redo.length;

  const n = selNode();
  if (isScripted(n)) {
    const info = engine.info(n);
    const err = staticError(n) ?? info.error;
    const el = $('#s-status');
    el.className = err ? 'bad' : info.stale ? 'warn' : '';
    el.textContent = err ? `⚠ ${err}`
      : info.stale ? 'Edited after it was initialised — press Reset to rebuild it'
        : n.mode === 'class' ? (info.built ? '✓ initialised' : '✓ compiles · will be constructed on first play') : '✓ compiles';
    el.title = err ?? '';
  }
}

let rafPending = false;
function kick() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    updateLive();
    if (selNode()?.type === 'audio') drawWave();
    const running = !engine.stats().paused && (engine.active() || (audioCtx && engine.flashes().length));
    const metering = mixer.draw(); // meters keep falling for a moment after the sound stops
    if (running || audition || metering) kick();
  });
}

// ---------------------------------------------------------------- boot
async function boot() {
  applyView();
  try {
    const info = await (await fetch('/api/info')).json();
    $('#dir').textContent = info.dir;
    document.title = `soundloop — ${info.dir.split(/[\\/]/).pop()}`;
    for (const a of info.assets) assets.set(a.path, { ...a, state: 'idle' });
    if (info.generatedDir) generatedDir = info.generatedDir;
    else serverOutdated = true;
  } catch (e) {
    $('#dir').textContent = `Could not reach the soundloop server: ${e.message}`;
  }
  renderAssets();
  try {
    graph = sanitize(await (await fetch('/api/project')).json());
    await loadMasks();
  } catch { /* start with an empty graph */ }
  applyView();
  history.last = snapshot();
  renderNodes();
  renderEdges();
  renderDetail();
  for (const path of new Set(graph.nodes.filter((n) => n.type === 'audio').map((n) => n.asset))) loadAsset(path);
}
boot();
