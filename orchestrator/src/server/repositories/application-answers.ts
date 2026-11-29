import { randomUUID } from "node:crypto";
import { db, schema } from "@server/db";
import { getRequiredUserScope, requiredUserScopeFilter } from "@server/tenancy/private-scope";
import type { ApplicationAnswerInput, ApplicationSavedAnswer } from "@shared/types";
import { and, eq } from "drizzle-orm";

const { applicationAnswers } = schema;

function parseOptions(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/** The caller's saved answers (the per-user answer bank). */
export function listApplicationAnswers(): ApplicationSavedAnswer[] {
  return db
    .select()
    .from(applicationAnswers)
    .where(requiredUserScopeFilter(applicationAnswers))
    .orderBy(applicationAnswers.label)
    .all()
    .map((row) => ({
      questionKey: row.questionKey,
      label: row.label,
      control: row.control as ApplicationSavedAnswer["control"],
      options: parseOptions(row.optionsJson),
      answer: row.answer,
      askEveryTime: row.askEveryTime,
      updatedAt: row.updatedAt,
    }));
}

/** Insert or replace answers by question key. A blank answer removes the saved one. */
export function saveApplicationAnswers(inputs: ApplicationAnswerInput[]): void {
  const { tenantId, userId } = getRequiredUserScope();
  const now = new Date().toISOString();
  for (const input of inputs) {
    if (!input.answer.trim()) {
      deleteApplicationAnswer(input.questionKey);
      continue;
    }
    const values = {
      label: input.label,
      control: input.control,
      optionsJson: JSON.stringify(input.options ?? []),
      answer: input.answer.trim(),
      askEveryTime: input.askEveryTime ?? false,
      updatedAt: now,
    };
    db.insert(applicationAnswers)
      .values({
        id: randomUUID(),
        tenantId,
        userId,
        questionKey: input.questionKey,
        createdAt: now,
        ...values,
      })
      .onConflictDoUpdate({
        target: [
          applicationAnswers.tenantId,
          applicationAnswers.userId,
          applicationAnswers.questionKey,
        ],
        set: values,
      })
      .run();
  }
}

export function deleteApplicationAnswer(questionKey: string): void {
  db.delete(applicationAnswers)
    .where(
      and(
        requiredUserScopeFilter(applicationAnswers),
        eq(applicationAnswers.questionKey, questionKey),
      ),
    )
    .run();
}
