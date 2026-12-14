// A transaction may inherit the booking's slip. Include each source only once.
export function collectPaymentProofs(primary, transactions) {
  const seen = new Set();
  const proofs = [];
  for (const item of [primary, ...transactions]) {
    if (!item.slipImage || seen.has(item.slipImage)) continue;
    seen.add(item.slipImage);
    proofs.push(item);
  }
  return proofs;
}

// Only the browser fetches Storage URLs. The PDF renderer never receives
// customer storage URLs or credentials and needs no new network permissions.
export async function loadBookingSlip(source, index) {
  if (source.startsWith("data:")) return source;
  const url = new URL(source, window.location.href);
  const driveId = ["drive.google.com", "drive.usercontent.google.com"].includes(url.hostname) &&
    (url.pathname.match(/\/file\/d\/([^/]+)/)?.[1] || url.searchParams.get("id"));
  const signal = AbortSignal.timeout(30000);
  try {
    const response = driveId
      ? await fetch("/api/google/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "get-booking-slip", brand: "pharadol", fileId: driveId }),
          signal,
        })
      : await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("อ่านไฟล์ไม่ได้"));
      reader.readAsDataURL(blob);
    });
  } catch (error) {
    const reason = error?.name === "TimeoutError" ? "หมดเวลา"
      : error instanceof TypeError ? "ตรวจสอบเครือข่ายหรือสิทธิ์ CORS" : error.message;
    throw new Error(`โหลดสลิปที่ ${index} ไม่สำเร็จ (${reason})`);
  }
}

export async function prepareSlipImage(dataUrl, index) {
  const image = new Image();
  image.src = dataUrl;
  try {
    await image.decode();
  } catch {
    throw new Error(`อ่านรูปสลิปที่ ${index} ไม่สำเร็จ กรุณาตรวจสอบไฟล์`);
  }

  const { naturalWidth: width, naturalHeight: height } = image;
  // Keep the original if it fits. Use the existing export resolution and
  // quality only for very large photos, processing one canvas at a time.
  if (dataUrl.length <= 3_800_000 && width * height <= 12_000_000) return dataUrl;
  const ratio = Math.min(1, 2200 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  try {
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error(`หน่วยความจำไม่พอสำหรับรูปสลิปที่ ${index}`);
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = canvas.toDataURL("image/jpeg", 0.9);
    if (result === "data:,") throw new Error(`เตรียมรูปสลิปที่ ${index} ไม่สำเร็จ`);
    return result;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

// Count the actual JSON bytes, including Thai text. Split only between pages
// so page numbers and A4 layout stay identical across requests.
export function* pdfRequests({ prefix, pages, suffix }, filename, origin, limit = 4_000_000) {
  const serialize = (body) => JSON.stringify({ filename, origin, html: prefix + body + suffix });
  const overhead = new Blob([serialize("")]).size;
  let size = overhead;
  let body = "";
  for (const page of pages) {
    const bytes = new Blob([JSON.stringify(page)]).size - 2;
    if (bytes + overhead > limit) throw new Error("หน้าเอกสาร PDF มีขนาดเกินขีดจำกัดการส่งข้อมูล");
    if (size + bytes > limit) {
      yield serialize(body);
      size = overhead;
      body = "";
    }
    size += bytes;
    body += page;
  }
  if (body) yield serialize(body);
}

async function requestPdf(body) {
  const response = await fetch("/api/vector-pdf", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(75000),
  }).catch(error => {
    if (error.name === "TimeoutError") throw error;
    throw new Error("เชื่อมต่อระบบสร้าง PDF ไม่สำเร็จ กรุณาตรวจสอบเครือข่าย");
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const message = result.error || (response.status === 413
      ? "ขนาดข้อมูลเกินขีดจำกัดของเซิร์ฟเวอร์"
      : "สร้าง PDF ไม่สำเร็จ");
    throw new Error(`${message} (HTTP ${response.status}${result.stage ? ", " + result.stage : ""})`);
  }
  const blob = await response.blob();
  if (
    blob.type !== "application/pdf" ||
    (await blob.slice(0, 5).text()) !== "%PDF-" ||
    !(await blob.slice(-64).text()).includes("%%EOF")
  ) {
    throw new Error("ระบบได้รับไฟล์ PDF ที่ไม่สมบูรณ์");
  }
  return blob;
}

export async function renderBookingPdf(documentParts, filename) {
  let first;
  let merged;
  for (const body of pdfRequests(documentParts, filename, window.location.origin)) {
    const part = await requestPdf(body);
    if (!first) {
      first = part;
      continue;
    }
    const { PDFDocument } = await import("pdf-lib");
    merged ??= await PDFDocument.load(await first.arrayBuffer());
    const next = await PDFDocument.load(await part.arrayBuffer());
    for (const page of await merged.copyPages(next, next.getPageIndices())) {
      merged.addPage(page);
    }
  }
  // Preserve the existing PDF-slip filename card and include the original file.
  const names = new Set();
  for (const { name, data } of documentParts.files) {
    const { PDFDocument } = await import("pdf-lib");
    merged ??= await PDFDocument.load(await first.arrayBuffer());
    let uniqueName = name;
    for (let i = 2; names.has(uniqueName); i++) uniqueName = `${i}-${name}`;
    names.add(uniqueName);
    await merged.attach(data, uniqueName, { mimeType: "application/pdf" });
  }
  return merged ? new Blob([await merged.save()], { type: "application/pdf" }) : first;
}
