// Loaded only by the smoke test child process. Resend requests cannot reach the internet.
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = String(input);
  const resend = "https://api.resend.com/emails";
  if (url === resend || url.startsWith(resend + "/")) {
    const stub = new URL("/fixture/resend" + url.slice(resend.length), process.env.PURCHASE_SMOKE_STUB);
    return nativeFetch(stub, options);
  }
  if (url === "https://oauth2.googleapis.com/token") {
    return Promise.resolve(Response.json({ id_token: options.body.get("code") }));
  }
  if (url.startsWith("https://oauth2.googleapis.com/tokeninfo?")) {
    const nonce = new URL(url).searchParams.get("id_token");
    return Promise.resolve(Response.json({
      aud: "fixture-google-client", nonce, email_verified: "true",
      email: "staff@example.invalid", sub: "fixture-google-account",
    }));
  }
  return nativeFetch(input, options);
};
