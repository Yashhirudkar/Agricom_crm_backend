import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op } from 'sequelize';
import { Category } from './category.model';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { QueryCategoryDto } from './dto/query-category.dto';
import { DeletionValidatorService } from '../deletion-validator.service';
import { AuditService } from '../../audit/services/audit.service';
import { TtlCache } from '../../common/utils/ttl-cache';

@Injectable()
export class CategoryService {
  private readonly listCache = new TtlCache<any>(120_000, 100);

  constructor(
    @InjectModel(Category)
    private readonly categoryModel: typeof Category,
    private readonly deletionValidator: DeletionValidatorService,
    private readonly auditService: AuditService,
  ) {}

  async create(dto: CreateCategoryDto, user?: any): Promise<Category> {
    const companyId: number = user?.companyId;
    const normalizedName = dto.name.trim().toUpperCase();

    const existing = await this.categoryModel.findOne({
      where: { name: normalizedName, companyId },
    });

    if (existing) {
      throw new BadRequestException(
        `Category with name '${normalizedName}' already exists`,
      );
    }

    const created = await this.categoryModel.create({
      ...dto,
      name: normalizedName,
      companyId,
    });
    this.listCache.clear();
    return created;
  }

  async findAll(query: QueryCategoryDto & { companyId?: number }) {
    const { search, isActive, page = 1, limit = 10 } = query;
    const cacheKey = !search
      ? `list:${query.companyId ?? 'all'}:${isActive ?? 'all'}:${page}:${limit}`
      : null;
    if (cacheKey) {
      const cached = this.listCache.get(cacheKey);
      if (cached) return cached;
    }
    const offset = (page - 1) * limit;

    const whereClause: any = {};
    // Tenant isolation
    if (query.companyId) whereClause.companyId = query.companyId;
    if (search) {
      whereClause.name = { [Op.iLike]: `%${search}%` };
    }
    if (isActive !== undefined) {
      whereClause.isActive = isActive;
    }

    const { rows, count } = await this.categoryModel.findAndCountAll({
      where: whereClause,
      limit: Number(limit),
      offset: Number(offset),
      order: [['createdAt', 'DESC']],
    });

    const result = {
      data: rows,
      total: count,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.ceil(count / limit),
    };
    if (cacheKey) {
      this.listCache.set(cacheKey, result);
    }
    return result;
  }

  async findOne(id: number, companyId?: number): Promise<Category> {
    const where: any = { id, isActive: true };
    if (companyId) where.companyId = companyId;
    const category = await this.categoryModel.findOne({ where });
    if (!category) {
      throw new NotFoundException('Category not found');
    }
    return category;
  }

  async findOneActive(id: number, companyId?: number): Promise<Category> {
    return this.findOne(id, companyId);
  }

  async findOneAnyState(id: number, companyId?: number): Promise<Category> {
    const where: any = { id };
    if (companyId) where.companyId = companyId;
    const category = await this.categoryModel.findOne({ where });
    if (!category) {
      throw new NotFoundException('Category not found');
    }
    return category;
  }

  async update(
    id: number,
    dto: UpdateCategoryDto,
    user?: any,
  ): Promise<Category> {
    const companyId = user?.companyId;
    const category = await this.findOneActive(id, companyId);

    if (dto.name) {
      const normalizedName = dto.name.trim().toUpperCase();
      const where: any = { name: normalizedName, id: { [Op.ne]: id } };
      if (companyId) where.companyId = companyId;
      const existing = await this.categoryModel.findOne({ where });

      if (existing) {
        throw new BadRequestException(
          `Category with name '${normalizedName}' already exists`,
        );
      }
      dto.name = normalizedName;
    }

    await category.update(dto);
    this.listCache.clear();
    return category.reload();
  }

  async restore(id: number, user: any): Promise<Category> {
    const category = await this.findOneAnyState(id, user?.companyId);
    const oldIsActive = category.isActive;
    await category.update({ isActive: true });
    this.listCache.clear();

    await this.auditService.writeLog({
      clientId: user.clientId || null,
      companyId: user.companyId || null,
      userId: user.userId,
      entityType: 'Category',
      entityId: category.id,
      action: 'RESTORE',
      oldValue: { isActive: oldIsActive },
      newValue: { isActive: true },
    });

    return category.reload();
  }

  async remove(id: number, reason?: string, user?: any): Promise<Category> {
    const category = await this.findOneActive(id, user?.companyId);
    await category.update({ isActive: false });
    this.listCache.clear();

    if (user) {
      await this.auditService.writeLog({
        clientId: user.clientId || null,
        companyId: user.companyId || null,
        userId: user.userId,
        entityType: 'Category',
        entityId: id,
        action: 'DELETE',
        oldValue: {
          isActive: true,
          deletedAt: new Date(),
          deletedBy: user.userId,
          deleteReason: reason || 'Deactivated',
        },
        newValue: { isActive: false },
      });
    }

    return category.reload();
  }

  async removePermanent(id: number, reason: string, user: any): Promise<void> {
    const category = await this.findOneAnyState(id, user?.companyId);
    await this.deletionValidator.validateCategoryDelete(id);

    const oldValue = {
      ...category.toJSON(),
      deletedAt: new Date(),
      deletedBy: user.userId,
      deleteReason: reason || 'No reason provided',
    };

    await category.destroy();
    this.listCache.clear();

    await this.auditService.writeLog({
      clientId: user.clientId || null,
      companyId: user.companyId || null,
      userId: user.userId,
      entityType: 'Category',
      entityId: id,
      action: 'FORCE_DELETE',
      oldValue,
      newValue: null,
    });
  }
}
