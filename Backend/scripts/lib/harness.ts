import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

export const ok = (c: unknown, m: string) => {
    if (!c) throw new Error("FAIL " + m);
    console.log("ok  " + m);
};
export const rejects = async (
    p: Promise<unknown>,
    m: string,
    code?: string,
) => {
    try {
        await p;
    } catch (e) {
        if (code && (e as { code?: string }).code !== code)
            throw new Error(`FAIL ${m}: got ${String(e)}`);
        return console.log("ok  " + m);
    }
    throw new Error("FAIL (no error) " + m);
};

// Throwaway database on the real Postgres at DATABASE_URL (needs CREATEDB), with all migrations.
// Never touches the database named in the URL. Call drop() when done.
export async function freshDb() {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required (real Postgres)");
    const name = "aigent_test_" + randomBytes(6).toString("hex");
    const admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(url);
    u.pathname = "/" + name;
    const pool = new Pool({ connectionString: u.toString(), max: 20 });
    const db = drizzle({ client: pool });
    await migrate(db, { migrationsFolder: "drizzle" });
    return {
        db,
        url: u.toString(),
        async drop() {
            await pool.end();
            await admin.query(`DROP DATABASE ${name}`);
            await admin.end();
        },
    };
}
