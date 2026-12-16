import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractClaimFromPdfBuffer } from '../../src/domain/pdfExtractor.js';

function resolveSamplePdfPath(filename: string): string {
  const candidates = [
    path.resolve('/app/samples', filename),
    path.resolve(process.cwd(), '../samples', filename),
    path.resolve(process.cwd(), 'samples', filename),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Sample PDF not found: ${filename}`);
}

/**
 * Builds a minimal, spec-compliant PDF 1.4 buffer with accurate xref offsets.
 * Supports optional FlateDecode compression and arbitrary page content stream commands.
 */
function buildSyntheticPdf(streamContent: string, options: { compress?: boolean } = {}): Buffer {
  const rawStream = Buffer.from(streamContent, 'latin1');
  const payload = options.compress ? zlib.deflateSync(rawStream) : rawStream;
  const filterPart = options.compress ? '/Filter /FlateDecode ' : '';

  const chunks: Buffer[] = [];
  const offsets: number[] = [0];
  let offset = 0;

  const push = (buf: Buffer | string) => {
    const b = typeof buf === 'string' ? Buffer.from(buf, 'latin1') : buf;
    chunks.push(b);
    offset += b.byteLength;
  };

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const addObj = (id: number, body: Buffer | string) => {
    offsets[id] = offset;
    push(`${id} 0 obj\n`);
    push(body);
    push('\nendobj\n');
  };

  addObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  addObj(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  );
  addObj(
    4,
    Buffer.concat([
      Buffer.from(`<< ${filterPart}/Length ${payload.byteLength} >>\nstream\n`, 'latin1'),
      payload,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  );
  addObj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');

  const xrefOffset = offset;
  push(`xref\n0 ${offsets.length}\n`);
  push('0000000000 65535 f \n');
  for (let i = 1; i < offsets.length; i++) {
    push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(chunks);
}

describe('Local pdfjs-dist PDF Extraction & Confidence Scoring (E8)', () => {
  it('extracts all fields accurately from samples/sample-1.pdf (including WinAnsi \\243 -> £)', async () => {
    const buf = fs.readFileSync(resolveSamplePdfPath('sample-1.pdf'));
    const { rawText, fields } = await extractClaimFromPdfBuffer(buf);

    expect(rawText).toContain('£2,145.00');
    expect(fields.warnings).toEqual([]);
    expect(fields.meta.pageCount).toBe(1);

    expect(fields.policyNumber).toMatchObject({ value: 'HH-3318402', confidence: 0.95, source: 'LABELLED' });
    expect(fields.policyholderName).toMatchObject({ value: 'Helen Marsh', confidence: 0.9, source: 'LABELLED' });
    expect(fields.dateOfIncident).toMatchObject({ value: '2026-11-22', confidence: 0.95, source: 'LABELLED' });
    expect(fields.typeOfLoss).toMatchObject({ value: 'WATER_DAMAGE', confidence: 0.95, source: 'LABELLED' });
    expect(fields.amountClaimed).toMatchObject({ value: '2145.00', confidence: 0.95, source: 'LABELLED' });
    expect(fields.description.value).toContain('pipe under the bathroom sink cracked');
    expect(fields.description.confidence).toBe(0.9);
  });

  it('extracts fields and infers THEFT from samples/sample-2.pdf (missing Type of loss & unlabeled currency)', async () => {
    const buf = fs.readFileSync(resolveSamplePdfPath('sample-2.pdf'));
    const { fields } = await extractClaimFromPdfBuffer(buf);

    expect(fields.warnings).toEqual([]);
    expect(fields.policyNumber).toMatchObject({ value: 'CT-4471209', confidence: 0.95, source: 'LABELLED' });
    expect(fields.policyholderName).toMatchObject({ value: 'Tom Whitaker', confidence: 0.9, source: 'LABELLED' });
    expect(fields.dateOfIncident).toMatchObject({ value: '2026-11-26', confidence: 0.95, source: 'LABELLED' });
    expect(fields.typeOfLoss.value).toBe('THEFT');
    expect(fields.typeOfLoss.source).toBe('INFERRED');
    expect(fields.typeOfLoss.confidence).toBeGreaterThanOrEqual(0.55);
    expect(fields.typeOfLoss.confidence).toBeLessThanOrEqual(0.85);
    expect(fields.amountClaimed).toMatchObject({ value: '1320.00', confidence: 0.85, source: 'LABELLED' });
    expect(fields.description.value).toContain('bicycle was taken from the locked shed');
    expect(fields.description.value).not.toContain('Total claimed');
    expect(fields.description.confidence).toBe(0.9);
  });

  it('extracts all fields accurately from samples/sample-3.pdf', async () => {
    const buf = fs.readFileSync(resolveSamplePdfPath('sample-3.pdf'));
    const { fields } = await extractClaimFromPdfBuffer(buf);

    expect(fields.warnings).toEqual([]);
    expect(fields.policyNumber).toMatchObject({ value: 'LL-5590034', confidence: 0.95, source: 'LABELLED' });
    expect(fields.policyholderName).toMatchObject({ value: 'Priya Nair', confidence: 0.9, source: 'LABELLED' });
    expect(fields.dateOfIncident).toMatchObject({ value: '2026-11-29', confidence: 0.95, source: 'LABELLED' });
    expect(fields.typeOfLoss).toMatchObject({ value: 'ACCIDENTAL_DAMAGE', confidence: 0.95, source: 'LABELLED' });
    expect(fields.amountClaimed).toMatchObject({ value: '785.40', confidence: 0.95, source: 'LABELLED' });
    expect(fields.description.value).toContain('cracked the ceramic hob');
    expect(fields.description.confidence).toBe(0.9);
  });

  it('decodes FlateDecode compressed streams, TJ arrays, out-of-order coordinates, DD/MM/YYYY dates & STORM inference', async () => {
    // Deliberately emit lines out of vertical order in the content stream to verify (page, -y, x) sorting
    const stream = [
      'BT /F1 11 Tf',
      '1 0 0 1 60 620 Tm (Claim amount: $4,250.50) Tj',
      '1 0 0 1 60 740 Tm [(Pol) -10 (icy ref: ) (HH-7712345)] TJ',
      '1 0 0 1 60 720 Tm (Claimant: Olivia Green) Tj',
      '1 0 0 1 60 700 Tm (Incident date: 14/10/2026) Tj',
      '1 0 0 1 60 680 Tm (Details:) Tj',
      '1 0 0 1 60 660 Tm (High winds during the storm blew roof tiles off) Tj',
      '1 0 0 1 60 645 Tm (and a fallen tree damaged the garden wall.) Tj',
      'ET',
    ].join('\n');

    const pdfBuf = buildSyntheticPdf(stream, { compress: true });
    const { fields } = await extractClaimFromPdfBuffer(pdfBuf);

    expect(fields.policyNumber).toMatchObject({ value: 'HH-7712345', confidence: 0.95 });
    expect(fields.policyholderName).toMatchObject({ value: 'Olivia Green', confidence: 0.9 });
    expect(fields.dateOfIncident).toMatchObject({ value: '2026-10-14', confidence: 0.95 });
    expect(fields.amountClaimed).toMatchObject({ value: '4250.50', confidence: 0.95 });
    expect(fields.typeOfLoss.value).toBe('STORM');
    expect(fields.typeOfLoss.source).toBe('INFERRED');
    expect(fields.typeOfLoss.confidence).toBeGreaterThanOrEqual(0.55);
    expect(fields.description.value).toContain('blew roof tiles off');
    expect(fields.description.value).toContain('damaged the garden wall');
    expect(fields.description.value).not.toContain('Claim amount');
  });

  it('handles unlabelled fields and missing values with calibrated lower confidences', async () => {
    const stream = [
      'BT /F1 11 Tf',
      '1 0 0 1 60 720 Tm (Reference CT-9911223 submitted on 2026-09-05) Tj',
      '1 0 0 1 60 700 Tm (Repair quote came to \\243640.00 for general wear issue.) Tj',
      'ET',
    ].join('\n');

    const pdfBuf = buildSyntheticPdf(stream, { compress: true });
    const { fields } = await extractClaimFromPdfBuffer(pdfBuf);

    expect(fields.policyNumber).toMatchObject({ value: 'CT-9911223', confidence: 0.75, source: 'UNLABELLED' });
    expect(fields.policyholderName).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
    expect(fields.dateOfIncident).toMatchObject({ value: '2026-09-05', confidence: 0.65, source: 'UNLABELLED' });
    expect(fields.amountClaimed).toMatchObject({ value: '640.00', confidence: 0.55, source: 'UNLABELLED' });
    expect(fields.typeOfLoss).toMatchObject({ value: 'OTHER', confidence: 0.3, source: 'FALLBACK' });
    expect(fields.description.confidence).toBe(0.5);
  });

  it('completes gracefully on scanned/image-only PDFs with 0.00 confidences and NO_EMBEDDED_TEXT warning', async () => {
    // Valid PDF page with empty drawing stream (no text operators)
    const pdfBuf = buildSyntheticPdf('q 0 0 612 792 re f Q', { compress: false });
    const { rawText, fields } = await extractClaimFromPdfBuffer(pdfBuf);

    expect(rawText).toBe('');
    expect(fields.warnings).toContain('NO_EMBEDDED_TEXT');
    expect(fields.policyNumber).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
    expect(fields.policyholderName).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
    expect(fields.dateOfIncident).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
    expect(fields.typeOfLoss).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
    expect(fields.amountClaimed).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
    expect(fields.description).toMatchObject({ value: null, confidence: 0, source: 'MISSING' });
  });

  it('rejects corrupted PDF bytes cleanly without crashing the process', async () => {
    const corrupted = Buffer.from('%PDF-1.4\nthis is not a valid xref or catalog\n', 'utf8');
    await expect(extractClaimFromPdfBuffer(corrupted)).rejects.toThrow();
  });
});
