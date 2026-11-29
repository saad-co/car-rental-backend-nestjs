import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";
import { DataSource, type EntityManager } from "typeorm";
import { recordAudit } from "../audit/record-audit.js";
import { DriversService } from "../drivers/drivers.service.js";
import {
  FIRMA_CLIENT,
  FirmaError,
  type FirmaClient,
  type FirmaLookupOptions,
} from "../firma/firma-client.js";
import {
  FILE_LINK_SECONDS,
  type FileStorage,
} from "../sms/storage/file-storage.js";
import { FILE_STORAGE } from "../sms/storage/file-storage.module.js";
import { LedgerService } from "../ledger/ledger.service.js";
import { VOIDABLE_STATUSES } from "./contract-correction.js";
import { pickupEntries } from "./contract-ledger.js";

/** The reason firma records (and tells the driver) when staff void a contract (D120). */
export const VOID_REASON = "Voided by GonzoCar staff";
import { isEndState, nextContractStatus } from "./contract-status.js";
import { Contract, ContractStatus } from "./contract.entity.js";
import { ContractDocumentsDto } from "./dto/contract.dto.js";

/** What one try at saving a contract's signed files came to. */
export type DocumentsOutcome = "saved" | "not-ready" | "failed" | "skipped";

/**
 * When `saveDocumentsSoon` tries, counted from the signing event: about 30 s (firma needs about 20 s to make the files),
 * then 30 s and 60 s later. After the last try the 5-minute job takes over.
 */
export const FILES_RETRY_DELAYS_MS = [30_000, 30_000, 60_000];

/**
 * Follows a sent contract through firma and files the signed copy (Module 2 step 4, D75).
 *
 * **One function decides the status: `refreshFromFirma`.** It asks firma, the authority, for the signing request and applies
 * what it says. A webhook is only a trigger for it (its body is never believed) and a scheduled job runs it for every open
 * contract, so a duplicate, late, replayed or lost webhook is harmless and there is no event table to keep.
 *
 * Saving the files is separate (`saveDocuments`) because firma needs about 20 seconds after the signing to make them, and a
 * download can fail; it is retried by the job and a failure is recorded on the contract for the admin to see.
 */
@Injectable()
export class ContractTrackingService {
  private readonly logger = new Logger(ContractTrackingService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    /** Null when `FIRMA_API_KEY` is not set: nothing can be tracked. */
    @Inject(FIRMA_CLIENT) private readonly firma: FirmaClient | null,
    /** Null when there is no bucket: nothing can be saved. */
    @Inject(FILE_STORAGE) private readonly storage: FileStorage | null,
    private readonly drivers: DriversService,
    private readonly ledger: LedgerService,
  ) {}

  /**
   * Voids a contract waiting for signature (D120): asks firma to cancel the signing request (the driver is told and the
   * link stops working), then reads the result back through `refreshFromFirma`, so the status still comes only from firma.
   * One audit line `contract.void` records who did it.
   * @returns the contract's status afterwards (`cancelled`).
   * @throws NotFoundException no contract with this id.
   * @throws ConflictException it is not waiting for signature (a draft, signed, or already ended), also when it was signed
   *   or ended at firma meanwhile.
   * @throws ServiceUnavailableException no firma key is set.
   * @throws BadGatewayException firma refused or did not answer; nothing changed.
   */
  async voidContract(
    contractId: string,
    adminId: string,
  ): Promise<ContractStatus> {
    const contract = await this.dataSource
      .getRepository(Contract)
      .findOneBy({ id: contractId });
    if (!contract) throw new NotFoundException("Contract not found.");
    if (
      !VOIDABLE_STATUSES.includes(contract.status) ||
      !contract.firmaSigningRequestId
    ) {
      throw new ConflictException(
        `This contract is ${contract.status}: only a contract waiting for signature can be voided.`,
      );
    }
    if (!this.firma) {
      throw new ServiceUnavailableException(
        "Signing is not set up (FIRMA_API_KEY).",
      );
    }
    const firmaId = contract.firmaSigningRequestId;

    try {
      await this.firma.cancel(firmaId, VOID_REASON);
    } catch (error) {
      if (!(error instanceof FirmaError)) throw error;
      this.logger.error(
        `firma did not cancel request ${firmaId} (contract ${contractId}): ${error.message}`,
      );
      // firma refused (4xx): most likely the driver signed, or it ended, meanwhile. Say what it really is.
      if (error.status !== null && error.status < 500) {
        const now = await this.statusAfterRefusal(contractId);
        if (now !== null && !VOIDABLE_STATUSES.includes(now)) {
          throw new ConflictException(
            `This contract is now ${now}: it can no longer be voided.`,
          );
        }
      }
      throw new BadGatewayException(error.message);
    }

    let status: ContractStatus;
    try {
      status = await this.refreshFromFirma(contractId);
    } catch (error) {
      if (error instanceof FirmaError) {
        throw new BadGatewayException(
          `firma cancelled the request, but reading it back failed (${error.message}). The status updates within 5 minutes.`,
        );
      }
      throw error;
    }
    if (status !== ContractStatus.cancelled) {
      if (!VOIDABLE_STATUSES.includes(status)) {
        throw new ConflictException(
          `This contract is now ${status}: it can no longer be voided.`,
        );
      }
      throw new BadGatewayException(
        "firma accepted the cancel but still shows the contract as waiting. The status updates within 5 minutes.",
      );
    }

    await this.dataSource.transaction((manager) =>
      recordAudit(manager, [
        {
          actorId: adminId,
          action: "contract.void",
          entityType: "contract",
          entityId: contractId,
          before: { status: contract.status },
          after: {
            status: ContractStatus.cancelled,
            firmaSigningRequestId: firmaId,
          },
        },
      ]),
    );
    this.logger.log(
      `Contract ${contractId} (firma ${firmaId}) voided by admin ${adminId}.`,
    );
    return status;
  }

  /** After firma refused a cancel: the contract's status read again from firma, or null (logged) when that fails too. */
  private async statusAfterRefusal(
    contractId: string,
  ): Promise<ContractStatus | null> {
    try {
      return await this.refreshFromFirma(contractId);
    } catch (error) {
      this.logger.error(
        `Could not read contract ${contractId} back after firma refused the cancel: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * The newest signed contract replaces any rent set by hand (D120 rule 5, client): the driver's hand-set rents starting on
   * or after the contract's start date would otherwise take over from it (`rentSchedule` goes by start date). They are
   * removed in the signing transaction and kept in one audit line. Earlier ones stay: the contract takes over from them on
   * its start date by itself.
   */
  private async replaceHandSetRent(
    manager: EntityManager,
    contract: Contract,
  ): Promise<void> {
    const replaced = (await manager.query(
      `SELECT id, schedule, amount_cents AS "amountCents", first_due_date::text AS "firstDueDate"
       FROM driver_recurring_charges WHERE driver_id = $1 AND first_due_date >= $2
       ORDER BY first_due_date`,
      [contract.driverId, contract.startDate],
    )) as {
      id: string;
      schedule: string;
      amountCents: number;
      firstDueDate: string;
    }[];
    if (replaced.length === 0) return;
    await manager.query(
      `DELETE FROM driver_recurring_charges WHERE id = ANY($1::uuid[])`,
      [replaced.map((row) => row.id)],
    );
    await recordAudit(manager, [
      {
        actorId: null,
        action: "recurring_charge.replaced_by_contract",
        entityType: "driver",
        entityId: contract.driverId,
        before: {
          replaced: replaced.map(({ schedule, amountCents, firstDueDate }) => ({
            schedule,
            amountCents,
            firstDueDate,
          })),
        },
        after: { contractId: contract.id, startDate: contract.startDate },
      },
    ]);
    this.logger.log(
      `Contract ${contract.id}: ${replaced.length} hand-set rent(s) of driver ${contract.driverId} replaced by the signed contract.`,
    );
  }

  /** The contract that belongs to a firma signing request, or null (the webhook may name a request that is not ours). */
  async findByFirmaId(firmaSigningRequestId: string): Promise<Contract | null> {
    return this.dataSource
      .getRepository(Contract)
      .findOneBy({ firmaSigningRequestId });
  }

  /**
   * Asks firma where the contract's signing request is and applies the answer. Nothing changes (and nothing is written)
   * when the contract is already at an end state or firma has nothing new. When the answer is "signed", the driver's
   * "Contract signed" step is ticked in the same transaction.
   *
   * firma is asked *before* the transaction, so the row lock is held only for the write. Two callers at the same moment
   * (webhook and job) both ask; the second waits at the lock, finds the contract already moved and writes nothing.
   *
   * @returns the contract's status after this call.
   * @throws NotFoundException no contract with this id, or it was never sent.
   * @throws FirmaError firma cannot be asked (no key, refused, no answer). Logged with the contract id, never swallowed.
   */
  async refreshFromFirma(
    contractId: string,
    options?: FirmaLookupOptions,
  ): Promise<ContractStatus> {
    const contract = await this.dataSource
      .getRepository(Contract)
      .findOneBy({ id: contractId });
    if (!contract?.firmaSigningRequestId) {
      throw new NotFoundException("Contract not found, or it was not sent.");
    }
    // An end state never changes, so there is nothing to ask.
    if (isEndState(contract.status)) return contract.status;
    if (!this.firma) {
      throw new FirmaError("Tracking is not set up (FIRMA_API_KEY).");
    }

    const firmaId = contract.firmaSigningRequestId;
    let state;
    try {
      state = await this.firma.getSigningRequest(firmaId, options);
    } catch (error) {
      this.logger.error(
        `Could not read firma request ${firmaId} for contract ${contractId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }

    return this.dataSource.transaction(async (manager) => {
      const locked = await manager.findOne(Contract, {
        where: { id: contractId },
        lock: { mode: "pessimistic_write" },
      });
      if (!locked) throw new NotFoundException("Contract not found.");
      const next = nextContractStatus(locked.status, state);
      if (next === locked.status) return locked.status;

      // The time of the event as firma reports it; the driver "opened" it at `viewedAt`, every end state at `endedAt`.
      const at =
        (next === ContractStatus.viewed ? state.viewedAt : state.endedAt) ??
        new Date();
      const changes: Partial<Contract> = { status: next, statusUpdatedAt: at };
      if (next === ContractStatus.signed) changes.signedAt = at;
      await manager.update(Contract, contractId, changes);
      if (next === ContractStatus.signed) {
        await this.drivers.recordContractSigned(manager, locked.driverId, at);
        await this.replaceHandSetRent(manager, locked);
        // The pickup charges (deposit, fees, first rent) go on the driver's ledger in the same transaction (D83): if
        // posting fails the contract stays `sent`: the error reaches the caller (the job logs it and tries again; the webhook
        // answers 500 so firma retries).
        const posted = await this.ledger.postSystemDebits(
          manager,
          locked.driverId,
          pickupEntries(locked),
        );
        this.logger.log(
          `Contract ${contractId}: ${posted} pickup entr${posted === 1 ? "y" : "ies"} posted to the ledger of driver ${locked.driverId}.`,
        );
      }
      this.logger.log(
        `Contract ${contractId} (firma ${firmaId}): ${locked.status} -> ${next}.`,
      );
      return next;
    });
  }

  /**
   * Copies the signed PDF and the certificate from firma into our bucket (`contracts/<id>/signed.pdf` and
   * `certificate.pdf`), so no record depends on firma (D70). Does nothing for a contract that is not signed, whose files
   * are already saved, or when there is no bucket.
   *
   * "Not ready" is not an error: firma gives no links until it has made the files (about 20 seconds after the signing).
   * A real failure (download broke, firma refused, not a PDF) is saved in `documents_error`, which the contract page
   * shows, and logged; the next run tries again. This never throws, so one bad contract cannot stop the others.
   */
  async saveDocuments(contractId: string): Promise<DocumentsOutcome> {
    const storage = this.storage;
    if (!storage || !this.firma) return "skipped";
    const contract = await this.dataSource
      .getRepository(Contract)
      .findOneBy({ id: contractId });
    if (
      !contract?.firmaSigningRequestId ||
      contract.status !== ContractStatus.signed ||
      contract.signedPdfKey !== null
    ) {
      return "skipped";
    }

    try {
      const state = await this.firma.getSigningRequest(
        contract.firmaSigningRequestId,
      );
      if (!state.signedPdfUrl || !state.certificateUrl) return "not-ready";
      const signed = await this.firma.download(state.signedPdfUrl);
      const certificate = await this.firma.download(state.certificateUrl);
      for (const [name, file] of [
        ["signed PDF", signed],
        ["certificate", certificate],
      ] as const) {
        if (file.body.subarray(0, 5).toString("latin1") !== "%PDF-") {
          throw new FirmaError(`firma's ${name} is not a PDF file.`);
        }
      }
      const signedKey = `contracts/${contractId}/signed.pdf`;
      const certificateKey = `contracts/${contractId}/certificate.pdf`;
      await storage.put(signedKey, signed.body, "application/pdf");
      await storage.put(certificateKey, certificate.body, "application/pdf");
      await this.dataSource.getRepository(Contract).update(contractId, {
        signedPdfKey: signedKey,
        certificateKey,
        documentsError: null,
      });
      this.logger.log(`Contract ${contractId}: signed files saved.`);
      return "saved";
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Contract ${contractId}: saving the signed files failed: ${reason}`,
      );
      await this.dataSource
        .getRepository(Contract)
        .update(contractId, { documentsError: reason });
      return "failed";
    }
  }

  /** Contracts whose `saveDocumentsSoon` loop is running, so a second signing event does not start a second one. */
  private readonly savingSoon = new Set<string>();

  /**
   * Called by the webhook when a contract turns signed: waits, then tries `saveDocuments`, so the files are on file within
   * about a minute instead of at the next 5-minute job run. Stops at the first "saved" or "skipped"; after "not-ready" or
   * "failed" it waits for the next delay. Never throws, and the caller must not await it (the webhook has 5 seconds).
   *
   * The waits are timers in this process's memory (unref'd, so they never keep it alive): a deploy or restart inside the
   * window drops them, and the scheduled job then saves the files as it always did. That is why the job stays.
   *
   * @returns the outcome of the last try, or "skipped" when a loop for this contract is already running.
   */
  async saveDocumentsSoon(
    contractId: string,
    delaysMs: number[] = FILES_RETRY_DELAYS_MS,
  ): Promise<DocumentsOutcome> {
    if (this.savingSoon.has(contractId)) return "skipped";
    this.savingSoon.add(contractId);
    try {
      let outcome: DocumentsOutcome = "skipped";
      for (const delay of delaysMs) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay).unref();
        });
        outcome = await this.saveDocuments(contractId);
        if (outcome === "saved" || outcome === "skipped") break;
      }
      return outcome;
    } finally {
      this.savingSoon.delete(contractId);
    }
  }

  /**
   * Short-lived links to a signed contract's files, minted for this request and never stored. Both are null until the
   * files are saved (or when there is no bucket).
   * @throws NotFoundException no contract with this id.
   */
  async getDocuments(contractId: string): Promise<ContractDocumentsDto> {
    const contract = await this.dataSource
      .getRepository(Contract)
      .findOneBy({ id: contractId });
    if (!contract) throw new NotFoundException("Contract not found.");
    const storage = this.storage;
    if (!storage || !contract.signedPdfKey || !contract.certificateKey) {
      return { signedPdfUrl: null, certificateUrl: null };
    }
    return {
      signedPdfUrl: await storage.presignGet(
        contract.signedPdfKey,
        FILE_LINK_SECONDS,
      ),
      certificateUrl: await storage.presignGet(
        contract.certificateKey,
        FILE_LINK_SECONDS,
      ),
    };
  }
}
