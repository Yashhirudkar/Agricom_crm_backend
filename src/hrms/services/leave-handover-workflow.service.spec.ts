import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { LeaveRequestsWorkflowService } from './leave-requests-workflow.service';
import { LeaveHandoverReminderService } from './leave-handover-reminder.service';
import { LeaveRequestStatus } from '../models/leave-request.model';
import { HandoverApprovalStatus } from '../models/leave-request-handover-user.model';
import { LeaveAction } from '../models/leave-approval-log.model';

describe('Work Handover Approval Workflow', () => {
  let workflowService: LeaveRequestsWorkflowService;
  let reminderService: LeaveHandoverReminderService;

  let mockTx: any;
  let mockLeaveRequestModel: any;
  let mockLeaveApprovalStepModel: any;
  let mockLeaveApprovalLogModel: any;
  let mockBalanceModel: any;
  let mockAttendanceRecordModel: any;
  let mockEmployeeModel: any;
  let mockHandoverModel: any;
  let mockUserModel: any;
  let mockNotificationModel: any;
  let mockAttendanceGateway: any;
  let mockConflictService: any;
  let mockNotificationsService: any;
  let mockLeaveCalcService: any;

  beforeEach(() => {
    mockTx = {
      LOCK: { UPDATE: 'UPDATE' },
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    };

    mockLeaveRequestModel = {
      sequelize: { transaction: jest.fn().mockResolvedValue(mockTx) },
      findOne: jest.fn(),
    };
    mockLeaveApprovalStepModel = {
      findOne: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 99 }),
    };
    mockLeaveApprovalLogModel = {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    };
    mockBalanceModel = {
      findOne: jest.fn(),
    };
    mockAttendanceRecordModel = {
      findAll: jest.fn().mockResolvedValue([]),
    };
    mockEmployeeModel = {
      findOne: jest.fn().mockImplementation(({ where }) => {
        if (where?.userId === 20) {
          return Promise.resolve({
            id: 200,
            userId: 20,
            employeeCode: 'EMP-00125',
            firstName: 'Meeta',
            lastName: 'Sharma',
            status: 'CONFIRMED',
          });
        }
        if (where?.userId === 30) {
          return Promise.resolve({
            id: 300,
            userId: 30,
            employeeCode: 'EMP-00148',
            firstName: 'Rahul',
            lastName: 'Verma',
            status: 'CONFIRMED',
          });
        }
        if (where?.userId === 99) {
          return Promise.resolve({
            id: 999,
            userId: 99,
            employeeCode: 'EMP-00999',
            firstName: 'Other',
            lastName: 'User',
            status: 'CONFIRMED',
          });
        }
        return Promise.resolve(null);
      }),
      findByPk: jest.fn(),
    };
    mockHandoverModel = {
      findAll: jest.fn(),
      count: jest.fn(),
    };
    mockUserModel = {
      findByPk: jest.fn().mockResolvedValue({ id: 20, name: 'Meeta' }),
    };
    mockNotificationModel = {
      destroy: jest.fn().mockResolvedValue(0),
    };
    mockAttendanceGateway = {
      emitAttendanceUpdate: jest.fn(),
      server: { emit: jest.fn() },
    };
    mockConflictService = {
      checkAndCreateLeaveConflict: jest.fn(),
    };
    mockNotificationsService = {
      createNotification: jest.fn().mockResolvedValue([]),
    };
    mockLeaveCalcService = {
      calculateActualLeaveDays: jest.fn().mockResolvedValue(2),
    };

    workflowService = new LeaveRequestsWorkflowService(
      mockLeaveRequestModel,
      mockLeaveApprovalStepModel,
      mockLeaveApprovalLogModel,
      mockBalanceModel,
      mockAttendanceRecordModel,
      mockEmployeeModel,
      mockHandoverModel,
      mockUserModel,
      mockNotificationModel,
      mockAttendanceGateway,
      mockConflictService,
      mockNotificationsService,
      mockLeaveCalcService,
    );

    reminderService = new LeaveHandoverReminderService(
      mockHandoverModel,
      mockLeaveApprovalLogModel,
      mockNotificationsService,
    );
  });

  it('keeps status PENDING_HANDOVER and does NOT notify HR when only 1 of 2 handover employees approves', async () => {
    const leaveReq = {
      id: 10,
      companyId: 1,
      employeeId: 100,
      status: LeaveRequestStatus.PENDING_HANDOVER,
      fromDate: '2026-12-20',
      toDate: '2026-12-21',
      currentApprovalLevel: 1,
      update: jest.fn(),
    };
    const rowMeeta = {
      id: 1,
      userId: 20,
      employeeId: 200,
      status: HandoverApprovalStatus.PENDING,
      update: jest.fn(),
    };
    const rowRahul = {
      id: 2,
      userId: 30,
      employeeId: 300,
      status: HandoverApprovalStatus.PENDING,
      update: jest.fn(),
    };

    mockLeaveRequestModel.findOne.mockResolvedValue(leaveReq);
    mockHandoverModel.findAll.mockResolvedValue([rowMeeta, rowRahul]);
    mockEmployeeModel.findByPk.mockResolvedValue({
      id: 100,
      userId: 10,
      firstName: 'Aarav',
      lastName: 'Patel',
      managerId: 500,
    });

    const getHrRecipients = jest.fn().mockResolvedValue([999]);
    const getFallback = jest.fn().mockResolvedValue(500);

    const res = await workflowService.handoverApprove(
      10,
      1,
      { userId: 20, employeeId: 200 },
      {},
      getHrRecipients,
      getFallback,
    );

    expect(res.forwardedToHr).toBe(false);
    expect(res.status).toBe(LeaveRequestStatus.PENDING_HANDOVER);
    expect(rowMeeta.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: HandoverApprovalStatus.APPROVED }),
      expect.anything(),
    );
    expect(leaveReq.update).not.toHaveBeenCalled();
    expect(getHrRecipients).not.toHaveBeenCalled();
    expect(mockNotificationsService.createNotification).toHaveBeenCalledTimes(1);
    expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipients: [10],
        referenceType: 'leave_handover_approved',
        skipAdminCopy: true,
      }),
    );
  });

  it('forwards leave to HR and notifies HR when the LAST handover employee approves', async () => {
    const leaveReq = {
      id: 10,
      companyId: 1,
      employeeId: 100,
      status: LeaveRequestStatus.PENDING_HANDOVER,
      fromDate: '2026-12-20',
      toDate: '2026-12-21',
      currentApprovalLevel: 1,
      update: jest.fn(),
    };
    const rowMeeta = {
      id: 1,
      userId: 20,
      employeeId: 200,
      status: HandoverApprovalStatus.APPROVED,
      update: jest.fn(),
    };
    const rowRahul = {
      id: 2,
      userId: 30,
      employeeId: 300,
      status: HandoverApprovalStatus.PENDING,
      update: jest.fn(),
    };

    mockLeaveRequestModel.findOne.mockResolvedValue(leaveReq);
    mockHandoverModel.findAll.mockResolvedValue([rowMeeta, rowRahul]);
    mockLeaveApprovalStepModel.findOne.mockResolvedValue(null);
    mockEmployeeModel.findByPk.mockResolvedValue({
      id: 100,
      userId: 10,
      firstName: 'Aarav',
      lastName: 'Patel',
      managerId: 500,
    });

    const getHrRecipients = jest.fn().mockResolvedValue([999]);
    const getFallback = jest.fn().mockResolvedValue(500);

    const res = await workflowService.handoverApprove(
      10,
      1,
      { userId: 30, employeeId: 300 },
      {},
      getHrRecipients,
      getFallback,
    );

    expect(res.forwardedToHr).toBe(true);
    expect(res.status).toBe(LeaveRequestStatus.PENDING_HR_APPROVAL);
    expect(leaveReq.update).toHaveBeenCalledWith(
      { status: LeaveRequestStatus.PENDING_HR_APPROVAL },
      expect.anything(),
    );
    expect(mockLeaveApprovalStepModel.create).toHaveBeenCalled();
    expect(mockLeaveApprovalLogModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: LeaveAction.FORWARDED_TO_HR }),
      expect.anything(),
    );
    expect(getHrRecipients).toHaveBeenCalledWith(1, 500);
    expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipients: [999],
        referenceType: 'leave_applied',
      }),
    );
  });

  it('rejects handover immediately without reason check bypass and reverts balance without notifying HR', async () => {
    await expect(
      workflowService.handoverReject(10, 1, { userId: 20 }, { reason: '   ' }),
    ).rejects.toThrow(BadRequestException);

    const leaveReq = {
      id: 10,
      companyId: 1,
      employeeId: 100,
      leaveTypeId: 3,
      totalDays: 2,
      status: LeaveRequestStatus.PENDING_HANDOVER,
      fromDate: '2026-12-20',
      toDate: '2026-12-21',
      update: jest.fn(),
    };
    const rowMeeta = {
      id: 1,
      userId: 20,
      employeeId: 200,
      status: HandoverApprovalStatus.PENDING,
      update: jest.fn(),
    };
    const rowRahul = {
      id: 2,
      userId: 30,
      employeeId: 300,
      status: HandoverApprovalStatus.PENDING,
      update: jest.fn(),
    };
    const balance = {
      pendingDays: 2,
      remainingDays: 8,
      update: jest.fn(),
    };

    mockLeaveRequestModel.findOne.mockResolvedValue(leaveReq);
    mockHandoverModel.findAll
      .mockResolvedValueOnce([rowMeeta, rowRahul])
      .mockResolvedValueOnce([{ userId: 20 }, { userId: 30 }]);
    mockBalanceModel.findOne.mockResolvedValue(balance);
    mockEmployeeModel.findByPk.mockResolvedValue({
      id: 100,
      userId: 10,
      firstName: 'Aarav',
      lastName: 'Patel',
    });

    await workflowService.handoverReject(
      10,
      1,
      { userId: 20, employeeId: 200 },
      { reason: 'On client visit' },
    );

    expect(leaveReq.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: LeaveRequestStatus.REJECTED }),
      expect.anything(),
    );
    expect(balance.update).toHaveBeenCalledWith(
      { pendingDays: 0, remainingDays: 10 },
      expect.anything(),
    );
    expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipients: [10],
        referenceType: 'leave_rejected',
        skipAdminCopy: true,
      }),
    );
  });

  it('blocks HR approval while leave is in PENDING_HANDOVER and blocks unassigned users', async () => {
    mockLeaveRequestModel.findOne.mockResolvedValue({
      id: 10,
      companyId: 1,
      employeeId: 100,
      status: LeaveRequestStatus.PENDING_HANDOVER,
    });

    await expect(
      workflowService.approveLeave(10, 1, 500, {}, { hasApprovePermission: true }),
    ).rejects.toThrow(BadRequestException);

    mockHandoverModel.findAll.mockResolvedValue([
      { id: 1, userId: 20, employeeId: 200, status: HandoverApprovalStatus.PENDING },
    ]);

    await expect(
      workflowService.handoverApprove(
        10,
        1,
        { userId: 99, employeeId: 999 },
        {},
        jest.fn(),
        jest.fn(),
      ),
    ).rejects.toThrow(ForbiddenException);

    // Also reject when acting employee's code and name do not match
    await expect(
      workflowService.handoverApprove(
        10,
        1,
        { userId: 20, employeeId: 200 },
        { employeeCode: 'EMP-00125', employeeName: 'Sonam Bahrel' },
        jest.fn(),
        jest.fn(),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('sends 24-hour reminder notification for pending handover rows', async () => {
    const mockHandoverRow = {
      id: 77,
      userId: 20,
      leaveRequest: {
        id: 10,
        companyId: 1,
        fromDate: '2026-12-20',
        toDate: '2026-12-21',
        employee: { firstName: 'Aarav', lastName: 'Patel' },
        leaveType: { name: 'Casual Leave' },
      },
      user: { id: 20, name: 'Meeta' },
      employee: { firstName: 'Meeta', lastName: 'Sharma' },
      update: jest.fn().mockResolvedValue(undefined),
    };

    mockHandoverModel.findAll.mockResolvedValue([mockHandoverRow]);

    const sent = await reminderService.sendPendingHandoverReminders();

    expect(sent).toBe(1);
    expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipients: [20],
        referenceType: 'leave_handover_reminder',
        skipAdminCopy: true,
      }),
    );
    expect(mockHandoverRow.update).toHaveBeenCalledWith(
      expect.objectContaining({ lastReminderSentAt: expect.any(Date) }),
    );
    expect(mockLeaveApprovalLogModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: LeaveAction.HANDOVER_REMINDER_SENT }),
    );
  });
});
