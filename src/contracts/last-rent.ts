import type { EntityManager } from "typeorm";

/**
 * The last day a rent was posted on the driver's ledger (`YYYY-MM-DD`), or null when none ever was. A new rent, set by
 * hand (D101) or by a new contract (D120), never starts on or before it: that day is already charged.
 */
export async function lastPostedRentDay(
  manager: EntityManager,
  driverId: string,
): Promise<string | null> {
  const [{ last }] = (await manager.query(
    `SELECT max(effective_date)::text AS last FROM ledger_entries WHERE driver_id = $1 AND kind = 'rent'`,
    [driverId],
  )) as [{ last: string | null }];
  return last;
}
