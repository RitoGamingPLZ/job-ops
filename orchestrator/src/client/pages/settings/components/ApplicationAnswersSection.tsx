import * as api from "@client/api";
import { showErrorToast } from "@client/lib/error-toast";
import { queryKeys } from "@client/lib/queryKeys";
import type { ApplicationSavedAnswer } from "@shared/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const selectClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The answers kept from earlier applications, reused whenever a form asks the same question. */
export function ApplicationAnswersSection() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.apply.answers(),
    queryFn: () => api.listApplicationAnswers(),
  });
  const update = (answers: ApplicationSavedAnswer[]) =>
    queryClient.setQueryData(queryKeys.apply.answers(), answers);
  const remove = useMutation({
    mutationFn: (questionKey: string) => api.deleteApplicationAnswer(questionKey),
    onSuccess: update,
    onError: (error) => showErrorToast(error, "Could not delete the answer"),
  });
  const save = useMutation({
    mutationFn: (answer: ApplicationSavedAnswer) =>
      api.saveApplicationAnswers([
        {
          questionKey: answer.questionKey,
          label: answer.label,
          control: answer.control,
          options: answer.options,
          answer: answer.answer,
          askEveryTime: answer.askEveryTime,
        },
      ]),
    onSuccess: update,
    onError: (error) => showErrorToast(error, "Could not save the answer"),
  });

  const preferencesQuery = useQuery({
    queryKey: queryKeys.apply.preferences(),
    queryFn: () => api.getApplicationPreferences(),
  });
  const savePreferences = useMutation({
    mutationFn: (alwaysReview: boolean) => api.saveApplicationPreferences({ alwaysReview }),
    onSuccess: (preferences) =>
      queryClient.setQueryData(queryKeys.apply.preferences(), preferences),
    onError: (error) => showErrorToast(error, "Could not save the setting"),
  });

  const answers = query.data ?? [];
  return (
    <div className="space-y-4">
      <label className="flex items-start gap-3 rounded-md border border-border/60 p-3 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={preferencesQuery.data?.alwaysReview ?? false}
          disabled={preferencesQuery.isLoading || savePreferences.isPending}
          onChange={(event) => savePreferences.mutate(event.target.checked)}
        />
        <span>
          <span className="font-medium">Review every application before it is sent</span>
          <span className="block text-muted-foreground">
            Without this, an application through a form you have used before, with nothing new or
            written for you, is submitted without stopping.
          </span>
        </span>
      </label>
      <p className="text-sm text-muted-foreground">
        Answers you gave while applying. They are filled in automatically when another form asks the
        same question. Mark an answer &ldquo;ask every time&rdquo; to review it before each
        application instead.
      </p>
      {query.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : answers.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 p-4 text-sm text-muted-foreground">
          Nothing saved yet. Answers appear here after the first application asks you a question.
        </p>
      ) : (
        <ul className="divide-y divide-border/50 rounded-md border border-border/60">
          {answers.map((answer) => (
            <AnswerRow
              key={answer.questionKey}
              answer={answer}
              onSave={(next) => save.mutate(next)}
              onDelete={() => remove.mutate(answer.questionKey)}
              busy={save.isPending || remove.isPending}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function AnswerRow({
  answer,
  onSave,
  onDelete,
  busy,
}: {
  answer: ApplicationSavedAnswer;
  onSave: (answer: ApplicationSavedAnswer) => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const [value, setValue] = useState(answer.answer);
  const [askEvery, setAskEvery] = useState(answer.askEveryTime);
  const dirty = value.trim() !== answer.answer || askEvery !== answer.askEveryTime;
  const id = `saved-answer-${answer.questionKey}`;
  return (
    <li className="space-y-2 p-3">
      <label htmlFor={id} className="text-sm font-medium">
        {answer.label}
      </label>
      {answer.options.length ? (
        <select
          id={id}
          className={selectClass}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        >
          {!answer.options.includes(value) && <option value={value}>{value}</option>}
          {answer.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <Input id={id} value={value} onChange={(event) => setValue(event.target.value)} />
      )}
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={askEvery}
            onChange={(event) => setAskEvery(event.target.checked)}
          />
          Ask me every time
        </label>
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={!dirty || !value.trim() || busy}
            onClick={() => onSave({ ...answer, answer: value.trim(), askEveryTime: askEvery })}
          >
            Save
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={onDelete}
            aria-label={`Delete answer: ${answer.label}`}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </li>
  );
}
