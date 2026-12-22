ALTER TABLE "users" ADD COLUMN "granted_plan" text;
--> statement-breakpoint
ALTER TABLE "user_invitations" ADD COLUMN "granted_plan" text;
