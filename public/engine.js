// Playback engine: walks the graph and schedules audio on the Web Audio clock.
// No DOM access here; the UI polls voices()/flashes()/info() to draw state.
//
// A "front" is one voice: a piece of audio that is playing (or about to). When it
// ends, playback continues along the outgoing lines, possibly as several fronts.

export const MAX_VOICES = 48;
const MAX_HOPS = 64;      // consecutive zero-length steps before a path is cut (loop with no audio)
const MAX_EVENTS = 4096;  // pending "fronts" cap, protects against exponential fan-out
const MIN_DURATION = 0.0005;

// --- mixer settings ------------------------------------------------------------
// They live on plain objects (a node, or the master strip):
//   volume   one gain factor for all channels, or an array with one per channel (1 = unchanged)
//   chMute   indices of muted channels
//   unlink   indices i of opened couplings between channel i and i + 1 (all coupled by default)
//   pan      where each channel sits between the speakers: an array with one entry per channel,
//            -1 = hard left, 0 = centre, 1 = hard right; a missing entry means the channel's
//            usual place (left channel left, right channel right, centre in the middle, …)
//   mute / solo  booleans
const clampVol = (x) => (Number.isFinite(x) ? Math.min(4, Math.max(0, x)) : 1);
const indexList = (v) => (Array.isArray(v) ? v : []);

/** Volume of each channel as a gain factor, ignoring mutes. */
export function channelVolumes(o, count) {
  const v = o?.volume;
  return Array.from({ length: count }, (_, c) => clampVol(Array.isArray(v) ? v[Math.min(c, v.length - 1)] : v));
}
export const channelMuted = (o, c) => indexList(o?.chMute).includes(c);
/** What each channel is multiplied by: its volume, or 0 when it is muted. */
export const channelGains = (o, count) => channelVolumes(o, count).map((v, c) => (channelMuted(o, c) ? 0 : v));
/** Which neighbouring channels have coupled faders: entry i is the pair (i, i + 1). */
export const channelLinks = (o, count) => Array.from({ length: Math.max(0, count - 1) }, (_, i) => !indexList(o?.unlink).includes(i));
/** One number for "how loud is this node" (its loudest channel), for thumbnails and the like. */
export const volumeOf = (o) => Math.max(0, ...channelVolumes(o, Array.isArray(o?.volume) ? Math.max(1, o.volume.length) : 1));
/**
 * The usual place and level of each channel of a file with this many channels, so that with
 * every pan knob untouched the result is the standard stereo mix-down: left and right at full
 * level on their own sides, centre in the middle, surrounds at -3 dB on their sides, LFE left
 * out, and a mono file at full level on both speakers.
 */
export function channelLayout(count) {
  const h = Math.SQRT1_2;
  const L = { pan: -1, level: 1 }, R = { pan: 1, level: 1 }, C = { pan: 0, level: 1 };
  const Ls = { pan: -1, level: h }, Rs = { pan: 1, level: h }, LFE = { pan: 0, level: 0 };
  switch (count) {
    case 1: return [{ pan: 0, level: Math.SQRT2 }];
    case 2: return [L, R];
    case 3: return [L, R, C];
    case 4: return [{ pan: -1, level: 0.5 }, { pan: 1, level: 0.5 }, { pan: -1, level: 0.5 }, { pan: 1, level: 0.5 }];
    case 5: return [L, R, C, Ls, Rs];
    case 6: return [L, R, C, LFE, Ls, Rs];
    case 8: return [L, R, C, LFE, Ls, Rs, Ls, Rs];
    default: { // unknown layout: odd channels left, even channels right
      const level = 1 / Math.sqrt(Math.ceil(count / 2));
      return Array.from({ length: count }, (_, c) => ({ pan: c % 2 ? 1 : -1, level }));
    }
  }
}

/** Pan position of each channel: what is set on `o.pan`, otherwise the channel's usual place. */
export function channelPans(o, count) {
  const v = Array.isArray(o?.pan) ? o.pan : [];
  return channelLayout(count).map((d, c) => (Number.isFinite(v[c]) ? Math.min(1, Math.max(-1, v[c])) : d.pan));
}

/**
 * Equal-power pan law, the usual one in DAWs: [left gain, right gain] = [cos, sin] of the pan
 * angle. A channel in the centre is 3 dB down on both speakers, so it sounds as loud there as
 * it does at full level on one side.
 */
export function panLaw(pan) {
  const a = ((pan + 1) * Math.PI) / 4;
  const tidy = (x) => (Math.abs(x) < 1e-12 ? 0 : x);
  return [tidy(Math.cos(a)), tidy(Math.sin(a))];
}

/** How much of each channel goes to the left and to the right speaker: [[toLeft, toRight], …]. */
export function channelWeights(o, count) {
  const pans = channelPans(o, count);
  return channelLayout(count).map((d, c) => panLaw(pans[c]).map((g) => g * d.level));
}

const errText = (e) => (e instanceof Error ? `${e.name !== 'Error' ? `${e.name}: ` : ''}${e.message}` : String(e));

function show(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (value && typeof value === 'object') return Object.prototype.toString.call(value);
    return String(value);
  } catch { return 'an unprintable value'; }
}

/** Output port ids of a node, in display order. */
export function portsOf(node) {
  switch (node.type) {
    case 'audio': return ['out'];
    case 'counter': return ['first', 'second'];
    case 'prob': return node.branches.map((b) => b.id);
    case 'script': return node.outs.slice();
    case 'wait': case 'waitrand': case 'waitscript': return ['out'];
    default: return [];
  }
}

export function nodeName(node) {
  if (node.type === 'audio') return String(node.asset).split('/').pop();
  return { counter: 'Counter', prob: 'Random', script: 'Script', wait: 'Wait', waitrand: 'Random wait', waitscript: 'Script wait' }[node.type] ?? node.type;
}

/**
 * Turn user code into a callable. Returns { value } or { error }.
 * Accepts a function/class expression or declaration; in function mode a bare
 * function body ("return 0") is accepted too.
 */
/** Nodes whose behaviour is custom JavaScript (a function or a class). */
export const isScripted = (node) => node?.type === 'script' || node?.type === 'waitscript';
/** Nodes that hold playback for a while without sound. */
export const isWait = (node) => node?.type === 'wait' || node?.type === 'waitrand' || node?.type === 'waitscript';

export function compileScript(code, mode) {
  const src = String(code ?? '').replace(/[\s;]+$/, '');
  if (!src.trim()) return { error: 'No code' };
  let first;
  try {
    const value = new Function(`"use strict"; return (\n${src}\n);`)();
    if (typeof value === 'function') return { value };
    first = new Error(mode === 'class' ? 'Code must be a class' : 'Code must be a function');
  } catch (e) { first = e; }
  if (mode !== 'class') {
    try { return { value: new Function('sources', 'destinations', `"use strict";\n${src}`) }; } catch { /* report the first error */ }
  }
  return { error: errText(first) };
}

export function createEngine({ getCtx, getGraph, getBuffer, onChange = () => {} }) {
  let initialized = false;
  let paused = false;
  let pausedAt = 0;          // audio-clock time at which playback was frozen
  let events = [];           // { time, node, from, hops, parent, at } — only lives within one tick
  // A front waiting in a wait node is a voice too, just a silent one ({ silent: true }, no buffer).
  const voices = new Set();  // { node, t0, t1, dur, offset, base, buffer, src, continued, parent }
  const FAILED = Symbol('script could not run'); // its error is already on the node
  let flashes = [];          // { node, port, time } — branch decisions, for the UI
  const rt = new Map();      // node id -> runtime state
  let timer = null;
  let warning = null;

  // --- mixing ---------------------------------------------------------------
  // Every audio node plays through a strip of its own, and the strips meet in the master strip:
  //   source channels -> gate (mute/solo) -> one fader per channel (volume, channel mute)
  //     -> one pan per channel (how much of it goes left and right) -> out
  // Node meters read each channel after its fader; the master meters read what leaves the app.
  const buses = new Map();     // node id -> strip that graph playback goes through
  const previews = new Map();  // node id -> strip for auditioning that node (ignores its mute/solo)
  let masterBus = null;
  let masterMix = {};
  let meterData = null;

  function setParam(param, value, immediate = false) {
    if (immediate || !param.setTargetAtTime) param.value = value;
    else param.setTargetAtTime(value, getCtx().currentTime, 0.008); // a few ms of glide: no zipper noise or clicks
  }

  function makeBus(destination, channels) {
    const ctx = getCtx();
    const input = ctx.createGain();
    input.channelCount = channels;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = channels <= 2 ? 'speakers' : 'discrete';
    const split = ctx.createChannelSplitter(channels);
    input.connect(split);
    const outs = [ctx.createGain(), ctx.createGain()]; // everything bound for the left / right
    const merge = ctx.createChannelMerger(2);
    outs[0].connect(merge, 0, 0);
    outs[1].connect(merge, 0, 1);
    merge.connect(destination);
    const chans = [], sends = [];
    for (let c = 0; c < channels; c++) {
      const fader = ctx.createGain();
      split.connect(fader, c);
      const send = [ctx.createGain(), ctx.createGain()]; // this channel's share of left and of right
      send.forEach((g, side) => { fader.connect(g); g.connect(outs[side]); });
      chans.push(fader);
      sends.push(send);
    }
    return { channels, input, chans, sends, outs, nodes: [input, split, merge, ...outs, ...chans, ...sends.flat()], meters: null };
  }

  function dropBus(bus) {
    for (const n of [...bus.nodes, ...(bus.meters ?? [])]) {
      try { n.disconnect(); } catch { /* already gone */ }
    }
  }

  /** Put mixer settings (see the top of this file) on a strip. */
  function applyBus(bus, settings, gate, immediate) {
    setParam(bus.input.gain, gate, immediate);
    channelGains(settings, bus.channels).forEach((g, c) => setParam(bus.chans[c].gain, g, immediate));
    channelWeights(settings, bus.channels).forEach((w, c) => w.forEach((g, side) => setParam(bus.sends[c][side].gain, g, immediate)));
  }

  function master() {
    if (!masterBus) {
      masterBus = makeBus(getCtx().destination, 2);
      applyBus(masterBus, masterMix, masterMix.mute ? 0 : 1, true);
    }
    return masterBus;
  }

  /** Is this node heard? Not when muted, and not when other nodes are soloed and it is not. */
  function audible(node, nodes) {
    if (node.mute) return false;
    return !!node.solo || !nodes.some((n) => n.type === 'audio' && n.solo);
  }

  function stripFor(map, nodeId, channels, preview) {
    let bus = map.get(nodeId);
    if (bus && bus.channels !== channels) { dropBus(bus); bus = null; }
    if (!bus) {
      bus = makeBus(master().input, channels);
      map.set(nodeId, bus);
      const nodes = getGraph().nodes, node = nodes.find((n) => n.id === nodeId);
      if (node) applyBus(bus, node, preview || audible(node, nodes) ? 1 : 0, true);
    }
    return bus;
  }
  const busOf = (nodeId, channels) => stripFor(buses, nodeId, channels, false);

  /** Peak level (linear) at each of these points over the last few milliseconds. */
  function readMeters(bus, taps) {
    if (!bus.meters) {
      bus.meters = taps.map((tap) => {
        const a = getCtx().createAnalyser();
        a.fftSize = 2048;
        tap.connect(a);
        return a;
      });
    }
    meterData ??= new Float32Array(2048);
    return bus.meters.map((a) => {
      a.getFloatTimeDomainData(meterData);
      let peak = 0;
      for (let i = 0; i < meterData.length; i++) { const x = Math.abs(meterData[i]); if (x > peak) peak = x; }
      return peak;
    });
  }

  /** Playback clock: the audio clock, frozen while paused. */
  const now = () => (paused ? pausedAt : getCtx().currentTime);

  const R = (id) => {
    let r = rt.get(id);
    if (!r) rt.set(id, (r = { used: 0, error: null, errors: 0, built: false, instance: null, code: null, fnCode: null, fn: null }));
    return r;
  };
  const fail = (id, message) => { const r = R(id); r.error = message; r.errors++; };

  function push(ev) {
    if (events.length >= MAX_EVENTS) { warning = 'Too many simultaneous paths — extra ones were dropped'; return; }
    events.push(ev);
  }

  function follow(nodeId, port, time, hops, parent) {
    for (const e of getGraph().edges) {
      if (e.from === nodeId && e.port === port) push({ time, node: e.to, from: nodeId, hops, parent });
    }
  }

  // --- voices -------------------------------------------------------------
  function disarm(v) {
    if (!v.src) return;
    try { v.src.stop(); } catch { /* never started */ }
    v.src.disconnect();
    v.src = null;
  }

  /** (Re)create the audio source of a voice so it sounds from wherever the clock is now. */
  function arm(v) {
    disarm(v);
    if (paused || v.silent) return;
    const ctx = getCtx();
    const t = ctx.currentTime;
    if (v.t1 - Math.max(t, v.t0) <= 0) return;
    const src = ctx.createBufferSource();
    src.buffer = v.buffer;
    src.connect(busOf(v.node, v.buffer.numberOfChannels || 2).input);
    // v.offset is a position in the file; v.base is where in the file this buffer begins
    if (v.t0 >= t) src.start(v.t0, v.offset - v.base, v.dur); // exact length, so consecutive pieces join seamlessly
    else src.start(t, v.offset - v.base + (t - v.t0), v.t1 - t);
    v.src = src;
  }

  /** Remove a front, together with any follow-ups that were queued but have not started. */
  function kill(v) {
    disarm(v);
    voices.delete(v);
    const t = now();
    for (const c of [...voices]) if (c.parent === v && c.t0 > t) kill(c);
  }

  // --- scripts ------------------------------------------------------------
  // The arguments handed to custom scripts.
  function io(node, fromId) {
    const g = getGraph();
    const byId = (id) => g.nodes.find((n) => n.id === id);
    const desc = (n) => ({ id: n.id, type: n.type, name: nodeName(n) });
    const sourceIds = [...new Set(g.edges.filter((e) => e.to === node.id).map((e) => e.from))];
    const sources = sourceIds.map(byId).filter(Boolean).map((n) => ({ ...desc(n), active: n.id === fromId }));
    const destinations = portsOf(node).map((port, index) => ({
      index,
      targets: g.edges.filter((e) => e.from === node.id && e.port === port).map((e) => byId(e.to)).filter(Boolean).map(desc),
    }));
    return { sources, destinations };
  }

  function instantiate(node) {
    const r = R(node.id);
    r.built = true;
    r.instance = null;
    r.code = node.cls;
    const c = compileScript(node.cls, 'class');
    if (c.error) return fail(node.id, `${c.error} → ${fallback(node)}`);
    try {
      const { sources, destinations } = io(node, null);
      r.instance = new c.value(sources, destinations);
    } catch (e) { fail(node.id, `constructor failed: ${errText(e)} → ${fallback(node)}`); }
  }

  /** What a scripted node does when its code fails. */
  const fallback = (node) => (node.type === 'waitscript' ? 'no wait' : 'took output 0');
  const isNumeric = (v) => {
    const t = typeof v;
    return t === 'number' || t === 'bigint' || t === 'boolean' || (t === 'string' && v.trim() !== '');
  };

  /** Call a scripted node's function, or its class instance's next(). Returns FAILED after flagging the node. */
  function invoke(node, fromId) {
    const r = R(node.id);
    try {
      const { sources, destinations } = io(node, fromId);
      if (node.mode === 'class') {
        if (!r.built) instantiate(node);
        if (!r.instance) return FAILED; // construction error is already on the node
        const method = ['next', 'pick', 'choose', 'call'].map((k) => r.instance[k]).find((f) => typeof f === 'function');
        if (!method) throw new Error('class needs a next(sources, destinations) method');
        return method.call(r.instance, sources, destinations);
      }
      if (r.fnCode !== node.fn) { r.fnCode = node.fn; r.fn = compileScript(node.fn, 'function'); }
      if (r.fn.error) throw new Error(r.fn.error);
      return r.fn.value(sources, destinations);
    } catch (e) {
      fail(node.id, `${errText(e)} → ${fallback(node)}`);
      return FAILED;
    }
  }

  /** Runs a script branch node; always returns a valid output index (0 on any failure). */
  function runScript(node, fromId) {
    const n = node.outs.length;
    const result = invoke(node, fromId);
    if (result === FAILED) return 0;
    const i = isNumeric(result) ? Math.floor(Number(result)) : NaN;
    if (!Number.isInteger(i)) {
      fail(node.id, `returned ${show(result)}, expected an output number → took output 0`);
      return 0;
    }
    if (i < 0 || i >= n) {
      fail(node.id, `returned ${i}, but outputs are 0–${n - 1} → took output 0`);
      return 0;
    }
    return i;
  }

  /** How long a wait node holds playback, in seconds (0 on any failure). */
  function waitSeconds(node, fromId) {
    const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
    if (node.type === 'wait') return num(node.seconds);
    if (node.type === 'waitrand') {
      const a = num(node.min), b = num(node.max);
      return Math.min(a, b) + Math.random() * Math.abs(b - a);
    }
    const result = invoke(node, fromId);
    if (result === FAILED) return 0;
    const d = isNumeric(result) ? Number(result) : NaN;
    if (!Number.isFinite(d) || d < 0) {
      fail(node.id, `returned ${show(result)}, expected a number of seconds → no wait`);
      return 0;
    }
    return d;
  }

  function pickWeighted(node) {
    const w = node.branches.map((b) => { const x = Number(b.weight); return Number.isFinite(x) && x > 0 ? x : 0; });
    const total = w.reduce((a, b) => a + b, 0);
    if (total <= 0) return Math.floor(Math.random() * w.length); // all zero: treat as equal
    let roll = Math.random() * total;
    const i = w.findIndex((x) => (roll -= x) < 0);
    return i < 0 ? w.length - 1 : i;
  }

  // --- scheduling ---------------------------------------------------------
  function process(ev) {
    const node = getGraph().nodes.find((n) => n.id === ev.node);
    if (!node) return;
    if (ev.hops > MAX_HOPS) return fail(node.id, 'Loop with no audio in it — this path was stopped');

    if (node.type === 'audio') {
      // { buffer, base }: the audio to play and the file time its first sample corresponds to
      // (0 for the original file; a node's start when the buffer is its edited piece)
      const source = getBuffer(node);
      if (!source) {
        fail(node.id, 'Audio unavailable — skipped');
        return follow(node.id, 'out', ev.time, ev.hops + 1, ev.parent);
      }
      const { buffer: buf, base } = source;
      const end = Math.min(node.end ?? Infinity, base + buf.duration);
      const first = Math.max(base, Number(node.start) || 0);
      const start = ev.at == null ? first : Math.min(Math.max(ev.at, first), end);
      const dur = end - start;
      if (!(dur > MIN_DURATION)) return follow(node.id, 'out', ev.time, ev.hops + 1, ev.parent);
      if (voices.size >= MAX_VOICES) { warning = `Voice limit (${MAX_VOICES}) reached — extra paths were dropped`; return; }
      const t = Math.max(ev.time, now());
      const voice = { node: node.id, t0: t, t1: t + dur, dur, offset: start, base, buffer: buf, src: null, continued: false, parent: ev.parent ?? null };
      voices.add(voice);
      arm(voice);
      return;
    }

    if (isWait(node)) {
      const dur = waitSeconds(node, ev.from);
      if (!(dur > MIN_DURATION)) return follow(node.id, 'out', ev.time, ev.hops + 1, ev.parent);
      if (voices.size >= MAX_VOICES) { warning = `Voice limit (${MAX_VOICES}) reached — extra paths were dropped`; return; }
      const t = Math.max(ev.time, now());
      voices.add({ node: node.id, t0: t, t1: t + dur, dur, silent: true, src: null, continued: false, parent: ev.parent ?? null });
      return;
    }

    let port = null;
    if (node.type === 'counter') {
      const r = R(node.id);
      const count = Math.max(0, Math.floor(Number(node.count) || 0));
      if (r.used < count) { r.used++; port = 'second'; } else port = 'first';
    } else if (node.type === 'prob') {
      if (node.branches.length) port = node.branches[pickWeighted(node)].id;
    } else if (node.type === 'script') {
      if (node.outs.length) port = node.outs[runScript(node, ev.from)];
    }
    if (port == null) return;
    flashes.push({ node: node.id, port, time: ev.time });
    follow(node.id, port, ev.time, ev.hops + 1, ev.parent);
  }

  function tick() {
    const t = now();
    // Timers are throttled to ~1s in background tabs, so look further ahead there.
    const horizon = t + (globalThis.document?.hidden ? 1.5 : 0.2);
    for (let guard = 0; guard < 5000; guard++) {
      // fronts about to reach the end of their piece continue along the outgoing lines
      for (const v of voices) {
        if (v.continued || v.t1 > horizon) continue;
        v.continued = true;
        follow(v.node, 'out', v.t1, 0, v);
      }
      let best = -1;
      for (let i = 0; i < events.length; i++) {
        if (events[i].time <= horizon && (best < 0 || events[i].time < events[best].time)) best = i;
      }
      if (best < 0) break;
      process(events.splice(best, 1)[0]);
    }
    for (const v of voices) if (v.continued && v.t1 <= t) { disarm(v); voices.delete(v); }
    if (!voices.size && !events.length) { stopTimer(); paused = false; }
    onChange();
  }

  function startTimer() { if (!timer && !paused) timer = setInterval(tick, 50); }
  function stopTimer() { clearInterval(timer); timer = null; }

  return {
    /**
     * Start a front at a node (optionally at a position inside its audio, in seconds of the file).
     * The first play after a reset initialises class scripts. While paused the front waits for resume.
     */
    play(nodeId, at = null) {
      const ctx = getCtx();
      ctx.resume?.();
      master();
      if (!initialized) {
        initialized = true;
        for (const n of getGraph().nodes) if (isScripted(n) && n.mode === 'class') instantiate(n);
      }
      push({ time: now() + 0.03, node: nodeId, from: null, hops: 0, parent: null, at });
      tick();
      startTimer();
    },

    /** Freeze every front where it is. */
    pause() {
      if (paused || !voices.size) return;
      pausedAt = getCtx().currentTime;
      paused = true;
      stopTimer();
      for (const v of voices) disarm(v);
      onChange();
    },

    resume() {
      if (!paused) return;
      const ctx = getCtx();
      ctx.resume?.();
      const shift = ctx.currentTime - pausedAt;
      paused = false;
      for (const v of voices) { v.t0 += shift; v.t1 += shift; arm(v); }
      for (const f of flashes) f.time += shift;
      startTimer();
      tick();
    },

    /**
     * Move the most recent front on an audio node to a position (seconds of the file).
     * Returns false when the node has no front to move.
     */
    seek(nodeId, position) {
      const node = getGraph().nodes.find((n) => n.id === nodeId);
      const t = now();
      let v = null;
      for (const x of voices) if (x.node === nodeId && x.t0 <= t && t < x.t1 && (!v || x.t0 > v.t0)) v = x;
      if (!node || node.type !== 'audio' || !v || v.silent) return false;
      const end = Math.min(node.end ?? Infinity, v.base + v.buffer.duration);
      const first = Math.max(v.base, Number(node.start) || 0);
      const pos = Math.min(Math.max(Number(position) || 0, first), end);
      for (const c of [...voices]) if (c.parent === v && c.t0 > t) kill(c); // follow-ups get re-queued
      v.offset = pos;
      v.t0 = t;
      v.dur = end - pos;
      v.t1 = t + v.dur;
      v.continued = false;
      arm(v);
      tick();
      return true;
    },

    /** Remove the fronts currently on a node; whatever would have followed them never starts. */
    removeFronts(nodeId) {
      for (const v of [...voices]) if (v.node === nodeId && voices.has(v)) kill(v);
      tick();
    },

    /** Stop everything and forget counters, class instances and errors. */
    reset() {
      for (const v of voices) disarm(v);
      voices.clear();
      events = [];
      flashes = [];
      rt.clear();
      initialized = false;
      paused = false;
      warning = null;
      stopTimer();
      onChange();
    },

    /** A node was deleted: silence it and drop its runtime state. */
    forget(nodeId) {
      for (const v of [...voices]) if (v.node === nodeId && voices.has(v)) kill(v);
      rt.delete(nodeId);
      for (const map of [buses, previews]) {
        const bus = map.get(nodeId);
        if (bus) { dropBus(bus); map.delete(nodeId); }
      }
      if (!voices.size) { paused = false; stopTimer(); }
    },

    /**
     * Mixer settings on the nodes changed (volumes, channel mutes, pans, mute, solo): apply
     * them to what is sounding. Muting never stops a front; it keeps moving through the graph, silently.
     */
    refreshMix() {
      const nodes = getGraph().nodes;
      const byId = new Map(nodes.map((n) => [n.id, n]));
      for (const [map, preview] of [[buses, false], [previews, true]]) {
        for (const [id, bus] of map) {
          const node = byId.get(id);
          if (node) applyBus(bus, node, preview || audible(node, nodes) ? 1 : 0);
        }
      }
    },

    /** Master strip: the same settings object as a node's (volume, chMute, pan, mute). */
    setMaster(settings) {
      masterMix = settings;
      if (masterBus) applyBus(masterBus, masterMix, masterMix.mute ? 0 : 1);
    },

    /**
     * Where to connect a sound that auditions a node outside graph playback: a strip with the
     * node's own channel volumes and pans that ignores its mute and solo, into the master.
     */
    previewInput: (nodeId, channels) => stripFor(previews, nodeId, channels, true).input,

    /**
     * Peak levels. For a node: one per source channel, after its fader. For 'master': left and
     * right as they leave the app. Null while that strip has never sounded.
     */
    levels(id) {
      if (id === 'master') return masterBus ? readMeters(masterBus, masterBus.outs) : null;
      const bus = buses.get(id);
      return bus ? readMeters(bus, bus.chans) : null;
    },

    /** Current gains of a strip (for tests and debugging). */
    mix(id) {
      const bus = id === 'master' ? masterBus : buses.get(id);
      return bus ? { gate: bus.input.gain.value, channels: bus.chans.map((c) => c.gain.value), sends: bus.sends.map((x) => x.map((g) => g.gain.value)) } : null;
    },

    clearError(nodeId) {
      const r = rt.get(nodeId);
      if (r) { r.error = null; r.errors = 0; }
    },

    info(node) {
      const r = rt.get(node.id);
      if (!r) return { used: 0, error: null, errors: 0, built: false, stale: false };
      return { used: r.used, error: r.error, errors: r.errors, built: r.built, stale: r.built && node.mode === 'class' && r.code !== node.cls };
    },

    now,
    voices: () => voices,
    flashes() {
      const t = now();
      flashes = flashes.filter((f) => f.time > t - 1);
      return flashes;
    },
    active: () => voices.size > 0,
    stats() {
      const t = initialized ? now() : 0;
      let fronts = 0;
      for (const v of voices) if (v.t0 <= t && t < v.t1) fronts++;
      return { initialized, paused, fronts, active: voices.size > 0, warning };
    },
  };
}
