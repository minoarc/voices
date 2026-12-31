// SPDX-License-Identifier: GPL-3.0-only
// Live MIDI takes use only synthetic MIDI messages, no device required.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import R from '../src/index.js';

const session = R.apiSession(), s = session.song, api = R.buildApi({ session });
await api.setCells({ pattern: 0, cells: [{ row: 0, channel: 0, note: 48, effect: 'F', param: 100 },
  { row: 3, channel: 0, before: [{ command: 'TEMPO', bpm: 200 }] }] });
await api.setOrder({ order: [0, 0], loop: 0 });
assert.equal(R.midiEmptyChannels(s, 0), 0);
assert.equal(R.midiEmptyChannels(s, 1), 3);
s.voices[3] = 0;
assert.equal(R.midiEmptyChannels(s, 1), 2, 'aliased voices are not offered');
s.voices[3] = 3;
const grid = R.midiRecordGrid(s, 1, 2);
assert.deepEqual(grid.rows.slice(0, 3), [
  { order: 1, row: 2, ms: 0 }, { order: 1, row: 3, ms: 150 }, { order: 1, row: 4, ms: 225 },
]);
assert.equal(R.midiNearestRow(grid, 74), 0);
assert.equal(R.midiNearestRow(grid, 75), 1);
assert.equal(R.midiNearestRow(grid, 200), 2);

const monitored = [], take = new R.MidiTake(2, (n, on) => monitored.push([n.note, n.voice, on]), 1);
take.message([0x90, 50, 127], 0); // excluded input channel
take.message([0x91, 60, 127], 0);
take.message([0x91, 64, 64], 5);
take.message([0x91, 67, 80], 6); // no more voices
take.message([0xB1, 64, 127], 20);
take.message([0x81, 60, 1], 40);
take.message([0x91, 64, 0], 50); // velocity-zero note off
take.message([0x81, 67, 0], 60); // dropped key's off cannot cut a voice
take.message([0xB1, 64, 0], 151);
take.message([0x91, 67, 100], 152);
take.finish(230);
assert.equal(take.dropped, 1);
assert.deepEqual(take.notes.map((n) => [n.note, n.volume, n.start, n.end]), [[60, 255, 0, 151], [64, 129, 5, 151], [67, 201, 152, 230]]);
assert.deepEqual(monitored, [[60, 0, true], [64, 1, true], [60, 0, false], [64, 1, false], [67, 0, true], [67, 0, false]]);
const before = R.writeSong(s), undoCount = session.undo.length, plan = R.midiTakePlan(grid, take.notes, 1, 2, 0);
assert.equal(plan.recorded, 3); assert.equal(plan.dropped, 0);
R.writeMidiTake(session, plan);
assert.equal(session.undo.length, undoCount + 1);
assert.deepEqual(s.order, [0, 1]); assert.equal(s.loop, 0); assert.equal(s.patterns[0].cells[1][2], null);
assert.equal(s.patterns[1].cells[1][2].note, 60); assert.equal(s.patterns[1].cells[2][2].note, 64);
assert.equal(s.patterns[1].cells[1][3].note, 67, 'a retrigger replaces the release on the same row');
assert.equal(s.patterns[1].cells[2][3].off, true);
assert.equal(s.patterns[1].cells[1][4].off, true);
const b = R.writeSong(s), roundtrip = R.readSong(b.buffer);
assert.deepEqual(roundtrip.patterns[1].cells.slice(1), s.patterns[1].cells.slice(1));
assert.equal(R.undoStep(session), 'MIDI recording'); assert.deepEqual(R.writeSong(s), before);

// A take that begins near the end of the last pattern extends the order;
// even held notes are closed on Finish, and the extension undoes cleanly.
const extended = R.apiSession(), g = R.midiRecordGrid(extended.song, 0, 63);
const t = new R.MidiTake(1);
t.message([0x90, 69, 100], 0); t.finish(180);
const p = R.midiTakePlan(g, t.notes, 0, 1, 0);
R.writeMidiTake(extended, p);
assert.deepEqual(extended.song.order, [0, 1]);
assert.equal(extended.song.patterns[0].cells[0][63].note, 69);
assert.equal(extended.song.patterns[1].cells[0][1].off, true);
assert.equal(R.undoStep(extended), 'MIDI recording'); assert.deepEqual(extended.song.order, [0]);
assert.equal(extended.song.patterns[0].cells[0][63], null);

// Quick taps on one quantized row, repeated key-ons, all-notes-off and
// independent MIDI channels carrying the same pitch.
const rapid = new R.MidiTake(2);
rapid.message([0x90, 60, 100], 0); rapid.message([0x91, 60, 100], 1);
rapid.message([0x90, 60, 100], 2); rapid.message([0xB1, 123, 0], 3);
rapid.message([0xB0, 120, 0], 4); rapid.finish(5);
assert.deepEqual(rapid.notes.map((n) => n.end), [2, 3, 4]);
const q = R.midiTakePlan(R.midiRecordGrid(extended.song, 0, 0), rapid.notes, 0, 2, 0);
assert.equal(q.recorded, 2); assert.equal(q.dropped, 1);
R.writeMidiTake(extended, q);
assert.equal(extended.song.patterns[0].cells[0][1].off, true);
assert.equal(extended.song.patterns[0].cells[1][1].off, true);
const engine = await R.soundEngine(await fs.readFile(new URL('../engine/player.wasm', import.meta.url)));
const play = await R.renderPlay(engine, extended.song, { seconds: 0.3 });
assert.ok(play.left.some((x) => Math.abs(x) > 0.001), 'recorded cells play through the native engine');
// The page's controller, with stand-ins for the browser's MIDI and audio
// ports. No external package or physical keyboard needed. Run the actual
// controller functions, not a second implementation of their logic.
{
  const html = await fs.readFile(new URL('../page/index.html', import.meta.url), 'utf8');
  const script = html.slice(html.indexOf('// ---------------------------------------------------------------- live MIDI'), html.indexOf('// ---------------------------------------------------------------- editing'));
  class Element extends EventTarget {
    value = ''; open = false; checked = false; disabled = false;
    replaceChildren(...children) { this.children = children; this.value = children[0]?.value || ''; }
    add() {} focus() {} showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
  }
  class Input extends EventTarget {
    id = 'test'; name = 'Test keyboard'; state = 'connected'; opened = false;
    async open() { this.opened = true; return this; }
    async close() { this.opened = false; return this; }
    send(data, timeStamp) {
      const e = new Event('midimessage');
      Object.defineProperties(e, { data: { value: Uint8Array.from(data) }, timeStamp: { value: timeStamp } });
      this.dispatchEvent(e);
    }
  }
  const el = new Map(), $ = (id) => { if (!el.has(id)) el.set(id, new Element()); return el.get(id); };
  $('midi-channel').value = '-1';
  $('midi-backing').checked = true;
  const input = new Input(), access = { inputs: new Map([[input.id, input]]), onstatechange: null };
  const S = R.apiSession(), sent = [], loads = [];
  let time = 1000, status = '', disconnected = 0;
  const context = vm.createContext({ R, S, song: S.song, cur: { order: 0, row: 0, ch: 0, inst: 0 }, $, midiAccess: null, midiRun: null, midiConnecting: false,
    navigator: { requestMIDIAccess: async (opts) => { assert.equal(opts.sysex, false); return access; } },
    document: { createElement: () => new Element() }, Option: class {},
    performance: { now: () => time }, setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {},
    engine: async () => true, audioNode: async () => ({ port: { postMessage: (m) => sent.push(m) }, disconnect: () => disconnected++ }),
    audioReply: async () => {}, ctx: { currentTime: 0, destination: {}, createGain: () => ({ gain: {}, connect() {}, disconnect() {} }) },
    stop() {}, haltAudio() {}, load: (b, start) => loads.push([b, start]), status: (s) => { status = s; }, songChanged() {},
  });
  vm.runInContext(script, context);
  const run = (code) => vm.runInContext(code, context);
  run('openMidi()'); assert.ok($('midi-record').disabled);
  await run('connectMidi()'); assert.equal($('midi-input').value, input.id); assert.equal($('midi-record').disabled, false);
  await run('startMidi()'); assert.ok(input.opened); assert.equal(loads.length, 1);
  assert.ok($('midi-status').textContent.startsWith('Recording'));
  input.send([0x90, 60, 100], 1000); input.send([0x90, 64, 80], 1001);
  assert.equal(S.song.patterns[0].cells[0][0], null, 'the draft does not touch the song');
  time = 1240; input.send([0x80, 60, 0], time); run('endMidi(true)');
  assert.equal(S.song.patterns[0].cells[0][0].note, 60); assert.equal(S.song.patterns[0].cells[1][0].note, 64);
  assert.equal(S.song.patterns[0].cells[0][2].off, true); assert.equal(S.song.patterns[0].cells[1][2].off, true);
  assert.equal(disconnected, 1); assert.equal(input.opened, false); assert.match(status, /Recorded 2 notes/);
  assert.deepEqual(sent.map((m) => [m.note, m.on]), [[60, true], [64, true], [60, false], [64, false]]);
  assert.equal(R.undoStep(S), 'MIDI recording');
  time = 2000; run('openMidi()'); await run('startMidi()'); input.send([0x90, 69, 100], time);
  run('endMidi(false)'); assert.equal(S.undo.length, 0); assert.equal(S.song.patterns[0].cells[0][0], null);
  run('openMidi()'); await run('startMidi()'); input.send([0x90, 69, 100], time);
  input.state = 'disconnected'; time += 120; access.onstatechange();
  assert.match(status, /MIDI device disconnected. Recorded 1 note/); assert.equal(S.song.patterns[0].cells[0][1].off, true);
  assert.equal(input.opened, false); assert.equal($('midi-dialog').open, false);
}
console.log('Live MIDI recording tests passed.');
