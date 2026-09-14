import { RotatingFileSink } from "@t3tools/shared/logging";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerConfig } from "./config.ts";

const SERVER_ERROR_STREAM_SCHEMA_VERSION = 1;
const SERVER_ERROR_STREAM_MAX_BYTES = 10 * 1024 * 1024;
const SERVER_ERROR_STREAM_MAX_FILES = 10;
const encodeJsonString = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

function formatLogMessagePart(part: unknown): string {
  if (part instanceof Error) {
    return typeof part.stack === "string" && part.stack.length > 0
      ? part.stack
      : `${part.name}: ${part.message}`;
  }
  if (typeof part === "string") return part;
  if (typeof part === "number" || typeof part === "boolean" || typeof part === "bigint") {
    return String(part);
  }
  if (part === null || part === undefined) return String(part);

  return encodeJsonString(toJsonSafeValue(part));
}

function formatLogMessage(message: unknown): string {
  return Array.isArray(message)
    ? message.map(formatLogMessagePart).join(" ")
    : formatLogMessagePart(message);
}

function formatLogLevel(logLevel: unknown): string {
  const candidate = logLevel as { readonly toUpperCase?: unknown };
  if (typeof candidate.toUpperCase === "function") {
    return String(candidate.toUpperCase());
  }
  return String(logLevel).toUpperCase();
}

function isErrorStreamLevel(level: string): boolean {
  const normalized = level.toLowerCase();
  return (
    normalized === "warning" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "fatal"
  );
}

function toJsonSafeValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol" || typeof value === "function") return String(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(typeof value.stack === "string" ? { stack: value.stack } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toJsonSafeValue(entry, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = toJsonSafeValue(entry, seen);
    }
    seen.delete(value);
    return output;
  }
  return String(value);
}

function makeServerErrorStreamLogger(filePath: string): Logger.Logger<unknown, void> {
  let sink: RotatingFileSink | undefined;
  try {
    sink = new RotatingFileSink({
      filePath,
      maxBytes: SERVER_ERROR_STREAM_MAX_BYTES,
      maxFiles: SERVER_ERROR_STREAM_MAX_FILES,
    });
  } catch {
    sink = undefined;
  }

  return Logger.make(({ cause, date, fiber, logLevel, message }) => {
    if (!sink) return;
    const level = formatLogLevel(logLevel);
    if (!isErrorStreamLevel(level)) return;

    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    const causeText = cause.reasons.length > 0 ? Cause.pretty(cause) : undefined;
    const record = {
      schemaVersion: SERVER_ERROR_STREAM_SCHEMA_VERSION,
      timestamp: date.toISOString(),
      level,
      message: formatLogMessage(message),
      annotations: toJsonSafeValue(annotations),
      ...(causeText ? { cause: causeText } : {}),
    };

    try {
      sink.write(`${encodeJsonString(record)}\n`);
    } catch {
      // Diagnostics logging is best-effort and must never affect the server.
    }
  });
}

export const ServerLoggerLive = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const minimumLogLevelLayer = Layer.succeed(References.MinimumLogLevel, config.logLevel);
  const errorStreamLogger = makeServerErrorStreamLogger(config.serverErrorStreamPath);
  const loggerLayer = Logger.layer(
    [Logger.consolePretty(), Logger.tracerLogger, errorStreamLogger],
    {
      mergeWithExisting: false,
    },
  );

  return Layer.mergeAll(loggerLayer, minimumLogLevelLayer);
}).pipe(Layer.unwrap);
