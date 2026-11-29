import { describe, expect, it } from "vitest";
import {
  withoutVehicleYear,
  withoutVehicleYearOrNull,
} from "./vehicle-text.js";

describe("withoutVehicleYear (D119)", () => {
  it.each([
    ["2012 Toyota Prius Hybrid III", "Toyota Prius Hybrid III"],
    ["2016 Toyota Prius Hybrid", "Toyota Prius Hybrid"],
    ["  1999 Honda Civic  ", "Honda Civic"],
    ["Toyota Camry 2023", "Toyota Camry"],
    ["2021 Toyota Camry 2021", "Toyota Camry"],
  ])("removes the year from %j", (text, expected) => {
    expect(withoutVehicleYear(text)).toBe(expected);
  });

  it.each([
    "Toyota Prius Hybrid",
    "Chevrolet Silverado 2500",
    "Ford F-150",
    "Honda Civic 1.8 LX",
    "2015Toyota",
    "Honda 3000",
    "",
  ])("leaves %j alone", (text) => {
    expect(withoutVehicleYear(text)).toBe(text);
  });

  it("does not remove the middle of a text, and a year alone becomes empty", () => {
    expect(withoutVehicleYear("Toyota 2015 Prius")).toBe("Toyota 2015 Prius");
    expect(withoutVehicleYear("2015")).toBe("");
  });

  it("keeps null as null", () => {
    expect(withoutVehicleYearOrNull(null)).toBeNull();
    expect(withoutVehicleYearOrNull("2020 Kia Niro")).toBe("Kia Niro");
  });
});
