CREATE TABLE IF NOT EXISTS "application_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "job_id" text NOT NULL REFERENCES "jobs" ("id") ON DELETE CASCADE,
  "status" text NOT NULL DEFAULT 'queued',
  "platform" text,
  "apply_url" text,
  "form_fingerprint" text,
  "recipe_id" text,
  "recipe_version" integer,
  "review_reasons_json" text NOT NULL DEFAULT '[]',
  "missing_fields_json" text NOT NULL DEFAULT '[]',
  "answers_json" text NOT NULL DEFAULT '[]',
  "skipped_json" text NOT NULL DEFAULT '[]',
  "blockers_json" text NOT NULL DEFAULT '[]',
  "approved_json" text,
  "used_rules_json" text NOT NULL DEFAULT '[]',
  "planner_calls" integer NOT NULL DEFAULT 0,
  "error_code" text,
  "error_message" text,
  "screenshot_key" text,
  "submit_started_at" text,
  "submitted_at" text,
  "confirmed_at" text,
  "created_at" text NOT NULL DEFAULT (datetime('now')),
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_application_attempts_job" ON "application_attempts" ("tenant_id", "user_id", "job_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_application_attempts_status" ON "application_attempts" ("status", "updated_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "application_attempt_steps" (
  "attempt_id" text NOT NULL REFERENCES "application_attempts" ("id") ON DELETE CASCADE,
  "seq" integer NOT NULL,
  "step_index" integer NOT NULL,
  "action" text NOT NULL,
  "field_key" text,
  "source_kind" text,
  "outcome" text NOT NULL,
  PRIMARY KEY ("attempt_id", "seq")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "application_answers" (
  "id" text PRIMARY KEY NOT NULL,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "question_key" text NOT NULL,
  "label" text NOT NULL,
  "control" text NOT NULL,
  "options_json" text NOT NULL DEFAULT '[]',
  "answer" text NOT NULL,
  "ask_every_time" integer NOT NULL DEFAULT 0,
  "created_at" text NOT NULL DEFAULT (datetime('now')),
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_application_answers_scope_question" ON "application_answers" ("tenant_id", "user_id", "question_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "apply_recipes" (
  "id" text PRIMARY KEY NOT NULL,
  "platform" text NOT NULL,
  "scope_kind" text NOT NULL,
  "host" text NOT NULL DEFAULT '',
  "form_fingerprint" text NOT NULL DEFAULT '',
  "version" integer NOT NULL DEFAULT 1,
  "recipe_json" text NOT NULL,
  "created_at" text NOT NULL DEFAULT (datetime('now')),
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_apply_recipes_scope" ON "apply_recipes" ("platform", "scope_kind", "host", "form_fingerprint");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "apply_recipe_patches" (
  "id" text PRIMARY KEY NOT NULL,
  "recipe_id" text NOT NULL REFERENCES "apply_recipes" ("id") ON DELETE CASCADE,
  "rule_key" text NOT NULL,
  "source_hash" text NOT NULL,
  "step_json" text NOT NULL,
  "state" text NOT NULL DEFAULT 'candidate',
  "successes" integer NOT NULL DEFAULT 0,
  "failures" integer NOT NULL DEFAULT 0,
  "tenants_json" text NOT NULL DEFAULT '[]',
  "created_by_tenant" text NOT NULL,
  "previous_recipe_json" text,
  "promoted_at" text,
  "created_at" text NOT NULL DEFAULT (datetime('now')),
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_apply_recipe_patches_rule" ON "apply_recipe_patches" ("recipe_id", "rule_key", "source_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_apply_recipe_patches_state" ON "apply_recipe_patches" ("recipe_id", "state");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "application_preferences" (
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "always_review" integer NOT NULL DEFAULT 0,
  "updated_at" text NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY ("tenant_id", "user_id")
);
