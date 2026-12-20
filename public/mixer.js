// Mixer strips in the manner of a DAW mixer: one dB fader and one meter per channel, coupling
// buttons between neighbouring faders, channel mutes, pan and leak knobs, and mute / solo.
//
// The mixer knows nothing about the graph. It is given strip descriptors:
//   { id, name, title, master,
//     channels: ['L', 'R', …]       one fader per entry
//     state():  { gains: [gain factor per channel], chMute: [bool per channel],
//                 links: [bool per neighbouring pair], pan (-1..1), leak (0..1), mute, solo, silenced },
//     set(patch)                    patch holds any of: gains (the whole array), pan, leak
//     toggleChannelMute(c), toggleLink(i),
//     flag(key, mode)               key: 'mute' | 'solo'; mode: 'toggle' | 'clear' (all strips) | 'only' (just this one) }

const DB_TOP = 12;                       // top of the fader
const GAIN_TOP = 10 ** (DB_TOP / 20);
const METER_TOP = 12, METER_FLOOR = -60; // range of the meters, dB
const FALL = 40;                         // how fast a meter falls back, dB per second
const HOLD_MS = 1500;                    // how long a peak line stays before it falls
const HEAD = 12;                         // height of the peak number above each meter
const CAP = 28;                          // height of a fader cap (also in the stylesheet)
const RED = '#ff3b24';                   // above 0 dB
const HOLD = '#b5dbf8';                  // peak-hold line
// The lit part of a meter uses the app's own accent colour (the blue of audio nodes and waveforms).
let accent = null;
const lit = () => (accent ??= getComputedStyle(document.documentElement).getPropertyValue('--audio').trim() || '#4a9be0');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const gainToDb = (g) => (g > 0 ? 20 * Math.log10(g) : -Infinity);
export const dbToGain = (db) => (db > -150 ? 10 ** (db / 20) : 0);
// Fader law: travel follows the fourth root of the gain, which puts 0 dB at about 71% of the
// way up and gives most of the travel to the useful range, as on a hardware fader.
const gainToPos = (g) => (clamp(g, 0, GAIN_TOP) / GAIN_TOP) ** 0.25;
const posToGain = (p) => GAIN_TOP * clamp(p, 0, 1) ** 4;
// Close to 0 dB counts as 0 dB, so the default can be found again by hand.
const tidyGain = (g) => (Math.abs(gainToDb(g)) < 0.005 ? 1 : g);
const tidyPan = (p) => { const r = Math.round(clamp(p, -1, 1) * 100) / 100; return r === 0 ? 0 : r; };

function fmtDb(db, digits = 2) {
  if (!(db > -150)) return '-inf';
  const n = Number(db.toFixed(digits));
  return `${n > 0 ? '+' : ''}${(n === 0 ? 0 : n).toFixed(digits)}`;
}
function fmtPan(pan) {
  const pct = Math.round(Math.abs(pan) * 100);
  return pct ? `${pct}%${pan < 0 ? 'L' : 'R'}` : 'center';
}
/** "-6", "+3.5 dB", "-inf" → gain factor, or null if it is not a level. */
function parseDb(text) {
  const t = text.trim().toLowerCase().replace(/db$/, '').trim();
  if (t === '') return null;
  if (/^-?\s*(inf(inity)?|∞)$/.test(t)) return 0;
  const n = Number(t.replace(',', '.'));
  return Number.isFinite(n) ? dbToGain(Math.min(DB_TOP, n)) : null;
}

/** The channels whose faders move with channel c: the unbroken run of couplings around it. */
function groupOf(links, c) {
  let a = c, b = c;
  while (a > 0 && links[a - 1]) a--;
  while (b < links.length && links[b]) b++;
  return [a, b];
}

const LINK_ICON = {
  on: '<svg viewBox="0 0 16 12" aria-hidden="true"><path d="M6.5 2.5H5A2.5 2.5 0 0 0 2.5 5v2A2.5 2.5 0 0 0 5 9.5h1.5M9.5 2.5H11A2.5 2.5 0 0 1 13.5 5v2A2.5 2.5 0 0 1 11 9.5H9.5M5.5 6h5"/></svg>',
  off: '<svg viewBox="0 0 16 12" aria-hidden="true"><path d="M6.5 2H6a1.5 1.5 0 0 0-1.5 1.5v1.2L3.2 6l1.3 1.3v1.2A1.5 1.5 0 0 0 6 10h.5M9.5 2h.5a1.5 1.5 0 0 1 1.5 1.5v1.2L12.800 6l-1.300 1.300v1.200A1.500 1.500 0 0 1 10 10h-.5"/></svg>',
};

function stripHtml(strip) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const many = strip.channels.length > 1;
  const channel = (name, c) => `
      <div class="ch" data-ch="${c}">
        <input class="dbv" type="text" spellcheck="false" autocomplete="off" title="Volume${many ? ` of channel ${esc(name)}` : ''} in dB. Type a value (or -inf) and press Enter.">
        <div class="lane">
          <canvas class="meter" title="Peak level${strip.master ? ' at the output' : ' after the fader'}. The number is the highest peak so far; click to clear it."></canvas>
          <div class="fader" title="Volume. Drag or use the wheel; double-click for 0 dB; hold Ctrl for fine steps.${many ? ' Coupled faders move together.' : ''}"><div class="slot"></div><div class="cap"></div></div>
        </div>
        <button class="cm" title="Mute ${many ? `channel ${esc(name)}` : 'this channel'}">${esc(name || 'M')}</button>
      </div>`;
  const link = (c) => `<button class="link" data-link="${c}" style="--at:${c + 1}"></button>`;
  return `
  <div class="knobs">
    <div class="kn pan" title="Pan. Drag or use the wheel; double-click to centre; hold Ctrl for fine steps."><div class="knob"><i></i></div><span class="kv"></span></div>
    <div class="kn leak" title="Leak: how much of the left side also plays on the right, and the right on the left. At 100% both speakers play everything, so a side whose channel is muted still sounds. Double-click for 0%."><div class="knob"><i></i></div><span class="kv"></span></div>
  </div>
  <div class="well">
    <div class="chs">${strip.channels.map(channel).join('')}
      <div class="ch scalecol"><div class="lane"><canvas class="scale"></canvas></div></div>
    </div>
    <div class="links">${strip.channels.slice(1).map((_, c) => link(c)).join('')}</div>
  </div>
  <div class="btns">
    <button class="m" title="${strip.master ? 'Mute the output' : 'Mute. Ctrl+click: unmute every node. Ctrl+Alt+click: mute only this one.'}">M</button>
    ${strip.master ? '' : '<button class="s" title="Solo: only soloed nodes are heard. Ctrl+click: unsolo every node. Ctrl+Alt+click: solo only this one.">S</button>'}
  </div>
  <div class="name"></div>`;
}

export function createMixer({ root, getStrips, getLevels }) {
  let strips = [];             // descriptors, in display order
  const els = new Map();       // key -> strip element
  const meters = new Map();    // key -> { shown, hold, holdAt, max, at }, arrays hold one entry per channel
  const keyOf = (s) => `${s.id}/${s.channels.join(',')}`; // a strip is rebuilt when its channels change
  const stripOf = (el) => strips.find((s) => keyOf(s) === el.dataset.key);
  const meterOf = (strip) => {
    const key = keyOf(strip), n = strip.channels.length;
    let m = meters.get(key);
    if (!m) meters.set(key, (m = { shown: Array(n).fill(-Infinity), hold: Array(n).fill(-Infinity), holdAt: Array(n).fill(0), max: Array(n).fill(-Infinity), at: 0 }));
    return m;
  };

  function build(strip) {
    const el = document.createElement('div');
    el.className = `strip${strip.master ? ' master' : ''}`;
    el.dataset.key = keyOf(strip);
    el.style.setProperty('--channels', strip.channels.length);
    el.innerHTML = stripHtml(strip);
    return el;
  }

  function sync(el, strip) {
    const s = strip.state();
    el.querySelectorAll('.ch[data-ch]').forEach((ch, c) => {
      ch.querySelector('.fader').style.setProperty('--pos', gainToPos(s.gains[c]).toFixed(4));
      const dbv = ch.querySelector('.dbv');
      if (document.activeElement !== dbv) dbv.value = fmtDb(gainToDb(s.gains[c]));
      ch.querySelector('.cm').classList.toggle('on', !!s.chMute[c]);
      ch.classList.toggle('muted', !!s.chMute[c]);
    });
    el.querySelectorAll('.link').forEach((b, i) => {
      const on = !!s.links[i];
      if (b.dataset.on !== String(on)) { b.dataset.on = String(on); b.innerHTML = LINK_ICON[on ? 'on' : 'off']; }
      b.title = on
        ? `Volumes of ${strip.channels[i]} and ${strip.channels[i + 1]} are coupled: the faders move together. Click to adjust them separately.`
        : `Volumes of ${strip.channels[i]} and ${strip.channels[i + 1]} are separate. Click to couple them again (their difference is kept).`;
    });
    const pan = el.querySelector('.pan'), leak = el.querySelector('.leak');
    pan.querySelector('.knob').style.setProperty('--rot', `${(s.pan * 135).toFixed(1)}deg`);
    pan.querySelector('.kv').textContent = fmtPan(s.pan);
    leak.querySelector('.knob').style.setProperty('--rot', `${(s.leak * 270 - 135).toFixed(1)}deg`);
    leak.querySelector('.kv').textContent = `leak ${Math.round(s.leak * 100)}%`;
    leak.classList.toggle('active', s.leak > 0);
    el.querySelector('.m').classList.toggle('on', !!s.mute);
    el.querySelector('.s')?.classList.toggle('on', !!s.solo);
    el.classList.toggle('silenced', !!s.silenced);
    const name = el.querySelector('.name');
    if (name.textContent !== strip.name) name.textContent = strip.name;
    name.title = strip.title ?? strip.name;
  }

  function canvasContext(cv) {
    const w = cv.clientWidth, hgt = cv.clientHeight;
    if (!w || !hgt) return null;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hgt * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(hgt * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    const y0 = HEAD + 3, bh = hgt - y0 - 1;
    const yOf = (db) => y0 + ((METER_TOP - clamp(db, METER_FLOOR, METER_TOP)) / (METER_TOP - METER_FLOOR)) * bh;
    return { g, w, y0, bh, yOf };
  }

  /** One channel: its highest peak so far as a number (red once it clipped) and its level bar. */
  function paintMeter(cv, m, c) {
    const k = canvasContext(cv);
    if (!k) return;
    const { g, w, y0, bh, yOf } = k;
    const max = m.max[c], over = max > 0;
    if (over) { g.fillStyle = RED; g.fillRect(1, 0, w - 2, HEAD); }
    g.font = '600 9px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.textAlign = 'center';
    g.fillStyle = over ? '#fff' : max > METER_FLOOR ? '#c9c9c9' : '#6f6f6f';
    g.fillText(fmtDb(max, 1), w / 2, HEAD / 2 + 0.5);

    const x = 3, barW = 10, zero = yOf(0), bottom = y0 + bh;
    g.fillStyle = '#101010';
    g.fillRect(x, y0, barW, bh);
    const lv = m.shown[c];
    if (lv > METER_FLOOR) {
      const top = yOf(lv);
      g.fillStyle = lit();
      g.fillRect(x, Math.max(top, zero), barW, bottom - Math.max(top, zero));
      if (top < zero) { g.fillStyle = RED; g.fillRect(x, top, barW, zero - top); }
    }
    const hold = m.hold[c];
    if (hold > METER_FLOOR) {
      g.fillStyle = hold > 0 ? RED : HOLD;
      g.fillRect(x, Math.round(yOf(hold)) - 1, barW, 2);
    }
  }

  function paintScale(cv) {
    const k = canvasContext(cv);
    if (!k) return;
    const { g, w, y0, bh, yOf } = k;
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    g.font = '8px system-ui, sans-serif';
    const step = bh >= 130 ? 6 : 12; // fewer labels when the panel is short
    for (let db = METER_TOP; db > METER_FLOOR; db -= step) {
      const y = Math.round(yOf(db));
      g.fillStyle = db === 0 ? '#a8a8a8' : '#4c4c4c';
      g.fillRect(0, y, db === 0 ? 4 : 2, 1);
      g.fillStyle = db === 0 ? '#d8d8d8' : '#7f7f7f';
      g.fillText(db > 0 ? `+${db}` : String(db), w - 1, clamp(y + 0.5, y0 + 4, y0 + bh - 4));
    }
  }

  /** Read the levels and repaint every meter. Returns true while any meter is still moving. */
  function draw(now = performance.now()) {
    let busy = false;
    for (const strip of strips) {
      const el = els.get(keyOf(strip));
      if (!el) continue;
      const m = meterOf(strip);
      const dt = m.at ? clamp((now - m.at) / 1000, 0, 0.25) : 0;
      m.at = now;
      const levels = getLevels(strip.id) ?? [];
      el.querySelectorAll('.meter').forEach((cv, c) => {
        const db = gainToDb(levels[c] ?? 0);
        m.shown[c] = Math.max(db, m.shown[c] - FALL * dt);
        if (m.shown[c] < METER_FLOOR) m.shown[c] = -Infinity;
        if (db >= m.hold[c]) { m.hold[c] = db; m.holdAt[c] = now; }
        else if (now - m.holdAt[c] > HOLD_MS) m.hold[c] = Math.max(db, m.hold[c] - FALL * dt);
        if (m.hold[c] < METER_FLOOR) m.hold[c] = -Infinity;
        if (db > m.max[c]) m.max[c] = db;
        if (m.shown[c] > METER_FLOOR || m.hold[c] > METER_FLOOR) busy = true;
        paintMeter(cv, m, c);
      });
      paintScale(el.querySelector('.scale'));
    }
    return busy;
  }

  /** Bring the strips in line with getStrips(): rebuilt only when the set of strips changed. */
  function render() {
    strips = getStrips();
    const keys = strips.map(keyOf);
    const have = [...root.children].map((el) => el.dataset.key);
    if (keys.length !== have.length || keys.some((k, i) => k !== have[i])) {
      for (const k of [...els.keys()]) if (!keys.includes(k)) els.delete(k);
      for (const strip of strips) if (!els.has(keyOf(strip))) els.set(keyOf(strip), build(strip));
      root.replaceChildren(...keys.map((k) => els.get(k)));
      for (const k of [...meters.keys()]) if (!keys.includes(k)) meters.delete(k);
    }
    for (const strip of strips) sync(els.get(keyOf(strip)), strip);
    draw();
  }

  // --- interaction (delegated, so strips can come and go)
  const target = (e, sel) => {
    const hit = e.target.closest?.(sel);
    const el = hit?.closest('.strip');
    const strip = el && stripOf(el);
    if (!strip) return null;
    const ch = hit.closest('.ch[data-ch]');
    return { hit, el, strip, c: ch ? Number(ch.dataset.ch) : -1 };
  };

  /**
   * Move fader c to position `target` (0..1 of its travel), given where all faders stood when
   * the gesture began (`start`). Coupled faders follow so that the difference in dB between
   * them stays the same; the group stops when one of them reaches the top. Returns where
   * fader c ended up.
   */
  function moveGroup(strip, start, c, target) {
    const s = strip.state();
    const [a, b] = groupOf(s.links, c);
    const gains = s.gains.slice();
    target = clamp(target, 0, 1);
    let lo = 1, hi = 0;
    for (let i = a; i <= b; i++) { lo = Math.min(lo, start[i]); hi = Math.max(hi, start[i]); }
    let reached;
    if (start[c] > 1e-4) {
      // on this fader law the same step in dB is the same factor on the position
      const f = Math.min(target / start[c], 1 / hi);
      for (let i = a; i <= b; i++) gains[i] = tidyGain(posToGain(start[i] * f));
      reached = start[c] * f;
    } else {
      // started from -inf, where there is no dB difference to keep: move by the same travel
      const d = clamp(target - start[c], -lo, 1 - hi);
      for (let i = a; i <= b; i++) gains[i] = tidyGain(posToGain(start[i] + d));
      reached = start[c] + d;
    }
    strip.set({ gains });
    return reached;
  }

  /** Set fader c to an exact gain; coupled faders follow as in moveGroup. */
  function setFader(strip, c, gain) {
    const start = strip.state().gains.map(gainToPos);
    moveGroup(strip, start, c, gainToPos(gain));
    const s = strip.state(); // the typed value wins even where the group was held back
    if (s.gains[c] !== gain) strip.set({ gains: s.gains.map((g, i) => (i === c ? gain : g)) });
  }

  /** Relative drag: the control moves with the pointer from where it is, it never jumps to the click. */
  function drag(e, hit, step) {
    e.preventDefault();
    hit.setPointerCapture(e.pointerId);
    let x = e.clientX, y = e.clientY;
    const move = (ev) => {
      step(ev.clientX - x, y - ev.clientY, ev.ctrlKey || ev.metaKey ? 0.15 : 1);
      x = ev.clientX; y = ev.clientY;
    };
    const up = () => {
      hit.removeEventListener('pointermove', move);
      hit.removeEventListener('pointerup', up);
      hit.removeEventListener('pointercancel', up);
    };
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerup', up);
    hit.addEventListener('pointercancel', up);
  }

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    let t = target(e, '.fader');
    if (t) {
      const { strip, hit, c } = t;
      const start = strip.state().gains.map(gainToPos);
      const travel = Math.max(1, hit.clientHeight - CAP);
      let want = start[c];
      return drag(e, hit, (dx, dy, fine) => { want = moveGroup(strip, start, c, want + (dy / travel) * fine); });
    }
    t = target(e, '.kn');
    if (t) {
      const { strip, hit } = t;
      const key = hit.classList.contains('leak') ? 'leak' : 'pan';
      let v = strip.state()[key];
      return drag(e, hit, (dx, dy, fine) => {
        v = clamp(v + ((dx + dy) / 120) * fine, key === 'pan' ? -1 : 0, 1);
        strip.set({ [key]: tidyPan(v) });
      });
    }
  });

  root.addEventListener('dblclick', (e) => {
    let t = target(e, '.fader');
    if (t) { // the whole coupled group back to 0 dB
      const s = t.strip.state();
      const [a, b] = groupOf(s.links, t.c);
      return t.strip.set({ gains: s.gains.map((g, i) => (i >= a && i <= b ? 1 : g)) });
    }
    t = target(e, '.kn');
    if (t) t.strip.set(t.hit.classList.contains('leak') ? { leak: 0 } : { pan: 0 });
  });

  root.addEventListener('wheel', (e) => {
    const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
    const fine = e.ctrlKey || e.metaKey ? 0.2 : 1;
    let t = target(e, '.kn');
    if (t) {
      e.preventDefault();
      const key = t.hit.classList.contains('leak') ? 'leak' : 'pan';
      return t.strip.set({ [key]: tidyPan(clamp(t.strip.state()[key] + dir * 0.05 * fine, key === 'pan' ? -1 : 0, 1)) });
    }
    t = target(e, '.ch[data-ch]');
    if (t) {
      e.preventDefault();
      const start = t.strip.state().gains.map(gainToPos);
      moveGroup(t.strip, start, t.c, start[t.c] + dir * 0.01 * fine);
    }
  }, { passive: false });

  root.addEventListener('click', (e) => {
    let t = target(e, '.btns button');
    if (t) {
      const mod = e.ctrlKey || e.metaKey;
      return t.strip.flag(t.hit.classList.contains('s') ? 'solo' : 'mute', mod && e.altKey ? 'only' : mod ? 'clear' : 'toggle');
    }
    t = target(e, '.cm');
    if (t) return t.strip.toggleChannelMute(t.c);
    t = target(e, '.link');
    if (t) return t.strip.toggleLink(Number(t.hit.dataset.link));
    t = target(e, '.meter');
    if (t) {
      const m = meterOf(t.strip);
      m.max.fill(-Infinity);
      m.hold = [...m.shown];
      draw();
    }
  });

  // the dB readouts double as fields for exact values
  root.addEventListener('focusin', (e) => { if (e.target.classList?.contains('dbv')) e.target.select(); });
  root.addEventListener('keydown', (e) => {
    const t = target(e, '.dbv');
    if (!t) return;
    if (e.key === 'Enter') {
      const gain = parseDb(t.hit.value);
      if (gain != null) setFader(t.strip, t.c, tidyGain(gain));
      t.hit.blur();
    } else if (e.key === 'Escape') t.hit.blur();
    e.stopPropagation();
  });
  root.addEventListener('focusout', (e) => {
    const t = target(e, '.dbv');
    if (t) setTimeout(() => { const now = stripOf(t.el); if (now && t.el.isConnected) sync(t.el, now); });
  });

  return { render, draw };
}
