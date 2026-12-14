import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op, Transaction } from 'sequelize';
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
      contract?.exportCommercialCode || contract?.contractNumber || 'SC',
    ).trim();
    const cleaned = raw
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return cleaned || 'SC';
  }

  private async generateNextPiNumber(
    companyId: number | null,
    contractCode: string,
    transaction: Transaction,
  ): Promise<{ piNumber: string; sequenceNumber: number }> {
    const seqWhere: any = { prefix: 'PI' };
    if (companyId) {
      seqWhere.companyId = companyId;
    }

    let seqRecord = await this.sequenceModel.findOne({
      where: seqWhere,
      transaction,
      lock: transaction.LOCK.UPDATE,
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
          formatPattern: '{PREFIX}-{SEQ}-{CONTRACT}',
        } as any,
        { transaction },
      );
    } else {
      nextSeq = (seqRecord.currentSequence || 0) + 1;
      await seqRecord.update({ currentSequence: nextSeq }, { transaction });
    }

    const padLen = seqRecord.paddingLength || 3;
    const seqStr = String(nextSeq).padStart(padLen, '0');
    const pattern = seqRecord.formatPattern || '{PREFIX}-{SEQ}-{CONTRACT}';
    let piNumber = pattern
      .replace('{PREFIX}', seqRecord.prefix || 'PI')
      .replace('{SEQ}', seqStr)
      .replace('{CONTRACT}', contractCode || 'SC');

    const exists = await this.piModel.findOne({
      where: { piNumber },
      transaction,
    });
    if (exists) {
      piNumber = `${piNumber}-${Date.now().toString().slice(-4)}`;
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
        { model: Enquiry, as: 'enquiry', required: false },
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
              include: [{ model: BagType, as: 'bagType', required: false }],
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

    const iecNumber =
      sellerPartner?.taxId ||
      company?.registrationNumber ||
      company?.taxNumber ||
      '0307027422';
    const gstNumber = company?.taxNumber || sellerPartner?.taxId || '';
    const exporterRef = iecNumber ? `I.E.C. NO.${iecNumber}` : 'I.E.C. NO.0307027422';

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
      const packingType = String(it?.packingType?.name || '').trim();
      const bagType = String(
        it?.bagType?.name || it?.bagSpecification?.bagType?.name || '',
      ).trim();
      const origin = String(it?.origin || contract.originCountry || '').trim();
      const quality = String(it?.quality || '').trim();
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
      descLines.push(productName.toUpperCase());
      if (hsCode) descLines.push(`HS CODE : ${hsCode.toUpperCase()}`);
      if (quality) descLines.push(quality);
      if (origin) descLines.push(`${origin.toUpperCase()} ORIGIN`);

      const pkgLines = [];
      if (bagType) pkgLines.push(bagType.toUpperCase());
      if (packingType) pkgLines.push(packingType.toUpperCase());

      return {
        id: it?.id || idx + 1,
        productName,
        hsCode,
        origin,
        packingType,
        bagType,
        quality,
        marking,
        descriptionOfGoods: descLines.join('\n'),
        noAndKindOfPackages: pkgLines.join('\n') || 'STANDARD PACKING',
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
      enquiryAny?.businessReference ||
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
      remarks: contract.remarks || null,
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

  /**
   * Auto-creates a Proforma Invoice (or syncs an existing Draft PI) from a Sales Contract.
   * Non-Draft PIs (Issued, Advance Pending, Advance Received, Closed) are never overwritten.
   */
  async syncOrCreateFromSalesContract(
    salesContractId: number,
    user: any,
    options?: {
      requireAdvanceValidation?: boolean;
      onlyIfDraftExists?: boolean;
      advancePercentage?: number | null;
      transaction?: Transaction;
    },
  ): Promise<ProformaInvoice | null> {
    const piFindOpts = {
      where: {
        salesContractId,
        status: { [Op.ne]: 'Cancelled' },
      },
      order: [['id', 'DESC']] as any,
      transaction: options?.transaction,
    };

    let contract: SalesContract;
    let existing: ProformaInvoice | null;

    if (!options?.requireAdvanceValidation) {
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
      // Lock automatic synchronization once PI moves past Draft
      if (existing.status !== 'Draft') {
        return existing;
      }

      const mapped = this.buildMappedPayloadFromContract(
        contract,
        options?.advancePercentage,
      );
      await existing.update(
        {
          ...mapped,
          updatedBy: user?.id ?? existing.updatedBy,
        },
        { transaction: options?.transaction },
      );
      return existing;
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
      where[Op.or] = [
        { piNumber: { [Op.iLike]: q } },
        { contractNumber: { [Op.iLike]: q } },
        { businessRef: { [Op.iLike]: q } },
        { productName: { [Op.iLike]: q } },
        { paymentTerms: { [Op.iLike]: q } },
      ];
    }

    const { rows, count } = await this.piModel.findAndCountAll({
      where,
      include: [
        {
          model: SalesContract,
          as: 'salesContract',
          attributes: ['id', 'contractNumber', 'advancePercentage'],
          required: false,
        },
      ],
      limit,
      offset,
      order: [['createdAt', 'DESC']],
    });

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
          attributes: ['id', 'contractNumber', 'advancePercentage'],
          required: false,
        },
      ],
    });
    if (!pi) {
      throw new NotFoundException(`Proforma Invoice #${id} not found`);
    }
    return pi;
  }

  async update(id: number, dto: UpdateProformaInvoiceDto, user: any) {
    const pi = await this.findOne(id, user);
    if (pi.status !== 'Draft') {
      throw new BadRequestException(
        'Only Draft Proforma Invoices can be edited.',
      );
    }

    const nextTotal =
      dto.totalAmount !== undefined
        ? Number(dto.totalAmount)
        : dto.quantity !== undefined || dto.unitPrice !== undefined
          ? Number(dto.quantity ?? pi.quantity) *
            Number(dto.unitPrice ?? pi.unitPrice)
          : Number(pi.totalAmount);

    const nextAdvancePct =
      dto.advancePercentage !== undefined
        ? Number(dto.advancePercentage)
        : dto.paymentTerms !== undefined
          ? parseAdvancePaymentTerm(dto.paymentTerms).advancePercentage
          : Number(pi.advancePercentage);

    const amounts = calculateAdvanceAmounts(nextTotal, nextAdvancePct);

    await pi.update({
      ...dto,
      contractValue: amounts.contractValue,
      totalAmount: amounts.totalAmount,
      advancePercentage: amounts.advancePercentage,
      advanceAmount: amounts.advanceAmount,
      balancePercentage: amounts.balancePercentage,
      balanceAmount: amounts.balanceAmount,
      updatedBy: user?.id ?? pi.updatedBy,
    } as any);

    return pi;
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
    if (pi.status !== 'Draft' && pi.status !== 'Cancelled') {
      throw new BadRequestException(
        'Only Draft or Cancelled Proforma Invoices can be regenerated.',
      );
    }

    return this.syncOrCreateFromSalesContract(pi.salesContractId, user);
  }
}
