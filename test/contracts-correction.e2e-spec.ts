import "reflect-metadata";
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import sharp from "sharp";
import type { DataSource } from "typeorm";
import { PaymentAlias } from "../src/aliases/payment-alias.entity.js";
import { chicagoDate } from "../src/common/chicago-date.js";
import { ContractCompany } from "../src/contracts/contract-company.entity.js";
import {
  ContractTrackingService,
  VOID_REASON,
} from "../src/contracts/contract-tracking.service.js";
import {
  Contract,
  ContractSchedule,
} from "../src/contracts/contract.entity.js";
import { ContractsService } from "../src/contracts/contracts.service.js";
import type { ContractInputDto } from "../src/contracts/dto/contract.dto.js";
import { Driver } from "../src/drivers/driver.entity.js";
import { DriversService } from "../src/drivers/drivers.service.js";
import {
  FirmaError,
  type FirmaClient,
  type FirmaDownload,
  type FirmaRequestState,
  type FirmaSent,
} from "../src/firma/firma-client.js";
import { LedgerService } from "../src/ledger/ledger.service.js";
import { Payment } from "../src/payments/payment.entity.js";
import type { FileStorage } from "../src/sms/storage/file-storage.js";
import { openTestDatabase } from "./test-database.js";

const PDF = Buffer.from("%PDF-1.7 made-up signed contract");

/** A firma in memory that can also cancel: a finished or cancelled request refuses with 409, like firma. */
class FakeFirma implements FirmaClient {
  private sentCount = 0;
  states = new Map<string, FirmaRequestState>();
  cancels: { id: string; reason: string }[] = [];
  cancelFails: FirmaError | null = null;

  createAndSend(): Promise<FirmaSent> {
    this.sentCount++;
    const id = `firma-${this.sentCount}`;
    this.set(id, "sent");
    return Promise.resolve({ signingRequestId: id });
  }

  getSigningRequest(id: string): Promise<FirmaRequestState> {
    const state = this.states.get(id);
    if (!state) return Promise.reject(new FirmaError("not found", 404));
    return Promise.resolve(state);
  }

  download(): Promise<FirmaDownload> {
    return Promise.resolve({ body: PDF, contentType: "application/pdf" });
  }

  cancel(id: string, reason: string): Promise<void> {
    this.cancels.push({ id, reason });
    if (this.cancelFails) return Promise.reject(this.cancelFails);
    const state = this.states.get(id);
    if (state?.status !== "sent") {
      return Promise.reject(
        new FirmaError("firma refused the request (409): not cancellable", 409),
      );
    }
    this.set(id, "cancelled", new Date("2026-11-30T15:00:00Z"));
    return Promise.resolve();
  }

  set(id: string, status: FirmaRequestState["status"], endedAt?: Date) {
    const finished = status === "finished";
    this.states.set(id, {
      id,
      status,
      viewedAt: null,
      endedAt: endedAt ?? null,
      signedPdfUrl: finished ? `https://files.test/${id}/final.pdf` : null,
      certificateUrl: finished ? `https://files.test/${id}/cert.pdf` : null,
    });
  }
}

/** A bucket in memory. */
class FakeStorage implements FileStorage {
  files = new Map<string, { body: Buffer; contentType: string | null }>();
  put(key: string, body: Buffer, contentType: string | null) {
    this.files.set(key, { body, contentType });
    return Promise.resolve();
  }
  get(key: string) {
    const file = this.files.get(key);
    return file
      ? Promise.resolve(file.body)
      : Promise.reject(new Error(`no file ${key}`));
  }
  presignGet(key: string) {
    return Promise.resolve(`https://bucket.test/${key}?signed`);
  }
  delete(key: string) {
    this.files.delete(key);
    return Promise.resolve();
  }
}

/** What an awaited call threw, or null. */
const thrown = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => e,
  );

describe("Contract correction flow: void, new contract, previous contracts (D120, test database)", () => {
  let db: DataSource;
  let firma: FakeFirma;
  let storage: FakeStorage;
  let tracking: ContractTrackingService;
  let contracts: ContractsService;
  let admin: string;
  let driverId: string;
  let ashwoodId: string;

  const today = chicagoDate(new Date());

  /** The Ashwood sample: weekly $409 from Tuesday 2026-10-13 with a $200 deposit and a $99 documentation fee. */
  const body = (
    overrides: Partial<ContractInputDto> = {},
  ): ContractInputDto => ({
    schedule: ContractSchedule.weekly,
    totalRateCents: 40_900,
    startDate: "2026-10-13",
    termMonths: 18,
    securityDepositCents: 20_000,
    documentationFeeCents: 9_900,
    insuranceStartFeeCents: 0,
    otherOneTimeCents: 0,
    holdVehicleCents: 0,
    excessMileageCents: 0,
    insuranceExcessCents: 0,
    otherRecurringCents: 0,
    companyId: ashwoodId,
    vehicleModel: "Toyota Camry Hybrid",
    vehicleVin: "1HGCM82633A004352",
    vehiclePlate: "AB12345",
    vehiclePlateState: "IL",
    purchaseOptionCents: 975_000,
    lesseeAddress: "1 Test Ave, Apt 2 Chicago IL 60601",
    licenseNumber: "T123-4567-8901",
    licenseState: "IL",
    dateOfBirth: "1983-04-04",
    ...overrides,
  });

  /** A driver with an application and a licence file, which sending needs. */
  const newDriver = async (): Promise<string> => {
    const [{ id }] = (await db.query(
      `INSERT INTO drivers (first_name, last_name, email, phone)
       VALUES ('Test', 'Driver', 'driver1@test.test', '+13125550101') RETURNING id`,
    )) as [{ id: string }];
    const [{ id: applicationId }] = (await db.query(
      `INSERT INTO applications (request_id, first_name, last_name, email, phone, payload, status, driver_id)
       VALUES (gen_random_uuid(), 'Test', 'Driver', 'application1@test.test', '3125550101', '{}', 'approved', $1) RETURNING id`,
      [id],
    )) as [{ id: string }];
    const key = `application-documents/${applicationId}/license.png`;
    storage.files.set(key, {
      body: await sharp({
        create: { width: 90, height: 60, channels: 3, background: "#888888" },
      })
        .png()
        .toBuffer(),
      contentType: "image/png",
    });
    await db.query(
      `INSERT INTO application_documents (application_id, kind, origin, status, storage_key, size_bytes)
       VALUES ($1, 'license', 'admin', 'stored', $2, 100)`,
      [applicationId, key],
    );
    return id;
  };

  const firmaIdOf = async (id: string): Promise<string> =>
    (
      (await db.query(
        `SELECT firma_signing_request_id FROM contracts WHERE id = $1`,
        [id],
      )) as [{ firma_signing_request_id: string }]
    )[0].firma_signing_request_id;

  /** Sends a contract (fake firma), without signing it. */
  const sent = async (
    overrides: Partial<ContractInputDto> = {},
  ): Promise<string> => {
    const draft = await contracts.createDraft(driverId, body(overrides), admin);
    return (await contracts.sendForSigning(draft.id, admin)).id;
  };

  /** Sends a contract and has the driver sign it. */
  const signed = async (
    overrides: Partial<ContractInputDto> = {},
  ): Promise<string> => {
    const id = await sent(overrides);
    firma.set(
      await firmaIdOf(id),
      "finished",
      new Date("2026-10-22T15:00:00Z"),
    );
    await tracking.refreshFromFirma(id);
    return id;
  };

  const status = async (id: string): Promise<string> =>
    (
      (await db.query(`SELECT status FROM contracts WHERE id = $1`, [id])) as [
        { status: string },
      ]
    )[0].status;

  const entries = async () =>
    (await db.query(
      `SELECT kind, amount_cents, effective_date::text AS day FROM ledger_entries WHERE driver_id = $1 ORDER BY entry_no`,
      [driverId],
    )) as { kind: string; amount_cents: number; day: string }[];

  /** A rent entry already posted for `day`, as the rent job would. */
  const postRent = (day: string) =>
    db.query(
      `INSERT INTO ledger_entries (driver_id, direction, amount_cents, kind, description, effective_date, idempotency_key)
       VALUES ($1, 'debit', 40900, 'rent', 'Rent', $2, $3)`,
      [driverId, day, `rent:${driverId}:${day}`],
    );

  beforeAll(async () => {
    db = await openTestDatabase();
  });

  beforeEach(async () => {
    await db.query(
      "TRUNCATE ledger_entries, contracts, drivers, users, audit_logs CASCADE",
    );
    [{ id: admin }] = (await db.query(
      `INSERT INTO users (email, password_hash, role) VALUES ('alice@admin.test', 'x', 'admin') RETURNING id`,
    )) as [{ id: string }];
    storage = new FakeStorage();
    firma = new FakeFirma();
    driverId = await newDriver();
    [{ id: ashwoodId }] = (await db.query(
      `SELECT id FROM contract_companies WHERE name = 'Ashwood Holdings LLC'`,
    )) as [{ id: string }];
    const ledger = new LedgerService(db);
    const drivers = new DriversService(
      db.getRepository(Driver),
      db.getRepository(PaymentAlias),
      db.getRepository(Payment),
      null,
    );
    tracking = new ContractTrackingService(db, firma, storage, drivers, ledger);
    contracts = new ContractsService(
      db.getRepository(Contract),
      db.getRepository(Driver),
      db.getRepository(ContractCompany),
      db,
      firma,
      storage,
    );
  });

  afterAll(async () => {
    await db.destroy();
  });

  describe("void", () => {
    it("cancels the request in firma with the reason, marks the contract cancelled and writes an audit line", async () => {
      const id = await sent();
      const firmaId = await firmaIdOf(id);

      expect(await tracking.voidContract(id, admin)).toBe("cancelled");

      expect(firma.cancels).toEqual([{ id: firmaId, reason: VOID_REASON }]);
      expect(await status(id)).toBe("cancelled");
      const audit = (await db.query(
        `SELECT actor_email, action, entity_id, before, after FROM audit_logs`,
      )) as Record<string, unknown>[];
      expect(audit).toEqual([
        {
          actor_email: "alice@admin.test",
          action: "contract.void",
          entity_id: id,
          before: { status: "sent" },
          after: { status: "cancelled", firmaSigningRequestId: firmaId },
        },
      ]);
      // Nothing was ever posted for it.
      expect(await entries()).toEqual([]);
    });

    it("refuses a draft, a signed contract and a second void without asking firma again", async () => {
      const draft = await contracts.createDraft(driverId, body(), admin);
      expect(
        await thrown(tracking.voidContract(draft.id, admin)),
      ).toBeInstanceOf(ConflictException);
      await contracts.deleteDraft(draft.id);

      const signedId = await signed();
      expect(
        await thrown(tracking.voidContract(signedId, admin)),
      ).toBeInstanceOf(ConflictException);
      expect(firma.cancels).toEqual([]);
    });

    it("says the contract was signed meanwhile when firma refuses the cancel", async () => {
      const id = await sent();
      // The driver signed at firma, and our side has not heard yet.
      firma.set(
        await firmaIdOf(id),
        "finished",
        new Date("2026-10-22T15:00:00Z"),
      );

      const error = await thrown(tracking.voidContract(id, admin));
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as Error).message).toContain("now signed");
      expect(await status(id)).toBe("signed");
    });

    it("leaves the contract waiting when firma does not answer", async () => {
      const id = await sent();
      firma.cancelFails = new FirmaError("Could not get an answer", null);

      expect(await thrown(tracking.voidContract(id, admin))).toBeInstanceOf(
        BadGatewayException,
      );
      expect(await status(id)).toBe("sent");
      expect(await db.query(`SELECT 1 FROM audit_logs`)).toEqual([]);
    });
  });

  describe("one pending contract per driver", () => {
    it("refuses a new draft while a contract waits for signature, and allows it once voided", async () => {
      const id = await sent();
      const error = await thrown(
        contracts.createDraft(driverId, body(), admin),
      );
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as Error).message).toContain("Void it first");

      await tracking.voidContract(id, admin);
      await expect(
        contracts.createDraft(driverId, body(), admin),
      ).resolves.toMatchObject({ status: "draft" });
    });

    it("refuses to send while another contract of the driver waits (data made before the rule)", async () => {
      const draft = await contracts.createDraft(driverId, body(), admin);
      // An old second contract out for signing, inserted directly as it could exist from before.
      await db.query(
        `INSERT INTO contracts (driver_id, status, schedule, total_rate_cents, start_date, term_months,
           sent_at, firma_signing_request_id, sent_values)
         VALUES ($1, 'sent', 'weekly', 40900, '2026-10-13', 18, now(), 'firma-old', '{}')`,
        [driverId],
      );
      const error = await thrown(contracts.sendForSigning(draft.id, admin));
      expect(error).toBeInstanceOf(ConflictException);
      expect(await status(draft.id)).toBe("draft");
    });
  });

  describe("new draft from a contract", () => {
    it("after a signed contract: same terms, every one-time charge at 0, the first billable start date", async () => {
      const signedId = await signed();
      await postRent("2026-11-24"); // a Tuesday, like the contract

      const draft = await contracts.newDraftFrom(signedId, admin);

      expect(draft).toMatchObject({
        status: "draft",
        driverId,
        schedule: "weekly",
        totalRateCents: 40_900,
        termMonths: 18,
        companyId: ashwoodId,
        vehicleVin: "1HGCM82633A004352",
        lesseeAddress: "1 Test Ave, Apt 2 Chicago IL 60601",
        securityDepositCents: 0,
        documentationFeeCents: 0,
        insuranceStartFeeCents: 0,
        otherOneTimeCents: 0,
        holdVehicleCents: 0,
      });
      // The Tuesday after the last posted rent, never before today.
      expect(draft.startDate > "2026-11-24").toBe(true);
      expect(draft.startDate >= today).toBe(true);
      expect(new Date(`${draft.startDate}T12:00:00Z`).getUTCDay()).toBe(2);
    });

    it("after a voided contract: the same values, start date and charges included", async () => {
      const id = await sent({ startDate: "2027-01-05" });
      await tracking.voidContract(id, admin);

      const draft = await contracts.newDraftFrom(id, admin);

      expect(draft).toMatchObject({
        status: "draft",
        startDate: "2027-01-05",
        securityDepositCents: 20_000,
        documentationFeeCents: 9_900,
      });
    });

    it("refuses while a contract is pending, and from a draft", async () => {
      const signedId = await signed();
      const draft = await contracts.newDraftFrom(signedId, admin);
      expect(
        await thrown(contracts.newDraftFrom(signedId, admin)),
      ).toBeInstanceOf(ConflictException);
      expect(
        await thrown(contracts.newDraftFrom(draft.id, admin)),
      ).toBeInstanceOf(ConflictException);
    });
  });

  describe("start date", () => {
    it("refuses to send a contract starting on a day already charged", async () => {
      await signed();
      await postRent("2026-11-24");
      const draft = await contracts.createDraft(
        driverId,
        body({ startDate: "2026-11-24" }),
        admin,
      );

      const error = await thrown(contracts.sendForSigning(draft.id, admin));
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain("2026-11-24");
      expect(await status(draft.id)).toBe("draft");
    });
  });

  describe("signing a second contract", () => {
    it("posts no deposit or fee again, posts the first rent at the new rate, and replaces later hand-set rents", async () => {
      const firstId = await signed();
      await postRent("2026-11-24");
      // Rents set by hand: one before the new contract's start (kept), one on and one after it (replaced).
      await db.query(
        `INSERT INTO driver_recurring_charges (driver_id, schedule, amount_cents, first_due_date, created_by_id)
         VALUES ($1, 'weekly', 42000, '2026-11-17', $2), ($1, 'weekly', 43000, '2027-02-02', $2), ($1, 'weekly', 44000, '2027-03-02', $2)`,
        [driverId, admin],
      );
      const draft = await contracts.newDraftFrom(firstId, admin);
      await contracts.updateDraft(
        draft.id,
        body({
          startDate: "2027-02-02",
          totalRateCents: 45_000,
          securityDepositCents: 0,
          documentationFeeCents: 0,
        }),
        admin,
      );
      await contracts.sendForSigning(draft.id, admin);
      firma.set(
        await firmaIdOf(draft.id),
        "finished",
        new Date("2026-12-01T15:00:00Z"),
      );
      await tracking.refreshFromFirma(draft.id);

      const posted = await entries();
      // Deposit and fee from the first contract only; the new contract adds just its first rent.
      expect(posted.filter((e) => e.kind === "contract_charge")).toHaveLength(
        2,
      );
      expect(posted.at(-1)).toEqual({
        kind: "rent",
        amount_cents: 45_000,
        day: "2027-02-02",
      });
      const left = (await db.query(
        `SELECT first_due_date::text AS day FROM driver_recurring_charges WHERE driver_id = $1`,
        [driverId],
      )) as { day: string }[];
      expect(left).toEqual([{ day: "2026-11-17" }]);
      const [audit] = (await db.query(
        `SELECT action, before, after FROM audit_logs WHERE action = 'recurring_charge.replaced_by_contract'`,
      )) as Record<string, any>[];
      expect(audit.before.replaced).toHaveLength(2);
      expect(audit.after).toEqual({
        contractId: draft.id,
        startDate: "2027-02-02",
      });
      expect(await status(firstId)).toBe("signed");
    });
  });

  describe("previous contracts", () => {
    it("lists every contract of the driver, newest first, a page at a time", async () => {
      const first = await signed();
      const second = await contracts.newDraftFrom(first, admin);
      await contracts.sendForSigning(second.id, admin);
      await tracking.voidContract(second.id, admin);
      const third = await contracts.newDraftFrom(second.id, admin);

      const page1 = await contracts.listForDriver(driverId, 1, 2);
      expect(page1.total).toBe(3);
      expect(page1.items.map((c) => [c.id, c.status])).toEqual([
        [third.id, "draft"],
        [second.id, "cancelled"],
      ]);
      const page2 = await contracts.listForDriver(driverId, 2, 2);
      expect(page2.items.map((c) => [c.id, c.status])).toEqual([
        [first, "signed"],
      ]);
    });
  });
});
