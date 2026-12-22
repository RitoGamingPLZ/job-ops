-- How many companies each plan can watch: Free 5, Starter 10, Pro 20.
ALTER TABLE "billing_plans" ADD COLUMN "watch_source_limit" integer NOT NULL DEFAULT 5;
--> statement-breakpoint
UPDATE "billing_plans" SET "watch_source_limit" = 10 WHERE "plan" = 'starter';
--> statement-breakpoint
UPDATE "billing_plans" SET "watch_source_limit" = 20 WHERE "plan" = 'pro';
