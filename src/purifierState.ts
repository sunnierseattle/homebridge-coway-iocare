import { Attr, Mode } from './settings.js';

/** A device's /status attributes: codes to values. Most models send numbers,
 *  but Coway's guide warns some send strings. */
export type AttributeMap = Record<string, number | string>;

/** One reading from Coway's iaq-info endpoint. */
export interface IaqReading {
  /** pm25, pm10, pm1, humid, temp, co2, gas or no2; empty when there is no data. */
  pmType?: string;
  iaqValue?: number;
  iaqGrade?: number;
}

/** iaq-info's data: the overall reading, plus one entry per other sensor. */
export interface IaqInfo extends IaqReading {
  iaqList?: IaqReading[];
}

/** What Coway's JSON API says about a device on one poll. */
export interface DeviceSnapshot {
  status: AttributeMap;
  relative?: boolean;
  /** Undefined when iaq-info returned no data. */
  iaq?: IaqInfo;
  /** False when Coway reports the device offline. */
  online: boolean;
}

export type ModeSwitchKey = 'night' | 'rapid' | 'eco';

/** What the device says about itself; each field is undefined when it does not say. */
export interface DeviceCapabilities {
  productName?: string;
  modes?: ModeSwitchKey[];
  light?: LightConvention;
}

/** How a model encodes attribute 0007. See LIGHT_CONVENTIONS below. */
export type LightConvention = 'onOff' | 'mode';

/** One filter as reported by Coway's supplies endpoint. */
export interface FilterReading {
  name: string;
  remainPct: number;
}

export interface PurifierState {
  isOn: boolean;
  autoMode: boolean;
  nightMode: boolean;
  rapidMode: boolean;
  ecoMode: boolean;
  fanSpeed: number;
  manualMode: boolean;
  /** Raw attribute 0007. Its meaning depends on the model's convention. */
  lightRaw?: number;
  /** Undefined when Coway does not report the lock. */
  buttonLock?: boolean;
  online: boolean;
  /** Percent of filter life remaining, or undefined when unreported. */
  preFilterPct?: number;
  max2Pct?: number;
  /** UK and EU models carry a third, odor filter. Undefined elsewhere. */
  odorFilterPct?: number;
  aqGrade?: number;
  /**
   * Always empty: the JSON API does not list a device's modes or light
   * encoding, so the accessory relies on its model table and on values it sees.
   */
  capabilities: DeviceCapabilities;
  pm10?: number;
  pm25?: number;
}

function num(value: number | string | undefined): number | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

const PRE_FILTER = /pre-?filter/i;
const ODOR_FILTER = /odou?r|deodori|carbon/i;

/**
 * Split the supplies list into the filters HomeKit shows. Anything that is not
 * the pre-filter or an odor filter is the main (Max2) filter. Unreported filters
 * stay undefined, so callers can omit the service rather than publish a
 * reassuring and wrong 100%.
 */
function filterLife(
  filters: FilterReading[] = [],
): Pick<PurifierState, 'preFilterPct' | 'max2Pct' | 'odorFilterPct'> {
  const pre = filters.find((f) => PRE_FILTER.test(f.name));
  const odor = filters.find((f) => ODOR_FILTER.test(f.name));
  const main = filters.find((f) => f !== pre && f !== odor);
  return { preFilterPct: pre?.remainPct, max2Pct: main?.remainPct, odorFilterPct: odor?.remainPct };
}

export function parsePurifierState(snapshot: DeviceSnapshot, filters?: FilterReading[]): PurifierState {
  const { status, iaq, online } = snapshot;
  const mode = String(num(status[Attr.MODE]));
  const lock = num(status[Attr.LOCK]);
  const grade = snapshot.relative ? num(status['000E'] ?? status['002F']) : iaq?.iaqGrade;
  const readings = iaq && !snapshot.relative ? [iaq, ...(iaq.iaqList ?? [])] : [];
  const pm = (type: string) => readings.find((r) => r.pmType === type)?.iaqValue;

  return {
    isOn: num(status[Attr.POWER]) === 1,
    // Eco is a second automatic mode. HomeKit's TargetAirPurifierState has only
    // AUTO and MANUAL, so both auto and eco report as AUTO.
    autoMode: mode === Mode.AUTO || mode === Mode.ECO,
    nightMode: mode === Mode.NIGHT,
    rapidMode: mode === Mode.RAPID,
    ecoMode: mode === Mode.ECO,
    manualMode: mode === '0',
    fanSpeed: num(status[Attr.FAN_SPEED]) ?? 0,
    lightRaw: num(status[Attr.LIGHT]),
    buttonLock: lock === undefined ? undefined : lock === 1,
    online,
    ...filterLife(filters),
    aqGrade: grade && [1, 2, 3, 4].includes(grade) ? grade : undefined,
    capabilities: {},
    pm10: pm('pm10'),
    pm25: pm('pm25'),
  };
}

/**
 * The 400S panel offers one airflow ladder, Sleep then Low, Medium and High
 * (its manual: "select the air speed or Sleep mode"), so the HomeKit slider
 * does too: steps 1-4, with 0 for off. Coway models Sleep as a mode (2) that
 * also shares fan level 0 with Auto Quiet. Eco is powered but idle.
 */
export function speedStep(
  s: Pick<PurifierState, 'isOn' | 'nightMode' | 'autoMode' | 'ecoMode' | 'fanSpeed'>,
): number {
  if (!s.isOn || s.ecoMode) {
    return 0;
  }
  if (s.nightMode || (s.autoMode && s.fanSpeed === 0)) {
    return 1;
  }
  return s.fanSpeed > 0 ? Math.min(s.fanSpeed, 3) + 1 : 0;
}

export function currentActivity(s: PurifierState): number {
  // HomeKit INACTIVE, IDLE (automatic standby), PURIFYING_AIR.
  return !s.isOn ? 0 : s.ecoMode ? 1 : 2;
}

/** A speed step as a HomeKit slider position: 25, 50, 75 or 100. */
export function toRotationSpeed(step: number): number {
  return Math.max(0, Math.min(4, step)) * 25;
}

/**
 * Snap a slider value to a step. HAP passes a SET handler the raw value, so
 * scenes saved under the old three-step slider still send 33 and 67; the
 * boundaries keep those on Low and Medium instead of rounding 33 down to Sleep.
 */
export function fromRotationSpeed(percent: number): number {
  if (percent <= 0) {
    return 0;
  }
  if (percent <= 30) {
    return 1;
  }
  if (percent <= 55) {
    return 2;
  }
  return percent <= 80 ? 3 : 4;
}

/**
 * Coway grades air 1 (good) to 4 (very unhealthy); HomeKit uses 1 (excellent)
 * to 5 (poor), with 0 meaning unknown. We skip HomeKit's GOOD (2) so the worst
 * Coway grade still reaches POOR.
 */
export function toAirQuality(grade: number | undefined): number {
  switch (grade) {
  case 1: return 1;
  case 2: return 3;
  case 3: return 4;
  case 4: return 5;
  default: return 0;
  }
}

/**
 * Attribute 0007 carries two contradictory conventions across the range, and a
 * reading of 0 or 2 is valid under both, so they cannot always be told apart.
 *
 *  - `onOff` (verified on the 400S): 2 is on, 0 is off.
 *  - `mode`  (250S, IconS): an enum where 0 is on, 1 is AQI-off, 2 is off and
 *            3 is half-off, which the IconS alone supports.
 */
export function isLightOn(raw: number | undefined, convention: LightConvention): boolean {
  if (raw === undefined) {
    return false;
  }
  return convention === 'onOff' ? raw === 2 : raw !== 2;
}

export function lightCommand(on: boolean, convention: LightConvention): string {
  if (convention === 'onOff') {
    return on ? '2' : '0';
  }
  return on ? '0' : '2';
}

/**
 * Values 1 and 3 exist only under the enum convention, so seeing one is proof.
 * 0 and 2 are ambiguous and yield undefined rather than a guess.
 */
export function detectLightConvention(raw: number | undefined): LightConvention | undefined {
  return raw === 1 || raw === 3 ? 'mode' : undefined;
}

/** A single Coway control call: one attribute, one value. */
export interface Command {
  attribute: string;
  value: string;
}

export function commandMatches(s: PurifierState, { attribute, value }: Command): boolean {
  switch (attribute) {
  case Attr.POWER: return s.isOn === (value === '1');
  case Attr.FAN_SPEED: return s.isOn && s.manualMode && s.fanSpeed === Number(value);
  case Attr.MODE:
    return s.isOn && (value === Mode.AUTO ? s.autoMode : value === Mode.NIGHT ? s.nightMode
      : value === Mode.RAPID ? s.rapidMode : value === Mode.ECO && s.ecoMode);
  case Attr.LIGHT: return s.lightRaw === Number(value);
  case Attr.LOCK: return s.buttonLock === (value === '1');
  default: return false;
  }
}

/**
 * Coway silently ignores a fan-speed or mode command sent to a powered-off
 * unit, which made the HomeKit slider look broken. These build the full command
 * sequence, prepending a power-on where one is needed. Order matters: the unit
 * must be on before the setting it enables.
 */
export const commandsFor = {
  speed(isOn: boolean, percent: number): Command[] {
    const step = fromRotationSpeed(percent);
    if (step === 0) {
      return [{ attribute: Attr.POWER, value: '0' }];
    }
    const cmds: Command[] = [];
    if (!isOn) {
      cmds.push({ attribute: Attr.POWER, value: '1' });
    }
    // Sleep is a mode, not a fan level; a fan command is what leaves it.
    cmds.push(step === 1
      ? { attribute: Attr.MODE, value: Mode.NIGHT }
      : { attribute: Attr.FAN_SPEED, value: String(step - 1) });
    return cmds;
  },

  mode(isOn: boolean, mode: string): Command[] {
    const cmds: Command[] = [];
    if (!isOn) {
      cmds.push({ attribute: Attr.POWER, value: '1' });
    }
    cmds.push({ attribute: Attr.MODE, value: mode });
    return cmds;
  },
};
