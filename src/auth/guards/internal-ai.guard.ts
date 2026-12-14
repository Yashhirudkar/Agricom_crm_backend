import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';

export const INTERNAL_AI_KEY_HEADER = 'x-internal-ai-key';
export const AI_TOOL_HEADER = 'x-ai-tool';

export interface InternalAiUserContext {
  id: 'system-ai';
  sub: 'system-ai';
  userId: null;
  clientId: null;
  role: 'super_admin';
  type: 'super_admin';
  permissions: ['*'];
  companyId: number | null;
  isInternalAI: true;
}

@Injectable()
export class InternalAiGuard implements CanActivate {
  private readonly logger = new Logger(InternalAiGuard.name);

  constructor(@Optional() private readonly configService?: ConfigService) {}

  /** Returns the raw header value if X-Internal-AI-Key was supplied on the request. */
  static extractProvidedKey(request: any): string | undefined {
    const raw = request?.headers?.[INTERNAL_AI_KEY_HEADER];
    if (Array.isArray(raw)) {
      return typeof raw[0] === 'string' ? raw[0] : undefined;
    }
    return typeof raw === 'string' ? raw : undefined;
  }

  /** Constant-time digest comparison to avoid timing side-channels on key length/content. */
  static constantTimeMatch(provided: string, expected: string): boolean {
    if (!provided || !expected) {
      return false;
    }
    const providedDigest = createHash('sha256').update(provided).digest();
    const expectedDigest = createHash('sha256').update(expected).digest();
    return timingSafeEqual(providedDigest, expectedDigest);
  }

  private getConfiguredKey(): string {
    return (
      this.configService?.get<string>('INTERNAL_AI_SERVICE_KEY') ??
      process.env.INTERNAL_AI_SERVICE_KEY ??
      ''
    ).trim();
  }

  private parseOptionalCompanyId(rawHeader: unknown): number | null {
    const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof value !== 'string' || !value.trim()) {
      return null;
    }
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const providedKey = InternalAiGuard.extractProvidedKey(request)?.trim();
    const configuredKey = this.getConfiguredKey();
    const endpoint = `${request?.method || 'UNKNOWN'} ${request?.originalUrl || request?.url || ''}`;
    const tool =
      (Array.isArray(request?.headers?.[AI_TOOL_HEADER])
        ? request.headers[AI_TOOL_HEADER][0]
        : request?.headers?.[AI_TOOL_HEADER]) || 'unknown';

    if (!configuredKey) {
      this.logger.warn(
        `AI=true | timestamp=${new Date().toISOString()} | endpoint=${endpoint} | tool=${tool} | status=401 | reason=INTERNAL_AI_SERVICE_KEY not configured`,
      );
      throw new UnauthorizedException(
        'Internal AI authentication is not configured on the server.',
      );
    }

    if (
      !providedKey ||
      !InternalAiGuard.constantTimeMatch(providedKey, configuredKey)
    ) {
      this.logger.warn(
        `AI=true | timestamp=${new Date().toISOString()} | endpoint=${endpoint} | tool=${tool} | status=401 | reason=Invalid INTERNAL_AI_SERVICE_KEY`,
      );
      throw new UnauthorizedException('Invalid internal AI service key.');
    }

    const companyId = this.parseOptionalCompanyId(
      request?.headers?.['x-company-id'],
    );

    const virtualUser: InternalAiUserContext = {
      id: 'system-ai',
      sub: 'system-ai',
      userId: null,
      clientId: null,
      role: 'super_admin',
      type: 'super_admin',
      permissions: ['*'],
      companyId,
      isInternalAI: true,
    };

    request.user = virtualUser;
    request.isInternalAI = true;
    request.aiAuditStartMs = performance.now();

    return true;
  }
}
