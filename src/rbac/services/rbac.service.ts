import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Role } from '../models/role.model';
import { RoleActionPermission } from '../models/role-action-permission.model';
import { ClientActionAccess } from '../../clients/models/client-action-access.model';
import { UserRole } from '../models/user-role.model';
import { CreateRoleDto } from '../dto/create-role.dto';
import { UpdateRoleDto } from '../dto/update-role.dto';

import { AssignRoleToUserDto } from '../dto/assign-role-to-user.dto';
import { RemoveRoleFromUserDto } from '../dto/remove-role-from-user.dto';
import { User } from '../../users/models/user.model';
import { AuditService } from '../../audit/services/audit.service';
import { AuditContext } from '../../audit/audit.context';
import { Op, QueryTypes } from 'sequelize';
import { UserCompany } from '../../users/models/user-company.model';
import { RolePartnerRoleAccess } from '../../masters/partner-role/role-partner-role-access.model';
import { PermissionGroup } from '../models/permission-group.model';
import { PermissionGroupModule } from '../models/permission-group-module.model';
import { RolePermissionGroup } from '../models/role-permission-group.model';
import { AppModule as AppModuleModel } from '../../system/models/app-module.model';
import { ModuleResource } from '../../system/models/module-resource.model';
import { ResourceAction } from '../../system/models/resource-action.model';
import {
  invalidateRbacPermissionsCache,
  invalidateUserRbacCache,
} from '../guards/permissions.guard';

@Injectable()
export class RbacService {
  constructor(
    @InjectModel(Role)
    private readonly roleModel: typeof Role,

    @InjectModel(RoleActionPermission)
    private readonly roleActionPermissionModel: typeof RoleActionPermission,
    @InjectModel(ClientActionAccess)
    private readonly clientActionAccessModel: typeof ClientActionAccess,
    @InjectModel(UserRole)
    private readonly userRoleModel: typeof UserRole,
    @InjectModel(User)
    private readonly userModel: typeof User,
    @InjectModel(UserCompany)
    private readonly userCompanyModel: typeof UserCompany,
    @InjectModel(RolePartnerRoleAccess)
    private readonly rolePartnerRoleAccessModel: typeof RolePartnerRoleAccess,
    @InjectModel(PermissionGroup)
    private readonly permissionGroupModel: typeof PermissionGroup,
    @InjectModel(PermissionGroupModule)
    private readonly permissionGroupModuleModel: typeof PermissionGroupModule,
    @InjectModel(RolePermissionGroup)
    private readonly rolePermissionGroupModel: typeof RolePermissionGroup,
    @InjectModel(AppModuleModel)
    private readonly appModuleModel: typeof AppModuleModel,
    @InjectModel(ModuleResource)
    private readonly moduleResourceModel: typeof ModuleResource,
    @InjectModel(ResourceAction)
    private readonly resourceActionModel: typeof ResourceAction,
    @Inject(forwardRef(() => AuditService))
    private readonly auditService: AuditService,
  ) {}

  /**
   * Retrieves users who possess a specific permission (resource:action)
   * scoped to a specific company workspace. Also naturally includes Super Admins
   * and Client Admins (matching the creator's client ID).
   */
  async getUsersWithPermission(
    resourceName: string,
    actionName: string,
    companyId: number | null,
    creatorId: number,
  ): Promise<number[]> {
    const query = `
      SELECT DISTINCT u.id 
      FROM users u
      LEFT JOIN user_companies uc ON u.id = uc."userId" AND uc.status = 'Active' ${companyId ? `AND uc."companyId" = ${companyId}` : ''}
      LEFT JOIN user_roles ur ON u.id = ur."userId"
      LEFT JOIN roles r1 ON r1.id = uc."roleId"
      LEFT JOIN roles r2 ON r2.id = ur."roleId"
      LEFT JOIN role_action_permissions rap ON (rap.role_id = uc."roleId" OR rap.role_id = ur."roleId")
      LEFT JOIN resource_actions ra ON ra.id = rap.resource_action_id
      LEFT JOIN module_resources mr ON mr.id = ra.resource_id
      WHERE (u.email = 'admin@agricom.com') 
         OR (mr.name = :resourceName AND ra.name = :actionName)
         OR (r1.name IN ('Admin', 'Client Admin') AND u."clientId" = (SELECT "clientId" FROM users WHERE id = :creatorId))
         OR (r2.name IN ('Admin', 'Client Admin') AND u."clientId" = (SELECT "clientId" FROM users WHERE id = :creatorId))
    `;

    const users: any[] = await this.userModel.sequelize.query(query, {
      replacements: { resourceName, actionName, creatorId },
      type: QueryTypes.SELECT,
    });

    return users.map((u) => u.id).filter(Boolean);
  }

  // ─── Roles ─────────────────────────────────────────────────────────────────

  async createRole(dto: CreateRoleDto): Promise<Role> {
    const clientId = dto.clientId || null;
    const existing = await this.roleModel.findOne({
      where: { name: dto.name, clientId },
    });
    if (existing) {
      throw new ConflictException(
        `Role "${dto.name}" already exists for this client scope.`,
      );
    }
    const role = await this.roleModel.create({
      name: dto.name,
      description: dto.description,
      clientId,
      isSystemRole: dto.isSystemRole !== undefined ? dto.isSystemRole : false,
      isActive: true,
    });

    const store = AuditContext.getStore();
    if (store && store.userId) {
      await this.auditService.writeDiffLog({
        clientId: store.clientId || null,
        companyId: store.companyId || null,
        userId: store.userId,
        entityType: 'Role',
        entityId: role.id,
        action: 'CREATE',
        newRecord: role,
        ipAddress: store.ipAddress,
        userAgent: store.userAgent,
      });
    }

    return role;
  }

  async updateRole(dto: UpdateRoleDto): Promise<Role> {
    const role = await this.roleModel.findByPk(dto.id);
    if (!role) {
      throw new NotFoundException(`Role with id ${dto.id} not found`);
    }
    if (dto.name && dto.name !== role.name) {
      const conflict = await this.roleModel.findOne({
        where: { name: dto.name, clientId: role.clientId || null },
      });
      if (conflict) {
        throw new ConflictException(
          `Role name "${dto.name}" is already taken for this client scope.`,
        );
      }
    }
    const oldRecord = role.toJSON();

    await role.update({
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.isActive !== undefined && { isActive: dto.isActive }),
    });

    const updatedRole = await role.reload();
    invalidateRbacPermissionsCache(dto.id);
    invalidateUserRbacCache();

    const store = AuditContext.getStore();
    if (store && store.userId) {
      await this.auditService.writeDiffLog({
        clientId: store.clientId || null,
        companyId: store.companyId || null,
        userId: store.userId,
        entityType: 'Role',
        entityId: updatedRole.id,
        action: 'UPDATE',
        oldRecord,
        newRecord: updatedRole,
        ipAddress: store.ipAddress,
        userAgent: store.userAgent,
      });
    }

    return updatedRole;
  }

  async deleteRole(id: number): Promise<{ message: string }> {
    const role = await this.roleModel.findByPk(id);
    if (!role) {
      throw new NotFoundException(`Role with id ${id} not found`);
    }
    if (role.isSystemRole) {
      throw new BadRequestException(
        `Cannot delete system-wide role "${role.name}"`,
      );
    }
    const oldRecord = role.toJSON();
    await role.destroy();
    invalidateRbacPermissionsCache(id);
    invalidateUserRbacCache();

    const store = AuditContext.getStore();
    if (store && store.userId) {
      await this.auditService.writeDiffLog({
        clientId: store.clientId || null,
        companyId: store.companyId || null,
        userId: store.userId,
        entityType: 'Role',
        entityId: id,
        action: 'DELETE',
        oldRecord,
        ipAddress: store.ipAddress,
        userAgent: store.userAgent,
      });
    }

    return { message: `Role "${role.name}" deleted successfully` };
  }

  async getRoles(query?: {
    clientId?: number | null;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<{ data: Role[]; meta: any }> {
    const where: any = {};
    const clientId = query?.clientId;
    if (clientId !== undefined && clientId !== null) {
      where[Op.or] = [{ clientId: null }, { clientId }];
    }
    if (query?.search) {
      where.name = { [Op.iLike]: `%${query.search}%` };
    }

    const page = query?.page || 1;
    const limit = query?.limit || 20;
    const offset = (page - 1) * limit;

    const { rows, count } = await this.roleModel.findAndCountAll({
      where,
      limit,
      offset,
      order: [['createdAt', 'DESC']],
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

  async getRolesForOptions(
    clientId: number | null,
    search?: string,
    page: string = '1',
    limit: string = '10',
  ) {
    const where: any = { isActive: true };
    if (clientId !== null) {
      where[Op.or] = [{ clientId: null }, { clientId }];
    }

    if (search) {
      where.name = { [Op.iLike]: `%${search}%` };
    }

    const parsedPage = parseInt(page, 10) || 1;
    const parsedLimit = parseInt(limit, 10) || 10;

    const { rows, count } = await this.roleModel.findAndCountAll({
      where,
      attributes: ['id', 'name'],
      limit: parsedLimit,
      offset: (parsedPage - 1) * parsedLimit,
      order: [['name', 'ASC']],
    });

    return {
      data: rows.map((r) => ({ value: r.id, label: r.name })),
      meta: {
        page: parsedPage,
        limit: parsedLimit,
        total: count,
        totalPages: Math.ceil(count / parsedLimit),
      },
    };
  }

  async getRoleById(id: number): Promise<Role> {
    const role = await this.roleModel.findByPk(id);
    if (!role) {
      throw new NotFoundException(`Role with id ${id} not found`);
    }
    return role;
  }

  async getRolePermissions(roleId: number): Promise<Role> {
    const role = await this.roleModel.findByPk(roleId, {
      include: [
        {
          model: RoleActionPermission,
          include: ['resourceAction'],
        },
      ],
    });
    if (!role) throw new NotFoundException(`Role with id ${roleId} not found`);
    return role;
  }

  // ─── User ↔ Role ───────────────────────────────────────────────────────────

  async assignRoleToUser(
    dto: AssignRoleToUserDto,
  ): Promise<{ message: string }> {
    const [user, role, existing] = await Promise.all([
      this.userModel.findByPk(dto.userId),
      this.roleModel.findByPk(dto.roleId),
      this.userRoleModel.findOne({
        where: { userId: dto.userId, roleId: dto.roleId },
        attributes: ['id'],
      }),
    ]);
    if (!user)
      throw new NotFoundException(`User with id ${dto.userId} not found`);
    if (!role)
      throw new NotFoundException(`Role with id ${dto.roleId} not found`);
    if (existing) {
      throw new ConflictException(
        `Role "${role.name}" is already assigned to user "${user.email}"`,
      );
    }

    await this.userRoleModel.create({
      userId: dto.userId,
      roleId: dto.roleId,
    });
    invalidateUserRbacCache(dto.userId);

    return {
      message: `Role "${role.name}" assigned to user "${user.email}" successfully`,
    };
  }

  async removeRoleFromUser(
    dto: RemoveRoleFromUserDto,
  ): Promise<{ message: string }> {
    const [user, role, record] = await Promise.all([
      this.userModel.findByPk(dto.userId),
      this.roleModel.findByPk(dto.roleId),
      this.userRoleModel.findOne({
        where: { userId: dto.userId, roleId: dto.roleId },
      }),
    ]);
    if (!user)
      throw new NotFoundException(`User with id ${dto.userId} not found`);
    if (!role)
      throw new NotFoundException(`Role with id ${dto.roleId} not found`);
    if (!record) {
      throw new NotFoundException(
        `Role "${role.name}" is not assigned to user "${user.email}"`,
      );
    }

    await record.destroy();
    invalidateUserRbacCache(dto.userId);
    return {
      message: `Role "${role.name}" removed from user "${user.email}" successfully`,
    };
  }

  async getUserRoles(
    userId: number,
  ): Promise<{ userId: number; roles: Role[] }> {
    const user = await this.userModel.findByPk(userId);
    if (!user) throw new NotFoundException(`User with id ${userId} not found`);

    const userRoles = await this.userRoleModel.findAll({
      where: { userId },
      include: [
        {
          model: Role,
          include: [
            {
              model: RoleActionPermission,
              include: ['resourceAction'],
            },
          ],
        },
      ],
    });

    return {
      userId,
      roles: userRoles.map((ur) => ur.role),
    };
  }

  async getUserById(id: number): Promise<User> {
    const user = await this.userModel.findByPk(id);
    if (!user) throw new NotFoundException(`User with id ${id} not found`);
    return user;
  }

  async updateRolePermissions(
    roleId: number,
    permissionIds: number[],
  ): Promise<{ message: string }> {
    const role = await this.roleModel.findByPk(roleId);
    if (!role) throw new NotFoundException(`Role with id ${roleId} not found`);

    const t = await this.roleActionPermissionModel.sequelize.transaction();
    try {
      // Lock the parent role to serialize concurrent requests for the same role
      await this.roleModel.findOne({
        where: { id: roleId },
        lock: t.LOCK.UPDATE,
        transaction: t,
      });

      // Strict inheritance check for Client roles
      if (role.clientId) {
        const allowedActions = await this.clientActionAccessModel.findAll({
          where: { client_id: role.clientId },
          transaction: t,
        });
        const allowedIds = allowedActions.map((a) => a.resource_action_id);

        for (const reqId of permissionIds) {
          if (!allowedIds.includes(reqId)) {
            throw new ForbiddenException(
              `Client does not have access to resource action ID ${reqId}`,
            );
          }
        }
      }

      // Remove existing associations
      await this.roleActionPermissionModel.destroy({
        where: { role_id: roleId },
        transaction: t,
      });

      // Bulk insert new associations
      if (permissionIds.length > 0) {
        const uniquePermissionIds = [...new Set(permissionIds)];
        const records = uniquePermissionIds.map((permId) => ({
          role_id: roleId,
          resource_action_id: permId,
        }));
        await this.roleActionPermissionModel.bulkCreate(records, {
          transaction: t,
        });
      }

      await t.commit();
      invalidateRbacPermissionsCache(roleId);
    } catch (err) {
      await t.rollback();
      throw err;
    }

    const store = AuditContext.getStore();
    if (store && store.userId) {
      await this.auditService.writeLog({
        clientId: store.clientId || null,
        companyId: store.companyId || null,
        userId: store.userId,
        entityType: 'RoleActionPermission',
        entityId: roleId,
        action: 'UPDATE',
        newValue: { permissionIds },
        ipAddress: store.ipAddress,
        userAgent: store.userAgent,
      });
    }

    return { message: 'Permissions updated successfully' };
  }

  // ─── Partner Role Access ────────────────────────────────────────────────────

  /**
   * Returns the list of partner_role IDs explicitly assigned to this RBAC role.
   * Empty array means: no rows configured → role is UNRESTRICTED (all partner roles allowed).
   */
  async getRolePartnerRoleAccess(roleId: number): Promise<{
    roleId: number;
    partnerRoleIds: number[];
    isUnrestricted: boolean;
  }> {
    const role = await this.roleModel.findByPk(roleId);
    if (!role) throw new NotFoundException(`Role with id ${roleId} not found`);

    const rows = await this.rolePartnerRoleAccessModel.findAll({
      where: { roleId },
    });

    const partnerRoleIds = rows.map((r) => r.partnerRoleId);
    return {
      roleId,
      partnerRoleIds,
      isUnrestricted: partnerRoleIds.length === 0,
    };
  }

  /**
   * Replaces the partner role access list for an RBAC role.
   * Passing an empty array marks the role as UNRESTRICTED (no restriction rows).
   */
  async updateRolePartnerRoleAccess(
    roleId: number,
    partnerRoleIds: number[],
  ): Promise<{ message: string }> {
    const role = await this.roleModel.findByPk(roleId);
    if (!role) throw new NotFoundException(`Role with id ${roleId} not found`);

    const t = await this.rolePartnerRoleAccessModel.sequelize.transaction();
    try {
      // Delete all existing access rows for this role
      await this.rolePartnerRoleAccessModel.destroy({
        where: { roleId },
        transaction: t,
      });

      // Insert new rows (de-duplicate IDs)
      if (partnerRoleIds.length > 0) {
        const uniqueIds = [...new Set(partnerRoleIds)];
        await this.rolePartnerRoleAccessModel.bulkCreate(
          uniqueIds.map((prId) => ({ roleId, partnerRoleId: prId })),
          { transaction: t },
        );
      }

      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }

    return { message: 'Partner role access updated successfully' };
  }

  /**
   * Resolves the effective allowed partner_role IDs for a given user.
   *
   * Rules:
   *  - Super Admin / Client Admin → null (= unrestricted, all allowed)
   *  - Standard user with roles where ALL roles are unrestricted → null
   *  - Otherwise → UNION of allowed partner_role IDs across all user roles
   */
  async resolveUserAllowedPartnerRoleIds(
    user: any,
    companyId?: number,
  ): Promise<number[] | null> {
    // Super admin is always unrestricted
    if (user.type === 'super_admin') return null;

    // Collect role IDs for this user
    let roleIds: number[] = [];

    if (user.type === 'client_admin') {
      const globalRoles = await this.userRoleModel.findAll({
        where: { userId: user.userId || user.id },
        include: [{ model: Role, where: { isActive: true }, required: true }],
      });
      roleIds = globalRoles.map((gr) => gr.roleId);
    } else {
      // Standard user: get role from UserCompany membership
      const membershipWhere: any = {
        userId: user.userId || user.id,
        status: 'Active',
      };
      if (companyId) membershipWhere.companyId = companyId;

      const memberships = await this.userCompanyModel.findAll({
        where: membershipWhere,
        include: [{ model: Role, where: { isActive: true }, required: true }],
      });
      roleIds = memberships.filter((m) => m.roleId).map((m) => m.roleId);
    }

    if (roleIds.length === 0) return null;

    // Fetch access rows for all these roles
    const accessRows = await this.rolePartnerRoleAccessModel.findAll({
      where: { roleId: roleIds },
    });

    // Group by roleId to check which roles have restrictions
    const byRole = new Map<number, number[]>();
    for (const row of accessRows) {
      const existing = byRole.get(row.roleId) || [];
      existing.push(row.partnerRoleId);
      byRole.set(row.roleId, existing);
    }

    // If ALL roles have no restriction rows → user is unrestricted
    const allUnrestricted = roleIds.every((rid) => !byRole.has(rid));
    if (allUnrestricted) return null;

    // Compute UNION of allowed IDs across all roles
    // Roles with no restriction rows are treated as unrestricted → whole union = all allowed
    for (const rid of roleIds) {
      if (!byRole.has(rid)) {
        // This role has no restrictions → unrestricted → union is all
        return null;
      }
    }

    const unionIds = new Set<number>();
    for (const ids of byRole.values()) {
      ids.forEach((id) => unionIds.add(id));
    }

    return Array.from(unionIds);
  }

  // ─── Permission Groups (Backend-Driven RBAC) ──────────────────────────────

  /**
   * Retrieves all enterprise permission groups with their mapped modules and action counts.
   */
  async getPermissionGroups() {
    const query = `
      SELECT 
        pg.id AS "groupId",
        pg.name AS "groupName",
        pg.slug AS "groupSlug",
        pg.description AS "groupDescription",
        pg.icon AS "groupIcon",
        pg.color AS "groupColor",
        pg.sort_order AS "groupSortOrder",
        am.id AS "moduleId",
        am.name AS "moduleName",
        am.icon_name AS "moduleIcon",
        ra.id AS "actionId"
      FROM permission_groups pg
      JOIN permission_group_modules pgm ON pgm.group_id = pg.id
      JOIN app_modules am ON am.id = pgm.module_id
      LEFT JOIN module_resources mr ON mr.module_id = am.id
      LEFT JOIN resource_actions ra ON ra.resource_id = mr.id
      ORDER BY pg.sort_order ASC, pgm.sort_order ASC, am.name ASC;
    `;

    const rows: any[] = await this.permissionGroupModel.sequelize.query(query, {
      type: QueryTypes.SELECT,
    });

    const groupsMap = new Map<number, any>();

    for (const row of rows) {
      if (!groupsMap.has(row.groupId)) {
        groupsMap.set(row.groupId, {
          id: row.groupId,
          name: row.groupName,
          slug: row.groupSlug,
          description: row.groupDescription,
          icon: row.groupIcon,
          color: row.groupColor,
          sort_order: row.groupSortOrder,
          modules: new Map<number, any>(),
          actionIds: new Set<number>(),
        });
      }

      const group = groupsMap.get(row.groupId);

      if (row.moduleId && !group.modules.has(row.moduleId)) {
        group.modules.set(row.moduleId, {
          id: row.moduleId,
          name: row.moduleName,
          icon: row.moduleIcon,
          actionIds: new Set<number>(),
        });
      }

      if (row.actionId) {
        group.actionIds.add(row.actionId);
        const mod = group.modules.get(row.moduleId);
        if (mod) {
          mod.actionIds.add(row.actionId);
        }
      }
    }

    return Array.from(groupsMap.values()).map((g) => ({
      id: g.id,
      name: g.name,
      slug: g.slug,
      description: g.description,
      icon: g.icon,
      color: g.color,
      sort_order: g.sort_order,
      totalActions: g.actionIds.size,
      actionIds: Array.from(g.actionIds),
      modules: Array.from(g.modules.values()).map((m: any) => ({
        id: m.id,
        name: m.name,
        icon: m.icon,
        totalActions: m.actionIds.size,
      })),
    }));
  }

  /**
   * Retrieves all permission groups along with their assignment status (FULL, PARTIAL, NONE)
   * for a specific role.
   */
  async getRolePermissionGroups(roleId: number) {
    const [role, groups, assignedPermRows, explicitGroupRows] =
      await Promise.all([
        this.roleModel.findByPk(roleId, { attributes: ['id'] }),
        this.getPermissionGroups(),
        this.roleActionPermissionModel.findAll({
          where: { role_id: roleId },
          attributes: ['resource_action_id'],
          raw: true,
        }),
        this.rolePermissionGroupModel.findAll({
          where: { role_id: roleId },
          attributes: ['group_id'],
          raw: true,
        }),
      ]);
    if (!role) {
      throw new NotFoundException(`Role with id ${roleId} not found`);
    }

    const assignedActionIds = new Set(
      assignedPermRows.map((r) => r.resource_action_id),
    );
    const explicitGroupIds = new Set(explicitGroupRows.map((r) => r.group_id));

    return groups.map((group) => {
      const groupActionIds = (group.actionIds as number[]) || [];
      const totalCount = groupActionIds.length;
      let assignedCount = 0;

      for (const actId of groupActionIds) {
        if (assignedActionIds.has(actId)) {
          assignedCount++;
        }
      }

      let status: 'FULL' | 'PARTIAL' | 'NONE' = 'NONE';
      if (totalCount > 0 && assignedCount === totalCount) {
        status = 'FULL';
      } else if (assignedCount > 0) {
        status = 'PARTIAL';
      }

      return {
        id: group.id,
        name: group.name,
        slug: group.slug,
        description: group.description,
        icon: group.icon,
        color: group.color,
        sort_order: group.sort_order,
        status,
        assignedCount,
        totalCount,
        isExplicitlyAssigned: explicitGroupIds.has(group.id),
        modules: group.modules,
      };
    });
  }

  /**
   * Transactionally assigns all permissions within a permission group to a role.
   */
  async assignPermissionGroupToRole(
    roleId: number,
    groupId: number,
    reqUser?: any,
  ) {
    const role = await this.roleModel.findByPk(roleId);
    if (!role) {
      throw new NotFoundException(`Role with id ${roleId} not found`);
    }

    const group = await this.permissionGroupModel.findByPk(groupId);
    if (!group) {
      throw new NotFoundException(`Permission group with id ${groupId} not found`);
    }

    const query = `
      SELECT DISTINCT ra.id AS "actionId"
      FROM permission_group_modules pgm
      JOIN app_modules am ON am.id = pgm.module_id
      JOIN module_resources mr ON mr.module_id = am.id
      JOIN resource_actions ra ON ra.resource_id = mr.id
      WHERE pgm.group_id = :groupId
    `;
    const actionRows: any[] = await this.permissionGroupModel.sequelize.query(
      query,
      {
        replacements: { groupId },
        type: QueryTypes.SELECT,
      },
    );

    let actionIdsToGrant: number[] = actionRows
      .map((r) => r.actionId)
      .filter(Boolean);

    // If client role, scope strictly to clientActionAccess
    if (role.clientId) {
      const allowedActions = await this.clientActionAccessModel.findAll({
        where: { client_id: role.clientId },
      });
      const allowedIds = new Set(allowedActions.map((a) => a.resource_action_id));
      actionIdsToGrant = actionIdsToGrant.filter((id) => allowedIds.has(id));
    }

    const t = await this.roleActionPermissionModel.sequelize.transaction();
    try {
      // 1. Record explicit group assignment in role_permission_groups
      const existingRpg = await this.rolePermissionGroupModel.findOne({
        where: { role_id: roleId, group_id: groupId },
        transaction: t,
      });
      if (!existingRpg) {
        await this.rolePermissionGroupModel.create(
          { role_id: roleId, group_id: groupId },
          { transaction: t },
        );
      }

      // 2. Fetch existing permissions for this role
      const existingPerms = await this.roleActionPermissionModel.findAll({
        where: { role_id: roleId },
        attributes: ['resource_action_id'],
        transaction: t,
      });
      const existingSet = new Set(
        existingPerms.map((p) => p.resource_action_id),
      );

      // 3. Find missing actions and bulk insert
      const newActionIds = actionIdsToGrant.filter((id) => !existingSet.has(id));
      if (newActionIds.length > 0) {
        const records = newActionIds.map((actId) => ({
          role_id: roleId,
          resource_action_id: actId,
        }));
        await this.roleActionPermissionModel.bulkCreate(records, {
          transaction: t,
        });
      }

      await t.commit();
      invalidateRbacPermissionsCache(roleId);
    } catch (err) {
      await t.rollback();
      throw err;
    }

    const store = AuditContext.getStore();
    if (store && store.userId) {
      await this.auditService.writeLog({
        clientId: store.clientId || null,
        companyId: store.companyId || null,
        userId: store.userId,
        entityType: 'RolePermissionGroup',
        entityId: roleId,
        action: 'ASSIGN_GROUP',
        newValue: { groupId, groupName: group.name, grantedActionsCount: actionIdsToGrant.length },
        ipAddress: store.ipAddress,
        userAgent: store.userAgent,
      });
    }

    return {
      message: `Permission group "${group.name}" assigned successfully`,
      roleId,
      groupId,
      grantedCount: actionIdsToGrant.length,
    };
  }

  /**
   * Transactionally revokes all permissions belonging to a permission group from a role,
   * while preserving any permissions required by other assigned groups.
   */
  async revokePermissionGroupFromRole(
    roleId: number,
    groupId: number,
    reqUser?: any,
  ) {
    const role = await this.roleModel.findByPk(roleId);
    if (!role) {
      throw new NotFoundException(`Role with id ${roleId} not found`);
    }

    const group = await this.permissionGroupModel.findByPk(groupId);
    if (!group) {
      throw new NotFoundException(`Permission group with id ${groupId} not found`);
    }

    // 1. Find all action IDs belonging to this group
    const query = `
      SELECT DISTINCT ra.id AS "actionId"
      FROM permission_group_modules pgm
      JOIN app_modules am ON am.id = pgm.module_id
      JOIN module_resources mr ON mr.module_id = am.id
      JOIN resource_actions ra ON ra.resource_id = mr.id
      WHERE pgm.group_id = :groupId
    `;
    const actionRows: any[] = await this.permissionGroupModel.sequelize.query(
      query,
      {
        replacements: { groupId },
        type: QueryTypes.SELECT,
      },
    );
    const groupActionIds = actionRows.map((r) => r.actionId).filter(Boolean);

    // 2. Find actions required by other remaining assigned groups for this role
    const remainingGroupsQuery = `
      SELECT DISTINCT ra.id AS "actionId"
      FROM role_permission_groups rpg
      JOIN permission_group_modules pgm ON pgm.group_id = rpg.group_id
      JOIN app_modules am ON am.id = pgm.module_id
      JOIN module_resources mr ON mr.module_id = am.id
      JOIN resource_actions ra ON ra.resource_id = mr.id
      WHERE rpg.role_id = :roleId AND rpg.group_id != :groupId
    `;
    const remainingRows: any[] =
      await this.permissionGroupModel.sequelize.query(remainingGroupsQuery, {
        replacements: { roleId, groupId },
        type: QueryTypes.SELECT,
      });
    const preservedActionIds = new Set(
      remainingRows.map((r) => r.actionId).filter(Boolean),
    );

    // Actions to revoke = groupActionIds that are not preserved by other assigned groups
    const actionsToRevoke = groupActionIds.filter(
      (id) => !preservedActionIds.has(id),
    );

    const t = await this.roleActionPermissionModel.sequelize.transaction();
    try {
      // 1. Remove group record from role_permission_groups
      await this.rolePermissionGroupModel.destroy({
        where: { role_id: roleId, group_id: groupId },
        transaction: t,
      });

      // 2. Remove actions from role_action_permissions
      if (actionsToRevoke.length > 0) {
        await this.roleActionPermissionModel.destroy({
          where: {
            role_id: roleId,
            resource_action_id: actionsToRevoke,
          },
          transaction: t,
        });
      }

      await t.commit();
      invalidateRbacPermissionsCache(roleId);
    } catch (err) {
      await t.rollback();
      throw err;
    }

    const store = AuditContext.getStore();
    if (store && store.userId) {
      await this.auditService.writeLog({
        clientId: store.clientId || null,
        companyId: store.companyId || null,
        userId: store.userId,
        entityType: 'RolePermissionGroup',
        entityId: roleId,
        action: 'REVOKE_GROUP',
        newValue: { groupId, groupName: group.name, revokedActionsCount: actionsToRevoke.length },
        ipAddress: store.ipAddress,
        userAgent: store.userAgent,
      });
    }

    return {
      message: `Permission group "${group.name}" revoked successfully`,
      roleId,
      groupId,
      revokedCount: actionsToRevoke.length,
    };
  }
}
