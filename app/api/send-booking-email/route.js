import { createHash } from "node:crypto";
import { writeAuditLog } from "@/lib/audit-log";
import { createSignedPayload, verifySignedPayload } from "@/lib/auth";
import { readResendDelivery, sendResendEmail } from "@/lib/resend";
import { requireApiPermission } from "@/lib/server-auth";
import { getClientIp, normalizeBrand, rateLimit, rejectCrossSiteRequest } from "@/lib/security";

export const runtime = "nodejs";
export const maxDuration = 30;

const emailPattern = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
const requestIdPattern = /^[a-f0-9-]{36}$/i;
const headers = { "Cache-Control": "private, no-store" };
const reply = (body, status = 200) => Response.json(body, { status, headers });
const maxEncodedAttachmentBytes = 4_000_000;

const names = { pharadol: "Pharadol Production", adisorn: "Adisorn Wedding Studio" };
const replyDefaults = { pharadol: "pharadol.production@gmail.com", adisorn: "adisornweddingstudio@gmail.com" };

function emailSettings(brand) {
  const prefix = brand.toUpperCase();
  const raw = process.env[prefix + "_EMAIL_FROM"]?.trim() || "";
  const address = raw.match(/^[^<>\r\n]+<([^<>\r\n]+)>$/)?.[1]?.trim();
  const from = emailPattern.test(raw) ? `${names[brand]} <${raw}>` : emailPattern.test(address || "") ? raw : "";
  const replyTo = process.env[prefix + "_EMAIL_REPLY_TO"]?.trim() || replyDefaults[brand];
  const preview = process.env.VERCEL_ENV === "preview";
  const testEmail = process.env.BOOKING_TEST_EMAIL?.trim();
  const key = preview ? process.env.BOOKING_TEST_RESEND_API_KEY : process.env.RESEND_API_KEY;
  return { from, replyTo, key, testEmail: preview ? testEmail : undefined, preview };
}

function authorize(request, brand) {
  return requireApiPermission({ request, brandId: brand, permission: "email.send",
    deniedMessage: "ไม่มีสิทธิ์ส่งอีเมลของแบรนด์นี้" });
}

export async function GET(request) {
  const params = request.nextUrl.searchParams;
  const brand = normalizeBrand(params.get("brand"));
  const auth = authorize(request, brand);
  if (auth.response) return auth.response;

  const receipt = verifySignedPayload(request.headers.get("x-email-receipt") || "");
  if (receipt?.type !== "resend-booking-receipt" || receipt.brand !== brand ||
      receipt.actor !== (auth.user.id || auth.user.username)) {
    return reply({ error: "ไม่พบใบยืนยันการรับอีเมล" }, 404);
  }

  const limited = rateLimit({ key: `email-status:${brand}:${auth.user.id}`, limit: 30 });
  if (limited) return limited;
  const { key, preview } = emailSettings(brand);
  const delivery = await readResendDelivery((!preview && process.env.RESEND_STATUS_API_KEY) || key, receipt.id);
  return reply({ status: delivery || "accepted" });
}

export async function POST(request) {
  const blocked = rejectCrossSiteRequest(request);
  if (blocked) return blocked;
  if (Number(request.headers.get("content-length") || 0) > 4_400_000) {
    return reply({ error: "ไฟล์แนบมีขนาดใหญ่เกินไป กรุณาลดขนาดไฟล์" }, 413);
  }

  const payload = await request.json().catch(() => null);
  const brand = normalizeBrand(payload?.brand || payload?.brandId);
  const auth = authorize(request, brand);
  if (auth.response) return auth.response;
  if (normalizeBrand(payload?.expectedBrandId || brand) !== brand) {
    return reply({ error: "แบรนด์ของอีเมลไม่ตรงกับแบรนด์ที่กำลังใช้งาน" }, 403);
  }

  const actor = auth.user.id || auth.user.username;
  const limited = rateLimit({ key: `send-booking-email:${brand}:${actor}:${getClientIp(request)}`,
    limit: 10, windowMs: 600_000, message: "ส่งอีเมลบ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่" });
  if (limited) return limited;

  const to = String(payload?.to || "").trim();
  const subject = String(payload?.subject || "").trim();
  const body = String(payload?.body || "").trim();
  if (!emailPattern.test(to)) return reply({ error: "อีเมลลูกค้าไม่ถูกต้อง" }, 400);
  if (!subject || !body) return reply({ error: "หัวข้อหรือเนื้อหาอีเมลไม่ครบถ้วน" }, 400);

  const attachments = Array.isArray(payload.attachments)
    ? payload.attachments.map((attachment) => ({
      filename: String(attachment?.filename || "").trim(),
      content: String(attachment?.content || "").trim(),
    }))
    : [];
  if (attachments.reduce((sum, attachment) => sum + attachment.content.length, 0) > maxEncodedAttachmentBytes) {
    return reply({ error: "ไฟล์แนบมีขนาดใหญ่เกินไป กรุณาลดขนาดไฟล์" }, 413);
  }
  if (attachments.some(({ filename, content }) => !filename || !content || !/^[A-Za-z0-9+/]+={0,2}$/.test(content))) {
    return reply({ error: "รูปแบบไฟล์แนบไม่ถูกต้อง" }, 400);
  }

  const { from, replyTo, key, testEmail, preview } = emailSettings(brand);
  if (!key || !from || !emailPattern.test(replyTo) || (preview && !emailPattern.test(testEmail || ""))) {
    console.error("BOOKING_EMAIL_CONFIGURATION", { brand });
    return reply({ error: "ระบบส่งอีเมลยังไม่พร้อม กรุณาติดต่อผู้ดูแลระบบ" }, 503);
  }
  if (payload.resendId && !requestIdPattern.test(payload.resendId)) {
    return reply({ error: "ข้อมูลการส่งอีเมลไม่ถูกต้อง" }, 400);
  }

  const html = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/\n/g, "<br />");
  const message = {
    from, to: [testEmail || to], subject, text: body,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.8;color:#18181b">${html}</div>`,
    headers: { "BIMI-Selector": `v=BIMI1; s=${brand};` },
    reply_to: replyTo,
    ...(attachments.length ? { attachments } : {}),
  };
  const keyHash = createHash("sha256").update(JSON.stringify([brand, actor, payload.resendId || "", message])).digest("hex");
  const sent = await sendResendEmail(key, message, "booking-email/" + keyHash);
  await writeAuditLog({
    request, user: auth.user, brand, action: "EMAIL_SENT", resourceType: "booking_email",
    resourceId: sent.provider || "", result: sent.provider ? "success" : "failure",
    metadata: { provider: "resend", status: sent.provider ? "accepted" : "failed", failure: sent.failure },
  });

  if (!sent.provider) {
    if (sent.failure === "resend_429" || sent.failure === "resend_409") {
      return reply({ error: "ระบบส่งอีเมลกำลังประมวลผล กรุณารอสักครู่แล้วลองใหม่" }, 429);
    }
    const uncertain = ["connection", "invalid_response"].includes(sent.failure) || sent.failure.startsWith("resend_5");
    return reply({
      error: uncertain ? "ยังไม่ได้รับการยืนยันจากระบบส่งอีเมล กรุณาลองส่งข้อความเดิมอีกครั้ง"
        : "ไม่สามารถส่งอีเมลได้ กรุณาตรวจสอบที่อยู่ผู้รับแล้วลองอีกครั้ง",
      status: uncertain ? "unknown" : "failed",
    }, 502);
  }

  const receipt = createSignedPayload({ type: "resend-booking-receipt", brand, actor, id: sent.provider }, 90 * 86_400);
  return reply({ id: sent.provider, ok: true, status: "accepted", receipt });
}
