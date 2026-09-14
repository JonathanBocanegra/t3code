declare const require: NodeJS.Require;
declare const __T3CODE_DESKTOP_DISTRIBUTION__:
  | {
      readonly productName?: string;
    }
  | undefined;

const Electron = require("electron") as typeof import("electron");

const APP_DISPLAY_NAME =
  typeof __T3CODE_DESKTOP_DISTRIBUTION__ === "object" &&
  __T3CODE_DESKTOP_DISTRIBUTION__ !== null &&
  typeof __T3CODE_DESKTOP_DISTRIBUTION__.productName === "string" &&
  __T3CODE_DESKTOP_DISTRIBUTION__.productName.trim().length > 0
    ? __T3CODE_DESKTOP_DISTRIBUTION__.productName.trim()
    : "T3 Code";

function formatStartupError(error: unknown): string {
  if (error instanceof Error) {
    return typeof error.stack === "string" && error.stack.length > 0
      ? error.stack
      : `${error.name}: ${error.message}`;
  }
  return String(error);
}

async function showCopyableStartupError(title: string, error: unknown) {
  const detail = formatStartupError(error);
  const content = `${title}\n\n${detail}`;

  const copy = () => {
    try {
      Electron.clipboard.writeText(content);
    } catch {
      // Best effort only; the startup dialog still shows the full error.
    }
  };

  try {
    const result = await Electron.dialog.showMessageBox({
      type: "error",
      buttons: ["Copy Error", "Close"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      message: title,
      detail,
    });
    if (result.response === 0) {
      copy();
    }
  } catch {
    Electron.dialog.showErrorBox(title, content);
  }
}

process.on("uncaughtException", (error) => {
  void showCopyableStartupError(`${APP_DISPLAY_NAME} failed to start`, error).finally(() => {
    Electron.app.quit();
  });
});

process.on("unhandledRejection", (reason) => {
  void showCopyableStartupError(`${APP_DISPLAY_NAME} failed to start`, reason).finally(() => {
    Electron.app.quit();
  });
});

try {
  require("./main.cjs");
} catch (error) {
  void showCopyableStartupError(`${APP_DISPLAY_NAME} failed to start`, error).finally(() => {
    Electron.app.quit();
  });
}
