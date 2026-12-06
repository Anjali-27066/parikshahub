export type RescoringPersistenceResult =
  | { mode: "queued" | "synchronous" | "none" }
  | { error: "rescoring_database_unavailable" }
  | { error: "rescoring_queue_unavailable"; cause: unknown };

export async function persistRescoring({
  databaseEnabled,
  queuesEnabled,
  enqueue,
  persistSynchronously
}: {
  databaseEnabled: boolean;
  queuesEnabled: boolean;
  enqueue: () => Promise<unknown>;
  persistSynchronously: () => Promise<void>;
}): Promise<RescoringPersistenceResult> {
  if (queuesEnabled) {
    if (!databaseEnabled) {
      return { error: "rescoring_database_unavailable" };
    }

    try {
      await enqueue();
      return { mode: "queued" };
    } catch (cause) {
      return { error: "rescoring_queue_unavailable", cause };
    }
  }

  if (databaseEnabled) {
    await persistSynchronously();
    return { mode: "synchronous" };
  }

  return { mode: "none" };
}
