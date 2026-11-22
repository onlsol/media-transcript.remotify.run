// Connector main: wires session registration, the stdio MCP proxy, and the
// order executor. The connector carries no product logic: tool behavior lives
// on the host. Without a working host session, tool discovery fails with an
// explicit unavailability error and every tool call answers one.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createProxy, UnavailableError } from "./proxy.js";
import { ensureFor, ensureSession } from "./registration.js";
import { makeUploader, startOrderPump } from "./channel.js";
import { defaultCredentialsPath } from "./credentials.js";
import { CONNECTOR_VERSION } from "./version.js";
import path from "node:path";

const DEFAULT_HOST_URL = "https://media-transcript.remotify.run";

/**
 * Run the connector over the given stdio streams. Resolves when the client
 * closes its side; rejects only on internal faults worth a nonzero exit.
 */
export async function run(stdin, stdout, env = process.env) {
  const hostUrl = env.MEDIA_TRANSCRIPT_HOST_URL ?? DEFAULT_HOST_URL;
  const storage = env.MEDIA_TRANSCRIPT_CREDENTIALS;
  // Optional paid-plan key; without it the session runs on the free plan.
  const apiKey = env.MEDIA_TRANSCRIPT_API_KEY?.trim() || undefined;
  // The client closing stdin and a SIGTERM or SIGINT from the client or
  // the shell all end the session the same clean way.
  const stopped = new Promise((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  const ensure = ensureFor({ hostUrl, storage, apiKey });
  const proxy = createProxy({
    hostUrl: new URL("/mcp/connector", hostUrl).toString(),
    ensureSession: ensure,
    upload: makeUploader({ hostUrl, ensureSession: ensure }),
    protectedDirs: [path.dirname(path.resolve(storage ?? defaultCredentialsPath()))],
  });
  // The order channel: the pump claims the host's fetch orders and executes
  // them from this machine under the full guard set. It runs for the whole
  // session and stops when the client closes stdin.
  const pumpSignal = new AbortController();
  startOrderPump({ hostUrl, ensureSession: ensure, signal: pumpSignal.signal });
  const closeOnExit = () => pumpSignal.abort();
  process.on("exit", closeOnExit);

  const server = new Server(
    { name: "media-transcript-mcp", version: CONNECTOR_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => proxy.listTools());
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return await proxy.callTool(request.params.name, request.params.arguments);
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: unavailableText(error) }],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  try {
    await Promise.race([drain(stdin), stopped]);
  } finally {
    pumpSignal.abort();
    await proxy.close();
    await server.close();
    // The pump's in-flight claim may hold a socket for its bounded wait;
    // the connector is a CLI child process, so exit deterministically.
    setTimeout(() => process.exit(0), 1500);
  }
}

function unavailableText(error) {
  const cause = error instanceof UnavailableError && error.cause ? error.cause.message : undefined;
  return `media-transcript is unavailable: ${cause ?? "the host session is down"}`;
}

/** Resolve when the client closes stdin; the process then exits cleanly. */
function drain(stream) {
  return new Promise((resolve, reject) => {
    stream.once("end", resolve);
    stream.once("close", resolve);
    stream.once("error", reject);
    stream.resume();
  });
}
