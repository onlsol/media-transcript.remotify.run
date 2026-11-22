// The versioned order executor. One order is one source exchange: a host
// permit before every connection including each redirect hop, guards on
// every hop, bounded streamed reads, and an NDJSON result stream that the
// host can end early, which stops the source read in its tracks.
//
// Decompression is size-limited by never decompressing: requests ask for
// identity bodies and a response carrying any other content-encoding is
// refused, so the byte cap always applies to the bytes delivered.
import { request as httpsRequest } from "node:https";
import { literalAddressReason, pinnedLookup, sanitizeHeaders, urlPolicyReason } from "./guards.js";

export const ORDER_VERSION = 1;
const DEFAULT_MAX_HOPS = 5;
const DEFAULT_BYTE_CAP = 16 * 1024 * 1024;
/** The overall wall-clock bound for an order that carries no deadline. */
export const DEFAULT_ORDER_TIMEOUT_MS = 60_000;
const IDLE_TIMEOUT_MS = 30_000;

/** Response headers the host may see; set-cookie and the like never pass. */
const RESPONSE_HEADER_ALLOWLIST = [
  "content-type",
  "content-length",
  "content-language",
  "last-modified",
  "etag",
  "cache-control",
  "expires",
  "date",
  "age",
  "retry-after",
];

/**
 * Execute one order and post its result. deps:
 * - permit(orderId, url): resolves when the host reserves the connection;
 *   a refusal rejects.
 * - postResult(orderId, frames, { onEarlyClose }): consumes the frame
 *   generator; when the host answers before the frames end, it calls
 *   onEarlyClose and the executor stops reading the source.
 * - caPem, allowedPorts, and orderTimeoutMs: test-only seams for fixture
 *   sources, loopback ports, and the default overall bound; production
 *   never sets them.
 * Answers { status, finalUrl, byteCount, earlyClose } or { refused, reason }.
 * A 401 from the host (permit or result) rejects for session recovery.
 */
export async function executeOrder(order, deps) {
  if (order.orderVersion !== ORDER_VERSION) {
    return refuse(order, deps, `unknown order version ${order.orderVersion}`);
  }
  let selectedOrigin;
  try {
    selectedOrigin = new URL(order.url).origin;
  } catch {
    return refuse(order, deps, "the order carried an unparseable URL");
  }
  const policy = narrow(order);
  let url = order.url;
  let method = order.method === "POST" ? "POST" : "GET";
  let body = order.bodyB64 ? Buffer.from(order.bodyB64, "base64") : null;
  const headers = { ...sanitizeHeaders(order.headers), "accept-encoding": "identity" };
  const deadline = Number.isFinite(order.deadlineMs)
    ? order.deadlineMs
    : Date.now() + (deps.orderTimeoutMs ?? DEFAULT_ORDER_TIMEOUT_MS);

  for (let hop = 0; hop <= policy.maxHops; hop += 1) {
    if (Date.now() > deadline) return refuse(order, deps, "the order deadline passed");
    const originReason = urlPolicyReason(url, { selectedOrigin, allowedPorts: deps.allowedPorts });
    if (originReason) return refuse(order, deps, originReason);
    // An IP-literal host never reaches the pinned lookup: classify it here,
    // before the permit and before any socket exists.
    const literalReason = literalAddressReason(url, deps.addressValidator);
    if (literalReason) return refuse(order, deps, literalReason);
    try {
      await deps.permit(order.orderId, url);
    } catch (error) {
      // The host forgot the session: that is not a refusal of this order but
      // a channel fault the pump recovers from.
      if (error?.status === 401) throw error;
      return refuse(order, deps, `the host refused the connection: ${error.message}`);
    }

    let response;
    try {
      response = await connect(url, method, headers, body, deadline, deps);
    } catch (error) {
      if (Date.now() >= deadline) {
        return refuse(order, deps, "the order deadline passed");
      }
      return refuse(order, deps, `the source connection failed: ${error.message}`);
    }
    const status = response.statusCode;
    const location = response.headers.location;
    // Only a 3xx with a Location is a redirect; 304 and a bare 3xx are the
    // source's final answer and the host interprets them.
    if (status >= 300 && status < 400 && status !== 304 && location) {
      response.destroy();
      if (hop === policy.maxHops) {
        return refuse(order, deps, "the redirect chain exceeded the policy");
      }
      try {
        url = new URL(location, url).toString();
      } catch {
        return refuse(order, deps, "the source answered an unparseable redirect location");
      }
      // 303 always, and 301/302 after a POST, continue as a GET without body.
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = null;
      }
      continue;
    }
    const encoding = String(response.headers["content-encoding"] ?? "").trim().toLowerCase();
    if (encoding !== "" && encoding !== "identity") {
      response.destroy();
      return refuse(
        order,
        deps,
        `the source answered with content-encoding ${encoding.slice(0, 40)}; only identity bodies are accepted`,
      );
    }
    return streamToResult(order, deps, response, url, policy, deadline);
  }
  return refuse(order, deps, "the redirect chain exceeded the policy");
}

function narrow(order) {
  const base = { maxHops: DEFAULT_MAX_HOPS, byteCap: DEFAULT_BYTE_CAP };
  const effective = { ...base };
  if (order.maxHops !== undefined && order.maxHops < base.maxHops) effective.maxHops = order.maxHops;
  if (order.byteCap !== undefined && order.byteCap < base.byteCap) effective.byteCap = order.byteCap;
  return effective;
}

async function refuse(order, deps, reason) {
  await deps.postResult(order.orderId, (async function* () {
    yield { type: "error", reason };
  })(), {});
  return { refused: true, reason };
}

/** The response headers the host may see, lowercased and stringified. */
export function sanitizeResponseHeaders(headers) {
  const clean = {};
  for (const name of RESPONSE_HEADER_ALLOWLIST) {
    const value = headers?.[name];
    if (value === undefined) continue;
    clean[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return clean;
}

/**
 * Open one hop. Besides the idle socket timeout, a hard wall-clock timer
 * destroys the request and its response at the deadline, so a source that
 * trickles bytes cannot outlive the order.
 */
function connect(urlStr, method, headers, body, deadline, deps) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const literalReason = literalAddressReason(urlStr, deps.addressValidator);
    if (literalReason) {
      reject(new Error(literalReason));
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new Error("the order deadline passed"));
      return;
    }
    let response = null;
    const req = httpsRequest(
      urlStr,
      {
        method,
        headers: { host: url.host, ...headers },
        lookup: pinnedLookup(deps.addressValidator),
        ...(deps.caPem ? { ca: deps.caPem } : {}),
        timeout: Math.max(50, Math.min(IDLE_TIMEOUT_MS, remaining)),
      },
      (incoming) => {
        response = incoming;
        resolve(incoming);
      },
    );
    const hard = setTimeout(() => {
      const expired = new Error("the order deadline passed");
      response?.destroy(expired);
      req.destroy(expired);
    }, remaining);
    req.once("close", () => clearTimeout(hard));
    req.once("timeout", () => req.destroy(new Error("the source connection timed out")));
    req.once("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function streamToResult(order, deps, response, finalUrl, policy, deadline) {
  const result = new Promise((resolve, reject) => {
    let byteCount = 0;
    let earlyClose = false;
    let sourceError = null;

    async function* frames() {
      yield {
        type: "meta",
        status: response.statusCode,
        finalUrl,
        contentType: response.headers["content-type"] ?? "",
        headers: sanitizeResponseHeaders(response.headers),
      };
      const reader = response[Symbol.asyncIterator]();
      try {
        for (;;) {
          if (earlyClose || Date.now() > deadline) break;
          const next = await reader.next();
          if (next.done) break;
          let chunk = next.value;
          if (byteCount + chunk.length > policy.byteCap) {
            chunk = chunk.subarray(0, Math.max(0, policy.byteCap - byteCount));
            if (chunk.length > 0) {
              byteCount += chunk.length;
              yield { type: "chunk", b64: chunk.toString("base64") };
            }
            earlyClose = true;
            response.destroy();
            break;
          }
          byteCount += chunk.length;
          yield { type: "chunk", b64: chunk.toString("base64") };
        }
      } catch (error) {
        sourceError = error;
      }
      yield { type: "end", earlyClose, byteCount, error: sourceError?.message };
    }

    const outcome = deps.postResult(order.orderId, frames(), {
      onEarlyClose() {
        earlyClose = true;
        response.destroy();
      },
    });
    outcome.then(
      (posted) => resolve({ status: response.statusCode, finalUrl, byteCount, earlyClose, ...posted }),
      (error) => {
        response.destroy();
        // A 401 is a forgotten session: the pump recovers it.
        if (error?.status === 401) {
          reject(error);
          return;
        }
        resolve({ status: response.statusCode, finalUrl, byteCount: 0, earlyClose: true, postError: error.message });
      },
    );
  });
  return result;
}
