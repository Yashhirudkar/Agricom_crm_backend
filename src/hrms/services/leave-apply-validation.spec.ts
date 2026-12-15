import { BadRequestException } from '@nestjs/common';
import { Op } from 'sequelize';
import { LeaveRequestsService } from './leave-requests.service';
import { LeaveRequestStatus } from '../models/leave-request.model';
import { EmployeeStatus } from '../models/employee.model';
import {
  parseCalendarDate,
  toDateOnlyStr,
  datesOverlapInclusive,
  diffCalendarDays,
} from '../utils/leave-date.util';

describe('Leave Apply Validation (Cross-Year, Overlap, Timezone Safety)', () => {
  let service: LeaveRequestsService;

  let mockTx: any;
  let mockLeaveRequestModel: any;
  let mockLeaveApprovalStepModel: any;
  let mockLeaveApprovalLogModel: any;
  let mockBalanceModel: any;
  let mockLeaveTypeModel: any;
  let mockEmployeeModel: any;
  let mockHrPolicyModel: any;
  let mockHolidayModel: any;
  let mockHandoverModel: any;
  let mockUserModel: any;
  let mockAttendanceRecordModel: any;
  let mockLeaveCalcService: any;
  let mockNotificationsService: any;

  // Simulated in-memory leaves table per employee
  let storedLeaves: Array<{
    id: number;
    employeeId: number;
    companyId: number;
    fromDate: string;
    toDate: string;
    status: LeaveRequestStatus;
    isHalfDay?: boolean;
    halfDayType?: string | null;
    cancelledAfterApproval?: boolean;
  }>;

  beforeEach(() => {
    storedLeaves = [];

    mockTx = {
      LOCK: { UPDATE: 'UPDATE' },
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    };

    mockLeaveRequestModel = {
      sequelize: { transaction: jest.fn().mockResolvedValue(mockTx) },
      findAll: jest.fn().mockImplementation(({ where }) => {
        const empId = where.employeeId;
        const companyId = where.companyId;
        const statuses: LeaveRequestStatus[] = where.status?.[Op.in] || [];
        const reqTo = where.fromDate?.[Op.lte];
        const reqFrom = where.toDate?.[Op.gte];
        const excludeId = where.id?.[Op.ne];

        return Promise.resolve(
          storedLeaves.filter((l) => {
            if (l.employeeId !== empId || l.companyId !== companyId) return false;
            if (excludeId && l.id === excludeId) return false;
            if (!statuses.includes(l.status)) return false;
            if (l.cancelledAfterApproval === true) return false;
            return l.fromDate <= reqTo && l.toDate >= reqFrom;
          }),
        );
      }),
      create: jest.fn().mockImplementation((payload) => {
        const created = { id: storedLeaves.length + 1, ...payload };
        storedLeaves.push(created);
        return Promise.resolve(created);
      }),
    };

    mockLeaveApprovalStepModel = { create: jest.fn() };
    mockLeaveApprovalLogModel = {
      create: jest.fn().mockResolvedValue({ id: 1 }),
      bulkCreate: jest.fn().mockResolvedValue([]),
    };

    mockBalanceModel = {
      findOne: jest.fn().mockResolvedValue({
        totalAllocated: 12,
        usedDays: 0,
        pendingDays: 0,
        remainingDays: 12,
        carryForwardDays: 0,
        update: jest.fn().mockResolvedValue(undefined),
      }),
    };

    mockLeaveTypeModel = {
      findOne: jest.fn().mockResolvedValue({
        id: 1,
        name: 'Casual Leave',
        daysPerYear: 12,
        minimumServiceDays: 0,
        applicableAfterProbation: false,
        allowHalfDay: true,
        requiresApproval: true,
      }),
    };

    mockEmployeeModel = {
      findOne: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve({
          id: where.id,
          userId: where.id * 10,
          companyId: 1,
          employeeCode: `EMP-00${where.id}`,
          firstName: `Emp${where.id}`,
          lastName: 'User',
          status: EmployeeStatus.CONFIRMED,
          managerId: 900,
        }),
      ),
      findAll: jest.fn().mockResolvedValue([
        {
          id: 201,
          userId: 2010,
          companyId: 1,
          employeeCode: 'EMP-00125',
          firstName: 'Priya',
          lastName: 'Nagdeo',
          status: EmployeeStatus.CONFIRMED,
          user: { id: 2010, name: 'Priya Nagdeo', isActive: true, status: 'Active' },
        },
        {
          id: 202,
          userId: 2020,
          companyId: 1,
          employeeCode: 'EMP-00148',
          firstName: 'Sonam',
          lastName: 'Bahrel',
          status: EmployeeStatus.CONFIRMED,
          user: { id: 2020, name: 'Sonam Bahrel', isActive: true, status: 'Active' },
        },
        {
          id: 203,
          userId: 2030,
          companyId: 1,
          employeeCode: 'EMP-00201',
          firstName: 'Priya',
          lastName: 'Sharma',
          status: EmployeeStatus.CONFIRMED,
          user: { id: 2030, name: 'Priya Sharma', isActive: true, status: 'Active' },
        },
        {
          id: 204,
          userId: 2040,
          companyId: 1,
          employeeCode: 'EMP-00202',
          firstName: 'Priya',
          lastName: 'Sharma',
          status: EmployeeStatus.CONFIRMED,
          user: { id: 2040, name: 'Priya Sharma', isActive: true, status: 'Active' },
        },
      ]),
    };

    mockHrPolicyModel = {
      findOne: jest.fn().mockResolvedValue({
        companyId: 1,
        allowBackdatedLeave: true,
        maxBackdatedDays: 365,
        weeklyOffDays: [0, 6],
      }),
    };

    mockHolidayModel = {};
    mockHandoverModel = {
      bulkCreate: jest.fn().mockResolvedValue([]),
    };
    mockUserModel = { findOne: jest.fn() };
    mockAttendanceRecordModel = {};
    mockLeaveCalcService = {
      calculateActualLeaveDays: jest.fn().mockImplementation(({ fromDate, toDate, isHalfDay }) => {
        if (isHalfDay) return Promise.resolve(0.5);
        return Promise.resolve(diffCalendarDays(toDate, fromDate) + 1);
      }),
    };
    mockNotificationsService = {
      createNotification: jest.fn().mockResolvedValue([]),
    };

    service = new LeaveRequestsService(
      mockLeaveRequestModel,
      mockLeaveApprovalStepModel,
      mockLeaveApprovalLogModel,
      mockBalanceModel,
      mockLeaveTypeModel,
      mockEmployeeModel,
      mockHrPolicyModel,
      mockHolidayModel,
      mockHandoverModel,
      mockUserModel,
      mockAttendanceRecordModel,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockNotificationsService,
      mockLeaveCalcService,
    );
  });

  describe('leave-date.util timezone safety', () => {
    it('parses YYYY-MM-DD and Date objects without UTC-1 day drift', () => {
      expect(parseCalendarDate('2027-01-01')).toEqual({
        dateStr: '2027-01-01',
        year: 2027,
        month: 1,
        day: 1,
      });

      const utcMidnight = new Date('2027-01-01');
      expect(toDateOnlyStr(utcMidnight)).toBe('2027-01-01');
      expect(parseCalendarDate(utcMidnight).year).toBe(2027);

      const localMidnight = new Date(2027, 0, 1);
      expect(toDateOnlyStr(localMidnight)).toBe('2027-01-01');
      expect(parseCalendarDate(localMidnight).year).toBe(2027);

      expect(datesOverlapInclusive('2026-12-28', '2026-12-31', '2027-01-01', '2027-01-05')).toBe(false);
      expect(datesOverlapInclusive('2026-12-28', '2026-12-31', '2026-12-31', '2026-12-31')).toBe(true);
    });
  });

  const validPriya = [
    { employeeId: 201, employeeCode: 'EMP-00125', employeeName: 'Priya Nagdeo', userId: 2010 },
  ];
  const validSonam = [
    { employeeId: 202, employeeCode: 'EMP-00148', employeeName: 'Sonam Bahrel', userId: 2020 },
  ];

  describe('Issue 2: Cross-Year Validation', () => {
    it('allows 28-Dec-2026 -> 31-Dec-2026, 01-Jan-2027 -> 05-Jan-2027, and 15-Feb-2027 -> 18-Feb-2027', async () => {
      const r1 = await service.applyLeave(
        101,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          handoverEmployees: validPriya,
        },
        undefined,
        { userId: 1010 },
      );
      expect(r1.fromDate).toBe('2026-12-28');
      expect(r1.toDate).toBe('2026-12-31');

      const r2 = await service.applyLeave(
        101,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2027-01-01',
          toDate: '2027-01-05',
          handoverEmployees: validPriya,
        },
        undefined,
        { userId: 1010 },
      );
      expect(r2.fromDate).toBe('2027-01-01');
      expect(r2.toDate).toBe('2027-01-05');

      const r3 = await service.applyLeave(
        101,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2027-02-15',
          toDate: '2027-02-18',
          handoverEmployees: validSonam,
        },
        undefined,
        { userId: 1010 },
      );
      expect(r3.fromDate).toBe('2027-02-15');
      expect(r3.toDate).toBe('2027-02-18');
    });

    it('rejects 31-Dec-2026 -> 02-Jan-2027 with cross-year message', async () => {
      await expect(
        service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2026-12-31',
            toDate: '2027-01-02',
            handoverEmployees: validPriya,
          },
          undefined,
          { userId: 1010 },
        ),
      ).rejects.toThrow(
        'Leave cannot span multiple calendar years. Please submit separate requests for each year.',
      );
    });
  });

  describe('Issue 1: Overlap Validation & Multi-Employee Isolation', () => {
    it('blocks inclusive overlaps for active statuses (PENDING_HANDOVER, PENDING_HR_APPROVAL, PENDING, APPROVED)', async () => {
      for (const activeStatus of [
        LeaveRequestStatus.PENDING_HANDOVER,
        LeaveRequestStatus.PENDING_HR_APPROVAL,
        LeaveRequestStatus.PENDING,
        LeaveRequestStatus.APPROVED,
      ]) {
        storedLeaves = [
          {
            id: 1,
            employeeId: 101,
            companyId: 1,
            fromDate: '2026-12-28',
            toDate: '2026-12-31',
            status: activeStatus,
          },
        ];

        // 31 Dec - 31 Dec must overlap
        await expect(
          service.applyLeave(
            101,
            1,
            {
              leaveTypeId: 1,
              fromDate: '2026-12-31',
              toDate: '2026-12-31',
              handoverEmployees: validPriya,
            },
            undefined,
            { userId: 1010 },
          ),
        ).rejects.toThrow('Selected leave dates overlap an existing active leave.');

        // 1 Jan - 1 Jan and 1 Jan - 5 Jan must NOT overlap
        const ok = await service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2027-01-01',
            toDate: '2027-01-01',
            handoverEmployees: validPriya,
          },
          undefined,
          { userId: 1010 },
        );
        expect(ok.status).toBe(LeaveRequestStatus.PENDING_HANDOVER);
      }
    });

    it('NEVER blocks dates covered only by REJECTED, CANCELLED, or CANCELLED_AFTER_APPROVAL leaves', async () => {
      storedLeaves = [
        {
          id: 1,
          employeeId: 101,
          companyId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          status: LeaveRequestStatus.REJECTED,
        },
        {
          id: 2,
          employeeId: 101,
          companyId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          status: LeaveRequestStatus.CANCELLED,
        },
        {
          id: 3,
          employeeId: 101,
          companyId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          status: LeaveRequestStatus.CANCELLED_AFTER_APPROVAL,
          cancelledAfterApproval: true,
        },
      ];

      const res = await service.applyLeave(
        101,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          handoverEmployees: validPriya,
        },
        undefined,
        { userId: 1010 },
      );
      expect(res.status).toBe(LeaveRequestStatus.PENDING_HANDOVER);
    });

    it('isolates overlap checks per employee (multiple employees applying same dates)', async () => {
      storedLeaves = [
        {
          id: 1,
          employeeId: 101,
          companyId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          status: LeaveRequestStatus.PENDING_HANDOVER,
        },
      ];

      // Employee 102 applying on the exact same dates must succeed
      const emp2Leave = await service.applyLeave(
        102,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          handoverEmployees: [...validPriya, ...validSonam],
        },
        undefined,
        { userId: 1020 },
      );
      expect(emp2Leave.employeeId).toBe(102);
      expect(emp2Leave.status).toBe(LeaveRequestStatus.PENDING_HANDOVER);
    });

    it('executes validations in exact order: cross-year before balance/overlap, overlap before handover self-check', async () => {
      // Cross-year error wins over self-handover
      await expect(
        service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2026-12-31',
            toDate: '2027-01-02',
            handoverEmployees: [
              { employeeId: 101, employeeCode: 'EMP-00101', employeeName: 'Emp101 User', userId: 1010 },
            ],
          },
          undefined,
          { userId: 1010 },
        ),
      ).rejects.toThrow(
        'Leave cannot span multiple calendar years. Please submit separate requests for each year.',
      );

      // Overlap error wins over self-handover
      storedLeaves = [
        {
          id: 1,
          employeeId: 101,
          companyId: 1,
          fromDate: '2026-12-28',
          toDate: '2026-12-31',
          status: LeaveRequestStatus.APPROVED,
        },
      ];
      await expect(
        service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2026-12-29',
            toDate: '2026-12-30',
            handoverEmployees: [
              { employeeId: 101, employeeCode: 'EMP-00101', employeeName: 'Emp101 User', userId: 1010 },
            ],
          },
          undefined,
          { userId: 1010 },
        ),
      ).rejects.toThrow(
        'Selected leave dates overlap an existing active leave.',
      );
    });
  });

  describe('Work Handover Employee ID + Name Matching', () => {
    it('accepts valid matching Employee ID and Employee Name (EMP-00125 + Priya Nagdeo)', async () => {
      const res = await service.applyLeave(
        101,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2027-03-01',
          toDate: '2027-03-02',
          handoverEmployees: [
            { employeeCode: 'EMP-00125', employeeName: 'Priya Nagdeo' },
          ],
        },
        undefined,
        { userId: 1010 },
      );
      expect(res.status).toBe(LeaveRequestStatus.PENDING_HANDOVER);
      expect(mockHandoverModel.bulkCreate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            employeeId: 201,
            userId: 2010,
          }),
        ],
        expect.anything(),
      );
    });

    it('rejects when Employee ID and Employee Name do not belong to the same employee (EMP-00125 + Sonam Bahrel)', async () => {
      await expect(
        service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2027-03-01',
            toDate: '2027-03-02',
            handoverEmployees: [
              { employeeCode: 'EMP-00125', employeeName: 'Sonam Bahrel' },
            ],
          },
          undefined,
          { userId: 1010 },
        ),
      ).rejects.toThrow(/do not belong to the same employee/i);
    });

    it('rejects ID-only requests without Employee Name', async () => {
      await expect(
        service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2027-03-01',
            toDate: '2027-03-02',
            handoverUserIds: [2010],
          },
          undefined,
          { userId: 1010 },
        ),
      ).rejects.toThrow(/Both Employee ID and Employee Name are required/i);
    });

    it('rejects duplicate Employee ID even if different names are passed', async () => {
      await expect(
        service.applyLeave(
          101,
          1,
          {
            leaveTypeId: 1,
            fromDate: '2027-03-01',
            toDate: '2027-03-02',
            handoverEmployees: [
              { employeeCode: 'EMP-00125', employeeName: 'Priya Nagdeo' },
              { employeeCode: 'EMP-00125', employeeName: 'Sonam Bahrel' },
            ],
          },
          undefined,
          { userId: 1010 },
        ),
      ).rejects.toThrow(/Duplicate work handover employees are not allowed/i);
    });

    it('correctly distinguishes employees with identical names using Employee ID (Priya Sharma EMP-00201 vs EMP-00202)', async () => {
      const res = await service.applyLeave(
        101,
        1,
        {
          leaveTypeId: 1,
          fromDate: '2027-03-05',
          toDate: '2027-03-06',
          handoverEmployees: [
            { employeeCode: 'EMP-00202', employeeName: 'Priya Sharma' },
          ],
        },
        undefined,
        { userId: 1010 },
      );
      expect(res.status).toBe(LeaveRequestStatus.PENDING_HANDOVER);
      expect(mockHandoverModel.bulkCreate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            employeeId: 204,
            userId: 2040,
          }),
        ],
        expect.anything(),
      );
    });
  });
});
