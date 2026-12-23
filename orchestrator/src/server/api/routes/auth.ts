import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  serviceUnavailable,
  tooManyRequests,
  unauthorized,
} from "@infra/errors";
import { asyncRoute, fail, ok } from "@infra/http";
import { clientIp } from "@infra/rate-limit";
import { runWithRequestContext } from "@infra/request-context";
import { blacklistToken, signToken, verifyToken } from "@server/auth/jwt";
import { verifyPassword } from "@server/auth/password";
import { hashSignupAddress } from "@server/auth/signup-address";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import { isDemoMode } from "@server/config/demo";
import { publicOrigin } from "@server/mcp/public-origin";
import { getOrCreateAnalyticsInstallState } from "@server/repositories/product-analytics";
import * as invitationsRepo from "@server/repositories/user-invitations";
import * as usersRepo from "@server/repositories/users";
import { createAgentKey } from "@server/services/agent-access";
import type { Request, Response } from "express";
import { Router } from "express";
import { z } from "zod";

/** Free accounts carry a free allowance, so one address may only make a few of them a month. */
const SIGNUPS_PER_ADDRESS = 3;
const SIGNUP_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

const setupSchema = loginSchema.extend({
  password: z.string().min(8).max(500),
  displayName: z.string().trim().min(1).max(120).optional(),
});

const signupSchema = setupSchema.extend({
  username: z.string().trim().min(1).max(120),
  /** Set by an AI agent signing its user up: also returns a key for `/mcp` under this name. */
  agentKeyName: z.string().trim().min(1).max(100).optional(),
});

function toSetupValidationMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = issue?.path.join(".");

  if (path === "password") {
    if (issue?.code === "too_small") {
      return `Password must be at least ${issue.minimum} characters.`;
    }
    if (issue?.code === "too_big") {
      return `Password must be ${issue.maximum} characters or fewer.`;
    }
    return "Enter a valid password.";
  }

  if (path === "username") {
    return "Enter a username.";
  }

  if (path === "displayName") {
    return "Enter a name or leave the field blank.";
  }

  return "Invalid request body";
}

export const authRouter = Router();

authRouter.post(
  "/signup",
  asyncRoute(async (req: Request, res: Response) => {
    if (isDemoMode()) {
      fail(res, serviceUnavailable("Signup is disabled in the public demo."));
      return;
    }

    const appConfig = getJobOpsAppConfig();
    if (!appConfig.capabilities.signups) {
      fail(res, forbidden("Sign-up is not open on this server"));
      return;
    }
    // The first account owns a local server, so it only comes from the setup wizard.
    if (appConfig.appMode !== "hosted" && (await usersRepo.countUsers()) === 0) {
      fail(res, badRequest("Initial setup is required before sign-up"));
      return;
    }

    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, badRequest(toSetupValidationMessage(parsed.error), parsed.error.flatten()));
      return;
    }

    let user: usersRepo.PublicUser | null;
    try {
      const account = {
        username: parsed.data.username,
        password: parsed.data.password,
        displayName: parsed.data.displayName ?? parsed.data.username,
        signupLimit: {
          ipHash: await hashSignupAddress(clientIp(req)),
          since: new Date(Date.now() - SIGNUP_WINDOW_DAYS * DAY_MS).toISOString(),
          max: SIGNUPS_PER_ADDRESS,
        },
      };
      user = appConfig.hostedTenantId
        ? await usersRepo.createHostedTenantUser({
            ...account,
            tenantId: appConfig.hostedTenantId,
          })
        : await usersRepo.createPrivateWorkspaceUser({
            ...account,
            // The free credit is spent on the server's AI, but only where it is enforced.
            permissions: { defaultModel: appConfig.capabilities.quotas },
          });
    } catch (error) {
      if (error instanceof usersRepo.SignupLimitError) {
        fail(
          res,
          tooManyRequests(
            `This address has made ${SIGNUPS_PER_ADDRESS} accounts in the last ${SIGNUP_WINDOW_DAYS} days. Sign in to one of them instead.`,
          ),
        );
        return;
      }
      if (usersRepo.isUsernameConflictError(error)) {
        fail(res, conflict("Username already exists"));
        return;
      }
      throw error;
    }

    if (!user) {
      fail(res, serviceUnavailable("Configured hosted tenant is not available"));
      return;
    }

    const { token, expiresIn } = await signToken({
      sub: user.id,
      userId: user.id,
      tenantId: user.workspaceId,
      username: user.username,
      isSystemAdmin: user.isSystemAdmin,
    });

    const { agentKeyName } = parsed.data;
    const agent = agentKeyName
      ? {
          agentKey: runWithRequestContext({ userId: user.id, tenantId: user.workspaceId }, () =>
            createAgentKey(agentKeyName),
          ),
          mcpUrl: `${publicOrigin(req)}/mcp`,
        }
      : {};
    res.setHeader("Cache-Control", "no-store");
    ok(res, { token, expiresIn, user, ...agent }, 201);
  }),
);

authRouter.post(
  "/login",
  asyncRoute(async (req: Request, res: Response) => {
    if ((await usersRepo.countUsers()) === 0) {
      fail(res, badRequest("Initial setup is required before sign-in"));
      return;
    }

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, badRequest("Invalid request body", parsed.error.flatten()));
      return;
    }

    const { username, password } = parsed.data;
    const user = await usersRepo.getUserForLogin(username);
    const appConfig = getJobOpsAppConfig();
    if (
      !user ||
      user.isDisabled ||
      (appConfig.appMode === "hosted" && user.tenantId !== appConfig.hostedTenantId)
    ) {
      fail(res, unauthorized("Invalid credentials"));
      return;
    }

    const passwordValid = await verifyPassword({
      password,
      passwordHash: user.passwordHash,
      passwordSalt: user.passwordSalt,
    });
    if (!passwordValid) {
      fail(res, unauthorized("Invalid credentials"));
      return;
    }

    let token: string;
    let expiresIn: number;
    try {
      ({ token, expiresIn } = await signToken({
        sub: user.id,
        userId: user.id,
        tenantId: user.tenantId,
        username: user.username,
        isSystemAdmin: user.isSystemAdmin,
      }));
    } catch (error) {
      fail(
        res,
        serviceUnavailable(
          error instanceof Error ? error.message : "Authentication is not fully configured",
        ),
      );
      return;
    }

    const publicUser = await usersRepo.getUserById(user.id);
    ok(res, { token, expiresIn, user: publicUser });
  }),
);

authRouter.get(
  "/bootstrap-status",
  asyncRoute(async (_req: Request, res: Response) => {
    if (isDemoMode() || getJobOpsAppConfig().appMode === "hosted") {
      ok(res, { setupRequired: false });
      return;
    }

    ok(res, { setupRequired: (await usersRepo.countUsers()) === 0 });
  }),
);

authRouter.post(
  "/setup",
  asyncRoute(async (req: Request, res: Response) => {
    if (getJobOpsAppConfig().appMode === "hosted") {
      fail(res, forbidden("First-run setup is disabled in hosted mode"));
      return;
    }

    if (isDemoMode()) {
      fail(res, serviceUnavailable("First-run setup is disabled in the public demo."));
      return;
    }

    if ((await usersRepo.countUsers()) > 0) {
      fail(res, badRequest("Initial setup has already been completed"));
      return;
    }

    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, badRequest(toSetupValidationMessage(parsed.error), parsed.error.flatten()));
      return;
    }

    const user = await usersRepo.createInitialSystemAdmin({
      username: parsed.data.username,
      password: parsed.data.password,
      displayName: parsed.data.displayName ?? parsed.data.username,
    });
    if (!user) {
      fail(res, badRequest("Initial setup has already been completed"));
      return;
    }

    const { token, expiresIn } = await signToken({
      sub: user.id,
      userId: user.id,
      tenantId: user.workspaceId,
      username: user.username,
      isSystemAdmin: user.isSystemAdmin,
    });

    ok(res, { token, expiresIn, user }, 201);
  }),
);

authRouter.get(
  "/me",
  asyncRoute(async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) {
      fail(res, unauthorized("Authentication required"));
      return;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    const payload = await verifyToken(token);
    const user = await usersRepo.getUserById(payload.userId);
    if (!user || user.isDisabled) {
      fail(res, unauthorized("Authentication required"));
      return;
    }
    const installState = await getOrCreateAnalyticsInstallState();
    ok(res, {
      user,
      analyticsDistinctId: installState.distinctId,
    });
  }),
);

authRouter.post(
  "/logout",
  asyncRoute(async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      try {
        const { jti } = await verifyToken(token);
        await blacklistToken(jti);
      } catch {
        // Token already invalid — logout is idempotent.
      }
    }
    ok(res, { message: "Logged out" });
  }),
);

const INVALID_INVITATION_MESSAGE = "This invitation link is invalid, already used, or has expired.";

const acceptInvitationSchema = z.object({
  username: z.string().trim().min(1).max(120),
  password: z.string().min(8).max(500),
  displayName: z.string().trim().min(1).max(120).optional(),
});

function requireInvitationsAvailable(res: Response): boolean {
  if (isDemoMode()) {
    fail(res, serviceUnavailable("Invitations are disabled in the public demo."));
    return false;
  }
  if (getJobOpsAppConfig().appMode === "hosted") {
    fail(res, forbidden("Invitations are unavailable in hosted mode"));
    return false;
  }
  return true;
}

authRouter.get(
  "/invitations/:token",
  asyncRoute(async (req: Request, res: Response) => {
    if (!requireInvitationsAvailable(res)) return;
    const invitation = await invitationsRepo.findPendingInvitationByToken(req.params.token ?? "");
    if (!invitation) {
      fail(res, notFound(INVALID_INVITATION_MESSAGE));
      return;
    }
    ok(res, { label: invitation.label, expiresAt: invitation.expiresAt });
  }),
);

authRouter.post(
  "/invitations/:token/accept",
  asyncRoute(async (req: Request, res: Response) => {
    if (!requireInvitationsAvailable(res)) return;
    if ((await usersRepo.countUsers()) === 0) {
      fail(res, badRequest("Initial setup is required before accepting an invitation"));
      return;
    }
    const parsed = acceptInvitationSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, badRequest(toSetupValidationMessage(parsed.error), parsed.error.flatten()));
      return;
    }

    const invitation = await invitationsRepo.findPendingInvitationByToken(req.params.token ?? "");
    // Claim before creating so two people racing on one link cannot both get in.
    if (!invitation || !(await invitationsRepo.claimInvitation(invitation.id))) {
      fail(res, notFound(INVALID_INVITATION_MESSAGE));
      return;
    }

    let user: usersRepo.PublicUser;
    try {
      user = await usersRepo.createPrivateWorkspaceUser({
        username: parsed.data.username,
        password: parsed.data.password,
        displayName: parsed.data.displayName ?? parsed.data.username,
        isSystemAdmin: false,
        mustChangePassword: false,
        permissions: invitationsRepo.permissionsOfInvitation(invitation),
        grantedPlan: invitation.grantedPlan,
      });
    } catch (error) {
      await invitationsRepo.releaseInvitation(invitation.id);
      if (usersRepo.isUsernameConflictError(error)) {
        fail(res, conflict("Username already exists"));
        return;
      }
      throw error;
    }
    await invitationsRepo.recordInvitationUser(invitation.id, user.id);

    const { token, expiresIn } = await signToken({
      sub: user.id,
      userId: user.id,
      tenantId: user.workspaceId,
      username: user.username,
      isSystemAdmin: false,
    });
    ok(res, { token, expiresIn, user }, 201);
  }),
);
