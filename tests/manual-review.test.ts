import { describe, expect, it } from "vitest";
import {
  hasApprovedCorrection,
  isSheetBlockedFromScoring
} from "../apps/api/src/domain.js";

describe("Manual review scoring eligibility", () => {
  it("requires non-empty corrected text for approval", () => {
    expect(hasApprovedCorrection("approved", "Corrected OCR text")).toBe(true);
    expect(hasApprovedCorrection("approved", "")).toBe(false);
    expect(hasApprovedCorrection("approved", "   ")).toBe(false);
    expect(hasApprovedCorrection("rejected", "Corrected OCR text")).toBe(false);
  });

  it("blocks a missing sheet", () => {
    expect(isSheetBlockedFromScoring(undefined)).toBe(true);
  });

  it("blocks sheets requiring manual review", () => {
    expect(isSheetBlockedFromScoring({
      status: "manual_review",
      ocr_status: "manual_review",
      corrupt: false
    })).toBe(true);
  });

  it("blocks failed OCR without an approved correction", () => {
    expect(isSheetBlockedFromScoring({
      status: "manual_review",
      ocr_status: "failed",
      corrupt: false
    })).toBe(true);
  });

  it("blocks corrupt and rejected sheets", () => {
    expect(isSheetBlockedFromScoring({
      status: "received",
      ocr_status: "completed",
      corrupt: true
    })).toBe(true);

    expect(isSheetBlockedFromScoring({
      status: "rejected",
      ocr_status: "completed",
      corrupt: false
    })).toBe(true);
  });

  it("allows a sheet with an approved non-empty correction", () => {
    expect(isSheetBlockedFromScoring({
      status: "approved",
      ocr_status: "completed",
      corrupt: false,
      review_decision: "approved",
      review_corrected_text: "Human corrected answer text"
    })).toBe(false);
  });

  it("does not allow approval with blank corrected text", () => {
    expect(isSheetBlockedFromScoring({
      status: "manual_review",
      ocr_status: "failed",
      corrupt: false,
      review_decision: "approved",
      review_corrected_text: "   "
    })).toBe(true);
  });
});