// Key store on real Postgres: round-trip, wrong password, tampering, no plaintext in the row.
import { eq } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import * as s from "../src/db/schema.js";
import {
    createKey,
    importKey,
    listKeys,
    loadAccount,
} from "../src/services/keystore.js";
import { freshDb, ok } from "./lib/harness.js";

const PW = "x".repeat(40);
const throws = async (p: Promise<unknown>, m: string, re: RegExp) => {
    try {
        await p;
    } catch (e) {
        if (re.test(String(e))) return console.log("ok  " + m);
        throw new Error(`FAIL ${m}: got ${String(e)}`);
    }
    throw new Error("FAIL (no error) " + m);
};

const { db, drop } = await freshDb();
try {
    const pk = generatePrivateKey();
    const addr = await importKey(db, "relayer", pk, PW);
    ok(
        addr === privateKeyToAddress(pk).toLowerCase(),
        "import returns address",
    );
    const acc = await loadAccount(db, addr, "relayer", PW);
    ok(acc.address.toLowerCase() === addr, "round-trip address");
    ok(
        (await acc.signMessage({ message: "hi" })).startsWith("0x"),
        "loaded account signs",
    );

    const row = (await db.select().from(s.keyStore))[0];
    ok(
        !JSON.stringify(row).toLowerCase().includes(pk.slice(2).toLowerCase()),
        "no plaintext in DB row",
    );
    const g = await createKey(db, "session", PW);
    ok(/^0x[0-9a-f]{40}$/.test(g), "generate returns address");
    const rows = await db.select().from(s.keyStore);
    ok(
        rows[0].salt !== rows[1].salt && rows[0].iv !== rows[1].iv,
        "salt+iv differ per record",
    );

    await throws(
        loadAccount(db, addr, "relayer", "y".repeat(40)),
        "wrong password fails",
        /decryption failed/,
    );
    await throws(
        loadAccount(db, addr, "session", PW),
        "wrong kind fails",
        /not found/,
    );
    await throws(
        loadAccount(db, "0x" + "12".repeat(20), undefined, PW),
        "unknown address fails",
        /not found/,
    );
    await throws(
        importKey(db, "relayer", pk, PW),
        "duplicate import fails",
        /Failed query|duplicate/,
    );
    await throws(
        importKey(db, "relayer", "0x1234", PW),
        "bad key rejected",
        /invalid private key/,
    );

    ok((await listKeys(db)).length === 2, "list all");
    ok((await listKeys(db, "session")).length === 1, "list by kind");

    // Flip the first hex digit of each stored field in turn.
    const flip = (v: string) => (v[0] === "0" ? "1" : "0") + v.slice(1);
    for (const col of ["ciphertext", "authTag", "iv", "salt"] as const) {
        await db
            .update(s.keyStore)
            .set({ [col]: flip(row[col]) })
            .where(eq(s.keyStore.address, addr));
        await throws(
            loadAccount(db, addr, "relayer", PW),
            `tampered ${col} fails`,
            /decryption failed/,
        );
        await db
            .update(s.keyStore)
            .set({ [col]: row[col] })
            .where(eq(s.keyStore.address, addr));
    }
    ok(
        (await loadAccount(db, addr, "relayer", PW)).address.toLowerCase() ===
            addr,
        "restored row loads",
    );

    // Truncated tag must fail (tag length pinned to 16 bytes).
    await db
        .update(s.keyStore)
        .set({ authTag: row.authTag.slice(0, 8) })
        .where(eq(s.keyStore.address, addr));
    await throws(
        loadAccount(db, addr, "relayer", PW),
        "truncated authTag fails",
        /decryption failed/,
    );
    await db
        .update(s.keyStore)
        .set({ authTag: row.authTag })
        .where(eq(s.keyStore.address, addr));

    // Row re-labelled to another kind fails (kind is in the AAD).
    await db
        .update(s.keyStore)
        .set({ kind: "hot_wallet" })
        .where(eq(s.keyStore.address, addr));
    await throws(
        loadAccount(db, addr, "hot_wallet", PW),
        "changed kind fails",
        /decryption failed/,
    );
    await db
        .update(s.keyStore)
        .set({ kind: "relayer" })
        .where(eq(s.keyStore.address, addr));

    // Row repointed at another address fails (AAD).
    const other = "0x" + "ab".repeat(20);
    await db
        .update(s.keyStore)
        .set({ address: other })
        .where(eq(s.keyStore.address, addr));
    await throws(
        loadAccount(db, other, undefined, PW),
        "repointed address fails",
        /decryption failed/,
    );
    console.log("keystore-check passed");
} finally {
    await drop();
}
