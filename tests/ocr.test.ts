import { describe, expect, it } from "vitest";
import { ocrImageExtension } from "../apps/api/src/ocr.js";

describe("OCR image support", () => {
  it("maps supported image types and leaves PDFs for manual review", () => {
    expect(ocrImageExtension("image/jpeg")).toBe("jpg");
    expect(ocrImageExtension("image/png")).toBe("png");
    expect(ocrImageExtension("image/tiff")).toBe("tif");
    expect(ocrImageExtension("image/webp")).toBe("webp");
    expect(ocrImageExtension("application/pdf")).toBeUndefined();
  });
});
