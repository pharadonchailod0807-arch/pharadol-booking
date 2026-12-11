import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer";
import { startEquipmentTestDatabase } from "./equipment-test-db.mjs";
import { migratePurchase, startPurchaseStub } from "../tests/purchase/fixtures.mjs";
import { accountCredentialTag, hashAccountPassword } from "../lib/account-password.js";

const secret = randomUUID() + randomUUID();
const approvalSecret = randomUUID() + randomUUID();
const fixturePassword = randomUUID();
const storedPassword = hashAccountPassword(fixturePassword);
const admin = {
  id: "local-purchase-tester", username: "tester", name: "ผู้ขอจัดซื้อทดสอบ", email: "proposer@example.invalid",
  role: "BRAND_ADMIN", brands: ["pharadol", "adisorn"], active: true,
  credentialTag: accountCredentialTag("local-purchase-tester", storedPassword, secret),
};
const centralAdmin = { ...admin, id: "local-central-admin", username: "central-tester", role: "ADMIN",
  credentialTag: accountCredentialTag("local-central-admin", storedPassword, secret) };
const staff = { ...admin, id: "local-staff", username: "staff", role: "STAFF", brands: ["pharadol"],
  email: "staff@example.invalid", credentialTag: accountCredentialTag("local-staff", storedPassword, secret) };
function token(user, fields = {}) {
  const body = Buffer.from(JSON.stringify({ type: "session", user, exp: Math.floor(Date.now() / 1000) + 1800, ...fields })).toString("base64url");
  return body + "." + createHmac("sha256", secret).update(body).digest("base64url");
}

const temporary = createServer();
temporary.listen(0, "127.0.0.1");
await once(temporary, "listening");
const { port } = temporary.address();
await new Promise((resolve) => temporary.close(resolve));
const origin = `http://localhost:${port}`;
const api = "/api/purchase";
const root = api + "/pharadol";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGNQKowhiBhGFQ1GRQB9CIZxnqDLJwAAAABJRU5ErkJggg==", "base64");
const quote = Buffer.from("%PDF-1.4\n% smoke fixture\n%%EOF\n");
const documentId = randomUUID();
const itemId = randomUUID();
const items = Array.from({ length: 36 }, (_, position) => ({
  id: position === 0 ? itemId : randomUUID(), name: `อุปกรณ์ทดสอบ ${position + 1}`,
  description: "อุปกรณ์สำหรับตรวจสอบเอกสารหลายหน้าและการตัดบรรทัดภาษาไทย", quantity: "1", unit: "ชิ้น",
  unit_price: "10.25", notes: "",
}));
const fixture = await startEquipmentTestDatabase();
let stub, app, browser, output = "";

function cookie(name, value) {
  return name + "=" + value;
}
const session = cookie("booking_session", token(admin));
async function http(path, { method = "GET", auth = session, body, type, expected = 200, redirect = "manual", ...rest } = {}) {
  const headers = { ...(auth ? { Cookie: auth } : {}), ...(method === "GET" ? {} : { Origin: origin }),
    ...(type || body !== undefined ? { "Content-Type": type || "application/json" } : {}), ...rest.headers };
  const response = await fetch(origin + path, { method, headers, redirect,
    ...(body !== undefined ? { body: type ? body : JSON.stringify(body) } : {}) });
  if (response.status !== expected) {
    const error = await response.clone().text();
    throw new Error(`${method} ${path.split("?")[0].replace(/\/invite\/.+/, "/invite/[redacted]")} returned ${response.status}; expected ${expected} — ${error.slice(0, 450)}`);
  }
  return response;
}
const get = async (path, options) => (await http(path, options)).json();
const post = async (path, body, options) => (await http(path, { method: "POST", body, ...options })).json();
const foundMail = (predicate) => [...stub.mail.values()].map((entry) => entry.body).findLast(predicate);
const invitation = (email) => new URL(foundMail((message) => message.to[0] === email && message.html).text.match(/https?:\/\/\S+/)[0]).pathname;
function readCookie(response, name, sameSite = "strict") {
  const raw = response.headers.getSetCookie().find((line) => line.startsWith(name + "="));
  assert.ok(raw?.includes("Secure") && raw?.includes("HttpOnly") && raw?.toLowerCase().includes("samesite=" + sameSite));
  return raw.split(";")[0];
}
async function reviewer(mailbox) {
  const link = await http(invitation(mailbox), { auth: "", expected: 303 });
  assert.equal(new URL(link.headers.get("location")).pathname, "/purchase-review");
  const cookie = readCookie(link, "__Host-purchase-invite");
  assert.equal((await get(api + "/review", { auth: cookie })).stage, "otp");
  await post(api + "/review/request", {}, { auth: cookie });
  const pin = foundMail((message) => message.to[0] === mailbox && /OTP/.test(message.text)).text.match(/\b\d{6}\b/)[0];
  await post(api + "/review/verify", { code: pin === "111111" ? "222222" : "111111" }, { auth: cookie, expected: 400 });
  const login = await http(api + "/review/verify", { method: "POST", body: { code: pin }, auth: cookie });
  return cookie + "; " + readCookie(login, "__Host-purchase-review");
}

try {
  await migratePurchase(fixture.pool);
  for (const file of ["supabase-admin-users.sql", "supabase-admin-users-auth-fields.sql", "supabase-auth-provider-accounts.sql",
    "supabase/migrations/202611270002_protect_account_authority.sql"]) {
    await fixture.pool.query(await readFile(file, "utf8"));
  }
  for (const account of [admin, centralAdmin, staff]) {
    await fixture.pool.query("INSERT INTO admin_users(id,name,username,role,brands,password,email) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [account.id, account.name, account.username, account.role, JSON.stringify(account.brands), storedPassword, account.email]);
  }
  stub = await startPurchaseStub(fixture.pool);
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--port", String(port)], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || "/tmp", NEXT_TELEMETRY_DISABLED: "1",
      AUTH_SECRET: secret, NEXT_PUBLIC_SUPABASE_URL: stub.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture-anon",
      SUPABASE_SERVICE_ROLE_KEY: "local-purchase-only", PURCHASE_SUPABASE_URL: stub.url,
      PURCHASE_SUPABASE_SERVICE_ROLE_KEY: "local-purchase-only", PURCHASE_APP_URL: origin, PURCHASE_SECRET: approvalSecret,
      PHARADOL_EMAIL_FROM: "Team <sender@example.invalid>", ADISORN_EMAIL_FROM: "Studio <sender@example.invalid>",
      AUTH_URL: origin, NEXT_PUBLIC_GOOGLE_LOGIN_ENABLED: "true",
      GOOGLE_CLIENT_ID: "fixture-google-client", GOOGLE_CLIENT_SECRET: "fixture-google-secret",
      RESEND_API_KEY: "local-purchase-only", PURCHASE_RESEND_API_KEY: "local-purchase-only", PURCHASE_SMOKE_STUB: stub.url, PURCHASE_TEST_EMAIL: "",
      NODE_OPTIONS: "--import=" + join(process.cwd(), "tests/purchase/mail-transport.mjs"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  app.stdout.on("data", (data) => { output += data; });
  app.stderr.on("data", (data) => { output += data; });
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(origin + "/login")).ok) break; } catch {}
    if (attempt === 100 || app.exitCode !== null) throw new Error("Next.js did not start. Run npm run build first.");
    await delay(200);
  }

  await http(root, { auth: "", expected: 401 });
  const signedLogin = await post("/api/auth/login", { identifier: centralAdmin.username, password: fixturePassword }, { auth: "" });
  assert.equal(signedLogin.user.role, "ADMIN");
  assert.equal(signedLogin.user.credentialTag, centralAdmin.credentialTag);
  const centralCookie = cookie("booking_session", token(centralAdmin));
  const accounts = await get("/api/admin/accounts", { auth: centralCookie });
  assert.equal(accounts.users.length, 3);
  assert.ok(accounts.users.every((user) => !Object.hasOwn(user, "password")));
  await http("/api/admin/accounts", { auth: "", expected: 403 });
  await http(root + "/approvers", { auth: cookie("booking_session", token({ ...admin, credentialTag: "stale" })), expected: 403 });
  const pharadolOnly = cookie("booking_session", token({ ...admin, brands: ["pharadol"] }));
  await http(api + "/adisorn", { auth: pharadolOnly, expected: 403 });
  await http(root, { method: "POST", body: {}, expected: 403, headers: { Origin: "https://unrelated.invalid" } });
  const login = await http("/api/auth/login", { auth: "", method: "POST",
    body: { identifier: staff.username, password: fixturePassword, redirectTo: "/pharadol/dashboard" } });
  assert.equal((await login.json()).redirectTo, "/pharadol/dashboard");
  const loginCookie = readCookie(login, "booking_session", "lax");
  assert.equal((await get("/api/auth/session", { auth: loginCookie })).user.id, staff.id);
  assert.equal((await get("/api/auth/session?next=/adisorn/dashboard", { auth: loginCookie })).redirectTo, "/pharadol/welcome");
  const logout = await http("/api/auth/logout", { auth: loginCookie, method: "POST" });
  assert.ok(logout.headers.getSetCookie().every((line) => line.includes("Max-Age=0")));

  const now = Math.floor(Date.now() / 1000);
  const nearExpiry = cookie("booking_session", token(staff, { sid: randomUUID(), exp: now + 40, sessionUntil: now + 1800 }));
  const renewal = await http("/api/auth/session", { auth: nearExpiry, method: "POST", expected: 204 });
  const renewed = readCookie(renewal, "booking_session_renewed", "lax");
  assert.ok((await get("/api/auth/session", { auth: nearExpiry + "; " + renewed })).expiresAt > (now + 60) * 1000);
  await http("/api/auth/session", { auth: renewed, expected: 401 });
  await http("/api/auth/session", { auth: cookie("booking_session", token(admin, { exp: now - 1 })), expected: 401 });

  const startOne = await http("/api/auth/google?next=/pharadol/dashboard", { auth: "", expected: 307 });
  const startTwo = await http("/api/auth/google?next=/adisorn/dashboard", { auth: "", expected: 307 });
  const oauthCookies = [startOne, startTwo].map((response) => response.headers.getSetCookie()[0].split(";")[0]);
  assert.notEqual(oauthCookies[0].split("=")[0], oauthCookies[1].split("=")[0]);
  for (const [index, response] of [startOne, startTwo].entries()) {
    const location = new URL(response.headers.get("location"));
    assert.equal(location.hostname, "accounts.google.com");
    const callback = new URL(location.searchParams.get("redirect_uri"));
    assert.equal(callback.origin, origin);
    callback.searchParams.set("state", location.searchParams.get("state"));
    callback.searchParams.set("code", location.searchParams.get("nonce"));
    const finished = await http(callback.pathname + callback.search, { auth: oauthCookies.join("; "), expected: 307 });
    const next = new URL(finished.headers.get("location"));
    assert.equal(next.searchParams.get("oauth"), "success");
    assert.equal(next.searchParams.get("next"), index ? "/pharadol/welcome" : "/pharadol/dashboard");
  }
  console.log("PASS first password login, authorized deep links, logout, renewal, expiration and two Google callbacks with isolated provider responses");

  const html = '<!doctype html><html lang="th"><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+Thai:wght@400;700"><style>@page{size:A4}body{font:16px "Noto Sans Thai"}section+section{break-before:page}</style></head><body><section>ใบสำคัญการจอง ลูกค้าทดสอบ ยอดชำระ 400.00 บาท</section><section>หลักฐานการชำระเงิน <img src="data:image/png;base64,' + png.toString("base64") + '"></section></body></html>';
  const bookingPdf = await http("/api/vector-pdf", { method: "POST", body: { origin, html, filename: "ใบจอง-ทดสอบ.pdf" } });
  assert.match(bookingPdf.headers.get("Content-Disposition"), /filename\*=UTF-8''%E0/);
  const bookingPdfBytes = Buffer.from(await bookingPdf.arrayBuffer());
  const bookingPdfText = bookingPdfBytes.toString("latin1");
  assert.ok(bookingPdfText.startsWith("%PDF-"));
  assert.ok((bookingPdfText.match(/\/Type\s*\/Page\b/g) || []).length >= 2);
  assert.match(bookingPdfText, /NotoSansThai/);
  assert.match(bookingPdfText, /\/Subtype\s*\/Image/);

  const emailPath = "/api/send-booking-email";
  const message = {
    brand: "pharadol", to: "booking@example.invalid", subject: "เอกสารทดสอบ", body: "ใบจองทดสอบ",
    attachments: [{ filename: "ใบจอง.pdf", content: bookingPdfBytes.toString("base64") }],
  };
  stub.emptyNextAcceptance();
  await post(emailPath, message, { expected: 502 });
  const accepted = await post(emailPath, message);
  const duplicate = await post(emailPath, message);
  assert.equal(accepted.status, "accepted");
  assert.equal(duplicate.id, accepted.id);
  const email = [...stub.mail.values()].find((record) => record.id === accepted.id);
  assert.deepEqual(Buffer.from(email.body.attachments[0].content, "base64"), bookingPdfBytes);
  const receiptHeaders = { "x-email-receipt": accepted.receipt };
  const statusPath = emailPath + "?brand=pharadol";
  assert.equal((await get(statusPath, { headers: receiptHeaders })).status, "delivered");
  email.event = "bounced";
  assert.equal((await get(statusPath, { headers: receiptHeaders })).status, "bounced");
  await http(emailPath + "?brand=adisorn", { auth: pharadolOnly, headers: receiptHeaders, expected: 403 });
  await post(emailPath, { ...message, brand: "adisorn", to: "booking-adisorn@example.invalid" });
  console.log("PASS multi-page booking PDF with Thai font and slip, Resend attachment, acceptance, duplicate, delivered, bounced and brand isolation");
  const newDoc = await post(root, { id: documentId, purpose: "ทดสอบใบตั้งเบิกภาษาไทย", reason: "ตรวจเอกสารหลายหน้า",
    needed_on: "24/11/2569", shipping: "40.00", discount: "9.00", vat: "0", items }, { expected: 201 });
  const path = root + "/" + newDoc.id;
  const attach = async (kind, name, bytes, type, version, item = "") => {
    const query = new URLSearchParams({ kind, name, version, item });
    return post(path + "/files?" + query, bytes, { type, expected: 201 });
  };
  const photo = await attach("product", "สินค้า.png", png, "image/png", newDoc.version, itemId);
  const quotation = await attach("quotation", "ใบเสนอราคา.pdf", quote, "application/pdf", photo.version);
  assert.deepEqual(Buffer.from(await (await http(path + "/files/" + photo.file_id)).arrayBuffer()), png);
  await http(path + "/files/" + quotation.file_id, { auth: "", expected: 401 });
  await http(api + "/adisorn/" + newDoc.id, { expected: 404 });
  assert.equal((await get(path)).document.total, "400.00");
  assert.deepEqual((await get(path + "/approval-route")).candidates, []);
  const staffOnly = cookie("booking_session", token({ ...admin, role: "STAFF" }));
  const viewerOnly = cookie("booking_session", token({ ...admin, role: "VIEWER" }));
  await http(root + "/approvers", { auth: staffOnly, expected: 403 });
  await http(path + "/approval-route", { auth: viewerOnly, expected: 403 });

  const approvers = [
    { level: 1, name: "หัวหน้างานทดสอบ", position: "หัวหน้างาน", email: "first@example.invalid", active: true },
    { level: 2, name: "ผู้บริหารทดสอบ", position: "ผู้บริหาร", email: "executive@example.invalid", active: true },
  ];
  for (const approver of approvers) await post(root + "/approvers", approver);
  const route = (await get(path + "/approval-route", { auth: staffOnly })).candidates;
  const choice = route.map(({ id, updated_at }) => ({ id, updated_at }));
  await post(path + "/submit", { version: quotation.version, approval_route: [choice[0]] }, { expected: 409 });
  stub.failNextEmail();
  const submission = await post(path + "/submit", { version: quotation.version, approval_route: choice, sender_message: "โปรดตรวจ <รายละเอียด>" });
  assert.equal(submission.delivery, "failed");
  assert.equal(submission.failure, "resend_503");
  const submitted = await get(path);
  assert.equal(submitted.document.status, "pending");
  assert.equal(submitted.mail[0].status, "failed");
  const job = submitted.mail[0].id;
  await Promise.all([post(path + "/retry", { id: job }), post(path + "/retry", { id: job })]);
  assert.equal([...stub.mail.keys()].filter((key) => key.startsWith("purchase-outbox/")).length, 1);
  const invite = foundMail((message) => message.to[0] === approvers[0].email);
  assert.match(invite.html, /PHARADOL PRODUCTION/);
  assert.match(invite.html, /โปรดตรวจ &lt;รายละเอียด&gt;/);
  assert.match(invite.text, /400.00/);
  assert.equal((await get(path)).mail[0].recipient, approvers[0].email);

  const reviewer1 = await reviewer(approvers[0].email);
  const review = await get(api + "/review", { auth: reviewer1 });
  assert.equal(review.data.document.id, documentId);
  assert.equal(review.data.items.length, items.length);
  assert.equal(review.data.senderMessage, "โปรดตรวจ <รายละเอียด>");
  await http(api + "/review/files/" + quotation.file_id, { auth: reviewer1 });
  await http(api + "/review/files/" + randomUUID(), { auth: reviewer1, expected: 404 });
  await post(api + "/review/decision", { decision: "approved", comment: "ตรวจสอบแล้ว" }, { auth: reviewer1 });
  await post(api + "/review/decision", { decision: "approved" }, { auth: reviewer1, expected: 403 });
  assert.ok(foundMail((message) => message.to[0] === admin.email && /ตรวจสอบแล้ว/.test(message.text)));
  const reviewer2 = await reviewer(approvers[1].email);
  await post(api + "/review/decision", { decision: "approved" }, { auth: reviewer2 });
  const approved = await get(path);
  assert.equal(approved.document.status, "approved");
  assert.equal(approved.steps[0].comment, "ตรวจสอบแล้ว");
  assert.ok(approved.steps[0].acted_at);
  const buying = await post(path + "/start", { version: approved.document.version });
  const receipt = await attach("receipt", "ใบเสร็จ.png", png, "image/png", buying.version);
  await post(path + "/payment", { version: receipt.version, actual_total: "395", paid_on: "2026-11-24", purchased_on: "2026-11-24",
    method: "โอนเงิน", vendor: "ร้านค้าทดสอบ", receipt_id: receipt.file_id, receipt_number: "TEST-001" });
  const completed = await get(path);
  assert.equal(completed.document.status, "completed");
  assert.equal(completed.payments[0].difference, "-5.00");
  const options = await get(path + "/inventory");
  const input = { items: [{ item_id: itemId, category_id: options.categories[0].id, unit_price: "10.00", serial_number: "SMOKE-EQ" }] };
  const inventory = await post(path + "/inventory", input);
  assert.equal(inventory.links.length, 1);
  assert.deepEqual((await post(path + "/inventory", input)).links, inventory.links);
  const pdf = await http(path + "/pdf");
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.ok(bytes.subarray(0, 5).equals(Buffer.from("%PDF-")));
  assert.ok((bytes.toString("latin1").match(/\/Type\s*\/Page\b/g) || []).length >= 2);
  if (process.env.PURCHASE_SMOKE_PDF) await writeFile(process.env.PURCHASE_SMOKE_PDF, bytes);
  console.log("PASS HTTP roles, brands, files, email retry, OTP, decisions, payment, inventory and multi-page PDF");

  const chrome = [process.env.CHROME_EXECUTABLE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find((name) => name && existsSync(name));
  browser = await puppeteer.launch({ headless: true, executablePath: chrome, args: ["--no-sandbox"] });
  const loginContext = await browser.createBrowserContext();
  const firstTab = await loginContext.newPage();
  await firstTab.setViewport({ width: 1440, height: 900 });
  const ready = firstTab.waitForResponse((response) => response.url().includes("/api/auth/session?optional=1"));
  await firstTab.goto(origin + "/login?next=%2Fpharadol%2Fdashboard");
  await ready;
  await firstTab.type("#login-identifier", staff.username);
  await firstTab.type("#login-password", fixturePassword);
  await firstTab.click('button[type="submit"]');
  const visibleMenu = 'aside a[href="/pharadol/dashboard"]';
  await firstTab.waitForSelector(visibleMenu, { visible: true });
  const secondTab = await loginContext.newPage();
  await secondTab.setViewport({ width: 1440, height: 900 });
  await secondTab.goto(origin + "/pharadol/dashboard");
  await secondTab.waitForSelector(visibleMenu, { visible: true });
  await secondTab.reload();
  await secondTab.waitForSelector(visibleMenu, { visible: true });
  await firstTab.evaluate(() => [...document.querySelectorAll("aside button")].find((button) => button.textContent.trim() === "ออกจากระบบ").click());
  await firstTab.waitForFunction(() => location.pathname === "/login");
  await secondTab.bringToFront();
  await secondTab.waitForFunction(() => location.pathname === "/login");
  await loginContext.close();
  console.log("PASS Chrome first login, refresh, two tabs and sign-out propagation");

  for (const brand of ["pharadol", "adisorn"]) {
    const context = await browser.createBrowserContext();
    try {
      await context.setCookie({ name: "booking_session", value: token({ ...staff, brands: [brand] }), url: origin, httpOnly: true });
      const bookingPage = await context.newPage();
      await bookingPage.setViewport({ width: 1440, height: 900 });
      bookingPage.on("dialog", (dialog) => {
        output += "Booking PDF browser dialog: " + dialog.message() + "\n";
        void dialog.dismiss();
      });
      await bookingPage.evaluateOnNewDocument((currentBrand, encodedSlip) => {
        if (location.pathname !== "/" + currentBrand) return;
        localStorage.removeItem("central_admin_users");
        localStorage.setItem(currentBrand + "_selectedBooking", JSON.stringify({
          bookingNumber: "BK-20261211-0001", customerName: "ลูกค้าทดสอบ", phone: "0800000000", email: "booking@example.invalid",
          service: "งานแต่งงาน", location: "สถานที่ทดสอบ", eventDate: "2026-12-12", startTime: "09:00", endTime: "18:00",
          serviceItems: [{ id: "photo", name: "ถ่ายภาพ", price: 400, quantity: 1 }],
          ...(currentBrand === "pharadol" && { slipImage: "data:image/png;base64," + encodedSlip, slipFileType: "image/png",
            slipFileName: "slip.png", paymentAmount: 100, paymentDate: "2026-12-11" }),
        }));
      }, brand, png.toString("base64"));
      await bookingPage.goto(origin + "/" + brand + "?view=customer");
      await bookingPage.waitForFunction(() => [...document.querySelectorAll(".print-area")]
        .some((area) => area.textContent.includes("ลูกค้าทดสอบ") && area.textContent.includes("BK-20261211-0001")));
      const openDownload = await bookingPage.waitForFunction(() => [...document.querySelectorAll("button")]
        .find((button) => button.textContent.includes("ดาวน์โหลด") && button.getBoundingClientRect().width > 0));
      await openDownload.asElement().click();
      const pdfButton = await bookingPage.waitForFunction(() => [...document.querySelectorAll("button")]
        .find((button) => button.textContent.trim() === "PDF" && button.getBoundingClientRect().width > 0));
      const rendered = bookingPage.waitForResponse((response) => new URL(response.url()).pathname === "/api/vector-pdf");
      await pdfButton.asElement().click();
      const response = await rendered;
      assert.equal(response.status(), 200, await response.text().catch(() => ""));
      assert.ok((await response.buffer()).subarray(0, 5).equals(Buffer.from("%PDF-")));
    } finally {
      await context.close();
    }
  }
  console.log("PASS both real booking download menus in Chrome with a clean account cache, including payment and image slip");

  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.browserContext().setCookie({ name: "booking_session", value: token(admin), url: origin, httpOnly: true });
  const dashboard = "/pharadol/dashboard";
  const purchase = "/pharadol/purchase";
  const sidebarLink = `aside nav a[href="${purchase}"]`;
  await page.goto(origin + dashboard);
  await page.waitForSelector(sidebarLink, { visible: true });
  const sidebarOrder = await page.$eval(sidebarLink, (link) =>
    [...link.parentElement.querySelectorAll("a")].map((item) => item.getAttribute("href")));
  assert.deepEqual(sidebarOrder.slice(0, 14), [
    dashboard, "/pharadol", purchase, "/pharadol/customer-requests", "/pharadol/customers", "/pharadol/members",
    "/pharadol/archives", "/pharadol/calendar", "/pharadol/income", "/pharadol/reports", "/pharadol/notifications",
    "/pharadol/mail", "/google-upload?brand=pharadol", "/pharadol/trash",
  ]);
  assert.match(await page.$eval(sidebarLink, (link) => link.textContent), /เสนอขออนุมัติจัดซื้อ/);
  assert.match(await page.$eval(sidebarLink, (link) => link.textContent), /NEW/);
  assert.equal(await page.$eval(sidebarLink, (link) => link.querySelectorAll("svg circle").length), 2);
  const dashboardCard = await page.waitForFunction(() => {
    const heading = [...document.querySelectorAll("h2")].find((node) => node.textContent === "เมนูหลัก");
    const menu = heading?.closest("section");
    const cards = menu ? [...menu.querySelectorAll("button")] : [];
    return cards.length === 13 && menu.textContent.includes("13 เครื่องมือ") &&
      cards.find((button) => button.textContent.includes("เสนอขออนุมัติจัดซื้อ"));
  });
  await dashboardCard.asElement().click();
  await page.waitForFunction((path) => location.pathname === path, {}, purchase);
  await page.waitForSelector(sidebarLink + '[aria-current="page"]', { visible: true });
  await page.waitForFunction(() => document.body.textContent.includes("พบ 1 เอกสาร"));

  await page.setViewport({ width: 390, height: 844, isMobile: true, deviceScaleFactor: 1 });
  await page.evaluateOnNewDocument((user) => {
    sessionStorage.setItem("activeBrand", "pharadol");
    sessionStorage.setItem("loggedIn", "true");
    sessionStorage.setItem("lastActivity", String(Date.now()));
    sessionStorage.setItem("currentUser", JSON.stringify(user));
    localStorage.setItem("central_admin_users", JSON.stringify([user]));
  }, admin);
  page.on("pageerror", (error) => { output += "Browser error: " + error.message + "\n"; });
  await page.goto(origin + dashboard);
  await page.waitForSelector('header button:has(+ a[href="/pharadol/dashboard"])', { visible: true });
  await page.click('header button:has(+ a[href="/pharadol/dashboard"])');
  const mobileLink = await page.waitForFunction((selector) =>
    [...document.querySelectorAll(selector)].find((link) => link.getBoundingClientRect().width > 0), {}, sidebarLink);
  assert.equal(await mobileLink.evaluate((link) => link.previousElementSibling.getAttribute("href")), "/pharadol");
  await mobileLink.asElement().click();
  await page.waitForFunction((path) => location.pathname === path, {}, purchase);
  await page.waitForFunction(() => document.body.textContent.includes("พบ 1 เอกสาร"));
  await page.goto(origin + "/pharadol/purchase/" + newDoc.id);
  await page.waitForSelector(".pr-document", { timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll("img")].some((image) =>
    image.src.includes("/files/") && image.complete && image.naturalWidth > 0));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.waitForFunction(() => document.querySelector(".pr-document")?.textContent.includes("ทดสอบใบตั้งเบิกภาษาไทย"));
  await page.goto(origin + "/pharadol/purchase/new");
  await page.waitForFunction(() => document.body.textContent.includes("บันทึกใบตั้งเบิก"));
  const add = await page.evaluateHandle(() => [...document.querySelectorAll("button")].find((button) => button.textContent.includes("เพิ่มสินค้า")));
  await add.asElement().click();
  await page.waitForFunction(() => document.body.textContent.includes("รายการที่ 2"));
  await page.goto(origin + "/pharadol");
  try {
    await page.waitForSelector(".booking-form-panel", { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector(".print-area")?.textContent.includes("ใบสำคัญการจอง"));
  } catch (error) {
    output += "Legacy booking browser state: " + new URL(page.url()).pathname + " " +
      (await page.evaluate(() => document.body.innerText.slice(0, 250))) + "\n";
    throw error;
  }
  const deniedAdmin = { ...admin, deniedPermissions: ["purchase.view"] };
  const denied = await browser.createBrowserContext();
  await denied.setCookie({ name: "booking_session", value: token(deniedAdmin), url: origin, httpOnly: true });
  const deniedPage = await denied.newPage();
  await deniedPage.goto(origin + dashboard);
  await deniedPage.waitForFunction(() => {
    const heading = [...document.querySelectorAll("h2")].find((node) => node.textContent === "เมนูหลัก");
    const menu = heading?.closest("section");
    return menu?.querySelectorAll("button").length === 12 && menu.textContent.includes("12 เครื่องมือ");
  });
  assert.equal(await deniedPage.$(sidebarLink), null);
  assert.ok(!await deniedPage.evaluate(() => document.body.textContent.includes("เสนอขออนุมัติจัดซื้อ")));
  await http(root, { auth: cookie("booking_session", token(deniedAdmin)), expected: 403 });
  await denied.close();

  const modalDraft = await post(root, { id: randomUUID(), purpose: "ตรวจ Modal", reason: "ทดสอบในเครื่อง", items: [items[0]] }, { expected: 201 });
  await page.goto(origin + purchase + "/" + modalDraft.id);
  const openSubmit = await page.waitForFunction(() => [...document.querySelectorAll("button")].find((node) => node.textContent === "ส่งขออนุมัติ"));
  await openSubmit.asElement().click();
  await page.waitForFunction(() => {
    const modal = document.querySelector("dialog[open]");
    return modal?.textContent.includes("2 ระดับ") && modal.querySelectorAll("select").length === 2 &&
      modal.textContent.includes("executive@example.invalid") && modal.getBoundingClientRect().width <= innerWidth;
  });
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  assert.equal((await get(root + "/" + modalDraft.id)).document.status, "draft");
  await page.goto(origin + purchase + "/approvers");
  await page.waitForFunction(() => {
    const form = [...document.querySelectorAll("form")].find((node) => node.querySelector("h2")?.textContent === "เพิ่มผู้อนุมัติ");
    return form?.querySelector('input[type="number"]').value === "1" && form.textContent.includes("แบรนด์ที่รับผิดชอบ");
  });
  await page.select(".max-w-sm select", "adisorn");
  await page.waitForFunction(() => document.querySelectorAll("main form").length === 1 &&
    document.querySelector("main form input[readonly]")?.value === "Adisorn Wedding Studio");

  const adisorn = api + "/adisorn";
  const inlineDraft = await post(adisorn, { id: randomUUID(), purpose: "Inline approval", reason: "Local fixture", items: [items[0]] }, { expected: 201 });
  const inlinePath = adisorn + "/" + inlineDraft.id;
  const inlineApprover = { level: 1, name: "ผู้บริหารทดสอบ", position: "ผู้บริหาร", email: "inline@example.invalid", remember: false };
  const inlineRequest = { version: inlineDraft.version, approval_route: [null], inline_approver: inlineApprover, sender_message: "ข้อความทดสอบ" };
  await post(inlinePath + "/submit", inlineRequest, { auth: staffOnly, expected: 403 });
  await post(inlinePath + "/submit", inlineRequest, { auth: cookie("booking_session", token({ ...admin, credentialTag: "stale" })), expected: 403 });
  await post(inlinePath + "/submit", { ...inlineRequest, inline_approver: { ...inlineApprover, email: "not-an-email" } }, { expected: 400 });
  assert.deepEqual((await get(inlinePath + "/approval-route")).candidates, []);
  const inlineSession = await post(inlinePath + "/submit", inlineRequest);
  assert.equal(inlineSession.delivery, "sent");
  assert.deepEqual((await get(adisorn + "/approvers")).approvers, []);
  const inlineReviewer = await reviewer(inlineApprover.email);
  await post(api + "/review/decision", { decision: "approved" }, { auth: inlineReviewer });
  assert.equal((await get(inlinePath)).document.status, "approved");
  const savedDraft = await post(adisorn, { id: randomUUID(), purpose: "Save approval", reason: "Local fixture", items: [items[0]] }, { expected: 201 });
  await post(adisorn + "/" + savedDraft.id + "/submit", { ...inlineRequest, version: savedDraft.version,
    inline_approver: { ...inlineApprover, remember: true } });
  assert.equal((await get(adisorn + "/approvers")).approvers[0].email, inlineApprover.email);
  assert.ok(!(await get(root + "/approvers")).approvers.some((entry) => entry.email === inlineApprover.email));
  console.log("PASS one-time and saved recipients, brand isolation, invalid email, server access and one-level approval");
  console.log("PASS approval modal confirmation, local settings default, brand switching and sender rights");
  console.log("PASS admin dashboard count, desktop and mobile menu order, active state, navigation and permission filtering");
  console.log("PASS mobile document, image, new form with multiple lines and legacy booking entry");
} catch (error) {
  if (output) console.error(output.slice(-2000));
  throw error;
} finally {
  await browser?.close();
  if (app?.exitCode === null) { app.kill("SIGINT"); await once(app, "exit"); }
  await stub?.close();
  await fixture.close();
}
