// The connector's order channel: the claim loop, the result poster with the
// session header, and permit requests. The host owns queues, budgets, and
// pacing; this side only claims, executes, and reports. A 401 anywhere
// means the host forgot the session (a deploy restarts the in-memory
// store): the caller re-registers with its stored keypair and retries once.
// Every host exchange is bounded in time, and every failure backs off
// exponentially so a restarting host is not hammered.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { executeOrder } from "./orders.js";

export const CLAIM_WAIT_MS = 5000;
export const CLAIM_MARGIN_MS = 10_000;
export const HOST_REQUEST_TIMEOUT_MS = 30_000;
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 60_000;

/** A host answer outside the expected statuses, with the status attached. */
export class HostStatusError extends Error {
  constructor(message, status, { retryAfterMs } = {}) {
    super(message);
    this.name = "HostStatusError";
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** True when the error, or one it wraps, carries an HTTP 401 status. */
export function status401(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (current.status === 401) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Post one order result as an NDJSON stream. The host may answer before the
 * frames end; that response is the early-close acknowledgment and stops the
 * frame generator through onEarlyClose. Only a 2xx answer acknowledges the
 * result; a 401 rejects so the caller can recover the session.
 */
export function makeResultPoster({ hostUrl, tokenRef, caPem, idleTimeoutMs = HOST_REQUEST_TIMEOUT_MS } = {}) {
  return function postResult(orderId, frames, { onEarlyClose } = {}) {
    return new Promise((resolve, reject) => {
      const token = typeof tokenRef === "function" ? tokenRef() : tokenRef;
      const url = `${hostUrl}/connector/orders/${encodeURIComponent(orderId)}/result`;
      const transport = url.startsWith("https:") ? httpsRequest : httpRequest;
      let framesDone = false;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const req = transport(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-ndjson",
          "x-media-transcript-session": token ?? "",
        },
        ...(caPem ? { ca: caPem } : {}),
      }, (response) => {
        // Headers arrived while frames were still streaming: the host is
        // done listening and that is the early-close acknowledgment. When
        // the frames already ended this is the normal completion.
        response.resume();
        if (!framesDone) onEarlyClose?.();
        const status = response.statusCode;
        const settle = () => {
          if (status >= 200 && status < 300) finish(resolve, { posted: true });
          else finish(reject, new HostStatusError(`the host refused the result (${status})`, status));
        };
        response.once("end", settle);
        response.once("error", settle);
      });
      // An idle bound: a result streams for as long as the source read, but
      // a socket that stops moving is a dead host.
      req.setTimeout(idleTimeoutMs, () => req.destroy(new HostStatusError("the result post timed out", 0)));
      req.once("error", (error) => {
        if (error.code === "ECONNRESET" || error.code === "EPIPE") {
          // The host stopped listening mid-upload: that is the early-close
          // acknowledgment arriving as a connection reset.
          if (!framesDone) onEarlyClose?.();
          finish(resolve, { posted: true });
          return;
        }
        finish(reject, error);
      });
      pump(frames, req, () => { framesDone = true; });
    });
  };
}

async function pump(frames, req, onDone) {
  try {
    for await (const frame of frames) {
      if (req.destroyed) break;
      req.write(`${JSON.stringify(frame)}\n`);
    }
    req.end();
    onDone();
  } catch (error) {
    onDone();
    req.destroy(error);
  }
}

/**
 * Claim one order. Answers the order object, or null when the channel has
 * nothing to give right now (204). Only a 200 carries an order; a 401
 * rejects for session recovery, a 429 carries the host's Retry-After, and
 * every other status is an error.
 */
export async function claimOrder({ hostUrl, token, caPem, signal, waitMs = CLAIM_WAIT_MS } = {}) {
  const raw = await rawRequest(`${hostUrl}/connector/orders/claim`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-media-transcript-session": token ?? "",
    },
    body: JSON.stringify({ waitMs }),
    timeoutMs: waitMs + CLAIM_MARGIN_MS,
    signal,
    ...(caPem ? { ca: caPem } : {}),
  });
  if (raw.status === 204) return null;
  if (raw.status === 401) {
    throw new HostStatusError("the session credential is unknown (401)", 401);
  }
  if (raw.status === 429) {
    throw new HostStatusError("the host asked to slow down (429)", 429, {
      retryAfterMs: retryAfterMs(raw.headers["retry-after"]),
    });
  }
  if (raw.status !== 200) {
    throw new HostStatusError(`the host answered the claim with ${raw.status}`, raw.status);
  }
  let order;
  try {
    order = JSON.parse(raw.body);
  } catch {
    throw new HostStatusError("the host answered the claim with a malformed order", 200);
  }
  if (!order || typeof order !== "object" || typeof order.orderId !== "string" || order.orderId === "") {
    throw new HostStatusError("the host answered the claim with a malformed order", 200);
  }
  return order;
}

/**
 * Request a connection permit for one hop of one order. A refusal rejects;
 * the executor turns that into a refused result. A 401 rejects with its
 * status so the pump recovers the session instead of refusing the order.
 */
export function makePermitter({ hostUrl, tokenRef, caPem, timeoutMs = HOST_REQUEST_TIMEOUT_MS } = {}) {
  return async function permit(orderId, url) {
    const raw = await rawRequest(`${hostUrl}/connector/orders/${encodeURIComponent(orderId)}/permit`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-media-transcript-session": tokenRef(),
      },
      body: JSON.stringify({ url }),
      timeoutMs,
      ...(caPem ? { ca: caPem } : {}),
    });
    if (raw.status !== 200) {
      throw new HostStatusError(`the host refused the permit (${raw.status})`, raw.status);
    }
    return JSON.parse(raw.body);
  };
}

/**
 * Upload one prepared local file: bytes plus declared format and size, bound
 * to the call reference. Paths never appear in the envelope.
 */
export function makeUploader({ hostUrl, ensureSession, caPem, timeoutMs = HOST_REQUEST_TIMEOUT_MS } = {}) {
  return async function upload(envelope) {
    const session = await ensureSession();
    const raw = await rawRequest(`${hostUrl}/connector/files`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-media-transcript-session": session.sessionToken,
      },
      body: JSON.stringify(envelope),
      timeoutMs,
      ...(caPem ? { ca: caPem } : {}),
    });
    if (raw.status !== 201) {
      throw new HostStatusError(`the host rejected the upload (${raw.status})`, raw.status);
    }
    return JSON.parse(raw.body);
  };
}

/** Exponential backoff with jitter, capped; a 429 honors Retry-After. */
export function backoffDelay(failures, error, { baseMs = BACKOFF_BASE_MS, maxMs = BACKOFF_MAX_MS, random = Math.random } = {}) {
  if (error?.retryAfterMs !== undefined && Number.isFinite(error.retryAfterMs)) {
    return Math.min(maxMs, Math.max(0, error.retryAfterMs));
  }
  const exponent = Math.min(30, Math.max(0, failures - 1));
  const ceiling = Math.min(maxMs, baseMs * 2 ** exponent);
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

/**
 * Run the claim loop until the signal aborts: claim, execute, report. Every
 * error is contained: the loop backs off and keeps serving, and a 401
 * re-registers with the stored keypair, rate-limited by the same backoff.
 * Nothing in here may reject unhandled; the process must keep serving.
 */
export function startOrderPump({
  hostUrl,
  ensureSession,
  execute = executeOrder,
  caPem,
  allowedPorts,
  addressValidator,
  onError,
  signal,
  idleMs = 200,
  backoffBaseMs = BACKOFF_BASE_MS,
  backoffMaxMs = BACKOFF_MAX_MS,
  random = Math.random,
}) {
  const controller = { running: true, processed: 0, failures: 0 };
  const report = (error, session) => {
    debug(`media-transcript pump: ${error?.name ?? "Error"}: ${error?.message ?? error}`, session);
    try {
      onError?.(error);
    } catch {
      // an observer's fault must not stop the pump
    }
  };

  async function loop() {
    while (!signal.aborted && controller.running) {
      let session = null;
      try {
        session = await ensureSession();
        const order = await claimOrder({ hostUrl, token: session.sessionToken, caPem, signal });
        controller.failures = 0;
        if (!order) {
          await sleep(idleMs, signal);
          continue;
        }
        const claimed = session;
        const tokenRef = () => claimed.sessionToken;
        debug(`media-transcript pump: claimed ${order.orderId} ${describeUrl(order.url)}`, session);
        await execute(order, {
          permit: makePermitter({ hostUrl, tokenRef, caPem }),
          postResult: makeResultPoster({ hostUrl, tokenRef, caPem }),
          caPem,
          allowedPorts,
          addressValidator,
        });
        debug(`media-transcript pump: executed ${order.orderId}`, session);
        controller.processed += 1;
      } catch (error) {
        if (signal.aborted) break;
        controller.failures += 1;
        report(error, session);
        if (status401(error) && ensureSession.force) {
          // The host restarted and forgot the session: re-register with the
          // stored keypair. A failure here (host still restarting) is
          // contained like any other and retried after the backoff.
          try {
            await ensureSession.force(session?.sessionToken);
          } catch (recoveryError) {
            report(recoveryError, session);
          }
        }
        await sleep(
          backoffDelay(controller.failures, error, { baseMs: backoffBaseMs, maxMs: backoffMaxMs, random }),
          signal,
        );
      }
    }
  }

  loop().catch((error) => {
    // Unreachable by construction; logged so a fault is visible, never fatal.
    debug(`media-transcript pump stopped: ${error?.message ?? error}`, null, true);
    controller.running = false;
  });
  return controller;
}

/** Debug lines go to stderr only (stdout is the MCP stream), redacted. */
function debug(text, session, always = false) {
  if (!always && !process.env.MEDIA_TRANSCRIPT_DEBUG) return;
  const redact = typeof session?.redact === "function" ? session.redact : String;
  process.stderr.write(`${redact(text)}\n`);
}

/** An order URL for a log line: origin and path, never the query. */
function describeUrl(urlStr) {
  try {
    const url = new URL(urlStr);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(unparseable url)";
  }
}

function retryAfterMs(header) {
  if (header === undefined) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One bounded request: the whole exchange, headers and body, must finish
 * within timeoutMs or the socket is destroyed. A half-open connection can
 * therefore never hang the caller.
 */
function rawRequest(url, { timeoutMs = HOST_REQUEST_TIMEOUT_MS, body, signal, ...options }) {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith("https:") ? httpsRequest : httpRequest;
    let timer = null;
    const req = transport(url, { ...options, ...(signal ? { signal } : {}) }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      response.once("end", () => {
        clearTimeout(timer);
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    timer = setTimeout(() => {
      req.destroy(new HostStatusError(`the host did not answer within ${timeoutMs}ms`, 0));
    }, timeoutMs);
    req.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    if (body) req.write(body);
    req.end();
  });
}
