import { describe, expect, it } from "vitest";
import { inflateSync } from "node:zlib";
import sharp from "sharp";
import { admitCardFields, createAdmitCard } from "../apps/api/src/admit-card.js";

const cardData = {
  id: "CAND-1001",
  application_number: "APP-CAND-1001",
  name: "Test Candidate",
  date_of_birth: "2001-02-03",
  centre_id: "CENTRE-7",
  centre_name: "Saptagiri Government College",
  centre_address: "12 Examination Road",
  centre_city: "Vijayawada",
  centre_state: "Andhra Pradesh",
  centre_postal_code: "520001",
  exam_date: "2026-03-10",
  shift_id: "SHIFT-2",
  shift_name: "Morning Shift",
  reporting_time: "08:30:00",
  exam_start_time: "09:30:00",
  exam_end_time: "12:30:00",
  allocation_version: "2",
  photo: null,
  verification_url: "http://localhost:4000/api/admit-cards/verify/test-token"
};

function pdfText(pdf: Buffer): string {
  const source = pdf.toString("latin1");
  const pattern = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const streams: string[] = [];

  for (const match of source.matchAll(pattern)) {
    if (match[1].includes("/FlateDecode")) {
      streams.push(inflateSync(Buffer.from(match[2], "latin1")).toString("latin1"));
    }
  }

  return streams.join("\n")
    .split("TJ")
    .map(textArray => [...textArray.matchAll(/<([a-f0-9]+)>/gi)]
      .map(match => Buffer.from(match[1], "hex").toString("ascii"))
      .join(""))
    .join("\n");
}

describe("admit-card rendering", () => {
  it("includes the allocated shift schedule and full centre location", () => {
    expect(Object.fromEntries(admitCardFields(cardData))).toMatchObject({
      "Examination Date": "2026-03-10",
      "Shift": "Morning Shift",
      "Shift ID": "SHIFT-2",
      "Reporting Time": "08:30",
      "Examination Time": "09:30 to 12:30",
      "Examination Centre": "Saptagiri Government College",
      "Centre ID": "CENTRE-7",
      "Centre Address": "12 Examination Road",
      "City": "Vijayawada",
      "State": "Andhra Pradesh",
      "Postal Code": "520001"
    });
  });

  it("includes the application number and embeds the candidate photo and verification QR", async () => {
    const photo = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 30, g: 90, b: 160 }
      }
    }).png().toBuffer();
    const pdf = await createAdmitCard({ ...cardData, photo });
    const text = pdfText(pdf).replace(/\s+/g, " ");

    expect(text).toContain("APP-CAND-1001");
    expect(text).toContain("Scan to verify this admit card");
    expect(text).toContain(cardData.verification_url);
    expect(pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("formats PostgreSQL date values without truncating the year", () => {
    const fields = Object.fromEntries(admitCardFields({
      ...cardData,
      date_of_birth: new Date(2001, 3, 27),
      exam_date: new Date(2026, 2, 10)
    }));

    expect(fields["Date of Birth"]).toBe("2001-04-27");
    expect(fields["Examination Date"]).toBe("2026-03-10");
  });

  it("writes the allocated shift and centre details into the PDF content", async () => {
    const pdf = await createAdmitCard(cardData);
    const text = pdfText(pdf).replace(/\s+/g, " ");

    for (const value of [
      "2026-03-10",
      "Morning Shift",
      "08:30",
      "09:30 to 12:30",
      "Saptagiri Government College",
      "12 Examination Road",
      "Vijayawada",
      "Andhra Pradesh",
      "520001"
    ]) {
      expect(text).toContain(value);
    }
  });

  it("generates a PDF and handles legacy allocations without details", async () => {
    const pdf = await createAdmitCard({
      ...cardData,
      centre_name: null,
      centre_address: null,
      centre_city: null,
      centre_state: null,
      centre_postal_code: null,
      exam_date: null,
      shift_name: null,
      reporting_time: null,
      exam_start_time: null,
      exam_end_time: null
    });

    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.byteLength).toBeGreaterThan(0);
    expect(pdfText(pdf)).toContain("Photo not uploaded");
    expect(Object.fromEntries(admitCardFields({
      ...cardData,
      centre_name: null,
      centre_address: null,
      centre_city: null,
      centre_state: null,
      centre_postal_code: null,
      exam_date: null,
      shift_name: null,
      reporting_time: null,
      exam_start_time: null,
      exam_end_time: null
    }))).toMatchObject({
      "Examination Date": "Not provided",
      "Examination Centre": "CENTRE-7",
      "Centre Address": "Not provided",
      "Shift": "Not provided"
    });
  });
});
