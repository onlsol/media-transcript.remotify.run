// The host-facing half of the connector: a lazy MCP client over streamable
// HTTP, authenticated with the session token in the dedicated header, that
// forwards tool discovery and calls. Local-file parameters are prepared
// before forwarding: bytes upload against the call and the path is replaced
// by an unguessable reference, so paths never reach the host. Every failure
// the caller can observe is an UnavailableError or a tool error; nothing
// here interprets tool semantics.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { prepareFileArgs, FileTransferError } from "./files.js";
import { status401 } from "./channel.js";
import { CONNECTOR_VERSION as CLIENT_VERSION } from "./version.js";

const SESSION_HEADER = "x-media-transcript-session";

export class UnavailableError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "UnavailableError";
    this.cause = cause;
  }
}

/** True for a 401 from the connector's own channel or the SDK transport. */
function unauthorized(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (current instanceof StreamableHTTPError && current.code === 401) return true;
    current = current.cause;
  }
  return status401(error);
}

/**
 * Create the proxy. ensureSession answers the current session credential
 * (registering or rotating as needed); it is consulted lazily and again
 * whenever the connection must be rebuilt. upload transfers one prepared
 * file to the host. protectedDirs are local directories (the credential
 * storage) no file parameter may read from.
 */
export function createProxy({ hostUrl, ensureSession, upload, protectedDirs }) {
  let cached = null; // { client, token }
  let discovery = null; // the last tools/list answer, for schema lookups

  /** Discard the cached connection, closing it so no socket leaks. */
  async function dropClient() {
    if (!cached) return;
    const old = cached;
    cached = null;
    await closeQuietly(old.client);
  }

  async function hostClient() {
    const session = await ensureSession();
    if (cached && cached.token === session.sessionToken) return cached;
    await dropClient();
    const client = new Client({ name: "media-transcript-mcp", version: CLIENT_VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(hostUrl), {
      requestInit: { headers: { [SESSION_HEADER]: session.sessionToken } },
    });
    try {
      await client.connect(transport);
    } catch (error) {
      await closeQuietly(client);
      throw new ConnectError(error, session.sessionToken);
    }
    cached = { client, token: session.sessionToken };
    return cached;
  }

  /**
   * Run one host exchange. A 401 means the host restarted and forgot this
   * session: re-register with the stored keypair once, reconnect, and run
   * the whole attempt again, uploads included, since file references
   * belong to the session that received them.
   */
  async function forward(attempt) {
    let token;
    try {
      const entry = await hostClient();
      token = entry.token;
      return await attempt(entry.client);
    } catch (error) {
      await dropClient();
      const cause = error instanceof ConnectError ? error.cause : error;
      if (unauthorized(cause) && ensureSession.force) {
        try {
          await ensureSession.force(token ?? error.staleToken);
          const entry = await hostClient();
          return await attempt(entry.client);
        } catch (retryError) {
          await dropClient();
          const retryCause = retryError instanceof ConnectError ? retryError.cause : retryError;
          throw new UnavailableError("media-transcript is unavailable: the re-registered session failed", retryCause);
        }
      }
      throw new UnavailableError("media-transcript is unavailable: the host session is down", cause);
    }
  }

  function listTools() {
    return forward((client) => client.listTools()).then((result) => {
      discovery = result;
      return result;
    });
  }

  /** The tool's schema, fetching discovery first when it is missing. */
  async function toolSchema(name) {
    const find = () => discovery?.tools?.find((candidate) => candidate.name === name);
    if (!find()) await listTools();
    return find() ?? null;
  }

  return {
    /** Forward tool discovery to the host and cache it for schema lookups. */
    listTools,
    /**
     * Forward one tool call to the host. Local-file parameters are uploaded
     * first and replaced by references; preparation errors answer as tool
     * errors and never mention a path. Without the tool's schema nothing is
     * forwarded, so a raw path can never reach the host.
     */
    async callTool(name, args) {
      let tool = null;
      if (upload) {
        tool = await toolSchema(name);
        if (!tool) {
          return {
            isError: true,
            content: [{ type: "text", text: `media-transcript: the tool ${name} is not offered to this session` }],
          };
        }
      }
      return forward(async (client) => {
        let forwarded = args ?? {};
        if (tool) {
          const callRef = randomUUID();
          let prepared;
          try {
            prepared = await prepareFileArgs({ tool, args: forwarded, callRef, upload, ...(protectedDirs ? { protectedDirs } : {}) });
          } catch (error) {
            if (error instanceof FileTransferError) {
              return {
                isError: true,
                content: [{ type: "text", text: `media-transcript: ${error.message}` }],
              };
            }
            throw error;
          }
          forwarded = prepared.forwarded;
          if (prepared.uploads.length > 0) {
            forwarded = { ...forwarded, _meta: { "media-transcript/callRef": callRef } };
          }
        }
        return client.callTool({ name, arguments: forwarded });
      });
    },
    /** Release the cached host connection, if any. */
    async close() {
      await dropClient();
    },
  };
}

/** A failed connect, carrying the token it was attempted with. */
class ConnectError extends Error {
  constructor(cause, staleToken) {
    super(cause?.message ?? "the host connection failed");
    this.name = "ConnectError";
    this.cause = cause;
    this.staleToken = staleToken;
  }
}

async function closeQuietly(client) {
  try {
    await client.close();
  } catch {
    // a broken connection is already the reason we are closing it
  }
}
