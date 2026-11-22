// Session registration against the host: keypair generation, a signed
// challenge that proves possession, session token issuance, and rotation.
// Rotation is re-running the challenge with the stored keypair: the host
// recognizes the public key, answers with the same installation, and issues
// a fresh token. Credential material never reaches a log line: callers get a
// redactor seeded with the live secrets.
import { sign, verify } from "node:crypto";
import { createKeypair, loadCredentials, saveCredentials } from "./credentials.js";
import { createRedactor } from "./redact.js";

/** Build the connector's redactor from a credential's secret material and
 * the optional API key. */
export function credentialRedactor(credential, apiKey) {
  const secrets = [];
  if (credential) {
    if (credential.sessionToken) secrets.push(credential.sessionToken);
    if (credential.privateKeyPem) secrets.push(credential.privateKeyPem);
  }
  if (apiKey) secrets.push(apiKey);
  return createRedactor(secrets);
}

/**
 * Ensure a usable session: reuse the stored token while it stays valid past
 * the safety margin, otherwise run (or re-run) registration. Answers
 * { installationId, sessionToken, tokenExpiresAt, credential }.
 */
// Single-flight bootstrap: the proxy and the order pump both call
// ensureSession; exactly one registration runs per credential file and both
// share the resulting session, so they always act as one installation. This
// holds for forced re-registration too: concurrent 401 recoveries share one
// registration, and a recovery that arrives after another already replaced
// the stale token answers the newer session without registering again.
const inflight = new Map();

/** The fields that belong in credentials.json; everything else is transient. */
const PERSISTED_FIELDS = ["publicKeyPem", "privateKeyPem", "installationId", "sessionToken", "tokenExpiresAt"];

export const REGISTRATION_TIMEOUT_MS = 20_000;

export async function ensureSession({
  hostUrl,
  storage,
  fetchImpl = fetch,
  now = Date.now(),
  marginMs = 60_000,
  force = false,
  staleToken,
  timeoutMs = REGISTRATION_TIMEOUT_MS,
  apiKey,
} = {}) {
  const key = storage ?? "default";
  if (process.env.MEDIA_TRANSCRIPT_DEBUG) {
    process.stderr.write(`media-transcript ensure: force=${force}\n`);
  }
  const existing = inflight.get(key);
  // One registration at a time per credential file, forced or not.
  if (existing?.promise) return existing.promise;
  const current = existing?.session ?? null;
  if (force) {
    if (current?.sessionToken && staleToken !== undefined && current.sessionToken !== staleToken) {
      return { ...current, reused: true };
    }
  } else if (current && current.sessionToken && current.tokenExpiresAt && now < current.tokenExpiresAt - marginMs) {
    return { ...current, reused: true };
  }
  const promise = registerSession({ hostUrl, storage, fetchImpl, keypair: current, now, timeoutMs, apiKey }).then(
    (session) => {
      inflight.set(key, { promise: null, session });
      return session;
    },
    (error) => {
      // Keep the last good session: a failed refresh must not discard it.
      inflight.set(key, { promise: null, session: current });
      throw error;
    },
  );
  inflight.set(key, { promise, session: current });
  return promise;
}

/** Bind one host+storage pair into a reusable ensure function with the
 * force-recovery capability the 401 handling needs. force takes the token
 * the caller saw rejected, so a recovery another caller already finished
 * is not repeated. */
export function ensureFor({ hostUrl, storage, apiKey }) {
  const ensure = (options = {}) => ensureSession({ hostUrl, storage, apiKey, ...options });
  ensure.force = (staleToken) => ensureSession({ hostUrl, storage, apiKey, force: true, staleToken });
  return ensure;
}

/**
 * Run registration: create a keypair when none is stored, prove possession
 * over a signed challenge, and persist the issued credential. An API key is
 * presented as a bearer on the verify step only, where the host binds the
 * paid plan to the issued token; it is never stored.
 */
export async function registerSession({
  hostUrl,
  storage,
  fetchImpl = fetch,
  keypair = null,
  now = Date.now(),
  timeoutMs = REGISTRATION_TIMEOUT_MS,
  apiKey,
}) {
  // A fresh object holding only persisted fields: the cached session (when
  // re-registering with the stored keypair) must keep its old token, so
  // callers holding it see the rotation, and transient fields such as the
  // redactor or the reuse flag never reach the credential file.
  const credential = persisted(keypair ?? (await loadCredentials(storage)) ?? {});
  if (!credential.publicKeyPem || !credential.privateKeyPem) {
    Object.assign(credential, createKeypair());
  }

  const challenge = await postJson(fetchImpl, `${hostUrl}/connector/register`, {
    publicKeyPem: credential.publicKeyPem,
  }, timeoutMs);
  const signature = sign(null, Buffer.from(challenge.nonceB64, "base64"), credential.privateKeyPem);
  const issued = await postJson(fetchImpl, `${hostUrl}/connector/register/verify`, {
    challengeId: challenge.challengeId,
    signatureB64: signature.toString("base64"),
  }, timeoutMs, apiKey ? { authorization: `Bearer ${apiKey}` } : {});

  credential.installationId = issued.installationId;
  credential.sessionToken = issued.sessionToken;
  const issuedExpires = typeof issued.tokenExpiresAt === "number"
    ? issued.tokenExpiresAt
    : Date.parse(issued.tokenExpiresAt);
  credential.tokenExpiresAt = Number.isFinite(issuedExpires)
    ? issuedExpires
    : now + 12 * 60 * 60 * 1000;
  await saveCredentials(persisted(credential), storage);
  return { ...credential, redact: credentialRedactor(credential, apiKey), reused: false };
}

function persisted(source) {
  const out = {};
  for (const field of PERSISTED_FIELDS) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}

/** Answer true when a signature over the nonce verifies for the public key. */
export function nonceSignatureValid(publicKeyPem, nonceB64, signatureB64) {
  return verify(
    null,
    Buffer.from(nonceB64, "base64"),
    publicKeyPem,
    Buffer.from(signatureB64, "base64"),
  );
}

async function postJson(fetchImpl, url, body, timeoutMs = REGISTRATION_TIMEOUT_MS, extraHeaders = {}) {
  // A half-open socket must not stall the shared single-flight promise and
  // with it every tool call: the whole exchange is bounded.
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (process.env.MEDIA_TRANSCRIPT_DEBUG) {
    process.stderr.write(`media-transcript register: ${new URL(url).pathname} -> ${response.status}\n`);
  }
  if (!response.ok) {
    const rejected = new Error(`the host rejected the request (${response.status})`);
    rejected.status = response.status;
    throw rejected;
  }
  return JSON.parse(text);
}
