import { describe, expect, it } from 'vitest';

import {
  parsePurifierState,
  toAirQuality,
  toRotationSpeed,
  fromRotationSpeed,
  speedStep,
  isLightOn,
  lightCommand,
  detectLightConvention,
  commandsFor,
  commandMatches,
} from './purifierState.js';

describe('parsePurifierState', () => {
  // A model with concentration readings and a reported lock.
  const base = {
    status: { '0001': 1, '0002': 2, '0003': 0, '0007': 0, '0008': 0, '000A': 2, '0024': 1 },
    iaq: { pmType: 'pm10', iaqValue: 25, iaqGrade: 1, iaqList: [] },
    online: true,
  };

  it('decodes power, mode flags and lock', () => {
    const s = parsePurifierState(base);
    expect(s.isOn).toBe(true);
    expect(s.nightMode).toBe(true);
    expect(s.autoMode).toBe(false);
    // Light meaning is model-dependent now, so the raw value is what's parsed.
    expect(s.lightRaw).toBe(0);
    expect(isLightOn(s.lightRaw, 'onOff')).toBe(false);
    expect(s.buttonLock).toBe(true);
  });

  it('accepts attribute values sent as strings, which the API allows on some models', () => {
    const s = parsePurifierState({ ...base, status: { '0001': '1', '0002': '1', '0003': '3', '0007': '2' } });
    expect(s).toMatchObject({ isOn: true, autoMode: true, fanSpeed: 3, lightRaw: 2 });
  });

  it('reports the raw fan level, leaving night mode to its own flag', () => {
    // Coway reports fan 0 in night mode; speedStep, not the parser, places it.
    expect(parsePurifierState(base)).toMatchObject({ fanSpeed: 0, nightMode: true });
    expect(parsePurifierState({ ...base, status: { ...base.status, '0002': 0, '0003': 3 } }).fanSpeed).toBe(3);
  });

  it('leaves the lock undefined when the model does not report it', () => {
    const status: Record<string, number> = { ...base.status };
    delete status['0024'];
    expect(parsePurifierState({ ...base, status }).buttonLock).toBeUndefined();
    expect(parsePurifierState({ ...base, status: { ...status, '0024': 0 } }).buttonLock).toBe(false);
  });

  it('treats eco as an automatic mode, since HomeKit has only auto/manual', () => {
    expect(parsePurifierState({ ...base, status: { ...base.status, '0002': 6 } }).autoMode).toBe(true);
    expect(parsePurifierState({ ...base, status: { ...base.status, '0002': 1 } }).autoMode).toBe(true);
    expect(parsePurifierState({ ...base, status: { ...base.status, '0002': 5 } }).autoMode).toBe(false);
  });

  it('verifies speed only in Manual and accepts automatic Eco as Auto', () => {
    const speed = { attribute: '0003', value: '2' };
    const auto = { attribute: '0002', value: '1' };
    const reading = (mode: number) => parsePurifierState({
      ...base, status: { ...base.status, '0002': mode, '0003': 2 },
    });
    expect(commandMatches(reading(1), speed)).toBe(false);
    expect(commandMatches(reading(0), speed)).toBe(true);
    expect(commandMatches(reading(6), auto)).toBe(true);
    expect(commandMatches(reading(2), auto)).toBe(false);
  });

  it('carries the online flag through', () => {
    expect(parsePurifierState(base).online).toBe(true);
    expect(parsePurifierState({ ...base, online: false }).online).toBe(false);
  });

  it('reads the overall air quality grade and its PM reading', () => {
    expect(parsePurifierState(base)).toMatchObject({ aqGrade: 1, pm10: 25, pm25: undefined });
  });

  it('finds readings for other sensors in iaqList', () => {
    const s = parsePurifierState({ ...base, iaq: {
      pmType: 'pm25', iaqValue: 8, iaqGrade: 2, iaqList: [{ pmType: 'pm10', iaqValue: 14 }, { pmType: 'humid', iaqValue: 40 }],
    } });
    expect(s).toMatchObject({ aqGrade: 2, pm25: 8, pm10: 14 });
  });

  it('leaves air quality unknown when iaq-info returned nothing', () => {
    expect(parsePurifierState({ ...base, iaq: undefined })).toMatchObject({ aqGrade: undefined, pm10: undefined });
  });

  it('reports no capabilities, since the JSON API does not list them', () => {
    // The accessory falls back to its per-model table when the device says nothing.
    expect(parsePurifierState(base).capabilities).toEqual({});
  });
});

describe('speed steps: Sleep, Low, Medium, High', () => {
  const st = (o: Partial<{ nightMode: boolean; fanSpeed: number }>) => ({
    isOn: true, nightMode: false, autoMode: false, ecoMode: false, fanSpeed: 0, ...o,
  });

  it('places Sleep below the three fan speeds, as the 400S panel does', () => {
    expect(speedStep(st({ nightMode: true }))).toBe(1);
    expect(speedStep(st({ fanSpeed: 1 }))).toBe(2);
    expect(speedStep(st({ fanSpeed: 2 }))).toBe(3);
    expect(speedStep(st({ fanSpeed: 3 }))).toBe(4);
    expect(speedStep(st({}))).toBe(0);
  });

  it('spreads the four steps evenly across the HomeKit slider', () => {
    expect([0, 1, 2, 3, 4].map(toRotationSpeed)).toEqual([0, 25, 50, 75, 100]);
  });

  it('round-trips every step', () => {
    for (const step of [1, 2, 3, 4]) {
      expect(fromRotationSpeed(toRotationSpeed(step))).toBe(step);
    }
  });

  it('keeps scenes saved with the old three-step slider on the speed they meant', () => {
    // HAP hands SET handlers the raw value, so a scene saved at 33% or 67%
    // still arrives as 33 or 67: those must stay Low and Medium, not Sleep.
    expect(fromRotationSpeed(33)).toBe(2);
    expect(fromRotationSpeed(66.667)).toBe(3);
    expect(fromRotationSpeed(67)).toBe(3);
  });

  it('snaps any other position to a step, and 0 to off', () => {
    expect([0, 1, 30, 31, 55, 56, 80, 81, 100].map(fromRotationSpeed)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
  });
});

describe('toAirQuality', () => {
  it('maps Coway grades 1-4 onto the HomeKit 1-5 scale', () => {
    expect(toAirQuality(1)).toBe(1); // EXCELLENT
    expect(toAirQuality(2)).toBe(3); // FAIR
    expect(toAirQuality(3)).toBe(4); // INFERIOR
    expect(toAirQuality(4)).toBe(5); // POOR
  });

  it('reports UNKNOWN rather than guessing when the grade is missing or unexpected', () => {
    expect(toAirQuality(undefined)).toBe(0);
    expect(toAirQuality(99)).toBe(0);
  });
});

describe('filter life, from Coway\'s supplies endpoint', () => {
  const snapshot = { status: { '0001': 1, '0002': 1 }, online: true };

  it('matches the pre-filter by name and treats the other supply as the main filter', () => {
    const s = parsePurifierState(snapshot, [
      { name: 'Max2 Filter', remainPct: 55 },
      { name: 'Pre-Filter', remainPct: 90 },
    ]);
    expect(s.preFilterPct).toBe(90);
    expect(s.max2Pct).toBe(55);
  });

  it('reports the odor filter that UK and EU models carry, without mistaking it for the main filter', () => {
    const s = parsePurifierState(snapshot, [
      { name: 'Pre-Filter', remainPct: 90 },
      { name: 'Deodorization Filter', remainPct: 75 },
      { name: 'Max2 Filter', remainPct: 55 },
    ]);
    expect(s).toMatchObject({ preFilterPct: 90, max2Pct: 55, odorFilterPct: 75 });
  });

  it('leaves every filter undefined when the endpoint returned nothing', () => {
    // Undefined lets the accessory omit the service rather than claim 100%.
    expect(parsePurifierState(snapshot, [])).toMatchObject(
      { preFilterPct: undefined, max2Pct: undefined, odorFilterPct: undefined });
    expect(parsePurifierState(snapshot).max2Pct).toBeUndefined();
  });
});

describe('light conventions', () => {
  it('reads the verified 400S convention, where 2 is on', () => {
    expect(isLightOn(2, 'onOff')).toBe(true);
    expect(isLightOn(0, 'onOff')).toBe(false);
  });

  it('reads the 250S/IconS enum convention, where 0 is on and 2 is off', () => {
    expect(isLightOn(0, 'mode')).toBe(true);
    expect(isLightOn(2, 'mode')).toBe(false);
    expect(isLightOn(3, 'mode')).toBe(true); // half-off is still lit
  });

  it('emits the right value for each convention when switching on', () => {
    expect(lightCommand(true, 'onOff')).toBe('2');
    expect(lightCommand(false, 'onOff')).toBe('0');
    expect(lightCommand(true, 'mode')).toBe('0');
    expect(lightCommand(false, 'mode')).toBe('2');
  });

  it('detects the enum convention from values only it can produce', () => {
    // 0 and 2 are ambiguous; 1 (AQI-off) and 3 (half-off) are not.
    expect(detectLightConvention(1)).toBe('mode');
    expect(detectLightConvention(3)).toBe('mode');
    expect(detectLightConvention(0)).toBeUndefined();
    expect(detectLightConvention(2)).toBeUndefined();
  });
});

describe('commandsFor — powering on implicitly', () => {
  it('turns the unit on before setting a speed, when it is off', () => {
    // Coway ignores a fan-speed command on a powered-off unit, so the HomeKit
    // slider appeared to do nothing.
    expect(commandsFor.speed(false, 100)).toEqual([
      { attribute: '0001', value: '1' },
      { attribute: '0003', value: '3' },
    ]);
  });

  it('selects Sleep through the mode attribute, since it is not a fan speed', () => {
    // Verified on a 400S: mode 2 enters Sleep; a fan command leaves it.
    expect(commandsFor.speed(true, 25)).toEqual([{ attribute: '0002', value: '2' }]);
    expect(commandsFor.speed(false, 25)).toEqual([
      { attribute: '0001', value: '1' },
      { attribute: '0002', value: '2' },
    ]);
  });

  it('does not resend power when the unit is already on', () => {
    expect(commandsFor.speed(true, 33)).toEqual([{ attribute: '0003', value: '1' }]);
  });

  it('treats speed 0 as power off, and never pairs it with a fan command', () => {
    expect(commandsFor.speed(true, 0)).toEqual([{ attribute: '0001', value: '0' }]);
    expect(commandsFor.speed(false, 0)).toEqual([{ attribute: '0001', value: '0' }]);
  });

  it('powers on before selecting a mode, when the unit is off', () => {
    expect(commandsFor.mode(false, '2')).toEqual([
      { attribute: '0001', value: '1' },
      { attribute: '0002', value: '2' },
    ]);
  });

  it('sends the mode alone when the unit is already on', () => {
    expect(commandsFor.mode(true, '1')).toEqual([{ attribute: '0002', value: '1' }]);
  });

  it('orders power before the setting it enables', () => {
    // Ordering matters: Coway drops the second command if the unit is still off.
    const [first] = commandsFor.speed(false, 66);
    expect(first.attribute).toBe('0001');
  });
});
