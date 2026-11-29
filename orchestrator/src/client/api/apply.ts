import type {
  ApplicationAnswerInput,
  ApplicationAttempt,
  ApplicationPreferences,
  ApplicationSavedAnswer,
} from "@shared/types";
import { fetchApi, fetchBlobApi } from "./core";

const base = "/apply";

export async function startApplication(jobId: string): Promise<ApplicationAttempt> {
  return fetchApi<ApplicationAttempt>(`${base}/jobs/${encodeURIComponent(jobId)}/attempts`, {
    method: "POST",
  });
}

export async function getLatestApplication(jobId: string): Promise<ApplicationAttempt | null> {
  return fetchApi<ApplicationAttempt | null>(
    `${base}/jobs/${encodeURIComponent(jobId)}/attempts/latest`,
  );
}

export async function answerApplication(
  attemptId: string,
  answers: ApplicationAnswerInput[],
): Promise<ApplicationAttempt> {
  return fetchApi<ApplicationAttempt>(`${base}/attempts/${encodeURIComponent(attemptId)}/answers`, {
    method: "POST",
    body: JSON.stringify({ answers }),
  });
}

export async function approveApplication(
  attemptId: string,
  edits: Record<string, string>,
): Promise<ApplicationAttempt> {
  return fetchApi<ApplicationAttempt>(`${base}/attempts/${encodeURIComponent(attemptId)}/approve`, {
    method: "POST",
    body: JSON.stringify({ edits }),
  });
}

export async function cancelApplication(attemptId: string): Promise<ApplicationAttempt> {
  return fetchApi<ApplicationAttempt>(`${base}/attempts/${encodeURIComponent(attemptId)}/cancel`, {
    method: "POST",
  });
}

export async function getApplicationScreenshot(attemptId: string): Promise<Blob> {
  return fetchBlobApi(`${base}/attempts/${encodeURIComponent(attemptId)}/screenshot`, {
    cache: "no-store",
  });
}

export async function listApplicationAnswers(): Promise<ApplicationSavedAnswer[]> {
  return fetchApi<ApplicationSavedAnswer[]>(`${base}/answers`);
}

export async function saveApplicationAnswers(
  answers: ApplicationAnswerInput[],
): Promise<ApplicationSavedAnswer[]> {
  return fetchApi<ApplicationSavedAnswer[]>(`${base}/answers`, {
    method: "PUT",
    body: JSON.stringify({ answers }),
  });
}

export async function deleteApplicationAnswer(
  questionKey: string,
): Promise<ApplicationSavedAnswer[]> {
  return fetchApi<ApplicationSavedAnswer[]>(`${base}/answers/${encodeURIComponent(questionKey)}`, {
    method: "DELETE",
  });
}

export async function getApplicationPreferences(): Promise<ApplicationPreferences> {
  return fetchApi<ApplicationPreferences>(`${base}/preferences`);
}

export async function saveApplicationPreferences(
  preferences: ApplicationPreferences,
): Promise<ApplicationPreferences> {
  return fetchApi<ApplicationPreferences>(`${base}/preferences`, {
    method: "PUT",
    body: JSON.stringify(preferences),
  });
}

export interface ApplyRecipePromotion {
  id: string;
  platform: string;
  host: string;
  fingerprint: string;
  label: string;
  source: { kind: string; [key: string]: unknown };
  successes: number;
  failures: number;
  promotedAt: string | null;
}

export async function listApplyRecipePromotions(): Promise<ApplyRecipePromotion[]> {
  return fetchApi<ApplyRecipePromotion[]>("/admin/apply-recipes/promotions");
}

export async function revertApplyRecipePromotion(id: string): Promise<ApplyRecipePromotion[]> {
  return fetchApi<ApplyRecipePromotion[]>(
    `/admin/apply-recipes/promotions/${encodeURIComponent(id)}/revert`,
    { method: "POST" },
  );
}
