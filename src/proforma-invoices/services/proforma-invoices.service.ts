import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op, Transaction, Sequelize } from 'sequelize';
import {
  ProformaInvoice,
  ProformaGoodsItem,
} from '../models/proforma-invoice.model';
import { ProformaInvoiceSequence } from '../models/proforma-invoice-sequence.model';
import { SalesContract } from '../../sales-contracts/models/sales-contract.model';
import { SalesContractItem } from '../../sales-contracts/models/sales-contract-item.model';
import { SalesContractShipment } from '../../sales-contracts/models/sales-contract-shipment.model';
import {
  formatContainerType,
  normalizeTransportMode,
} from '../../sales-contracts/utils/quantity-description.util';
import { Partner } from '../../masters/partner/partner.model';
import { Company } from '../../companies/models/company.model';
import { DomesticBank } from '../../banks/models/domestic-bank.model';
import { PaymentTerm } from '../../masters/payment-term/payment-term.model';
import { ShipmentType } from '../../masters/shipment-type/shipment-type.model';
import { Product } from '../../masters/product/product.model';
import { BagType } from '../../masters/bag-specs/models/bag-type.model';
import { PackingType } from '../../masters/bag-specs/models/packing-type.model';
import { BagSpecification } from '../../masters/bag-specs/models/bag-specification.model';
import { Enquiry } from '../../enquiries/models/enquiry.model';
import { BusinessTransaction } from '../../system/models/business-transaction.model';
import { CreateProformaInvoiceDto } from '../dto/create-proforma-invoice.dto';
import { UpdateProformaInvoiceDto } from '../dto/update-proforma-invoice.dto';
import { QueryProformaInvoiceDto } from '../dto/query-proforma-invoice.dto';
import {
  calculateAdvanceAmounts,
  parseAdvancePaymentTerm,
} from '../utils/advance-payment.util';
import { resolveSellerExporterRef } from '../../common/utils/seller-exporter-ref.util';
import {
  buildPackagesText,
  calculateBagCount,
  getBagWeightKg,
} from '../../common/utils/bag-weight.util';

export const PROFORMA_INVOICE_STATUSES = [
  'Draft',
  'Issued',
  'Advance Pending',
  'Advance Received',
  'Closed',
  'Cancelled',
] as const;

@Injectable()
export class ProformaInvoicesService {
  constructor(
    @InjectModel(ProformaInvoice)
    private readonly piModel: typeof ProformaInvoice,
    @InjectModel(ProformaInvoiceSequence)
    private readonly sequenceModel: typeof ProformaInvoiceSequence,
    @InjectModel(SalesContract)
    private readonly salesContractModel: typeof SalesContract,
  ) {}

  private resolveCompanyId(user: any): number | null {
    const raw = user?.companyId;
    if (raw === null || raw === undefined || raw === '') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  private resolveContractCode(contract: SalesContract | any): string {
    const raw = String(
      contract?.contractNumber || contract?.exportCommercialCode || 'SC',
    ).trim();
    // Strip leading buyer/seller alpha prefix (e.g., "EA.2752627" -> "2752627")
    const withoutPrefix = raw.replace(/^[A-Za-z]+[._-]*/, '');
    const cleaned = (withoutPrefix || raw)
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return cleaned || 'SC';
  }

  private async generateNextPiNumber(
    companyId: number | null,
    contractCode: string,
    transaction?: Transaction,
    excludePiId?: number,
  ): Promise<{ piNumber: string; sequenceNumber: number }> {
    const seqWhere: any = { prefix: 'PI' };
    if (companyId) {
      seqWhere.companyId = companyId;
    }

    let seqRecord = await this.sequenceModel.findOne({
      where: seqWhere,
      transaction,
      lock: transaction ? transaction.LOCK.UPDATE : undefined,
    });

    let nextSeq: number;
    if (!seqRecord) {
      nextSeq = 1;
      seqRecord = await this.sequenceModel.create(
        {
          companyId,
          prefix: 'PI',
          currentSequence: 1,
          paddingLength: 3,
          formatPattern: '{PREFIX}-{CONTRACT}',
        } as any,
        { transaction },
      );
    } else {
      nextSeq = (seqRecord.currentSequence || 0) + 1;
      await seqRecord.update(
        { currentSequence: nextSeq, formatPattern: '{PREFIX}-{CONTRACT}' },
        { transaction },
      );
    }

    const prefix = (seqRecord.prefix || 'PI').trim();
    const baseCode = contractCode || 'SC';
    const basePiNumber = `${prefix}-${baseCode}`;

    let piNumber = basePiNumber;
    const whereCheck: any = { piNumber };
    if (excludePiId) {
      whereCheck.id = { [Op.ne]: excludePiId };
    }
    const existing = await this.piModel.findOne({
      where: whereCheck,
      transaction,
    });

    if (existing) {
      let suffix = 2;
      while (suffix <= 50) {
        const candidate = `${basePiNumber}-${String(suffix).padStart(2, '0')}`;
        const dupWhere: any = { piNumber: candidate };
        if (excludePiId) {
          dupWhere.id = { [Op.ne]: excludePiId };
        }
        const dup = await this.piModel.findOne({
          where: dupWhere,
          transaction,
        });
        if (!dup) {
          piNumber = candidate;
          break;
        }
        suffix++;
      }
      if (piNumber === basePiNumber) {
        piNumber = `${basePiNumber}-${Date.now().toString().slice(-4)}`;
      }
    }

    return { piNumber, sequenceNumber: nextSeq };
  }

  private async loadFullSalesContract(
    salesContractId: number,
    transaction?: Transaction,
  ): Promise<SalesContract> {
    const contract = await this.salesContractModel.findByPk(salesContractId, {
      include: [
        { model: Company, as: 'company', required: false },
        { model: Partner, as: 'seller', required: false },
        { model: Partner, as: 'buyer', required: false },
        { model: Partner, as: 'broker', required: false },
        { model: PaymentTerm, as: 'paymentTerm', required: false },
        { model: ShipmentType, as: 'shipmentType', required: false },
        { model: DomesticBank, as: 'domesticBank', required: false },
        {
          model: Enquiry,
          as: 'enquiry',
          required: false,
          include: [
            {
              model: BusinessTransaction,
              as: 'businessTransaction',
              attributes: ['id', 'businessReference'],
              required: false,
            },
          ],
        },
        {
          model: BusinessTransaction,
          as: 'businessTransaction',
          required: false,
        },
        {
          model: SalesContractItem,
          as: 'items',
          required: false,
          include: [
            { model: Product, as: 'product', required: false },
            { model: PackingType, as: 'packingType', required: false },
            { model: BagType, as: 'bagType', required: false },
            {
              model: BagSpecification,
              as: 'bagSpecification',
              required: false,
              include: [
                { model: BagType, as: 'bagType', required: false },
                { model: PackingType, as: 'packingType', required: false },
              ],
            },
          ],
        },
        {
          model: SalesContractShipment,
          as: 'shipments',
          required: false,
        },
      ],
      transaction,
    });

    if (!contract) {
      throw new NotFoundException(
        `Sales Contract #${salesContractId} not found`,
      );
    }

    return contract;
  }

  private buildMappedPayloadFromContract(
    contract: SalesContract,
    advancePercentageOverride?: number | null,
  ): Record<string, any> {
    const sellerPartner: any = contract.seller || {};
    const buyerPartner: any = contract.buyer || {};
    const brokerPartner: any = contract.broker || null;
    const company: any = contract.company || {};
    const items = Array.isArray(contract.items) ? contract.items : [];
    const shipments = Array.isArray(contract.shipments) ? contract.shipments : [];
    const primaryItem: any = items[0] || {};
    const mode = normalizeTransportMode(
      contract.originTransportMode ||
        contract.destinationTransportMode ||
        contract.transportMode ||
        'SEA',
    );
    const totalShipmentContainers = shipments.reduce(
      (sum: number, s: any) => sum + (Number(s?.noOfContainers) || 0),
      0,
    );

    const sellerAddress =
      sellerPartner?.address ||
      [
        company?.address,
        company?.city,
        company?.state,
        company?.country,
        company?.pincode,
      ]
        .filter(Boolean)
        .join(', ') ||
      '';

    const mappedSellerRef = resolveSellerExporterRef(
      sellerPartner?.entityName || contract.sellerCompanyName,
    );
    const iecNumber =
      mappedSellerRef?.iecNumber ||
      sellerPartner?.taxId ||
      company?.registrationNumber ||
      company?.taxNumber ||
      '0307027422';
    const gstNumber = company?.taxNumber || sellerPartner?.taxId || '';
    const exporterRef =
      mappedSellerRef?.exporterRef ||
      (iecNumber ? `I.E.C. NO.${iecNumber}` : 'I.E.C. NO.0307027422');

    const sellerDetails = {
      name:
        contract.sellerCompanyName ||
        sellerPartner?.entityName ||
        company?.legalName ||
        company?.name ||
        'AGRICOM IMPEX',
      address: sellerAddress,
      country: sellerPartner?.country || company?.country || contract.originCountry || 'INDIA',
      taxId: sellerPartner?.taxId || company?.taxNumber || '',
      contactEmail: sellerPartner?.contactEmail || company?.email || '',
      phone: company?.phone || '',
    };

    const buyerDetails = {
      name:
        contract.buyerCompanyName ||
        buyerPartner?.entityName ||
        'Buyer',
      address:
        buyerPartner?.address ||
        buyerPartner?.loadingAddress ||
        [buyerPartner?.city, buyerPartner?.country].filter(Boolean).join(', ') ||
        '',
      country: buyerPartner?.country || contract.destinationCountry || '',
      taxId: buyerPartner?.taxId || '',
      contactEmail: buyerPartner?.contactEmail || '',
    };

    const brokerDetails = brokerPartner?.id
      ? {
          id: brokerPartner.id,
          name: brokerPartner.entityName || '',
          country: brokerPartner.country || '',
          contactEmail: brokerPartner.contactEmail || '',
        }
      : null;

    const goodsItems: ProformaGoodsItem[] = items.map((it: any, idx: number) => {
      const productName = String(it?.product?.name || 'COMMODITY').trim();
      const hsCode = String(it?.product?.hsCode || '').trim();
      const packingType = String(
        it?.packingType?.name || it?.bagSpecification?.packingType?.name || '',
      ).trim();
      const bagType = String(
        it?.bagType?.name || it?.bagSpecification?.bagType?.name || '',
      ).trim();
      const origin = String(it?.origin || contract.originCountry || '').trim();
      const marking = String(it?.marking || '').trim();
      const qty = Number(it?.quantity || 0);
      const rate = Number(it?.unitPrice || 0);
      const amount = Number(
        it?.amount != null ? it.amount : (qty * rate).toFixed(2),
      );
      const rawUnitCount =
        it?.unitCount != null && Number(it.unitCount) > 0
          ? Number(it.unitCount)
          : idx === 0 && totalShipmentContainers > 0
            ? totalShipmentContainers
            : 0;

      const descLines: string[] = [];
      if (mode === 'SEA' && rawUnitCount > 0) {
        const countLabel = Number.isInteger(rawUnitCount)
          ? String(rawUnitCount)
          : String(Number(rawUnitCount.toFixed(2)));
        const containerLabel = formatContainerType(it?.containerType);
        descLines.push(`${countLabel} × ${containerLabel} CONTAINER OF`);
      }
      const productWithOrigin = [
        productName.toUpperCase(),
        origin ? `${origin.toUpperCase()} ORIGIN` : '',
      ]
        .filter(Boolean)
        .join(' ');
      descLines.push(productWithOrigin);
      if (hsCode) descLines.push(`HS CODE : ${hsCode.toUpperCase()}`);

      const bagSize = getBagWeightKg(it);
      const bagCount = calculateBagCount(qty, bagSize);
      const noAndKindOfPackages = buildPackagesText({
        totalBags: bagCount,
        bagTypeName: bagType,
        packingTypeName: packingType,
        emptyFallback: 'STANDARD PACKING',
      });

      return {
        id: it?.id || idx + 1,
        productName,
        hsCode,
        origin,
        packingType,
        bagType,
        quality: '',
        marking,
        descriptionOfGoods: descLines.join('\n'),
        noAndKindOfPackages,
        quantity: qty,
        quantityUnit: 'MT',
        rate,
        amount,
      };
    });

    const totalQty =
      Number(contract.totalQuantity || 0) ||
      goodsItems.reduce((sum, g) => sum + (Number(g.quantity) || 0), 0);
    const totalAmt =
      Number(contract.totalAmount || 0) ||
      goodsItems.reduce((sum, g) => sum + (Number(g.amount) || 0), 0);
    const avgUnitPrice =
      Number(primaryItem?.unitPrice || 0) ||
      (totalQty > 0 ? Number((totalAmt / totalQty).toFixed(4)) : 0);

    const paymentTermsText = String(contract.paymentTerm?.name || '').trim();
    const parsedAdvance = parseAdvancePaymentTerm(paymentTermsText);
    const hasContractAdvance =
      contract.advancePercentage !== undefined &&
      contract.advancePercentage !== null;
    const effectiveAdvancePct = hasContractAdvance
      ? Number(contract.advancePercentage)
      : parsedAdvance.advancePercentage;
    const amounts = calculateAdvanceAmounts(totalAmt, effectiveAdvancePct);

    const destination =
      contract.enquiryDestination ||
      contract.destinationLocationName ||
      contract.portOfDischarge ||
      contract.destinationCountry ||
      '';

    const transportMode =
      contract.originTransportMode ||
      contract.destinationTransportMode ||
      contract.transportMode ||
      '';

    const domBank: any = contract.domesticBank;
    const resolvedBankDetails =
      contract.bankDetails ||
      (domBank
        ? {
            bankName: domBank.bankName,
            accountName: domBank.accountName || domBank.accountHolderName || '',
            accountNumber: domBank.accountNumber || '',
            iban: domBank.iban || '',
            swiftCode: domBank.swiftCode || '',
            branch: domBank.branch || domBank.branchName || '',
            currency: contract.currencyCode || 'USD',
          }
        : null);

    const enquiryAny: any = contract.enquiry;
    const btAny: any = contract.businessTransaction;
    const businessRef =
      btAny?.businessReference ||
      enquiryAny?.businessReference ||
      enquiryAny?.businessTransaction?.businessReference ||
      btAny?.referenceCode ||
      btAny?.code ||
      contract.exportCommercialCode ||
      contract.contractNumber ||
      '';

    return {
      companyId: contract.companyId ?? null,
      salesContractId: contract.id,
      contractNumber: contract.contractNumber || '',
      businessRef,
      contractDate: contract.contractDate || null,
      exporterRef,
      iecNumber,
      gstNumber,
      sellerDetails,
      buyerDetails,
      brokerDetails,
      productName:
        String(primaryItem?.product?.name || '').trim() ||
        goodsItems[0]?.productName ||
        '',
      origin: String(primaryItem?.origin || contract.originCountry || '').trim(),
      packingType: String(primaryItem?.packingType?.name || '').trim(),
      bagType: String(
        primaryItem?.bagType?.name ||
          primaryItem?.bagSpecification?.bagType?.name ||
          '',
      ).trim(),
      quality: String(primaryItem?.quality || '').trim(),
      marking: String(primaryItem?.marking || '').trim(),
      quantity: totalQty,
      unitPrice: avgUnitPrice,
      currency: contract.currencyCode || 'USD',
      contractValue: amounts.contractValue,
      totalAmount: amounts.totalAmount,
      originCountry: contract.originCountry || '',
      destination,
      incoterm: contract.shipmentType?.name || '',
      transportMode,
      paymentTerms: paymentTermsText,
      advancePercentage: amounts.advancePercentage,
      advanceAmount: amounts.advanceAmount,
      balancePercentage: amounts.balancePercentage,
      balanceAmount: amounts.balanceAmount,
      goodsItems,
      bankDetails: resolvedBankDetails,
      signatureUrl: contract.sellerSignature || null,
      stampUrl: contract.sellerCompanySeal || null,
      signatoryName: contract.sellerAuthorizedSignatory || null,
      declaration: null,
      remarks: null,
      metadata: {
        hsCode: String(primaryItem?.product?.hsCode || '').trim() || null,
        deliveryTerms: contract.shipmentType?.name || null,
        incotermCode: (contract.shipmentType as any)?.code || null,
        placeOfLoading:
          contract.originLocationName || contract.portOfLoading || null,
        placeOfUnloading: destination || null,
        shipmentSchedule: shipments.map((s: any) => ({
          shipmentDate: s.shipmentDate,
          quantity: Number(s.quantity || 0),
          noOfContainers: s.noOfContainers ?? null,
          ratePerMt: s.ratePerMt != null ? Number(s.ratePerMt) : null,
        })),
      },
    };
  }

  private mergeRegeneratedPayload(
    existing: ProformaInvoice,
    mapped: Record<string, any>,
  ): Record<string, any> {
    const existingMeta: Record<string, any> =
      (existing.metadata && typeof existing.metadata === 'object'
        ? existing.metadata
        : {}) as Record<string, any>;
    const overrides: Record<string, boolean> =
      (existingMeta.manualOverrides &&
      typeof existingMeta.manualOverrides === 'object'
        ? existingMeta.manualOverrides
        : {}) as Record<string, boolean>;

    const nextMeta: Record<string, any> = {
      ...(mapped.metadata || {}),
      manualOverrides: { ...overrides },
    };

    const nextPayload: Record<string, any> = {
      ...mapped,
      metadata: nextMeta,
    };

    const pickColumn = (key: string) => {
      if (overrides[key]) {
        nextPayload[key] = (existing as any)[key];
      }
    };

    const pickMetaKey = (key: string) => {
      if (overrides[key] && existingMeta[key] !== undefined) {
        nextMeta[key] = existingMeta[key];
      }
    };

    [
      'piDate',
      'exporterRef',
      'sellerDetails',
      'buyerDetails',
      'brokerDetails',
      'originCountry',
      'destination',
      'incoterm',
      'transportMode',
      'paymentTerms',
      'declaration',
      'remarks',
      'signatureUrl',
      'stampUrl',
      'signatoryName',
      'signatoryDesignation',
      'bankDetails',
      'contractNumber',
      'businessRef',
      'contractDate',
    ].forEach(pickColumn);

    [
      'consigneeDetails',
      'notifyPartyDetails',
      'buyerOtherThanConsignee',
      'carriageBy',
      'truckNo',
      'vesselVoyageName',
      'placeOfReceiptByPreCarrier',
      'placeOfLoading',
      'placeOfUnloading',
      'countryOfFinalDestination',
      'deliveryText',
      'termsOfDeliveryPayment',
      'hsCode',
      'additionalNotes',
      'sellerOrderNo',
      'sellerOrderDate',
      'otherRef',
    ].forEach(pickMetaKey);

    if (overrides.consigneeDetails) {
      nextPayload.buyerDetails = existing.buyerDetails;
    }
    if (overrides.carriageBy) {
      nextPayload.transportMode = existing.transportMode;
    }
    if (overrides.deliveryText) {
      nextPayload.incoterm = existing.incoterm;
    }

    if (overrides.goodsItems && Array.isArray(existing.goodsItems)) {
      const freshItems = Array.isArray(mapped.goodsItems) ? mapped.goodsItems : [];
      nextPayload.goodsItems = existing.goodsItems.map((oldItem: any, idx: number) => {
        const fresh = freshItems[idx];
        return {
          ...oldItem,
          quantity: fresh ? Number(fresh.quantity ?? oldItem.quantity ?? 0) : Number(oldItem.quantity ?? 0),
          rate: fresh ? Number(fresh.rate ?? oldItem.rate ?? 0) : Number(oldItem.rate ?? 0),
          amount: fresh ? Number(fresh.amount ?? oldItem.amount ?? 0) : Number(oldItem.amount ?? 0),
        };
      });
    }

    const mappedSellerForRegen = resolveSellerExporterRef(
      nextPayload.sellerDetails?.name || mapped.sellerDetails?.name,
    );
    if (mappedSellerForRegen) {
      nextPayload.exporterRef = mappedSellerForRegen.exporterRef;
      nextPayload.iecNumber = mappedSellerForRegen.iecNumber;
    }

    return nextPayload;
  }

  /**
   * Auto-creates a Proforma Invoice (or syncs an existing Draft PI) from a Sales Contract.
   * Non-Draft PIs (Issued, Advance Pending, Advance Received, Closed) are never overwritten
   * unless forceRegenerate is requested explicitly by the user.
   */
  async syncOrCreateFromSalesContract(
    salesContractId: number,
    user: any,
    options?: {
      requireAdvanceValidation?: boolean;
      onlyIfDraftExists?: boolean;
      forceRegenerate?: boolean;
      targetPiId?: number;
      advancePercentage?: number | null;
      transaction?: Transaction;
    },
  ): Promise<ProformaInvoice | null> {
    const piFindOpts = {
      where: options?.targetPiId
        ? { id: options.targetPiId }
        : {
            salesContractId,
            status: { [Op.ne]: 'Cancelled' },
          },
      order: [['id', 'DESC']] as any,
      transaction: options?.transaction,
    };

    let contract: SalesContract;
    let existing: ProformaInvoice | null;

    if (!options?.requireAdvanceValidation && !options?.forceRegenerate) {
      existing = await this.piModel.findOne(piFindOpts);
      if (existing && existing.status !== 'Draft') {
        return existing;
      }
      if (!existing && options?.onlyIfDraftExists) {
        return null;
      }
      contract = await this.loadFullSalesContract(
        salesContractId,
        options?.transaction,
      );
    } else {
      [contract, existing] = await Promise.all([
        this.loadFullSalesContract(salesContractId, options?.transaction),
        this.piModel.findOne(piFindOpts),
      ]);
    }

    const paymentTermName = String(contract.paymentTerm?.name || '').trim();
    const { isAdvance } = parseAdvancePaymentTerm(paymentTermName);

    if (options?.requireAdvanceValidation && !isAdvance && contract.advancePercentage == null) {
      throw new BadRequestException(
        'Proforma Invoice can only be generated for Advance Payment terms.',
      );
    }

    if (existing) {
      // Lock automatic SC synchronization once PI moves past Draft, unless user explicitly triggered Regenerate
      if (existing.status !== 'Draft' && !options?.forceRegenerate) {
        return existing;
      }

      const mapped = this.buildMappedPayloadFromContract(
        contract,
        options?.advancePercentage,
      );
      const merged = this.mergeRegeneratedPayload(existing, mapped);
      const contractCode = this.resolveContractCode(contract);
      const expectedBase = `PI-${contractCode}`;
      let nextPiNumberUpdate: Record<string, any> = {};
      if (
        existing.piNumber &&
        existing.piNumber !== expectedBase &&
        !existing.piNumber.startsWith(`${expectedBase}-`)
      ) {
        const companyId = contract.companyId ?? this.resolveCompanyId(user);
        const generated = await this.generateNextPiNumber(
          companyId,
          contractCode,
          options?.transaction,
          existing.id,
        );
        nextPiNumberUpdate = { piNumber: generated.piNumber };
      }

      await existing.update(
        {
          ...merged,
          ...nextPiNumberUpdate,
          updatedBy: user?.id ?? existing.updatedBy,
        },
        { transaction: options?.transaction },
      );
      return this.findOne(existing.id, user);
    }

    if (options?.onlyIfDraftExists) {
      return null;
    }

    const mapped = this.buildMappedPayloadFromContract(
      contract,
      options?.advancePercentage,
    );
    const companyId = contract.companyId ?? this.resolveCompanyId(user);
    const contractCode = this.resolveContractCode(contract);

    const runCreate = async (tx: Transaction) => {
      const { piNumber, sequenceNumber } = await this.generateNextPiNumber(
        companyId,
        contractCode,
        tx,
      );
      return this.piModel.create(
        {
          ...mapped,
          companyId,
          piNumber,
          sequenceNumber,
          piDate: new Date().toISOString().split('T')[0],
          status: 'Draft',
          createdBy: user?.id ?? null,
          updatedBy: user?.id ?? null,
        } as any,
        { transaction: tx },
      );
    };

    if (options?.transaction) {
      return runCreate(options.transaction);
    }

    const seq = this.piModel.sequelize;
    if (seq) {
      return seq.transaction((tx) => runCreate(tx));
    }
    throw new BadRequestException('Database transaction unavailable');
  }

  async createFromContract(salesContractId: number, user: any) {
    return this.syncOrCreateFromSalesContract(salesContractId, user);
  }

  async hasActiveForContract(salesContractId: number): Promise<boolean> {
    if (!salesContractId) return false;
    const count = await this.piModel.count({
      where: {
        salesContractId,
        status: { [Op.ne]: 'Cancelled' },
      },
    });
    return count > 0;
  }

  async getActiveSummaryForContract(salesContractId: number): Promise<{
    id: number;
    piNumber: string;
    status: string;
    advancePercentage: number;
    advanceAmount: number;
    balanceAmount: number;
    totalAmount: number;
    currency: string;
  } | null> {
    if (!salesContractId) return null;
    const pi = await this.piModel.findOne({
      where: {
        salesContractId,
        status: { [Op.ne]: 'Cancelled' },
      },
      attributes: [
        'id',
        'piNumber',
        'status',
        'advancePercentage',
        'advanceAmount',
        'balanceAmount',
        'totalAmount',
        'currency',
      ],
      order: [['id', 'DESC']],
    });
    if (!pi) return null;
    return {
      id: pi.id,
      piNumber: pi.piNumber,
      status: pi.status,
      advancePercentage: Number(pi.advancePercentage ?? 0),
      advanceAmount: Number(pi.advanceAmount ?? 0),
      balanceAmount: Number(pi.balanceAmount ?? 0),
      totalAmount: Number(pi.totalAmount ?? 0),
      currency: pi.currency,
    };
  }

  private resolveSalesContractBusinessReference(row: any): string | null {
    const btRef = String(
      row?.salesContract?.businessTransaction?.businessReference || '',
    ).trim();
    if (btRef) {
      return btRef;
    }
    const rawBusinessRef = String(row?.businessRef || '').trim();
    if (rawBusinessRef && /^REF-/i.test(rawBusinessRef)) {
      return rawBusinessRef;
    }
    if (rawBusinessRef) {
      return rawBusinessRef;
    }
    const fallbackCode = String(
      row?.salesContract?.exportCommercialCode ||
        row?.contractNumber ||
        row?.salesContract?.contractNumber ||
        '',
    ).trim();
    return fallbackCode || null;
  }

  private applyDerivedPiFields(row: any): void {
    if (!row) return;
    const sellerName =
      row?.salesContract?.seller?.entityName ||
      row?.sellerDetails?.name ||
      null;
    const mapped = resolveSellerExporterRef(sellerName);
    if (mapped) {
      if (typeof row.setDataValue === 'function') {
        row.setDataValue('exporterRef', mapped.exporterRef);
        row.setDataValue('iecNumber', mapped.iecNumber);
      }
      row.exporterRef = mapped.exporterRef;
      row.iecNumber = mapped.iecNumber;
    }

    const businessReference = this.resolveSalesContractBusinessReference(row);
    if (typeof row.setDataValue === 'function') {
      row.setDataValue('businessReference', businessReference);
      row.setDataValue('businessRef', businessReference);
    }
    row.businessReference = businessReference;
    row.businessRef = businessReference;
  }

  async findAll(query: QueryProformaInvoiceDto, user: any) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 25;
    const offset = (page - 1) * limit;
    const companyId = this.resolveCompanyId(user);

    const where: any = {};
    if (companyId) {
      where.companyId = companyId;
    }
    if (query.status && query.status !== 'ALL') {
      where.status = query.status;
    }
    if (query.salesContractId) {
      where.salesContractId = Number(query.salesContractId);
    }
    if (query.search?.trim()) {
      const q = `%${query.search.trim()}%`;
      const orConditions: any[] = [
        { piNumber: { [Op.iLike]: q } },
        { contractNumber: { [Op.iLike]: q } },
        { businessRef: { [Op.iLike]: q } },
        { productName: { [Op.iLike]: q } },
        { paymentTerms: { [Op.iLike]: q } },
      ];
      if (this.piModel.sequelize) {
        orConditions.push(
          Sequelize.where(
            Sequelize.literal("COALESCE(buyer_details->>'name', '')"),
            { [Op.iLike]: q },
          ),
        );
      }
      const matchedContractIds = new Set<number>();
      if (typeof this.salesContractModel?.findAll === 'function') {
        const matchedContracts = await this.salesContractModel.findAll({
          where: {
            ...(companyId ? { companyId } : {}),
            [Op.or]: [
              { exportCommercialCode: { [Op.iLike]: q } },
              { contractNumber: { [Op.iLike]: q } },
            ],
          },
          attributes: ['id'],
        });
        for (const c of matchedContracts || []) {
          const cid = Number((c as any).id);
          if (Number.isSafeInteger(cid) && cid > 0) {
            matchedContractIds.add(cid);
          }
        }

        try {
          if (typeof BusinessTransaction?.findAll === 'function') {
            const matchedTxs = await BusinessTransaction.findAll({
              where: {
                ...(companyId ? { companyId } : {}),
                businessReference: { [Op.iLike]: q },
              },
              attributes: ['id'],
            });
            const txIds = (matchedTxs || [])
              .map((t: any) => Number(t.id))
              .filter((tid: number) => Number.isSafeInteger(tid) && tid > 0);
            if (txIds.length > 0) {
              const txContracts = await this.salesContractModel.findAll({
                where: { businessTransactionId: { [Op.in]: txIds } },
                attributes: ['id'],
              });
              for (const c of txContracts || []) {
                const cid = Number((c as any).id);
                if (Number.isSafeInteger(cid) && cid > 0) {
                  matchedContractIds.add(cid);
                }
              }
            }
          }
        } catch {
          // Ignore when BusinessTransaction is not initialized in unit tests
        }
      }
      if (matchedContractIds.size > 0) {
        orConditions.push({
          salesContractId: { [Op.in]: Array.from(matchedContractIds) },
        });
      }
      where[Op.or] = orConditions;
    }

    const sortOrder =
      String(query.sortOrder || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    const order: any[] =
      query.sortBy === 'businessReference'
        ? [
            [
              { model: SalesContract, as: 'salesContract' },
              { model: BusinessTransaction, as: 'businessTransaction' },
              'businessReference',
              sortOrder,
            ],
            ['businessRef', sortOrder],
            ['createdAt', 'DESC'],
          ]
        : query.sortBy === 'piNumber'
          ? [['piNumber', sortOrder]]
          : query.sortBy === 'totalAmount'
            ? [['totalAmount', sortOrder]]
            : query.sortBy === 'productName'
              ? [['productName', sortOrder]]
              : [['createdAt', sortOrder]];

    const { rows, count } = await this.piModel.findAndCountAll({
      where,
      include: [
        {
          model: SalesContract,
          as: 'salesContract',
          attributes: [
            'id',
            'contractNumber',
            'exportCommercialCode',
            'advancePercentage',
            'businessTransactionId',
          ],
          required: false,
          include: [
            {
              model: Partner,
              as: 'seller',
              attributes: ['id', 'entityName'],
              required: false,
            },
            {
              model: BusinessTransaction,
              as: 'businessTransaction',
              attributes: ['id', 'businessReference'],
              required: false,
            },
          ],
        },
      ],
      limit,
      offset,
      order,
    });

    for (const row of rows as any[]) {
      this.applyDerivedPiFields(row);
    }

    return {
      data: rows,
      meta: {
        total: count,
        page,
        limit,
        totalPages: Math.ceil(count / limit),
      },
    };
  }

  async findOne(id: number, user: any) {
    const companyId = this.resolveCompanyId(user);
    const where: any = { id };
    if (companyId) {
      where.companyId = companyId;
    }
    const pi = await this.piModel.findOne({
      where,
      include: [
        {
          model: SalesContract,
          as: 'salesContract',
          attributes: [
            'id',
            'contractNumber',
            'exportCommercialCode',
            'advancePercentage',
            'businessTransactionId',
          ],
          required: false,
          include: [
            {
              model: Partner,
              as: 'seller',
              attributes: ['id', 'entityName'],
              required: false,
            },
            {
              model: BusinessTransaction,
              as: 'businessTransaction',
              attributes: ['id', 'businessReference'],
              required: false,
            },
          ],
        },
      ],
    });
    if (!pi) {
      throw new NotFoundException(`Proforma Invoice #${id} not found`);
    }
    this.applyDerivedPiFields(pi);
    return pi;
  }

  async update(id: number, dto: UpdateProformaInvoiceDto, user: any) {
    const pi = await this.findOne(id, user);
    if (pi.status === 'Cancelled' || pi.status === 'Closed') {
      throw new BadRequestException(
        `Cannot edit a ${pi.status} Proforma Invoice.`,
      );
    }

    // Rule #4: Contract Value and Advance Amount are calculated automatically from Sales Contract
    // and cannot be manually overwritten inside PI Edit Mode.
    const lockedContractValue = Number(pi.contractValue ?? pi.totalAmount ?? 0);
    const lockedAdvancePct =
      pi.salesContract?.advancePercentage != null
        ? Number(pi.salesContract.advancePercentage)
        : Number(pi.advancePercentage ?? 0);
    const amounts = calculateAdvanceAmounts(lockedContractValue, lockedAdvancePct);

    const existingMeta: Record<string, any> =
      (pi.metadata && typeof pi.metadata === 'object' ? pi.metadata : {}) as Record<
        string,
        any
      >;
    const existingOverrides: Record<string, boolean> =
      (existingMeta.manualOverrides &&
      typeof existingMeta.manualOverrides === 'object'
        ? existingMeta.manualOverrides
        : {}) as Record<string, boolean>;

    const nextOverrides: Record<string, boolean> = {
      ...existingOverrides,
      ...(dto.manualOverrides || {}),
    };

    const markOverrideIfProvided = (dtoKey: string, overrideKey = dtoKey) => {
      if (
        (dto as any)[dtoKey] !== undefined &&
        dto.manualOverrides?.[overrideKey] === undefined
      ) {
        nextOverrides[overrideKey] = true;
      }
    };

    [
      ['piDate', 'piDate'],
      ['exporterRef', 'exporterRef'],
      ['contractNumber', 'contractNumber'],
      ['businessRef', 'businessRef'],
      ['otherRef', 'otherRef'],
      ['contractDate', 'contractDate'],
      ['sellerDetails', 'sellerDetails'],
      ['consigneeDetails', 'consigneeDetails'],
      ['buyerDetails', 'consigneeDetails'],
      ['notifyPartyDetails', 'notifyPartyDetails'],
      ['buyerOtherThanConsignee', 'buyerOtherThanConsignee'],
      ['brokerDetails', 'brokerDetails'],
      ['carriageBy', 'carriageBy'],
      ['transportMode', 'carriageBy'],
      ['truckNo', 'truckNo'],
      ['vesselVoyageName', 'vesselVoyageName'],
      ['placeOfReceiptByPreCarrier', 'placeOfReceiptByPreCarrier'],
      ['placeOfLoading', 'placeOfLoading'],
      ['placeOfUnloading', 'placeOfUnloading'],
      ['destination', 'destination'],
      ['originCountry', 'originCountry'],
      ['countryOfFinalDestination', 'countryOfFinalDestination'],
      ['deliveryText', 'deliveryText'],
      ['incoterm', 'deliveryText'],
      ['paymentTerms', 'paymentTerms'],
      ['termsOfDeliveryPayment', 'termsOfDeliveryPayment'],
      ['hsCode', 'hsCode'],
      ['goodsItems', 'goodsItems'],
      ['bankDetails', 'bankDetails'],
      ['declaration', 'declaration'],
      ['remarks', 'remarks'],
      ['additionalNotes', 'additionalNotes'],
      ['signatoryName', 'signatoryName'],
      ['signatoryDesignation', 'signatoryDesignation'],
      ['signatureUrl', 'signatureUrl'],
      ['stampUrl', 'stampUrl'],
    ].forEach(([dKey, oKey]) => markOverrideIfProvided(dKey, oKey));

    // Preserve numeric contract amounts on each goods item while updating editable text fields
    const existingItems = Array.isArray(pi.goodsItems) ? pi.goodsItems : [];
    const nextGoodsItems = Array.isArray(dto.goodsItems)
      ? dto.goodsItems.map((item: any, idx: number) => {
          const orig = existingItems[idx];
          return {
            ...item,
            quantity: orig ? Number(orig.quantity ?? 0) : Number(item.quantity ?? 0),
            rate: orig ? Number(orig.rate ?? 0) : Number(item.rate ?? 0),
            amount: orig ? Number(orig.amount ?? 0) : Number(item.amount ?? 0),
          };
        })
      : pi.goodsItems;

    const nextMeta: Record<string, any> = {
      ...existingMeta,
      ...(dto.metadata && typeof dto.metadata === 'object' ? dto.metadata : {}),
      ...(dto.consigneeDetails !== undefined
        ? { consigneeDetails: dto.consigneeDetails }
        : {}),
      ...(dto.notifyPartyDetails !== undefined
        ? { notifyPartyDetails: dto.notifyPartyDetails }
        : {}),
      ...(dto.buyerOtherThanConsignee !== undefined
        ? { buyerOtherThanConsignee: dto.buyerOtherThanConsignee }
        : {}),
      ...(dto.carriageBy !== undefined ? { carriageBy: dto.carriageBy } : {}),
      ...(dto.truckNo !== undefined ? { truckNo: dto.truckNo } : {}),
      ...(dto.vesselVoyageName !== undefined
        ? { vesselVoyageName: dto.vesselVoyageName }
        : {}),
      ...(dto.placeOfReceiptByPreCarrier !== undefined
        ? { placeOfReceiptByPreCarrier: dto.placeOfReceiptByPreCarrier }
        : {}),
      ...(dto.placeOfLoading !== undefined
        ? { placeOfLoading: dto.placeOfLoading }
        : {}),
      ...(dto.placeOfUnloading !== undefined
        ? { placeOfUnloading: dto.placeOfUnloading }
        : {}),
      ...(dto.countryOfFinalDestination !== undefined
        ? { countryOfFinalDestination: dto.countryOfFinalDestination }
        : {}),
      ...(dto.deliveryText !== undefined
        ? { deliveryText: dto.deliveryText }
        : {}),
      ...(dto.termsOfDeliveryPayment !== undefined
        ? { termsOfDeliveryPayment: dto.termsOfDeliveryPayment }
        : {}),
      ...(dto.hsCode !== undefined ? { hsCode: dto.hsCode } : {}),
      ...(dto.additionalNotes !== undefined
        ? { additionalNotes: dto.additionalNotes }
        : {}),
      ...(dto.otherRef !== undefined ? { otherRef: dto.otherRef } : {}),
      manualOverrides: nextOverrides,
    };

    const resolvedDestination =
      dto.destination !== undefined
        ? dto.destination
        : dto.countryOfFinalDestination !== undefined
          ? dto.countryOfFinalDestination
          : pi.destination;

    const sellerNameForUpdate =
      dto.sellerDetails?.name ||
      (pi as any)?.salesContract?.seller?.entityName ||
      pi.sellerDetails?.name ||
      null;
    const mappedForUpdate = resolveSellerExporterRef(sellerNameForUpdate);

    await pi.update({
      ...(dto.piDate !== undefined ? { piDate: dto.piDate } : {}),
      ...(mappedForUpdate
        ? {
            exporterRef: mappedForUpdate.exporterRef,
            iecNumber: mappedForUpdate.iecNumber,
          }
        : dto.exporterRef !== undefined
          ? { exporterRef: dto.exporterRef }
          : {}),
      ...(dto.contractNumber !== undefined
        ? { contractNumber: dto.contractNumber }
        : {}),
      ...(dto.businessRef !== undefined ? { businessRef: dto.businessRef } : {}),
      ...(dto.contractDate !== undefined ? { contractDate: dto.contractDate } : {}),
      ...(dto.sellerDetails !== undefined
        ? { sellerDetails: dto.sellerDetails }
        : {}),
      ...(dto.buyerDetails !== undefined
        ? { buyerDetails: dto.buyerDetails }
        : dto.consigneeDetails !== undefined
          ? { buyerDetails: dto.consigneeDetails }
          : {}),
      ...(dto.brokerDetails !== undefined
        ? { brokerDetails: dto.brokerDetails }
        : {}),
      ...(dto.origin !== undefined ? { origin: dto.origin } : {}),
      ...(dto.quality !== undefined ? { quality: dto.quality } : {}),
      ...(dto.marking !== undefined ? { marking: dto.marking } : {}),
      ...(dto.packingType !== undefined ? { packingType: dto.packingType } : {}),
      ...(dto.bagType !== undefined ? { bagType: dto.bagType } : {}),
      ...(dto.productName !== undefined ? { productName: dto.productName } : {}),
      ...(dto.originCountry !== undefined
        ? { originCountry: dto.originCountry }
        : {}),
      destination: resolvedDestination,
      ...(dto.incoterm !== undefined
        ? { incoterm: dto.incoterm }
        : dto.deliveryText !== undefined
          ? { incoterm: dto.deliveryText }
          : {}),
      ...(dto.transportMode !== undefined
        ? { transportMode: dto.transportMode }
        : dto.carriageBy !== undefined
          ? { transportMode: dto.carriageBy }
          : {}),
      ...(dto.paymentTerms !== undefined ? { paymentTerms: dto.paymentTerms } : {}),
      goodsItems: nextGoodsItems,
      ...(dto.bankDetails !== undefined ? { bankDetails: dto.bankDetails } : {}),
      ...(dto.declaration !== undefined ? { declaration: dto.declaration } : {}),
      ...(dto.remarks !== undefined ? { remarks: dto.remarks } : {}),
      ...(dto.signatureUrl !== undefined ? { signatureUrl: dto.signatureUrl } : {}),
      ...(dto.stampUrl !== undefined ? { stampUrl: dto.stampUrl } : {}),
      ...(dto.signatoryName !== undefined
        ? { signatoryName: dto.signatoryName }
        : {}),
      ...(dto.signatoryDesignation !== undefined
        ? { signatoryDesignation: dto.signatoryDesignation }
        : {}),
      metadata: nextMeta,
      contractValue: amounts.contractValue,
      totalAmount: amounts.totalAmount,
      advancePercentage: amounts.advancePercentage,
      advanceAmount: amounts.advanceAmount,
      balancePercentage: amounts.balancePercentage,
      balanceAmount: amounts.balanceAmount,
      updatedBy: user?.id ?? pi.updatedBy,
    } as any);

    return this.findOne(id, user);
  }

  async updateStatus(id: number, status: string, user: any) {
    if (!PROFORMA_INVOICE_STATUSES.includes(status as any)) {
      throw new BadRequestException(
        `Invalid Proforma Invoice status "${status}". Allowed: ${PROFORMA_INVOICE_STATUSES.join(', ')}`,
      );
    }

    const pi = await this.findOne(id, user);
    await pi.update({
      status,
      updatedBy: user?.id ?? pi.updatedBy,
    });
    return pi;
  }

  async cancel(id: number, user: any) {
    const pi = await this.findOne(id, user);
    if (pi.status === 'Cancelled') {
      return pi;
    }
    await pi.update({
      status: 'Cancelled',
      updatedBy: user?.id ?? pi.updatedBy,
    });
    return pi;
  }

  async regenerate(id: number, user: any) {
    const pi = await this.findOne(id, user);
    if (!pi.salesContractId) {
      throw new BadRequestException(
        'Cannot regenerate Proforma Invoice without a linked Sales Contract.',
      );
    }
    if (pi.status === 'Cancelled' || pi.status === 'Closed') {
      throw new BadRequestException(
        `Cannot regenerate a ${pi.status} Proforma Invoice.`,
      );
    }

    return this.syncOrCreateFromSalesContract(pi.salesContractId, user, {
      forceRegenerate: true,
      targetPiId: pi.id,
    });
  }
}
