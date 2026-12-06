import { describe, expect, it, vi } from "vitest";
import { persistRescoring } from "../apps/api/src/rescore-persistence.js";

describe("rescoring persistence", () => {
  it("queues work without invoking synchronous persistence", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const persistSynchronously = vi.fn().mockResolvedValue(undefined);

    await expect(persistRescoring({
      databaseEnabled: true,
      queuesEnabled: true,
      enqueue,
      persistSynchronously
    })).resolves.toEqual({ mode: "queued" });

    expect(enqueue).toHaveBeenCalledOnce();
    expect(persistSynchronously).not.toHaveBeenCalled();
  });

  it("uses synchronous persistence only when the queue is disabled", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const persistSynchronously = vi.fn().mockResolvedValue(undefined);

    await expect(persistRescoring({
      databaseEnabled: true,
      queuesEnabled: false,
      enqueue,
      persistSynchronously
    })).resolves.toEqual({ mode: "synchronous" });

    expect(persistSynchronously).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses queueing when the database is unavailable", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const persistSynchronously = vi.fn().mockResolvedValue(undefined);

    await expect(persistRescoring({
      databaseEnabled: false,
      queuesEnabled: true,
      enqueue,
      persistSynchronously
    })).resolves.toEqual({ error: "rescoring_database_unavailable" });

    expect(enqueue).not.toHaveBeenCalled();
    expect(persistSynchronously).not.toHaveBeenCalled();
  });

  it("returns queue failures without falling back to direct persistence", async () => {
    const failure = new Error("Redis unavailable");
    const enqueue = vi.fn().mockRejectedValue(failure);
    const persistSynchronously = vi.fn().mockResolvedValue(undefined);

    await expect(persistRescoring({
      databaseEnabled: true,
      queuesEnabled: true,
      enqueue,
      persistSynchronously
    })).resolves.toEqual({
      error: "rescoring_queue_unavailable",
      cause: failure
    });

    expect(persistSynchronously).not.toHaveBeenCalled();
  });
});
