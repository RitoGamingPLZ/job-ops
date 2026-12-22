-- New plan prices: Free $1 credit (one 80-job search and a few resumes), Starter $15, Pro $40, each
-- paid plan with credit equal to its price. Only rows still at the old defaults change: a credit an
-- admin set by hand is kept, and a plan with a Stripe price keeps the price Stripe charges until
-- an admin pastes a new one.
UPDATE "billing_plans" SET "credit_mills" = 1000, "updated_at" = datetime('now')
WHERE "plan" = 'free' AND "credit_mills" = 500;
--> statement-breakpoint
UPDATE "billing_plans" SET "price_cents" = 1500, "credit_mills" = 15000, "updated_at" = datetime('now')
WHERE "plan" = 'starter' AND "price_cents" = 1000 AND "credit_mills" = 10000 AND "stripe_price_id" IS NULL;
--> statement-breakpoint
UPDATE "billing_plans" SET "price_cents" = 4000, "credit_mills" = 40000, "updated_at" = datetime('now')
WHERE "plan" = 'pro' AND "price_cents" = 2000 AND "credit_mills" = 20000 AND "stripe_price_id" IS NULL;
