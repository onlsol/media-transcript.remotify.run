// Local profile storage for the connector's credentials: the installation
// keypair and the current session token. The directory is owner-only, the
// file is written atomically with owner-only permissions through an
// exclusive temp file, and its contents are never logged.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Answer the default credential file path. MEDIA_TRANSCRIPT_CREDENTIALS
 * overrides it for tests and constrained environments.
 */
export function defaultCredentialsPath() {
  if (process.env.MEDIA_TRANSCRIPT_CREDENTIALS) {
    return process.env.MEDIA_TRANSCRIPT_CREDENTIALS;
  }
  return path.join(os.homedir(), ".media-transcript", "credentials.json");
}

/** Generate a fresh installation keypair as exportable PEM strings. */
export function createKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

/**
 * Load the stored credential, answering null when none exists. A corrupt
 * or empty file counts as absent: it is moved aside to a .corrupt backup so
 * the connector re-registers instead of failing on every start.
 */
export async function loadCredentials(filePath = defaultCredentialsPath()) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through to the backup below
  }
  await rename(filePath, `${filePath}.corrupt`).catch(() => {});
  return null;
}

/**
 * Persist the credential atomically with owner-only permissions. The write
 * lands in an exclusive sibling temp file with a random suffix, is chmod'ed,
 * then renamed over the target.
 */
export async function saveCredentials(credential, filePath = defaultCredentialsPath()) {
  const file = path.resolve(filePath);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    await writeFile(temp, JSON.stringify(credential, null, 2), { mode: 0o600, flag: "wx" });
    await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
