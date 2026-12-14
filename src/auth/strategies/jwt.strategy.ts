import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/sequelize';
import { UserSession } from '../../users/models/user-session.model';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    @InjectModel(UserSession)
    private readonly userSessionModel: typeof UserSession,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (req: any) => {
          return req?.query?.token || null;
        },
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET'),
      passReqToCallback: true,
    });
  }

  async validate(
    req: any,
    payload: {
      sub: number;
      userId: number | null;
      clientId: number | null;
      email: string;
      type: string;
      sessionId: string;
    },
  ) {
    const UUID_REGEX =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!payload.sessionId || !UUID_REGEX.test(payload.sessionId)) {
      throw new UnauthorizedException('Invalid session token format');
    }

    const session = await this.userSessionModel.findOne({
      where: { sessionId: payload.sessionId, isRevoked: false },
      attributes: ['id'],
      raw: true,
    });

    if (!session) {
      throw new UnauthorizedException('Session has been revoked or expired');
    }

    const requestedCompanyId = req.headers['x-company-id'];
    let validCompanyId: number | null = null;

    if (requestedCompanyId) {
      const parsedCompanyId = parseInt(requestedCompanyId, 10);

      // Super Admin bypass
      if (payload.type === 'super_admin') {
        const companyCheck = (await this.userSessionModel.sequelize.query(
          `SELECT id, "clientId" FROM "companies" WHERE id = :companyId AND "isActive" = true LIMIT 1;`,
          {
            replacements: { companyId: parsedCompanyId },
            type: 'SELECT',
          },
        )) as any[];

        if (companyCheck && companyCheck.length > 0) {
          validCompanyId = parsedCompanyId;
          payload.clientId = companyCheck[0].clientId;
        } else {
          throw new UnauthorizedException(
            'Requested company does not exist or is inactive.',
          );
        }
      } else {
        // Normal user validation (also resolves roleId/isActive so PermissionsGuard avoids re-querying)
        const userCompanyCheck = (await this.userSessionModel.sequelize.query(
          `
          SELECT uc."companyId", uc."roleId", c."clientId", r."isActive" AS "roleIsActive"
          FROM "user_companies" uc
          JOIN "companies" c ON c.id = uc."companyId"
          LEFT JOIN "roles" r ON r.id = uc."roleId"
          WHERE uc."userId" = :userId 
            AND uc."companyId" = :companyId 
            AND uc.status = 'Active' 
            AND c."isActive" = true 
          LIMIT 1;
          `,
          {
            replacements: {
              userId: payload.userId,
              companyId: parsedCompanyId,
            },
            type: 'SELECT',
          },
        )) as any[];

        if (userCompanyCheck && userCompanyCheck.length > 0) {
          validCompanyId = parsedCompanyId;
          payload.clientId = userCompanyCheck[0].clientId;
          req._verifiedCompanyRole = {
            userId: payload.userId,
            companyId: parsedCompanyId,
            roleId: userCompanyCheck[0].roleId ?? null,
            roleIsActive: Boolean(userCompanyCheck[0].roleIsActive),
          };
        } else {
          throw new UnauthorizedException(
            'You do not have access to this company or it is inactive.',
          );
        }
      }
    }

    let employeeId: number | null = null;
    if (payload.userId) {
      let queryStr = `SELECT id FROM "employees" WHERE "userId" = :userId`;
      const replacements: any = { userId: payload.userId };

      if (validCompanyId) {
        queryStr += ` AND "companyId" = :companyId`;
        replacements.companyId = validCompanyId;
      }
      queryStr += ` LIMIT 1;`;

      const employee = (await this.userSessionModel.sequelize.query(queryStr, {
        replacements,
        type: 'SELECT',
      })) as any[];
      if (employee && employee.length > 0) {
        employeeId = employee[0].id;
      } else {
        // Fallback: If employees.userId is NULL, fix employee-user linking by email
        let fallbackQueryStr = `SELECT id FROM "employees" WHERE "email" = :email AND "userId" IS NULL`;
        const fallbackReplacements: any = { email: payload.email };

        if (validCompanyId) {
          fallbackQueryStr += ` AND "companyId" = :companyId`;
          fallbackReplacements.companyId = validCompanyId;
        }
        fallbackQueryStr += ` LIMIT 1;`;

        const fallbackEmployee = (await this.userSessionModel.sequelize.query(
          fallbackQueryStr,
          {
            replacements: fallbackReplacements,
            type: 'SELECT',
          },
        )) as any[];

        if (fallbackEmployee && fallbackEmployee.length > 0) {
          employeeId = fallbackEmployee[0].id;
          // Update the DB to permanently link the user and employee
          await this.userSessionModel.sequelize.query(
            `UPDATE "employees" SET "userId" = :userId WHERE "id" = :empId;`,
            {
              replacements: { userId: payload.userId, empId: employeeId },
            },
          );
        }
      }
    }

    // Super Admin active clientId is already resolved in the validation block above
    const activeClientId = payload.clientId;

    return {
      id: payload.sub,
      sub: payload.sub,
      userId: payload.userId,
      clientId: activeClientId,
      email: payload.email,
      type: payload.type,
      sessionId: payload.sessionId,
      employeeId,
      companyId: validCompanyId,
    };
  }
}
