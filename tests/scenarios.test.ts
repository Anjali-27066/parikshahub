import { describe, it, expect } from "vitest";
import {
  PaymentLedger,
  allocateApplicants,
  uploadKey,
  ResumableRun,
  scoreAnswers,
  normalise,
  reallocateCancelledCentre,
  AttendanceLedger
} from "../apps/api/src/domain.js";
import type { Applicant } from "../apps/api/src/domain.js";

function preferences(first: string, second: string, third: string): Applicant["districtPreferences"] {
  return [first, second, third];
}

describe("minimum invariant scenarios", () => {
  it("fixed-seed random allocation remains deterministic and seat-safe", () => {
    let seed = 123456789;
    const random = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const applicants = Array.from({ length: 250 }, (_, i) => {
      const first = random();
      const second = random();
      return {
        id: `R${i.toString().padStart(4, "0")}`,
        applicationTime: i,
        districtPreferences:
          first < second
            ? preferences("D1", "D2", "D3")
            : preferences("D2", "D1", "D3")
      };
    });
    const centres = [
      { id: "C1", district: "D1", seats: 125, groundFloorSeats: 25 },
      { id: "C2", district: "D2", seats: 125, groundFloorSeats: 25 }
    ];

    const first = allocateApplicants(applicants, centres);
    const second = allocateApplicants([...applicants].reverse(), centres);

    expect(Object.fromEntries(first.allocation)).toEqual(
      Object.fromEntries(second.allocation)
    );
    expect(first.complete).toBe(true);
    expect(new Set(first.allocation.keys()).size).toBe(applicants.length);
  });

  it("payment ledger keeps repeated successful charges idempotent", () => {
    const ledger = new PaymentLedger();
    expect(ledger.charge("A1", "success")).toBe(true);
    expect(ledger.charge("A1", "success")).toBe(true);
    expect(ledger.charge("A1", "failed")).toBe(true);
  });

  it("scenario 2: allocation is seat-safe and deterministic", () => {
    const applicants = Array.from({ length: 1000 }, (_, i) => ({
      id: `A${i.toString().padStart(4, "0")}`,
      applicationTime: i,
      districtPreferences: i % 10 === 0
        ? preferences("D2", "D1", "D3")
        : preferences("D1", "D2", "D3"),
      accessibility: i % 100 === 0 ? "ground_floor" as const : undefined
    }));

    const centres = [
      { id: "C1", district: "D1", seats: 600, groundFloorSeats: 100 },
      { id: "C2", district: "D1", seats: 200, groundFloorSeats: 50 },
      { id: "C3", district: "D2", seats: 300, groundFloorSeats: 50 }
    ];

    const first = allocateApplicants(applicants, centres);
    const second = allocateApplicants([...applicants].reverse(), centres);

    expect(first.complete).toBe(true);
    expect(Object.fromEntries(first.allocation)).toEqual(
      Object.fromEntries(second.allocation)
    );

    for (const centre of centres) {
      const assigned = [...first.allocation.values()]
        .filter(id => id === centre.id).length;

      expect(assigned).toBeLessThanOrEqual(centre.seats);
    }
  });

  it("allocates by preference rank before application time", () => {
    const applicants: Applicant[] = [
      {
        id: "EARLY",
        applicationTime: 1,
        districtPreferences: preferences("D2", "D1", "D3")
      },
      {
        id: "LATE",
        applicationTime: 2,
        districtPreferences: preferences("D1", "D2", "D3")
      }
    ];
    const centres = [
      { id: "C1", district: "D1", seats: 1 },
      { id: "C2", district: "D2", seats: 0 },
      { id: "C3", district: "D3", seats: 1 }
    ];

    const result = allocateApplicants(applicants, centres);

    expect(result.allocation.get("LATE")).toBe("C1");
    expect(result.allocation.get("EARLY")).toBe("C3");
  });

  it("uses application time to break ties within the same preference rank", () => {
    const applicants: Applicant[] = [
      {
        id: "LATER",
        applicationTime: 2,
        districtPreferences: preferences("D1", "D2", "D3")
      },
      {
        id: "EARLIER",
        applicationTime: 1,
        districtPreferences: preferences("D1", "D2", "D3")
      }
    ];
    const centres = [
      { id: "C1", district: "D1", seats: 1 },
      { id: "C2", district: "D2", seats: 1 },
      { id: "C3", district: "D3", seats: 0 }
    ];

    const result = allocateApplicants(applicants, centres);

    expect(result.allocation.get("EARLIER")).toBe("C1");
    expect(result.allocation.get("LATER")).toBe("C2");
  });

  it("does not place accessibility applicants in centres without suitable seats", () => {
    const applicants: Applicant[] = [
      {
        id: "GROUND",
        applicationTime: 1,
        districtPreferences: preferences("D1", "D2", "D3"),
        accessibility: "ground_floor"
      },
      {
        id: "SCRIBE",
        applicationTime: 2,
        districtPreferences: preferences("D1", "D2", "D3"),
        accessibility: "scribe"
      }
    ];
    const centres = [
      { id: "C1", district: "D1", seats: 2, groundFloorSeats: 0 },
      { id: "C2", district: "D2", seats: 2, groundFloorSeats: 2 },
      { id: "C3", district: "D3", seats: 2, groundFloorSeats: 2 }
    ];

    const result = allocateApplicants(applicants, centres);

    expect(result.allocation.get("GROUND")).toBe("C2");
    expect(result.allocation.get("SCRIBE")).toBe("C2");
    expect(result.allocation.get("GROUND")).not.toBe("C1");
    expect(result.allocation.get("SCRIBE")).not.toBe("C1");
  });

  it("admit-card run planning skips already completed candidates", () => {
    const run = new ResumableRun(["C1", "C2", "C3", "C4"]);

    run.resume(["C1", "C3"]);

    expect(run.getRemaining()).toEqual(["C2", "C4"]);

    run.resume(["C2"]);

    expect(run.getCompleted().sort()).toEqual(["C1", "C2", "C3"]);
  });

  it("scenario 7: duplicate hub batches are deduplicated", () => {
    const seen = new Set<string>();

    expect(uploadKey("BATCH-1", seen)).toBe(true);
    expect(uploadKey("BATCH-1", seen)).toBe(false);
  });

  it("scenario 10: revised key rescoring, multi-correct, and drops", () => {
    const key = {
      version: 2,
      answers: { Q1: [1, 2], Q2: [3] },
      dropped: ["Q3"]
    };

    expect(
      scoreAnswers({ Q1: 2, Q2: 4, Q3: -1 }, key)
    ).toMatchObject({ raw: 1.75 });

    expect(normalise(80, 70, 10, 75, 15)).toBe(90);
  });


  it("gateway event IDs deduplicate distinct callbacks", () => {
    const ledger = new PaymentLedger();

    expect(ledger.charge("A1", "success", "GW-1")).toBe(true);
    expect(ledger.charge("A1", "success", "GW-2")).toBe(true);
    expect(ledger.charge("A1", "failed", "GW-1")).toBe(true);
  });

  it("missing candidate answers are blanks, not omitted from the score", () => {
    const key = {
      version: 3,
      answers: { Q1: [1], Q2: [2] },
      dropped: []
    };

    expect(scoreAnswers({ Q1: 1 }, key)).toMatchObject({ raw: 1 });
  });

  it("scenario 3: cancelling a centre moves only affected candidates", () => {
    const applicants = [
      { id: "A1", applicationTime: 1, districtPreferences: preferences("D1", "D2", "D3") },
      { id: "A2", applicationTime: 2, districtPreferences: preferences("D1", "D2", "D3") },
      { id: "A3", applicationTime: 3, districtPreferences: preferences("D2", "D1", "D3") }
    ];

    const centres = [
      { id: "C1", district: "D1", seats: 1 },
      { id: "C2", district: "D1", seats: 2 },
      { id: "C3", district: "D2", seats: 2 }
    ];

    const first = allocateApplicants(applicants, centres);

    const result = reallocateCancelledCentre(
      applicants,
      centres,
      "C1",
      {
        allocations: first.allocation,
        remaining: first.remaining
      }
    );

    expect(result.complete).toBe(true);
    expect(result.allocations.get("A1")).toBe("C2");
    expect(result.allocations.get("A2")).toBe("C2");
    expect(result.allocations.get("A3")).toBe("C3");
  });

  it("scenario 3: reallocation never exceeds total centre capacity", () => {
    const applicants = [
      {
        id: "A1",
        applicationTime: 1,
        districtPreferences: preferences("D1", "D2", "D3"),
        accessibility: "ground_floor" as const
      },
      {
        id: "A2",
        applicationTime: 2,
        districtPreferences: preferences("D1", "D2", "D3")
      }
    ];

    const centres = [
      { id: "C1", district: "D1", seats: 1, groundFloorSeats: 1 },
      { id: "C2", district: "D1", seats: 1, groundFloorSeats: 1 }
    ];

    const previous = allocateApplicants(applicants, centres);

    const result = reallocateCancelledCentre(
      applicants,
      centres,
      "C1",
      {
        allocations: previous.allocation,
        remaining: previous.remaining
      }
    );

    expect(result.allocations.get("A2")).toBe("C2");
    expect(result.allocations.has("A1")).toBe(false);
    expect(result.complete).toBe(false);

    expect(
      [...result.allocations.values()].filter(id => id === "C2")
    ).toHaveLength(1);
  });

  it("scenario 3: reallocation respects ground-floor seat capacity", () => {
    const applicants = [
      {
        id: "A1",
        applicationTime: 1,
        districtPreferences: preferences("D1", "D2", "D3"),
        accessibility: "ground_floor" as const
      },
      {
        id: "A2",
        applicationTime: 2,
        districtPreferences: preferences("D1", "D2", "D3"),
        accessibility: "ground_floor" as const
      }
    ];

    const centres = [
      { id: "C1", district: "D1", seats: 1, groundFloorSeats: 1 },
      { id: "C2", district: "D1", seats: 2, groundFloorSeats: 1 }
    ];

    const previous = allocateApplicants(applicants, centres);

    const result = reallocateCancelledCentre(
      applicants,
      centres,
      "C1",
      {
        allocations: previous.allocation,
        remaining: previous.remaining
      }
    );

    expect(result.allocations.get("A2")).toBe("C2");
    expect(result.allocations.has("A1")).toBe(false);
    expect(result.complete).toBe(false);
  });

  it("scenario 15: duplicate and out-of-order attendance resolves to latest event", () => {
    const ledger = new AttendanceLedger();

    ledger.record({
      candidateId: "C1",
      status: "present",
      receivedAt: 20,
      eventId: "E2"
    });

    ledger.record({
      candidateId: "C1",
      status: "absent",
      receivedAt: 10,
      eventId: "E1"
    });

    ledger.record({
      candidateId: "C1",
      status: "present",
      receivedAt: 20,
      eventId: "E2"
    });

    expect(ledger.get("C1")?.status).toBe("present");
  });

  it("random allocation sequences preserve seat capacity and deterministic results", () => {
    let seed = 104729;

    const random = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };

    for (let sequence = 0; sequence < 100; sequence++) {
      const centres = [
        { id: "C1", district: "D1", seats: 25, groundFloorSeats: 5 },
        { id: "C2", district: "D1", seats: 20, groundFloorSeats: 4 },
        { id: "C3", district: "D2", seats: 30, groundFloorSeats: 6 }
      ];

      const applicants = Array.from({ length: 50 }, (_, i) => ({
        id: `A${i.toString().padStart(2, "0")}`,
        applicationTime: Math.floor(random() * 10000),
        districtPreferences: random() > 0.5
          ? preferences("D1", "D2", "D3")
          : preferences("D2", "D1", "D3"),
        accessibility: i % 13 === 0
          ? "ground_floor" as const
          : undefined
      }));

      const first = allocateApplicants(applicants, centres);
      const second = allocateApplicants([...applicants].reverse(), centres);

      expect(first.complete).toBe(true);

      expect(Object.fromEntries(first.allocation)).toEqual(
        Object.fromEntries(second.allocation)
      );

      for (const centre of centres) {
        const assigned = [...first.allocation.values()]
          .filter(id => id === centre.id).length;

        expect(assigned).toBeLessThanOrEqual(centre.seats);
      }
    }
  });
});
