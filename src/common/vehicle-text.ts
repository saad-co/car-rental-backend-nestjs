/**
 * A vehicle's model text without its model year (D119): "2015 Toyota Prius Hybrid" → "Toyota Prius Hybrid". Drivers
 * complained about being given old cars, so the year is never shown to them (contract PDF, texts, the photo page,
 * the report). Only a standalone 1900-2099 at the start or at the end is removed ("Silverado 2500" and "F-150" are
 * untouched). The stored text keeps whatever was typed; this is applied wherever the text leaves the system.
 */
export function withoutVehicleYear(text: string): string {
  return text
    .replace(/^\s*(?:19|20)\d{2}(?=\s|$)\s*/, "")
    .replace(/\s*(?<=\s|^)(?:19|20)\d{2}\s*$/, "")
    .trim();
}

/** {@link withoutVehicleYear} for a text that may be missing: null stays null. */
export function withoutVehicleYearOrNull(text: string | null): string | null {
  return text === null ? null : withoutVehicleYear(text);
}
