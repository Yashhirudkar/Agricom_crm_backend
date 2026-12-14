import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Op } from 'sequelize';
import { Transaction } from 'sequelize';
import { Quotation } from '../models/quotation.model';
import { QuotationItem } from '../models/quotation-item.model';
import { QuotationSequence } from '../models/quotation-sequence.model';
import { PartnerFollowUp } from '../../masters/partner/partner-followup.model';
import { Partner } from '../../masters/partner/partner.model';
import { Product } from '../../masters/product/product.model';
import { BagSpecification } from '../../masters/bag-specs/models/bag-specification.model';
import { PackingType } from '../../masters/bag-specs/models/packing-type.model';
import { BagType } from '../../masters/bag-specs/models/bag-type.model';
import { PartnerRole } from '../../masters/partner-role/partner-role.model';
import { User } from '../../users/models/user.model';
import { CreateQuotationDto } from '../dto/create-quotation.dto';
import { UpdateQuotationDto } from '../dto/update-quotation.dto';
import { QueryQuotationDto } from '../dto/query-quotation.dto';
import { QuotationNumberService } from './quotation-number.service';
import { Enquiry } from '../../enquiries/models/enquiry.model';
import { BusinessTransaction } from '../../system/models/business-transaction.model';
import {
  isBusinessReferenceSearch,
  resolveBusinessTransactionId,
} from '../../system/utils/business-reference-query.util';

const QUOTATION_INCLUDE = [
  {
    model: BusinessTransaction,
    as: 'businessTransaction',
    attributes: ['id', 'businessReference'],
    required: false,
  },
  {
    model: Partner,
    as: 'buyer',
    attributes: ['id', 'entityName', 'country', 'partnerRoleId'],
    include: [
      {
        model: PartnerRole,
        attributes: ['id', 'name'],
      },
    ],
  },
  {
    model: Partner,
    as: 'importer',
    attributes: ['id', 'entityName', 'country', 'partnerRoleId'],
    required: false,
    include: [
      {
        model: PartnerRole,
        attributes: ['id', 'name'],
      },
    ],
  },
  {
    model: User,
    as: 'createdByUser',
    attributes: ['id', 'name'],
    required: false,
  },
  {
    model: User,
    as: 'generatedByUser',
    attributes: ['id', 'name'],
    required: false,
  },
];

const ITEM_INCLUDE = [
  {
    model: Product,
    attributes: ['id', 'name', 'qualitySubType'],
  },
  {
    model: BagSpecification,
    as: 'bagSpecification',
    required: false,
    include: [
      { model: BagType, attributes: ['id', 'name'] },
      { model: PackingType, attributes: ['id', 'name'] },
    ],
  },
  {
    model: PackingType,
    as: 'packingType',
    required: false,
    attributes: ['id', 'name'],
  },
];

@Injectable()
export class QuotationService {
  constructor(
    @InjectModel(Quotation)
    private readonly quotationModel: typeof Quotation,
    @InjectModel(QuotationItem)
    private readonly itemModel: typeof QuotationItem,
    @InjectModel(QuotationSequence)
    private readonly sequenceModel: typeof QuotationSequence,
    @InjectModel(PartnerFollowUp)
    private readonly followUpModel: typeof PartnerFollowUp,
    private readonly sequelize: Sequelize,
    private readonly quotationNumberService: QuotationNumberService,
  ) {}
  private async validateForeignKeys(companyId: number, dto: any) {
    const partnerIds = [
      ...new Set([dto.buyerId, dto.importerId].filter(Boolean) as number[]),
    ];
    const productIds: number[] = Array.from(
      new Set(
        (dto.items || [])
          .map((i: any) => Number(i.productId))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    );
    const packagingIds: number[] = Array.from(
      new Set(
        (dto.items || [])
          .map((i: any) => Number(i.packagingId))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    );
    const packingTypeIds: number[] = Array.from(
      new Set(
        (dto.items || [])
          .map((i: any) => Number(i.packingTypeId))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    );

    const [partners, products, bagTypes, packingTypes] = await Promise.all([
      partnerIds.length > 0
        ? Partner.findAll({
            where: { id: { [Op.in]: partnerIds }, companyId },
            attributes: ['id'],
            raw: true,
          })
        : Promise.resolve([]),
      productIds.length > 0
        ? Product.findAll({
            where: { id: { [Op.in]: productIds }, companyId },
            attributes: ['id'],
            raw: true,
          })
        : Promise.resolve([]),
      packagingIds.length > 0
        ? BagType.findAll({
            where: { id: { [Op.in]: packagingIds }, companyId },
            attributes: ['id'],
            raw: true,
          })
        : Promise.resolve([]),
      packingTypeIds.length > 0
        ? PackingType.findAll({
            where: { id: { [Op.in]: packingTypeIds }, companyId },
            attributes: ['id'],
            raw: true,
          })
        : Promise.resolve([]),
    ]);

    const partnerSet = new Set(partners.map((p) => p.id));
    if (dto.buyerId && !partnerSet.has(dto.buyerId)) {
      throw new BadRequestException(
        'Buyer not found or does not belong to company',
      );
    }
    if (dto.importerId && !partnerSet.has(dto.importerId)) {
      throw new BadRequestException(
        'Importer not found or does not belong to company',
      );
    }

    const prodSet = new Set(products.map((p) => p.id));
    const bagSet = new Set(bagTypes.map((b) => b.id));
    const packSet = new Set(packingTypes.map((p) => p.id));

    for (const item of dto.items || []) {
      if (item.productId && !prodSet.has(item.productId)) {
        throw new BadRequestException(
          'Product not found or does not belong to company',
        );
      }
      if (item.packagingId && !bagSet.has(item.packagingId)) {
        throw new BadRequestException(
          'Packaging/Bag Type not found or does not belong to company',
        );
      }
      if (item.packingTypeId && !packSet.has(item.packingTypeId)) {
        throw new BadRequestException(
          'Packing Type not found or does not belong to company',
        );
      }
    }
  }

  // ─── CREATE ───────────────────────────────────────────────────────────────

  async create(
    dto: CreateQuotationDto,
    userId: number,
    companyId?: number,
  ): Promise<Quotation> {
    if (dto.enquiryId && !companyId) {
      throw new BadRequestException(
        'A company context is required to link a quotation to an enquiry',
      );
    }

    const [, linkedEnquiry] = await Promise.all([
      companyId ? this.validateForeignKeys(companyId, dto) : Promise.resolve(),
      dto.enquiryId
        ? Enquiry.findOne({
            where: {
              id: dto.enquiryId,
              ...(companyId ? { companyId } : {}),
            },
            attributes: ['id', 'businessTransactionId'],
          })
        : Promise.resolve(null),
    ]);

    if (dto.enquiryId && !linkedEnquiry) {
      throw new NotFoundException(
        'Enquiry not found or does not belong to company',
      );
    }

    const createdId = await this.sequelize.transaction(async (tx) => {
      // 1. Generate atomic, concurrency-safe quotation number
      const period = QuotationNumberService.currentPeriod();
      const quotationNumber = await this.quotationNumberService.nextNumber(
        period,
        tx,
      );

      // 2. Create quotation header
      const quotation = await this.quotationModel.create(
        {
          quotationNumber,
          status: 'Generated',
          buyerId: dto.buyerId,
          importerId: dto.importerId ?? null,
          destinationCountry: dto.destinationCountry,
          enquiryId: linkedEnquiry?.id ?? null,
          businessTransactionId: linkedEnquiry?.businessTransactionId ?? null,
          followUpId: dto.followUpId ?? null,
          currencyCode: dto.currencyCode,
          validUntil: dto.validUntil ?? null,
          generatedBy: userId,
          generatedAt: new Date(),
          createdBy: userId,
          companyId: companyId ?? null,
        },
        { transaction: tx },
      );

      // 3. Create quotation item (Phase-1: exactly 1)
      const itemDto = dto.items[0];
      await Promise.all([
        this.itemModel.create(
          {
            quotationId: quotation.id,
            productId: itemDto.productId,
            subTypeSpec: itemDto.subTypeSpec ?? null,
            packagingId: itemDto.packagingId ?? null,
            packingTypeId: itemDto.packingTypeId ?? null,
            purity: itemDto.purity ?? null,
            offeredPrice: itemDto.offeredPrice,
            sortOrder: 0,
          },
          { transaction: tx },
        ),
        this.followUpModel.create(
          {
            partnerId: dto.buyerId,
            entityType: 'Quotation',
            entityId: quotation.id,
            communicationType: 'QUOTATION',
            followupDate: new Date(),
            status: 'Completed',
            ourResponse: null,
            createdBy: userId,
            isActive: true,
          },
          { transaction: tx },
        ),
      ]);

      return quotation.id;
    });

    // Return fully-loaded quotation post-commit
    return this.findOne(createdId, undefined, companyId);
  }

  // ─── READ (LIST) ──────────────────────────────────────────────────────────

  async findAll(query: QueryQuotationDto & { companyId?: number }) {
    const {
      buyerId,
      importerId,
      status,
      search,
      businessReference,
      page = 1,
      limit = 10,
    } = query;
    const offset = (page - 1) * limit;

    const whereClause: any = { deletedAt: null };
    // Tenant isolation
    if (query.companyId) whereClause.companyId = query.companyId;

    if (buyerId) whereClause.buyerId = buyerId;
    if (importerId) whereClause.importerId = importerId;
    if (status) whereClause.status = status;
    const isRefSearch = Boolean(search && isBusinessReferenceSearch(search));
    const [businessRefTxId, searchTxId] = await Promise.all([
      businessReference
        ? resolveBusinessTransactionId(businessReference, query.companyId)
        : Promise.resolve(undefined),
      isRefSearch
        ? resolveBusinessTransactionId(search!, query.companyId)
        : Promise.resolve(null),
    ]);

    if (businessReference) {
      whereClause.businessTransactionId = businessRefTxId ?? -1;
    }
    if (search) {
      const searchConditions: any[] = [
        { quotationNumber: { [Op.iLike]: `%${search}%` } },
      ];
      if (isRefSearch && searchTxId !== null) {
        searchConditions.push({ businessTransactionId: searchTxId });
      }
      whereClause[Op.or] = searchConditions;
    }

    const sortDirection =
      String(query.sortOrder || 'DESC').toUpperCase() === 'ASC'
        ? 'ASC'
        : 'DESC';
    const { rows, count } = await this.quotationModel.findAndCountAll({
      where: whereClause,
      limit: Number(limit),
      offset: Number(offset),
      order:
        query.sortBy === 'businessReference'
          ? [
              [
                { model: BusinessTransaction, as: 'businessTransaction' },
                'businessReference',
                sortDirection,
              ],
            ]
          : [['createdAt', 'DESC']],
      include: [
        ...QUOTATION_INCLUDE,
        {
          model: QuotationItem,
          as: 'items',
          separate: true,
          include: ITEM_INCLUDE,
        },
      ],
      distinct: true,
    });

    return {
      data: rows.map((row) => {
        const data = row.toJSON();
        return {
          ...data,
          businessReference:
            data.businessTransaction?.businessReference ?? null,
        };
      }),
      total: count,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.ceil(count / limit),
    };
  }

  // ─── READ (SINGLE) ────────────────────────────────────────────────────────

  async findOne(
    id: number,
    transaction?: Transaction,
    companyId?: number,
  ): Promise<Quotation> {
    const where: any = { id, deletedAt: null };
    if (companyId) where.companyId = companyId;
    const quotation = await this.quotationModel.findOne({
      where,
      include: [
        ...QUOTATION_INCLUDE,
        {
          model: QuotationItem,
          as: 'items',
          include: ITEM_INCLUDE,
        },
      ],
      transaction,
    });

    if (!quotation) {
      throw new NotFoundException(`Quotation #${id} not found`);
    }
    return quotation;
  }

  // ─── UPDATE (PATCH) ───────────────────────────────────────────────────────

  async update(
    id: number,
    dto: UpdateQuotationDto,
    userId: number,
    companyId?: number,
  ): Promise<Quotation> {
    const where: any = { id, deletedAt: null };
    if (companyId) where.companyId = companyId;
    const quotation = await this.quotationModel.findOne({ where });

    if (!quotation) {
      throw new NotFoundException(`Quotation #${id} not found`);
    }

    if (companyId) {
      await this.validateForeignKeys(companyId, dto);
    }

    const allowedStatuses = [
      'Draft',
      'Generated',
      'Sent',
      'Accepted',
      'Rejected',
      'Expired',
      'Cancelled',
    ];
    if (dto.status && !allowedStatuses.includes(dto.status)) {
      throw new BadRequestException(`Invalid status: ${dto.status}`);
    }

    await quotation.update({
      ...(dto.importerId !== undefined && { importerId: dto.importerId }),
      ...(dto.destinationCountry && {
        destinationCountry: dto.destinationCountry,
      }),
      ...(dto.currencyCode && { currencyCode: dto.currencyCode }),
      ...(dto.validUntil !== undefined && { validUntil: dto.validUntil }),
      ...(dto.status && { status: dto.status }),
      lastModifiedBy: userId,
      lastModifiedAt: new Date(),
    });

    return this.findOne(id);
  }

  // ─── SOFT DELETE ──────────────────────────────────────────────────────────

  async softDelete(
    id: number,
    userId: number,
    companyId?: number,
  ): Promise<{ success: boolean; message: string }> {
    const where: any = { id, deletedAt: null };
    if (companyId) where.companyId = companyId;
    const quotation = await this.quotationModel.findOne({ where });

    if (!quotation) {
      throw new NotFoundException(`Quotation #${id} not found`);
    }

    await quotation.update({
      deletedAt: new Date(),
      deletedBy: userId,
      status: 'Cancelled',
      lastModifiedBy: userId,
      lastModifiedAt: new Date(),
    });

    return {
      success: true,
      message: `Quotation ${quotation.quotationNumber} cancelled and soft-deleted`,
    };
  }
}
