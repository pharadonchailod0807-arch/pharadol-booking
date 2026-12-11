import { NextResponse } from "next/server";
import { writeAuditLog } from "@/lib/audit-log";
import { clearSessionCookies } from "@/lib/auth";
import { getSessionUserFromRequest } from "@/lib/server-auth";
import { rejectCrossSiteRequest } from "@/lib/security";

export const runtime = "nodejs";

const clearSession = () => {
  const response = NextResponse.json({ success: true }, { headers: { "Cache-Control": "private, no-store" } });
  clearSessionCookies(response);
  return response;
};

export async function POST(request) {
  const blockedCrossSite = rejectCrossSiteRequest(request);
  if (blockedCrossSite) return blockedCrossSite;
  const user = getSessionUserFromRequest(request);
  await writeAuditLog({
    request,
    user,
    brand: user?.brands?.[0] || "",
    action: "LOGOUT",
    resourceType: "auth",
    result: "success",
  });
  return clearSession();
}
