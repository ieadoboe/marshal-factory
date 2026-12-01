// Marshal Factory desktop app: a window onto the panel the LaunchAgent com.marshal-factory.panel
// serves on localhost:3000 (bun scripts/install-runner.ts --panel). It uses Chromium, whose
// Secure cookies work on http://localhost, which WebKit (Safari, Swift WKWebView) refuses.
import { app, BrowserWindow, shell } from "electron";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PANEL = "http://localhost:3000";
const boundsFile = () => path.join(app.getPath("userData"), "window.json");

const panelUp = () => fetch(`${PANEL}/auth/sign-in`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);

async function waitForPanel() {
  if (await panelUp()) return true;
  // Not running: ask launchd to start the panel service, then give it a while.
  execFile("/bin/launchctl", ["kickstart", `gui/${process.getuid()}/com.marshal-factory.panel`], () => {});
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await panelUp()) return true;
  }
  return false;
}

function readBounds() {
  try {
    return JSON.parse(fs.readFileSync(boundsFile(), "utf8"));
  } catch {
    return { width: 1400, height: 900 };
  }
}

async function createWindow() {
  const win = new BrowserWindow({
    ...readBounds(),
    minWidth: 900,
    minHeight: 600,
    title: "Marshal Factory",
    backgroundColor: "#171717",
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  win.on("close", () => fs.writeFileSync(boundsFile(), JSON.stringify(win.getBounds())));

  // Links to GitHub, Linear and the like open in the default browser; the panel stays in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(PANEL)) shell.openExternal(url);
    return { action: url.startsWith(PANEL) ? "allow" : "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(PANEL)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  await win.loadFile(path.join(import.meta.dirname, "loading.html"), { query: { state: "starting" } });
  if (await waitForPanel()) win.loadURL(PANEL);
  else win.loadFile(path.join(import.meta.dirname, "loading.html"), { query: { state: "down" } });
}

app.whenReady().then(createWindow);
app.on("activate", () => BrowserWindow.getAllWindows().length === 0 && createWindow());
app.on("window-all-closed", () => process.platform !== "darwin" && app.quit());
