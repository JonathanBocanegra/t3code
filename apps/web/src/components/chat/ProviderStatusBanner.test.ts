import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { shouldShowProviderStatusBanner } from "./ProviderStatusBanner";

const baseProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-16T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    ...baseProvider,
    ...overrides,
  };
}

describe("shouldShowProviderStatusBanner", () => {
  it("hides the initial unchecked provider placeholder", () => {
    expect(
      shouldShowProviderStatusBanner(
        provider({
          installed: false,
          status: "warning",
          auth: { status: "unknown" },
          message: "Codex provider status has not been checked in this session yet.",
        }),
      ),
    ).toBe(false);
  });

  it("shows actionable warning statuses", () => {
    expect(
      shouldShowProviderStatusBanner(
        provider({
          status: "warning",
          auth: { status: "unknown" },
          message: "Codex is installed, but could not fully verify authentication.",
        }),
      ),
    ).toBe(true);
  });

  it("shows provider errors", () => {
    expect(
      shouldShowProviderStatusBanner(
        provider({
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex CLI (`codex`) is not installed or not on PATH.",
        }),
      ),
    ).toBe(true);
  });
});
