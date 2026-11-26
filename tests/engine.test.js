'use strict';

// The control logic of one zone: detection, baseline, stopping, afterrun.

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../smart_ventilation/app/engine');

const MIN = engine.MIN;
const T0 = Date.parse('2026-10-20T06:00:00Z');

// A history at a steady level for the last hour, then optional extra samples.
function steady(level, extra = []) {
  const h = [];
  for (let m = -90; m <= 0; m += 10) engine.addSample(h, T0 + m * MIN, level, T0);
  for (const [m, v] of extra) engine.addSample(h, T0 + m * MIN, v, T0 + m * MIN);
  return h;
}

function input(history, minutes, extra = {}) {
  return { now: T0 + minutes * MIN, humidity: { history, ok: true }, temperature: null, reference: null, ...extra };
}

test('a fast rise starts a boost and freezes the baseline', () => {
  const h = steady(55, [[1, 58], [3, 64]]);
  const st = engine.newZoneState(T0);
  const { change } = engine.evaluateZone({}, st, input(h, 3));
  assert.equal(st.state, 'boost');
  assert.equal(change.to, 'boost');
  assert.match(st.reason, /Shower detected: \+9/);
  assert.equal(st.baseline, 55);
});

test('a slow rise does not count as a shower', () => {
  const h = steady(55, [[2, 57], [10, 59], [20, 61], [30, 63]]);
  const st = engine.newZoneState(T0);
  for (const m of [2, 10, 20, 30]) engine.evaluateZone({}, st, input(h, m));
  assert.equal(st.state, 'idle');
});

test('the boost stops at baseline + margin, but not before the minimum time', () => {
  const h = steady(55, [[1, 70], [3, 57]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1));
  assert.equal(st.state, 'boost');
  engine.evaluateZone({}, st, input(h, 3)); // 57 ≤ 58, but only 2 of 5 minutes
  assert.equal(st.state, 'boost');
  engine.evaluateZone({}, st, input(h, 6));
  assert.equal(st.state, 'afterrun');
  assert.match(st.reason, /baseline 55/);
});

test('afterrun ends after its time; a new rise during afterrun boosts again', () => {
  const h = steady(55, [[1, 70], [6, 57]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1));
  engine.evaluateZone({}, st, input(h, 6));
  assert.equal(st.state, 'afterrun');
  engine.evaluateZone({}, st, input(h, 10));
  assert.equal(st.state, 'afterrun');
  engine.evaluateZone({}, st, input(h, 11));
  assert.equal(st.state, 'idle');
  assert.equal(st.baseline, null);

  const h2 = steady(55, [[1, 70], [6, 57], [8, 66]]);
  const st2 = engine.newZoneState(T0);
  engine.evaluateZone({}, st2, input(h2, 1));
  engine.evaluateZone({}, st2, input(h2, 6));
  engine.evaluateZone({}, st2, input(h2, 8));
  assert.equal(st2.state, 'boost');
  assert.equal(st2.baseline, 55, 'the original baseline is kept');
});

test('the maximum boost time ends a boost, and the absolute trigger then waits', () => {
  const h = steady(80, [[1, 90]]);
  const st = engine.newZoneState(T0);
  const cfg = { maxBoostMin: 20, afterrunMin: 5 };
  engine.evaluateZone(cfg, st, input(h, 1));
  assert.equal(st.state, 'boost');
  engine.evaluateZone(cfg, st, input(h, 21));
  assert.equal(st.state, 'afterrun');
  assert.match(st.reason, /Maximum boost time/);
  engine.evaluateZone(cfg, st, input(h, 27));
  assert.equal(st.state, 'idle', 'still 90%, but no new boost from the absolute trigger');
  engine.addSample(h, T0 + 40 * MIN, 70, T0 + 40 * MIN);
  engine.evaluateZone(cfg, st, input(h, 40));
  assert.equal(st.absLatch, false, 'clearly below the trigger again');
});

test('the absolute trigger is a safety net', () => {
  const h = steady(84, [[20, 86]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({ riseThreshold: 20 }, st, input(h, 20));
  assert.equal(st.state, 'boost');
  assert.match(st.reason, /above 85%/);
});

test('a rise in the whole house (reference) is not a shower', () => {
  const h = steady(55, [[1, 60], [3, 64]]);
  const ref = steady(50, [[1, 54], [3, 58]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 3, { reference: { history: ref } }));
  assert.equal(st.state, 'idle', '+9 in the room, +8 in the house: only +1 own rise');
});

test('a boost also stops near the reference', () => {
  // Humid day: the house went up to 60% during the shower, the room was at 50%.
  const h = steady(50, [[1, 75], [10, 62]]);
  const ref = steady(50, [[5, 60]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1, { reference: { history: ref } }));
  assert.equal(st.state, 'boost');
  engine.evaluateZone({}, st, input(h, 10, { reference: { history: ref } }));
  assert.equal(st.state, 'afterrun');
  assert.match(st.reason, /reference 60/);
});

test('with the temperature check on, a rise without warmth is ignored', () => {
  const h = steady(55, [[3, 65]]);
  const temp = steady(21, [[3, 21.3]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({ confirmWithTemperature: true }, st, input(h, 3, { temperature: { history: temp } }));
  assert.equal(st.state, 'idle');
  const warm = steady(21, [[3, 22.5]]);
  engine.evaluateZone({ confirmWithTemperature: true }, st, input(h, 3, { temperature: { history: warm } }));
  assert.equal(st.state, 'boost');
});

test('a sensor problem sends the zone back to rest, and it recovers', () => {
  const h = steady(55, [[1, 70]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1));
  assert.equal(st.state, 'boost');
  engine.evaluateZone({}, st, { now: T0 + 2 * MIN, humidity: { history: h, ok: false, problem: 'sensor.x is unavailable' } });
  assert.equal(st.state, 'fault');
  assert.equal(st.reason, 'sensor.x is unavailable');
  engine.evaluateZone({}, st, input(h, 3));
  assert.notEqual(st.state, 'fault');
});

test('a stale 99.7% reading keeps boost and the original baseline, even past the maximum (#11)', () => {
  const h = steady(75, [[1, 86], [3, 99.7]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 3));
  const boostStart = st.boostStart;
  for (const minutes of [64, 124, 184]) {
    engine.evaluateZone({}, st, input(h, minutes, { humidity: { history: h, ok: false, stale: true, problem: 'No reading for 120 min' } }));
    assert.equal(st.state, 'boost');
    assert.equal(st.baseline, 75);
    assert.equal(st.boostStart, boostStart);
    assert.equal(st.trigger, 'shower');
    assert.match(st.reason, /keeping boost/);
    assert.equal(engine.zoneFigures({}, st, input(h, minutes)).baselineFrozen, true);
  }
  engine.addSample(h, T0 + 185 * MIN, 76);
  engine.evaluateZone({}, st, input(h, 185));
  assert.equal(st.state, 'afterrun');
  assert.equal(st.sensorProblem, null);
  assert.equal(st.baseline, 75, 'still frozen during afterrun');
  engine.evaluateZone({}, st, input(h, 190));
  assert.equal(st.state, 'idle');
});

test('a stale reading keeps afterrun and its baseline until reports return (#11)', () => {
  const h = steady(75, [[1, 90], [6, 77]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1));
  engine.evaluateZone({}, st, input(h, 6));
  assert.equal(st.state, 'afterrun');
  engine.evaluateZone({}, st, input(h, 130, { humidity: { history: h, ok: false, stale: true, problem: 'Sensor silent' } }));
  assert.equal(st.state, 'afterrun');
  assert.equal(st.baseline, 75);
  assert.match(st.reason, /Sensor silent; keeping afterrun/);
  engine.addSample(h, T0 + 131 * MIN, 77);
  engine.evaluateZone({}, st, input(h, 131));
  assert.equal(st.state, 'idle');
});

test('an old high reading in idle ventilates, but is not counted as a shower (#11)', () => {
  const st = engine.newZoneState(T0);
  const h = steady(99.7);
  const { change } = engine.evaluateZone({}, st, input(h, 130, { humidity: { history: h, ok: false, stale: true } }));
  assert.equal(st.state, 'boost');
  assert.equal(change.trigger, 'sensor-hold');
  assert.ok(st.sensorProblem);
});

test('old low readings and unusable readings still fault; Off overrides a sensor hold (#11)', () => {
  const h = steady(55);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 130, { humidity: { history: h, ok: false, stale: true } }));
  assert.equal(st.state, 'fault');
  engine.evaluateZone({}, st, input(h, 131, { humidity: { history: [], ok: false, stale: true } }));
  assert.equal(st.state, 'fault', 'no numeric value to keep ventilating on');
  const wet = steady(99.7);
  engine.evaluateZone({}, st, input(wet, 132, { humidity: { history: wet, ok: false, stale: true } }));
  assert.equal(st.state, 'boost');
  st.mode = 'off';
  engine.evaluateZone({}, st, input(wet, 133, { humidity: { history: wet, ok: false, stale: true } }));
  assert.equal(st.state, 'off');
  assert.equal(st.sensorProblem, null);
});

test('history helpers: a value counts until the next sample, old samples are dropped', () => {
  const h = [];
  engine.addSample(h, 0, 50, 0);
  engine.addSample(h, 10 * MIN, 60, 10 * MIN);
  assert.equal(engine.valueAt(h, 5 * MIN), 50);
  assert.equal(engine.riseInWindow(h, 12 * MIN, 1 * MIN), 0, '60 held through the whole window');
  assert.equal(engine.riseInWindow(h, 12 * MIN, 5 * MIN), 10);
  engine.addSample(h, 5 * 60 * MIN, 55, 5 * 60 * MIN);
  assert.equal(h.length, 2, 'keeps one sample before the 3-hour cutoff');
  assert.equal(engine.median([3, 1, 2]), 2);
  assert.equal(engine.median([1, 2, 3, 4]), 2.5);
});

test('a boost knows what started it: a shower (fast rise) or the safety net (humid)', () => {
  const h = steady(55, [[3, 65]]);
  const st = engine.newZoneState(T0);
  const { change } = engine.evaluateZone({}, st, input(h, 3));
  assert.equal(st.trigger, 'shower');
  assert.equal(change.trigger, 'shower');
  const h2 = steady(84, [[20, 86]]);
  const st2 = engine.newZoneState(T0);
  const r2 = engine.evaluateZone({ riseThreshold: 20 }, st2, input(h2, 20));
  assert.equal(st2.trigger, 'humid');
  assert.equal(r2.change.trigger, 'humid');
});

test('mode Off: the zone asks for nothing, also during a shower; Auto brings it back', () => {
  const h = steady(55, [[3, 70]]);
  const st = engine.newZoneState(T0);
  st.mode = 'off';
  engine.evaluateZone({}, st, input(h, 3));
  assert.equal(st.state, 'off');
  st.mode = 'auto';
  engine.evaluateZone({}, st, input(h, 4));
  assert.equal(st.state, 'boost', 'the rise is still within the window: a shower');
});

test('mode Boost: a boost by hand for the maximum time, then back to Auto', () => {
  const h = steady(55);
  const st = engine.newZoneState(T0);
  st.mode = 'boost';
  const { change } = engine.evaluateZone({ maxBoostMin: 30 }, st, input(h, 1));
  assert.equal(st.state, 'boost');
  assert.equal(st.trigger, 'manual');
  assert.equal(change.trigger, 'manual');
  engine.evaluateZone({ maxBoostMin: 30 }, st, input(h, 20));
  assert.equal(st.state, 'boost', 'no stop at baseline during a boost by hand');
  engine.evaluateZone({ maxBoostMin: 30 }, st, input(h, 31));
  assert.equal(st.state, 'afterrun');
  assert.equal(st.mode, 'auto');
});

test('mode Boost works without a humidity reading; back to Auto stops it', () => {
  const st = engine.newZoneState(T0);
  st.mode = 'boost';
  engine.evaluateZone({}, st, { now: T0, humidity: { history: [], ok: false, problem: 'sensor gone' } });
  assert.equal(st.state, 'boost');
  st.mode = 'auto';
  engine.evaluateZone({}, st, input(steady(55), 2));
  assert.equal(st.state, 'afterrun');
  assert.match(st.reason, /stopped/);
});

test('a room whose normal level is above the absolute trigger does not boost again and again', () => {
  // Seen in real use (issue #3): baseline 84.5 %, trigger 85 %, room stays at
  // 87 %. The boost stopped "back to normal" and the safety net started a new
  // one 30 s later, all day.
  const h = steady(84.5, [[1, 87]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1));
  assert.equal(st.state, 'boost');
  assert.equal(st.trigger, 'humid');
  engine.evaluateZone({}, st, input(h, 7));
  assert.equal(st.state, 'afterrun');
  assert.equal(st.absLatch, true, 'the safety net waits');
  for (const m of [8, 10, 12, 20, 30]) engine.evaluateZone({}, st, input(h, m));
  assert.equal(st.state, 'idle', 'no new boost from the safety net');
  // A real shower still counts.
  engine.addSample(h, T0 + 31 * MIN, 90, T0 + 31 * MIN);
  engine.addSample(h, T0 + 33 * MIN, 96, T0 + 33 * MIN);
  engine.evaluateZone({}, st, input(h, 33));
  assert.equal(st.state, 'boost');
  assert.equal(st.trigger, 'shower');
  // Once clearly drier, the safety net works again.
  const st2 = engine.newZoneState(T0);
  st2.absLatch = true;
  engine.evaluateZone({}, st2, input(steady(80), 0));
  assert.equal(st2.absLatch, false);
});

test('a boost from the safety net becomes a shower when the fast rise follows soon after (issue #6)', () => {
  const h = steady(82.8, [[1, 88.9]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 1));
  assert.equal(st.trigger, 'humid', 'only +6.1: the safety net starts it');
  const boostStart = st.boostStart;
  const baseline = st.baseline;
  engine.addSample(h, T0 + 1.5 * MIN, 92.6, T0 + 1.5 * MIN);
  const r = engine.evaluateZone({}, st, input(h, 1.5));
  assert.deepEqual(r.retrigger, { trigger: 'shower', reason: st.reason });
  assert.equal(r.change, null, 'still the same boost');
  assert.equal(st.state, 'boost');
  assert.equal(st.trigger, 'shower');
  assert.match(st.reason, /Shower detected: \+9\.8/);
  assert.equal(st.boostStart, boostStart);
  assert.equal(st.baseline, baseline);
  // Only once.
  assert.equal(engine.evaluateZone({}, st, input(h, 2)).retrigger, undefined);
});

test('a boost from the safety net stays a safety-net boost without a fast rise, or when the rise comes too late', () => {
  const slow = steady(84, [[1, 86], [3, 87], [6, 88]]);
  const a = engine.newZoneState(T0);
  for (const m of [1, 3, 6]) engine.evaluateZone({}, a, input(slow, m));
  assert.equal(a.trigger, 'humid');
  const late = steady(84, [[1, 86], [8, 87], [9, 96]]);
  const b = engine.newZoneState(T0);
  for (const m of [1, 8, 9]) engine.evaluateZone({ minBoostMin: 30 }, b, input(late, m));
  assert.equal(b.state, 'boost');
  assert.equal(b.trigger, 'humid', 'after the rise window the start stays as it was');
});

// ---------------------------------------------------------------------------
// Dew point
// ---------------------------------------------------------------------------

test('the dew point from temperature and humidity (Magnus)', () => {
  assert.equal(Math.round(engine.dewPoint(17.5, 63.89) * 10) / 10, 10.6);
  assert.equal(engine.dewPoint(20, 100), 20);
  assert.equal(engine.dewPoint(20, 0), null);
  assert.equal(engine.dewPoint(null, 50), null);
  const dp = engine.dewPointHistory(steady(55), steady(20, [[2, 21]]));
  assert.ok(dp.length > 1);
  assert.ok(engine.valueAt(dp, T0 + 2 * MIN) > engine.valueAt(dp, T0));
});

test('a room that cools down: the humidity rises, the dew point does not', () => {
  // 20 °C at 55 % and 16 °C at 70.7 % hold the same water vapour.
  const h = steady(55, [[3, 70.7]]);
  const temp = steady(20, [[3, 16]]);
  const byHumidity = engine.newZoneState(T0);
  engine.evaluateZone({}, byHumidity, input(h, 3, { temperature: { history: temp } }));
  assert.equal(byHumidity.state, 'boost', 'on humidity this looks like a shower');
  const byDewPoint = engine.newZoneState(T0);
  engine.evaluateZone({ detectOn: 'dewpoint' }, byDewPoint, input(h, 3, { temperature: { history: temp } }));
  assert.equal(byDewPoint.state, 'idle', 'on the dew point it is not');
});

test('a shower on the dew point starts a boost', () => {
  const h = steady(55, [[3, 75]]);
  const temp = steady(20, [[3, 22]]);
  const st = engine.newZoneState(T0);
  const { change } = engine.evaluateZone({ detectOn: 'dewpoint' }, st, input(h, 3, { temperature: { history: temp } }));
  assert.equal(st.state, 'boost');
  assert.equal(change.trigger, 'shower');
  assert.match(st.reason, /dew point \+6\.7 °C/);
  // Stopping still uses the humidity baseline.
  assert.equal(st.baseline, 55);
});

test('the dew point rise trigger is a setting', () => {
  const h = steady(55, [[3, 75]]);
  const temp = steady(20, [[3, 22]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({ detectOn: 'dewpoint', dewPointRise: 8 }, st, input(h, 3, { temperature: { history: temp } }));
  assert.equal(st.state, 'idle');
});

test('dew point detection without a temperature sensor uses the humidity', () => {
  const h = steady(55, [[1, 58], [3, 64]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({ detectOn: 'dewpoint' }, st, input(h, 3));
  assert.equal(st.state, 'boost');
  assert.match(st.reason, /\+9 points/);
});

test('the figures show the dew point when there is a temperature sensor', () => {
  const h = steady(64);
  const temp = steady(17.5);
  const st = engine.newZoneState(T0);
  let f = engine.zoneFigures({}, st, input(h, 0, { temperature: { history: temp } }));
  assert.equal(f.dewPoint, 10.6);
  assert.equal(f.dewPointRise, 0);
  assert.equal(f.detectOn, 'humidity');
  f = engine.zoneFigures({ detectOn: 'dewpoint' }, st, input(h, 0, { temperature: { history: temp } }));
  assert.equal(f.detectOn, 'dewpoint');
  f = engine.zoneFigures({}, st, input(h, 0));
  assert.equal(f.dewPoint, null);
});

test('after a long bath the safety net comes back when the room is drying (7 Nov 2026)', () => {
  // A bath: the boost runs its maximum time and stops at 98.6 %, still wet.
  // The room then stays at 83-88 %, never below 82 %, and a second bath
  // followed. Before, the safety-net lock stayed on and that bath was missed.
  const h = steady(67.6, [[2, 75], [4, 82]]);
  const st = engine.newZoneState(T0);
  engine.evaluateZone({}, st, input(h, 4));
  assert.equal(st.state, 'boost');
  for (let m = 10; m <= 64; m += 2) {
    engine.addSample(h, T0 + m * MIN, 98.6, T0 + m * MIN);
    engine.evaluateZone({}, st, input(h, m));
  }
  assert.equal(st.state, 'afterrun');
  assert.match(st.reason, /Maximum boost time/);
  assert.equal(st.absLatch, true);
  assert.equal(st.absLatchAt, 98.6);
  // Drying a little, but not yet the stop margin: still locked.
  engine.addSample(h, T0 + 66 * MIN, 96, T0 + 66 * MIN);
  engine.evaluateZone({}, st, input(h, 66));
  assert.equal(st.absLatch, true);
  assert.equal(st.state, 'afterrun');
  // Clearly drier than at the lock, but still above the trigger: the safety
  // net works again and the room gets another boost.
  engine.addSample(h, T0 + 68 * MIN, 88.5, T0 + 68 * MIN);
  engine.evaluateZone({}, st, input(h, 68));
  assert.equal(st.absLatch, false);
  assert.equal(st.absLatchAt, null);
  assert.equal(st.state, 'boost');
  assert.equal(st.trigger, 'humid');
});

test('a room that is simply humid stays locked', () => {
  const st = engine.newZoneState(T0);
  st.absLatch = true;
  st.absLatchAt = 87;
  for (const m of [0, 10, 20]) engine.evaluateZone({}, st, input(steady(86.5), m));
  assert.equal(st.absLatch, true);
  assert.equal(st.state, 'idle');
  // An old saved lock without a level only opens below the trigger.
  const old = engine.newZoneState(T0);
  old.absLatch = true;
  engine.evaluateZone({}, old, input(steady(83), 0));
  assert.equal(old.absLatch, true);
});

test('a broken sensor: boost by hand still works, with its afterrun (#12)', () => {
  const broken = (m) => ({ now: T0 + m * MIN, humidity: { history: [], ok: false, problem: 'sensor.badkamer is unavailable' }, temperature: null, reference: null });
  const cfg = { maxBoostMin: 30, afterrunMin: 5 };
  const st = engine.newZoneState(T0);
  engine.evaluateZone(cfg, st, broken(0));
  assert.equal(st.state, 'fault');
  st.mode = 'boost';
  engine.evaluateZone(cfg, st, broken(1));
  assert.equal(st.state, 'boost');
  assert.equal(st.trigger, 'manual');
  engine.evaluateZone(cfg, st, broken(20));
  assert.equal(st.state, 'boost', 'the boost by hand keeps going without a sensor');
  engine.evaluateZone(cfg, st, broken(31));
  assert.equal(st.state, 'afterrun');
  engine.evaluateZone(cfg, st, broken(33));
  assert.equal(st.state, 'afterrun', 'the afterrun runs, the sensor is still broken');
  assert.match(st.reason, /Afterrun after boost by hand/);
  engine.evaluateZone(cfg, st, broken(37));
  assert.equal(st.state, 'fault', 'after the afterrun: back to the sensor problem');
  assert.equal(st.trigger, null);
});

test('a broken sensor: Auto during a boost by hand gives the afterrun, Off stops at once (#12)', () => {
  const broken = (m) => ({ now: T0 + m * MIN, humidity: { history: [], ok: false, problem: 'unavailable' }, temperature: null, reference: null });
  const st = engine.newZoneState(T0);
  st.mode = 'boost';
  engine.evaluateZone({}, st, broken(0));
  st.mode = 'auto';
  engine.evaluateZone({}, st, broken(5));
  assert.equal(st.state, 'afterrun');
  engine.evaluateZone({}, st, broken(6));
  assert.equal(st.state, 'afterrun');
  st.mode = 'off';
  engine.evaluateZone({}, st, broken(7));
  assert.equal(st.state, 'off');
});
