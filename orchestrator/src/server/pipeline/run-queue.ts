/**
 * The server-wide limit on searches running at once. Extra searches wait here in arrival order.
 * Each user can have only one search running or waiting (the orchestrator refuses a second), so
 * arrival order is also fair between users. Tickets carry no tenant data.
 */
export interface RunSlot {
  /** True when the slot was free at once. */
  readonly immediate: boolean;
  /** Resolves true when the slot is granted, false when the wait was cancelled. */
  readonly granted: Promise<boolean>;
  /** Gives the slot back, or leaves the queue. Safe to call more than once. */
  release(): void;
  /** Leaves the queue if still waiting; does nothing once the slot is held. */
  cancelWait(): void;
}

let running = 0;
const waiting: Array<() => void> = [];

export function readMaxConcurrentPipelines(): number {
  const parsed = Number.parseInt(process.env.MAX_CONCURRENT_PIPELINES ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
}

function startWaiting(): void {
  while (waiting.length > 0 && running < readMaxConcurrentPipelines()) waiting.shift()?.();
}

export function requestRunSlot(): RunSlot {
  let held = false;
  let done = false;
  let resolve: (granted: boolean) => void = () => {};
  const granted = new Promise<boolean>((settle) => {
    resolve = settle;
  });
  const take = () => {
    held = true;
    running += 1;
    resolve(true);
  };
  const immediate = waiting.length === 0 && running < readMaxConcurrentPipelines();
  if (immediate) take();
  else waiting.push(take);

  const release = () => {
    if (done) return;
    done = true;
    if (held) {
      running -= 1;
      startWaiting();
      return;
    }
    const position = waiting.indexOf(take);
    if (position >= 0) waiting.splice(position, 1);
    resolve(false);
  };

  return {
    immediate,
    granted,
    release,
    cancelWait() {
      if (!held) release();
    },
  };
}

/** Searches holding a slot, across every workspace. */
export function getRunningSlotCount(): number {
  return running;
}
