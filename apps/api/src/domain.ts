export type DistrictPreferences = [string, string, string];

export type Applicant = {
  id: string;
  applicationTime: number;
  districtPreferences: DistrictPreferences;
  accessibility?: "ground_floor" | "scribe" | null;
};

export type Centre = { id: string; district: string; seats: number; groundFloorSeats?: number };

function allocateByPreference(
  applicants: Applicant[],
  centres: Centre[],
  remaining: Map<string, number>,
  groundRemaining: Map<string, number>,
  allocation: Map<string, string>
) {
  const orderedApplicants = [...applicants].sort((a, b) =>
    a.applicationTime - b.applicationTime || a.id.localeCompare(b.id)
  );
  const centresByDistrict = new Map<string, Centre[]>();

  for (const centre of centres) {
    const choices = centresByDistrict.get(centre.district) ?? [];
    choices.push(centre);
    centresByDistrict.set(centre.district, choices);
  }
  for (const choices of centresByDistrict.values()) {
    choices.sort((a, b) => a.id.localeCompare(b.id));
  }

  for (let preferenceRank = 0; preferenceRank < 3; preferenceRank++) {
    for (const applicant of orderedApplicants) {
      if (allocation.has(applicant.id)) continue;

      const needsGround =
        applicant.accessibility === "ground_floor" ||
        applicant.accessibility === "scribe";
      const choices = centresByDistrict.get(applicant.districtPreferences[preferenceRank]) ?? [];
      const centre = choices.find(choice =>
        (remaining.get(choice.id) ?? 0) > 0 &&
        (!needsGround || (groundRemaining.get(choice.id) ?? 0) > 0)
      );

      if (!centre) continue;

      allocation.set(applicant.id, centre.id);
      remaining.set(centre.id, remaining.get(centre.id)! - 1);
      if (needsGround) {
        groundRemaining.set(centre.id, groundRemaining.get(centre.id)! - 1);
      }
    }
  }
}

export function allocateApplicants(applicants: Applicant[], centres: Centre[]) {
  const remaining = new Map(centres.map(c => [c.id, c.seats]));
  const groundRemaining = new Map(centres.map(c => [c.id, c.groundFloorSeats ?? c.seats]));
  const allocation = new Map<string, string>();

  allocateByPreference(applicants, centres, remaining, groundRemaining, allocation);

  return { allocation, remaining, complete: allocation.size === applicants.length };
}

export class PaymentLedger {
  private charges = new Map<string, "success" | "failed">();
  private gatewayEvents = new Set<string>();

  charge(applicantId: string, callbackStatus: "success" | "failed", gatewayEventId?: string) {
    if (gatewayEventId) {
      if (this.gatewayEvents.has(gatewayEventId)) {
        return this.charges.get(applicantId) === "success";
      }
      this.gatewayEvents.add(gatewayEventId);
    }
    if (callbackStatus !== "success") return this.charges.get(applicantId) === "success";
    if (!this.charges.has(applicantId)) this.charges.set(applicantId, "success");
    return true;
  }

}

export type AnswerKey = { version: number; answers: Record<string, number[]>; dropped: string[] };

export function scoreAnswers(
  answers: Record<string, number>,
  key: AnswerKey
) {
  let raw = 0;
  const breakdown: { questionId: string; marks: number; reason: string }[] = [];
  const questionIds = new Set([...Object.keys(answers), ...Object.keys(key.answers), ...key.dropped]);
  for (const questionId of questionIds) {
    const response = Object.prototype.hasOwnProperty.call(answers, questionId) ? answers[questionId] : -1;
    if (key.dropped.includes(questionId)) {
      raw += 1;
      breakdown.push({ questionId, marks: 1, reason: "dropped" });
    } else if (response === -1) {
      breakdown.push({ questionId, marks: 0, reason: "blank" });
    } else if (key.answers[questionId]?.includes(response)) {
      raw += 1;
      breakdown.push({ questionId, marks: 1, reason: "correct" });
    } else {
      raw -= 0.25;
      breakdown.push({ questionId, marks: -0.25, reason: "wrong" });
    }
  }
  return { raw, breakdown };
}

export function normalise(raw: number, shiftMean: number, shiftSd: number, overallMean: number, overallSd: number) {
  if (shiftSd === 0) return Number(overallMean.toFixed(2));
  return Number(((raw - shiftMean) / shiftSd * overallSd + overallMean).toFixed(2));
}

export class ResumableRun {
  private completed = new Set<string>();
  constructor(private items: string[]) {}
  resume(previouslyCompleted: string[] = []) {
    const items = new Set(this.items);
    previouslyCompleted.forEach(id => {
      if (items.has(id)) this.completed.add(id);
    });
  }
  getCompleted() { return [...this.completed]; }
  getRemaining() { return this.items.filter(id => !this.completed.has(id)); }
}

export function uploadKey(batchId: string, seen: Set<string>) {
  if (seen.has(batchId)) return false;
  seen.add(batchId);
  return true;
}

export type SeatAllocation = { allocations: Map<string, string>; remaining: Map<string, number> };


export function reallocateCancelledCentre(
  applicants: Applicant[],
  centres: Centre[],
  cancelledCentreId: string,
  previous: SeatAllocation
) {
  const unaffected = new Map<string, string>();
  const affectedIds: string[] = [];

  for (const [applicantId, centreId] of previous.allocations) {
    if (centreId === cancelledCentreId) {
      affectedIds.push(applicantId);
    } else {
      unaffected.set(applicantId, centreId);
    }
  }

  const applicantById = new Map(
    applicants.map(applicant => [applicant.id, applicant])
  );

  const affected = applicants.filter(applicant => affectedIds.includes(applicant.id));

  const openCentres = centres.filter(
    centre => centre.id !== cancelledCentreId
  );

  const totalRemaining = new Map(
    openCentres.map(centre => [centre.id, centre.seats])
  );

  const groundRemaining = new Map(
    openCentres.map(centre => [
      centre.id,
      centre.groundFloorSeats ?? centre.seats
    ])
  );

  for (const [candidateId, centreId] of unaffected) {
    const candidate = applicantById.get(candidateId);
    if (!candidate || !totalRemaining.has(centreId)) continue;

    totalRemaining.set(
      centreId,
      totalRemaining.get(centreId)! - 1
    );

    const needsGround =
      candidate.accessibility === "ground_floor" ||
      candidate.accessibility === "scribe";

    if (needsGround) {
      groundRemaining.set(
        centreId,
        groundRemaining.get(centreId)! - 1
      );
    }
  }

  const allocations = new Map(unaffected);
  allocateByPreference(
    affected,
    openCentres,
    totalRemaining,
    groundRemaining,
    allocations
  );

  return {
    allocations,
    affectedMoved: affectedIds.filter(
      id => allocations.has(id) &&
        allocations.get(id) !== cancelledCentreId
    ),
    complete: allocations.size === applicants.length
  };
}


export type AttendanceEvent = { candidateId: string; status: "present" | "absent"; receivedAt: number; eventId: string };

export class AttendanceLedger {
  private latest = new Map<string, AttendanceEvent>();
  record(event: AttendanceEvent) {
    const seen = this.latest.get(event.candidateId);
    if (!seen || event.receivedAt > seen.receivedAt ||
      (event.receivedAt === seen.receivedAt && event.eventId.localeCompare(seen.eventId) > 0)) {
      this.latest.set(event.candidateId, event);
    }
  }
  get(candidateId: string) { return this.latest.get(candidateId); }
}

export function isSheetScoreable(attendance: AttendanceEvent | undefined, sheetUploadedAt: number) {
  if (!attendance) return false;
  if (attendance.status === "absent") return false;
  return sheetUploadedAt >= attendance.receivedAt;
}

export type SheetScoringState = {
  status: string;
  ocr_status: string;
  corrupt: boolean;
  review_decision?: string | null;
  review_corrected_text?: string | null;
};

export function hasApprovedCorrection(
  reviewDecision?: string | null,
  correctedText?: string | null
): boolean {
  return (
    reviewDecision === "approved" &&
    typeof correctedText === "string" &&
    correctedText.trim().length > 0
  );
}

export function isSheetBlockedFromScoring(
  sheet: SheetScoringState | undefined
): boolean {
  if (!sheet) return true;

  const approvedCorrection = hasApprovedCorrection(
    sheet.review_decision,
    sheet.review_corrected_text
  );

  return !approvedCorrection && (
    sheet.corrupt === true ||
    sheet.status === "manual_review" ||
    sheet.status === "rejected" ||
    sheet.ocr_status === "manual_review" ||
    sheet.ocr_status === "failed"
  );
}