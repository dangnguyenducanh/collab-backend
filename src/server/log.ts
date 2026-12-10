import { pino, type Logger } from "pino";

// Structured JSON logs on stdout. Rules (SPEC section 8): events only, never one
// line per message, never a token, never document content.
export function makeLogger(gw: string, level: string, dest?: NodeJS.WritableStream): Logger {
  const opts = { level, base: { gw }, timestamp: pino.stdTimeFunctions.isoTime };
  return dest ? pino(opts, dest) : pino(opts);
}
export type { Logger };
