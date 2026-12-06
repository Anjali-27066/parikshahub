import PDFDocument from "pdfkit";
import QRCode from "qrcode";

export type CandidateCardData = {
  id: string;
  application_number: string | null;
  name: string | null;
  date_of_birth: string | Date | null;
  centre_id: string | null;
  centre_name: string | null;
  centre_address: string | null;
  centre_city: string | null;
  centre_state: string | null;
  centre_postal_code: string | null;
  exam_date: string | Date | null;
  shift_id: string | null;
  shift_name: string | null;
  reporting_time: string | null;
  exam_start_time: string | null;
  exam_end_time: string | null;
  allocation_version: string | null;
  photo: Buffer | null;
  verification_url: string;
};

function displayDate(value: string | Date | null): string {
  if (!value) return "Not provided";
  if (value instanceof Date) {
    const year = String(value.getFullYear()).padStart(4, "0");
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return value.slice(0, 10);
}

function displayTime(value: string | null): string {
  return value ? value.slice(0, 5) : "Not provided";
}

export function admitCardFields(data: CandidateCardData): [string, string][] {
  const examTime = data.exam_start_time || data.exam_end_time
    ? `${displayTime(data.exam_start_time)} to ${displayTime(data.exam_end_time)}`
    : "Not provided";

  return [
    ["Candidate ID", data.id],
    ["Application Number", data.application_number ?? "Not available"],
    ["Candidate Name", data.name ?? "Not provided"],
    ["Date of Birth", displayDate(data.date_of_birth)],
    ["Examination Date", displayDate(data.exam_date)],
    ["Shift", data.shift_name ?? "Not provided"],
    ["Shift ID", data.shift_id ?? "Not allocated"],
    ["Reporting Time", displayTime(data.reporting_time)],
    ["Examination Time", examTime],
    ["Examination Centre", data.centre_name ?? data.centre_id ?? "Not allocated"],
    ["Centre ID", data.centre_id ?? "Not allocated"],
    ["Centre Address", data.centre_address ?? "Not provided"],
    ["City", data.centre_city ?? "Not provided"],
    ["State", data.centre_state ?? "Not provided"],
    ["Postal Code", data.centre_postal_code ?? "Not provided"],
    ["Allocation Version", data.allocation_version ?? "Not available"]
  ];
}

export async function createAdmitCard(data: CandidateCardData): Promise<Buffer> {
  const qrImage = await QRCode.toBuffer(data.verification_url, {
    type: "png",
    errorCorrectionLevel: "M",
    margin: 1,
    width: 128
  });

  return new Promise((resolve, reject) => {
    const document = new PDFDocument({
      size: "A4",
      margins: { top: 55, bottom: 55, left: 55, right: 55 },
      info: {
        Title: `Admit Card - ${data.id}`,
        Author: "ParikshaHub"
      }
    });

    const chunks: Buffer[] = [];

    document.on("data", chunk => chunks.push(Buffer.from(chunk)));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);

    document
      .fontSize(21)
      .font("Helvetica-Bold")
      .text("PARIKSHAHUB", { align: "center" });

    document.moveDown(0.4);
    document
      .fontSize(15)
      .font("Helvetica-Bold")
      .text("EXAMINATION ADMIT CARD", { align: "center" });

    const photoX = document.page.width - 155;
    const photoY = 125;
    document
      .lineWidth(0.75)
      .rect(photoX, photoY, 100, 120)
      .strokeColor("#777777")
      .stroke();

    if (data.photo) {
      document.image(data.photo, photoX + 2, photoY + 2, {
        fit: [96, 116],
        align: "center",
        valign: "center"
      });
    } else {
      document
        .fontSize(8)
        .font("Helvetica")
        .fillColor("gray")
        .text("Photo not uploaded", photoX + 5, photoY + 52, {
          width: 90,
          align: "center"
        })
        .fillColor("black");
    }

    document
      .fontSize(8)
      .font("Helvetica")
      .text("Candidate photograph", photoX - 5, photoY + 124, {
        width: 110,
        align: "center"
      });

    document.y = 265;
    document
      .fontSize(11)
      .font("Helvetica")
      .text("Candidate and examination information", { underline: true });

    document.moveDown(0.4);

    const fields = admitCardFields(data);

const sectionHeadings: Record<number, string> = {
  0: "CANDIDATE DETAILS",
  4: "EXAMINATION SCHEDULE",
  9: "EXAMINATION CENTRE",
  15: "ALLOCATION DETAILS"
};

fields.forEach(([label, value], index) => {
  const heading = sectionHeadings[index];

  if (heading) {
    document.moveDown(0.35);
    document
      .fontSize(10)
      .font("Helvetica-Bold")
      .fillColor("#17365D")
      .text(heading);

    document
      .moveDown(0.15)
      .strokeColor("#AAB7C4")
      .lineWidth(0.5)
      .moveTo(55, document.y)
      .lineTo(document.page.width - 55, document.y)
      .stroke();

    document.moveDown(0.25);
  }

  document
    .fontSize(9)
    .font("Helvetica-Bold")
    .fillColor("black")
    .text(`${label}: `, { continued: true });

  document
    .font("Helvetica")
    .text(value, {
      width: document.page.width - 110
    });

  document.moveDown(0.12);
});

    document.moveDown(1);
    document
      .fontSize(10)
      .font("Helvetica-Bold")
      .text("Important instructions");

    document.moveDown(0.5);
    document
      .font("Helvetica")
      .text("1. Carry this admit card to the examination centre.")
      .text("2. Carry a valid photo identity document.")
      .text("3. Verify your examination centre and shift before travelling.")
      .text("4. Follow the instructions issued by the examination authority.");

    if (document.y > document.page.height - 155) {
      document.addPage();
    }

    const qrY = document.y + 12;
    document.image(qrImage, 55, qrY, { width: 72, height: 72 });
    document
      .fontSize(9)
      .font("Helvetica-Bold")
      .text("Scan to verify this admit card", 140, qrY + 8);
    document
      .fontSize(7)
      .font("Helvetica")
      .text(data.verification_url, 140, qrY + 24, {
        width: document.page.width - 195
      });

    document.y = qrY + 82;
    document
      .fontSize(9)
      .fillColor("gray")
      .text("This document was generated electronically by ParikshaHub.", {
        align: "center"
      });

    document.end();
  });
}
