import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import puppeteerCore from "puppeteer-core";
import { requireApiPermission } from "@/lib/server-auth";
import {
  getClientIp,
  rateLimit,
  rejectCrossSiteRequest,
} from "@/lib/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

let chromiumPathPromise;
let latestPdfCache = null;

const PDF_CACHE_TTL_MS = 10 * 60 * 1000;

const sanitizeFilename = (value) => {
  const cleaned = String(value || "booking.pdf")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return cleaned.toLowerCase().endsWith(".pdf")
    ? cleaned
    : `${cleaned || "booking"}.pdf`;
};

const createPdfResponse = (pdfBuffer, filename) =>
  new Response(new ReadableStream({
    pull(controller) {
      const chunk = pdfBuffer.subarray(0, 64 * 1024);
      controller.enqueue(chunk);
      pdfBuffer = pdfBuffer.subarray(chunk.length);
      if (!pdfBuffer.length) controller.close();
    },
  }), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition":
        `attachment; filename="booking.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    },
  });

const getLocalChromePath = () => {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  return candidates.find((path) => existsSync(path)) || "";
};

const launchBrowser = async () => {
  if (process.env.VERCEL_ENV) {
    const { default: chromium } = await import("@sparticuz/chromium");
    // Concurrent cold starts must share extraction of the bundled binary.
    chromiumPathPromise ??= chromium.executablePath().catch((error) => {
      chromiumPathPromise = undefined;
      throw error;
    });
    const executablePath = await chromiumPathPromise;

    return puppeteerCore.launch({
      // launch adds Puppeteer's defaults. defaultArgs() itself is asynchronous.
      args: chromium.args,
      executablePath,
      headless: "shell",
      defaultViewport: {
        width: 1280,
        height: 1600,
        deviceScaleFactor: 1,
      },
    });
  }

  const localChromePath = getLocalChromePath();

  if (localChromePath) {
    return puppeteerCore.launch({
      executablePath: localChromePath,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
      ],
      defaultViewport: {
        width: 1280,
        height: 1600,
        deviceScaleFactor: 1,
      },
    });
  }

  const puppeteer = await import("puppeteer");

  return puppeteer.default.launch({
    headless: true,
    defaultViewport: {
      width: 1280,
      height: 1600,
      deviceScaleFactor: 1,
    },
  });
};

export async function POST(request) {
  let browser;
  let page;
  let stage = "request";
  try {
    const blockedCrossSite = rejectCrossSiteRequest(request);
    if (blockedCrossSite) return blockedCrossSite;

    const auth = requireApiPermission({
      request,
      permission: "bookings.view",
      deniedMessage: "ไม่มีสิทธิ์สร้าง PDF ใบจอง",
    });
    if (auth.response) return auth.response;

    const limited = rateLimit({
      key: `vector-pdf:${auth.user?.id || auth.user?.username}:${getClientIp(request)}`,
      limit: 20,
      windowMs: 10 * 60 * 1000,
      message: "สร้าง PDF บ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่",
    });
    if (limited) return limited;

    const payload = await request.json();
    const html = String(payload?.html || "");
    const suppliedOrigin = String(payload?.origin || "");
    const filename = sanitizeFilename(payload?.filename);

    if (!html || html.length < 100) {
      return Response.json(
        { error: "ไม่พบข้อมูลเอกสารสำหรับสร้าง PDF" },
        { status: 400 }
      );
    }

    if (html.length > 4_000_000) {
      return Response.json(
        {
          error:
            "ข้อมูลเอกสารมีขนาดใหญ่เกินไป กรุณาลดขนาดรูปสลิปแล้วลองใหม่",
        },
        { status: 413 }
      );
    }

    const requestOrigin = new URL(request.url).origin;

    let documentOrigin;

    try {
      documentOrigin = new URL(suppliedOrigin).origin;
    } catch {
      return Response.json(
        { error: "ที่อยู่เว็บไซต์สำหรับสร้าง PDF ไม่ถูกต้อง" },
        { status: 400 }
      );
    }

    const requestHost =
      request.headers.get("host") || "";

    const documentHost =
      new URL(documentOrigin).host;

    if (
      documentOrigin !== requestOrigin &&
      documentHost !== requestHost
    ) {
      return Response.json(
        { error: "ไม่อนุญาตให้สร้าง PDF จากเว็บไซต์อื่น" },
        { status: 403 }
      );
    }

    const serverCacheKey = createHash("sha256")
      .update(filename)
      .update("\u0000")
      .update(html)
      .digest("hex");

    if (
      latestPdfCache?.key === serverCacheKey &&
      Date.now() - latestPdfCache.createdAt <
        PDF_CACHE_TTL_MS &&
      latestPdfCache.buffer?.length > 0
    ) {
      return createPdfResponse(
        latestPdfCache.buffer,
        filename
      );
    }

    stage = "chromium";
    browser = await launchBrowser();

    page = await browser.newPage();

    page.setDefaultNavigationTimeout(30_000);
    page.setDefaultTimeout(30_000);

    await page.setCacheEnabled(true);
    await page.setRequestInterception(true);

    page.on("request", (resourceRequest) => {
      const resourceUrl = resourceRequest.url();

      if (
        resourceUrl.startsWith("data:") ||
        resourceUrl.startsWith("about:")
      ) {
        resourceRequest.continue().catch(() => {});
        return;
      }

      try {
        const parsedUrl = new URL(resourceUrl);

        const allowed =
          parsedUrl.origin === documentOrigin ||
          parsedUrl.hostname === "fonts.googleapis.com" ||
          parsedUrl.hostname === "fonts.gstatic.com";

        if (allowed) {
          resourceRequest.continue().catch(() => {});
        } else {
          resourceRequest.abort().catch(() => {});
        }
      } catch {
        resourceRequest.abort().catch(() => {});
      }
    });

    await page.emulateMediaType("screen");

    stage = "document";
    await page.setContent(html, {
      waitUntil: "load",
      timeout: 30_000,
    });

    stage = "assets";
    const missing = await page.evaluate(async () => {
      const images = Array.from(document.images);
      for (const image of images) image.loading = "eager";

      const verify = async () => {
        try {
          await document.fonts.ready;
          const thai = await document.fonts.load('400 16px "IBM Plex Sans Thai"', "ใบจอง");
          if (!thai.length || Array.from(document.fonts).some(face => face.status === "error")) {
            return "font";
          }
        } catch {
          return "font";
        }
        for (const [index, image] of images.entries()) {
          try {
            await image.decode();
            if (!image.naturalWidth || !image.naturalHeight) return "image:" + (index + 1);
          } catch {
            return "image:" + (index + 1);
          }
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return null;
      };
      return Promise.race([
        verify(),
        new Promise(resolve => setTimeout(() => resolve("assets-timeout"), 15000)),
      ]);
    });
    if (missing) {
      stage = /^(font|image:\d+|assets-timeout)$/.test(missing) ? missing : "assets";
      throw new Error("Required PDF asset unavailable");
    }

    stage = "print";
    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
      margin: {
        top: "0",
        right: "0",
        bottom: "0",
        left: "0",
      },
      timeout: 45_000,
    });

    // Do not keep unusually large documents alive between invocations.
    latestPdfCache = pdf.byteLength <= 4_000_000
      ? { key: serverCacheKey, buffer: pdf, createdAt: Date.now() }
      : null;
    return createPdfResponse(pdf, filename);
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || stage === "assets-timeout";
    const messages = {
      request: "อ่านข้อมูลเอกสารไม่ได้",
      chromium: "เปิดโปรแกรมสร้าง PDF ไม่สำเร็จ",
      document: "โหลดหน้าเอกสารไม่สำเร็จ",
      font: "โหลดฟอนต์ภาษาไทย IBM Plex Sans Thai ไม่สำเร็จ",
      print: "พิมพ์เอกสาร PDF ไม่สำเร็จ",
    };
    const message = timeout
      ? "หมดเวลารอสร้าง PDF"
      : stage.startsWith("image:")
        ? `โหลดรูปภาพที่ ${stage.split(":")[1]} ไม่สำเร็จ`
        : messages[stage] || "โหลดทรัพยากรของเอกสารไม่สำเร็จ";
    // Never log the submitted HTML, signed URLs or payment data.
    console.error("Vector PDF generation error", {
      stage, name: error?.name, code: error?.code, cause: error?.cause?.code,
    });
    return Response.json(
      { error: message, stage },
      { status: timeout ? 504 : stage === "request" ? 400 : 500 }
    );
  } finally {
    if (page) {
      await page.close().catch(() => {});
    }

    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
