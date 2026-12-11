import { google } from "googleapis";
import { writeAuditLog } from "@/lib/audit-log";
import { requireApiPermission } from "@/lib/server-auth";
import {
  getClientIp,
  normalizeBrand,
  rateLimit,
  rejectCrossSiteRequest,
} from "@/lib/security";

export const runtime = "nodejs";
export const maxDuration = 60;

const BRAND_CONFIG = {
  pharadol: {
    clientId: process.env.PHARADOL_GOOGLE_CLIENT_ID,
    clientSecret: process.env.PHARADOL_GOOGLE_CLIENT_SECRET,
    refreshToken: process.env.PHARADOL_GOOGLE_REFRESH_TOKEN,
    senderName: "Pharadol Production",
    senderEmail: "pharadol.production@gmail.com",
  },
  adisorn: {
    clientId: process.env.ADISORN_GOOGLE_CLIENT_ID,
    clientSecret: process.env.ADISORN_GOOGLE_CLIENT_SECRET,
    refreshToken: process.env.ADISORN_GOOGLE_REFRESH_TOKEN,
    senderName: "Adisorn Wedding Studio",
    senderEmail: "adisornweddingstudio@gmail.com",
  },
};

const BRAND_NAMES = {
  pharadol: "Pharadol",
  adisorn: "Adisorn",
};

const GOOGLE_CREDENTIAL_ENV_NAMES = {
  pharadol:
    "PHARADOL_GOOGLE_CLIENT_ID, PHARADOL_GOOGLE_CLIENT_SECRET และ PHARADOL_GOOGLE_REFRESH_TOKEN",
  adisorn:
    "ADISORN_GOOGLE_CLIENT_ID, ADISORN_GOOGLE_CLIENT_SECRET และ ADISORN_GOOGLE_REFRESH_TOKEN",
};

const EMAIL_PATTERN = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
const MAX_GMAIL_ATTACHMENT_BYTES = 24 * 1024 * 1024;

const normalizeEmail = (value) => {
  if (typeof value === "string") {
    return value.trim();
  }

  if (value && typeof value === "object") {
    return String(value.email || value.address || value.value || "").trim();
  }

  return "";
};

const normalizeBase64Content = (value) =>
  String(value || "")
    .trim()
    .replace(/^data:application\/pdf;base64,/i, "")
    .replace(/\s/g, "");

const estimateBase64Bytes = (value) =>
  Math.floor((String(value || "").replace(/\s/g, "").length * 3) / 4);

const encodeMimeWord = (value) =>
  `=?UTF-8?B?${Buffer.from(String(value || ""), "utf8").toString("base64")}?=`;

const sanitizeHeaderValue = (value) =>
  String(value || "").replace(/[\r\n]+/g, " ").trim();

const sanitizeFilename = (value) =>
  String(value || "booking.pdf")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/[\r\n]+/g, " ")
    .trim() || "booking.pdf";

const wrapBase64 = (value) =>
  String(value || "")
    .match(/.{1,76}/g)
    ?.join("\r\n") || "";

const toBase64Url = (value) =>
  Buffer.from(value, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

const buildRawMessage = ({
  senderName,
  senderEmail,
  to,
  subject,
  text,
  html,
  attachment,
}) => {
  const boundary = `booking_pdf_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2)}`;
  const filename = sanitizeFilename(attachment.filename);
  const safeTo = sanitizeHeaderValue(to);
  const safeSenderEmail = sanitizeHeaderValue(senderEmail);
  const safeSenderName = encodeMimeWord(senderName);
  const safeSubject = encodeMimeWord(subject);
  const bodyContent = String(html || text || "");
  const bodyContentType = html
    ? 'Content-Type: text/html; charset="UTF-8"'
    : 'Content-Type: text/plain; charset="UTF-8"';
  const encodedBody = Buffer.from(bodyContent, "utf8").toString("base64");
  const attachmentContent = String(attachment.content || "").replace(/\s/g, "");

  const message = [
    `From: ${safeSenderName} <${safeSenderEmail}>`,
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    bodyContentType,
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(encodedBody),
    "",
    `--${boundary}`,
    `Content-Type: application/pdf; name="${filename}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${filename}"`,
    "",
    wrapBase64(attachmentContent),
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");

  return toBase64Url(message);
};

const getDrivePdfAttachmentContent = async ({ drive, fileId }) => {
  const normalizedFileId = String(fileId || "").trim();

  if (!normalizedFileId) return "";

  const { data } = await drive.files.get(
    {
      fileId: normalizedFileId,
      alt: "media",
      supportsAllDrives: true,
    },
    {
      responseType: "arraybuffer",
    }
  );

  return Buffer.from(data).toString("base64");
};

const getReadableGoogleError = (error, brandId) => {
  const googleErrorData = error?.response?.data || {};
  const rawGoogleError =
    googleErrorData.error_description ||
    googleErrorData.message ||
    googleErrorData.error ||
    error?.message ||
    "ส่งอีเมลผ่าน Gmail ไม่สำเร็จ";
  const googleError =
    typeof rawGoogleError === "string"
      ? rawGoogleError
      : rawGoogleError?.message ||
        rawGoogleError?.error_description ||
        rawGoogleError?.error ||
        (() => {
          try {
            return JSON.stringify(rawGoogleError);
          } catch {
            return "ส่งอีเมลผ่าน Gmail ไม่สำเร็จ";
          }
        })();
  const normalizedGoogleError = String(googleError).toLowerCase();

  if (
    normalizedGoogleError.includes("client secret") ||
    normalizedGoogleError.includes("invalid_client") ||
    normalizedGoogleError.includes("unauthorized_client")
  ) {
    return `Google Client Secret ไม่ถูกต้อง กรุณาตรวจค่า ${GOOGLE_CREDENTIAL_ENV_NAMES[brandId] || GOOGLE_CREDENTIAL_ENV_NAMES.pharadol} ให้ตรงกับ OAuth Client ที่ใช้ขอ refresh token`;
  }

  if (
    normalizedGoogleError.includes("invalid_grant") ||
    normalizedGoogleError.includes("token has been expired") ||
    normalizedGoogleError.includes("revoked")
  ) {
    return "Google refresh token ใช้ไม่ได้หรือหมดอายุ กรุณาเชื่อมต่อ Google ใหม่เพื่อขอ refresh token ชุดใหม่";
  }

  if (
    normalizedGoogleError.includes("api has not been used") ||
    normalizedGoogleError.includes("disabled") ||
    normalizedGoogleError.includes("access not configured") ||
    normalizedGoogleError.includes("gmail api")
  ) {
    return "Gmail API ยังไม่ได้เปิดใช้งาน กรุณาเปิด Gmail API ใน Google Cloud แล้วลองส่งอีกครั้ง";
  }

  if (
    normalizedGoogleError.includes("insufficient") ||
    normalizedGoogleError.includes("permission") ||
    normalizedGoogleError.includes("scope")
  ) {
    return "Google token ยังไม่มีสิทธิ์ส่งอีเมลผ่าน Gmail กรุณาเชื่อมต่อ Google ใหม่เพื่ออนุญาตสิทธิ์ Gmail Compose หรือ Gmail Send";
  }

  return "ไม่สามารถส่งอีเมลผ่าน Gmail ได้ กรุณาตรวจสอบข้อมูลแล้วลองอีกครั้ง";
};

export async function POST(request) {
  let brandId = "";

  try {
    const blockedCrossSite = rejectCrossSiteRequest(request);
    if (blockedCrossSite) return blockedCrossSite;

    const payload = await request.json().catch(() => null);
    brandId = normalizeBrand(payload?.brandId || payload?.brand);
    const expectedBrandId = normalizeBrand(payload?.expectedBrandId || brandId);
    const config = BRAND_CONFIG[brandId] || null;
    const to = normalizeEmail(payload?.to || payload?.customerEmail || payload?.email);
    const subject = String(payload?.subject || "").trim();
    const text = String(payload?.text || payload?.body || "").trim();
    const html = String(payload?.html || "").trim();
    const attachment = {
      filename: String(payload?.filename || payload?.attachment?.filename || "")
        .trim(),
      content: normalizeBase64Content(
        payload?.pdfBase64 || payload?.attachment?.content
      ),
      driveFileId: String(
        payload?.pdfDriveFileId ||
          payload?.driveFileId ||
          payload?.attachment?.driveFileId ||
          ""
      ).trim(),
    };

    if (!config) {
      return Response.json(
        { success: false, error: "ไม่พบแบรนด์สำหรับส่งอีเมลผ่าน Gmail" },
        { status: 400 }
      );
    }

    const auth = requireApiPermission({
      request,
      permission: "email.send",
      brandId,
      missingBrandMessage: "ไม่พบแบรนด์สำหรับส่งอีเมลผ่าน Gmail",
      deniedMessage: "ไม่มีสิทธิ์ส่งอีเมลของแบรนด์นี้",
    });
    if (auth.response) return auth.response;

    const limited = rateLimit({
      key: `gmail-send:${brandId}:${auth.user?.id || auth.user?.username}:${getClientIp(request)}`,
      limit: 10,
      windowMs: 10 * 60 * 1000,
      message: "ส่งอีเมลบ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่",
    });
    if (limited) return limited;

    if (brandId !== expectedBrandId) {
      return Response.json(
        { success: false, error: "แบรนด์ของอีเมลไม่ตรงกับแบรนด์ที่กำลังใช้งาน" },
        { status: 403 }
      );
    }

    const { clientId, clientSecret, refreshToken } = config;

    if (!clientId || !clientSecret || !refreshToken) {
      return Response.json(
        {
          success: false,
          error: `ตั้งค่า Google/Gmail ของ ${BRAND_NAMES[brandId]} ไม่ครบ กรุณาตรวจค่า ${GOOGLE_CREDENTIAL_ENV_NAMES[brandId]}`,
        },
        { status: 500 }
      );
    }

    if (!EMAIL_PATTERN.test(to)) {
      return Response.json(
        { success: false, error: "อีเมลผู้รับไม่ถูกต้อง" },
        { status: 400 }
      );
    }

    if (!subject || (!text && !html)) {
      return Response.json(
        { success: false, error: "หัวข้อหรือข้อความอีเมลไม่ครบถ้วน" },
        { status: 400 }
      );
    }

    if (!attachment.filename || (!attachment.content && !attachment.driveFileId)) {
      return Response.json(
        { success: false, error: "ไม่พบไฟล์ PDF สำหรับแนบอีเมล" },
        { status: 400 }
      );
    }

    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
    oauth2Client.setCredentials({
      refresh_token: refreshToken,
    });

    const gmail = google.gmail({
      version: "v1",
      auth: oauth2Client,
    });
    const drive = google.drive({
      version: "v3",
      auth: oauth2Client,
    });
    const attachmentContent =
      attachment.content ||
      (await getDrivePdfAttachmentContent({
        drive,
        fileId: attachment.driveFileId,
      }));

    if (!attachmentContent) {
      return Response.json(
        { success: false, error: "ไม่สามารถอ่านไฟล์ PDF จาก Google Drive ได้" },
        { status: 400 }
      );
    }

    if (estimateBase64Bytes(attachmentContent) > MAX_GMAIL_ATTACHMENT_BYTES) {
      return Response.json(
        {
          success: false,
          error:
            "ไฟล์แนบมีขนาดใหญ่เกินไปสำหรับ Gmail กรุณาลดขนาดไฟล์หรือส่งลิงก์ดาวน์โหลดแทน",
        },
        { status: 413 }
      );
    }

    const raw = buildRawMessage({
      senderName: config.senderName,
      senderEmail: config.senderEmail,
      to,
      subject,
      text,
      html,
      attachment: {
        filename: attachment.filename,
        content: attachmentContent,
      },
    });

    const sentMessage = await gmail.users.messages.send({
      userId: "me",
      requestBody: {
        raw,
      },
    }, { timeout: 15_000, retry: false });

    const messageId = sentMessage.data.id || "";
    if (!messageId) {
      console.error("GMAIL_ACCEPTANCE_UNCONFIRMED");
      return Response.json({ success: false, code: "GMAIL_ACCEPTANCE_UNCONFIRMED", error: "ยังไม่ได้รับการยืนยันจาก Gmail กรุณาตรวจสอบจดหมายที่ส่งแล้วก่อนลองใหม่" }, { status: 502 });
    }
    const threadId = sentMessage.data.threadId || "";

    await writeAuditLog({
      request,
      user: auth.user,
      brand: brandId,
      action: "EMAIL_SENT",
      resourceType: "gmail",
      resourceId: messageId,
      result: "success",
    });

    return Response.json({
      success: true,
      status: "accepted",
      messageId,
      threadId,
    });
  } catch (error) {
    const status = Number(error?.response?.status);
    console.error("GMAIL_SEND_FAILED", { brand: brandId, status: Number.isFinite(status) ? status : null });

    return Response.json(
      {
        success: false,
        error: status >= 400 && status < 500
          ? getReadableGoogleError(error, brandId)
          : "ยังไม่ได้รับการยืนยันจาก Gmail กรุณาตรวจสอบจดหมายที่ส่งแล้วก่อนลองใหม่",
      },
      { status: 500 }
    );
  }
}
