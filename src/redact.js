// Log redaction: the connector's logger never emits credential material.
// Every message passes through a scrubber holding the live secret values.
/** Build a scrubber that replaces known secret values in any string. */
export function createRedactor(secrets) {
  const live = [...secrets].filter((value) => typeof value === "string" && value.length > 0);
  return function redact(message) {
    let text = String(message);
    for (const secret of live) {
      text = text.split(secret).join("[redacted]");
    }
    return text;
  };
}
