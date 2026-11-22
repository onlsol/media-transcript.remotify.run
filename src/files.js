// Authorized local-file transfer. The connector reads only files at paths
// the caller explicitly selected in parameters the host's tool schema marked
// with x-media-file, transfers their bytes with a declared format derived
// from the filename extension, and replaces the argument with an unguessable
// reference. Paths never leave this process; content validation happens on
// the host under the declared format.
//
// Reading goes through one file handle: open (non-blocking, so a FIFO cannot
// hang the open), fstat that same handle, require a regular file, and read
// at most the bound plus one byte. Nothing is decided on a path that could
// change between the check and the read.
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { defaultCredentialsPath } from "./credentials.js";

export const MAX_FILE_BYTES = 8 * 1024 * 1024;

const DECLARED_FORMATS = new Set(["srt", "vtt", "json"]);

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

export class FileTransferError extends Error {
  constructor(message) {
    super(message);
    this.name = "FileTransferError";
  }
}

/** Answer the names of parameters the tool schema marks as local files. */
export function fileParameterNames(tool) {
  const properties = tool?.inputSchema?.properties ?? {};
  return Object.entries(properties)
    .filter(([, schema]) => schema && schema["x-media-file"] === true)
    .map(([name]) => name);
}

/** Derive the declared format from the filename extension. */
export function declaredFormatOf(filePath) {
  const extension = path.extname(filePath).replace(/^\./, "").toLowerCase();
  if (!DECLARED_FORMATS.has(extension)) {
    throw new FileTransferError(
      `the file type .${extension.slice(0, 16) || "?"} is not supported; use srt, vtt, or json`,
    );
  }
  return extension;
}

/** The connector's own directories no tool call may read from. */
export function defaultProtectedDirs() {
  return [path.dirname(path.resolve(defaultCredentialsPath()))];
}

/**
 * Prepare one call's uploads: read each flagged argument's file within the
 * byte bound, upload it bound to the call reference, and answer the
 * forwarded arguments with the file reference in place of the path. A file
 * parameter the schema does not require may be omitted.
 */
export async function prepareFileArgs({
  tool,
  args,
  callRef,
  upload,
  maxBytes = MAX_FILE_BYTES,
  protectedDirs = defaultProtectedDirs(),
}) {
  const names = fileParameterNames(tool);
  if (names.length === 0) return { forwarded: args, uploads: [] };
  const required = new Set(Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : []);
  const forwarded = { ...args };
  const uploads = [];
  for (const name of names) {
    const filePath = forwarded[name];
    if ((filePath === undefined || filePath === null) && !required.has(name)) continue;
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new FileTransferError(`the parameter ${name} must be a local file path`);
    }
    const declaredFormat = declaredFormatOf(filePath);
    const bytes = await readBounded(filePath, maxBytes, protectedDirs);
    const uploadRef = randomUUID();
    const byteLength = bytes.length;
    const uploaded = await upload({
      callRef,
      uploadRef,
      declaredFormat,
      byteLength,
      bytesB64: bytes.toString("base64"),
    });
    uploads.push({ name, callRef, uploadRef, declaredFormat, byteLength });
    forwarded[name] = uploaded.fileRef;
  }
  return { forwarded, uploads };
}

/**
 * Read one selected file through a single handle, refusing anything that
 * is not a regular file, lies in a protected directory, or exceeds the
 * bound. Errors never carry the path.
 */
async function readBounded(filePath, maxBytes, protectedDirs) {
  let real;
  try {
    real = await fs.realpath(filePath);
  } catch (error) {
    throw fsError(error);
  }
  for (const dir of protectedDirs) {
    const protectedReal = await realpathOrSelf(dir);
    if (real === protectedReal || real.startsWith(`${protectedReal}${path.sep}`)) {
      throw new FileTransferError("the selected file lies in the connector's own credential storage");
    }
  }
  let handle;
  try {
    handle = await fs.open(real, OPEN_FLAGS);
  } catch (error) {
    throw fsError(error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new FileTransferError("the selected path is not a regular file");
    }
    if (info.size > maxBytes) {
      throw new FileTransferError("the local file exceeds the transfer bound");
    }
    // The size can change after fstat: read at most one byte past the bound
    // and refuse if it arrives.
    const limit = maxBytes + 1;
    const chunks = [];
    let total = 0;
    while (total < limit) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, limit - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    const bytes = Buffer.concat(chunks, total);
    if (bytes.length > maxBytes) {
      throw new FileTransferError("the local file exceeds the transfer bound");
    }
    return bytes;
  } catch (error) {
    if (error instanceof FileTransferError) throw error;
    throw fsError(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function realpathOrSelf(dir) {
  try {
    return await fs.realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Map a filesystem error to a transfer error that never names the path. */
function fsError(error) {
  switch (error?.code) {
    case "ENOENT":
    case "ENOTDIR":
      return new FileTransferError("the selected file does not exist");
    case "EACCES":
    case "EPERM":
      return new FileTransferError("the selected file cannot be read");
    case "ELOOP":
      return new FileTransferError("the selected path is not a regular file");
    case "EISDIR":
      return new FileTransferError("the selected path is not a regular file");
    default:
      return new FileTransferError("the selected file could not be read");
  }
}
