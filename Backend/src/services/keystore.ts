import {
    createCipheriv,
    createDecipheriv,
    randomBytes,
    scrypt,
} from "node:crypto";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { config } from "../config.js";
import { keyStore, type KeyKind } from "../db/schema.js";
import type { Database } from "./intake.js";

// Encrypted key store (D10). AES-256-GCM, key = scrypt(password, per-record salt), fresh IV per record.
// Address + kind are bound as AAD, so a row cannot be repointed at another address or kind.
// Plaintext keys never leave this file except as a viem account; nothing here logs or returns them.
// shortcut: password is not rotatable; re-encrypt all rows to change it, when ops needs it.

// Async: scrypt runs on the thread pool, not the event loop.
const kdf = promisify(scrypt) as (
    p: string,
    s: Buffer,
    n: number,
) => Promise<Buffer>;

const aad = (kind: string, address: string) =>
    Buffer.from(`${kind}:${address}`);

// `pw` override is for tests; production reads KEY_ENCRYPTION_PASSWORD.
function password(pw?: string): string {
    const v = pw ?? config.KEY_ENCRYPTION_PASSWORD;
    if (!v) throw new Error("keystore: KEY_ENCRYPTION_PASSWORD is not set");
    return v;
}

async function encrypt(pk: Hex, kind: KeyKind, address: string, pw: string) {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", await kdf(pw, salt, 32), iv);
    c.setAAD(aad(kind, address));
    const ciphertext = Buffer.concat([c.update(pk, "utf8"), c.final()]);
    return {
        salt: salt.toString("hex"),
        iv: iv.toString("hex"),
        authTag: c.getAuthTag().toString("hex"),
        ciphertext: ciphertext.toString("hex"),
    };
}

async function store(db: Database, kind: KeyKind, pk: Hex, pw?: string) {
    const address = privateKeyToAccount(pk).address.toLowerCase();
    await db
        .insert(keyStore)
        .values({
            kind,
            address,
            ...(await encrypt(pk, kind, address, password(pw))),
        });
    return address;
}

// Generate a fresh key; returns the address only.
export const createKey = (db: Database, kind: KeyKind, pw?: string) =>
    store(db, kind, generatePrivateKey(), pw);

// Import an existing 0x-prefixed 32-byte key; returns the address only.
export async function importKey(
    db: Database,
    kind: KeyKind,
    pk: string,
    pw?: string,
) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(pk))
        throw new Error("keystore: invalid private key");
    return store(db, kind, pk as Hex, pw);
}

// Decrypt and return a viem account. Throws on wrong password, tampering, or unknown address/kind.
export async function loadAccount(
    db: Database,
    address: string,
    kind?: KeyKind,
    pw?: string,
) {
    const [r] = await db
        .select()
        .from(keyStore)
        .where(eq(keyStore.address, address.toLowerCase()));
    if (!r || (kind && r.kind !== kind))
        throw new Error("keystore: key not found");
    const pwd = password(pw);
    try {
        const d = createDecipheriv(
            "aes-256-gcm",
            await kdf(pwd, Buffer.from(r.salt, "hex"), 32),
            Buffer.from(r.iv, "hex"),
            { authTagLength: 16 },
        );
        d.setAAD(aad(r.kind, r.address));
        d.setAuthTag(Buffer.from(r.authTag, "hex"));
        const pk = Buffer.concat([
            d.update(Buffer.from(r.ciphertext, "hex")),
            d.final(),
        ]).toString("utf8") as Hex;
        return privateKeyToAccount(pk);
    } catch {
        // Hide crypto internals; never include row data.
        throw new Error("keystore: decryption failed");
    }
}

export const listKeys = (db: Database, kind?: KeyKind) =>
    db
        .select({ kind: keyStore.kind, address: keyStore.address })
        .from(keyStore)
        .where(kind ? eq(keyStore.kind, kind) : undefined);
