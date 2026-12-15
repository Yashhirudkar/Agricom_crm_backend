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
import {
  LeaveApprovalLog,
  LeaveAction,
} from '../models/leave-approval-log.model';
import { EmployeeLeaveBalance } from '../models/employee-leave-balance.model';
import {
  ApproveLeaveDto,
  RejectLeaveDto,
  CancelLeaveDto,
  CancelApprovedLeaveDto,
} from '../dto/leave-requests.dto';
import {
  AttendanceRecord,
  AttendanceStatus,
} from '../../attendance/models/attendance-record.model';
import { AttendanceGateway } from '../../attendance/gateways/attendance.gateway';
import { AttendanceConflictService } from '../../attendance/services/attendance-conflict.service';
import {
  NotificationsService,
  NotificationType,
} from '../../notifications/services/notifications.service';
import { Employee, EmployeeStatus } from '../models/employee.model';
import {
  LeaveRequestHandoverUser,
  HandoverApprovalStatus,
} from '../models/leave-request-handover-user.model';
import { User } from '../../users/models/user.model';
import { Notification } from '../../notifications/models/notification.model';
import { LeaveCalculationService } from './leave-calculation.service';
import {
  toDateOnlyStr,
  getYearFromDateOnly,
} from '../utils/leave-date.util';

@Injectable()
export class LeaveRequestsWorkflowService {
  constructor(
    @InjectModel(LeaveRequest)
    private readonly leaveRequestModel: typeof LeaveRequest,
    @InjectModel(LeaveApprovalStep)
    private readonly leaveApprovalStepModel: typeof LeaveApprovalStep,
    @InjectModel(LeaveApprovalLog)
    private readonly leaveApprovalLogModel: typeof LeaveApprovalLog,
    @InjectModel(EmployeeLeaveBalance)
    private readonly employeeLeaveBalanceModel: typeof EmployeeLeaveBalance,
    @InjectModel(AttendanceRecord)
    private readonly attendanceRecordModel: typeof AttendanceRecord,
    @InjectModel(Employee)
    private readonly employeeModel: typeof Employee,
    @InjectModel(LeaveRequestHandoverUser)
    private readonly leaveRequestHandoverUserModel: typeof LeaveRequestHandoverUser,
    @InjectModel(User)
    private readonly userModel: typeof User,
    @InjectModel(Notification)
    private readonly notificationModel: typeof Notification,
    private readonly attendanceGateway: AttendanceGateway,
    private readonly conflictService: AttendanceConflictService,
    private readonly notificationsService: NotificationsService,
    private readonly leaveCalculationService: LeaveCalculationService,
  ) {}

  private async resolveActorDisplayName(actor?: any): Promise<string> {
    if (actor?.userId) {
      const emp = await this.employeeModel.findOne({
        where: { userId: actor.userId },
        attributes: ['firstName', 'lastName'],
      });
      if (emp) {
        const full = `${emp.firstName || ''} ${emp.lastName || ''}`.trim();
        if (full) return full;
      }
      const user = await this.userModel.findByPk(actor.userId, {
        attributes: ['name', 'email'],
      });
      if (user?.name) return user.name;
      if (user?.email) return user.email;
    }
    return actor?.name || 'Employee';
  }

  private async handleHandoverOnLeaveCancelledOrRejected(
    leaveRequest: LeaveRequest,
    status: 'rejected' | 'cancelled',
    excludeUserId?: number | null,
  ) {
    try {
      await this.notificationModel.destroy({
        where: {
          referenceType: {
            [Op.in]: [
              'leave_handover',
              'leave_handover_request',
              'leave_handover_reminder',
            ],
          },
          referenceId: leaveRequest.id,
        },
      });

      const handoverRecords = await this.leaveRequestHandoverUserModel.findAll({
        where: { leaveRequestId: leaveRequest.id },
        attributes: ['userId'],
      });
      const recipientIds = handoverRecords
        .map((h) => h.userId)
        .filter((uid) => Boolean(uid) && uid !== excludeUserId);

      if (recipientIds.length > 0) {
        const emp = await this.employeeModel.findByPk(leaveRequest.employeeId);
        const empName = emp
          ? `${emp.firstName} ${emp.lastName}`.trim()
          : 'Employee';
        const fromDateStr = toDateOnlyStr(leaveRequest.fromDate);
        const toDateStr = toDateOnlyStr(leaveRequest.toDate);

        await this.notificationsService.createNotification({
          recipients: recipientIds,
          type: NotificationType.HR,
          referenceType: `leave_handover_${status}`,
          referenceId: leaveRequest.id,
          title: '🤝 Work Handover Update',
          payload: {
            message: `Work handover update: The leave request for ${empName} (${fromDateStr} to ${toDateStr}) has been ${status}. Your handover coverage is no longer required.`,
            url: `/my-leaves?tab=HANDOVER&requestId=${leaveRequest.id}`,
            entityType: 'LEAVE_REQUEST',
          },
          category: 'LEAVE',
          companyId: leaveRequest.companyId,
          skipAdminCopy: true,
        });
      }
    } catch (err) {
      console.error(
        `[LeaveRequestsWorkflowService] Failed to update handover on leave ${status}:`,
        err,
      );
    }
  }

  private normalizePersonName(name?: string | null): string {
    return (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  private async verifyActingHandoverEmployee(
    companyId: number,
    actor: any,
    dto: {
      employeeId?: number;
      employeeCode?: string;
      employeeName?: string;
    },
    handoverRows: LeaveRequestHandoverUser[],
    transaction: any,
  ): Promise<{ myRow: LeaveRequestHandoverUser; actorDisplayName: string }> {
    const actorUserId = actor?.userId;
    const actorEmployeeId = actor?.employeeId;

    const empWhere: any = {
      companyId,
      userId: actorUserId,
      status: {
        [Op.notIn]: [
          EmployeeStatus.DRAFT,
          EmployeeStatus.ONBOARDING,
          EmployeeStatus.TERMINATED,
          EmployeeStatus.RESIGNED,
        ],
      },
    };
    if (actorEmployeeId) {
      empWhere.id = actorEmployeeId;
    }

    const actorEmployee = await this.employeeModel.findOne({
      where: empWhere,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'isActive', 'status'],
          required: false,
        },
      ],
      transaction,
    });

    if (!actorEmployee) {
      throw new ForbiddenException(
        'Active employee profile in this company is required for work handover action',
      );
    }

    if (
      actorEmployee.user &&
      (actorEmployee.user.isActive === false ||
        ['inactive', 'suspended'].includes(
          (actorEmployee.user.status || '').toLowerCase(),
        ))
    ) {
      throw new ForbiddenException(
        'Your user account is inactive for work handover approval',
      );
    }

    if (
      dto?.employeeId !== undefined &&
      dto?.employeeId !== null &&
      Number(dto.employeeId) !== actorEmployee.id
    ) {
      throw new BadRequestException(
        'Work handover Employee ID does not match the acting employee',
      );
    }

    if (
      dto?.employeeCode &&
      dto.employeeCode.trim().toLowerCase() !==
        (actorEmployee.employeeCode || '').trim().toLowerCase()
    ) {
      throw new BadRequestException(
        'Work handover Employee Code does not match the acting employee',
      );
    }

    if (dto?.employeeName) {
      const target = this.normalizePersonName(dto.employeeName);
      const candidates = new Set<string>();
      const fl = this.normalizePersonName(
        `${actorEmployee.firstName || ''} ${actorEmployee.lastName || ''}`,
      );
      if (fl) candidates.add(fl);
      if (actorEmployee.middleName) {
        const fml = this.normalizePersonName(
          `${actorEmployee.firstName || ''} ${actorEmployee.middleName || ''} ${actorEmployee.lastName || ''}`,
        );
        if (fml) candidates.add(fml);
      }
      if (!candidates.has(target)) {
        throw new BadRequestException(
          'Work handover Employee ID and Employee Name do not match the same employee',
        );
      }
    }

    const myRow = handoverRows.find((row) =>
      row.employeeId
        ? row.employeeId === actorEmployee.id && row.userId === actorUserId
        : row.userId === actorUserId,
    );

    if (!myRow) {
      throw new ForbiddenException(
        'You are not assigned as a work handover employee for this leave request',
      );
    }

    const fullName = `${actorEmployee.firstName || ''} ${actorEmployee.lastName || ''}`
      .replace(/\s+/g, ' ')
      .trim();
    const actorDisplayName = actorEmployee.employeeCode
      ? `${fullName} (${actorEmployee.employeeCode})`
      : fullName || (await this.resolveActorDisplayName(actor));

    return { myRow, actorDisplayName };
  }

  async handoverApprove(
    requestId: number,
    companyId: number,
    actor: any,
    dto: {
      remarks?: string;
      employeeId?: number;
      employeeCode?: string;
      employeeName?: string;
    },
    getHrRecipients: (
      companyId: number,
      managerId?: number,
    ) => Promise<number[]>,
    getFallbackEmployeeIdForAdmin: (companyId: number) => Promise<number | null>,
  ): Promise<{ message: string; status: string; forwardedToHr: boolean }> {
    const actorUserId = actor?.userId;
    const actorEmployeeId = actor?.employeeId;
    if (!actorUserId) {
      throw new ForbiddenException('User context is required');
    }

    const t = await this.leaveRequestModel.sequelize.transaction();
    let forwardedToHr = false;
    let remainingCount = 0;
    let applicantEmp: Employee | null = null;
    let leaveRequest: LeaveRequest | null = null;
    let actorName = 'Colleague';

    try {
      leaveRequest = await this.leaveRequestModel.findOne({
        where: { id: requestId, companyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!leaveRequest) throw new NotFoundException('Leave request not found');

      if (leaveRequest.status !== LeaveRequestStatus.PENDING_HANDOVER) {
        throw new BadRequestException(
          `Cannot approve work handover when leave status is ${leaveRequest.status}`,
        );
      }

      const handoverRows = await this.leaveRequestHandoverUserModel.findAll({
        where: { leaveRequestId: requestId },
        order: [['id', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const { myRow, actorDisplayName } =
        await this.verifyActingHandoverEmployee(
          companyId,
          actor,
          dto,
          handoverRows,
          t,
        );

      if (myRow.status === HandoverApprovalStatus.APPROVED) {
        throw new BadRequestException(
          'You have already approved this work handover request',
        );
      }
      if (myRow.status === HandoverApprovalStatus.REJECTED) {
        throw new BadRequestException(
          'This work handover request has already been rejected',
        );
      }

      actorName = actorDisplayName;
      const now = new Date();
      const cleanRemarks = dto?.remarks?.trim() || null;

      await myRow.update(
        {
          status: HandoverApprovalStatus.APPROVED,
          approvedAt: now,
          remarks: cleanRemarks,
        },
        { transaction: t },
      );

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.HANDOVER_APPROVED,
          performedBy: actorUserId,
          remarks: cleanRemarks
            ? `${actorName} Approved (${cleanRemarks})`
            : `${actorName} Approved`,
        },
        { transaction: t },
      );

      const pendingOthers = handoverRows.filter(
        (r) =>
          r.id !== myRow.id && r.status !== HandoverApprovalStatus.APPROVED,
      );
      remainingCount = pendingOthers.length;

      applicantEmp = await this.employeeModel.findByPk(leaveRequest.employeeId, {
        transaction: t,
      });

      if (remainingCount === 0) {
        forwardedToHr = true;
        await leaveRequest.update(
          { status: LeaveRequestStatus.PENDING_HR_APPROVAL },
          { transaction: t },
        );

        const existingStep = await this.leaveApprovalStepModel.findOne({
          where: {
            leaveRequestId: leaveRequest.id,
            level: leaveRequest.currentApprovalLevel,
          },
          transaction: t,
        });

        if (!existingStep) {
          let approverId = applicantEmp?.managerId || null;
          if (!approverId) {
            approverId = await getFallbackEmployeeIdForAdmin(companyId);
          }
          if (approverId) {
            await this.leaveApprovalStepModel.create(
              {
                leaveRequestId: leaveRequest.id,
                approverId,
                level: 1,
                status: ApprovalStepStatus.PENDING,
              },
              { transaction: t },
            );
          }
        }

        await this.leaveApprovalLogModel.create(
          {
            leaveRequestId: leaveRequest.id,
            action: LeaveAction.FORWARDED_TO_HR,
            performedBy: actorUserId,
            remarks: 'Forwarded to HR',
          },
          { transaction: t },
        );
      }

      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }

    // Post-commit notifications
    const fromDateStr = toDateOnlyStr(leaveRequest.fromDate);
    const toDateStr = toDateOnlyStr(leaveRequest.toDate);

    if (applicantEmp?.userId) {
      try {
        await this.notificationsService.createNotification({
          recipients: [applicantEmp.userId],
          type: NotificationType.HR,
          referenceType: 'leave_handover_approved',
          referenceId: leaveRequest.id,
          title: forwardedToHr
            ? '✅ All Work Handovers Approved'
            : '✅ Work Handover Approved',
          payload: {
            message: forwardedToHr
              ? `${actorName} approved your work handover (${fromDateStr} to ${toDateStr}). All handover approvals are complete and your request has been forwarded to HR.`
              : `${actorName} approved your work handover (${fromDateStr} to ${toDateStr}). Waiting for ${remainingCount} remaining handover approval(s).`,
            url: `/my-leaves?requestId=${leaveRequest.id}`,
            entityType: 'LEAVE_REQUEST',
          },
          category: 'LEAVE',
          companyId,
          skipAdminCopy: true,
        });
      } catch (notifErr) {
        console.error(
          '[LeaveRequestsWorkflowService] Failed to notify applicant on handover approval:',
          notifErr,
        );
      }
    }

    if (forwardedToHr) {
      try {
        const recipients = await getHrRecipients(
          companyId,
          applicantEmp?.managerId,
        );
        const applicantFullName = applicantEmp
          ? `${applicantEmp.firstName} ${applicantEmp.lastName}`.trim()
          : 'Employee';
        await this.notificationsService.createNotification({
          recipients,
          type: NotificationType.HR,
          referenceType: 'leave_applied',
          referenceId: leaveRequest.id,
          title: '📄 Leave Request Ready for HR Approval',
          payload: {
            message: `Leave request by ${applicantFullName} (${fromDateStr} to ${toDateStr}) has completed all work handover approvals and is awaiting HR approval.`,
            url: `/leave-approvals?requestId=${leaveRequest.id}`,
            entityType: 'LEAVE_REQUEST',
          },
          category: 'LEAVE',
          companyId,
        });
      } catch (hrNotifErr) {
        console.error(
          '[LeaveRequestsWorkflowService] Failed to notify HR after handover completion:',
          hrNotifErr,
        );
      }
    }

    return {
      message: forwardedToHr
        ? 'Work handover approved. All handover approvals completed and forwarded to HR.'
        : 'Work handover approved. Waiting for remaining handover employee(s).',
      status: forwardedToHr
        ? LeaveRequestStatus.PENDING_HR_APPROVAL
        : LeaveRequestStatus.PENDING_HANDOVER,
      forwardedToHr,
    };
  }

  async handoverReject(
    requestId: number,
    companyId: number,
    actor: any,
    dto: {
      reason: string;
      employeeId?: number;
      employeeCode?: string;
      employeeName?: string;
    },
  ): Promise<{ message: string }> {
    const actorUserId = actor?.userId;
    const actorEmployeeId = actor?.employeeId;
    if (!actorUserId) {
      throw new ForbiddenException('User context is required');
    }

    const reason = dto?.reason?.trim();
    if (!reason) {
      throw new BadRequestException('Rejection reason is mandatory');
    }

    const t = await this.leaveRequestModel.sequelize.transaction();
    let leaveRequest: LeaveRequest | null = null;
    let applicantEmp: Employee | null = null;
    let actorName = 'Colleague';

    try {
      leaveRequest = await this.leaveRequestModel.findOne({
        where: { id: requestId, companyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!leaveRequest) throw new NotFoundException('Leave request not found');

      if (leaveRequest.status !== LeaveRequestStatus.PENDING_HANDOVER) {
        throw new BadRequestException(
          `Cannot reject work handover when leave status is ${leaveRequest.status}`,
        );
      }

      const handoverRows = await this.leaveRequestHandoverUserModel.findAll({
        where: { leaveRequestId: requestId },
        order: [['id', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const { myRow, actorDisplayName } =
        await this.verifyActingHandoverEmployee(
          companyId,
          actor,
          dto,
          handoverRows,
          t,
        );

      if (myRow.status !== HandoverApprovalStatus.PENDING) {
        throw new BadRequestException(
          `Work handover has already been ${myRow.status.toLowerCase()}`,
        );
      }

      actorName = actorDisplayName;
      const now = new Date();

      await myRow.update(
        {
          status: HandoverApprovalStatus.REJECTED,
          rejectedAt: now,
          rejectionReason: reason,
          remarks: reason,
        },
        { transaction: t },
      );

      await leaveRequest.update(
        {
          status: LeaveRequestStatus.REJECTED,
          rejectedReason: `Rejected by Work Handover (${actorName}): ${reason}`,
        },
        { transaction: t },
      );

      const year = getYearFromDateOnly(leaveRequest.fromDate);
      const balance = await this.employeeLeaveBalanceModel.findOne({
        where: {
          employeeId: leaveRequest.employeeId,
          leaveTypeId: leaveRequest.leaveTypeId,
          year,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (balance) {
        const totalDays = Number(leaveRequest.totalDays);
        await balance.update(
          {
            pendingDays: Math.max(0, Number(balance.pendingDays) - totalDays),
            remainingDays: Number(balance.remainingDays) + totalDays,
          },
          { transaction: t },
        );
      }

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.HANDOVER_REJECTED,
          performedBy: actorUserId,
          remarks: `${actorName} Rejected: ${reason}`,
        },
        { transaction: t },
      );

      applicantEmp = await this.employeeModel.findByPk(leaveRequest.employeeId, {
        transaction: t,
      });

      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }

    await this.handleHandoverOnLeaveCancelledOrRejected(
      leaveRequest,
      'rejected',
      actorUserId,
    );

    if (applicantEmp?.userId) {
      try {
        await this.notificationsService.createNotification({
          recipients: [applicantEmp.userId],
          type: NotificationType.HR,
          referenceType: 'leave_rejected',
          referenceId: leaveRequest.id,
          title: '❌ Leave Rejected by Work Handover',
          payload: {
            message: `Your leave request (${toDateOnlyStr(leaveRequest.fromDate)} to ${toDateOnlyStr(leaveRequest.toDate)}) was rejected by ${actorName}. Reason: ${reason}`,
            url: `/my-leaves?requestId=${leaveRequest.id}`,
            entityType: 'LEAVE_REQUEST',
          },
          category: 'LEAVE',
          companyId,
          skipAdminCopy: true,
        });
      } catch (notifErr) {
        console.error(
          '[LeaveRequestsWorkflowService] Failed to notify applicant on handover rejection:',
          notifErr,
        );
      }
    }

    return { message: 'Work handover rejected and leave request marked as rejected' };
  }

  async approveLeave(
    requestId: number,
    companyId: number,
    approverId: number,
    dto: ApproveLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    const t = await this.leaveRequestModel.sequelize.transaction();
    let affectedRecords: AttendanceRecord[] = [];
    try {
      const leaveRequest = await this.leaveRequestModel.findOne({
        where: { id: requestId, companyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!leaveRequest) throw new NotFoundException('Leave request not found');

      if (
        leaveRequest.employeeId === approverId &&
        actor?.type !== 'super_admin'
      ) {
        throw new ForbiddenException(
          'You cannot approve your own leave request',
        );
      }

      if (leaveRequest.status === LeaveRequestStatus.PENDING_HANDOVER) {
        throw new BadRequestException(
          'Cannot approve leave request while work handover approvals are pending.',
        );
      }

      if (
        leaveRequest.status !== LeaveRequestStatus.PENDING_HR_APPROVAL &&
        leaveRequest.status !== LeaveRequestStatus.PENDING
      ) {
        throw new BadRequestException(
          `Cannot approve a leave request that is ${leaveRequest.status}`,
        );
      }

      if (leaveRequest.status === LeaveRequestStatus.PENDING_HR_APPROVAL) {
        const incompleteHandovers =
          await this.leaveRequestHandoverUserModel.count({
            where: {
              leaveRequestId: requestId,
              status: { [Op.ne]: HandoverApprovalStatus.APPROVED },
            },
            transaction: t,
          });
        if (incompleteHandovers > 0) {
          throw new BadRequestException(
            'All selected work handover employees must approve before HR approval.',
          );
        }
      }

      let step = await this.leaveApprovalStepModel.findOne({
        where: {
          leaveRequestId: requestId,
          level: leaveRequest.currentApprovalLevel,
          status: ApprovalStepStatus.PENDING,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const hasApprovePerm =
        actor?.hasApprovePermission ||
        (Array.isArray(actor?.permissions) &&
          (actor.permissions.includes('leave:approve') ||
            actor.permissions.includes('leave:approve_leave'))) ||
        actor?.type === 'super_admin' ||
        actor?.type === 'client_admin';

      if (!step) {
        if (
          leaveRequest.status === LeaveRequestStatus.PENDING_HR_APPROVAL &&
          hasApprovePerm
        ) {
          step = await this.leaveApprovalStepModel.create(
            {
              leaveRequestId: requestId,
              approverId,
              level: leaveRequest.currentApprovalLevel,
              status: ApprovalStepStatus.PENDING,
            },
            { transaction: t },
          );
        } else {
          throw new BadRequestException('No pending approval step found');
        }
      }

      if (step.approverId !== approverId && !hasApprovePerm) {
        throw new ForbiddenException(
          'You are not the designated approver for this step',
        );
      }

      const year = getYearFromDateOnly(leaveRequest.fromDate);
      const balance = await this.employeeLeaveBalanceModel.findOne({
        where: {
          employeeId: leaveRequest.employeeId,
          leaveTypeId: leaveRequest.leaveTypeId,
          year,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      // ─── Revalidate Leave Days at Approval Time ─────────────────────────
      const oldTotalDays = Number(leaveRequest.totalDays);
      const recalculatedDays =
        await this.leaveCalculationService.calculateActualLeaveDays({
          fromDate: toDateOnlyStr(leaveRequest.fromDate),
          toDate: toDateOnlyStr(leaveRequest.toDate),
          companyId,
          employeeId: leaveRequest.employeeId,
          isHalfDay: leaveRequest.isHalfDay,
        });

      const diff = recalculatedDays - oldTotalDays;
      if (diff !== 0) {
        await leaveRequest.update(
          { totalDays: recalculatedDays },
          { transaction: t },
        );

        if (balance) {
          const newPending = Number(balance.pendingDays) + diff;
          const newRemaining = Number(balance.remainingDays) - diff;

          if (newPending < 0 || newRemaining < 0) {
            throw new BadRequestException(
              `Leave approval recalculation error: invalid resulting balance (pending: ${newPending}, remaining: ${newRemaining}).`,
            );
          }

          await balance.update(
            {
              pendingDays: newPending,
              remainingDays: newRemaining,
            },
            { transaction: t },
          );
        }

        await this.leaveApprovalLogModel.create(
          {
            leaveRequestId: leaveRequest.id,
            action: LeaveAction.RECALCULATED,
            performedBy: actor?.userId || null,
            remarks: `Auto-recalculated at approval: ${oldTotalDays} → ${recalculatedDays} days (diff: ${diff > 0 ? '+' : ''}${diff})`,
          },
          { transaction: t },
        );
      }

      await step.update(
        {
          status: ApprovalStepStatus.APPROVED,
          remarks: dto.remarks || null,
          approvedAt: new Date(),
        },
        { transaction: t },
      );

      if (
        leaveRequest.currentApprovalLevel >= leaveRequest.finalApprovalLevel
      ) {
        await leaveRequest.update(
          { status: LeaveRequestStatus.APPROVED },
          { transaction: t },
        );

        // Sync attendance records to ON_LEAVE or HALF_DAY immediately
        const fromDateStr = toDateOnlyStr(leaveRequest.fromDate);
        const toDateStr = toDateOnlyStr(leaveRequest.toDate);
        affectedRecords = await this.attendanceRecordModel.findAll({
          where: {
            employeeId: leaveRequest.employeeId,
            companyId,
            date: { [Op.between]: [fromDateStr, toDateStr] },
          },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        for (const record of affectedRecords) {
          if (record.isPayrollLocked) {
            throw new ForbiddenException(
              `Cannot approve leave because attendance for ${record.date} is already finalized/payroll locked.`,
            );
          }
          if (record.checkInTime) {
            // Employee checked in! This is a conflict!
            await record.update({ isConflict: true }, { transaction: t });
            await this.conflictService.checkAndCreateLeaveConflict(
              leaveRequest.employeeId,
              companyId,
              toDateOnlyStr(record.date),
              record.id,
              t,
            );
          } else {
            if (!leaveRequest.isHalfDay) {
              await record.update(
                { attendanceStatus: AttendanceStatus.ON_LEAVE },
                { transaction: t },
              );
            } else if (record.attendanceStatus === AttendanceStatus.ABSENT) {
              await record.update(
                { attendanceStatus: AttendanceStatus.HALF_DAY },
                { transaction: t },
              );
            }
          }
        }

        // Convert pending to used
        if (balance) {
          await balance.update(
            {
              pendingDays:
                Number(balance.pendingDays) - Number(leaveRequest.totalDays),
              usedDays:
                Number(balance.usedDays) + Number(leaveRequest.totalDays),
            },
            { transaction: t },
          );
        }
      } else {
        await leaveRequest.update(
          { currentApprovalLevel: leaveRequest.currentApprovalLevel + 1 },
          { transaction: t },
        );
      }

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.APPROVED,
          performedBy: actor?.userId || null,
          remarks:
            dto.remarks ||
            ((leaveRequest.status as LeaveRequestStatus) ===
            LeaveRequestStatus.APPROVED
              ? 'HR Approved — Leave Completed'
              : `Approved at level ${step.level}`),
        },
        { transaction: t },
      );

      await t.commit();

      // Trigger notification to employee on final approval
      if ((leaveRequest.status as any) === LeaveRequestStatus.APPROVED) {
        try {
          const emp = await this.employeeModel.findByPk(
            leaveRequest.employeeId,
          );
          if (emp && emp.userId) {
            await this.notificationsService.createNotification({
              recipients: [emp.userId],
              type: NotificationType.HR,
              referenceType: 'leave_approved',
              referenceId: leaveRequest.id,
              title: '✅ Leave Approved',
              payload: {
                message: `Your leave request from ${toDateOnlyStr(leaveRequest.fromDate)} to ${toDateOnlyStr(leaveRequest.toDate)} has been approved by HR.`,
                url: `/my-leaves?requestId=${leaveRequest.id}`,
                entityType: 'LEAVE_REQUEST',
              },
              category: 'LEAVE',
              companyId,
              skipAdminCopy: true,
            });
          }
        } catch (notifErr) {
          console.error(
            '[LeaveRequestsWorkflowService] Failed to send leave approval notification:',
            notifErr,
          );
        }
      }

      // Emit updates
      if (affectedRecords && affectedRecords.length > 0) {
        for (const record of affectedRecords) {
          try {
            this.attendanceGateway.emitAttendanceUpdate(
              'leave_approved',
              record,
            );
          } catch (err) {
            console.error('Socket emit error in approveLeave:', err);
          }
        }
      }

      return { message: 'Leave request approved successfully' };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async rejectLeave(
    requestId: number,
    companyId: number,
    approverId: number,
    dto: RejectLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    const t = await this.leaveRequestModel.sequelize.transaction();
    try {
      const leaveRequest = await this.leaveRequestModel.findOne({
        where: { id: requestId, companyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!leaveRequest) throw new NotFoundException('Leave request not found');

      if (
        leaveRequest.employeeId === approverId &&
        actor?.type !== 'super_admin'
      ) {
        throw new ForbiddenException(
          'You cannot reject your own leave request',
        );
      }

      if (leaveRequest.status === LeaveRequestStatus.PENDING_HANDOVER) {
        throw new BadRequestException(
          'Cannot reject leave from HR while work handover approvals are pending.',
        );
      }

      if (
        leaveRequest.status !== LeaveRequestStatus.PENDING_HR_APPROVAL &&
        leaveRequest.status !== LeaveRequestStatus.PENDING
      ) {
        throw new BadRequestException(
          `Cannot reject a leave request that is ${leaveRequest.status}`,
        );
      }

      const rejectReason = dto.reason?.trim();
      if (!rejectReason) {
        throw new BadRequestException('Rejection reason is mandatory');
      }

      let step = await this.leaveApprovalStepModel.findOne({
        where: {
          leaveRequestId: requestId,
          level: leaveRequest.currentApprovalLevel,
          status: ApprovalStepStatus.PENDING,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const hasApprovePerm =
        actor?.hasApprovePermission ||
        (Array.isArray(actor?.permissions) &&
          (actor.permissions.includes('leave:approve') ||
            actor.permissions.includes('leave:approve_leave'))) ||
        actor?.type === 'super_admin' ||
        actor?.type === 'client_admin';

      if (!step) {
        if (
          leaveRequest.status === LeaveRequestStatus.PENDING_HR_APPROVAL &&
          hasApprovePerm
        ) {
          step = await this.leaveApprovalStepModel.create(
            {
              leaveRequestId: requestId,
              approverId,
              level: leaveRequest.currentApprovalLevel,
              status: ApprovalStepStatus.PENDING,
            },
            { transaction: t },
          );
        } else {
          throw new BadRequestException('No pending approval step found');
        }
      }

      if (step.approverId !== approverId && !hasApprovePerm) {
        throw new ForbiddenException(
          'You are not the designated approver for this step',
        );
      }

      const year = getYearFromDateOnly(leaveRequest.fromDate);
      const balance = await this.employeeLeaveBalanceModel.findOne({
        where: {
          employeeId: leaveRequest.employeeId,
          leaveTypeId: leaveRequest.leaveTypeId,
          year,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      await step.update(
        {
          status: ApprovalStepStatus.REJECTED,
          remarks: dto.reason,
          approvedAt: new Date(),
        },
        { transaction: t },
      );

      await leaveRequest.update(
        {
          status: LeaveRequestStatus.REJECTED,
          rejectedReason: dto.reason,
        },
        { transaction: t },
      );

      // Revert pending days
      if (balance) {
        await balance.update(
          {
            pendingDays:
              Number(balance.pendingDays) - Number(leaveRequest.totalDays),
            remainingDays:
              Number(balance.remainingDays) + Number(leaveRequest.totalDays),
          },
          { transaction: t },
        );
      }

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.REJECTED,
          performedBy: actor?.userId || null,
          remarks: dto.reason,
        },
        { transaction: t },
      );

      await t.commit();

      await this.handleHandoverOnLeaveCancelledOrRejected(
        leaveRequest,
        'rejected',
      );

      // Trigger notification to employee on rejection
      try {
        const emp = await this.employeeModel.findByPk(leaveRequest.employeeId);
        if (emp && emp.userId) {
          await this.notificationsService.createNotification({
            recipients: [emp.userId],
            type: NotificationType.HR,
            referenceType: 'leave_rejected',
            referenceId: leaveRequest.id,
            title: '❌ Leave Rejected',
            payload: {
              message: `Your leave request from ${toDateOnlyStr(leaveRequest.fromDate)} to ${toDateOnlyStr(leaveRequest.toDate)} has been rejected. Reason: ${dto.reason || 'None'}`,
              url: `/my-leaves?requestId=${leaveRequest.id}`,
              entityType: 'LEAVE_REQUEST',
            },
            category: 'LEAVE',
            companyId,
            skipAdminCopy: true,
          });
        }
      } catch (notifErr) {
        console.error(
          '[LeaveRequestsWorkflowService] Failed to send leave rejection notification:',
          notifErr,
        );
      }

      return { message: 'Leave request rejected successfully' };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async cancelApprovedLeave(
    requestId: number,
    companyId: number,
    dto: CancelApprovedLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    const hasApprovePerm =
      actor?.hasApprovePermission ||
      (Array.isArray(actor?.permissions) &&
        (actor.permissions.includes('leave:approve') ||
          actor.permissions.includes('leave:approve_leave'))) ||
      actor?.type === 'super_admin' ||
      actor?.type === 'client_admin';

    if (!hasApprovePerm) {
      throw new ForbiddenException(
        'You do not have permission to cancel an approved leave',
      );
    }

    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException('Cancellation reason is mandatory');
    }

    const t = await this.leaveRequestModel.sequelize.transaction();
    let affectedRecords: AttendanceRecord[] = [];
    try {
      const leaveRequest = await this.leaveRequestModel.findOne({
        where: { id: requestId, companyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!leaveRequest) throw new NotFoundException('Leave request not found');

      if (leaveRequest.status !== LeaveRequestStatus.APPROVED) {
        throw new BadRequestException(
          `Cannot cancel leave with status ${leaveRequest.status}. Only APPROVED leaves can be cancelled using this action.`,
        );
      }

      const year = getYearFromDateOnly(leaveRequest.fromDate);
      const balance = await this.employeeLeaveBalanceModel.findOne({
        where: {
          employeeId: leaveRequest.employeeId,
          leaveTypeId: leaveRequest.leaveTypeId,
          year,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const oldStatus = leaveRequest.status;
      const now = new Date();

      await leaveRequest.update(
        {
          status: LeaveRequestStatus.CANCELLED_AFTER_APPROVAL,
          cancelledAfterApproval: true,
          cancelledById: actor?.userId || null,
          cancelledAt: now,
          cancellationReason: dto.reason.trim(),
          previousStatus: oldStatus,
        },
        { transaction: t },
      );

      // Rollback attendance records that were set to ON_LEAVE during approval
      const fromDateStr = toDateOnlyStr(leaveRequest.fromDate);
      const toDateStr = toDateOnlyStr(leaveRequest.toDate);
      affectedRecords = await this.attendanceRecordModel.findAll({
        where: {
          employeeId: leaveRequest.employeeId,
          companyId,
          date: { [Op.between]: [fromDateStr, toDateStr] },
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      for (const record of affectedRecords) {
        if (record.isPayrollLocked) {
          throw new ForbiddenException(
            `Cannot cancel leave: attendance for ${record.date} is already payroll-locked.`,
          );
        }

        if (!record.checkInTime) {
          await record.destroy({ transaction: t });
        } else {
          await record.update({ attendanceStatus: null }, { transaction: t });
        }
      }

      if (balance) {
        await balance.update(
          {
            usedDays: Number(balance.usedDays) - Number(leaveRequest.totalDays),
            remainingDays:
              Number(balance.remainingDays) + Number(leaveRequest.totalDays),
          },
          { transaction: t },
        );
      }

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.CANCELLED_AFTER_APPROVAL,
          performedBy: actor?.userId || null,
          remarks: dto.reason.trim(),
        },
        { transaction: t },
      );

      await t.commit();

      await this.handleHandoverOnLeaveCancelledOrRejected(
        leaveRequest,
        'cancelled',
      );

      try {
        const emp = await this.employeeModel.findByPk(leaveRequest.employeeId);
        if (emp) {
          const recipients = new Set<number>();
          if (emp.userId) recipients.add(emp.userId);
          if (emp.managerId) {
            const manager = await this.employeeModel.findByPk(emp.managerId);
            if (manager && manager.userId) {
              recipients.add(manager.userId);
            }
          }

          await this.notificationsService.createNotification({
            recipients: Array.from(recipients).filter(Boolean),
            type: NotificationType.HR,
            referenceType: 'leave_cancelled_after_approval',
            referenceId: leaveRequest.id,
            title: '⚠️ Approved Leave Cancelled',
            payload: {
              message: `Leave request for ${emp.firstName} ${emp.lastName} from ${toDateOnlyStr(leaveRequest.fromDate)} to ${toDateOnlyStr(leaveRequest.toDate)} has been cancelled after approval. Reason: ${dto.reason.trim()}`,
              url: '/attendance/leave-approvals',
            },
            category: 'LEAVE',
          });
        }
      } catch (notifErr) {
        console.error(
          '[LeaveRequestsWorkflowService] Failed to send cancel approved leave notification:',
          notifErr,
        );
      }

      // Dispatch real-time socket event for manager approvals and employee views
      this.attendanceGateway.server.emit('leave:cancelled_after_approval', {
        leaveRequestId: leaveRequest.id,
        cancelledAt: now,
        cancelledByName: actor?.name || 'HR Manager',
        cancellationReason: dto.reason.trim(),
      });

      if (affectedRecords && affectedRecords.length > 0) {
        for (const record of affectedRecords) {
          try {
            this.attendanceGateway.emitAttendanceUpdate(
              'leave_cancelled',
              record,
            );
          } catch (err) {
            console.error('Socket emit error in cancelApprovedLeave:', err);
          }
        }
      }

      return { message: 'Approved leave request cancelled successfully' };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async cancelLeave(
    requestId: number,
    companyId: number,
    employeeId: number,
    dto: CancelLeaveDto,
    actor?: any,
  ): Promise<{ message: string }> {
    const t = await this.leaveRequestModel.sequelize.transaction();
    const affectedRecords: AttendanceRecord[] = [];
    try {
      const leaveRequest = await this.leaveRequestModel.findOne({
        where: { id: requestId, companyId, employeeId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!leaveRequest) throw new NotFoundException('Leave request not found');

      if (
        leaveRequest.status === LeaveRequestStatus.REJECTED ||
        leaveRequest.status === LeaveRequestStatus.CANCELLED ||
        leaveRequest.status === LeaveRequestStatus.CANCELLED_AFTER_APPROVAL
      ) {
        throw new BadRequestException(
          `Leave request is already ${leaveRequest.status}`,
        );
      }

      if (leaveRequest.status === LeaveRequestStatus.APPROVED) {
        const hasApprovePerm =
          actor?.hasApprovePermission ||
          (Array.isArray(actor?.permissions) &&
            (actor.permissions.includes('leave:approve') ||
              actor.permissions.includes('leave:approve_leave'))) ||
          actor?.type === 'super_admin' ||
          actor?.type === 'client_admin';

        if (!hasApprovePerm) {
          await t.rollback();
          throw new ForbiddenException(
            'Only users with leave approve permission can cancel an approved leave',
          );
        }
        await t.rollback();
        if (!dto.reason || !dto.reason.trim()) {
          throw new BadRequestException('Cancellation reason is mandatory');
        }
        return this.cancelApprovedLeave(
          requestId,
          companyId,
          { reason: dto.reason.trim() },
          actor,
        );
      }

      const year = getYearFromDateOnly(leaveRequest.fromDate);
      const balance = await this.employeeLeaveBalanceModel.findOne({
        where: {
          employeeId: leaveRequest.employeeId,
          leaveTypeId: leaveRequest.leaveTypeId,
          year,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const oldStatus = leaveRequest.status;
      await leaveRequest.update(
        {
          status: LeaveRequestStatus.CANCELLED,
        },
        { transaction: t },
      );

      if (balance) {
        await balance.update(
          {
            pendingDays:
              Number(balance.pendingDays) - Number(leaveRequest.totalDays),
            remainingDays:
              Number(balance.remainingDays) + Number(leaveRequest.totalDays),
          },
          { transaction: t },
        );
      }

      await this.leaveApprovalLogModel.create(
        {
          leaveRequestId: leaveRequest.id,
          action: LeaveAction.CANCELLED,
          performedBy: actor?.userId || null,
          remarks: dto.reason || 'Cancelled by employee',
        },
        { transaction: t },
      );

      await t.commit();

      await this.handleHandoverOnLeaveCancelledOrRejected(
        leaveRequest,
        'cancelled',
      );

      // Only notify HR/Managers if the leave had already reached HR approval stage
      if (oldStatus !== LeaveRequestStatus.PENDING_HANDOVER) {
        // Trigger notification on cancellation
        try {
          const emp = await this.employeeModel.findByPk(leaveRequest.employeeId);
          if (emp) {
            const recipients = new Set<number>();
            if (emp.userId) recipients.add(emp.userId);

          // Add manager
          if (emp.managerId) {
            const manager = await this.employeeModel.findByPk(emp.managerId);
            if (manager && manager.userId) {
              recipients.add(manager.userId);
            }
          }

          // Add users holding leave:approve permission (HR & Admins)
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
                  await this.employeeModel.sequelize.models.UserCompany.findAll(
                    {
                      where: {
                        companyId,
                        roleId: roleIds,
                        status: 'Active',
                      },
                      attributes: ['userId'],
                    },
                  );
                companyMemberships.forEach((m: any) =>
                  recipients.add(m.userId),
                );

                const globalUserRoles =
                  await this.employeeModel.sequelize.models.UserRole.findAll({
                    where: { roleId: roleIds },
                    attributes: ['userId'],
                  });

                const globalUserIds = globalUserRoles.map(
                  (ur: any) => ur.userId,
                );
                if (globalUserIds.length > 0) {
                  const companyProfile =
                    await this.employeeModel.sequelize.models.Company.findByPk(
                      emp.companyId,
                    );
                  const clientId = companyProfile
                    ? (companyProfile as any).clientId
                    : null;
                  if (clientId) {
                    const activeClientAdmins =
                      await this.employeeModel.sequelize.models.User.findAll({
                        where: {
                          id: globalUserIds,
                          clientId,
                          isActive: true,
                        },
                        attributes: ['id'],
                      });
                    activeClientAdmins.forEach((u: any) =>
                      recipients.add(u.id),
                    );
                  }
                }
              }
            }
          } catch (permErr) {
            console.error(
              '[LeaveRequestsWorkflowService] Error query leave:approve users for cancel notification:',
              permErr,
            );
          }

          // Always add default super admin
          const superAdmin =
            await this.employeeModel.sequelize.models.User.findOne({
              where: { email: 'admin@agricom.com', isActive: true },
              attributes: ['id'],
            });
          if (superAdmin) {
            recipients.add((superAdmin as any).id);
          }

            await this.notificationsService.createNotification({
              recipients: Array.from(recipients).filter(Boolean),
              type: NotificationType.HR,
              referenceType: 'leave_cancelled',
              referenceId: leaveRequest.id,
              title: '📄 Leave Cancelled',
              payload: {
                message: `Leave request for ${emp.firstName} ${emp.lastName} from ${toDateOnlyStr(leaveRequest.fromDate)} to ${toDateOnlyStr(leaveRequest.toDate)} has been cancelled.`,
                url: `/leave-approvals?requestId=${leaveRequest.id}`,
                entityType: 'LEAVE_REQUEST',
              },
              category: 'LEAVE',
              companyId,
            });
          }
        } catch (notifErr) {
          console.error(
            '[LeaveRequestsWorkflowService] Failed to send leave cancellation notification:',
            notifErr,
          );
        }
      }

      // Dispatch real-time socket event for manager approvals and employee views
      this.attendanceGateway.server.emit('leave:cancelled', {
        leaveRequestId: leaveRequest.id,
        cancelledAt: new Date(),
        cancelledByName: actor?.name || 'Employee',
        cancellationReason: dto.reason || 'Cancelled by employee',
      });

      if (affectedRecords && affectedRecords.length > 0) {
        for (const record of affectedRecords) {
          try {
            this.attendanceGateway.emitAttendanceUpdate(
              'leave_cancelled',
              record,
            );
          } catch (err) {
            console.error('Socket emit error in cancelLeave:', err);
          }
        }
      }

      return { message: 'Leave request cancelled successfully' };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }
}
