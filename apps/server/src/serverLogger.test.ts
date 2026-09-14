import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerConfig } from "./config.ts";
import { ServerLoggerLive } from "./serverLogger.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);

it.effect("writes error logs to the attachable server error stream", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-logger-test-" });
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), baseDir);

    const config = yield* Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;

      yield* Effect.logInfo("not written to the error stream");
      yield* Effect.logError("websocket rpc failed").pipe(
        Effect.annotateLogs({
          "rpc.method": "server.getConfig",
          "rpc.transport": "websocket",
        }),
      );

      return serverConfig;
    }).pipe(
      Effect.provide(
        Layer.mergeAll(serverConfigLayer, ServerLoggerLive.pipe(Layer.provide(serverConfigLayer))),
      ),
    );

    const raw = yield* fileSystem.readFileString(config.serverErrorStreamPath);
    const lines = raw.trim().split("\n");

    assert.equal(lines.length, 1);
    const record = decodeJson(lines[0] ?? "");
    assert.equal(typeof record, "object");
    assert.notEqual(record, null);
    if (typeof record !== "object" || record === null) return;

    const fields = record as Record<string, unknown>;
    assert.equal(fields.schemaVersion, 1);
    assert.equal(fields.level, "ERROR");
    assert.equal(fields.message, "websocket rpc failed");
    assert.deepEqual(fields.annotations, {
      "rpc.method": "server.getConfig",
      "rpc.transport": "websocket",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
