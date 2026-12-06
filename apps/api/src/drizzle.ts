import type { PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./db-schema.js";

export function createDrizzleClient(client: PoolClient) {
  return drizzle(client, { schema });
}
