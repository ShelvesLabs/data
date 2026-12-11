import { describe, expect, it } from "vitest";
import { systemClock, zoneClock } from "../src/index";
import { manualClock } from "../src/testing/index";

describe("the system clock", () => {
  it("reads the wall time, the zone's name and the offset", () => {
    const clock = systemClock();
    expect(Math.abs(clock.now() - Date.now())).toBeLessThan(1_000);
    expect(clock.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(clock.offsetMinutes(0)).toBe(-new Date(0).getTimezoneOffset());
  });
});

describe("a zone's clock", () => {
  it("reads the wall time and the named zone's offset at each instant", () => {
    const clock = zoneClock("Europe/Lisbon");
    expect(Math.abs(clock.now() - Date.now())).toBeLessThan(1_000);
    expect(clock.timeZone).toBe("Europe/Lisbon");
    expect(clock.offsetMinutes(Date.UTC(2026, 0, 15, 12))).toBe(0);
    expect(clock.offsetMinutes(Date.UTC(2026, 6, 15, 12))).toBe(60);
    expect(zoneClock("Asia/Kolkata").offsetMinutes(Date.UTC(2026, 0, 1, 23, 59, 59))).toBe(330);
    expect(zoneClock("America/Sao_Paulo").offsetMinutes(0)).toBe(-180);
  });

  it("refuses a zone the platform does not know", () => {
    expect(() => zoneClock("Nowhere/None")).toThrow(RangeError);
  });
});

describe("the manual clock", () => {
  it("moves only when told", () => {
    const clock = manualClock({ at: 100 });
    clock.advance(50);
    expect(clock.now()).toBe(150);
    clock.set(10);
    expect(clock.now()).toBe(10);
  });

  it("reports a fixed offset or one per instant, and the zone only when given", () => {
    const newYear = Date.UTC(2026, 0, 1);
    const sao = manualClock({ timeZone: "America/Sao_Paulo", offsetMinutes: -180 });
    expect([sao.timeZone, sao.offsetMinutes(newYear)]).toEqual(["America/Sao_Paulo", -180]);
    const berlin = manualClock({ offsetMinutes: (at) => (at < newYear ? 60 : 120) });
    expect([berlin.timeZone, berlin.offsetMinutes(0), berlin.offsetMinutes(newYear)]).toEqual([
      undefined,
      60,
      120,
    ]);
    expect(manualClock().offsetMinutes(0)).toBe(0);
  });
});
