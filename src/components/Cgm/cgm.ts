/**
 * Continuous glucose monitoring (CGM) metrics, from FHIR Observations.
 *
 * Two inputs are understood, as the HL7 CGM implementation guide
 * (https://build.fhir.org/ig/HL7/cgm/) profiles them:
 *
 * - **Sensor readings**: one Observation per reading, LOINC 99504-3 (mg/dL) or
 *   105272-9 (mmol/L). Every metric is computed from these.
 * - **Summaries**: one Observation per metric for a reporting period: times in
 *   ranges (106793-3, five percentage components), mean glucose (97507-8 or
 *   105273-7), GMI (97506-0), coefficient of variation (104638-2), days of wear
 *   (104636-6) and sensor active percentage (104637-4).
 *
 * Readings win when both are present, since everything else is derived from
 * them. Ranges and goals are the international consensus ones (Battelino et
 * al., Diabetes Care 2019;42:1593), which the guide's five bands also follow.
 *
 * Kept free of React so it can be tested and reused on its own.
 */
import type { Observation } from "fhir/r4";

// -----------------------------------------------------------------------------
// Codes and ranges
// -----------------------------------------------------------------------------

export const CGM_LOINC = {
    readingMgdl          : "99504-3",
    readingMmol          : "105272-9",
    timesInRanges        : "106793-3",
    timeVeryLow          : "104642-4",
    timeLow              : "104641-6",
    timeInTarget         : "97510-2",
    timeHigh             : "104640-8",
    timeVeryHigh         : "104639-0",
    meanMgdl             : "97507-8",
    meanMmol             : "105273-7",
    gmi                  : "97506-0",
    coefficientOfVariation: "104638-2",
    daysOfWear           : "104636-6",
    sensorActivePercent  : "104637-4",
} as const;

/** mg/dL per mmol/L for glucose. */
export const MGDL_PER_MMOL = 18.016;

export type CgmBandKey = "veryLow" | "low" | "target" | "high" | "veryHigh";

export interface CgmBand {
    key  : CgmBandKey;
    label: string;
    /** Inclusive lower bound in mg/dL; null for the open bottom band. */
    lowMgdl : number | null;
    /** Inclusive upper bound in mg/dL; null for the open top band. */
    highMgdl: number | null;
    /** The summary component that carries this band. */
    loinc: string;
}

/** The five consensus bands, from very low to very high. */
export const CGM_BANDS: readonly CgmBand[] = [
    { key: "veryLow" , label: "Very low" , lowMgdl: null, highMgdl: 53  , loinc: CGM_LOINC.timeVeryLow  },
    { key: "low"     , label: "Low"      , lowMgdl: 54  , highMgdl: 69  , loinc: CGM_LOINC.timeLow      },
    { key: "target"  , label: "In range" , lowMgdl: 70  , highMgdl: 180 , loinc: CGM_LOINC.timeInTarget },
    { key: "high"    , label: "High"     , lowMgdl: 181 , highMgdl: 250 , loinc: CGM_LOINC.timeHigh     },
    { key: "veryHigh", label: "Very high", lowMgdl: 251 , highMgdl: null, loinc: CGM_LOINC.timeVeryHigh },
];

/** A consensus time-in-ranges goal: the summed share of `bands` compared with `percent`. */
export interface CgmRangeGoal {
    label  : string;
    bands  : CgmBandKey[];
    op     : "<" | ">";
    percent: number;
}

/**
 * The five consensus goals, as the standard AGP report states them. Low and
 * high have no goal of their own: theirs include the very low and very high
 * bands.
 */
export const CGM_RANGE_GOALS: readonly CgmRangeGoal[] = [
    { label: "Very high"          , bands: ["veryHigh"]        , op: "<", percent: 5  },
    { label: "High + very high"   , bands: ["high", "veryHigh"], op: "<", percent: 25 },
    { label: "In range"           , bands: ["target"]          , op: ">", percent: 70 },
    { label: "Low + very low"     , bands: ["low", "veryLow"]  , op: "<", percent: 4  },
    { label: "Very low"           , bands: ["veryLow"]         , op: "<", percent: 1  },
];

/** Consensus goals for the other metrics. */
export const CGM_GOALS = {
    /** Coefficient of variation, percent: at or under this is "stable". */
    cv         : 36,
    /** Sensor active time, percent, for the metrics to be reliable. */
    activeTime : 70,
    /** Days of data, for the metrics to be reliable. */
    days       : 14,
} as const;

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/** One sensor reading, normalized to mg/dL. */
export interface CgmReading {
    time : number;
    mgdl : number;
    /** The Observation it came from. */
    source?: Observation;
}

export interface CgmMetrics {
    /** Where the numbers came from. */
    basis: "readings" | "summary";
    /** Reporting period, ms since epoch; null when the data does not say. */
    start: number | null;
    end  : number | null;
    /** Percent of time in each band. Absent when the data does not carry them. */
    timeInRanges?: Record<CgmBandKey, number>;
    meanMgdl?: number;
    gmi?     : number;
    /** Coefficient of variation, percent. */
    cv?      : number;
    /** Standard deviation, mg/dL. Readings only. */
    sdMgdl?  : number;
    /** Percent of the period the sensor reported. */
    activePercent?: number;
    /** Days the period spans (summary: days of wear). */
    days?    : number;
    /** Number of readings. Readings only. */
    readingCount?: number;
    /** The Observations behind the numbers, for provenance. */
    sources: Observation[];
}

export interface CgmProfilePoint {
    /** Minutes after midnight, the bin's start. */
    minute: number;
    p5 : number;
    p25: number;
    p50: number;
    p75: number;
    p95: number;
    count: number;
}

// -----------------------------------------------------------------------------
// Readings
// -----------------------------------------------------------------------------

function hasCode(obs: Observation, code: string): boolean {
    return (obs.code?.coding ?? []).some(c => c.code === code);
}

function effectiveTime(obs: Observation): number {
    const value = obs.effectiveDateTime ?? obs.effectiveInstant ?? obs.effectivePeriod?.start ?? obs.issued;
    return value ? Date.parse(value) : NaN;
}

/** Sensor readings among `observations`, in mg/dL, oldest first. */
export function cgmReadings(observations: Observation[]): CgmReading[] {
    const out: CgmReading[] = [];
    for (const obs of observations) {
        const mgdl = hasCode(obs, CGM_LOINC.readingMgdl);
        const mmol = hasCode(obs, CGM_LOINC.readingMmol);
        const value = obs.valueQuantity?.value;
        const time  = effectiveTime(obs);
        if ((!mgdl && !mmol) || typeof value !== "number" || !Number.isFinite(time)) continue;
        out.push({ time, mgdl: mmol ? value * MGDL_PER_MMOL : value, source: obs });
    }
    return out.sort((a, b) => a.time - b.time);
}

/** Which band a glucose value falls in. Values are compared after rounding, as meters report whole mg/dL. */
export function bandFor(mgdl: number): CgmBandKey {
    const v = Math.round(mgdl);
    if (v < 54)  return "veryLow";
    if (v < 70)  return "low";
    if (v <= 180) return "target";
    if (v <= 250) return "high";
    return "veryHigh";
}

/** Glucose management indicator (Bergenstal et al. 2018), percent, from mean glucose in mg/dL. */
export function gmiFromMean(meanMgdl: number): number {
    return 3.31 + 0.02392 * meanMgdl;
}

function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

/**
 * Metrics computed from readings over `[start, end]` (defaults: the readings'
 * own extent). Time in ranges is the share of readings in each band, which
 * equals the share of time for a sensor reporting at a fixed interval.
 * `intervalMinutes` is that interval, used only for sensor active time.
 */
export function metricsFromReadings(
    readings: CgmReading[],
    { start, end, intervalMinutes = 5 }: { start?: number; end?: number; intervalMinutes?: number } = {}
): CgmMetrics | null {
    const from = start ?? readings[0]?.time;
    const to   = end   ?? readings.at(-1)?.time;
    const inPeriod = readings.filter(r => (from === undefined || r.time >= from) && (to === undefined || r.time <= to));
    if (!inPeriod.length || from === undefined || to === undefined) return null;

    const counts: Record<CgmBandKey, number> = { veryLow: 0, low: 0, target: 0, high: 0, veryHigh: 0 };
    let sum = 0;
    for (const r of inPeriod) {
        counts[bandFor(r.mgdl)]++;
        sum += r.mgdl;
    }
    const n    = inPeriod.length;
    const mean = sum / n;
    const sd   = n > 1 ? Math.sqrt(inPeriod.reduce((acc, r) => acc + (r.mgdl - mean) ** 2, 0) / (n - 1)) : 0;

    const timeInRanges = Object.fromEntries(
        CGM_BANDS.map(b => [b.key, round1((counts[b.key] / n) * 100)])
    ) as Record<CgmBandKey, number>;

    const spanMinutes = (to - from) / 60_000;
    const expected    = Math.floor(spanMinutes / intervalMinutes) + 1;

    return {
        basis: "readings",
        start: from,
        end  : to,
        timeInRanges,
        meanMgdl     : round1(mean),
        gmi          : round1(gmiFromMean(mean)),
        cv           : mean > 0 ? round1((sd / mean) * 100) : undefined,
        sdMgdl       : round1(sd),
        activePercent: round1(Math.min(100, (n / expected) * 100)),
        days         : round1(spanMinutes / 1440),
        readingCount : n,
        sources      : inPeriod.flatMap(r => (r.source ? [r.source] : [])),
    };
}

// -----------------------------------------------------------------------------
// Summaries
// -----------------------------------------------------------------------------

function period(obs: Observation): { start: number | null; end: number | null } {
    const start = obs.effectivePeriod?.start ? Date.parse(obs.effectivePeriod.start) : null;
    const end   = obs.effectivePeriod?.end   ? Date.parse(obs.effectivePeriod.end)
        : obs.effectiveDateTime ? Date.parse(obs.effectiveDateTime) : null;
    return { start, end };
}

/** The most recent Observation with `code`, by period end (or effective time). */
function latest(observations: Observation[], code: string): Observation | undefined {
    return observations
        .filter(o => hasCode(o, code))
        .sort((a, b) => (period(b).end ?? 0) - (period(a).end ?? 0))[0];
}

/**
 * Metrics from the most recent CGM summary Observations. The times-in-ranges
 * Observation sets the period; the other metrics are taken from the latest
 * Observation of each kind. Returns null when there is no summary at all.
 */
export function metricsFromSummaries(observations: Observation[]): CgmMetrics | null {
    const tir    = latest(observations, CGM_LOINC.timesInRanges);
    const meanMg = latest(observations, CGM_LOINC.meanMgdl);
    const meanMm = latest(observations, CGM_LOINC.meanMmol);
    const gmi    = latest(observations, CGM_LOINC.gmi);
    const cv     = latest(observations, CGM_LOINC.coefficientOfVariation);
    const wear   = latest(observations, CGM_LOINC.daysOfWear);
    const active = latest(observations, CGM_LOINC.sensorActivePercent);

    const sources = [tir, meanMg ?? meanMm, gmi, cv, wear, active].filter((o): o is Observation => !!o);
    if (!sources.length) return null;

    let timeInRanges: Record<CgmBandKey, number> | undefined;
    if (tir) {
        const entries = CGM_BANDS.map(band => {
            const component = (tir.component ?? []).find(c => (c.code?.coding ?? []).some(x => x.code === band.loinc));
            return [band.key, component?.valueQuantity?.value] as const;
        });
        if (entries.every(([, v]) => typeof v === "number")) {
            timeInRanges = Object.fromEntries(entries) as Record<CgmBandKey, number>;
        }
    }

    const meanMgdl = meanMg?.valueQuantity?.value
        ?? (meanMm?.valueQuantity?.value !== undefined ? round1(meanMm.valueQuantity.value * MGDL_PER_MMOL) : undefined);

    const anchor = period(tir ?? sources[0]);

    return {
        basis: "summary",
        start: anchor.start,
        end  : anchor.end,
        timeInRanges,
        meanMgdl,
        gmi          : gmi?.valueQuantity?.value,
        cv           : cv?.valueQuantity?.value,
        activePercent: active?.valueQuantity?.value,
        days         : wear?.valueQuantity?.value,
        sources,
    };
}

/**
 * The metrics to show for `observations`: computed from sensor readings when
 * there are any (within `start`/`end` if given), otherwise read from the
 * latest summaries. Null when the record has no CGM data.
 */
export function cgmMetrics(
    observations: Observation[],
    options: { start?: number; end?: number; intervalMinutes?: number } = {}
): CgmMetrics | null {
    const readings = cgmReadings(observations);
    return readings.length ? metricsFromReadings(readings, options) : metricsFromSummaries(observations);
}

// -----------------------------------------------------------------------------
// Daily profile
// -----------------------------------------------------------------------------

/** The `p`th percentile (0–100) of sorted values, by linear interpolation. */
export function percentile(sorted: number[], p: number): number {
    if (!sorted.length) return NaN;
    const idx = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * The ambulatory glucose profile: readings folded onto one day and summarized
 * per `binMinutes` bin as the 5th, 25th, 50th, 75th and 95th percentiles.
 * Bins without readings are left out. Time of day is local to the viewer.
 */
export function dailyProfile(readings: CgmReading[], binMinutes = 60): CgmProfilePoint[] {
    const bins = new Map<number, number[]>();
    for (const r of readings) {
        const d = new Date(r.time);
        const minute = Math.floor((d.getHours() * 60 + d.getMinutes()) / binMinutes) * binMinutes;
        (bins.get(minute) ?? bins.set(minute, []).get(minute)!).push(r.mgdl);
    }
    return [...bins.entries()]
        .sort(([a], [b]) => a - b)
        .map(([minute, values]) => {
            const sorted = values.sort((a, b) => a - b);
            return {
                minute,
                p5 : percentile(sorted, 5),
                p25: percentile(sorted, 25),
                p50: percentile(sorted, 50),
                p75: percentile(sorted, 75),
                p95: percentile(sorted, 95),
                count: sorted.length,
            };
        });
}

export interface CgmGoalCheck extends CgmRangeGoal {
    /** The summed share of the goal's bands, percent. */
    value: number;
    met  : boolean;
}

/** Each consensus goal checked against `timeInRanges`. */
export function checkRangeGoals(timeInRanges: Record<CgmBandKey, number>): CgmGoalCheck[] {
    return CGM_RANGE_GOALS.map(goal => {
        const value = round1(goal.bands.reduce((sum, key) => sum + (timeInRanges[key] ?? 0), 0));
        return { ...goal, value, met: goal.op === "<" ? value < goal.percent : value > goal.percent };
    });
}
