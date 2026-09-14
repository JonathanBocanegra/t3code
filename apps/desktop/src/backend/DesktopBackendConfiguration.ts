import { parsePersistedServerObservabilitySettings } from "@t3tools/shared/serverSettings";
import { parseWslUncPath, windowsPathToWslPath } from "@t3tools/shared/wslPaths";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import {
  readSettings as readDesktopSettings,
  type DesktopSettings,
} from "../settings/DesktopAppSettings.ts";

export interface DesktopBackendConfigurationShape {
  readonly resolve: Effect.Effect<
    DesktopBackendManager.DesktopBackendStartConfig,
    PlatformError.PlatformError
  >;
}

export class DesktopBackendConfiguration extends Context.Service<
  DesktopBackendConfiguration,
  DesktopBackendConfigurationShape
>()("@t3tools/desktop/backend/DesktopBackendConfiguration") {}

interface BackendObservabilitySettings {
  readonly otlpTracesUrl: Option.Option<string>;
  readonly otlpMetricsUrl: Option.Option<string>;
}

const emptyBackendObservabilitySettings: BackendObservabilitySettings = {
  otlpTracesUrl: Option.none(),
  otlpMetricsUrl: Option.none(),
};

const DESKTOP_BACKEND_ENV_NAMES = [
  "T3CODE_PORT",
  "T3CODE_MODE",
  "T3CODE_NO_BROWSER",
  "T3CODE_HOST",
  "T3CODE_DESKTOP_WS_URL",
  "T3CODE_DESKTOP_LAN_ACCESS",
  "T3CODE_DESKTOP_LAN_HOST",
  "T3CODE_DESKTOP_HTTPS_ENDPOINTS",
  "T3CODE_DESKTOP_BOOTSTRAP_BASE64",
  "T3CODE_TAILSCALE_SERVE",
  "T3CODE_TAILSCALE_SERVE_PORT",
] as const;

const backendChildEnvPatch = (): Record<string, string | undefined> =>
  Object.fromEntries(DESKTOP_BACKEND_ENV_NAMES.map((name) => [name, undefined]));

const { logWarning: logBackendConfigurationWarning } = DesktopObservability.makeComponentLogger(
  "desktop-backend-configuration",
);

function trimWindowsPathSeparator(value: string): string {
  return value.replace(/[\\/]$/, "");
}

function joinWindowsPath(first: string, ...rest: ReadonlyArray<string>): string {
  return rest.reduce(
    (current, segment) => `${trimWindowsPathSeparator(current)}\\${segment.replace(/^[\\/]/, "")}`,
    first,
  );
}

function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
}

function windowsWslPath(env: NodeJS.ProcessEnv = process.env): string {
  return joinWindowsPath(windowsSystemRoot(env), "System32", "wsl.exe");
}

function joinPosixPath(first: string, ...rest: ReadonlyArray<string>): string {
  return rest.reduce(
    (current, segment) => `${current.replace(/\/$/, "")}/${segment.replace(/^\//, "")}`,
    first,
  );
}

function resolveConfiguredWslBackendLaunch(input: {
  readonly environment: DesktopEnvironment.DesktopEnvironmentShape;
  readonly desktopSettings: DesktopSettings;
}): {
  readonly executablePath: string;
  readonly entryPath: string;
  readonly cwd: string;
  readonly processCwd: string;
  readonly launch: DesktopBackendManager.DesktopBackendLaunch;
  readonly t3Home: string;
} | null {
  if (input.environment.platform !== "win32") return null;

  const root = parseWslUncPath(input.desktopSettings.wslBackendRoot);
  if (!root) return null;

  return {
    executablePath: windowsWslPath(),
    entryPath: joinWindowsPath(
      input.desktopSettings.wslBackendRoot,
      "apps",
      "server",
      "dist",
      "bin.mjs",
    ),
    cwd: input.desktopSettings.wslBackendRoot,
    processCwd: windowsSystemRoot(),
    launch: {
      type: "wsl",
      distroName: root.distroName,
      linuxEntryPath: joinPosixPath(root.linuxPath, "apps", "server", "dist", "bin.mjs"),
      linuxCwd: root.linuxPath,
    },
    t3Home: windowsPathToWslPath(input.environment.baseDir),
  };
}

function resolveEnvironmentWslBackendLaunch(
  environment: DesktopEnvironment.DesktopEnvironmentShape,
): {
  readonly executablePath: string;
  readonly entryPath: string;
  readonly cwd: string;
  readonly processCwd: string;
  readonly launch: DesktopBackendManager.DesktopBackendLaunch;
  readonly t3Home: string;
} | null {
  if (environment.platform !== "win32") return null;

  const entryPath = parseWslUncPath(environment.backendEntryPath);
  const cwd = parseWslUncPath(environment.backendCwd);
  if (!entryPath || !cwd || entryPath.distroName !== cwd.distroName) return null;

  return {
    executablePath: windowsWslPath(),
    entryPath: environment.backendEntryPath,
    cwd: environment.backendCwd,
    processCwd: windowsSystemRoot(),
    launch: {
      type: "wsl",
      distroName: entryPath.distroName,
      linuxEntryPath: entryPath.linuxPath,
      linuxCwd: cwd.linuxPath,
    },
    t3Home: windowsPathToWslPath(environment.baseDir),
  };
}

function resolveWslBackendLaunch(input: {
  readonly environment: DesktopEnvironment.DesktopEnvironmentShape;
  readonly desktopSettings: DesktopSettings;
}) {
  return (
    resolveConfiguredWslBackendLaunch(input) ??
    resolveEnvironmentWslBackendLaunch(input.environment)
  );
}

const readPersistedDesktopSettings: Effect.Effect<
  DesktopSettings,
  never,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  return yield* readDesktopSettings(
    fileSystem,
    environment.desktopSettingsPath,
    environment.appVersion,
  );
});

const readPersistedBackendObservabilitySettings: Effect.Effect<
  BackendObservabilitySettings,
  never,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const exists = yield* fileSystem
    .exists(environment.serverSettingsPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return emptyBackendObservabilitySettings;
  }

  const raw = yield* fileSystem.readFileString(environment.serverSettingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) {
    yield* logBackendConfigurationWarning(
      "failed to read persisted backend observability settings",
    );
    return emptyBackendObservabilitySettings;
  }

  const parsed = parsePersistedServerObservabilitySettings(raw.value);
  return {
    otlpTracesUrl: Option.fromNullishOr(parsed.otlpTracesUrl),
    otlpMetricsUrl: Option.fromNullishOr(parsed.otlpMetricsUrl),
  };
});

const resolveBackendStartConfig = Effect.fn("desktop.backendConfiguration.resolveStartConfig")(
  function* (input: {
    readonly bootstrapToken: string;
    readonly desktopSettings: DesktopSettings;
    readonly observabilitySettings: BackendObservabilitySettings;
  }): Effect.fn.Return<
    DesktopBackendManager.DesktopBackendStartConfig,
    never,
    DesktopEnvironment.DesktopEnvironment | DesktopServerExposure.DesktopServerExposure
  > {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const backendExposure = yield* serverExposure.backendConfig;
    const wslLaunch = resolveWslBackendLaunch({
      environment,
      desktopSettings: input.desktopSettings,
    });
    const childEnv =
      wslLaunch === null
        ? {
            ...backendChildEnvPatch(),
            ELECTRON_RUN_AS_NODE: "1",
          }
        : {
            ...backendChildEnvPatch(),
            ELECTRON_RUN_AS_NODE: undefined,
          };

    return {
      executablePath: wslLaunch?.executablePath ?? process.execPath,
      entryPath: wslLaunch?.entryPath ?? environment.backendEntryPath,
      cwd: wslLaunch?.cwd ?? environment.backendCwd,
      ...(wslLaunch ? { processCwd: wslLaunch.processCwd } : {}),
      env: childEnv,
      ...(wslLaunch ? { launch: wslLaunch.launch } : {}),
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: backendExposure.port,
        t3Home: wslLaunch?.t3Home ?? environment.baseDir,
        host: backendExposure.bindHost,
        desktopBootstrapToken: input.bootstrapToken,
        tailscaleServeEnabled: backendExposure.tailscaleServeEnabled,
        tailscaleServePort: backendExposure.tailscaleServePort,
        ...Option.match(input.observabilitySettings.otlpTracesUrl, {
          onNone: () => ({}),
          onSome: (otlpTracesUrl) => ({ otlpTracesUrl }),
        }),
        ...Option.match(input.observabilitySettings.otlpMetricsUrl, {
          onNone: () => ({}),
          onSome: (otlpMetricsUrl) => ({ otlpMetricsUrl }),
        }),
      },
      httpBaseUrl: backendExposure.httpBaseUrl,
      captureOutput: true,
    };
  },
);

export const layer = Layer.effect(
  DesktopBackendConfiguration,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const crypto = yield* Crypto.Crypto;
    const tokenRef = yield* Ref.make(Option.none<string>());
    const getOrCreateBootstrapToken = Effect.gen(function* () {
      const existing = yield* Ref.get(tokenRef);
      if (Option.isSome(existing)) {
        return existing.value;
      }

      const token = Encoding.encodeHex(yield* crypto.randomBytes(24));
      yield* Ref.set(tokenRef, Option.some(token));
      return token;
    });

    return DesktopBackendConfiguration.of({
      resolve: Effect.gen(function* () {
        const bootstrapToken = yield* getOrCreateBootstrapToken;
        const desktopSettings = yield* readPersistedDesktopSettings.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        );
        const observabilitySettings = yield* readPersistedBackendObservabilitySettings.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        );
        return yield* resolveBackendStartConfig({
          bootstrapToken,
          desktopSettings,
          observabilitySettings,
        }).pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
          Effect.provideService(DesktopServerExposure.DesktopServerExposure, serverExposure),
        );
      }).pipe(Effect.withSpan("desktop.backendConfiguration.resolve")),
    });
  }),
);
