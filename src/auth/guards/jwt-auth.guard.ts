import {
  ExecutionContext,
  Injectable,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { InternalAiGuard } from './internal-ai.guard';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  private readonly internalAiGuard: InternalAiGuard;

  constructor(@Optional() configService?: ConfigService) {
    super();
    this.internalAiGuard = new InternalAiGuard(configService);
  }

  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const providedInternalKey = InternalAiGuard.extractProvidedKey(request);

    // If an internal AI service header is present, validate strictly with InternalAiGuard
    // (never fall back to JWT or mint Super Admin context without valid INTERNAL_AI_SERVICE_KEY).
    if (providedInternalKey !== undefined) {
      return this.internalAiGuard.canActivate(context);
    }

    return super.canActivate(context);
  }
}
