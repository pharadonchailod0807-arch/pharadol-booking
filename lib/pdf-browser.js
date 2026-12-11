import "server-only";
import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";

let chromiumReady;

export async function launchPdfBrowser(defaultViewport) {
  if (process.env.VERCEL_ENV) {
    chromiumReady ??= import("@sparticuz/chromium").then(async ({ default: chromium }) => ({
      executablePath: await chromium.executablePath(),
      args: chromium.args,
      headless: "shell",
    })).catch((error) => {
      chromiumReady = undefined;
      throw error;
    });
    return puppeteer.launch({ ...await chromiumReady, defaultViewport, timeout: 15_000 });
  }

  const executablePath = [
    process.env.CHROME_EXECUTABLE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find((path) => path && existsSync(path));
  const launcher = executablePath ? puppeteer : (await import("puppeteer")).default;
  return launcher.launch({
    executablePath,
    defaultViewport,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    timeout: 15_000,
  });
}
