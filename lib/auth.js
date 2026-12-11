import crypto from "crypto";
import { canAccessBrand, normalizeRole, ROLES } from "./rbac.js";
import { NextResponse } from "next/server";
import { supabase, supabaseServer } from "@/lib/supabase";
import { accountCredentialTag, matchesAccountPassword } from "./account-password";
import { rateLimit } from "@/lib/security";

export const AUTH_SESSION_COOKIE = "booking_session";
const RENEWED_SESSION_COOKIE = "booking_session_renewed";
export const OAUTH_STATE_COOKIE = "booking_oauth_state";
export const AUTH_SESSION_MAX_AGE_SECONDS = 30 * 60;
const AUTH_SESSION_ABSOLUTE_SECONDS = 8 * 60 * 60;
export const SESSION_RENEWAL_WINDOW_SECONDS = 5 * 60;
export const AUTH_LOGIN_ERROR = "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง";
export const AUTH_NOT_ALLOWED_ERROR = "บัญชีนี้ไม่ได้รับอนุญาตให้เข้าใช้งานระบบ";

const ADMIN_USERS_TABLE = "admin_users";
const RATE_LIMIT_TABLE = "auth_login_attempts";
const AUTH_PROVIDER_ACCOUNTS_TABLE = "auth_provider_accounts";
const ADMIN_USERNAME_ALIASES = ["admin", "super admin"];
const VALID_BRANDS = new Set(["adisorn", "pharadol"]);
const getFallbackPassword = (envName) => String(process.env[envName] || "");
const DEFAULT_ACCOUNTS = [
  {
    id: "admin-1",
    name: "ผู้ดูแลระบบ",
    username: "Admin",
    password: getFallbackPassword("FALLBACK_ADMIN_PASSWORD"),
    role: "ADMIN",
    brands: ["adisorn", "pharadol"],
    active: true,
  },
  {
    id: "pharadol-1",
    name: "PHARADOL PRODUCTION",
    username: "pharadol",
    password: getFallbackPassword("FALLBACK_PHARADOL_PASSWORD"),
    role: "STAFF",
    brands: ["pharadol"],
    active: true,
  },
  {
    id: "adisorn-1",
    name: "Adisorn Wedding Studio",
    username: "adisorn",
    password: getFallbackPassword("FALLBACK_ADISORN_PASSWORD"),
    role: "STAFF",
    brands: ["adisorn"],
    active: true,
  },
];

const normalizeIdentifier = (value) =>
  String(value || "").trim().toLowerCase().slice(0, 180);

const normalizeBrands = (brands, role) =>
  role === "ADMIN" || role === "super_admin"
    ? ["adisorn", "pharadol"]
    : Array.isArray(brands)
      ? brands
          .map((brand) => (brand === "pharadon" ? "pharadol" : brand))
          .filter((brand) => VALID_BRANDS.has(brand))
      : [];

const normalizeAccount = (account = {}) => ({
  id: String(account.id || "").trim(),
  name: String(account.name || "").trim(),
  username: String(account.username || "").trim(),
  email: String(account.email || "").trim().toLowerCase(),
  phone: String(account.phone || "").trim(),
  password: String(account.password || ""),
  role: account.role === "super_admin" ? "ADMIN" : String(account.role || "STAFF"),
  brands: normalizeBrands(account.brands, account.role),
  active:
    typeof account.active === "boolean"
      ? account.active
      : typeof account.isActive === "boolean"
        ? account.isActive
        : true,
});

export const getSafeRedirectPath = (value, fallback = "") => {
  const rawValue = String(value || "").trim();
  if (!rawValue || !rawValue.startsWith("/") || rawValue.startsWith("//")) {
    return fallback;
  }

  try {
    const parsed = new URL(rawValue, "https://local.invalid");
    if (parsed.origin !== "https://local.invalid") return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
};

export const getProviderFlags = () => ({
  google: process.env.NEXT_PUBLIC_GOOGLE_LOGIN_ENABLED === "true",
  passkey: process.env.NEXT_PUBLIC_PASSKEY_LOGIN_ENABLED === "true",
  line: process.env.NEXT_PUBLIC_LINE_LOGIN_ENABLED === "true",
  apple: process.env.NEXT_PUBLIC_APPLE_LOGIN_ENABLED === "true",
  facebook: process.env.NEXT_PUBLIC_FACEBOOK_LOGIN_ENABLED === "true",
  sms: process.env.NEXT_PUBLIC_SMS_LOGIN_ENABLED === "true",
  passwordReset: process.env.NEXT_PUBLIC_PASSWORD_RESET_ENABLED === "true",
});

const getAuthSecret = () => process.env.AUTH_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "local-development-session-secret");

const toBase64Url = (value) =>
  Buffer.from(value).toString("base64url");

const fromBase64Url = (value) =>
  Buffer.from(value, "base64url").toString("utf8");

const sign = (value, secret) =>
  crypto.createHmac("sha256", secret).update(value).digest("base64url");

export const createSignedPayload = (payload, maxAgeSeconds, absoluteExpiry = Infinity) => {
  const secret = getAuthSecret();
  if (!secret) throw new Error("AUTH_CONFIGURATION");
  const now = Math.floor(Date.now() / 1000);
  const body = toBase64Url(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: Math.min(now + maxAgeSeconds, absoluteExpiry),
    })
  );

  return `${body}.${sign(body, secret)}`;
};

const readSignedPayload = (token) => {
  const secret = getAuthSecret();
  if (!secret || !token || token.length > 4096) return null;
  const [body, signature, extra] = token.split(".");
  if (!body || !signature || extra !== undefined) return null;

  const expectedSignature = sign(body, secret);
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);

  if (
    signatureBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(fromBase64Url(body));
    return Number.isInteger(payload?.exp) ? payload : null;
  } catch {
    return null;
  }
};

const unexpired = (payload) => Boolean(payload && payload.exp > Math.floor(Date.now() / 1000));

export const verifySignedPayload = (token) => {
  const payload = readSignedPayload(token);
  return unexpired(payload) ? payload : null;
};

const getSessionCookieOptions = (maxAge = AUTH_SESSION_MAX_AGE_SECONDS) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/",
  maxAge,
});

export function clearSessionCookies(response) {
  for (const cookie of [AUTH_SESSION_COOKIE, RENEWED_SESSION_COOKIE]) {
    response.cookies.set(cookie, "", getSessionCookieOptions(0));
  }
}


export const getSessionUserFromAccount = (account) => ({
  id: account.id,
  name: account.name,
  username: account.username,
  email: account.email || "",
  role: account.role,
  brands: account.brands,
  active: account.active,
  loggedInAt: new Date().toISOString(),
  credentialTag: accountCredentialTag(account.id, account.password, process.env.AUTH_SECRET),
});

export const getActiveBrandForUser = (sessionUser) => {
  if (sessionUser?.role === "ADMIN") return "admin";
  const [brand] = normalizeBrands(sessionUser?.brands, sessionUser?.role);
  return brand || "";
};

export const getDefaultRedirectForUser = (sessionUser) => {
  if (sessionUser?.role === "ADMIN") return "/admin";
  const activeBrand = getActiveBrandForUser(sessionUser);
  return activeBrand ? `/${activeBrand}/welcome` : "/login";
};

export const getAuthorizedRedirectForUser = (sessionUser, redirectTo) => {
  const fallbackRedirect = getDefaultRedirectForUser(sessionUser);
  const safeRedirect = getSafeRedirectPath(redirectTo, fallbackRedirect);

  if (safeRedirect === "/login" || safeRedirect.startsWith("/login?")) {
    return fallbackRedirect;
  }

  const pathname = new URL(safeRedirect, "https://local.invalid").pathname;
  const [, section] = pathname.split("/");
  if (pathname === "/pharadol/equipment" && canAccessBrand(sessionUser, "pharadol")) return safeRedirect;
  if (sessionUser?.role === "ADMIN") return section === "admin" ? safeRedirect : fallbackRedirect;
  return section === getActiveBrandForUser(sessionUser) ? safeRedirect : fallbackRedirect;
};

export function setInitialSession(response, user) {
  const sessionUntil = Math.floor(Date.now() / 1000) + AUTH_SESSION_ABSOLUTE_SECONDS;
  const token = createSignedPayload({
    type: "session",
    sid: crypto.randomBytes(18).toString("base64url"),
    sessionUntil,
    user,
  }, AUTH_SESSION_MAX_AGE_SECONDS);
  response.cookies.set(AUTH_SESSION_COOKIE, token, getSessionCookieOptions(AUTH_SESSION_ABSOLUTE_SECONDS));
  response.cookies.set(RENEWED_SESSION_COOKIE, "", getSessionCookieOptions(0));
}

export function readSession(cookies) {
  const token = cookies.get(AUTH_SESSION_COOKIE)?.value || "";
  const initial = readSignedPayload(token);
  if (initial?.type !== "session" || !initial.user || initial.user.active === false) return null;

  // An outstanding renewal cannot recreate a login after logout clears the initial cookie.
  const renewedToken = cookies.get(RENEWED_SESSION_COOKIE)?.value || "";
  const renewed = initial.sid && initial.sessionUntil ? verifySignedPayload(renewedToken) : null;
  if (renewed?.type === "session-renewal" && renewed.sid === initial.sid &&
      renewed.user && renewed.user.id === initial.user.id && renewed.user.active !== false &&
      renewed.exp <= initial.sessionUntil) {
    return { ...renewed, sessionUntil: initial.sessionUntil };
  }
  return unexpired(initial) ? initial : null;
}

export async function renewSession(response, session) {
  const { sid, sessionUntil, user } = session;
  const now = Math.floor(Date.now() / 1000);
  const lifetime = Math.min(AUTH_SESSION_MAX_AGE_SECONDS, sessionUntil - now);
  if (!sid || !sessionUntil || !user.credentialTag || !process.env.SUPABASE_SERVICE_ROLE_KEY ||
      session.exp - now > SESSION_RENEWAL_WINDOW_SECONDS || now + lifetime <= session.exp) return session.exp;

  const { data, error } = await supabaseServer.from(ADMIN_USERS_TABLE).select("*")
    .eq("id", user.id).abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  if (error) throw new Error("AUTH_RENEWAL_LOOKUP");
  if (!data) return null;
  const account = normalizeAccount(data);
  const fresh = getSessionUserFromAccount(account);
  if (!fresh.active || fresh.credentialTag !== user.credentialTag ||
      fresh.role !== user.role || fresh.brands.slice().sort().join() !== user.brands.slice().sort().join()) return null;

  const token = createSignedPayload(
    { type: "session-renewal", sid, user: { ...fresh, loggedInAt: user.loggedInAt } },
    lifetime,
    sessionUntil
  );
  response.cookies.set(RENEWED_SESSION_COOKIE, token, getSessionCookieOptions(lifetime));
  return now + lifetime;
}

export const loadAdminUsers = async () => {
  try {
    const { data, error } = await supabaseServer
      .from(ADMIN_USERS_TABLE)
      .select("*")
      .order("username", { ascending: true });

    if (!error && Array.isArray(data) && data.length > 0) {
      return data.map(normalizeAccount);
    }
  } catch {
    // Fall back to the legacy local defaults below.
  }

  return DEFAULT_ACCOUNTS.map(normalizeAccount);
};

export const getPublicAdminUsers = async () => {
  const users = await loadAdminUsers();
  return getPublicUsersFromAccounts(users);
};

export const getPublicUsersFromAccounts = (users = []) =>
  users.map(({ password, ...user }) => user);

export const findPasswordAccountInUsers = (users, identifier, password) => {
  const normalizedIdentifier = normalizeIdentifier(identifier);
  const rawPassword = String(password || "");
  if (!normalizedIdentifier || !rawPassword) return null;

  return (
    users.find((user) => {
      const username = normalizeIdentifier(user.username);
      const email = normalizeIdentifier(user.email);
      const adminAliasAllowed =
        user.id === "admin-1" && ADMIN_USERNAME_ALIASES.includes(normalizedIdentifier);

      return (
        user.active === true &&
        (username === normalizedIdentifier ||
          email === normalizedIdentifier ||
          adminAliasAllowed) &&
        matchesAccountPassword(rawPassword, user.password)
      );
    }) || null
  );
};

export const findPasswordAccount = async (identifier, password) => {
  const users = await loadAdminUsers();
  return findPasswordAccountInUsers(users, identifier, password);
};

export const findPasswordAccountWithUsers = async (identifier, password) => {
  const users = await loadAdminUsers();
  return {
    account: findPasswordAccountInUsers(users, identifier, password),
    publicUsers: getPublicUsersFromAccounts(users),
  };
};

export const findAllowedOAuthAccount = async ({ email }) => {
  const normalizedEmail = normalizeIdentifier(email);
  if (!normalizedEmail) return null;

  const users = await loadAdminUsers();
  return (
    users.find(
      (user) =>
        user.active === true &&
        (normalizeIdentifier(user.email) === normalizedEmail ||
          normalizeIdentifier(user.username) === normalizedEmail)
    ) || null
  );
};

export const isOAuthAccountLinkingReady = async () => {
  try {
    const { error } = await supabaseServer
      .from(AUTH_PROVIDER_ACCOUNTS_TABLE)
      .select("id")
      .limit(1);

    return !error;
  } catch {
    return false;
  }
};

export const findLinkedOrAllowedOAuthAccount = async ({
  provider,
  providerAccountId,
  email,
  emailVerified = false,
}) => {
  const normalizedProvider = normalizeIdentifier(provider);
  const normalizedProviderAccountId = String(providerAccountId || "").trim();
  const normalizedEmail = normalizeIdentifier(email);

  if (!normalizedProvider || !normalizedProviderAccountId) return null;

  try {
    const { data, error } = await supabaseServer
      .from(AUTH_PROVIDER_ACCOUNTS_TABLE)
      .select("user_id,verified_email")
      .eq("provider", normalizedProvider)
      .eq("provider_account_id", normalizedProviderAccountId)
      .maybeSingle();

    if (error) throw error;

    if (data?.user_id) {
      const users = await loadAdminUsers();
      const account =
        users.find(
          (user) =>
            user.active === true &&
            normalizeIdentifier(user.id) === normalizeIdentifier(data.user_id)
        ) || null;

      const privileged = account && [ROLES.SUPER_ADMIN, ROLES.BRAND_ADMIN].includes(normalizeRole(account.role));
      const verifiedAccountEmail = emailVerified && normalizedEmail && [account?.email, account?.username]
        .some((identifier) => normalizeIdentifier(identifier) === normalizedEmail);
      if (account && (!privileged || verifiedAccountEmail)) {
        await supabaseServer
          .from(AUTH_PROVIDER_ACCOUNTS_TABLE)
          .update({ last_login_at: new Date().toISOString() })
          .eq("provider", normalizedProvider)
          .eq("provider_account_id", normalizedProviderAccountId);
        return account;
      }
    }
  } catch {
    // If the optional linking table is not available yet, fall back to verified email only.
  }

  if (!emailVerified || !normalizedEmail) return null;

  const account = await findAllowedOAuthAccount({ email: normalizedEmail });
  if (!account) return null;

  try {
    await supabaseServer.from(AUTH_PROVIDER_ACCOUNTS_TABLE).upsert(
      {
        user_id: account.id,
        provider: normalizedProvider,
        provider_account_id: normalizedProviderAccountId,
        verified_email: normalizedEmail,
        last_login_at: new Date().toISOString(),
      },
      { onConflict: "provider,provider_account_id" }
    );
  } catch {
    // The verified allowed-user check above remains authoritative.
  }

  return account;
};

export const createAuthSuccessResponse = ({ sessionUser, redirectTo, users = [] }) => {
  const safeRedirect = getAuthorizedRedirectForUser(sessionUser, redirectTo);
  const response = NextResponse.json({
    success: true,
    user: sessionUser,
    activeBrand: getActiveBrandForUser(sessionUser),
    redirectTo: safeRedirect,
    users,
  });

  response.headers.set("Cache-Control", "private, no-store");
  setInitialSession(response, sessionUser);

  return response;
};

const hashRateLimitKey = (value) =>
  crypto.createHash("sha256").update(String(value || "")).digest("hex");

export const persistentRateLimit = async ({
  request,
  key,
  limit,
  windowMs,
  message,
}) => {
  const keyHash = hashRateLimitKey(key);
  const now = new Date();
  const resetAt = new Date(Date.now() + windowMs);

  try {
    const { data, error } = await supabase
      .from(RATE_LIMIT_TABLE)
      .select("key_hash,count,reset_at")
      .eq("key_hash", keyHash)
      .maybeSingle();

    if (error) throw error;

    const existingResetAt = data?.reset_at ? new Date(data.reset_at) : null;
    const isFreshWindow = existingResetAt && existingResetAt > now;
    const nextCount = isFreshWindow ? Number(data.count || 0) + 1 : 1;
    const nextResetAt = isFreshWindow ? existingResetAt : resetAt;

    if (isFreshWindow && Number(data.count || 0) >= limit) {
      return NextResponse.json({ success: false, error: message }, { status: 429 });
    }

    await supabase.from(RATE_LIMIT_TABLE).upsert({
      key_hash: keyHash,
      count: nextCount,
      reset_at: nextResetAt.toISOString(),
      updated_at: now.toISOString(),
    });

    return null;
  } catch {
    return rateLimit({
      key: `${keyHash}:${request.headers.get("x-vercel-id") || "local"}`,
      limit,
      windowMs,
      message,
    });
  }
};

export const clearPersistentRateLimit = async (keys = []) => {
  const now = new Date().toISOString();
  const keyHashes = keys
    .map((key) => hashRateLimitKey(key))
    .filter(Boolean);

  if (keyHashes.length === 0) return;

  try {
    await supabase
      .from(RATE_LIMIT_TABLE)
      .upsert(
        keyHashes.map((keyHash) => ({
          key_hash: keyHash,
          count: 0,
          reset_at: now,
          updated_at: now,
        })),
        { onConflict: "key_hash" }
      );
  } catch {
    // Rate-limit cleanup must never break a successful login.
  }
};
