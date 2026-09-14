import { describe, expect, it } from "vite-plus/test";

import {
  makeCodexWslSpawnInput,
  shouldRunCodexInWsl,
  toCodexWslPath,
  windowsPathToWslPath,
} from "./CodexWsl.ts";

describe("Codex WSL launch helpers", () => {
  it("only enables WSL launch on Windows when configured", () => {
    expect(shouldRunCodexInWsl({ runInWsl: true }, "win32")).toBe(true);
    expect(shouldRunCodexInWsl({ runInWsl: false }, "win32")).toBe(false);
    expect(shouldRunCodexInWsl({ runInWsl: true }, "linux")).toBe(false);
  });

  it("converts Windows drive paths to WSL mount paths", () => {
    expect(windowsPathToWslPath("C:\\Users\\Ada\\repo")).toBe("/mnt/c/Users/Ada/repo");
    expect(windowsPathToWslPath("D:/Projects/t3code")).toBe("/mnt/d/Projects/t3code");
    expect(toCodexWslPath("/home/ada/repo")).toBe("/home/ada/repo");
  });

  it("converts WSL UNC paths to native Linux paths", () => {
    expect(windowsPathToWslPath("\\\\wsl.localhost\\Ubuntu\\home\\ada\\repo")).toBe(
      "/home/ada/repo",
    );
    expect(windowsPathToWslPath("\\\\wsl$\\Ubuntu\\home\\ada\\repo")).toBe("/home/ada/repo");
  });

  it("builds a wsl.exe command that starts Codex in the WSL working directory", () => {
    const spawn = makeCodexWslSpawnInput({
      binaryPath: "codex",
      args: ["app-server"],
      cwd: "C:\\Users\\Ada\\repo",
      env: { FOO: "bar", PATH: "C:\\Windows\\System32" },
      homePath: "C:\\Users\\Ada\\.codex",
    });

    expect(spawn.command).toBe("wsl.exe");
    expect(spawn.shell).toBe(false);
    expect(spawn.args).toEqual([
      "--cd",
      "/mnt/c/Users/Ada/repo",
      "--exec",
      "zsh",
      "-fc",
      'for d in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME"/.nvm/versions/node/*/bin(N-/); do [ -d "$d" ] && PATH="$d:$PATH"; done; export PATH; exec env ' +
        "'FOO=bar' 'CODEX_HOME=/mnt/c/Users/Ada/.codex' 'codex' 'app-server'",
    ]);
  });

  it("clears shell-provided CODEX_HOME when no Codex home is configured", () => {
    const spawn = makeCodexWslSpawnInput({
      binaryPath: "codex",
      args: ["app-server"],
      cwd: "C:\\Users\\Ada\\repo",
      env: { FOO: "bar" },
    });

    expect(spawn.args.at(-1)).toContain("exec env -u 'CODEX_HOME' 'FOO=bar' 'codex' 'app-server'");
  });
});
