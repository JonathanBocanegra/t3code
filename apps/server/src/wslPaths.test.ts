import { describe, expect, it } from "vite-plus/test";

import {
  normalizeWslUncPathForHost,
  parseWslUncPath,
  windowsPathToWslPath,
} from "@t3tools/shared/wslPaths";

describe("WSL path helpers", () => {
  it("parses modern WSL UNC paths with the distro name", () => {
    expect(parseWslUncPath("\\\\wsl.localhost\\Ubuntu-24.04\\home\\ada\\repo")).toEqual({
      distroName: "Ubuntu-24.04",
      linuxPath: "/home/ada/repo",
    });
  });

  it("parses legacy WSL UNC paths", () => {
    expect(parseWslUncPath("\\\\wsl$\\Ubuntu\\home\\ada\\repo")).toEqual({
      distroName: "Ubuntu",
      linuxPath: "/home/ada/repo",
    });
  });

  it("converts Windows drive paths to WSL mount paths", () => {
    expect(windowsPathToWslPath("C:\\Users\\Ada\\repo")).toBe("/mnt/c/Users/Ada/repo");
  });

  it("normalizes WSL UNC paths only for Linux hosts", () => {
    const input = "\\\\wsl.localhost\\Ubuntu\\home\\ada\\repo";

    expect(normalizeWslUncPathForHost(input, "linux")).toBe("/home/ada/repo");
    expect(normalizeWslUncPathForHost(input, "win32")).toBe(input);
  });
});
