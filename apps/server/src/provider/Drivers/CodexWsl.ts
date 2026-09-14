// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type { CodexSettings } from "@t3tools/contracts";
import { windowsPathToWslPath } from "@t3tools/shared/wslPaths";

import { expandHomePath } from "../../pathExpansion.ts";

export { windowsPathToWslPath } from "@t3tools/shared/wslPaths";

export interface CodexSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
  readonly shell: boolean;
}

export interface CodexWslSpawnInput extends CodexSpawnInput {
  readonly cwd: string;
  readonly extendEnv: true;
  readonly shell: false;
}

const WINDOWS_ENV_NAMES_EXCLUDED_FROM_WSL = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "COMSPEC",
  "ComSpec",
  "SystemDrive",
  "SystemRoot",
  "WINDIR",
  "windir",
]);

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const PREPEND_NATIVE_WSL_BINS =
  'for d in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME"/.nvm/versions/node/*/bin(N-/); do [ -d "$d" ] && PATH="$d:$PATH"; done; export PATH';

export function shouldRunCodexInWsl(
  config: Pick<CodexSettings, "runInWsl">,
  platform: NodeJS.Platform,
): boolean {
  return platform === "win32" && config.runInWsl === true;
}

export function toCodexWslPath(input: string): string {
  const expanded = expandHomePath(input);
  if (NodePath.win32.isAbsolute(expanded)) {
    return windowsPathToWslPath(expanded);
  }
  return expanded.replaceAll("\\", "/");
}

function buildWslShellCommand(input: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly envArgs: ReadonlyArray<string>;
  readonly unsetEnvNames: ReadonlyArray<string>;
}): string {
  const command = [
    "exec",
    "env",
    ...input.unsetEnvNames.flatMap((name) => ["-u", shellSingleQuote(name)]),
    ...input.envArgs.map(shellSingleQuote),
    shellSingleQuote(toCodexWslPath(input.binaryPath)),
    ...input.args.map(shellSingleQuote),
  ].join(" ");

  return `${PREPEND_NATIVE_WSL_BINS}; ${command}`;
}

export function makeCodexWslSpawnInput(input: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homePath?: string;
}): CodexWslSpawnInput {
  const envArgs = Object.entries({
    ...input.env,
    ...(input.homePath ? { CODEX_HOME: toCodexWslPath(input.homePath) } : {}),
  }).flatMap(([key, value]) =>
    value === undefined || WINDOWS_ENV_NAMES_EXCLUDED_FROM_WSL.has(key) ? [] : [`${key}=${value}`],
  );
  const unsetEnvNames = input.homePath || input.env?.CODEX_HOME !== undefined ? [] : ["CODEX_HOME"];

  const spawnInput = {
    command: "wsl.exe",
    args: [
      "--cd",
      toCodexWslPath(input.cwd),
      "--exec",
      "zsh",
      "-fc",
      buildWslShellCommand({
        binaryPath: input.binaryPath,
        args: input.args,
        envArgs,
        unsetEnvNames,
      }),
    ],
    cwd: input.cwd,
    extendEnv: true,
    shell: false,
  } satisfies Omit<CodexWslSpawnInput, "env">;

  return input.env ? { ...spawnInput, env: input.env } : spawnInput;
}
