import { describe, expect, it } from "vitest";
import type { Observation } from "fhir/r4";
import {
    CGM_LOINC, MGDL_PER_MMOL, bandFor, cgmMetrics, cgmReadings, checkRangeGoals,
    dailyProfile, gmiFromMean, metricsFromReadings, metricsFromSummaries, percentile,
} from "./cgm";

function reading(time: string, value: number, code: string = CGM_LOINC.readingMgdl): Observation {
    return {
        resourceType: "Observation", status: "final",
        code: { coding: [{ system: "http://loinc.org", code }] },
        effectiveDateTime: time,
        valueQuantity: { value, unit: code === CGM_LOINC.readingMmol ? "mmol/L" : "mg/dL" },
    };
}

function summary(code: string, value: number | undefined, extra: Partial<Observation> = {}): Observation {
    return {
        resourceType: "Observation", status: "final",
        code: { coding: [{ system: "http://loinc.org", code }] },
        effectivePeriod: { start: "2024-05-01", end: "2024-05-31" },
        ...(value === undefined ? {} : { valueQuantity: { value } }),
        ...extra,
    };
}

/** Readings every 5 minutes from `start`, one per value. */
function series(start: string, values: number[]): Observation[] {
    const t0 = Date.parse(start);
    return values.map((v, i) => reading(new Date(t0 + i * 5 * 60_000).toISOString(), v));
}

describe("bandFor", () => {
    it("puts each consensus edge in the right band", () => {
        expect(bandFor(53)).toBe("veryLow");
        expect(bandFor(54)).toBe("low");
        expect(bandFor(69)).toBe("low");
        expect(bandFor(70)).toBe("target");
        expect(bandFor(180)).toBe("target");
        expect(bandFor(181)).toBe("high");
        expect(bandFor(250)).toBe("high");
        expect(bandFor(251)).toBe("veryHigh");
    });

    it("rounds before comparing, as meters report whole mg/dL", () => {
        expect(bandFor(180.4)).toBe("target");
        expect(bandFor(69.6)).toBe("target");
    });
});

describe("gmiFromMean", () => {
    it("follows Bergenstal 2018", () => {
        // 154 mg/dL is the textbook GMI 7.0%.
        expect(gmiFromMean(154)).toBeCloseTo(6.99, 2);
    });
});

describe("cgmReadings", () => {
    it("keeps only sensor readings, converts mmol/L and sorts by time", () => {
        const out = cgmReadings([
            reading("2024-05-01T01:00:00Z", 10, CGM_LOINC.readingMmol),
            reading("2024-05-01T00:00:00Z", 100),
            summary(CGM_LOINC.meanMgdl, 150),
        ]);
        expect(out.map(r => Math.round(r.mgdl))).toEqual([100, Math.round(10 * MGDL_PER_MMOL)]);
    });
});

describe("metricsFromReadings", () => {
    const obs = series("2024-05-01T00:00:00Z", [50, 60, 100, 100, 100, 100, 100, 200, 300, 100]);
    const metrics = metricsFromReadings(cgmReadings(obs))!;

    it("computes the share of readings in each band", () => {
        expect(metrics.timeInRanges).toEqual({ veryLow: 10, low: 10, target: 60, high: 10, veryHigh: 10 });
    });

    it("computes mean, GMI, SD and CV", () => {
        expect(metrics.meanMgdl).toBe(121);
        expect(metrics.gmi).toBeCloseTo(gmiFromMean(121), 1);
        expect(metrics.sdMgdl).toBeGreaterThan(0);
        expect(metrics.cv).toBeCloseTo((metrics.sdMgdl! / 121) * 100, 0);
    });

    it("reports full sensor coverage for readings every 5 minutes", () => {
        expect(metrics.activePercent).toBe(100);
        expect(metrics.readingCount).toBe(10);
        expect(metrics.basis).toBe("readings");
    });

    it("lowers sensor coverage when readings are missing", () => {
        const sparse = cgmReadings(obs).filter((_, i) => i % 2 === 0);
        expect(metricsFromReadings(sparse)!.activePercent).toBeLessThan(60);
    });

    it("limits to the given period and returns null when it is empty", () => {
        const readings = cgmReadings(obs);
        const firstTwo = metricsFromReadings(readings, { end: readings[1].time })!;
        expect(firstTwo.readingCount).toBe(2);
        expect(metricsFromReadings(readings, { start: Date.parse("2030-01-01") })).toBeNull();
    });
});

describe("metricsFromSummaries", () => {
    const tir = summary(CGM_LOINC.timesInRanges, undefined, {
        component: [
            [CGM_LOINC.timeVeryLow, 3], [CGM_LOINC.timeLow, 8], [CGM_LOINC.timeInTarget, 65],
            [CGM_LOINC.timeHigh, 20], [CGM_LOINC.timeVeryHigh, 4],
        ].map(([code, value]) => ({
            code: { coding: [{ system: "http://loinc.org", code: code as string }] },
            valueQuantity: { value: value as number, unit: "%" },
        })),
    });

    it("reads the HL7 CGM summary example", () => {
        const metrics = metricsFromSummaries([
            tir,
            summary(CGM_LOINC.gmi, 6.8),
            summary(CGM_LOINC.coefficientOfVariation, 34),
            summary(CGM_LOINC.daysOfWear, 28),
            summary(CGM_LOINC.sensorActivePercent, 95),
            summary(CGM_LOINC.meanMmol, 8),
        ])!;
        expect(metrics.basis).toBe("summary");
        expect(metrics.timeInRanges).toEqual({ veryLow: 3, low: 8, target: 65, high: 20, veryHigh: 4 });
        expect(metrics.gmi).toBe(6.8);
        expect(metrics.cv).toBe(34);
        expect(metrics.days).toBe(28);
        expect(metrics.activePercent).toBe(95);
        expect(metrics.meanMgdl).toBeCloseTo(8 * MGDL_PER_MMOL, 0);
        expect(metrics.start).toBe(Date.parse("2024-05-01"));
        expect(metrics.sources).toHaveLength(6);
    });

    it("handles a mean-only record, as the T1D synthetic cohort has", () => {
        const metrics = metricsFromSummaries([
            { ...summary(CGM_LOINC.meanMgdl, 180), effectivePeriod: undefined, effectiveDateTime: "2026-06-26T23:06:05Z" },
        ])!;
        expect(metrics.meanMgdl).toBe(180);
        expect(metrics.timeInRanges).toBeUndefined();
    });

    it("returns null with no CGM data", () => {
        expect(metricsFromSummaries([summary("8867-4", 70)])).toBeNull();
    });
});

describe("cgmMetrics", () => {
    it("prefers readings over summaries", () => {
        const obs = [...series("2024-05-01T00:00:00Z", [100, 120]), summary(CGM_LOINC.meanMgdl, 250)];
        expect(cgmMetrics(obs)!.basis).toBe("readings");
        expect(cgmMetrics(obs)!.meanMgdl).toBe(110);
    });
});

describe("checkRangeGoals", () => {
    it("sums the combined bands, as the AGP report does", () => {
        const checks = checkRangeGoals({ veryLow: 0.5, low: 3, target: 72, high: 20, veryHigh: 4.5 });
        const byLabel = Object.fromEntries(checks.map(c => [c.label, c]));
        expect(byLabel["Low + very low"]).toMatchObject({ value: 3.5, met: true });
        expect(byLabel["High + very high"]).toMatchObject({ value: 24.5, met: true });
        expect(byLabel["In range"].met).toBe(true);
        expect(checkRangeGoals({ veryLow: 2, low: 3, target: 60, high: 30, veryHigh: 5 }).filter(c => !c.met))
            .toHaveLength(5);
    });
});

describe("percentile and dailyProfile", () => {
    it("interpolates percentiles", () => {
        expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
        expect(percentile([10, 20], 25)).toBe(12.5);
        expect(percentile([], 50)).toBeNaN();
    });

    it("folds readings onto one day by local hour", () => {
        const day = (d: number, h: number, v: number) => reading(new Date(2024, 4, d, h, 10).toISOString(), v);
        const profile = dailyProfile(cgmReadings([day(1, 8, 100), day(2, 8, 200), day(1, 9, 150)]));
        expect(profile.map(p => p.minute)).toEqual([480, 540]);
        expect(profile[0]).toMatchObject({ p50: 150, count: 2 });
    });
});
