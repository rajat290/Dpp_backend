import { createHash } from 'node:crypto';
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DatabaseService, AppPrincipal } from '../database/database.service';
import { IS_PUBLIC } from './public.decorator';
import { uuidV5 } from './identity';
import { loadJose } from './jose-loader';

type VerifiedClaims = { sub?: string; iss?: string; email?: string; email_verified?: boolean; name?: string };
type AuthenticatedRequest = { headers: Record<string, string | undefined>; user?: AppPrincipal; params?: Record<string, string>; baseUrl?: string; route?: { path?: string } };

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly database: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const match = request.headers.authorization?.match(/^Bearer\s+(.+)$/i);
    if (!match) throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'A valid session is required.' });
    const token = match[1];

    // First-party sessions are opaque random values. Only their SHA-256 digest is stored.
    if (!token.includes('.')) {
      if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) {
        throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'The session is invalid or expired.' });
      }
      const tokenHash = createHash('sha256').update(token, 'utf8').digest();
      request.user = await this.database.findPrincipalBySessionHash(tokenHash);
      await this.enforceModuleEntitlement(request);
      return true;
    }

    // Retain the isolated local-development token flow; external OIDC/JWT identities
    // are no longer accepted by the application.
    try {
      const { decodeJwt, jwtVerify } = await loadJose();
      const unverified = decodeJwt(token) as VerifiedClaims;
      if (unverified.iss !== 'dpp-local' || process.env.NODE_ENV === 'production' ||
          process.env.DEV_AUTH_ENABLED !== 'true' || !process.env.DEV_AUTH_SECRET) {
        throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'JWT authentication is disabled; use a first-party session.' });
      }
      const verified = await jwtVerify(token, new TextEncoder().encode(process.env.DEV_AUTH_SECRET), {
        issuer: 'dpp-local', audience: 'dpp-api', algorithms: ['HS256'],
      });
      const claims = verified.payload as VerifiedClaims;
      if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.email !== 'string' || claims.email_verified !== true) {
        throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'The local identity token is invalid.' });
      }
      request.user = await this.database.ensurePrincipal({
        id: uuidV5(`${claims.iss}\n${claims.sub}`),
        issuer: 'dpp-local',
        subject: claims.sub,
        email: claims.email.trim().toLowerCase(),
        displayName: typeof claims.name === 'string' ? claims.name.slice(0, 200) : null,
      });
      await this.enforceModuleEntitlement(request);
      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException || error instanceof ServiceUnavailableException) throw error;
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'The session is invalid or expired.' });
    }
  }

  private async enforceModuleEntitlement(request: AuthenticatedRequest): Promise<void> {
    const workspaceId = request.params?.workspaceId;
    const route = (request.baseUrl ?? '') + (request.route?.path ?? '');
    if (!workspaceId || !request.user) return;
    let moduleKey: string | null = null;
    const supplierPortal = /\/supplier\/(?:requests|relationships)(?:\/|$)/.test(route);
    if (supplierPortal) {
      moduleKey = /\/supplier\/requests(?:\/|$)/.test(route) ? 'requests' : 'suppliers';
      await this.database.assertSupplierWorkspaceModule(request.user, workspaceId, moduleKey);
      return;
    }
    if (/\/reports(?:\/|$)/.test(route)) moduleKey = 'reports';
    else if (/\/integrations(?:\/|$)/.test(route)) moduleKey = 'integrations';
    else if (/\/passports(?:\/|$)|\/identifiers(?:\/|$)/.test(route)) moduleKey = 'passports';
    else if (/\/traceability-links(?:\/|$)/.test(route)) moduleKey = 'traceability';
    else if (/(?:^|\/)requests(?:\/|$)/.test(route)) moduleKey = 'requests';
    else if (/\/suppliers(?:\/|$)/.test(route)) moduleKey = 'suppliers';
    else if (/\/products(?:\/|$)/.test(route)) moduleKey = 'products';
    else if (/\/materials(?:\/|$)/.test(route)) moduleKey = 'materials';
    else if (/\/documents(?:\/|$)/.test(route)) moduleKey = 'documents';
    if (moduleKey) await this.database.assertWorkspaceModule(request.user, workspaceId, moduleKey);
  }
}
