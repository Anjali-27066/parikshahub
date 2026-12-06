import {
  bigserial,
  foreignKey,
  integer,
  numeric,
  pgTable,
  text,
  timestamp
} from "drizzle-orm/pg-core";

export const sheetScores = pgTable("sheet_scores", {
  sheetId: text("sheet_id").primaryKey(),
  candidateId: text("candidate_id").notNull(),
  rawMark: numeric("raw_mark").notNull(),
  normalisedMark: numeric("normalised_mark").notNull(),
  answerKeyVersion: integer("answer_key_version").notNull(),
  normalisationVersion: integer("normalisation_version").notNull(),
  objectKey: text("object_key").notNull(),
  traceId: text("trace_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const answerSheets = pgTable("answer_sheets", {
  sheetId: text("sheet_id").primaryKey()
});

export const sheetScoreHistory = pgTable(
  "sheet_score_history",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sheetId: text("sheet_id").notNull(),
    candidateId: text("candidate_id").notNull(),
    rawMark: numeric("raw_mark").notNull(),
    normalisedMark: numeric("normalised_mark").notNull(),
    answerKeyVersion: integer("answer_key_version").notNull(),
    normalisationVersion: integer("normalisation_version").notNull(),
    objectKey: text("object_key"),
    traceId: text("trace_id"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow()
  },
  table => [
    foreignKey({
      columns: [table.sheetId],
      foreignColumns: [answerSheets.sheetId],
      name: "sheet_score_history_sheet_id_fkey"
    }).onDelete("cascade")
  ]
);
