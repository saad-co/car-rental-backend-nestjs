import { describe, expect, it } from "vitest";
import {
  copyOneTimeCharges,
  copyStartDate,
  startAlreadyCharged,
} from "./contract-correction.js";
import { ContractSchedule, ContractStatus } from "./contract.entity.js";

describe("startAlreadyCharged (D120 rule 2)", () => {
  it("is false when no rent was ever posted", () => {
    expect(startAlreadyCharged("2026-01-01", null)).toBe(false);
  });

  it("is true on or before the last posted rent, false after it", () => {
    expect(startAlreadyCharged("2026-11-30", "2026-11-30")).toBe(true);
    expect(startAlreadyCharged("2026-11-20", "2026-11-30")).toBe(true);
    expect(startAlreadyCharged("2026-12-01", "2026-11-30")).toBe(false);
  });
});

describe("copyStartDate", () => {
  const today = "2026-11-30"; // a Monday

  it("after a signed weekly contract: the first billable day with the same weekday", () => {
    // Started on Wednesday 2026-06-03; rent posted up to Wednesday 2026-11-25: next Wednesday is 2026-12-02.
    expect(
      copyStartDate(
        {
          status: ContractStatus.signed,
          schedule: ContractSchedule.weekly,
          startDate: "2026-06-03",
        },
        today,
        "2026-11-25",
      ),
    ).toBe("2026-12-02");
  });

  it("after a signed daily contract: the day after the last posted rent, never before today", () => {
    const daily = {
      status: ContractStatus.signed,
      schedule: ContractSchedule.daily,
      startDate: "2026-06-03",
    };
    expect(copyStartDate(daily, today, "2026-11-30")).toBe("2026-12-01");
    expect(copyStartDate(daily, today, "2026-11-10")).toBe(today);
    expect(copyStartDate(daily, today, null)).toBe(today);
  });

  it("after a voided, declined or expired contract: the same date, unless it is already charged", () => {
    for (const status of [
      ContractStatus.cancelled,
      ContractStatus.declined,
      ContractStatus.expired,
    ]) {
      expect(
        copyStartDate(
          {
            status,
            schedule: ContractSchedule.weekly,
            startDate: "2026-12-07",
          },
          today,
          "2026-11-25",
        ),
      ).toBe("2026-12-07");
      // A first contract with nothing posted keeps a start date in the past (today's behaviour).
      expect(
        copyStartDate(
          { status, schedule: ContractSchedule.daily, startDate: "2026-11-20" },
          today,
          null,
        ),
      ).toBe("2026-11-20");
      // Charged meanwhile: moved to the first billable day.
      expect(
        copyStartDate(
          { status, schedule: ContractSchedule.daily, startDate: "2026-11-20" },
          today,
          "2026-11-30",
        ),
      ).toBe("2026-12-01");
    }
  });
});

describe("copyOneTimeCharges", () => {
  const charges = {
    securityDepositCents: 50_000,
    documentationFeeCents: 9_900,
    insuranceStartFeeCents: 5_000,
    otherOneTimeCents: 1_000,
    holdVehicleCents: 2_000,
  };

  it("sets every one-time charge to 0 after a signed contract (the deposit is never charged again)", () => {
    expect(
      copyOneTimeCharges({ ...charges, status: ContractStatus.signed }),
    ).toEqual({
      securityDepositCents: 0,
      documentationFeeCents: 0,
      insuranceStartFeeCents: 0,
      otherOneTimeCents: 0,
      holdVehicleCents: 0,
    });
  });

  it("copies them unchanged after an unsigned contract", () => {
    expect(
      copyOneTimeCharges({ ...charges, status: ContractStatus.cancelled }),
    ).toEqual(charges);
  });
});
