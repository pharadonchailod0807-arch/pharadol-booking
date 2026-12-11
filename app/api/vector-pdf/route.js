import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchPdfBrowser } from "@/lib/pdf-browser";
import { requireApiPermission } from "@/lib/server-auth";
import { getClientIp, rateLimit, rejectCrossSiteRequest } from "@/lib/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const pdfCacheLifetime = 10 * 60 * 1000;
const viewport = { width: 1280, height: 1600, deviceScaleFactor: 1 };
let latestPdf;
let thaiFontCss;

function pdfResponse(buffer, filename) {
  const asciiFilename = filename.replace(/[^\x20-\x7E]/g, "_");
  return new Response(buffer, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function withThaiFont(html) {
  const notoStylesheet = /<link\b[^>]*href=["']https:\/\/fonts\.googleapis\.com\/css2\?family=Noto\+Sans\+Thai[^"']*["'][^>]*>/gi;
  if (!html.match(notoStylesheet)) return html;

  thaiFontCss ??= readFile(join(process.cwd(), "public/equipment/NotoSansThai.ttf"))
    .then((font) => `<style>@font-face{font-family:"Noto Sans Thai";font-style:normal;font-weight:100 900;src:url(data:font/ttf;base64,${font.toString("base64")}) format("truetype")}</style>`)
    .catch((error) => {
      thaiFontCss = undefined;
      throw error;
    });
  return html.replace(notoStylesheet, await thaiFontCss);
}

function allowResource(resource, origin) {
  if (resource.url().startsWith("data:") || resource.url() === "about:blank") return true;
  if (resource.method() !== "GET") return false;

  const url = new URL(resource.url());
  if (url.origin === origin) {
    return url.pathname.startsWith("/_next/static/") || url.pathname === "/_next/image" ||
      (!url.pathname.startsWith("/api/") && /\.(?:css|woff2?|ttf|png|jpe?g|gif|webp|svg|ico)$/i.test(url.pathname));
  }
  return ["https://fonts.googleapis.com", "https://fonts.gstatic.com"].includes(url.origin) &&
    ["stylesheet", "font"].includes(resource.resourceType());
}

export async function POST(request) {
  const blockedCrossSite = rejectCrossSiteRequest(request);
  if (blockedCrossSite) return blockedCrossSite;

  const auth = requireApiPermission({
    request,
    permission: "bookings.view",
    deniedMessage: "ไม่มีสิทธิ์สร้าง PDF ใบจอง",
  });
  if (auth.response) return auth.response;

  const limited = rateLimit({
    key: `vector-pdf:${auth.user.id || auth.user.username}:${getClientIp(request)}`,
    limit: 20,
    windowMs: pdfCacheLifetime,
    message: "สร้าง PDF บ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่",
  });
  if (limited) return limited;

  const payload = await request.json().catch(() => null);
  const html = typeof payload?.html === "string" ? payload.html : "";
  if (html.length < 100) {
    return Response.json({ error: "ไม่พบข้อมูลเอกสารสำหรับสร้าง PDF" }, { status: 400 });
  }
  if (Buffer.byteLength(html) > 4_000_000) {
    return Response.json({ error: "ข้อมูลเอกสารมีขนาดใหญ่เกินไป กรุณาลดขนาดรูปสลิปแล้วลองใหม่" }, { status: 413 });
  }

  const origin = new URL(request.url).origin;
  if (payload.origin !== origin) {
    return Response.json({ error: "ไม่อนุญาตให้สร้าง PDF จากเว็บไซต์อื่น" }, { status: 403 });
  }
  const baseFilename = String(payload.filename || "booking").slice(0, 160)
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  const filename = /\.pdf$/i.test(baseFilename) ? baseFilename : `${baseFilename || "booking"}.pdf`;
  const key = createHash("sha256").update(origin).update("\0").update(String(auth.user.id || auth.user.username))
    .update("\0").update(html).digest("hex");
  if (latestPdf?.key === key && Date.now() < latestPdf.expires) {
    return pdfResponse(latestPdf.buffer, filename);
  }

  let browser;
  let stage = "launch";
  try {
    browser = await launchPdfBrowser(viewport);
    stage = "load";
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on("request", (resource) => {
      let allowed = false;
      try {
        allowed = allowResource(resource, origin);
      } catch {
        // Ignore malformed resource URLs.
      }
      void (allowed ? resource.continue() : resource.abort()).catch(() => {});
    });
    await page.emulateMediaType("screen");
    await page.setContent(await withThaiFont(html), { waitUntil: "load", timeout: 15_000 });
    stage = "images";
    const imagesLoaded = await page.evaluate(() =>
      Array.from(document.images).every((image) => !image.getAttribute("src") || image.naturalWidth > 0)
    );
    if (!imagesLoaded) throw new Error("PDF_IMAGE_LOAD");

    stage = "print";
    const pdf = await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true, timeout: 20_000 });
    const buffer = Buffer.from(pdf);
    latestPdf = { key, buffer, expires: Date.now() + pdfCacheLifetime };
    return pdfResponse(buffer, filename);
  } catch (error) {
    console.error("BOOKING_PDF_FAILED", { stage, timeout: error?.name === "TimeoutError" });
    return Response.json({ error: "ไม่สามารถสร้างไฟล์ PDF ได้ กรุณาลองใหม่", code: "BOOKING_PDF_FAILED" }, { status: 500 });
  } finally {
    await browser?.close().catch(() => {});
  }
}
