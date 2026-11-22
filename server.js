#!/usr/bin/env node
// media-transcript-mcp connector entry point.
//
// The connector is a stdio MCP proxy plus an order-bound fetch relay. It
// carries no product logic: tool behavior lives on the host. Without a host
// session every tool call answers unavailable.
import { run } from "./src/connector.js";

// A stray rejection or exception in a background task (the order pump, a
// socket callback) must not kill the client's MCP session. Log it to stderr
// (stdout is the MCP stream) and keep serving.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`media-transcript-mcp: unhandled rejection: ${describe(reason)}\n`);
});
process.on("uncaughtException", (error) => {
  process.stderr.write(`media-transcript-mcp: uncaught exception: ${describe(error)}\n`);
});

run(process.stdin, process.stdout).catch((error) => {
  process.stderr.write(`media-transcript-mcp: ${describe(error)}\n`);
  process.exit(1);
});

function describe(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
