import "server-only";

const endpoint = "https://api.resend.com/emails";
const providerIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export async function sendResendEmail(apiKey, message, idempotencyKey) {
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && typeof data?.id === "string" && data.id.trim()) {
      return { provider: data.id, failure: null };
    }
    const failure = response.ok ? "invalid_response" : `resend_${response.status}`;
    console.error("RESEND_SEND_FAILED", { failure });
    return { provider: null, failure };
  } catch {
    console.error("RESEND_SEND_FAILED", { failure: "connection" });
    return { provider: null, failure: "connection" };
  }
}

export async function readResendDelivery(apiKey, id) {
  if (!apiKey || !providerIdPattern.test(id)) return null;
  try {
    const response = await fetch(endpoint + "/" + id, {
      headers: { Authorization: "Bearer " + apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      console.warn("RESEND_STATUS_UNAVAILABLE", { status: response.status });
      return null;
    }
    const data = await response.json();
    if (data.id !== id) return null;
    if (data.last_event === "bounced" || data.last_event === "failed") return data.last_event;
    if (["delivered", "opened", "clicked", "complained"].includes(data.last_event)) return "delivered";
    return "accepted";
  } catch {
    console.warn("RESEND_STATUS_UNAVAILABLE", { code: "connection" });
    return null;
  }
}
