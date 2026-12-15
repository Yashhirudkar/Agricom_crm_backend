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
} from '../models/leave-request.model';
import {
  LeaveApprovalStep,
  ApprovalStepStatus,
} from '../models/leave-approval-step.model';
import { LeaveApprovalLog } from '../models/leave-approval-log.model';
import { EmployeeLeaveBalance } from '../models/employee-leave-balance.model';
import { LeaveType } from '../models/leave-type.model';
import { Employee } from '../models/employee.model';
import { Department } from '../../companies/models/department.model';
import { Designation } from '../models/designation.model';
import { User } from '../../users/models/user.model';
import {
  LeaveRequestHandoverUser,
  HandoverApprovalStatus,
} from '../models/leave-request-handover-user.model';
import {
  GetLeaveRequestsFilterDto,
  GetHandoverRequestsFilterDto,
} from '../dto/leave-requests.dto';

/** ------------------------------------------------------------------ *
 *  Cursor encoding / decoding helpers
 * ------------------------------------------------------------------ */

interface CursorPayload {
  createdAt: string; // ISO 8601 string
  id: number;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
}

/**
 * Decode & strictly validate an opaque cursor.
 * Throws BadRequestException on any malformed / tampered input.
 */
function decodeCursor(raw: string): CursorPayload {
  let json: string;
  try {
    json = Buffer.from(raw, 'base64url').toString('utf-8');
  } catch {
    throw new BadRequestException('Invalid pagination cursor');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new BadRequestException('Invalid pagination cursor');
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('createdAt' in parsed) ||
    !('id' in parsed)
  ) {
    throw new BadRequestException('Invalid pagination cursor');
  }

  const { createdAt, id } = parsed as Record<string, unknown>;

  // Validate ISO date
  if (typeof createdAt !== 'string' || isNaN(Date.parse(createdAt))) {
    throw new BadRequestException('Invalid pagination cursor: bad date');
  }

  // Validate id — must be a safe positive integer
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    throw new BadRequestException('Invalid pagination cursor: bad id');
  }

  return { createdAt: createdAt, id: id };
}

function mapHandoverUser(hu: any) {
  const emp = hu.employee || hu.user?.employee || null;
  const fullName = emp?.firstName
    ? `${emp.firstName} ${emp.lastName || ''}`.replace(/\s+/g, ' ').trim()
    : hu.user?.name || `User #${hu.userId}`;
  const employeeCode = emp?.employeeCode || null;
  return {
    id: hu.id,
    userId: hu.userId,
    employeeId: hu.employeeId || emp?.id || null,
    employeeCode,
    employeeName: fullName,
    name: fullName,
    displayLabel: employeeCode ? `${fullName} (${employeeCode})` : fullName,
    email: hu.user?.email || null,
    status: hu.status || HandoverApprovalStatus.PENDING,
    approvedAt: hu.approvedAt || null,
    rejectedAt: hu.rejectedAt || null,
    rejectionReason: hu.rejectionReason || null,
    remarks: hu.remarks || null,
    assignedAt: hu.assignedAt || hu.createdAt || null,
  };
}

function mapTimelineLogs(logs: any[]) {
  return [...(logs || [])]
    .sort((a, b) => {
      const diff =
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      return diff !== 0 ? diff : (a.id || 0) - (b.id || 0);
    })
    .map((log: any) => ({
      id: log.id,
      action: log.action,
      performedBy: log.performedBy,
      performerName: log.performer?.name || null,
      remarks: log.remarks,
      createdAt: log.createdAt,
    }));
}

@Injectable()
export class LeaveRequestsQueryService {
  constructor(
    @InjectModel(LeaveRequest)
    private readonly leaveRequestModel: typeof LeaveRequest,
    @InjectModel(LeaveApprovalStep)
    private readonly leaveApprovalStepModel: typeof LeaveApprovalStep,
    @InjectModel(EmployeeLeaveBalance)
    private readonly employeeLeaveBalanceModel: typeof EmployeeLeaveBalance,
    @InjectModel(LeaveRequestHandoverUser)
    private readonly handoverUserModel: typeof LeaveRequestHandoverUser,
  ) {}

  async getLeaveRequests(
    companyId: number | null,
    query: GetLeaveRequestsFilterDto,
  ): Promise<{ data: any[]; meta: any }> {
    const where: any = {};
    if (companyId) where.companyId = companyId;
    if (query.employeeId) where.employeeId = query.employeeId;
    if (query.status) {
      if (query.status === 'CANCELLED') {
        where.status = {
          [Op.in]: [
            LeaveRequestStatus.CANCELLED,
            LeaveRequestStatus.CANCELLED_AFTER_APPROVAL,
          ],
        };
      } else if (query.status === 'PENDING') {
        where.status = {
          [Op.in]: [
            LeaveRequestStatus.PENDING,
            LeaveRequestStatus.PENDING_HANDOVER,
            LeaveRequestStatus.PENDING_HR_APPROVAL,
          ],
        };
      } else {
        where.status = query.status;
      }
    }
    if (query.leaveTypeId) where.leaveTypeId = query.leaveTypeId;

    // Date range filter
    if (query.startDate && query.endDate) {
      where.fromDate = { [Op.between]: [query.startDate, query.endDate] };
    }

    // Month filter: derive start/end dates from YYYY-MM string
    if (query.month && !where.fromDate) {
      const [year, month] = query.month.split('-').map(Number);
      const firstDay = `${year}-${String(month).padStart(2, '0')}-01`;
      const lastDay = new Date(year, month, 0).toISOString().split('T')[0];
      where.fromDate = { [Op.between]: [firstDay, lastDay] };
    }

    // Filter by department or branch (via employee)
    if (query.departmentId || query.branchId) {
      const empWhere: any = { companyId };
      if (query.departmentId) empWhere.departmentId = query.departmentId;
      if (query.branchId) empWhere.branchId = query.branchId;
      const matchingEmployees = await Employee.findAll({
        where: empWhere,
        attributes: ['id'],
      });
      const empIds = matchingEmployees.map((e) => e.id);
      where.employeeId =
        empIds.length > 0 ? { [Op.in]: empIds } : { [Op.in]: [-1] };
    }

    // Filter by search query (employee firstName, lastName, employeeCode, email)
    if (query.search) {
      const searchPattern = `%${query.search}%`;
      const empSearchWhere: any = {
        [Op.or]: [
          { firstName: { [Op.iLike]: searchPattern } },
          { lastName: { [Op.iLike]: searchPattern } },
          { employeeCode: { [Op.iLike]: searchPattern } },
          { email: { [Op.iLike]: searchPattern } },
        ],
      };
      if (companyId) empSearchWhere.companyId = companyId;
      const matchingEmployees = await Employee.findAll({
        where: empSearchWhere,
        attributes: ['id'],
      });
      const searchEmpIds = matchingEmployees.map((e) => e.id);

      if (where.employeeId) {
        if (typeof where.employeeId === 'number') {
          if (!searchEmpIds.includes(where.employeeId)) {
            where.employeeId = -1;
          }
        } else if (where.employeeId[Op.in]) {
          const intersected = where.employeeId[Op.in].filter((id) =>
            searchEmpIds.includes(id),
          );
          where.employeeId =
            intersected.length > 0
              ? { [Op.in]: intersected }
              : { [Op.in]: [-1] };
        }
      } else {
        where.employeeId =
          searchEmpIds.length > 0
            ? { [Op.in]: searchEmpIds }
            : { [Op.in]: [-1] };
      }
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const offset = (page - 1) * limit;

    const { rows, count } = await this.leaveRequestModel.findAndCountAll({
      where,
      limit,
      offset,
      include: [
        {
          model: Employee,
          attributes: ['id', 'firstName', 'lastName', 'email', 'employeeCode'],
        },
        { model: LeaveType, attributes: ['id', 'name', 'code', 'isPaid'] },
        {
          model: LeaveApprovalStep,
          include: [
            {
              model: Employee,
              as: 'approver',
              attributes: ['id', 'firstName', 'lastName'],
            },
          ],
        },
        {
          model: LeaveApprovalLog,
          as: 'logs',
          separate: true,
          order: [
            ['createdAt', 'ASC'],
            ['id', 'ASC'],
          ],
          include: [
            {
              model: User,
              as: 'performer',
              attributes: ['id', 'name'],
            },
          ],
        },
        {
          model: User,
          as: 'cancelledByUser',
          attributes: ['id', 'name', 'email'],
          required: false,
        },
        {
          model: LeaveRequestHandoverUser,
          as: 'handoverUsers',
          required: false,
          include: [
            {
              model: Employee,
              as: 'employee',
              attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
              required: false,
            },
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'email'],
              include: [
                {
                  model: Employee,
                  as: 'employee',
                  attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
                  required: false,
                },
              ],
            },
          ],
        },
      ],
      order: [['createdAt', 'DESC']],
      distinct: true,
    });

    const mappedRows = rows.map((row) => {
      const plainRow = row.get({ plain: true }) as any;

      let approverName = null;
      let approverId = null;
      let approvedAt = null;

      const rowLogs = plainRow.logs || plainRow.approvalLogs || [];

      // Extract approval log
      const approvalLog = rowLogs.find(
        (log: any) => log.action === 'APPROVED',
      );
      if (approvalLog) {
        approverId = approvalLog.performedBy;
        approvedAt = approvalLog.createdAt;
        approverName = approvalLog.performer?.name || 'Former User';
      } else if (plainRow.status === LeaveRequestStatus.REJECTED) {
        const rejectLog = rowLogs.find(
          (log: any) =>
            log.action === 'REJECTED' || log.action === 'HANDOVER_REJECTED',
        );
        if (rejectLog) {
          approverId = rejectLog.performedBy;
          approvedAt = rejectLog.createdAt;
          approverName = rejectLog.performer?.name || 'Former User';
        }
      }

      let cancelledByName = plainRow.cancelledByUser?.name || null;
      let cancelledAt = plainRow.cancelledAt || null;
      let cancellationReason = plainRow.cancellationReason || null;

      if (
        !cancelledByName &&
        (plainRow.status === LeaveRequestStatus.CANCELLED_AFTER_APPROVAL ||
          plainRow.status === LeaveRequestStatus.CANCELLED)
      ) {
        const cancelLog = rowLogs.find(
          (log: any) =>
            log.action === 'CANCELLED_AFTER_APPROVAL' ||
            log.action === 'CANCELLED',
        );
        if (cancelLog) {
          if (cancelLog.performer?.name)
            cancelledByName = cancelLog.performer.name;
          if (!cancelledAt) cancelledAt = cancelLog.createdAt;
          if (!cancellationReason) cancellationReason = cancelLog.remarks;
        }
      }

      const handoverUsers = (plainRow.handoverUsers || []).map(mapHandoverUser);
      const timeline = mapTimelineLogs(rowLogs);

      return {
        ...plainRow,
        handoverUsers,
        timeline,
        approverId,
        approverName,
        approvedAt,
        cancelledByName,
        cancelledBy: cancelledByName || plainRow.cancelledById,
        cancelledAt,
        cancellationReason,
      };
    });

    return {
      data: mappedRows,
      meta: {
        page: Number(page),
        limit: Number(limit),
        total: count,
        totalPages: Math.ceil(count / limit),
      },
    };
  }

  async getLeaveRequestById(
    id: number,
    companyId: number,
  ): Promise<LeaveRequest> {
    const request = await this.leaveRequestModel.findOne({
      where: { id, companyId },
      include: [
        {
          model: Employee,
          attributes: ['id', 'firstName', 'lastName', 'email', 'employeeCode'],
        },
        { model: LeaveType, attributes: ['id', 'name', 'code', 'isPaid'] },
        {
          model: LeaveApprovalStep,
          include: [
            {
              model: Employee,
              as: 'approver',
              attributes: ['id', 'firstName', 'lastName'],
            },
          ],
        },
        {
          model: LeaveApprovalLog,
          as: 'logs',
          separate: true,
          order: [
            ['createdAt', 'ASC'],
            ['id', 'ASC'],
          ],
          include: [
            {
              model: User,
              as: 'performer',
              attributes: ['id', 'name'],
            },
          ],
        },
        {
          model: User,
          as: 'cancelledByUser',
          attributes: ['id', 'name', 'email'],
          required: false,
        },
        {
          model: LeaveRequestHandoverUser,
          as: 'handoverUsers',
          required: false,
          include: [
            {
              model: Employee,
              as: 'employee',
              attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
              required: false,
            },
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'email'],
              include: [
                {
                  model: Employee,
                  as: 'employee',
                  attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
                  required: false,
                },
              ],
            },
          ],
        },
      ],
    });

    if (!request) throw new NotFoundException('Leave request not found');
    return request;
  }

  async getDashboardSummary(
    companyId: number,
    employeeId: number,
  ): Promise<any> {
    const today = new Date();
    const firstDayOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const lastDayOfMonth = new Date(
      today.getFullYear(),
      today.getMonth() + 1,
      0,
    );

    const [pendingApprovals, rawBalances, approvedThisMonth, rejectedCount] =
      await Promise.all([
        this.leaveApprovalStepModel.count({
          where: {
            approverId: employeeId,
            status: ApprovalStepStatus.PENDING,
          },
        }),
        this.employeeLeaveBalanceModel.findAll({
          where: { employeeId, year: today.getFullYear() },
          include: [
            {
              model: LeaveType,
              attributes: ['id', 'name', 'code', 'daysPerYear'],
            },
          ],
        }),
        this.leaveRequestModel.count({
          where: {
            employeeId,
            companyId,
            status: LeaveRequestStatus.APPROVED,
            fromDate: { [Op.between]: [firstDayOfMonth, lastDayOfMonth] },
          },
        }),
        this.leaveRequestModel.count({
          where: {
            employeeId,
            companyId,
            status: LeaveRequestStatus.REJECTED,
            createdAt: { [Op.gte]: new Date(today.getFullYear(), 0, 1) },
          },
        }),
      ]);

    const balances = rawBalances.map((bal) => {
      const json = bal.get({ plain: true });
      const allocated =
        bal.leaveType && bal.leaveType.daysPerYear != null
          ? Number(bal.leaveType.daysPerYear)
          : Number(bal.totalAllocated || 0);
      const used = Number(bal.usedDays || 0);
      const pending = Number(bal.pendingDays || 0);
      const carryForward = Number(bal.carryForwardDays || 0);
      const remaining = Math.max(0, allocated - used - pending + carryForward);

      return {
        ...json,
        totalAllocated: allocated,
        remainingDays: remaining,
      };
    });

    return {
      pendingApprovals,
      balances,
      approvedThisMonth,
      rejectedCount,
    };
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
    const now = new Date();
    let year = query.year || now.getFullYear();
    let month = now.getMonth() + 1; // 1 - 12

    if (query.month) {
      const parts = query.month.split('-');
      if (parts.length === 2) {
        year = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
      }
    }

    const firstDayStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDayOfMonth = new Date(year, month, 0);
    const lastDayStr = `${year}-${String(month).padStart(2, '0')}-${String(lastDayOfMonth.getDate()).padStart(2, '0')}`;
    const todayStr = new Date().toISOString().split('T')[0];

    const monthNames = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ];
    const monthLabel = `${monthNames[month - 1]} ${year}`;

    // Filter employees by company + optional department/branch
    const empWhere: any = { companyId };
    if (query.departmentId) empWhere.departmentId = query.departmentId;
    if (query.branchId) empWhere.branchId = query.branchId;

    const employees = await Employee.findAll({
      where: empWhere,
      attributes: ['id', 'firstName', 'lastName', 'email', 'employeeCode'],
      include: [
        {
          model: Department,
          as: 'department',
          required: false,
          attributes: ['id', 'name'],
        },
        {
          model: Designation,
          as: 'designation',
          required: false,
          attributes: ['id', 'name'],
        },
      ],
      order: [['firstName', 'ASC']],
    });

    const empIds = employees.map((e) => e.id);

    // Fetch leave requests in the selected month range
    const monthLeaves = await this.leaveRequestModel.findAll({
      where: {
        companyId,
        employeeId: { [Op.in]: empIds.length > 0 ? empIds : [-1] },
        fromDate: { [Op.lte]: lastDayStr },
        toDate: { [Op.gte]: firstDayStr },
      },
      include: [{ model: LeaveType, attributes: ['id', 'name', 'code'] }],
    });

    // Today's leave check
    const todayLeaves = await this.leaveRequestModel.findAll({
      where: {
        companyId,
        status: LeaveRequestStatus.APPROVED,
        fromDate: { [Op.lte]: todayStr },
        toDate: { [Op.gte]: todayStr },
      },
      attributes: ['employeeId'],
    });

    const employeesOnLeaveTodayCount = new Set(
      todayLeaves.map((l) => l.employeeId),
    ).size;

    // Aggregations
    let totalRequests = 0;
    let approvedLeaves = 0;
    let pendingApprovals = 0;
    let rejectedLeaves = 0;
    let totalLeaveDaysTaken = 0;

    // Per-employee statistics map
    const empMap = new Map<
      number,
      {
        thisMonthDays: number;
        approvedCount: number;
        pendingCount: number;
        rejectedCount: number;
        lastLeaveDate: string | null;
        leaveTypesUsed: { [key: string]: number };
      }
    >();

    employees.forEach((emp) => {
      empMap.set(emp.id, {
        thisMonthDays: 0,
        approvedCount: 0,
        pendingCount: 0,
        rejectedCount: 0,
        lastLeaveDate: null,
        leaveTypesUsed: {},
      });
    });

    for (const req of monthLeaves) {
      totalRequests++;
      const stats = empMap.get(req.employeeId);

      if (req.status === LeaveRequestStatus.APPROVED) {
        approvedLeaves++;
        totalLeaveDaysTaken += Number(req.totalDays || 0);

        if (stats) {
          stats.approvedCount++;
          stats.thisMonthDays += Number(req.totalDays || 0);

          const rawFromDate: any = (req as any).fromDate;
          const reqFromDateStr =
            typeof rawFromDate === 'string'
              ? rawFromDate.split('T')[0]
              : new Date(rawFromDate).toISOString().split('T')[0];
          if (!stats.lastLeaveDate || reqFromDateStr > stats.lastLeaveDate) {
            stats.lastLeaveDate = reqFromDateStr;
          }

          const typeName = req.leaveType?.name || 'Leave';
          stats.leaveTypesUsed[typeName] =
            (stats.leaveTypesUsed[typeName] || 0) + Number(req.totalDays || 0);
        }
      } else if (
        req.status === LeaveRequestStatus.PENDING ||
        req.status === LeaveRequestStatus.PENDING_HANDOVER ||
        req.status === LeaveRequestStatus.PENDING_HR_APPROVAL
      ) {
        pendingApprovals++;
        if (stats) stats.pendingCount++;
      } else if (req.status === LeaveRequestStatus.REJECTED) {
        rejectedLeaves++;
        if (stats) stats.rejectedCount++;
      }
    }

    // Fetch yearly balances for employees
    const yearlyBalances = await this.employeeLeaveBalanceModel.findAll({
      where: {
        companyId,
        year,
        employeeId: { [Op.in]: empIds.length > 0 ? empIds : [-1] },
      },
    });

    const balanceMap = new Map<number, { used: number; allocated: number }>();
    yearlyBalances.forEach((b) => {
      const current = balanceMap.get(b.employeeId) || { used: 0, allocated: 0 };
      current.used += Number(b.usedDays || 0);
      current.allocated += Number(b.totalAllocated || 0);
      balanceMap.set(b.employeeId, current);
    });

    // Build employee summaries array
    const allEmployeeSummaries = employees.map((emp) => {
      const stats = empMap.get(emp.id) || {
        thisMonthDays: 0,
        approvedCount: 0,
        pendingCount: 0,
        rejectedCount: 0,
        lastLeaveDate: null,
        leaveTypesUsed: {},
      };

      const bal = balanceMap.get(emp.id) || { used: 0, allocated: 24 };
      const yearlyAllocated = bal.allocated > 0 ? bal.allocated : 24;
      const yearlyUsed = bal.used;

      return {
        employeeId: emp.id,
        employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
        employeeCode: emp.employeeCode,
        departmentName: (emp as any).department?.name || null,
        designationName: (emp as any).designation?.name || null,
        avatarUrl: (emp as any).avatarUrl || (emp as any).avatar || null,
        thisMonthDays: stats.thisMonthDays,
        approvedCount: stats.approvedCount,
        pendingCount: stats.pendingCount,
        rejectedCount: stats.rejectedCount,
        lastLeaveDate: stats.lastLeaveDate,
        leaveTypesUsed: stats.leaveTypesUsed,
        yearlyUsedDays: yearlyUsed,
        yearlyAllocatedDays: yearlyAllocated,
      };
    });

    // Filter to ONLY include employees who have leave requests/activity in the selected month
    const employeeSummaries = allEmployeeSummaries.filter(
      (emp) =>
        emp.thisMonthDays > 0 ||
        emp.approvedCount > 0 ||
        emp.pendingCount > 0 ||
        emp.rejectedCount > 0,
    );

    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const totalCount = employeeSummaries.length;
    const totalPages = Math.ceil(totalCount / limit) || 1;
    const offset = (page - 1) * limit;
    const paginatedSummaries = employeeSummaries.slice(offset, offset + limit);

    return {
      monthLabel,
      selectedMonth: `${year}-${String(month).padStart(2, '0')}`,
      summaryCards: {
        employeesOnLeaveToday: employeesOnLeaveTodayCount,
        totalRequests,
        approvedLeaves,
        pendingApprovals,
        rejectedLeaves,
        totalLeaveDaysTaken,
      },
      employeeSummaries: paginatedSummaries,
      meta: {
        page,
        limit,
        total: totalCount,
        totalPages,
      },
    };
  }

  // ------------------------------------------------------------------ //
  //  Cursor-based paginated endpoint for Manager Approvals page         //
  // ------------------------------------------------------------------ //

  /**
   * Returns a page of leave requests using keyset / cursor pagination.
   *
   * - PENDING tab  → status = 'PENDING'
   * - HISTORY tab  → status IN ('APPROVED', 'REJECTED', 'CANCELLED', 'CANCELLED_AFTER_APPROVAL')
   *
   * Ordering is always:  createdAt DESC, id DESC
   * Max page size:       50   (server-enforced)
   * Default page size:   30
   */
  async getLeaveRequestsPaginated(
    companyId: number | null,
    tab: 'PENDING' | 'HISTORY',
    cursor?: string,
    rawLimit?: number,
  ): Promise<{
    items: any[];
    pagination: { nextCursor: string | null; hasMore: boolean };
  }> {
    // Server-side cap — never trust the client's requested limit
    const limit = Math.min(Math.max(1, rawLimit ?? 30), 50);
    const fetchLimit = limit + 1; // fetch one extra to detect hasMore

    // Build WHERE clause
    const where: any = {};
    if (companyId) where.companyId = companyId;

    if (tab === 'PENDING') {
      // HR only sees requests that completed handover approvals (or legacy PENDING)
      where.status = {
        [Op.in]: [
          LeaveRequestStatus.PENDING_HR_APPROVAL,
          LeaveRequestStatus.PENDING,
        ],
      };
    } else {
      // HISTORY = all settled statuses (matches frontend: status !== 'PENDING')
      where.status = {
        [Op.in]: [
          LeaveRequestStatus.APPROVED,
          LeaveRequestStatus.REJECTED,
          LeaveRequestStatus.CANCELLED,
          LeaveRequestStatus.CANCELLED_AFTER_APPROVAL,
        ],
      };
    }

    // Decode & apply cursor for keyset navigation
    if (cursor) {
      const decoded = decodeCursor(cursor); // throws 400 on invalid input
      const cursorDate = decoded.createdAt;
      const cursorId = decoded.id;

      // Keyset condition:
      //   (createdAt < cursorDate)
      //   OR (createdAt = cursorDate AND id < cursorId)
      where[Op.and] = [
        {
          [Op.or]: [
            { createdAt: { [Op.lt]: new Date(cursorDate) } },
            {
              [Op.and]: [
                { createdAt: new Date(cursorDate) },
                { id: { [Op.lt]: cursorId } },
              ],
            },
          ],
        },
      ];
    }

    // Only select fields actually required by the card UI
    // Avoids SELECT * and keeps payloads small
    const rows = await this.leaveRequestModel.findAll({
      where,
      limit: fetchLimit,
      attributes: [
        'id',
        'companyId',
        'employeeId',
        'leaveTypeId',
        'fromDate',
        'toDate',
        'totalDays',
        'isHalfDay',
        'halfDayType',
        'reason',
        'status',
        'attachmentPath',
        'mimeType',
        'rejectedReason',
        'cancelledAfterApproval',
        'cancelledById',
        'cancelledAt',
        'cancellationReason',
        'previousStatus',
        'createdAt',
        'updatedAt',
      ],
      include: [
        {
          model: Employee,
          attributes: ['id', 'firstName', 'lastName', 'email', 'employeeCode'],
        },
        {
          model: LeaveType,
          attributes: ['id', 'name', 'code', 'isPaid'],
        },
        {
          model: LeaveApprovalStep,
          include: [
            {
              model: Employee,
              as: 'approver',
              attributes: ['id', 'firstName', 'lastName'],
            },
          ],
        },
        {
          model: LeaveApprovalLog,
          as: 'logs',
          separate: true,
          order: [
            ['createdAt', 'ASC'],
            ['id', 'ASC'],
          ],
          include: [
            {
              model: User,
              as: 'performer',
              attributes: ['id', 'name'],
            },
          ],
        },
        {
          model: User,
          as: 'cancelledByUser',
          attributes: ['id', 'name'],
          required: false,
        },
        {
          model: LeaveRequestHandoverUser,
          as: 'handoverUsers',
          required: false,
          include: [
            {
              model: Employee,
              as: 'employee',
              attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
              required: false,
            },
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'email'],
              include: [
                {
                  model: Employee,
                  as: 'employee',
                  attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
                  required: false,
                },
              ],
            },
          ],
        },
      ],
      // Stable deterministic order — matches partial index columns
      order: [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
    });

    const hasMore = rows.length > limit;
    if (hasMore) rows.pop(); // remove the extra sentinel record

    // Derive approver name from audit log (same logic as existing getLeaveRequests)
    const items = rows.map((row) => {
      const plain = row.get({ plain: true }) as any;

      let approverName: string | null = null;
      let approverId: number | null = null;
      let approvedAt: string | null = null;

      const rowLogs = plain.logs || plain.approvalLogs || [];

      // Extract approval log
      const approvalLog = rowLogs.find(
        (log: any) => log.action === 'APPROVED',
      );
      if (approvalLog) {
        approverId = approvalLog.performedBy;
        approvedAt =
          approvalLog.createdAt instanceof Date
            ? approvalLog.createdAt.toISOString()
            : String(approvalLog.createdAt);
        approverName = approvalLog.performer?.name ?? 'Former User';
      } else if (plain.status === LeaveRequestStatus.REJECTED) {
        const rejectLog = rowLogs.find(
          (log: any) =>
            log.action === 'REJECTED' || log.action === 'HANDOVER_REJECTED',
        );
        if (rejectLog) {
          approverId = rejectLog.performedBy;
          approvedAt =
            rejectLog.createdAt instanceof Date
              ? rejectLog.createdAt.toISOString()
              : String(rejectLog.createdAt);
          approverName = rejectLog.performer?.name ?? 'Former User';
        }
      }

      let cancelledByName: string | null = plain.cancelledByUser?.name || null;
      let cancelledAt: string | null = plain.cancelledAt
        ? plain.cancelledAt instanceof Date
          ? plain.cancelledAt.toISOString()
          : String(plain.cancelledAt)
        : null;
      let cancellationReason: string | null = plain.cancellationReason || null;

      if (
        !cancelledByName &&
        (plain.status === LeaveRequestStatus.CANCELLED_AFTER_APPROVAL ||
          plain.status === LeaveRequestStatus.CANCELLED)
      ) {
        const cancelLog = rowLogs.find(
          (log: any) =>
            log.action === 'CANCELLED_AFTER_APPROVAL' ||
            log.action === 'CANCELLED',
        );
        if (cancelLog) {
          if (cancelLog.performer?.name)
            cancelledByName = cancelLog.performer.name;
          if (!cancelledAt && cancelLog.createdAt) {
            cancelledAt =
              cancelLog.createdAt instanceof Date
                ? cancelLog.createdAt.toISOString()
                : String(cancelLog.createdAt);
          }
          if (!cancellationReason) cancellationReason = cancelLog.remarks;
        }
      }

      const handoverUsers = (plain.handoverUsers || []).map(mapHandoverUser);
      const timeline = mapTimelineLogs(rowLogs);

      return {
        ...plain,
        handoverUsers,
        timeline,
        approverId,
        approverName,
        approvedAt,
        cancelledByName,
        cancelledBy: cancelledByName || plain.cancelledById,
        cancelledAt,
        cancellationReason,
      };
    });

    // Build next cursor from the last returned item
    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = encodeCursor({
        createdAt: new Date(last.createdAt).toISOString(),
        id: last.id,
      });
    }

    return {
      items,
      pagination: { nextCursor, hasMore },
    };
  }

  // ------------------------------------------------------------------ //
  //  Manager summary stats — independent from infinite-scroll pages     //
  // ------------------------------------------------------------------ //

  /**
   * Returns aggregated summary card data for the Manager Analytics page.
   * These counts must NOT come from the currently-loaded infinite-scroll
   * pages — they are always company-wide.
   *
   * Uses COUNT aggregations on indexed columns only.
   * Does NOT run on every scroll request — called once and cached by the
   * frontend (React Query staleTime).
   */
  async getManagerSummaryStats(companyId: number | null): Promise<{
    onLeaveToday: number;
    totalRequests: number;
    approved: number;
    pending: number;
    rejected: number;
    totalLeaveDays: number;
  }> {
    const todayStr = new Date().toISOString().split('T')[0];
    const companyWhere = companyId ? { companyId } : {};

    // All counts run as separate indexed COUNT queries — never COUNT(*)
    // on a full-table scan.

    const [
      totalRequests,
      approved,
      pending,
      rejected,
      onLeaveToday,
      [leaveDaysResult],
    ] = await Promise.all([
      this.leaveRequestModel.count({ where: { ...companyWhere } }),

      this.leaveRequestModel.count({
        where: { ...companyWhere, status: LeaveRequestStatus.APPROVED },
      }),

      this.leaveRequestModel.count({
        where: {
          ...companyWhere,
          status: {
            [Op.in]: [
              LeaveRequestStatus.PENDING_HR_APPROVAL,
              LeaveRequestStatus.PENDING,
            ],
          },
        },
      }),

      this.leaveRequestModel.count({
        where: {
          ...companyWhere,
          status: {
            [Op.in]: [
              LeaveRequestStatus.REJECTED,
              LeaveRequestStatus.CANCELLED,
              LeaveRequestStatus.CANCELLED_AFTER_APPROVAL,
            ],
          },
        },
      }),

      this.leaveRequestModel.count({
        where: {
          ...companyWhere,
          status: LeaveRequestStatus.APPROVED,
          fromDate: { [Op.lte]: todayStr },
          toDate: { [Op.gte]: todayStr },
        },
        distinct: true,
        col: 'employeeId',
      }),

      this.leaveRequestModel.sequelize.query<{ total: string }>(
        `SELECT COALESCE(SUM("totalDays"), 0)::text AS total
         FROM leave_requests
         WHERE status = 'APPROVED'
         ${companyId ? 'AND "companyId" = :companyId' : ''}`,
        {
          replacements: companyId ? { companyId } : {},
          type: 'SELECT' as any,
        },
      ),
    ]);

    const totalLeaveDays = parseFloat((leaveDaysResult as any)?.total ?? '0');

    return {
      onLeaveToday,
      totalRequests,
      approved,
      pending,
      rejected,
      totalLeaveDays,
    };
  }

  async getHandoverRequests(
    companyId: number,
    actor: any,
    query: GetHandoverRequestsFilterDto,
  ): Promise<{
    data: any[];
    meta: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
      pendingCount: number;
      assignedCount: number;
    };
  }> {
    const actorUserId = actor?.userId;
    const actorEmployeeId = actor?.employeeId;

    if (!actorUserId && !actorEmployeeId) {
      return {
        data: [],
        meta: {
          page: 1,
          limit: 20,
          total: 0,
          totalPages: 0,
          pendingCount: 0,
          assignedCount: 0,
        },
      };
    }

    const myMatchOr: any[] = [];
    if (actorUserId) myMatchOr.push({ userId: actorUserId });
    if (actorEmployeeId) myMatchOr.push({ employeeId: actorEmployeeId });

    const allMyRows = await this.handoverUserModel.findAll({
      where: { [Op.or]: myMatchOr },
      include: [
        {
          model: LeaveRequest,
          required: true,
          where: { companyId },
          attributes: ['id', 'status'],
        },
      ],
      order: [['createdAt', 'DESC']],
    });

    const assignedCount = allMyRows.length;
    const pendingCount = allMyRows.filter(
      (r) =>
        r.status === HandoverApprovalStatus.PENDING &&
        r.leaveRequest?.status === LeaveRequestStatus.PENDING_HANDOVER,
    ).length;

    const tab = query?.tab || 'PENDING';
    let filteredIds: number[];
    if (tab === 'PENDING') {
      filteredIds = allMyRows
        .filter(
          (r) =>
            r.status === HandoverApprovalStatus.PENDING &&
            r.leaveRequest?.status === LeaveRequestStatus.PENDING_HANDOVER,
        )
        .map((r) => r.leaveRequestId);
    } else if (tab === 'HISTORY') {
      filteredIds = allMyRows
        .filter(
          (r) =>
            r.status !== HandoverApprovalStatus.PENDING ||
            r.leaveRequest?.status !== LeaveRequestStatus.PENDING_HANDOVER,
        )
        .map((r) => r.leaveRequestId);
    } else {
      filteredIds = allMyRows.map((r) => r.leaveRequestId);
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query?.limit) || 20));
    const total = filteredIds.length;
    const totalPages = Math.ceil(total / limit);

    if (total === 0) {
      return {
        data: [],
        meta: { page, limit, total: 0, totalPages: 0, pendingCount, assignedCount },
      };
    }

    const rows = await this.leaveRequestModel.findAll({
      where: { id: { [Op.in]: filteredIds }, companyId },
      limit,
      offset: (page - 1) * limit,
      order: [['createdAt', 'DESC']],
      include: [
        {
          model: Employee,
          attributes: ['id', 'firstName', 'lastName', 'email', 'employeeCode'],
          include: [
            {
              model: Department,
              as: 'department',
              attributes: ['id', 'name'],
              required: false,
            },
            {
              model: Designation,
              as: 'designation',
              attributes: ['id', 'name'],
              required: false,
            },
          ],
        },
        { model: LeaveType, attributes: ['id', 'name', 'code', 'isPaid'] },
        {
          model: LeaveApprovalLog,
          as: 'logs',
          separate: true,
          order: [
            ['createdAt', 'ASC'],
            ['id', 'ASC'],
          ],
          include: [
            {
              model: User,
              as: 'performer',
              attributes: ['id', 'name'],
            },
          ],
        },
        {
          model: LeaveRequestHandoverUser,
          as: 'handoverUsers',
          required: false,
          include: [
            {
              model: Employee,
              as: 'employee',
              attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
              required: false,
            },
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'email'],
              include: [
                {
                  model: Employee,
                  as: 'employee',
                  attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
                  required: false,
                },
              ],
            },
          ],
        },
      ],
    });

    const data = rows.map((row) => {
      const plain = row.get({ plain: true }) as any;
      const handoverUsers = (plain.handoverUsers || []).map(mapHandoverUser);
      const myHandover =
        handoverUsers.find(
          (hu: any) =>
            hu.userId === actorUserId ||
            (actorEmployeeId && hu.employeeId === actorEmployeeId),
        ) || null;
      const timeline = mapTimelineLogs(
        plain.approvalLogs || plain.logs || [],
      );

      return {
        ...plain,
        handoverUsers,
        myHandover,
        timeline,
      };
    });

    return {
      data,
      meta: { page, limit, total, totalPages, pendingCount, assignedCount },
    };
  }

  async getLeaveTimeline(id: number, companyId: number, actor: any) {
    const request = await this.leaveRequestModel.findOne({
      where: { id, companyId },
      include: [
        {
          model: Employee,
          attributes: ['id', 'userId', 'firstName', 'lastName', 'employeeCode'],
        },
        { model: LeaveType, attributes: ['id', 'name', 'code'] },
        {
          model: LeaveApprovalLog,
          as: 'logs',
          separate: true,
          order: [
            ['createdAt', 'ASC'],
            ['id', 'ASC'],
          ],
          include: [
            {
              model: User,
              as: 'performer',
              attributes: ['id', 'name'],
            },
          ],
        },
        {
          model: LeaveRequestHandoverUser,
          as: 'handoverUsers',
          required: false,
          include: [
            {
              model: Employee,
              as: 'employee',
              attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
              required: false,
            },
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'email'],
              include: [
                {
                  model: Employee,
                  as: 'employee',
                  attributes: ['id', 'employeeCode', 'firstName', 'lastName'],
                  required: false,
                },
              ],
            },
          ],
        },
      ],
    });

    if (!request) throw new NotFoundException('Leave request not found');

    const plain = request.get({ plain: true }) as any;
    const isApplicant =
      (actor?.employeeId && plain.employeeId === actor.employeeId) ||
      (actor?.userId && plain.employee?.userId === actor.userId);
    const isHandover = (plain.handoverUsers || []).some(
      (hu: any) =>
        hu.userId === actor?.userId ||
        (actor?.employeeId && hu.employeeId === actor.employeeId),
    );
    const hasReadOrApprove =
      actor?.hasApprovePermission ||
      (Array.isArray(actor?.permissions) &&
        (actor.permissions.includes('leave:read') ||
          actor.permissions.includes('leave:approve'))) ||
      actor?.type === 'super_admin' ||
      actor?.type === 'client_admin';

    if (!isApplicant && !isHandover && !hasReadOrApprove) {
      throw new ForbiddenException(
        'You do not have permission to view this leave timeline',
      );
    }

    return {
      leaveRequestId: plain.id,
      status: plain.status,
      employee: plain.employee,
      leaveType: plain.leaveType,
      fromDate: plain.fromDate,
      toDate: plain.toDate,
      totalDays: plain.totalDays,
      handoverUsers: (plain.handoverUsers || []).map(mapHandoverUser),
      timeline: mapTimelineLogs(plain.logs || []),
    };
  }
}
