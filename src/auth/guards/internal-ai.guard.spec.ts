import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { InternalAiGuard } from './internal-ai.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PermissionsGuard } from '../../rbac/guards/permissions.guard';

describe('InternalAiGuard & JwtAuthGuard delegation', () => {
  const validKey = 'test-internal-ai-service-secret-key-64-chars';

  const makeContext = (headers: Record<string, string> = {}) => {
    const request: any = {
      method: 'GET',
      originalUrl: '/api/shipments',
      headers,
    };
    const context = {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
      getHandler: () => (() => {}),
      getClass: () => class DummyController {},
    } as unknown as ExecutionContext;
    return { context, request };
  };

  const makeConfigService = (value?: string) =>
    ({
      get: (key: string) =>
        key === 'INTERNAL_AI_SERVICE_KEY' ? value : undefined,
    }) as any;

  afterEach(() => {
    delete process.env.INTERNAL_AI_SERVICE_KEY;
  });

  it('injects virtual Super Admin context when valid X-Internal-AI-Key is provided', () => {
    const guard = new InternalAiGuard(makeConfigService(validKey));
    const { context, request } = makeContext({
      'x-internal-ai-key': validKey,
      'x-ai-tool': 'search_shipments',
    });

    expect(guard.canActivate(context)).toBe(true);
    expect(request.isInternalAI).toBe(true);
    expect(request.user).toEqual({
      id: 'system-ai',
      sub: 'system-ai',
      userId: null,
      clientId: null,
      role: 'super_admin',
      type: 'super_admin',
      permissions: ['*'],
      companyId: null,
      isInternalAI: true,
    });
  });

  it('throws 401 when X-Internal-AI-Key does not match configured secret', () => {
    const guard = new InternalAiGuard(makeConfigService(validKey));
    const { context } = makeContext({
      'x-internal-ai-key': 'wrong-key',
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('throws 401 when X-Internal-AI-Key is empty string', () => {
    const jwtGuard = new JwtAuthGuard(makeConfigService(validKey));
    const { context } = makeContext({
      'x-internal-ai-key': '',
    });

    expect(() => jwtGuard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('delegates to Passport JWT AuthGuard when X-Internal-AI-Key header is absent', () => {
    const jwtGuard = new JwtAuthGuard(makeConfigService(validKey));
    const parentProto = Object.getPrototypeOf(JwtAuthGuard.prototype);
    const spy = jest
      .spyOn(parentProto, 'canActivate')
      .mockReturnValueOnce(true);

    const { context, request } = makeContext({
      authorization: 'Bearer user-jwt-token',
    });

    expect(jwtGuard.canActivate(context)).toBe(true);
    expect(spy).toHaveBeenCalledWith(context);
    expect(request.isInternalAI).toBeUndefined();
    spy.mockRestore();
  });

  it('bypasses PermissionsGuard RBAC checks for virtual internal AI Super Admin', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockImplementation((key: string) =>
        key === 'permissions' ? ['shipment:view'] : undefined,
      ),
    } as any;
    const permGuard = new PermissionsGuard(
      reflector,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const guard = new InternalAiGuard(makeConfigService(validKey));
    const { context, request } = makeContext({
      'x-internal-ai-key': validKey,
    });
    guard.canActivate(context);

    await expect(permGuard.canActivate(context)).resolves.toBe(true);
    expect(request.activeCompanyId).toBeNull();
  });
});
