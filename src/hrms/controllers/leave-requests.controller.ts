import {
  Controller,
  Post,
  Get,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
  Request,
  BadRequestException,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { LeaveRequestsService } from '../services/leave-requests.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../rbac/guards/permissions.guard';
import { RequirePermission } from '../../rbac/decorators/require-permission.decorator';
import {
  ApplyLeaveDto,
  ApproveLeaveDto,
  RejectLeaveDto,
  CancelLeaveDto,
  CancelApprovedLeaveDto,
  GetLeaveRequestsFilterDto,
  GetPaginatedLeaveRequestsDto,
  HandoverApproveDto,
  HandoverRejectDto,
  GetHandoverRequestsFilterDto,
} from '../dto/leave-requests.dto';
import { FileInterceptor } from '@nestjs/platform-express';
import { extname } from 'path';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('leave-requests')
export class LeaveRequestsController {
  constructor(private readonly leaveRequestsService: LeaveRequestsService) {}

  private getActor(req: any) {
    const userPermissions = req.userPermissions || new Set();
    const permissionsArray = Array.from(userPermissions);
    return {
      userId: req.user.userId || req.user.sub || null,
      employeeId: req.user.employeeId || null,
      name: req.user.name || req.user.email || null,
      clientId: req.user.clientId || null,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      type: req.user.type || null,
      permissions: permissionsArray,
      hasApprovePermission:
        userPermissions.has('leave:approve') ||
        userPermissions.has('leave:approve_leave') ||
        req.user.type === 'super_admin' ||
        req.user.type === 'client_admin',
    };
  }

  @Post('apply')
  @RequirePermission('leave:create')
  @UseInterceptors(FileInterceptor('file'))
  @HttpCode(HttpStatus.CREATED)
  async applyLeave(
    @Body() dto: ApplyLeaveDto,
    @UploadedFile() file: Express.Multer.File,
    @Request() req,
  ) {
    if (file) {
      const allowedMimeTypes = [
        'application/pdf',
        'image/jpeg',
        'image/jpg',
        'image/png',
      ];
      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          `File type ${file.mimetype} is not allowed.`,
        );
      }
      if (file.size > 10 * 1024 * 1024) {
        throw new BadRequestException('File size exceeds the 10 MB limit');
      }
    }

    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    const employeeId = req.user.employeeId;

    if (!employeeId) {
      throw new BadRequestException(
        'Employee profile not linked to your user account. Admins must link a profile to apply for leave.',
      );
    }

    return this.leaveRequestsService.applyLeave(
      employeeId,
      companyId,
      dto,
      file,
      actor,
    );
  }

  @Get()
  @RequirePermission('leave:approve')
  getLeaveRequests(@Query() query: GetLeaveRequestsFilterDto, @Request() req) {
    const isSuperAdmin =
      req.user?.type === 'super_admin' || req.user?.isInternalAI === true;
    const companyId = req.user.companyId ?? null;
    if (!companyId && !isSuperAdmin)
      throw new BadRequestException('Company context is required');
    return this.leaveRequestsService.getLeaveRequests(companyId, query);
  }

  @Get('my-leaves')
  @RequirePermission('leave:create')
  async getMyLeaves(@Query() query: GetLeaveRequestsFilterDto, @Request() req) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const employeeId = req.user.employeeId;

    if (!employeeId) {
      return [];
    }
    return this.leaveRequestsService.getLeaveRequests(companyId, {
      ...query,
      employeeId,
    });
  }

  @Get('handover-employees')
  @RequirePermission('leave:create')
  async getHandoverEmployees(@Request() req, @Query('search') search?: string) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const currentUserId = req.user.userId || req.user.sub || null;
    const currentEmployeeId = req.user.employeeId || null;
    return this.leaveRequestsService.getHandoverEmployees(
      companyId,
      currentUserId,
      currentEmployeeId,
      search,
    );
  }

  @Get('handover-requests')
  @RequirePermission('leave:create')
  async getHandoverRequests(
    @Query() query: GetHandoverRequestsFilterDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    return this.leaveRequestsService.getHandoverRequests(
      companyId,
      actor,
      query,
    );
  }

  @Get('dashboard/summary')
  @RequirePermission('leave:create')
  async getDashboardSummary(@Request() req) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const employeeId = req.user.employeeId;

    if (!employeeId) {
      return {
        pendingApprovals: 0,
        balances: [],
        approvedThisMonth: 0,
        rejectedCount: 0,
      };
    }

    return this.leaveRequestsService.getDashboardSummary(companyId, employeeId);
  }

  @Get('monthly-summary')
  @RequirePermission('leave:approve')
  async getMonthlyLeaveSummary(
    @Query()
    query: {
      month?: string;
      year?: number;
      departmentId?: number;
      branchId?: number;
      page?: number;
      limit?: number;
    },
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    return this.leaveRequestsService.getMonthlyLeaveSummary(companyId, query);
  }

  // ------------------------------------------------------------------
  //  Cursor-based paginated endpoint — for Manager Approvals infinite
  //  scroll. Must appear BEFORE :id to avoid route conflict.
  // ------------------------------------------------------------------

  @Get('paginated')
  @RequirePermission('leave:approve')
  async getLeaveRequestsPaginated(
    @Query() query: GetPaginatedLeaveRequestsDto,
    @Request() req,
  ) {
    const isSuperAdmin =
      req.user?.type === 'super_admin' || req.user?.isInternalAI === true;
    const companyId = req.user.companyId ?? null;
    if (!companyId && !isSuperAdmin)
      throw new BadRequestException('Company context is required');
    const tab = query.tab ?? 'PENDING';
    const cursor = query.cursor;
    const limit = query.limit;
    return this.leaveRequestsService.getLeaveRequestsPaginated(
      companyId,
      tab,
      cursor,
      limit,
    );
  }

  // ------------------------------------------------------------------
  //  Manager summary stats — independent aggregations for summary cards
  // ------------------------------------------------------------------

  @Get('manager-stats')
  @RequirePermission('leave:approve')
  async getManagerSummaryStats(@Request() req) {
    const isSuperAdmin =
      req.user?.type === 'super_admin' || req.user?.isInternalAI === true;
    const companyId = req.user.companyId ?? null;
    if (!companyId && !isSuperAdmin)
      throw new BadRequestException('Company context is required');
    return this.leaveRequestsService.getManagerSummaryStats(companyId);
  }

  @Get(':id')
  @RequirePermission('leave:read')
  getLeaveRequestById(@Param('id', ParseIntPipe) id: number, @Request() req) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    return this.leaveRequestsService.getLeaveRequestById(id, companyId);
  }

  @Get(':id/timeline')
  @RequirePermission('leave:create')
  getLeaveTimeline(@Param('id', ParseIntPipe) id: number, @Request() req) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    return this.leaveRequestsService.getLeaveTimeline(id, companyId, actor);
  }

  @Put(':id/handover-approve')
  @RequirePermission('leave:create')
  async handoverApprove(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: HandoverApproveDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    return this.leaveRequestsService.handoverApprove(id, companyId, actor, dto);
  }

  @Put(':id/handover-reject')
  @RequirePermission('leave:create')
  async handoverReject(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: HandoverRejectDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    return this.leaveRequestsService.handoverReject(id, companyId, actor, dto);
  }

  @Put(':id/approve')
  @RequirePermission('leave:approve')
  async approveLeave(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApproveLeaveDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    let approverId = req.user.employeeId;

    if (
      !approverId &&
      (actor.type === 'super_admin' ||
        actor.type === 'client_admin' ||
        actor.hasApprovePermission)
    ) {
      approverId =
        await this.leaveRequestsService.getFallbackEmployeeIdForAdmin(
          companyId,
        );
    }

    if (!approverId)
      throw new BadRequestException('Approver profile not linked');
    return this.leaveRequestsService.approveLeave(
      id,
      companyId,
      approverId,
      dto,
      actor,
    );
  }

  @Put(':id/reject')
  @RequirePermission('leave:approve')
  async rejectLeave(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RejectLeaveDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    let approverId = req.user.employeeId;

    if (
      !approverId &&
      (actor.type === 'super_admin' ||
        actor.type === 'client_admin' ||
        actor.hasApprovePermission)
    ) {
      approverId =
        await this.leaveRequestsService.getFallbackEmployeeIdForAdmin(
          companyId,
        );
    }

    if (!approverId)
      throw new BadRequestException('Approver profile not linked');
    return this.leaveRequestsService.rejectLeave(
      id,
      companyId,
      approverId,
      dto,
      actor,
    );
  }

  @Put(':id/cancel-approved')
  @RequirePermission('leave:approve')
  async cancelApprovedLeave(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CancelApprovedLeaveDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    return this.leaveRequestsService.cancelApprovedLeave(
      id,
      companyId,
      dto,
      actor,
    );
  }

  @Put(':id/cancel')
  @RequirePermission('leave:create')
  async cancelLeave(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CancelLeaveDto,
    @Request() req,
  ) {
    const companyId = req.user.companyId;
    if (!companyId)
      throw new BadRequestException('Company context is required');
    const actor = this.getActor(req);
    let employeeId = req.user.employeeId;

    if (!employeeId && actor.type === 'super_admin') {
      employeeId =
        await this.leaveRequestsService.getFallbackEmployeeIdForAdmin(
          companyId,
        );
    }

    if (!employeeId)
      throw new BadRequestException('Employee profile not linked');
    return this.leaveRequestsService.cancelLeave(
      id,
      companyId,
      employeeId,
      dto,
      actor,
    );
  }
}
