import { billableFromDay, firstRentDate } from "./contract-ledger.js";
import { ContractSchedule, ContractStatus } from "./contract.entity.js";

/**
 * The rules of the contract correction flow (D120, the client's answers in section 6 of the 2026-11-28 revisions spec).
 * Pure functions: the service applies them under its locks.
 */

/** A contract that is still waiting: a draft, or one sent and not finished. A driver has at most one (D120 rule 1). */
export const PENDING_STATUSES: readonly ContractStatus[] = [
  ContractStatus.draft,
  ContractStatus.sent,
  ContractStatus.viewed,
];

/** Statuses that can be voided: sent to the driver and not finished. */
export const VOIDABLE_STATUSES: readonly ContractStatus[] = [
  ContractStatus.sent,
  ContractStatus.viewed,
];

/** True when a contract starting on `startDate` would start on a day whose rent is already posted (D120 rule 2). */
export function startAlreadyCharged(
  startDate: string,
  lastPostedRent: string | null,
): boolean {
  return lastPostedRent !== null && startDate <= lastPostedRent;
}

/**
 * The start date of a new draft copied from `source`. After a **signed** contract it is the first day that can still be
 * billed (today, or the day after the last posted rent), keeping the weekday of a weekly contract. After an unsigned one
 * (voided, declined, expired: a correction) the same date is kept, unless that day is already charged.
 */
export function copyStartDate(
  source: {
    status: ContractStatus;
    schedule: ContractSchedule;
    startDate: string;
  },
  today: string,
  lastPostedRent: string | null,
): string {
  const keep =
    source.status !== ContractStatus.signed &&
    !startAlreadyCharged(source.startDate, lastPostedRent);
  if (keep) return source.startDate;
  return firstRentDate(
    source.schedule,
    source.startDate,
    billableFromDay(today, lastPostedRent),
  );
}

/** The one-time charges of a contract, in cents. */
export interface OneTimeCharges {
  securityDepositCents: number;
  documentationFeeCents: number;
  insuranceStartFeeCents: number;
  otherOneTimeCents: number;
  holdVehicleCents: number;
}

/**
 * The one-time charges of a new draft copied from `source`. After a signed contract all of them start at 0: the deposit is
 * never charged again and fees are added only when one applies (client, section 6; the deposit printed as $0, Abulkalam
 * 2026-11-30). After an unsigned one they are copied as they were (nothing was ever posted for it).
 */
export function copyOneTimeCharges(
  source: OneTimeCharges & { status: ContractStatus },
): OneTimeCharges {
  if (source.status === ContractStatus.signed) {
    return {
      securityDepositCents: 0,
      documentationFeeCents: 0,
      insuranceStartFeeCents: 0,
      otherOneTimeCents: 0,
      holdVehicleCents: 0,
    };
  }
  return {
    securityDepositCents: source.securityDepositCents,
    documentationFeeCents: source.documentationFeeCents,
    insuranceStartFeeCents: source.insuranceStartFeeCents,
    otherOneTimeCents: source.otherOneTimeCents,
    holdVehicleCents: source.holdVehicleCents,
  };
}
