import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import { PaginationQueryDto } from "../common/dto/pagination-query.dto.js";
import { ApiBadRequestResponse } from "@nestjs/swagger";
import { CurrentUser } from "../auth/current-user.decorator.js";
import type { AuthenticatedUser } from "../auth/jwt-auth.guard.js";
import { ContractTrackingService } from "./contract-tracking.service.js";
import { ContractsService } from "./contracts.service.js";
import { FLEET_VEHICLES } from "./fleet-vehicles.js";
import { LicenceReaderService } from "./licence-reader.service.js";
import {
  ContractCompanyDto,
  FleetVehicleDto,
  LicenceDetailsDto,
  LicenceFullDetailsDto,
  ContractCurrentDto,
  ContractDocumentsDto,
  ContractDto,
  ContractInputDto,
  ContractListDto,
  ContractMissingDto,
  ContractNumbersDto,
  ContractNumbersInputDto,
} from "./dto/contract.dto.js";

/**
 * Contract drafts (Module 2, D71 and step 2). Admin only (the global guard). The routes live under two prefixes (the
 * driver's and the contract's), so the paths are written in full here.
 */
@Controller()
export class ContractsController {
  constructor(
    private readonly contracts: ContractsService,
    private readonly tracking: ContractTrackingService,
    private readonly licenceReader: LicenceReaderService,
  ) {}

  /** `POST /contracts/calculate`: the numbers for some inputs, nothing saved. `400` bad inputs. */
  @Post("contracts/calculate")
  @HttpCode(HttpStatus.OK)
  calculate(@Body() body: ContractNumbersInputDto): ContractNumbersDto {
    return this.contracts.calculate(body);
  }

  /** `GET /contracts/companies`: the fixed list of companies a contract's Lessor is chosen from (not paginated: five rows). */
  @Get("contracts/companies")
  listCompanies(): Promise<ContractCompanyDto[]> {
    return this.contracts.listCompanies();
  }

  /** `GET /contracts/vehicles`: the business's vehicles to pick on the Vehicle card (B120; not paginated: about 40). */
  @Get("contracts/vehicles")
  listVehicles(): FleetVehicleDto[] {
    return FLEET_VEHICLES;
  }

  /**
   * `POST /drivers/:driverId/contract/licence-details`: reads address, licence number, state and date of birth from the
   * driver's licence file with the AI (B121, D86). Nothing is saved: the page puts the values in the draft's boxes.
   * POST because every call asks the AI again. `404` unknown driver, `409` no licence on file or none found in it,
   * `502` the AI or the bucket failed, `503` the AI is not set up.
   */
  @Post("drivers/:driverId/contract/licence-details")
  @HttpCode(HttpStatus.OK)
  readLicence(
    @Param("driverId", ParseUUIDPipe) driverId: string,
  ): Promise<LicenceDetailsDto> {
    return this.licenceReader.read(driverId);
  }

  /**
   * `POST /drivers/:driverId/licence/read`: reads everything printed on the front of the driver's licence with the AI,
   * for the driver page's "Driver data" card (D116). Nothing is saved; POST because every call asks the AI again. Same
   * answers as the contract read: `404` unknown driver, `409` no licence on file or none found in it, `502` the AI or
   * the bucket failed, `503` the AI is not set up.
   */
  @Post("drivers/:driverId/licence/read")
  @HttpCode(HttpStatus.OK)
  readFullLicence(
    @Param("driverId", ParseUUIDPipe) driverId: string,
  ): Promise<LicenceFullDetailsDto> {
    return this.licenceReader.readFull(driverId);
  }

  /** `GET /drivers/:driverId/contract`: the open draft or else the contract sent last, or `{ contract: null }`. `404` unknown driver. */
  @Get("drivers/:driverId/contract")
  async getCurrent(
    @Param("driverId", ParseUUIDPipe) driverId: string,
  ): Promise<ContractCurrentDto> {
    return { contract: await this.contracts.getCurrent(driverId) };
  }

  /** `POST /drivers/:driverId/contracts`: starts the draft. `400` bad inputs or unknown company; `404` unknown driver; `409` a draft exists. */
  @Post("drivers/:driverId/contracts")
  createDraft(
    @Param("driverId", ParseUUIDPipe) driverId: string,
    @Body() body: ContractInputDto,
    @CurrentUser() admin: AuthenticatedUser,
  ): Promise<ContractDto> {
    return this.contracts.createDraft(driverId, body, admin.id);
  }

  /** `GET /drivers/:driverId/contracts`: every contract of the driver, newest first, paginated (D120). `404` unknown driver. */
  @Get("drivers/:driverId/contracts")
  listForDriver(
    @Param("driverId", ParseUUIDPipe) driverId: string,
    @Query() query: PaginationQueryDto,
  ): Promise<ContractListDto> {
    return this.contracts.listForDriver(driverId, query.page, query.limit);
  }

  /**
   * `POST /contracts/:id/new-draft`: a new draft copied from this contract (D120 "New contract"): after a signed one, the
   * first billable start date and every one-time charge at 0; after a voided, declined or expired one, the same values.
   * `404` unknown id; `409` it is a draft, or the driver already has a pending contract.
   */
  @Post("contracts/:id/new-draft")
  newDraftFrom(
    @Param("id", ParseUUIDPipe) id: string,
    @CurrentUser() admin: AuthenticatedUser,
  ): Promise<ContractDto> {
    return this.contracts.newDraftFrom(id, admin.id);
  }

  /**
   * `POST /contracts/:id/void`: cancels a contract waiting for signature in firma (D120 "Void"); the driver's link stops
   * working and the contract becomes `cancelled`. `404` unknown id; `409` not waiting for signature (its real status is in
   * the message); `502` firma refused or did not answer; `503` no firma key.
   */
  @Post("contracts/:id/void")
  @HttpCode(HttpStatus.OK)
  async voidContract(
    @Param("id", ParseUUIDPipe) id: string,
    @CurrentUser() admin: AuthenticatedUser,
  ): Promise<ContractDto> {
    await this.tracking.voidContract(id, admin.id);
    return this.contracts.getOne(id);
  }

  /** `PUT /contracts/:id`: replaces every input of a draft. `400` bad inputs or unknown company; `404` unknown id or not a draft. */
  @Put("contracts/:id")
  updateDraft(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: ContractInputDto,
    @CurrentUser() admin: AuthenticatedUser,
  ): Promise<ContractDto> {
    return this.contracts.updateDraft(id, body, admin.id);
  }

  /**
   * `POST /contracts/:id/send`: sends the draft to the driver to sign (firma) and freezes it. `400` values still empty
   * (`missing`); `404` unknown id; `409` already sent, or its company's state has no contract yet; `502` firma refused; `503` no firma key.
   */
  @Post("contracts/:id/send")
  @HttpCode(HttpStatus.OK)
  @ApiBadRequestResponse({ type: ContractMissingDto })
  send(
    @Param("id", ParseUUIDPipe) id: string,
    @CurrentUser() admin: AuthenticatedUser,
  ): Promise<ContractDto> {
    return this.contracts.sendForSigning(id, admin.id);
  }

  /**
   * `GET /contracts/:id/documents`: short-lived links to the signed contract and its certificate (D75), minted for this
   * request and never stored. Both are null until the files are saved. `404` unknown id.
   */
  @Get("contracts/:id/documents")
  getDocuments(
    @Param("id", ParseUUIDPipe) id: string,
  ): Promise<ContractDocumentsDto> {
    return this.tracking.getDocuments(id);
  }

  /** `DELETE /contracts/:id`: deletes a draft. `404` unknown id or not a draft. */
  @Delete("contracts/:id")
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteDraft(@Param("id", ParseUUIDPipe) id: string): Promise<void> {
    return this.contracts.deleteDraft(id);
  }
}
