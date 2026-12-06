// P2 T1: the text of a PDF (shipping labels, receipts, invoices) for the operator, on unpdf 1.4.0 (pdf.js serverless
// build; pinned because newer unpdf needs Node 22 and we support Node 20). Used by download_read, inbox_attachment and
// page_pdf_text (server/downloads.ts, server/mailbox.ts).
// - unpdf is loaded on first use: the daemon starts without pdf.js. It is in the runtime closure (plugin/bin/
//   bootstrap-lib.mjs REQUIRED), so the release bundle has it; only dist/*.mjs is loaded, which the bundle's prune keeps.
// - Hardened: no eval in pdf.js (fonts are never compiled to code), no system fonts, no font faces, no console noise.
// - pdf.js gets a copy of the bytes (it may transfer, i.e. detach, the buffer it is given).
// - Whitespace is merged (extractText mergePages); the text is cut at maxChars with a marker.
export const PDF_TEXT_MAX = 8000;
const PDF_TIMEOUT_MS = 20_000;

/** True when the bytes look like a PDF: "%PDF-" within the first 1024 bytes (the PDF spec allows junk before it). */
export function isPdf(buf: Uint8Array): boolean {
  return Buffer.from(buf.buffer, buf.byteOffset, Math.min(buf.byteLength, 1024)).toString('latin1').includes('%PDF-');
}

export async function pdfText(buf: Uint8Array, maxChars = PDF_TEXT_MAX): Promise<{ pages: number; text: string }> {
  if (!isPdf(buf)) throw new Error('not a PDF file');
  // P2 T1: a runtime without unpdf (an older release bundle) says so plainly instead of a module-resolution stack
  const { getDocumentProxy, extractText } = await import('unpdf').catch(() => { throw new Error('PDF reading is not installed in this Autopilot runtime (unpdf is missing; update Autopilot)'); });
  const pdf = await getDocumentProxy(new Uint8Array(buf), {
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0, stopAtErrors: false,
  }).catch((e: Error) => {
    // pdf.js's own words are not echoed (a crafted file could steer them); only its exception's name
    const name = /^[A-Za-z]{1,40}$/.test(String(e?.name ?? '')) ? String(e.name) : 'error';
    throw new Error(/password/i.test(name) || /password/i.test(String(e?.message ?? '')) ? 'the PDF is password-protected' : `the PDF could not be read (${name}: damaged or unsupported)`);
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([
      extractText(pdf, { mergePages: true }),
      new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(new Error('reading the PDF took too long')), PDF_TIMEOUT_MS); }),
    ]);
    const all = String(r.text ?? '').trim();
    const text = all.length > maxChars ? `${all.slice(0, maxChars)}\n… (cut)` : all;
    return { pages: r.totalPages, text };
  } finally {
    if (timer) clearTimeout(timer);
    await pdf.destroy().catch(() => {});
  }
}
