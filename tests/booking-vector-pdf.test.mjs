import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { collectPaymentProofs, pdfRequests, renderBookingPdf } from "../app/lib/bookingVectorPdf.js";

test("keeps transaction slips after the form clears the current slip, without duplicating inherited images", () => {
  const primary = Object.freeze({ slipImage: "a" });
  const other = Object.freeze({ slipImage: "b", amount: 123 });
  const payments = Object.freeze([{ slipImage: "a" }, {}, other]);
  assert.deepEqual(collectPaymentProofs({}, []), []);
  assert.deepEqual(collectPaymentProofs(primary, []), [primary]);
  assert.deepEqual(collectPaymentProofs(primary, payments), [primary, other]);
  assert.deepEqual(collectPaymentProofs({}, payments), [payments[0], other]);
});

test("batches UTF-8 JSON at page boundaries and refuses to omit an oversized page", () => {
  const pages = ["หนึ่ง", "สอง", "สาม"].map(text => `<p title="ไทย">${text.repeat(5)}</p>`);
  const parts = { prefix: "<main>", pages, suffix: "</main>" };
  const requests = [...pdfRequests(parts, "ใบจอง.pdf", "https://example.test", 215)];
  assert.equal(requests.length, 3);
  requests.forEach((body, i) => {
    assert.ok(Buffer.byteLength(body) <= 215);
    assert.equal(JSON.parse(body).html, `<main>${pages[i]}</main>`);
  });
  assert.throws(() => [...pdfRequests(parts, "ใบจอง.pdf", "", 45)], /ขนาด/);
});

test("merges vector pages in order and keeps an original PDF slip as an attachment", async t => {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: "http://localhost" } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const makePart = async width => {
    const pdf = await PDFDocument.create();
    pdf.addPage([width, 842]);
    return pdf.save();
  };
  const slip = await makePart(440);
  const parts = {
    prefix: "<main>", suffix: "</main>",
    pages: ["a".repeat(2_100_000), "b".repeat(2_100_000)],
    files: [{ name: "receipt.pdf", data: Buffer.from(slip).toString("base64") }],
  };
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    assert.equal(url, "/api/vector-pdf");
    assert.ok(Buffer.byteLength(body) < 4_000_000);
    return new Response(await makePart(595 + count++), { headers: { "Content-Type": "application/pdf" } });
  });
  const blob = await renderBookingPdf(parts, "booking.pdf");
  const result = await PDFDocument.load(await blob.arrayBuffer());
  assert.deepEqual(result.getPages().map(p => p.getWidth()), [595, 596]);
  assert.match(result.catalog.toString(), /Names/);
});
