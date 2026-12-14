import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AI_TOOL_HEADER } from '../guards/internal-ai.guard';

@Injectable()
export class AiAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger('InternalAIAudit');

  static extractRecordCount(payload: unknown): number {
    if (Array.isArray(payload)) {
      return payload.length;
    }
    if (payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      if (Array.isArray(obj.data)) return obj.data.length;
      if (Array.isArray(obj.items)) return obj.items.length;
      if (Array.isArray(obj.rows)) return obj.rows.length;
      if (Array.isArray(obj.records)) return obj.records.length;
      if (Array.isArray(obj.shipments)) return obj.shipments.length;
      if (Array.isArray(obj.contracts)) return obj.contracts.length;
      return 1;
    }
    return payload === null || payload === undefined ? 0 : 1;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    if (!request?.isInternalAI && !request?.user?.isInternalAI) {
      return next.handle();
    }

    const startedAt =
      typeof request.aiAuditStartMs === 'number'
        ? request.aiAuditStartMs
        : performance.now();
    const endpoint = `${request.method || 'UNKNOWN'} ${request.originalUrl || request.url || ''}`;
    const rawTool = request.headers?.[AI_TOOL_HEADER];
    const tool =
      (Array.isArray(rawTool) ? rawTool[0] : rawTool) || 'unknown';

    return next.handle().pipe(
      tap({
        next: (responseBody: unknown) => {
          const durationMs = Number((performance.now() - startedAt).toFixed(2));
          const recordsReturned =
            AiAuditInterceptor.extractRecordCount(responseBody);
          const timestamp = new Date().toISOString();
          this.logger.log(
            `AI=true | timestamp=${timestamp} | endpoint=${endpoint} | tool=${tool} | executionTimeMs=${durationMs} | recordsReturned=${recordsReturned} | status=200`,
          );
        },
        error: (err: any) => {
          const durationMs = Number((performance.now() - startedAt).toFixed(2));
          const status = err?.status || err?.getStatus?.() || 500;
          const timestamp = new Date().toISOString();
          this.logger.warn(
            `AI=true | timestamp=${timestamp} | endpoint=${endpoint} | tool=${tool} | executionTimeMs=${durationMs} | recordsReturned=0 | status=${status}`,
          );
        },
      }),
    );
  }
}
