import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  sheetScoreHistory,
  sheetScores
} from "../apps/api/src/db-schema.js";
import { createDrizzleClient } from "../apps/api/src/drizzle.js";

describe("Drizzle score schema", () => {
  it("matches sheet_scores primary and numeric column types", () => {
    const config = getTableConfig(sheetScores);

    expect(config.name).toBe("sheet_scores");
    expect(config.columns.find(column => column.name === "sheet_id")?.primary).toBe(true);
    expect(config.columns.find(column => column.name === "sheet_id")?.notNull).toBe(true);
    expect(config.columns.find(column => column.name === "raw_mark")?.columnType).toBe("PgNumeric");
    expect(config.columns.find(column => column.name === "normalised_mark")?.columnType).toBe("PgNumeric");
  });

  it("models score history as nullable object metadata and cascade foreign key", () => {
    const config = getTableConfig(sheetScoreHistory);

    expect(config.name).toBe("sheet_score_history");
    expect(config.columns.find(column => column.name === "id")?.primary).toBe(true);
    expect(config.columns.find(column => column.name === "id")?.columnType).toBe("PgBigSerial53");
    expect(config.columns.find(column => column.name === "object_key")?.notNull).toBe(false);
    expect(config.foreignKeys).toHaveLength(1);
  });

  it("creates a Drizzle instance from an existing pg PoolClient", () => {
    const fakeClient = { query: () => Promise.resolve({ rows: [] }) };
    const db = createDrizzleClient(fakeClient as never);

    expect(db).toBeDefined();
  });

  it("generates a locked score verification select", () => {
    const db = drizzle.mock();
    const query = db
      .select({
        candidateId: sheetScores.candidateId,
        rawMark: sheetScores.rawMark,
        normalisedMark: sheetScores.normalisedMark,
        answerKeyVersion: sheetScores.answerKeyVersion,
        normalisationVersion: sheetScores.normalisationVersion
      })
      .from(sheetScores)
      .where(eq(sheetScores.sheetId, "sheet-test"))
      .for("update");

    expect(query.toSQL().sql).toContain("for update");
  });
});
