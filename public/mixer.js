// Mixer strips, laid out and behaving like the strips of a DAW mixer: a vertical dB fader,
// peak meters with hold lines and a clip readout, a pan knob, and mute / solo buttons.
//
// The mixer knows nothing about the graph. It is given strip descriptors:
//   { id, name, title, master,
//     state():  { volume (gain factor), pan (-1..1), mute, solo, silenced },
//     set(patch)            change volume and/or pan
//     flag(key, mode)       key: 'mute' | 'solo'; mode: 'toggle' | 'clear' (all strips) | 'only' (just this one) }

const DB_TOP = 12;                       // top of the fader
const GAIN_TOP = 10 ** (DB_TOP / 20);
const METER_TOP = 12, METER_FLOOR = -60; // range of the meters, dB
const FALL = 40;                         // how fast a meter falls back, dB per second
const HOLD_MS = 1500;                    // how long a peak line stays before it falls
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
  if (t === '' ) return null;
  if (/^-?\s*(inf(inity)?|∞)$/.test(t)) return 0;
  const n = Number(t.replace(',', '.'));
  return Number.isFinite(n) ? dbToGain(Math.min(DB_TOP, n)) : null;
}

const STRIP_HTML = (master) => `
  <div class="pan" title="Pan. Drag or use the wheel; double-click to centre; hold Ctrl for fine steps."><div class="knob"><i></i></div><span class="panv"></span></div>
  <div class="well">
    <input class="dbv" type="text" spellcheck="false" autocomplete="off" title="Volume in dB. Type a value (or -inf) and press Enter.">
    <canvas class="meter" title="Peak level after the fader. The number is the highest peak so far; click to clear it."></canvas>
    <div class="fader" title="Volume. Drag or use the wheel; double-click for 0 dB; hold Ctrl for fine steps."><div class="slot"></div><div class="cap"></div></div>
  </div>
  <div class="btns">
    <button class="m" title="${master ? 'Mute the output' : 'Mute. Ctrl+click: unmute every node. Ctrl+Alt+click: mute only this one.'}">M</button>
    ${master ? '' : '<button class="s" title="Solo: only soloed nodes are heard. Ctrl+click: unsolo every node. Ctrl+Alt+click: solo only this one.">S</button>'}
  </div>
  <div class="name"></div>`;

export function createMixer({ root, getStrips, getLevels }) {
  let strips = [];             // descriptors, in display order
  const els = new Map();       // id -> strip element
  const meters = new Map();    // id -> { shown, hold, holdAt, max, at }
  const stripOf = (el) => strips.find((s) => s.id === el.dataset.id);
  const meterOf = (id) => {
    let m = meters.get(id);
    if (!m) meters.set(id, (m = { shown: [-Infinity, -Infinity], hold: [-Infinity, -Infinity], holdAt: [0, 0], max: [-Infinity, -Infinity], at: 0 }));
    return m;
  };

  function build(strip) {
    const el = document.createElement('div');
    el.className = `strip${strip.master ? ' master' : ''}`;
    el.dataset.id = strip.id;
    el.innerHTML = STRIP_HTML(!!strip.master);
    return el;
  }

  function sync(el, strip) {
    const s = strip.state();
    el.querySelector('.fader').style.setProperty('--pos', gainToPos(s.volume).toFixed(4));
    const dbv = el.querySelector('.dbv');
    if (document.activeElement !== dbv) dbv.value = `${fmtDb(gainToDb(s.volume))}dB`;
    el.querySelector('.knob').style.setProperty('--rot', `${(s.pan * 135).toFixed(1)}deg`);
    el.querySelector('.panv').textContent = fmtPan(s.pan);
    el.querySelector('.m').classList.toggle('on', !!s.mute);
    el.querySelector('.s')?.classList.toggle('on', !!s.solo);
    el.classList.toggle('silenced', !!s.silenced);
    const name = el.querySelector('.name');
    if (name.textContent !== strip.name) name.textContent = strip.name;
    name.title = strip.title ?? strip.name;
  }

  function paintMeter(cv, m, master) {
    const w = cv.clientWidth, hgt = cv.clientHeight;
    if (!w || !hgt) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hgt * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(hgt * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    const HEAD = 13, y0 = HEAD + 4, bh = hgt - y0 - 1;
    const yOf = (db) => y0 + ((METER_TOP - clamp(db, METER_FLOOR, METER_TOP)) / (METER_TOP - METER_FLOOR)) * bh;

    // highest peak so far: one number per side on the master, one for the node strips; red once it clipped
    g.textBaseline = 'middle';
    g.textAlign = 'center';
    g.font = '600 9px system-ui, sans-serif';
    const boxes = master ? [[m.max[0], 0, w / 2 - 0.5], [m.max[1], w / 2 + 0.5, w / 2 - 0.5]] : [[Math.max(m.max[0], m.max[1]), 0, w]];
    for (const [db, x, bw] of boxes) {
      const over = db > 0;
      if (over) { g.fillStyle = RED; g.fillRect(x, 0, bw, HEAD); }
      g.fillStyle = over ? '#fff' : db > METER_FLOOR ? '#c9c9c9' : '#6f6f6f';
      g.fillText(fmtDb(db, 1), x + bw / 2, HEAD / 2 + 0.5);
    }

    const barW = 11, zero = yOf(0), bottom = y0 + bh;
    [1, 14].forEach((x, c) => {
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
    });

    g.textAlign = 'right';
    g.font = '8px system-ui, sans-serif';
    for (let db = METER_TOP; db > METER_FLOOR; db -= 6) {
      const y = Math.round(yOf(db));
      g.fillStyle = db === 0 ? '#a8a8a8' : '#4c4c4c';
      g.fillRect(27, y, db === 0 ? 5 : 3, 1);
      g.fillStyle = db === 0 ? '#d8d8d8' : '#7f7f7f';
      g.fillText(db > 0 ? `+${db}` : String(db), w - 1, clamp(y + 0.5, y0 + 4, bottom - 4));
    }
  }

  /** Read the levels and repaint every meter. Returns true while any meter is still moving. */
  function draw(now = performance.now()) {
    let busy = false;
    for (const strip of strips) {
      const el = els.get(strip.id);
      if (!el) continue;
      const m = meterOf(strip.id);
      const dt = m.at ? clamp((now - m.at) / 1000, 0, 0.25) : 0;
      m.at = now;
      const levels = getLevels(strip.id) ?? [0, 0];
      for (let c = 0; c < 2; c++) {
        const db = gainToDb(levels[c] ?? 0);
        m.shown[c] = Math.max(db, m.shown[c] - FALL * dt);
        if (m.shown[c] < METER_FLOOR) m.shown[c] = -Infinity;
        if (db >= m.hold[c]) { m.hold[c] = db; m.holdAt[c] = now; }
        else if (now - m.holdAt[c] > HOLD_MS) m.hold[c] = Math.max(db, m.hold[c] - FALL * dt);
        if (m.hold[c] < METER_FLOOR) m.hold[c] = -Infinity;
        if (db > m.max[c]) m.max[c] = db;
        if (m.shown[c] > METER_FLOOR || m.hold[c] > METER_FLOOR) busy = true;
      }
      paintMeter(el.querySelector('.meter'), m, !!strip.master);
    }
    return busy;
  }

  /** Bring the strips in line with getStrips(): rebuilt only when the set of strips changed. */
  function render() {
    strips = getStrips();
    const ids = strips.map((s) => s.id);
    const have = [...root.children].map((el) => el.dataset.id);
    if (ids.length !== have.length || ids.some((id, i) => id !== have[i])) {
      for (const id of [...els.keys()]) if (!ids.includes(id)) els.delete(id);
      for (const strip of strips) if (!els.has(strip.id)) els.set(strip.id, build(strip));
      root.replaceChildren(...strips.map((s) => els.get(s.id)));
      for (const id of [...meters.keys()]) if (!ids.includes(id)) meters.delete(id);
    }
    for (const strip of strips) sync(els.get(strip.id), strip);
    draw();
  }

  // --- interaction (delegated, so strips can come and go)
  const target = (e, sel) => {
    const hit = e.target.closest?.(sel);
    const el = hit?.closest('.strip');
    const strip = el && stripOf(el);
    return strip ? { hit, el, strip } : null;
  };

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

  // Close to 0 dB counts as 0 dB, so the default can be found again by hand.
  const tidyGain = (g) => (Math.abs(gainToDb(g)) < 0.005 ? 1 : g);
  const tidyPan = (p) => { const r = Math.round(clamp(p, -1, 1) * 100) / 100; return r === 0 ? 0 : r; };

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    let t = target(e, '.fader');
    if (t) {
      const { strip, hit } = t;
      let pos = gainToPos(strip.state().volume);
      const travel = Math.max(1, hit.clientHeight - 30);
      return drag(e, hit, (dx, dy, fine) => {
        pos = clamp(pos + (dy / travel) * fine, 0, 1);
        strip.set({ volume: tidyGain(posToGain(pos)) });
      });
    }
    t = target(e, '.pan');
    if (t) {
      const { strip, hit } = t;
      let pan = strip.state().pan;
      return drag(e, hit, (dx, dy, fine) => {
        pan = clamp(pan + ((dx + dy) / 120) * fine, -1, 1);
        strip.set({ pan: tidyPan(pan) });
      });
    }
  });

  root.addEventListener('dblclick', (e) => {
    const t = target(e, '.fader') ? [target(e, '.fader'), { volume: 1 }] : target(e, '.pan') ? [target(e, '.pan'), { pan: 0 }] : null;
    if (t) t[0].strip.set(t[1]);
  });

  root.addEventListener('wheel', (e) => {
    const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
    const fine = e.ctrlKey || e.metaKey ? 0.2 : 1;
    let t = target(e, '.pan');
    if (t) {
      e.preventDefault();
      return t.strip.set({ pan: tidyPan(t.strip.state().pan + dir * 0.05 * fine) });
    }
    t = target(e, '.well');
    if (t) {
      e.preventDefault();
      t.strip.set({ volume: tidyGain(posToGain(gainToPos(t.strip.state().volume) + dir * 0.01 * fine)) });
    }
  }, { passive: false });

  root.addEventListener('click', (e) => {
    let t = target(e, '.btns button');
    if (t) {
      const mod = e.ctrlKey || e.metaKey;
      return t.strip.flag(t.hit.classList.contains('s') ? 'solo' : 'mute', mod && e.altKey ? 'only' : mod ? 'clear' : 'toggle');
    }
    t = target(e, '.meter');
    if (t) {
      const m = meterOf(t.strip.id);
      m.max = [-Infinity, -Infinity];
      m.hold = [...m.shown];
      draw();
    }
  });

  // the dB readout doubles as a field for exact values
  root.addEventListener('focusin', (e) => { if (e.target.classList?.contains('dbv')) e.target.select(); });
  root.addEventListener('keydown', (e) => {
    const t = target(e, '.dbv');
    if (!t) return;
    if (e.key === 'Enter') {
      const gain = parseDb(t.hit.value);
      if (gain != null) t.strip.set({ volume: tidyGain(gain) });
      t.hit.blur();
    } else if (e.key === 'Escape') t.hit.blur();
    e.stopPropagation();
  });
  root.addEventListener('focusout', (e) => {
    const t = target(e, '.dbv');
    if (t) setTimeout(() => { if (els.get(t.strip.id) === t.el) sync(t.el, stripOf(t.el) ?? t.strip); });
  });

  return { render, draw };
}
