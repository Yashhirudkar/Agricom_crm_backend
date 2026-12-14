import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ErpMetadataService } from '../services/erp-metadata.service';

@Controller('internal/ai/metadata')
@UseGuards(JwtAuthGuard)
export class ErpMetadataController {
  constructor(private readonly metadataService: ErpMetadataService) {}

  private assertSuperAdminOrAi(req: any): void {
    const user = req?.user;
    if (
      user?.isInternalAI === true ||
      user?.type === 'super_admin' ||
      user?.role === 'super_admin' ||
      (Array.isArray(user?.permissions) && user.permissions.includes('*'))
    ) {
      return;
    }
    throw new ForbiddenException(
      'Only AI Super Admin or Platform Super Admin may access ERP metadata graph.',
    );
  }

  @Get()
  getMetadata(@Request() req: any, @Query('refresh') refresh?: string) {
    this.assertSuperAdminOrAi(req);
    return this.metadataService.getSnapshot(refresh === 'true');
  }

  @Get('version')
  getVersion(@Request() req: any) {
    this.assertSuperAdminOrAi(req);
    return this.metadataService.getVersionSummary();
  }

  @Post('refresh')
  refreshMetadata(@Request() req: any) {
    this.assertSuperAdminOrAi(req);
    return this.metadataService.getSnapshot(true);
  }
}
