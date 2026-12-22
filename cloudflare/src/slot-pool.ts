/**
 * A fixed number of numbered slots handed out first come, first served. Each slot stands for one
 * scraper container instance running one scrape at a time, so the pool size is also the most
 * scrapes of a source that can be in flight across every user. Callers take a slot per search
 * term, which interleaves concurrent searches instead of letting one run hold a source.
 *
 * In memory on purpose: it lives in the single AppStore object that issues every scrape.
 */
export interface Slot {
  index: number;
  release(): void;
}

export function createSlotPool(size: number) {
  const free = Array.from({ length: size }, (_, index) => index);
  const waiting: Array<(index: number) => void> = [];

  const slot = (index: number): Slot => {
    let released = false;
    return {
      index,
      release() {
        if (released) return;
        released = true;
        const next = waiting.shift();
        if (next) next(index);
        else free.push(index);
      },
    };
  };

  return {
    async acquire(): Promise<Slot> {
      const index = free.shift();
      if (index !== undefined) return slot(index);
      return slot(await new Promise<number>((resolve) => waiting.push(resolve)));
    },
  };
}

/** How many containers of one extractor may scrape at once. */
export function extractorPoolSize(manifestId: string, jobspyPoolSize: string | undefined): number {
  // Only JobSpy is used enough to need more than one; the others stay at a single instance.
  if (manifestId !== "jobspy") return 1;
  const parsed = Number.parseInt(jobspyPoolSize ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10) : 4;
}
