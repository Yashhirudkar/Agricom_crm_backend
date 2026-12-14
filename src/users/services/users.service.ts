import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { User } from '../models/user.model';
import { Role } from '../../rbac/models/role.model';
import { RoleActionPermission } from '../../rbac/models/role-action-permission.model';
import { ResourceAction } from '../../system/models/resource-action.model';
import { ModuleResource } from '../../system/models/module-resource.model';
import { Company } from '../../companies/models/company.model';
import { UserCompany } from '../models/user-company.model';
import { Client } from '../../clients/models/client.model';
import { Op } from 'sequelize';
import * as bcrypt from 'bcryptjs';
import { AuditService } from '../../audit/services/audit.service';
import { invalidateUserRbacCache } from '../../rbac/guards/permissions.guard';

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User)
    private userModel: typeof User,
    @InjectModel(Company)
    private companyModel: typeof Company,
    @InjectModel(UserCompany)
    private userCompanyModel: typeof UserCompany,
    @InjectModel(Role)
    private roleModel: typeof Role,
    private readonly auditService: AuditService,
  ) {}

  async create(
    name: string,
    email: string,
    passwordHash: string,
  ): Promise<User> {
    const normalizedEmail = email.toLowerCase().trim();
    return this.userModel.create({
      name,
      email: normalizedEmail,
      password: passwordHash,
    });
  }

  async findByEmail(email: string): Promise<User | null> {
    const normalizedEmail = email.toLowerCase().trim();
    return this.userModel.findOne({
      where: { email: normalizedEmail },
      include: [
        {
          model: Role,
          through: { attributes: [] },
          attributes: ['id', 'name'],
        },
      ],
    });
  }

  async findById(id: number): Promise<User | null> {
    return this.userModel.findByPk(id);
  }

  async findByIdWithWorkspaces(id: number): Promise<User | null> {
    return this.userModel.findByPk(id, {
      include: [
        {
          model: Client,
          attributes: ['id', 'name'],
        },
        {
          model: Role,
          through: { attributes: [] },
          attributes: ['id', 'name', 'description'],
        },
        {
          model: UserCompany,
          include: [
            {
              model: Company,
              attributes: ['id', 'name', 'clientId', 'logoUrl', 'country'],
            },
            {
              model: Role,
              attributes: ['id', 'name'],
            },
          ],
        },
      ],
    });
  }

  async findByIdWithRoles(id: number): Promise<User | null> {
    return this.userModel.findByPk(id, {
      include: [
        {
          model: Client,
          attributes: ['id', 'name'],
        },
        {
          model: Role,
          through: { attributes: [] },
          attributes: ['id', 'name', 'description'],
        },
        {
          model: UserCompany,
          include: [
            {
              model: Company,
              attributes: ['id', 'name', 'clientId', 'logoUrl', 'country'],
            },
            {
              model: Role,
              attributes: ['id', 'name'],
              include: [
                {
                  model: RoleActionPermission,
                  include: [
                    {
                      model: ResourceAction,
                      include: [{ model: ModuleResource }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  }

  async getUsers(filters?: {
    clientId?: number | null;
    companyId?: number | null;
    roleId?: number | null;
    status?: string | null;
    search?: string | null;
    page?: number;
    limit?: number;
  }): Promise<{ data: User[]; meta: any }> {
    const where: any = {};
    const userCompanyWhere: any = {};
    let userCompanyRequired = false;

    if (filters) {
      if (filters.clientId !== undefined && filters.clientId !== null) {
        where.clientId = filters.clientId;
      }
      if (filters.status) {
        where.status = filters.status;
      }
      if (filters.search) {
        where[Op.or] = [
          { name: { [Op.iLike]: `%${filters.search}%` } },
          { email: { [Op.iLike]: `%${filters.search}%` } },
        ];
      }
      if (filters.companyId) {
        userCompanyWhere.companyId = filters.companyId;
        userCompanyRequired = true;
      }
      if (filters.roleId) {
        userCompanyWhere.roleId = filters.roleId;
        userCompanyRequired = true;
      }
    }

    const page = filters?.page || 1;
    const limit = filters?.limit || 20;
    const offset = (page - 1) * limit;

    const { rows, count } = await this.userModel.findAndCountAll({
      where,
      limit,
      offset,
      attributes: { exclude: ['password'] },
      include: [
        {
          model: Role,
          through: { attributes: [] },
          attributes: ['id', 'name'],
        },
        {
          model: UserCompany,
          where:
            Object.keys(userCompanyWhere).length > 0
              ? userCompanyWhere
              : undefined,
          required: userCompanyRequired,
          include: [
            { model: Company, attributes: ['id', 'name', 'logoUrl'] },
            { model: Role, attributes: ['id', 'name'] },
          ],
        },
      ],
      order: [['createdAt', 'DESC']],
      distinct: true,
    });

    return {
      data: rows,
      meta: {
        page: Number(page),
        limit: Number(limit),
        total: count,
        totalPages: Math.ceil(count / limit),
      },
    };
  }

  async createUser(
    data: {
      name: string;
      email: string;
      password: string;
      clientId: number | null;
      status?: string;
      isActive?: boolean;
      companies?: { companyId: number; roleId?: number }[];
    },
    actor?: any,
    transaction?: any,
  ): Promise<User> {
    const normalizedEmail = data.email.toLowerCase().trim();
    const existing = await this.userModel.findOne({
      where: { email: normalizedEmail },
    });
    if (existing) throw new ConflictException('Email is already registered');

    // Verify companies and roles belong to clientId (batched)
    if (data.companies && data.companies.length > 0) {
      const companyIds = [...new Set(data.companies.map((c) => c.companyId))];
      const roleIds = [
        ...new Set(
          data.companies
            .map((c) => c.roleId)
            .filter((rid): rid is number => Boolean(rid)),
        ),
      ];

      const [companies, roles] = await Promise.all([
        this.companyModel.findAll({
          where: { id: { [Op.in]: companyIds } },
          attributes: ['id', 'clientId'],
          raw: true,
        }),
        roleIds.length > 0
          ? this.roleModel.findAll({
              where: { id: { [Op.in]: roleIds } },
              attributes: ['id', 'clientId'],
              raw: true,
            })
          : Promise.resolve([]),
      ]);

      const companyMap = new Map(companies.map((c) => [c.id, c]));
      const roleMap = new Map(roles.map((r) => [r.id, r]));

      for (const item of data.companies) {
        const company = companyMap.get(item.companyId);
        if (!company) throw new NotFoundException('Company not found');
        if (
          data.clientId !== null &&
          String(company.clientId) !== String(data.clientId)
        ) {
          throw new BadRequestException(
            'Cross-tenant company assignment is not allowed',
          );
        }

        if (item.roleId) {
          const role = roleMap.get(item.roleId);
          if (!role) throw new NotFoundException('Role not found');
          if (
            role.clientId !== null &&
            data.clientId !== null &&
            role.clientId !== data.clientId
          ) {
            throw new BadRequestException(
              'Cross-tenant role assignment is not allowed',
            );
          }
        }
      }
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(data.password, salt);

    const t = transaction || (await this.userModel.sequelize.transaction());
    try {
      const user = await this.userModel.create(
        {
          name: data.name,
          email: normalizedEmail,
          password: hashedPassword,
          clientId: data.clientId,
          status: data.status || 'Active',
          isActive: data.isActive !== undefined ? data.isActive : true,
        },
        { transaction: t },
      );

      // If companies are specified, bulk-insert user-company memberships
      if (data.companies && data.companies.length > 0) {
        await this.userCompanyModel.bulkCreate(
          data.companies.map((item) => ({
            userId: user.id,
            companyId: item.companyId,
            roleId: item.roleId || null,
            status: 'Active',
          })),
          { transaction: t },
        );
      }

      if (!transaction) await t.commit();

      let finalUser = user;
      try {
        const withRoles = await this.userModel.findByPk(user.id, {
          transaction,
          include: [
            {
              model: Role,
              through: { attributes: [] },
              attributes: ['id', 'name', 'description'],
            },
          ],
        });
        if (withRoles) finalUser = withRoles;
      } catch (e) {
        // ignore
      }

      if (actor) {
        await this.auditService.writeDiffLog({
          clientId: user.clientId,
          companyId: user.lastCompanyId || null,
          userId: actor.userId,
          entityType: 'User',
          entityId: user.id,
          action: 'CREATE',
          newRecord: finalUser,
          ipAddress: actor.ipAddress,
          userAgent: actor.userAgent,
        });
      }

      return finalUser;
    } catch (err) {
      if (!transaction) await t.rollback();
      throw err;
    }
  }

  async updateUser(
    id: number,
    data: {
      name?: string;
      email?: string;
      password?: string;
      isActive?: boolean;
      status?: string;
      lastCompanyId?: number;
      lastLogin?: Date;
    },
    actor?: any,
    transaction?: any,
  ): Promise<User> {
    const user = await this.userModel.findByPk(id);
    if (!user) throw new NotFoundException(`User #${id} not found`);

    const oldRecord = actor
      ? (await this.findByIdWithWorkspaces(id))?.toJSON()
      : undefined;

    if (data.email) {
      const normalizedEmail = data.email.toLowerCase().trim();
      const conflict = await this.userModel.findOne({
        where: { email: normalizedEmail },
        attributes: ['id'],
        raw: true,
      });
      if (conflict && conflict.id !== id)
        throw new ConflictException('Email already in use');
      user.email = normalizedEmail;
    }

    if (data.password) {
      const salt = await bcrypt.genSalt(10);
      user.password = await bcrypt.hash(data.password, salt);
    }

    let verifiedLastCompanyId: number | null | undefined = undefined;
    if (data.name !== undefined) user.name = data.name;
    if (data.isActive !== undefined) user.isActive = data.isActive;
    if (data.status !== undefined) user.status = data.status;
    if (data.lastCompanyId !== undefined) {
      if (data.lastCompanyId !== null) {
        const company = await this.companyModel.findByPk(data.lastCompanyId, {
          attributes: ['id'],
          raw: true,
        });
        if (!company) throw new NotFoundException('Company not found');
        verifiedLastCompanyId = data.lastCompanyId;
      } else {
        verifiedLastCompanyId = null;
      }
      user.lastCompanyId = data.lastCompanyId;
    }
    if (data.lastLogin !== undefined) user.lastLogin = data.lastLogin;

    await user.save({ transaction });
    invalidateUserRbacCache(id);

    if (!actor) {
      return user;
    }

    const updatedUser = await this.findByIdWithWorkspaces(id);

    let validCompanyId: number | null = null;
    if (verifiedLastCompanyId !== undefined) {
      validCompanyId = verifiedLastCompanyId;
    } else if (user.lastCompanyId) {
      const companyExists = await this.companyModel.findByPk(
        user.lastCompanyId,
        { attributes: ['id'], raw: true },
      );
      if (companyExists) validCompanyId = user.lastCompanyId;
    }

    await this.auditService.writeDiffLog({
      clientId: user.clientId,
      companyId: validCompanyId,
      userId: actor.userId,
      entityType: 'User',
      entityId: id,
      action: 'UPDATE',
      oldRecord,
      newRecord: updatedUser,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return updatedUser;
  }

  async deleteUser(id: number, actor?: any): Promise<{ message: string }> {
    const user = await this.userModel.findByPk(id);
    if (!user) throw new NotFoundException(`User #${id} not found`);
    const email = user.email;
    const oldRecord = (await this.findByIdWithRoles(id))?.toJSON();

    if (actor) {
      let validCompanyId = null;
      if (user.lastCompanyId) {
        const companyExists = await this.companyModel.findByPk(
          user.lastCompanyId,
        );
        if (companyExists) validCompanyId = user.lastCompanyId;
      }

      await this.auditService.writeDiffLog({
        clientId: user.clientId,
        companyId: validCompanyId,
        userId: actor.userId,
        entityType: 'User',
        entityId: id,
        action: 'DELETE',
        oldRecord,
        ipAddress: actor.ipAddress,
        userAgent: actor.userAgent,
      });
    }

    const t = await this.userModel.sequelize.transaction();
    try {
      if (this.userModel.sequelize) {
        const models = this.userModel.sequelize.models;
        const destroyModels = [
          models.UserPreference,
          models.UserPasswordHistory,
          models.ProfileActivityLog,
          models.UserSession,
          models.UserRole,
          models.UserCompany,
        ].filter(Boolean);
        await Promise.all(
          destroyModels.map((m) =>
            m.destroy({ where: { userId: id }, transaction: t }),
          ),
        );
      }

      await user.destroy({ transaction: t });
      await t.commit();
      invalidateUserRbacCache(id);
    } catch (err) {
      await t.rollback();
      throw err;
    }

    return { message: `User "${email}" deleted successfully` };
  }

  async countByClient(clientId: number): Promise<number> {
    return this.userModel.count({ where: { clientId } });
  }

  // Junction-specific helpers
  async addUserToCompany(
    userId: number,
    companyId: number,
    roleId?: number,
    actor?: any,
  ): Promise<UserCompany> {
    const user = await this.userModel.findByPk(userId);
    if (!user) throw new NotFoundException('User not found');

    const company = await this.companyModel.findByPk(companyId);
    if (!company) throw new NotFoundException('Company not found');
    if (
      user.clientId !== null &&
      String(company.clientId) !== String(user.clientId)
    ) {
      throw new BadRequestException(
        'Cross-tenant company assignment is not allowed',
      );
    }

    if (roleId) {
      const role = await this.roleModel.findByPk(roleId);
      if (!role) throw new NotFoundException('Role not found');
      if (
        role.clientId !== null &&
        user.clientId !== null &&
        role.clientId !== user.clientId
      ) {
        throw new BadRequestException(
          'Cross-tenant role assignment is not allowed',
        );
      }
    }

    const existing = await this.userCompanyModel.findOne({
      where: { userId, companyId },
    });

    const t = await this.userModel.sequelize.transaction();
    try {
      if (user.clientId === null) {
        user.clientId = company.clientId;
        user.lastCompanyId = company.id;
        await user.save({ transaction: t });
      }

      let mapping: UserCompany;
      if (existing) {
        if (roleId !== undefined) {
          existing.roleId = roleId;
          await existing.save({ transaction: t });
        }
        mapping = existing;
      } else {
        mapping = await this.userCompanyModel.create(
          {
            userId,
            companyId,
            roleId: roleId || null,
            status: 'Active',
          },
          { transaction: t },
        );
      }

      await t.commit();
      invalidateUserRbacCache(userId);
      if (actor) {
        await this.auditService.writeLog({
          clientId: company.clientId,
          companyId: company.id,
          userId: actor.userId,
          entityType: 'UserCompany',
          entityId: mapping.id,
          action: 'CREATE',
          newValue: {
            userId: mapping.userId,
            companyId: mapping.companyId,
            roleId: mapping.roleId,
            status: mapping.status,
          },
          ipAddress: actor.ipAddress,
          userAgent: actor.userAgent,
        });
      }
      return mapping;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async transferUserToCompany(
    userId: number,
    companyId: number,
    roleId?: number,
    actor?: any,
  ): Promise<UserCompany> {
    if (!actor || actor.type !== 'super_admin') {
      throw new ForbiddenException(
        'Only Super Admin can execute transferUserToCompany()',
      );
    }

    const t = await this.userModel.sequelize.transaction();
    try {
      const user = await this.userModel.findByPk(userId, { transaction: t });
      if (!user) throw new NotFoundException('User not found');

      const company = await this.companyModel.findByPk(companyId, {
        transaction: t,
      });
      if (!company) throw new NotFoundException('Company not found');

      const oldClientId = user.clientId;

      // Fetch names for audit logging
      const oldClient = oldClientId
        ? await Client.findByPk(oldClientId, { transaction: t })
        : null;
      const newClient = await Client.findByPk(company.clientId, {
        transaction: t,
      });

      const existingMappings = await this.userCompanyModel.findAll({
        where: { userId },
        include: [{ model: Company, attributes: ['id', 'name'] }],
        transaction: t,
      });

      const oldWorkspaceNames = existingMappings.map(
        (m) => m.company?.name || `Workspace #${m.companyId}`,
      );

      // Remove all existing workspace mappings
      await this.userCompanyModel.destroy({
        where: { userId },
        transaction: t,
      });

      // Update user client ID
      user.clientId = company.clientId;
      user.lastCompanyId = company.id;
      await user.save({ transaction: t });

      // Create new mapping
      const mapping = await this.userCompanyModel.create(
        {
          userId,
          companyId,
          roleId: roleId || null,
          status: 'Active',
        },
        { transaction: t },
      );

      await t.commit();
      invalidateUserRbacCache(userId);

      // Write structured audit log post-commit
      await this.auditService.writeLog({
        clientId: company.clientId,
        companyId: company.id,
        userId: actor.userId,
        entityType: 'User',
        entityId: user.id,
        action: 'TRANSFER_CLIENT',
        oldValue: {
          clientId: oldClientId,
          clientName: oldClient?.name || 'N/A',
          workspaces: oldWorkspaceNames,
        },
        newValue: {
          clientId: company.clientId,
          clientName: newClient?.name || 'N/A',
          workspaceId: company.id,
          workspaceName: company.name,
          roleId: roleId || null,
        },
        ipAddress: actor.ipAddress,
        userAgent: actor.userAgent,
      });
      return mapping;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async removeUserFromCompany(
    userId: number,
    companyId: number,
    actor?: any,
  ): Promise<void> {
    const user = await this.userModel.findByPk(userId);
    if (!user) throw new NotFoundException('User not found');

    const company = await this.companyModel.findByPk(companyId);
    if (!company) throw new NotFoundException('Company not found');

    const mapping = await this.userCompanyModel.findOne({
      where: { userId, companyId },
    });

    if (mapping) {
      const oldRecord = mapping.toJSON();

      const t = await this.userModel.sequelize.transaction();
      try {
        await mapping.destroy({ transaction: t });

        // Option B: Clear lastCompanyId but keep user scoped to client organization
        if (user.lastCompanyId === companyId) {
          user.lastCompanyId = null;
          await user.save({ transaction: t });
        }

        await t.commit();
        invalidateUserRbacCache(userId);

        if (actor) {
          await this.auditService.writeLog({
            clientId: user.clientId,
            companyId: companyId,
            userId: actor.userId,
            entityType: 'UserCompany',
            entityId: mapping.id,
            action: 'DELETE',
            oldValue: {
              userId: oldRecord.userId,
              companyId: oldRecord.companyId,
              companyName: company.name,
              roleId: oldRecord.roleId,
              status: oldRecord.status,
            },
            newValue: null,
            ipAddress: actor.ipAddress,
            userAgent: actor.userAgent,
          });
        }
      } catch (err) {
        await t.rollback();
        throw err;
      }
    }
  }

  async updateUserCompanyRole(
    userId: number,
    companyId: number,
    roleId: number | null,
    transaction?: any,
  ): Promise<UserCompany> {
    const mapping = await this.userCompanyModel.findOne({
      where: { userId, companyId },
    });
    if (!mapping)
      throw new NotFoundException('User is not a member of this company');

    if (roleId) {
      const user = await this.userModel.findByPk(userId);
      const role = await this.roleModel.findByPk(roleId);
      if (!role) throw new NotFoundException('Role not found');
      if (
        user &&
        user.clientId !== null &&
        role.clientId !== null &&
        role.clientId !== user.clientId
      ) {
        throw new BadRequestException(
          'Cross-tenant role assignment is not allowed',
        );
      }
    }

    mapping.roleId = roleId;
    await mapping.save({ transaction });
    invalidateUserRbacCache(userId);
    return mapping;
  }

  async getUsersForOptions(
    clientId: number | null,
    search?: string,
    page: string = '1',
    limit: string = '10',
  ) {
    const where: any = { isActive: true };
    if (clientId !== null) {
      where.clientId = clientId;
    }

    if (search) {
      where[Op.or] = [
        { name: { [Op.iLike]: `%${search}%` } },
        { email: { [Op.iLike]: `%${search}%` } },
      ];
    }

    const parsedPage = parseInt(page, 10) || 1;
    const parsedLimit = parseInt(limit, 10) || 10;

    const { rows, count } = await this.userModel.findAndCountAll({
      where,
      attributes: ['id', 'name', 'email'],
      limit: parsedLimit,
      offset: (parsedPage - 1) * parsedLimit,
      order: [['name', 'ASC']],
    });

    return {
      data: rows.map((r) => ({ value: r.id, label: `${r.name} (${r.email})` })),
      meta: {
        page: parsedPage,
        limit: parsedLimit,
        total: count,
        totalPages: Math.ceil(count / parsedLimit),
      },
    };
  }
}
