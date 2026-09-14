export interface WslUncPath {
  readonly distroName: string;
  readonly linuxPath: string;
}

export function parseWslUncPath(input: string): WslUncPath | null {
  const normalized = input.replaceAll("\\", "/");
  const match = /^\/\/wsl(?:\.localhost|\$)\/([^/]+)(?:\/(.*))?$/i.exec(normalized);
  if (!match) return null;

  return {
    distroName: match[1]!,
    linuxPath: `/${match[2] ?? ""}`,
  };
}

export function windowsPathToWslPath(input: string): string {
  const wslUncPath = parseWslUncPath(input);
  if (wslUncPath) return wslUncPath.linuxPath;

  const normalized = input.replaceAll("\\", "/");
  const driveMatch = /^([a-zA-Z]):\/?(.*)$/.exec(normalized);
  if (!driveMatch) return normalized;

  const drive = driveMatch[1]!.toLowerCase();
  const rest = driveMatch[2] ?? "";
  return `/mnt/${drive}${rest.length > 0 ? `/${rest}` : ""}`;
}

export function normalizeWslUncPathForHost(input: string, platform: NodeJS.Platform): string {
  if (platform !== "linux") return input;

  return parseWslUncPath(input)?.linuxPath ?? input;
}
