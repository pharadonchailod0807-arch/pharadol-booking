import { NextResponse } from "next/server";
import {
  getActiveBrandForUser,
  getAuthorizedRedirectForUser,
  getPublicAdminUsers,
  readSession,
  renewSession,
} from "@/lib/auth";
import { equipmentSessionRevoked } from "@/lib/equipment/session";
import { getClientIp, rateLimit, rejectCrossSiteRequest } from "@/lib/security";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };
const expired = () => NextResponse.json({
  success: false,
  code: "SESSION_EXPIRED",
  error: "เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่",
}, { status: 401, headers });

function sessionData(session, redirectTo) {
  const { user, exp } = session;
  return {
    success: true, user, expiresAt: exp * 1000, activeBrand: getActiveBrandForUser(user),
    redirectTo: getAuthorizedRedirectForUser(user, redirectTo),
  };
}

function limit(request) {
  return rateLimit({
    key: `auth-session:${getClientIp(request)}`, limit: 120, windowMs: 60_000,
    message: "ตรวจสอบ session บ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่",
  });
}

export async function GET(request) {
  const limited = limit(request);
  if (limited) return limited;
  const query = request.nextUrl.searchParams;
  const session = readSession(request.cookies);
  if (!session) {
    return query.get("optional") === "1"
      ? NextResponse.json({ success: false }, { headers })
      : expired();
  }
  const data = sessionData(session, query.get("next"));
  if (query.get("includeUsers") === "1") data.users = await getPublicAdminUsers();
  return NextResponse.json(data, { headers });
}

export async function POST(request) {
  const rejected = rejectCrossSiteRequest(request);
  if (rejected) return rejected;
  const limited = limit(request);
  if (limited) return limited;
  const session = readSession(request.cookies);
  if (!session) return expired();

  try {
    if (await equipmentSessionRevoked(request.cookies, session.user.id)) return expired();
    const response = new NextResponse(null, { status: 204, headers });
    if (await renewSession(response, session) === null) return expired();
    return response;
  } catch {
    console.error("AUTH_SESSION_RENEWAL_FAILED");
    return NextResponse.json({ error: "ไม่สามารถต่ออายุเซสชันได้ กรุณาลองใหม่" }, { status: 503, headers });
  }
}
