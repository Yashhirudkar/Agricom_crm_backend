import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op } from 'sequelize';
import {
  LeaveRequest,
  LeaveRequestStatus,
  HalfDayType,
} from '../models/leave-request.model';
import {
  LeaveApprovalStep,
  ApprovalStepStatus,
} from '../models/leave-approval-step.model';
import {
  LeaveApprovalLog,
  LeaveAction,
} from '../models/leave-approval-log.model';
import { EmployeeLeaveBalance } from '../models/employee-leave-balance.model';
import { LeaveType } from '../models/leave-type.model';
import { Employee, EmployeeStatus } from '../models/employee.model';
import { CompanyHrPolicy } from '../../companies/models/company-hr-policy.model';
import { Shift } from '../../attendance/models/shift.model';
import {
  LeaveRequestHandoverUser,
  HandoverApprovalStatus,
} from '../models/leave-request-handover-user.model';
import { User } from '../../users/models/user.model';
import { UserCompany } from '../../users/models/user-company.model';
import { Holiday } from '../../holidays/models/holiday.model';
import { HolidayCompany } from '../../holidays/models/holiday-company.model';
import { AuditService } from '../../audit/services/audit.service';
import { StorageService } from './storage.service';
import { LeaveRequestsWorkflowService } from './leave-requests-workflow.service';
import { LeaveRequestsQueryService } from './leave-requests-query.service';
import {
  ApplyLeaveDto,
  ApproveLeaveDto,
  RejectLeaveDto,
  CancelLeaveDto,
  CancelApprovedLeaveDto,
  GetLeaveRequestsFilterDto,
  HandoverApproveDto,
  HandoverRejectDto,
  GetHandoverRequestsFilterDto,
  HandoverEmployeeDto,
} from '../dto/leave-requests.dto';
import {
  AttendanceRecord,
  AttendanceStatus,
  AttendanceState,
} from '../../attendance/models/attendance-record.model';
import { AttendanceGateway } from '../../attendance/gateways/attendance.gateway';
import {
  NotificationsService,
  NotificationType,
} from '../../notifications/services/notifications.service';
import { LeaveCalculationService } from './leave-calculation.service';
import {
  parseCalendarDate,
  toDateOnlyStr,
  getYearFromDateOnly,
  getTodayDateStr,
  diffCalendarDays,
  datesOverlapInclusive,
} from '../utils/leave-date.util';
import * as crypto from 'crypto';
import * as path from 'path';

function normalizePersonName(name?: string | null): string {
  return (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getEmployeeFullName(emp: {
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
}): string {
  return `${emp.firstName || ''} ${emp.lastName || ''}`
    .replace(/\s+/g, ' ')
    .trim();
}

function doesEmployeeNameMatch(
  emp: {
    firstName?: string | null;
    middleName?: string | null;
    lastName?: string | null;
    user?: { name?: string | null } | null;
  },
  providedName?: string | null,
): boolean {
  const target = normalizePersonName(providedName);
  if (!target) return false;
  const candidates = new Set<string>();
  const firstLast = normalizePersonName(
    `${emp.firstName || ''} ${emp.lastName || ''}`,
  );
  if (firstLast) candidates.add(firstLast);
  if (emp.middleName) {
    const firstMidLast = normalizePersonName(
      `${emp.firstName || ''} ${emp.middleName || ''} ${emp.lastName || ''}`,
    );
    if (firstMidLast) candidates.add(firstMidLast);
  }
  if (candidates.size === 0 && emp.user?.name) {
    candidates.add(normalizePersonName(emp.user.name));
  }
  return candidates.has(target);
}

const ACTIVE_OVERLAP_STATUSES = [
  LeaveRequestStatus.PENDING,
  LeaveRequestStatus.PENDING_HANDOVER,
  LeaveRequestStatus.PENDING_HR_APPROVAL,
  LeaveRequestStatus.APPROVED,
];

@Injectable()
export class LeaveRequestsService {
  constructor(
    @InjectModel(LeaveRequest)
    private readonly leaveRequestModel: typeof LeaveRequest,
    @InjectModel(LeaveApprovalStep)
    private readonly leaveApprovalStepModel: typeof LeaveApprovalStep,
    @InjectModel(LeaveApprovalLog)
    private readonly leaveApprovalLogModel: typeof LeaveApprovalLog,
    @InjectModel(EmployeeLeaveBalance)
    private readonly employeeLeaveBalanceModel: typeof EmployeeLeaveBalance,
    @InjectModel(LeaveType)
    private readonly leaveTypeModel: typeof LeaveType,
    @InjectModel(Employee)
    private readonly employeeModel: typeof Employee,
    @InjectModel(CompanyHrPolicy)
    private readonly hrPolicyModel: typeof CompanyHrPolicy,
    @InjectModel(Holiday)
    private readonly holidayModel: typeof Holiday,
    @InjectModel(LeaveRequestHandoverUser)
    private readonly leaveRequestHandoverUserModel: typeof LeaveRequestHandoverUser,
    @InjectModel(User)
    private readonly userModel: typeof User,
    @InjectModel(AttendanceRecord)
    private readonly attendanceRecordModel: typeof AttendanceRecord,
    private readonly auditService: AuditService,
    private readonly storageService: StorageService,
    private readonly attendanceGateway: AttendanceGateway,
    private readonly workflowService: LeaveRequestsWorkflowService,
    private readonly queryService: LeaveRequestsQueryService,
    private readonly notificationsService: NotificationsService,
    private readonly leaveCalculationService: LeaveCalculationService,
  ) {}

  async getHandoverEmployees(
    companyId: number,
    currentUserId?: number,
    currentEmployeeId?: number,
    search?: string,
  ) {
    const whereEmp: any = {
      companyId,
      status: {
        [Op.notIn]: [
          EmployeeStatus.TERMINATED,
          EmployeeStatus.RESIGNED,
          EmployeeStatus.DRAFT,
        ],
      },
      departmentId: { [Op.ne]: null },
    };

    if (currentEmployeeId) {
      whereEmp.id = { [Op.ne]: currentEmployeeId };
    }

    if (search && search.trim()) {
      const pattern = `%${search.trim()}%`;
      whereEmp[Op.or] = [
        { firstName: { [Op.iLike]: pattern } },
        { lastName: { [Op.iLike]: pattern } },
        { employeeCode: { [Op.iLike]: pattern } },
        { email: { [Op.iLike]: pattern } },
      ];
    }

    const employees = await this.employeeModel.findAll({
      where: whereEmp,
      attributes: [
        'id',
        'userId',
        'employeeCode',
        'firstName',
        'lastName',
        'email',
        'status',
      ],
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'email', 'status', 'isActive'],
          required: true,
          include: [
            {
              model: UserCompany,
              where: {
                companyId,
                status: 'Active',
                roleId: { [Op.ne]: null },
              },
              attributes: [],
              required: true,
            },
          ],
        },
      ],
      order: [
        ['firstName', 'ASC'],
        ['lastName', 'ASC'],
      ],
      limit: 200,
    });

    const activeEmployees = employees.filter((emp) => {
      if (
        currentUserId &&
        (emp.userId === currentUserId || emp.user?.id === currentUserId)
      ) {
        return false;
      }
      if (emp.user) {
        if (emp.user.isActive === false) return false;
        const uStatus = (emp.user.status || '').toLowerCase();
        if (uStatus === 'inactive' || uStatus === 'suspended') return false;
      }
      return true;
    });

    return activeEmployees.map((emp) => {
      const rawName = getEmployeeFullName(emp);
      const displayName =
        rawName ||
        emp.user?.name ||
        emp.email ||
        `User #${emp.userId || emp.id}`;
      const resolvedUserId = emp.userId || emp.user?.id || emp.id;
      const code = emp.employeeCode || `EMP-${emp.id}`;
      return {
        value: emp.id,
        label: `${displayName} (${code})`,
        userId: resolvedUserId,
        employeeId: emp.id,
        employeeCode: code,
        employeeName: displayName,
        email: emp.email || emp.user?.email,
      };
    });
  }

  async getLeaveApprovalRecipients(
    companyId: number,
    managerId?: number,
  ): Promise<number[]> {
    const recipients = new Set<number>();

    if (managerId) {
      const manager = await this.employeeModel.findByPk(managerId);
      if (manager && manager.userId) {
        recipients.add(manager.userId);
      }
    }

    try {
      const resourceActions =
        await this.employeeModel.sequelize.models.ResourceAction.findAll({
          include: [
            {
              model: this.employeeModel.sequelize.models.ModuleResource,
              required: true,
              as: 'resource',
            },
          ],
        });

      const allowedActionIds = resourceActions
        .filter((ra: any) => {
          const resourceName = ra.resource?.name;
          const actionName = ra.name?.toLowerCase();
          if (!resourceName || !actionName) return false;

          let res = resourceName;
          let act = actionName;
          if (res === 'manager' && act === 'approve_leave') {
            res = 'leave';
            act = 'approve';
          }
          return `${res}:${act}` === 'leave:approve';
        })
        .map((ra: any) => ra.id);

      if (allowedActionIds.length > 0) {
        const rolePermissions =
          await this.employeeModel.sequelize.models.RoleActionPermission.findAll(
            {
              where: { resource_action_id: allowedActionIds },
              attributes: ['role_id'],
            },
          );
        const roleIds = rolePermissions.map((rp: any) => rp.role_id);

        if (roleIds.length > 0) {
          const companyMemberships =
            await this.employeeModel.sequelize.models.UserCompany.findAll({
              where: {
                companyId,
                roleId: roleIds,
                status: 'Active',
              },
              attributes: ['userId'],
            });
          companyMemberships.forEach((m: any) => recipients.add(m.userId));

          const globalUserRoles =
            await this.employeeModel.sequelize.models.UserRole.findAll({
              where: { roleId: roleIds },
              attributes: ['userId'],
            });

          const globalUserIds = globalUserRoles.map((ur: any) => ur.userId);
          if (globalUserIds.length > 0) {
            const companyProfile =
              await this.employeeModel.sequelize.models.Company.findByPk(
                companyId,
              );
            if (companyProfile) {
              const activeClientAdmins =
                await this.employeeModel.sequelize.models.User.findAll({
                  where: {
                    id: globalUserIds,
                    clientId: (companyProfile as any).clientId,
                    isActive: true,
                  },
                  attributes: ['id'],
                });
              activeClientAdmins.forEach((u: any) => recipients.add(u.id));
            }
          }
        }
      }

      const superAdmin = await this.employeeModel.sequelize.models.User.findOne(
        {
          where: { email: 'admin@agricom.com', isActive: true },
          attributes: ['id'],
        },
      );
      if (superAdmin) {
        recipients.add((superAdmin as any).id);
      }
    } catch (err) {
      console.error(
        '[LeaveRequestsService] Error finding permission-based recipients:',
        err,
      );
    }

    return Array.from(recipients).filter(Boolean);
  }

  async getFallbackEmployeeIdForAdmin(
    companyId: number,
  ): Promise<number | null> {
    const employee = await this.employeeModel.findOne({ where: { companyId } });
    return employee ? employee.id : null;
  }

  async calculateActualLeaveDays(
    fromDate: string,
    toDate: string,
    companyId: number,
    isHalfDay: boolean,
    weeklyOffDays?: number[],
    employeeId?: number,
  ): Promise<number> {
    return this.leaveCalculationService.calculateActualLeaveDays({
      fromDate,
      toDate,
      companyId,
      employeeId: employeeId || 0,
      isHalfDay,
      weeklyOffDays,
    });
  }

  private async assertNoOverlappingActiveLeave(params: {
    employeeId: number;
    companyId: number;
    fromDateStr: string;
    toDateStr: string;
    isHalfDay?: boolean;
    halfDayType?: string | null;
    excludeLeaveId?: number;
    transaction?: any;
  }): Promise<void> {
    const {
      employeeId,
      companyId,
      fromDateStr,
      toDateStr,
      isHalfDay,
      halfDayType,
      excludeLeaveId,
      transaction,
    } = params;

    const where: any = {
      employeeId,
      companyId,
      status: { [Op.in]: ACTIVE_OVERLAP_STATUSES },
      cancelledAfterApproval: { [Op.ne]: true },
      fromDate: { [Op.lte]: toDateStr },
      toDate: { [Op.gte]: fromDateStr },
    };

    if (excludeLeaveId) {
      where.id = { [Op.ne]: excludeLeaveId };
    }

    const candidates = await this.leaveRequestModel.findAll({
      where,
      attributes: [
        'id',
        'fromDate',
        'toDate',
        'status',
        'isHalfDay',
        'halfDayType',
      ],
      transaction,
    });

    const actualOverlaps = candidates.filter((existing) => {
      const existingFromStr = toDateOnlyStr(existing.fromDate);
      const existingToStr = toDateOnlyStr(existing.toDate);
      if (!existingFromStr || !existingToStr) return false;

      if (
        !datesOverlapInclusive(
          existingFromStr,
          existingToStr,
          fromDateStr,
          toDateStr,
        )
      ) {
        return false;
      }

      if (
        existing.isHalfDay &&
        isHalfDay &&
        existingFromStr === fromDateStr &&
        existingToStr === toDateStr &&
        existing.halfDayType &&
        halfDayType &&
        existing.halfDayType !== halfDayType
      ) {
        return false;
      }

      return true;
    });

    if (actualOverlaps.length > 0) {
      throw new BadRequestException(
        'Selected leave dates overlap an existing active leave.',
      );
    }
  }

  private async resolveAndValidateHandoverUsers(
    handoverEmployees: HandoverEmployeeDto[] | undefined,
    handoverUserIds: number[] | undefined,
    companyId: number,
    applicantEmployeeId: number,
    currentApplicantUserId: number | null,
  ): Promise<
    Array<{
      userId: number;
      employeeId: number;
      employeeCode: string;
      displayName: string;
    }>
  > {
    if (!handoverEmployees || handoverEmployees.length === 0) {
      if (handoverUserIds && handoverUserIds.length > 0) {
        throw new BadRequestException(
          'Both Employee ID and Employee Name are required for each work handover employee',
        );
      }
      throw new BadRequestException(
        'Minimum 1 employee is required for work handover',
      );
    }

    // Pre-validate required fields and duplicate Employee IDs before querying
    const inputEmployeeIds = new Set<number>();
    const inputEmployeeCodes = new Set<string>();
    const lookupOr: any[] = [];

    for (const item of handoverEmployees) {
      const hasCode = Boolean(item?.employeeCode && item.employeeCode.trim());
      const hasNumericId =
        item?.employeeId !== undefined &&
        item?.employeeId !== null &&
        !isNaN(Number(item.employeeId));
      const hasName = Boolean(item?.employeeName && item.employeeName.trim());

      if ((!hasCode && !hasNumericId) || !hasName) {
        throw new BadRequestException(
          'Both Employee ID and Employee Name are required for each work handover employee',
        );
      }

      if (hasCode) {
        const normCode = item.employeeCode!.trim().toLowerCase();
        if (inputEmployeeCodes.has(normCode)) {
          throw new BadRequestException(
            'Duplicate work handover employees are not allowed',
          );
        }
        inputEmployeeCodes.add(normCode);
        lookupOr.push({
          employeeCode: { [Op.iLike]: item.employeeCode!.trim() },
        });
      }

      if (hasNumericId) {
        const numId = Number(item.employeeId);
        if (inputEmployeeIds.has(numId)) {
          throw new BadRequestException(
            'Duplicate work handover employees are not allowed',
          );
        }
        inputEmployeeIds.add(numId);
        lookupOr.push({ id: numId });
      }
    }

    const candidateEmployees = await this.employeeModel.findAll({
      where: {
        companyId,
        [Op.or]: lookupOr,
      },
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'email', 'isActive', 'status'],
          required: false,
        },
      ],
    });

    const inactiveStatuses = new Set<string>([
      EmployeeStatus.DRAFT,
      EmployeeStatus.ONBOARDING,
      EmployeeStatus.TERMINATED,
      EmployeeStatus.RESIGNED,
    ]);

    const resolvedHandoverUsers: Array<{
      userId: number;
      employeeId: number;
      employeeCode: string;
      displayName: string;
    }> = [];
    const seenEmployeeIds = new Set<number>();
    const seenEmployeeCodes = new Set<string>();
    const seenUserIds = new Set<number>();

    for (const item of handoverEmployees) {
      const trimmedCode = item.employeeCode?.trim() || null;
      const numericEmpId =
        item.employeeId !== undefined && item.employeeId !== null
          ? Number(item.employeeId)
          : null;
      const trimmedName = item.employeeName.trim();

      const matched = candidateEmployees.find((emp) => {
        if (emp.companyId !== undefined && emp.companyId !== companyId) {
          return false;
        }
        const codeMatches = trimmedCode
          ? (emp.employeeCode || '').trim().toLowerCase() ===
            trimmedCode.toLowerCase()
          : true;
        const idMatches =
          numericEmpId !== null ? emp.id === numericEmpId : true;
        return codeMatches && idMatches;
      });

      if (!matched) {
        throw new BadRequestException(
          `Work handover employee (${trimmedCode || numericEmpId}) was not found in this company`,
        );
      }

      if (inactiveStatuses.has(matched.status)) {
        throw new BadRequestException(
          `Work handover employee ${matched.employeeCode || matched.id} is not active`,
        );
      }

      if (matched.user) {
        const uStatus = (matched.user.status || '').toLowerCase();
        if (
          matched.user.isActive === false ||
          uStatus === 'inactive' ||
          uStatus === 'suspended'
        ) {
          throw new BadRequestException(
            `Work handover employee ${matched.employeeCode || matched.id} user account is inactive`,
          );
        }
      }

      const uId = matched.userId || matched.user?.id || null;
      if (!uId) {
        throw new BadRequestException(
          `Selected handover employee ${getEmployeeFullName(matched)} (${matched.employeeCode}) does not have an active user account`,
        );
      }

      if (
        item.userId !== undefined &&
        item.userId !== null &&
        Number(item.userId) !== uId
      ) {
        throw new BadRequestException(
          `Work handover employee ${matched.employeeCode || matched.id} user mapping mismatch`,
        );
      }

      // Strict check: both Employee ID and Employee Name must match the SAME employee record
      if (!doesEmployeeNameMatch(matched, trimmedName)) {
        throw new BadRequestException(
          `Work handover Employee ID (${matched.employeeCode || matched.id}) and Employee Name ("${trimmedName}") do not belong to the same employee`,
        );
      }

      // Self-selection check
      if (
        matched.id === applicantEmployeeId ||
        (currentApplicantUserId && uId === currentApplicantUserId)
      ) {
        throw new BadRequestException(
          'You cannot assign yourself for work handover',
        );
      }

      // Duplicate check by Employee ID (and Employee Code / User ID)
      const normMatchedCode = (matched.employeeCode || '').trim().toLowerCase();
      if (
        seenEmployeeIds.has(matched.id) ||
        (normMatchedCode && seenEmployeeCodes.has(normMatchedCode)) ||
        seenUserIds.has(uId)
      ) {
        throw new BadRequestException(
          'Duplicate work handover employees are not allowed',
        );
      }

      seenEmployeeIds.add(matched.id);
      if (normMatchedCode) seenEmployeeCodes.add(normMatchedCode);
      seenUserIds.add(uId);

      const displayName =
        getEmployeeFullName(matched) ||
        matched.user?.name ||
        `Employee #${matched.id}`;
      resolvedHandoverUsers.push({
        userId: uId,
        employeeId: matched.id,
        employeeCode: matched.employeeCode || `EMP-${matched.id}`,
        displayName,
      });
    }

    if (resolvedHandoverUsers.length === 0) {
      throw new BadRequestException(
        'Selected work handover employees are invalid or inactive',
      );
    }

    return resolvedHandoverUsers;
  }

  async applyLeave(
    employeeId: number,
    companyId: number,
    dto: ApplyLeaveDto,
    file?: Express.Multer.File,
    actor?: any,
  ): Promise<LeaveRequest> {
    // 1. Required fields
    if (!employeeId) {
      throw new BadRequestException('Employee profile is required');
    }
    if (!dto?.leaveTypeId) {
      throw new BadRequestException('Leave type is required');
    }
    if (!dto?.fromDate || !dto?.toDate) {
      throw new BadRequestException('From date and To date are required');
    }
    if (
      (!dto?.handoverEmployees || dto.handoverEmployees.length === 0) &&
      (!dto?.handoverUserIds || dto.handoverUserIds.length === 0)
    ) {
      throw new BadRequestException(
        'Minimum 1 employee is required for work handover',
      );
    }

    // 2. Employee & Leave Type validation
    const employee = await this.employeeModel.findOne({
      where: { id: employeeId, companyId },
      include: [{ model: Shift, required: false }],
    });
    if (!employee) throw new NotFoundException('Employee not found');

    const invalidStatuses = [
      EmployeeStatus.DRAFT,
      EmployeeStatus.ONBOARDING,
      EmployeeStatus.TERMINATED,
    ];
    if (invalidStatuses.includes(employee.status)) {
      throw new BadRequestException(
        `Leave cannot be applied while employee status is ${employee.status}`,
      );
    }

    const leaveType = await this.leaveTypeModel.findOne({
      where: { id: dto.leaveTypeId, companyId, isActive: true },
    });
    if (!leaveType)
      throw new NotFoundException('Leave type not found or inactive');

    if (employee.joiningDate && leaveType.minimumServiceDays > 0) {
      const joiningDateStr = toDateOnlyStr(employee.joiningDate);
      const todayStr = getTodayDateStr();
      const serviceDays = diffCalendarDays(todayStr, joiningDateStr);
      if (serviceDays < leaveType.minimumServiceDays) {
        throw new BadRequestException(
          `Minimum service days of ${leaveType.minimumServiceDays} not met. Current: ${serviceDays}`,
        );
      }
    }

    if (
      leaveType.applicableAfterProbation &&
      employee.status === EmployeeStatus.PROBATION
    ) {
      throw new BadRequestException(
        'This leave type is only applicable after probation',
      );
    }

    if (dto.isHalfDay && !leaveType.allowHalfDay) {
      throw new BadRequestException(
        'Half day is not allowed for this leave type',
      );
    }

    // 3. Date validation (timezone-safe calendar dates)
    const fromParsed = parseCalendarDate(dto.fromDate, 'fromDate');
    const toParsed = parseCalendarDate(dto.toDate, 'toDate');
    const reqFromDateStr = fromParsed.dateStr;
    const reqToDateStr = toParsed.dateStr;

    if (reqFromDateStr > reqToDateStr) {
      throw new BadRequestException('From date cannot be after To date');
    }

    if (dto.isHalfDay && reqFromDateStr !== reqToDateStr) {
      throw new BadRequestException('Half day leave must be for a single day');
    }

    const policy = await this.hrPolicyModel.findOne({ where: { companyId } });
    if (!policy) throw new NotFoundException('HR Policy not configured');

    const todayStr = getTodayDateStr();
    if (reqFromDateStr < todayStr) {
      if (!policy.allowBackdatedLeave) {
        throw new BadRequestException(
          'Backdated leave applications are not allowed',
        );
      }
      const backdatedDays = diffCalendarDays(todayStr, reqFromDateStr);
      if (
        policy.maxBackdatedDays > 0 &&
        backdatedDays > policy.maxBackdatedDays
      ) {
        throw new BadRequestException(
          `Cannot apply for leave older than ${policy.maxBackdatedDays} days`,
        );
      }
    }

    // 4. Cross-year validation (based on actual calendar years)
    if (fromParsed.year !== toParsed.year) {
      throw new BadRequestException(
        'Leave cannot span multiple calendar years. Please submit separate requests for each year.',
      );
    }

    // 5a. Calculate actual leave days
    let weeklyOffDays = [0, 6];
    if (employee.shift && Array.isArray(employee.shift.weeklyOffDays)) {
      weeklyOffDays = employee.shift.weeklyOffDays;
    } else if (policy && Array.isArray(policy.weeklyOffDays)) {
      weeklyOffDays = policy.weeklyOffDays;
    }

    const totalDays =
      await this.leaveCalculationService.calculateActualLeaveDays({
        fromDate: reqFromDateStr,
        toDate: reqToDateStr,
        companyId,
        employeeId,
        isHalfDay: dto.isHalfDay || false,
        weeklyOffDays,
      });
    if (totalDays === 0) {
      throw new BadRequestException(
        'Total calculated leave days is zero. Cannot apply leave on holidays or weekly offs only.',
      );
    }

    let filePath: string | null = null;
    const t = await this.leaveRequestModel.sequelize.transaction();
    try {
      // Lock employee record to serialize concurrent applications for the same employee
      await this.employeeModel.findOne({
        where: { id: employeeId },
        transaction: t,
        lock: t.LOCK.UPDATE,
        attributes: ['id'],
      });

      // 5b. Leave balance validation
      const year = fromParsed.year;
      let balance = await this.employeeLeaveBalanceModel.findOne({
        where: { employeeId, leaveTypeId: leaveType.id, year },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!balance) {
        const initialAllocated = Number(leaveType.daysPerYear || 0);
        balance = await this.employeeLeaveBalanceModel.create(
          {
            companyId,
            employeeId,
            leaveTypeId: leaveType.id,
            year,
            totalAllocated: initialAllocated,
            remainingDays: initialAllocated,
            usedDays: 0,
            pendingDays: 0,
            carryForwardDays: 0,
          },
          { transaction: t },
        );
      }

      const effectiveTotal =
        leaveType.daysPerYear != null
          ? Number(leaveType.daysPerYear)
          : Number(balance.totalAllocated || 0);
      const effectiveRemaining =
        effectiveTotal -
        Number(balance.usedDays || 0) -
        Number(balance.pendingDays || 0) +
        Number(balance.carryForwardDays || 0);

      if (effectiveRemaining < totalDays) {
        throw new BadRequestException(
          `Insufficient leave balance. Required: ${totalDays}, Remaining: ${Math.max(0, effectiveRemaining)}`,
        );
      }

      // 6. Overlap validation (active leave statuses only, timezone-safe)
      await this.assertNoOverlappingActiveLeave({
        employeeId,
        companyId,
        fromDateStr: reqFromDateStr,
        toDateStr: reqToDateStr,
        isHalfDay: dto.isHalfDay || false,
        halfDayType: dto.halfDayType || null,
        transaction: t,
      });

      // 7. Work Handover validation (strict Employee ID + Employee Name match)
      const currentApplicantUserId = actor?.userId || employee.userId || null;
      const resolvedHandoverUsers = await this.resolveAndValidateHandoverUsers(
        dto.handoverEmployees,
        dto.handoverUserIds,
        companyId,
        employeeId,
        currentApplicantUserId,
      );
      const validHandoverUserIds = resolvedHandoverUsers.map((h) => h.userId);

      if (leaveType.requiresApproval) {
        let approverId = employee.managerId;
        if (!approverId) {
          approverId = await this.getFallbackEmployeeIdForAdmin(companyId);
        }

        if (!approverId) {
          throw new BadRequestException(
            'No manager or admin found to approve this leave request.',
          );
        }
      }

      // 8. Save Leave (upload attachment only after all validations succeed)
      if (file) {
        const relativeDir = `tenants/${companyId}/employees/${employeeId}/leaves`;
        const uniqueFilename = `${crypto.randomUUID()}${path.extname(file.originalname)}`;
        filePath = await this.storageService.uploadFile(
          file,
          relativeDir,
          uniqueFilename,
        );
      }

      const leaveRequest = await this.leaveRequestModel.create(
        {
          companyId,
          employeeId,
          leaveTypeId: leaveType.id,
          fromDate: reqFromDateStr as any,
          toDate: reqToDateStr as any,
          totalDays,
          isHalfDay: dto.isHalfDay || false,
          halfDayType: dto.halfDayType || null,
          reason: dto.reason || null,
          status: leaveType.requiresApproval
            ? LeaveRequestStatus.PENDING_HANDOVER
            : LeaveRequestStatus.APPROVED,
          attachmentPath: filePath,
          mimeType: file?.mimetype || null,
          fileSize: file?.size || null,
          currentApprovalLevel: 1,
          finalApprovalLevel: 1, // Single HR/manager approval after all handover approvals
        } as any,
        { transaction: t },
      );

      const now = new Date();
      await this.leaveRequestHandoverUserModel.bulkCreate(
        resolvedHandoverUsers.map((hu) => ({
          leaveRequestId: leaveRequest.id,
          userId: hu.userId,
          employeeId: hu.employeeId,
          status: HandoverApprovalStatus.PENDING,
          assignedBy: actor?.userId || null,
          assignedAt: now,
        })),
        { transaction: t },
      );

      // Deduct from balance
      if (leaveRequest.status !== LeaveRequestStatus.APPROVED) {
        const newPending = Number(balance.pendingDays) + totalDays;
        await balance.update(
          {
            pendingDays: newPending,
            remainingDays: Math.max(0, effectiveRemaining - totalDays),
          },
          { transaction: t },
        );
      } else {
        const newUsed = Number(balance.usedDays) + totalDays;
        await balance.update(
          {
            usedDays: newUsed,
            remainingDays: Math.max(0, effectiveRemaining - totalDays),
          },
          { transaction: t },
        );
      }

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.CREATED,
          performedBy: actor?.userId || null,
          remarks: 'Leave Applied',
        },
        { transaction: t },
      );

      if (resolvedHandoverUsers.length > 0) {
        await this.leaveApprovalLogModel.bulkCreate(
          resolvedHandoverUsers.map((hu) => ({
            leaveRequestId: leaveRequest.id,
            action: LeaveAction.HANDOVER_REQUESTED,
            performedBy: actor?.userId || null,
            remarks: `Sent to ${hu.displayName} (${hu.employeeCode})`,
          })),
          { transaction: t },
        );
      }

      await t.commit();

      // On Leave Apply: Notify ONLY Work Handover employees (do NOT notify HR yet)
      try {
        const applicantFullName =
          `${employee.firstName} ${employee.lastName}`.trim();
        await this.notificationsService.createNotification({
          recipients: validHandoverUserIds,
          type: NotificationType.HR,
          referenceType: 'leave_handover_request',
          referenceId: leaveRequest.id,
          title: '🤝 Work Handover Approval Request',
          payload: {
            message: `${applicantFullName} (${leaveType.name}) has requested your work handover approval for leave from ${reqFromDateStr} to ${reqToDateStr}.`,
            url: `/my-leaves?tab=HANDOVER&requestId=${leaveRequest.id}`,
            entityType: 'LEAVE_REQUEST',
          },
          category: 'LEAVE',
          companyId,
          skipAdminCopy: true,
        });
      } catch (handoverNotifErr) {
        console.error(
          '[LeaveRequestsService] Failed to send handover notifications:',
          handoverNotifErr,
        );
      }

      return leaveRequest;
    } catch (err) {
      await t.rollback();
      if (filePath)
        await this.storageService.deleteFile(filePath).catch(() => {});
      throw err;
    }
  }

  async approveLeave(
    requestId: number,
    companyId: number,
    approverId: number,
    dto: ApproveLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    return this.workflowService.approveLeave(
      requestId,
      companyId,
      approverId,
      dto,
      actor,
    );
  }

  async rejectLeave(
    requestId: number,
    companyId: number,
    approverId: number,
    dto: RejectLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    return this.workflowService.rejectLeave(
      requestId,
      companyId,
      approverId,
      dto,
      actor,
    );
  }

  async cancelApprovedLeave(
    requestId: number,
    companyId: number,
    dto: CancelApprovedLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    return this.workflowService.cancelApprovedLeave(
      requestId,
      companyId,
      dto,
      actor,
    );
  }

  async cancelLeave(
    requestId: number,
    companyId: number,
    employeeId: number,
    dto: CancelLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    return this.workflowService.cancelLeave(
      requestId,
      companyId,
      employeeId,
      dto,
      actor,
    );
  }

  async getLeaveRequests(
    companyId: number | null,
    query: GetLeaveRequestsFilterDto,
  ): Promise<{ data: LeaveRequest[]; meta: any }> {
    return this.queryService.getLeaveRequests(companyId, query);
  }

  async getLeaveRequestById(
    id: number,
    companyId: number,
  ): Promise<LeaveRequest> {
    return this.queryService.getLeaveRequestById(id, companyId);
  }

  async getDashboardSummary(
    companyId: number,
    employeeId: number,
  ): Promise<any> {
    return this.queryService.getDashboardSummary(companyId, employeeId);
  }

  async getMonthlyLeaveSummary(
    companyId: number,
    query: {
      month?: string;
      year?: number;
      departmentId?: number;
      branchId?: number;
      page?: number;
      limit?: number;
    },
  ): Promise<any> {
    return this.queryService.getMonthlyLeaveSummary(companyId, query);
  }

  async getLeaveRequestsPaginated(
    companyId: number | null,
    tab: 'PENDING' | 'HISTORY',
    cursor?: string,
    limit?: number,
  ): Promise<any> {
    return this.queryService.getLeaveRequestsPaginated(
      companyId,
      tab,
      cursor,
      limit,
    );
  }

  async getManagerSummaryStats(companyId: number | null): Promise<any> {
    return this.queryService.getManagerSummaryStats(companyId);
  }

  async getHandoverRequests(
    companyId: number,
    actor: any,
    query: GetHandoverRequestsFilterDto,
  ): Promise<any> {
    return this.queryService.getHandoverRequests(companyId, actor, query);
  }

  async getLeaveTimeline(
    id: number,
    companyId: number,
    actor: any,
  ): Promise<any> {
    return this.queryService.getLeaveTimeline(id, companyId, actor);
  }

  async handoverApprove(
    requestId: number,
    companyId: number,
    actor: any,
    dto: HandoverApproveDto,
  ): Promise<{ message: string; status: string; forwardedToHr: boolean }> {
    return this.workflowService.handoverApprove(
      requestId,
      companyId,
      actor,
      dto,
      (compId, managerId) =>
        this.getLeaveApprovalRecipients(compId, managerId),
      (compId) => this.getFallbackEmployeeIdForAdmin(compId),
    );
  }

  async handoverReject(
    requestId: number,
    companyId: number,
    actor: any,
    dto: HandoverRejectDto,
  ): Promise<{ message: string }> {
    return this.workflowService.handoverReject(
      requestId,
      companyId,
      actor,
      dto,
    );
  }
}
