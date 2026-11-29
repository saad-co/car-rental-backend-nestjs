import { describe, expect, it } from "vitest";
import { withoutVehicleYear } from "../common/vehicle-text.js";
import { FLEET_VEHICLES } from "./fleet-vehicles.js";

describe("FLEET_VEHICLES (D119)", () => {
  it("lists the 42 vehicles of the masterlist", () => {
    expect(FLEET_VEHICLES).toHaveLength(42);
  });

  it("holds no model year in any model text", () => {
    for (const vehicle of FLEET_VEHICLES) {
      expect(vehicle.model).not.toMatch(/\b(19|20)\d{2}\b/);
      expect(withoutVehicleYear(vehicle.model)).toBe(vehicle.model);
      expect(vehicle.model.trim()).not.toBe("");
    }
  });

  it("still tells vehicles apart by VIN", () => {
    const vins = FLEET_VEHICLES.map((vehicle) => vehicle.vin).filter(Boolean);
    expect(new Set(vins).size).toBe(vins.length);
  });
});
