/** Import-free so any recipe schema can reuse it. */
/** Heuristic gate before matching; switch to a linear-time engine (re2) if recipes ever come from untrusted users. */
export function safeRegex(source: string): boolean {
  if (source.length > 500) return false;
  const groups: { complex: boolean }[] = [];
  let inClass = false;
  let unboundedQuantifiers = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "[") inClass = true;
    if (char === "]") inClass = false;
    if (inClass) continue;
    if (char === "*" || char === "+" || (char === "{" && /^\d+,\}/.test(source.slice(i + 1)))) {
      if (++unboundedQuantifiers > 3) return false;
    }
    if (char === "(") groups.push({ complex: false });
    else if (char === ")") {
      const group = groups.pop();
      if (group?.complex && /^(?:[+*?]|\{\d)/.test(source.slice(i + 1))) return false;
      if (group?.complex && groups.length) groups[groups.length - 1].complex = true;
    } else if (
      char === "|" ||
      char === "*" ||
      char === "+" ||
      (char === "?" && source[i - 1] !== "(") ||
      (char === "{" && /^\d/.test(source.slice(i + 1)))
    ) {
      if (groups.length) groups[groups.length - 1].complex = true;
    }
  }
  return true;
}
