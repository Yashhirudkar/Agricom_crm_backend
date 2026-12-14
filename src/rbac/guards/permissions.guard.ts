import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectModel } from '@nestjs/sequelize';
import { PERMISSIONS_KEY } from '../decorators/require-permission.decorator';
import { ANY_PERMISSIONS_KEY } from '../decorators/require-any-permission.decorator';
import { UserRole } from '../models/user-role.model';
import { RoleActionPermission } from '../models/role-action-permission.model';
import { ResourceAction } from '../../system/models/resource-action.model';
import { ModuleResource } from '../../system/models/module-resource.model';
import { Role } from '../models/role.model';
import { UserCompany } from '../../users/models/user-company.model';
import { Company } from '../../companies/models/company.model';
import { TtlCache } from '../../common/utils/ttl-cache';

const rolePermissionsCache = new TtlCache<string[]>(60_000, 1000);
const clientAdminRolesCache = new TtlCache<number[]>(30_000, 2000);
const companyOwnershipCache = new TtlCache<boolean>(60_000, 1000);

export function invalidateRbacPermissionsCache(roleId?: number): void {
  if (roleId !== undefined) {
    rolePermissionsCache.delete(`role:${roleId}`);
  } else {
    rolePermissionsCache.clear();
  }
}

export function invalidateUserRbacCache(userId?: number): void {
  if (userId !== undefined) {
    clientAdminRolesCache.delete(`user:${userId}`);
  } else {
    clientAdminRolesCache.clear();
  }
}

export function invalidateCompanyRbacCache(companyId?: number): void {
  if (companyId !== undefined) {
    companyOwnershipCache.invalidatePrefix(`company:${companyId}:`);
  } else {
    companyOwnershipCache.clear();
  }
}

export function standardizePermission(permKey: string): {
  name: string;
  resource: string;
  action: string;
} {
  let [resource, action] = permKey.split(':');

  if (action === 'view') {
    action = 'read';
  }

  if (action === 'edit') {
    action = 'update';
  }

  if (action === 'edit-completed' || action === 'edit_completed') {
    action = 'edit_completed';
  }

  if (resource === 'partners') {
    resource = 'partner';
  }

  if (
    resource === 'partner_roles' ||
    resource === 'partner-roles' ||
    resource === 'partner_role' ||
    resource === 'partner-role'
  ) {
    resource = 'partnerrole';
  }

  if (resource === 'sales_contracts' || resource === 'sales_contract') {
    resource = 'sales-contract';
  }

  if (resource === 'purchase_contracts' || resource === 'purchase_contract') {
    resource = 'purchase-contract';
  }

  if (resource === 'shipments') {
    resource = 'shipment';
  }

  if (resource === 'follow-up' || resource === 'follow_ups') {
    resource = 'follow_up';
  }

  if (resource === 'manager' && action === 'approve_leave') {
    resource = 'leave';
    action = 'approve';
  }

  if (resource === 'leave_types' || resource === 'leave-types') {
    if (action === 'read' || action === 'view') {
      resource = 'leave';
      action = 'read';
    }
  }

  if (resource === 'employees') {
    if (['upload_document', 'upload'].includes(action)) {
      resource = 'employee_documents';
      action = 'upload';
    } else if (['view_document', 'read_document'].includes(action)) {
      resource = 'employee_documents';
      action = 'read';
    } else if (['verify_document', 'verify'].includes(action)) {
      resource = 'employee_documents';
      action = 'verify';
    } else if (['download_document', 'download'].includes(action)) {
      resource = 'employee_documents';
      action = 'download';
    } else if (['delete_document'].includes(action)) {
      resource = 'employee_documents';
      action = 'delete';
    } else if (
      [
        'assign_manager',
        'change_manager',
        'view_team',
        'view_hierarchy',
      ].includes(action)
    ) {
      resource = 'employee_hierarchy';
    } else if (['manage_lifecycle', 'manage'].includes(action)) {
      resource = 'employee_lifecycle';
      action = 'manage';
    }
  }

  return { name: `${resource}:${action}`, resource, action };
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectModel(UserRole)
    private readonly userRoleModel: typeof UserRole,
    @InjectModel(RoleActionPermission)
    private readonly roleActionPermissionModel: typeof RoleActionPermission,
    @InjectModel(UserCompany)
    private readonly userCompanyModel: typeof UserCompany,
    @InjectModel(Company)
    private readonly companyModel: typeof Company,
  ) {}

  private parseCompanyId(value: unknown): number | null {
    if (value === undefined || value === null || value === '') {
      return null;
    }

    const rawValue = Array.isArray(value) ? value[0] : value;
    const companyId = Number(rawValue);

    if (!Number.isInteger(companyId) || companyId <= 0) {
      throw new ForbiddenException('Invalid company workspace.');
    }

    return companyId;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Gather required permissions from route metadata
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    // Gather any-of permissions (OR logic)
    const anyPermissions = this.reflector.getAllAndOverride<string[]>(
      ANY_PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );

    // No permissions required — allow through
    if (
      (!requiredPermissions || requiredPermissions.length === 0) &&
      (!anyPermissions || anyPermissions.length === 0)
    ) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user; // Decoded JWT payload

    if (!user) {
      throw new ForbiddenException('Access denied');
    }

    const userId = user.userId || user.id;
    const requestedCompanyId = this.parseCompanyId(
      request.headers['x-company-id'],
    );

    // 1. Super Admins (and trusted internal AI Super Admin service) bypass all permissions/company checks
    if (
      user.type === 'super_admin' ||
      (user.isInternalAI === true && user.role === 'super_admin')
    ) {
      if (requestedCompanyId) {
        request.activeCompanyId = requestedCompanyId;
      } else {
        request.activeCompanyId = user.isInternalAI ? null : 1;
      }
      return true;
    }

    // Determine the active role for the user
    let roleIds: number[] = [];

    // 2. Client Admins have global tenant access
    if (user.type === 'client_admin') {
      if (requestedCompanyId) {
        const companyCacheKey = `company:${requestedCompanyId}:${user.clientId}`;
        let isValidCompany = companyOwnershipCache.get(companyCacheKey);
        if (isValidCompany === undefined) {
          const company = await this.companyModel.findOne({
            where: {
              id: requestedCompanyId,
              clientId: user.clientId,
              isActive: true,
            },
            attributes: ['id'],
            raw: true,
          });
          isValidCompany = Boolean(company);
          if (isValidCompany) {
            companyOwnershipCache.set(companyCacheKey, true);
          }
        }

        if (!isValidCompany) {
          throw new ForbiddenException(
            'Company does not belong to your client organization.',
          );
        }

        request.activeCompanyId = requestedCompanyId;
      }

      const cachedRoleIds = clientAdminRolesCache.get(`user:${userId}`);
      if (cachedRoleIds !== undefined) {
        roleIds = cachedRoleIds;
      } else {
        const globalRoles = await this.userRoleModel.findAll({
          where: { userId },
          attributes: ['roleId'],
          include: [
            {
              model: Role,
              attributes: ['id'],
              where: { isActive: true },
              required: true,
            },
          ],
        });
        roleIds = globalRoles.map((gr) => gr.roleId);
        clientAdminRolesCache.set(`user:${userId}`, roleIds);
      }
    } else {
      // 3. Standard Users: Fetch role scoped to the active company workspace
      let companyId: number | null = requestedCompanyId;

      if (!companyId) {
        // Fallback to user's lastCompanyId from DB
        const fullUser = (await this.userCompanyModel.sequelize.query(
          `SELECT "lastCompanyId" FROM "users" WHERE id = :userId LIMIT 1;`,
          {
            replacements: { userId },
            type: 'SELECT',
          },
        )) as any[];
        companyId = fullUser.length > 0 ? fullUser[0].lastCompanyId : null;
      }

      if (!companyId) {
        // If no lastCompanyId is saved, fallback to their first active company membership
        const memberships = await this.userCompanyModel.findAll({
          where: { userId, status: 'Active' },
          attributes: ['companyId'],
          limit: 1,
          raw: true,
        });
        if (memberships.length > 0) {
          companyId = memberships[0].companyId;
        }
      }

      if (!companyId) {
        throw new ForbiddenException('No active company workspace selected.');
      }

      // Reuse membership & active role already verified by JwtStrategy when available
      const preverified = request._verifiedCompanyRole;
      if (
        preverified &&
        preverified.userId === userId &&
        preverified.companyId === companyId
      ) {
        if (!preverified.roleId || !preverified.roleIsActive) {
          throw new ForbiddenException(
            'You do not have active access to this company workspace.',
          );
        }
        roleIds = [preverified.roleId];
      } else {
        // Check membership and active role in this company workspace
        const membership = await this.userCompanyModel.findOne({
          where: { userId, companyId, status: 'Active' },
          attributes: ['roleId'],
          include: [
            {
              model: Role,
              attributes: ['id'],
              where: { isActive: true },
              required: true,
            },
          ],
        });

        if (!membership) {
          throw new ForbiddenException(
            'You do not have active access to this company workspace.',
          );
        }

        if (membership.roleId) {
          roleIds = [membership.roleId];
        }
      }

      request.activeCompanyId = companyId;
    }

    if (!roleIds.length) {
      throw new ForbiddenException('You have no active roles assigned.');
    }

    // Load all permissions attached to those roles (with per-role TTL cache)
    const grantedSet = new Set<string>();
    const uncachedRoleIds: number[] = [];

    for (const rid of roleIds) {
      const cached = rolePermissionsCache.get(`role:${rid}`);
      if (cached !== undefined) {
        for (const perm of cached) {
          grantedSet.add(perm);
        }
      } else {
        uncachedRoleIds.push(rid);
      }
    }

    if (uncachedRoleIds.length > 0) {
      const rolePermissions = await this.roleActionPermissionModel.findAll({
        where: { role_id: uncachedRoleIds },
        attributes: ['role_id'],
        include: [
          {
            model: ResourceAction,
            attributes: ['name'],
            required: true,
            include: [
              {
                model: ModuleResource,
                attributes: ['name'],
                required: true,
              },
            ],
          },
        ],
      });

      const permsByRole = new Map<number, string[]>();
      for (const rid of uncachedRoleIds) {
        permsByRole.set(rid, []);
      }

      rolePermissions.forEach((rp) => {
        const resourceName = rp.resourceAction?.resource?.name;
        const actionName = rp.resourceAction?.name?.toLowerCase();
        if (!resourceName || !actionName) return;

        const permsForThisRow: string[] = [];
        const rawPerm = `${resourceName}:${actionName}`;
        const std = standardizePermission(rawPerm).name;
        permsForThisRow.push(std, rawPerm);

        // Freight allocation and logistics are aliases for the same workflow.
        if (resourceName === 'freight_allocation') {
          permsForThisRow.push(
            `logistics:${actionName}`,
            standardizePermission(`logistics:${actionName}`).name,
          );
        } else if (resourceName === 'logistics') {
          permsForThisRow.push(
            `freight_allocation:${actionName}`,
            standardizePermission(`freight_allocation:${actionName}`).name,
          );
        }

        const roleList = permsByRole.get(rp.role_id);
        for (const p of permsForThisRow) {
          grantedSet.add(p);
          if (roleList) roleList.push(p);
        }
      });

      for (const [rid, perms] of permsByRole.entries()) {
        rolePermissionsCache.set(`role:${rid}`, perms);
      }
    }
    request.userPermissions = grantedSet;

    // Check every required permission (AND logic)
    if (requiredPermissions && requiredPermissions.length > 0) {
      const hasAll = requiredPermissions.every((perm) => {
        const standardized = standardizePermission(perm);
        return grantedSet.has(standardized.name);
      });

      if (!hasAll) {
        // Also check anyPermissions before throwing — maybe the route has OR fallback
        const hasAny =
          anyPermissions && anyPermissions.length > 0
            ? anyPermissions.some((perm) =>
                grantedSet.has(standardizePermission(perm).name),
              )
            : false;

        if (!hasAny) {
          throw new ForbiddenException({
            message: `Insufficient permissions. Required: ${requiredPermissions.join(', ')}`,
            debug: {
              roleIds,
              grantedSet: Array.from(grantedSet),
              requiredPermissions,
            },
          });
        }
      }
    }

    // Check any-of permissions (OR logic) — only evaluated if no @RequirePermission
    if (
      (!requiredPermissions || requiredPermissions.length === 0) &&
      anyPermissions &&
      anyPermissions.length > 0
    ) {
      const hasAny = anyPermissions.some((perm) =>
        grantedSet.has(standardizePermission(perm).name),
      );

      if (!hasAny) {
        throw new ForbiddenException({
          message: `Insufficient permissions. Required any of: ${anyPermissions.join(', ')}`,
          debug: {
            roleIds,
            grantedSet: Array.from(grantedSet),
            anyPermissions,
          },
        });
      }
    }

    return true;
  }
}
