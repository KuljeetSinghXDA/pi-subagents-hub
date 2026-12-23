import { abortable } from "../abortable.js";
import type { AgentRecord } from "../types.js";

/** Sleep abortably, clearing the timer when the caller cancels (fallback only). */
function waitPollTick(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      reject(signal?.reason);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, 50);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wait through queueing and asynchronous startup without cancelling the run. */
export async function waitForRecord(record: AgentRecord, signal?: AbortSignal): Promise<void> {
  while (record.status === "queued" || (record.status === "running" && !record.promise)) {
    const startGate = record.startGate;
    if (startGate !== undefined) {
      await abortable(startGate, signal);
      continue;
    }
    await waitPollTick(signal);
  }
  if (record.promise && record.status !== "paused") await abortable(record.promise, signal);
}

export function consumeTerminalResult(record: AgentRecord): void {
  if (record.status !== "running" && record.status !== "queued" && record.status !== "paused") {
    record.resultConsumed = true;
  }
}
