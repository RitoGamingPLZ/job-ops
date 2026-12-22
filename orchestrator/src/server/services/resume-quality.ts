/**
 * Deterministic quality checks around the tailoring model: what counts as relevant to a job,
 * whether rewritten text is still backed by the candidate's own facts, and which of their skills
 * the job asks for. None of this calls a model.
 */

// Words that appear in almost every posting and duty, so they say nothing about relevance.
const STOPWORDS = new Set(
  (
    "a about across all also an and any are as at be been being best both but by can could do " +
    "does each etc for from get had has have having help helping her here his how i if in " +
    "including into is it its join looking make may me more most must my new no not of on one " +
    "or other our out over own per role same she should so some such team than that the their " +
    "them then there these they this those through to too under up us use used using very was " +
    "we well were what when where which while who will with within work worked working would " +
    "year years you your"
  ).split(" "),
);

/** The distinct meaningful words of a text, with plurals folded together. */
export function relevanceTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z0-9+#]+(?:\.[a-z0-9]+)*/g) ?? []) {
    if (STOPWORDS.has(word)) continue;
    terms.add(
      word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word,
    );
  }
  return terms;
}

/** How many of the job's terms a piece of candidate text covers. Repeating a word adds nothing. */
export function relevanceScorer(jobDescription: string): (text: string) => number {
  const wanted = relevanceTerms(jobDescription);
  return (text) => {
    let score = 0;
    for (const term of relevanceTerms(text)) if (wanted.has(term)) score++;
    return score;
  };
}

const NUMBER_WORDS: Record<string, string> = {
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  fifteen: "15",
  twenty: "20",
  thirty: "30",
  fifty: "50",
  hundred: "100",
  dozen: "12",
};

/** Every quantity a text states, written one way: "1,200", "40%", "2k", "three". */
function quantities(text: string): string[] {
  const normalized = text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  const found: string[] = [];
  for (const match of normalized.matchAll(/(\d+(?:\.\d+)?)\s?(%|percent\b|k\b|m\b|bn\b|x\b)?/g)) {
    const unit = match[2] === "percent" ? "%" : (match[2] ?? "");
    found.push(`${match[1]}${unit}`);
  }
  for (const word of normalized.match(/[a-z]+/g) ?? []) {
    if (NUMBER_WORDS[word]) found.push(NUMBER_WORDS[word]);
  }
  return found;
}

/**
 * Whether every figure in `rewrite` is stated in the facts it was written from. An invented
 * percentage, head count or number of years is the most damaging thing a rewrite can add.
 */
export function figuresAreGrounded(rewrite: string, sources: readonly string[]): boolean {
  const known = new Set<string>();
  for (const quantity of quantities(sources.join("\n"))) {
    known.add(quantity);
    // "40%" in the source also backs a bare "40"; the reverse does not hold.
    known.add(quantity.replace(/[^\d.]+$/, ""));
  }
  return quantities(rewrite).every((quantity) => known.has(quantity));
}

/** The sentences of `text` whose figures the facts support. */
export function groundedSentences(text: string, sources: readonly string[]): string {
  return text
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => figuresAreGrounded(sentence, sources))
    .join(" ");
}

const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the job names this skill as a whole word or phrase. */
export function jobMentions(jobDescription: string, skill: string): boolean {
  const name = skill.trim();
  if (!name) return false;
  // Very short names ("Go", "R") are ordinary words in other casings.
  const flags = name.length <= 2 ? "" : "i";
  return new RegExp(`(?<![A-Za-z0-9+#])${escapePattern(name)}(?![A-Za-z0-9+#])`, flags).test(
    jobDescription,
  );
}

/**
 * A skill group's keywords for this job: the ones the job names come first, including any the
 * model left out (they are the candidate's own), then the model's other picks in its order.
 */
export function coverJobSkills(
  jobDescription: string,
  owned: readonly string[],
  picked: readonly string[],
  limit: number | null,
): string[] {
  const named = new Set(owned.filter((keyword) => jobMentions(jobDescription, keyword)));
  const ordered = [
    ...picked.filter((keyword) => named.has(keyword)),
    ...[...named].filter((keyword) => !picked.includes(keyword)),
    ...picked.filter((keyword) => !named.has(keyword)),
  ];
  return limit && limit > 0 ? ordered.slice(0, limit) : ordered;
}
