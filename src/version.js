// The connector's version, read once from its own package.json so the
// MCP server and client handshakes always report the published version.
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

export const CONNECTOR_VERSION = String(pkg.version);
