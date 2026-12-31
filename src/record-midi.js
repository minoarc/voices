// SPDX-License-Identifier: GPL-3.0-only
// Live MIDI takes: device-independent timing, note pairing and tracker writes.
// A take is captured without editing the song, then written in one undo step.
import { CH } from './format.js';
import { cellEmpty, emptyCell, newPattern, phraseBytes, phraseEvents } from './song.js';
import { deepCopy, remember } from './api.js';

// Only globally empty channels are available for recording. Even a command
// in an earlier pattern could affect a later note, so do not overdub it.
export function midiEmptyChannels(song, channel) {
  let count = 0;
  for (let ch = channel; ch < song.channels; ch++) {
    if (song.voices.slice(0, song.channels).filter((v) => (v & 15) === (song.voices[ch] & 15)).length !== 1) break;
    if (song.order.some((k) => song.patterns[k].cells[ch].some((c) => !cellEmpty(c)))) break;
    count++;
  }
  return count;
}

// Linear row timeline from the cursor. Tempo commands (including imported
// extras) are processed in the player's channel order, including those
// before the cursor. Beyond the existing order, extend with empty patterns
// at the last tempo, up to the tracker's order/pattern limits.
export function midiRecordGrid(song, order, row) {
  const rows = [], patternRows = song.patterns[song.order[order]].rows;
  let bpm = song.bpm, ms = 0;
  function add(k, r) {
    rows.push({ order: k, row: r, ms });
    ms += 60000 * song.ticksPerRow / (bpm * song.tpb);
  }
  for (let k = 0; k < song.order.length; k++) {
    const p = song.patterns[song.order[k]], tempos = new Map();
    for (let ch = 0; ch < song.channels; ch++) {
      for (const [t, events] of phraseEvents(phraseBytes(song, p, ch), 0))
        for (const e of events) if (e.op === CH.TEMPO) {
          const b = e.args[0] | e.args[1] << 8;
          if (b) tempos.set(t, b);
        }
    }
    for (let r = 0; r < p.rows; r++) {
      const t = r * song.ticksPerRow;
      if (tempos.has(t)) bpm = tempos.get(t);
      if (k > order || (k === order && r >= row)) add(k, r);
    }
  }
  // Reserve pattern numbers for any reused order positions that may need a
  // private copy. In practice the order limit is reached long before this.
  const copies = song.order.filter((p, k) => k >= order && song.order.indexOf(p) !== song.order.lastIndexOf(p)).length;
  const maxOrder = Math.min(256, song.order.length + Math.max(0, 65535 - song.patterns.length - copies));
  for (let k = song.order.length; k < maxOrder; k++) for (let r = 0; r < patternRows; r++) add(k, r);
  return { rows, patternRows };
}

// Nearest row boundary (ties forward), clamped to the available grid.
export function midiNearestRow(grid, ms) {
  const rows = grid.rows;
  let lo = 0, hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].ms < ms) lo = mid + 1; else hi = mid;
  }
  return lo && ms - rows[lo - 1].ms < rows[lo].ms - ms ? lo - 1 : lo;
}

// Capture note on/off, note-on velocity zero, sustain pedal and all-notes-
// off. Note identity includes the MIDI channel. A dropped key still has an
// entry until released, so its release can never cut another held voice.
export class MidiTake {
  constructor(voices, monitor = () => {}, filter = -1) {
    this.voices = voices; this.monitor = monitor; this.filter = filter;
    this.notes = []; this.held = new Map(); this.sustained = new Set();
    this.pedals = new Set(); this.active = new Map(); this.dropped = 0;
    this.last = 0;
  }
  release(n, ms) {
    if (!n || n.end !== undefined) return;
    n.end = ms; this.active.delete(n.voice); this.sustained.delete(n);
    this.monitor(n, false);
  }
  message(data, ms) {
    if (!data || data.length !== 3 || !Number.isFinite(ms) || ms < 0) return;
    const [status, a, b] = data, ch = status & 15, kind = status & 0xF0;
    if ((this.filter >= 0 && ch !== this.filter) || a > 127 || b > 127) return;
    ms = this.last = Math.max(this.last, ms);
    const key = ch * 128 + a;
    if (kind === 0x90 && b) {
      // A repeated note on the same MIDI channel retriggers it.
      if (this.held.has(key)) this.release(this.held.get(key), ms);
      for (const n of this.sustained) if (n.key === key) this.release(n, ms);
      let voice = 0;
      while (this.active.has(voice)) voice++;
      if (voice >= this.voices || this.notes.length >= 32768) { this.dropped++; this.held.set(key, null); return; }
      const n = { key, ch, note: a, volume: Math.round(b * 255 / 127), start: ms, voice };
      this.notes.push(n); this.held.set(key, n); this.active.set(voice, n); this.monitor(n, true);
    } else if (kind === 0x80 || kind === 0x90) {
      const n = this.held.get(key); this.held.delete(key);
      if (n && this.pedals.has(ch)) this.sustained.add(n); else this.release(n, ms);
    } else if (kind === 0xB0 && a === 64) {
      if (b >= 64) this.pedals.add(ch);
      else { this.pedals.delete(ch); for (const n of this.sustained) if (n.ch === ch) this.release(n, ms); }
    } else if (kind === 0xB0 && (a === 120 || a === 123)) {
      for (const [k] of this.held) if (k >> 7 === ch) this.held.delete(k);
      for (const n of this.active.values()) if (n.ch === ch) this.release(n, ms);
      this.pedals.delete(ch);
    }
  }
  finish(ms) {
    ms = Math.max(this.last, ms);
    for (const n of this.active.values()) this.release(n, ms);
    this.held.clear(); this.pedals.clear();
    return this.notes;
  }
}

// Quantize note starts and ends, enforcing at least one row per note. The
// quantized intervals are packed again: rounding can make two notes overlap
// even if they did not overlap while playing. A note at an earlier note's
// release row replaces that release (the engine retriggers the voice).
export function midiTakePlan(grid, notes, channel, voices, instrument) {
  const positions = new Map(), free = Array(voices).fill(0);
  let recorded = 0, dropped = 0;
  const cell = (i, ch, fields) => {
    const { order, row } = grid.rows[i];
    if (!positions.has(order)) positions.set(order, new Map());
    positions.get(order).set(`${ch}:${row}`, { channel: ch, row, ...fields });
  };
  for (const n of notes) {
    const start = midiNearestRow(grid, n.start), end = Math.max(start + 1, midiNearestRow(grid, n.end));
    const voice = free.findIndex((r) => r <= start);
    if (voice < 0 || end >= grid.rows.length) { dropped++; continue; }
    free[voice] = end;
    cell(start, channel + voice, { note: n.note, inst: instrument, vol: n.volume });
    cell(end, channel + voice, { off: true });
    recorded++;
  }
  return { positions, patternRows: grid.patternRows, recorded, dropped };
}

// Commit a plan built against the unchanged session song. Shared patterns
// are copied per affected position; otherwise recording in one occurrence
// would change every repeat, including earlier parts of the song.
export function writeMidiTake(session, plan) {
  if (!plan.recorded) return;
  const s = session.song, changes = [...plan.positions.keys()], original = s.order.slice();
  const shared = (p) => original.indexOf(p) !== original.lastIndexOf(p);
  const copies = changes.filter((k) => k < original.length && shared(original[k])).length;
  const extra = Math.max(0, Math.max(...changes) + 1 - original.length);
  if (s.order.length + extra > 256 || s.patterns.length + copies + extra > 65535) throw new Error('No more room for recording patterns.');
  // Check again before taking the undo snapshot: an intervening edit must
  // not be silently overwritten even if the caller failed to cancel.
  for (const [k, cells] of plan.positions) if (k < original.length) {
    const p = s.patterns[original[k]];
    for (const { channel, row } of cells.values())
      if (!p.cells[channel] || row >= p.rows || !cellEmpty(p.cells[channel][row])) throw new Error('The recording target has changed.');
  }
  const patterns = changes.filter((k) => k < original.length && !shared(original[k])).map((k) => original[k]);
  remember(session, 'MIDI recording', { order: true, patterns });
  for (let k = s.order.length; k < original.length + extra; k++) s.order.push(s.patterns.push(newPattern(plan.patternRows, s.channels)) - 1);
  for (const [k, cells] of plan.positions) {
    if (k < original.length && shared(original[k])) s.order[k] = s.patterns.push(deepCopy(s.patterns[original[k]])) - 1;
    const p = s.patterns[s.order[k]];
    for (const { channel, row, ...fields } of cells.values()) p.cells[channel][row] = Object.assign(emptyCell(), fields);
  }
}
