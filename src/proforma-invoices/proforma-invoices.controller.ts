import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  ParseIntPipe,
  Req,
} from '@nestjs/common';
import { ProformaInvoicesService } from './services/proforma-invoices.service';
import { UpdateProformaInvoiceDto } from './dto/update-proforma-invoice.dto';
import { QueryProformaInvoiceDto } from './dto/query-proforma-invoice.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../rbac/guards/permissions.guard';
import { RequireAnyPermission } from '../rbac/decorators/require-any-permission.decorator';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('proforma-invoices')
export class ProformaInvoicesController {
  constructor(private readonly service: ProformaInvoicesService) {}

  private resolveUserContext(req: any) {
    const user = req?.user;
    if (!user) return user;
    if (user.companyId || !req?.activeCompanyId) return user;
    return { ...user, companyId: req.activeCompanyId };
  }

  @Get()
  @RequireAnyPermission(
    'export_invoice:view',
    'sales-contract:view',
    'sales-contract:read',
    'sales-contract:create',
    'sales-contract:update',
    'sales-contract:delete',
  )
  async findAll(@Query() query: QueryProformaInvoiceDto, @Req() req: any) {
    return this.service.findAll(query, this.resolveUserContext(req));
  }

  @Get(':id')
  @RequireAnyPermission(
    'export_invoice:view',
    'sales-contract:view',
    'sales-contract:read',
    'sales-contract:create',
    'sales-contract:update',
    'sales-contract:delete',
  )
  async findOne(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.findOne(id, this.resolveUserContext(req));
  }

  @Post('from-contract/:salesContractId')
  @RequireAnyPermission('export_invoice:create', 'sales_contracts:create', 'sales_contracts:edit')
  async createFromContract(
    @Param('salesContractId', ParseIntPipe) salesContractId: number,
    @Req() req: any,
  ) {
    return this.service.createFromContract(
      salesContractId,
      this.resolveUserContext(req),
    );
  }

  @Put(':id')
  @RequireAnyPermission('export_invoice:edit')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProformaInvoiceDto,
    @Req() req: any,
  ) {
    return this.service.update(id, dto, this.resolveUserContext(req));
  }

  @Patch(':id/status')
  @RequireAnyPermission('export_invoice:edit')
  async updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body('status') status: string,
    @Req() req: any,
  ) {
    return this.service.updateStatus(
      id,
      status,
      this.resolveUserContext(req),
    );
  }

  @Post(':id/cancel')
  @RequireAnyPermission('export_invoice:edit', 'export_invoice:delete')
  async cancel(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.cancel(id, this.resolveUserContext(req));
  }

  @Post(':id/regenerate')
  @RequireAnyPermission('export_invoice:create', 'export_invoice:edit')
  async regenerate(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.regenerate(id, this.resolveUserContext(req));
  }
}
