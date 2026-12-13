import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "../config.js";
import { errText } from "../errors.js";

const connectionString = config.DATABASE_URL;

if (!connectionString) {
    throw new Error("DATABASE_URL is not configured");
}

export const pool = new Pool({ connectionString });
pool.on("error", (e) => console.error("pg pool error", errText(e)));

export const db = drizzle({ client: pool });
