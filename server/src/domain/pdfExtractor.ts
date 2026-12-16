import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { ExtractedFieldResult, ExtractedFieldsJson } from './claimDto.js';
import type { TypeOfLoss } from './enums.js';
import { fromMinorUnits, toMinorUnits } from './money.js';
import { isValidCalendarDate } from './schemas.js';

export const PDF_EXTRACTOR_VERSION = '1.0.0';

// Configure PDF.js worker path cleanly for Node 26 ESM (fake worker mode)
try {
  const workerUrl = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
  }
} catch {
  // Fallback to PDF.js default relative worker resolution
}

interface PositionedTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  hasEOL: boolean;
}

export interface PdfDecodedText {
  lines: string[];
  rawText: string;
  pageCount: number;
}

export interface PdfExtractionOutput {
  rawText: string;
  fields: ExtractedFieldsJson;
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const POLICY_NUMBER_LABEL_RE =
  /^(?:policy\s*(?:number|no\.?|ref(?:erence)?|#)|policy\s*id)\s*[:#-]?\s*(.+)$/i;
const POLICY_CODE_STRICT_RE = /\b([A-Z]{2,4}-\d{4,10})\b/i;
const POLICY_CODE_GENERIC_RE = /\b([A-Z0-9][A-Z0-9-]{3,31})\b/i;

const POLICYHOLDER_LABEL_RE =
  /^(?:policyholder(?:\s*name)?|insured(?:\s*name)?|claimant(?:\s*name)?|customer(?:\s*name)?|name)\s*[:#-]?\s*(.+)$/i;

const INCIDENT_DATE_LABEL_RE =
  /^(?:date\s*of\s*(?:incident|loss|event|occurrence)|incident\s*date|loss\s*date)\s*[:]?\s*(.+)$/i;

const TYPE_OF_LOSS_LABEL_RE =
  /^(?:type\s*of\s*(?:loss|claim|damage)|loss\s*type|cause\s*of\s*loss|peril)\s*[:]?\s*(.+)$/i;

const AMOUNT_CLAIMED_LABEL_RE =
  /^(?:amount\s*claimed|total\s*(?:amount\s*)?claimed|claim(?:ed)?\s*amount|estimated\s*(?:loss|claim|cost)|loss\s*amount|total\s*claim)\s*[:=-]?\s*(.+)$/i;

const DESCRIPTION_LABEL_RE =
  /^(?:description(?:\s*of\s*(?:loss|incident|damage))?|what\s*happened|details(?:\s*of\s*(?:incident|loss|claim))?|incident\s*description|circumstances|summary\s*of\s*(?:loss|incident))\s*[:]?\s*(.*)$/i;

const DOCUMENT_HEADER_RE =
  /^(?:home\s+insurance\s+claim\s+form|insurance\s+claim\s+form|claim\s+form|claim\s+notification|property\s+claim\s+form)$/i;

function isKnownFieldLabel(line: string): boolean {
  return (
    POLICY_NUMBER_LABEL_RE.test(line) ||
    POLICYHOLDER_LABEL_RE.test(line) ||
    INCIDENT_DATE_LABEL_RE.test(line) ||
    TYPE_OF_LOSS_LABEL_RE.test(line) ||
    AMOUNT_CLAIMED_LABEL_RE.test(line) ||
    DESCRIPTION_LABEL_RE.test(line)
  );
}

function normalizeLineText(text: string): string {
  return text.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Decodes PDF streams (FlateDecode, WinAnsiEncoding, ToUnicode CMaps, TJ/Tj/' operators)
 * using pdfjs-dist legacy Node build and reconstructs coordinate-sorted lines (page, -y, x).
 */
export async function extractPdfTextLines(buffer: Buffer): Promise<PdfDecodedText> {
  // pdfjs-dist v4/v5 requires a plain Uint8Array rather than a Node Buffer subclass
  const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();

  const loadingTask = pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  const allLines: string[] = [];

  try {
    const pageCount = pdfDoc.numPages;

    for (let pageIndex = 1; pageIndex <= pageCount; pageIndex++) {
      const page = await pdfDoc.getPage(pageIndex);
      const textContent = await page.getTextContent();

      const positioned: PositionedTextItem[] = [];
      for (const rawItem of textContent.items) {
        if (!('str' in rawItem) || typeof rawItem.str !== 'string') {
          continue;
        }
        const transform = Array.isArray(rawItem.transform) ? rawItem.transform : [11, 0, 0, 11, 0, 0];
        const x = typeof transform[4] === 'number' ? transform[4] : 0;
        const y = typeof transform[5] === 'number' ? transform[5] : 0;
        const scaleX = typeof transform[0] === 'number' ? Math.abs(transform[0]) : 11;
        const scaleY = typeof transform[3] === 'number' ? Math.abs(transform[3]) : 11;
        const fontSize = Math.max(scaleX, scaleY, 8);
        const width = typeof rawItem.width === 'number' ? rawItem.width : 0;

        if (rawItem.str.length === 0 && !rawItem.hasEOL) {
          continue;
        }

        positioned.push({
          str: rawItem.str,
          x,
          y,
          width,
          fontSize,
          hasEOL: Boolean(rawItem.hasEOL),
        });
      }

      // Sort top-to-bottom (-y), then left-to-right (x)
      positioned.sort((a, b) => {
        if (Math.abs(a.y - b.y) > 2.5) {
          return b.y - a.y;
        }
        return a.x - b.x;
      });

      // Cluster into horizontal baseline rows within 2.5pt tolerance
      const rows: Array<{ y: number; items: PositionedTextItem[] }> = [];
      for (const item of positioned) {
        const currentRow = rows[rows.length - 1];
        if (!currentRow || Math.abs(item.y - currentRow.y) > 2.5) {
          rows.push({ y: item.y, items: [item] });
        } else {
          currentRow.items.push(item);
        }
      }

      for (const row of rows) {
        row.items.sort((a, b) => a.x - b.x);
        let line = '';
        let prevItem: PositionedTextItem | null = null;

        for (const item of row.items) {
          if (item.str.length === 0) {
            continue;
          }
          if (prevItem !== null && line.length > 0) {
            const endsWithSpace = /\s$/.test(line);
            const startsWithSpace = /^\s/.test(item.str);
            if (!endsWithSpace && !startsWithSpace) {
              const prevEnd = prevItem.x + prevItem.width;
              const gap = item.x - prevEnd;
              const spaceThreshold = Math.max(1.5, prevItem.fontSize * 0.18);
              if (prevItem.width > 0 && gap > spaceThreshold) {
                line += ' ';
              }
            }
          }
          line += item.str;
          prevItem = item;
        }

        const normalized = normalizeLineText(line);
        if (normalized.length > 0) {
          allLines.push(normalized);
        }
      }
    }

    return {
      lines: allLines,
      rawText: allLines.join('\n'),
      pageCount,
    };
  } finally {
    await pdfDoc.destroy();
  }
}

function buildIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100) {
    return null;
  }
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isValidCalendarDate(iso) ? iso : null;
}

export function parseFlexibleDate(raw: string): string | null {
  const input = raw.trim();

  // 1. ISO YYYY-MM-DD
  const isoMatch = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(input);
  if (isoMatch) {
    const parsed = buildIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (parsed) return parsed;
  }

  // 2. DD Mon YYYY / D Month YYYY (e.g. "26 Nov 2026", "5th November 2026")
  const dmyTextMatch =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9}),?\s+(\d{4})\b/i.exec(input);
  if (dmyTextMatch) {
    const month = MONTH_MAP[dmyTextMatch[2]!.toLowerCase()];
    if (month !== undefined) {
      const parsed = buildIsoDate(Number(dmyTextMatch[3]), month, Number(dmyTextMatch[1]));
      if (parsed) return parsed;
    }
  }

  // 3. Mon DD, YYYY / Month D YYYY (e.g. "Nov 26, 2026")
  const mdyTextMatch =
    /\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i.exec(input);
  if (mdyTextMatch) {
    const month = MONTH_MAP[mdyTextMatch[1]!.toLowerCase()];
    if (month !== undefined) {
      const parsed = buildIsoDate(Number(mdyTextMatch[3]), month, Number(mdyTextMatch[2]));
      if (parsed) return parsed;
    }
  }

  // 4. DD/MM/YYYY or DD-MM-YYYY (UK insurer standard)
  const ukSlashMatch = /\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/.exec(input);
  if (ukSlashMatch) {
    const parsed = buildIsoDate(Number(ukSlashMatch[3]), Number(ukSlashMatch[2]), Number(ukSlashMatch[1]));
    if (parsed) return parsed;
  }

  return null;
}

function parseMoneyFromFragment(fragment: string): { value: string; hasCurrency: boolean } | null {
  const currencyMatch =
    /(?:(£|\$|€|\bGBP\b|\bUSD\b|\bEUR\b)\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?:\s*(GBP|USD|EUR))?/i.exec(
      fragment,
    );
  if (!currencyMatch) {
    return null;
  }

  const hasCurrency = Boolean(currencyMatch[1] || currencyMatch[4]);
  const whole = currencyMatch[2]!.replace(/,/g, '');
  const decimals = currencyMatch[3];
  const candidate = decimals !== undefined ? `${whole}.${decimals}` : whole;

  try {
    const minor = toMinorUnits(candidate);
    if (minor < 0) {
      return null;
    }
    return {
      value: fromMinorUnits(minor),
      hasCurrency,
    };
  } catch {
    return null;
  }
}

function mapExplicitTypeOfLoss(raw: string): TypeOfLoss | null {
  const normalized = raw.toLowerCase().trim();
  if (/(?:water\s*damage|escape\s*of\s*water|\bwater\b|\bflood\b|burst\s*pipe|\bleak\b)/.test(normalized)) {
    return 'WATER_DAMAGE';
  }
  if (/(?:\bfire\b|\bsmoke\b|explosion)/.test(normalized)) {
    return 'FIRE';
  }
  if (/(?:\btheft\b|burglar|stolen|robbery|break[\s-]*in)/.test(normalized)) {
    return 'THEFT';
  }
  if (/(?:\bstorm\b|\bwind\b|\bhail\b|\bgale\b|tempest|lightning)/.test(normalized)) {
    return 'STORM';
  }
  if (/(?:accidental\s*damage|\baccidental\b|\baccident\b)/.test(normalized)) {
    return 'ACCIDENTAL_DAMAGE';
  }
  if (/\bother\b/.test(normalized)) {
    return 'OTHER';
  }
  return null;
}

interface KeywordRule {
  pattern: RegExp;
  weight: number;
}

const LOSS_KEYWORDS: Record<Exclude<TypeOfLoss, 'OTHER'>, KeywordRule[]> = {
  WATER_DAMAGE: [
    { pattern: /\bwater\b/i, weight: 0.35 },
    { pattern: /\bpipe(?:s)?\b/i, weight: 0.35 },
    { pattern: /\bleak(?:ed|ing|s)?\b/i, weight: 0.45 },
    { pattern: /\bflood(?:ed|ing)?\b/i, weight: 0.5 },
    { pattern: /\bsoaked\b/i, weight: 0.3 },
    { pattern: /\bburst\b/i, weight: 0.35 },
    { pattern: /\b(?:sink|plumbing|radiator|boiler|overflow(?:ed|ing)?|damp)\b/i, weight: 0.25 },
  ],
  FIRE: [
    { pattern: /\bfire\b/i, weight: 0.55 },
    { pattern: /\bsmoke\b/i, weight: 0.4 },
    { pattern: /\bburn(?:ed|t|ing)?\b/i, weight: 0.4 },
    { pattern: /\bflame(?:s)?\b/i, weight: 0.45 },
    { pattern: /\bblaze\b/i, weight: 0.5 },
    { pattern: /\b(?:scorch(?:ed)?|charred|ignit(?:ed|ion))\b/i, weight: 0.35 },
  ],
  THEFT: [
    { pattern: /\bstolen\b/i, weight: 0.6 },
    { pattern: /\btheft\b/i, weight: 0.65 },
    { pattern: /\bburglar(?:y|ised|ized|s)?\b|\bburgled\b/i, weight: 0.6 },
    { pattern: /\b(?:break[\s-]*in|broken\s+into|forced\s+entry)\b/i, weight: 0.55 },
    { pattern: /\bintruder\b|\bthief\b|\bthieves\b/i, weight: 0.55 },
    { pattern: /\btaken\s+from\b/i, weight: 0.5 },
    { pattern: /\b(?:taken|missing\s+from)\b/i, weight: 0.3 },
    { pattern: /\b(?:bicycle|bike|jewellery|jewelry|laptop|tools)\b/i, weight: 0.25 },
    { pattern: /\b(?:locked\s+shed|shed|garage)\b/i, weight: 0.2 },
  ],
  STORM: [
    { pattern: /\bstorm(?:s)?\b/i, weight: 0.6 },
    { pattern: /\b(?:gale(?:s)?|high\s+winds?|strong\s+winds?|\bwind\b|\bwinds\b)\b/i, weight: 0.45 },
    { pattern: /\bhail(?:storm)?\b/i, weight: 0.5 },
    { pattern: /\b(?:tree\s+fell|fallen\s+tree|branch\s+fell)\b/i, weight: 0.45 },
    { pattern: /\b(?:roof\s+tiles?|tiles?\s+blown|fence\s+blown)\b/i, weight: 0.45 },
    { pattern: /\blightning\b/i, weight: 0.4 },
  ],
  ACCIDENTAL_DAMAGE: [
    { pattern: /\baccidental(?:ly)?\b|\baccident\b/i, weight: 0.5 },
    { pattern: /\bdropped\b/i, weight: 0.45 },
    { pattern: /\b(?:knocked\s+over|spilled|spilt)\b/i, weight: 0.4 },
    { pattern: /\b(?:cracked|shattered|smashed)\b/i, weight: 0.3 },
    { pattern: /\b(?:ceramic\s+hob|hob|television|\btv\b|carpet)\b/i, weight: 0.2 },
  ],
};

function inferTypeOfLossFromText(text: string): ExtractedFieldResult<TypeOfLoss> {
  const scores: Array<{ type: Exclude<TypeOfLoss, 'OTHER'>; score: number }> = [];

  for (const [lossType, rules] of Object.entries(LOSS_KEYWORDS) as Array<
    [Exclude<TypeOfLoss, 'OTHER'>, KeywordRule[]]
  >) {
    let score = 0;
    for (const rule of rules) {
      if (rule.pattern.test(text)) {
        score += rule.weight;
      }
    }
    scores.push({ type: lossType, score });
  }

  scores.sort((a, b) => b.score - a.score);
  const top = scores[0]!;
  const second = scores[1]!;

  if (top.score >= 0.35) {
    let confidence: number;
    if (top.score >= 0.8) {
      confidence = 0.8;
    } else if (top.score >= 0.55) {
      confidence = 0.72;
    } else {
      confidence = 0.6;
    }

    // Reduce confidence slightly if another peril scored nearly as high
    if (second.score > 0 && top.score - second.score < 0.15) {
      confidence = Math.max(0.55, Number((confidence - 0.1).toFixed(2)));
    }

    return {
      value: top.type,
      confidence,
      source: 'INFERRED',
    };
  }

  return {
    value: 'OTHER',
    confidence: 0.3,
    source: 'FALLBACK',
  };
}

/**
 * Pure deterministic claim field extractor & confidence scorer (E8).
 */
export function extractClaimFieldsFromLines(
  lines: string[],
  pageCount: number,
): ExtractedFieldsJson {
  const cleanedLines = lines.map(normalizeLineText).filter((l) => l.length > 0);
  const fullText = cleanedLines.join('\n');

  if (cleanedLines.length === 0) {
    return {
      policyNumber: { value: null, confidence: 0, source: 'MISSING' },
      policyholderName: { value: null, confidence: 0, source: 'MISSING' },
      dateOfIncident: { value: null, confidence: 0, source: 'MISSING' },
      typeOfLoss: { value: null, confidence: 0, source: 'MISSING' },
      amountClaimed: { value: null, confidence: 0, source: 'MISSING' },
      description: { value: null, confidence: 0, source: 'MISSING' },
      warnings: ['NO_EMBEDDED_TEXT'],
      meta: {
        pageCount,
        extractorVersion: PDF_EXTRACTOR_VERSION,
      },
    };
  }

  // 1. Policy Number
  let policyNumber: ExtractedFieldResult<string> = {
    value: null,
    confidence: 0,
    source: 'MISSING',
  };
  for (const line of cleanedLines) {
    const labelMatch = POLICY_NUMBER_LABEL_RE.exec(line);
    if (labelMatch) {
      const rest = labelMatch[1]!.trim();
      const strict = POLICY_CODE_STRICT_RE.exec(rest);
      if (strict) {
        policyNumber = { value: strict[1]!.toUpperCase(), confidence: 0.95, source: 'LABELLED' };
        break;
      }
      const generic = POLICY_CODE_GENERIC_RE.exec(rest);
      if (generic) {
        policyNumber = { value: generic[1]!.toUpperCase(), confidence: 0.85, source: 'LABELLED' };
        break;
      }
    }
  }
  if (!policyNumber.value) {
    const unlabelled = POLICY_CODE_STRICT_RE.exec(fullText);
    if (unlabelled) {
      policyNumber = { value: unlabelled[1]!.toUpperCase(), confidence: 0.75, source: 'UNLABELLED' };
    }
  }

  // 2. Policyholder Name
  let policyholderName: ExtractedFieldResult<string> = {
    value: null,
    confidence: 0,
    source: 'MISSING',
  };
  for (const line of cleanedLines) {
    const labelMatch = POLICYHOLDER_LABEL_RE.exec(line);
    if (labelMatch) {
      const candidate = labelMatch[1]!.trim().replace(/[.,;]+$/, '').slice(0, 200);
      if (candidate.length > 0) {
        const wordTokens = candidate
          .split(/\s+/)
          .filter((token) => /^[A-Za-z][A-Za-z'-]*$/.test(token));
        policyholderName = {
          value: candidate,
          confidence: wordTokens.length >= 2 ? 0.9 : 0.65,
          source: 'LABELLED',
        };
        break;
      }
    }
  }

  // 3. Date of Incident
  let dateOfIncident: ExtractedFieldResult<string> = {
    value: null,
    confidence: 0,
    source: 'MISSING',
  };
  for (const line of cleanedLines) {
    const labelMatch = INCIDENT_DATE_LABEL_RE.exec(line);
    if (labelMatch) {
      const parsed = parseFlexibleDate(labelMatch[1]!);
      if (parsed) {
        dateOfIncident = { value: parsed, confidence: 0.95, source: 'LABELLED' };
        break;
      }
    }
  }
  if (!dateOfIncident.value) {
    for (const line of cleanedLines) {
      const parsed = parseFlexibleDate(line);
      if (parsed) {
        dateOfIncident = { value: parsed, confidence: 0.65, source: 'UNLABELLED' };
        break;
      }
    }
  }

  // 4. Amount Claimed
  let amountClaimed: ExtractedFieldResult<string> = {
    value: null,
    confidence: 0,
    source: 'MISSING',
  };
  for (const line of cleanedLines) {
    const labelMatch = AMOUNT_CLAIMED_LABEL_RE.exec(line);
    if (labelMatch) {
      const parsed = parseMoneyFromFragment(labelMatch[1]!);
      if (parsed) {
        amountClaimed = {
          value: parsed.value,
          confidence: parsed.hasCurrency ? 0.95 : 0.85,
          source: 'LABELLED',
        };
        break;
      }
    }
  }
  if (!amountClaimed.value) {
    const unlabelledMoney =
      /(?:£|\$|€|\bGBP\b|\bUSD\b|\bEUR\b)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/i.exec(
        fullText,
      );
    if (unlabelledMoney) {
      const parsed = parseMoneyFromFragment(unlabelledMoney[0]);
      if (parsed) {
        amountClaimed = {
          value: parsed.value,
          confidence: 0.55,
          source: 'UNLABELLED',
        };
      }
    }
  }

  // 5. Description (multi-line until next recognized field label or EOF)
  let description: ExtractedFieldResult<string> = {
    value: null,
    confidence: 0,
    source: 'MISSING',
  };
  for (let i = 0; i < cleanedLines.length; i++) {
    const line = cleanedLines[i]!;
    const labelMatch = DESCRIPTION_LABEL_RE.exec(line);
    if (labelMatch) {
      const parts: string[] = [];
      const inlineRest = labelMatch[1]!.trim();
      if (inlineRest.length > 0) {
        parts.push(inlineRest);
      }
      for (let j = i + 1; j < cleanedLines.length; j++) {
        const nextLine = cleanedLines[j]!;
        if (isKnownFieldLabel(nextLine)) {
          break;
        }
        parts.push(nextLine);
      }
      const joined = parts.join(' ').trim();
      if (joined.length > 0) {
        description = {
          value: joined.slice(0, 10000),
          confidence: joined.length >= 10 ? 0.9 : 0.7,
          source: 'LABELLED',
        };
      }
      break;
    }
  }

  // Fallback description: remaining unlabelled narrative lines
  if (!description.value) {
    const fallbackLines = cleanedLines.filter(
      (line) => !isKnownFieldLabel(line) && !DOCUMENT_HEADER_RE.test(line),
    );
    const joined = fallbackLines.join(' ').trim();
    if (joined.length >= 10) {
      description = {
        value: joined.slice(0, 10000),
        confidence: 0.5,
        source: 'FALLBACK',
      };
    }
  }

  // 6. Type of Loss (explicit label first, else keyword inference from description/full text)
  let typeOfLoss: ExtractedFieldResult<TypeOfLoss> = {
    value: null,
    confidence: 0,
    source: 'MISSING',
  };
  for (const line of cleanedLines) {
    const labelMatch = TYPE_OF_LOSS_LABEL_RE.exec(line);
    if (labelMatch) {
      const mapped = mapExplicitTypeOfLoss(labelMatch[1]!);
      if (mapped) {
        typeOfLoss = { value: mapped, confidence: 0.95, source: 'LABELLED' };
        break;
      }
    }
  }
  if (!typeOfLoss.value) {
    const inferenceSource = description.value ?? fullText;
    typeOfLoss = inferTypeOfLossFromText(inferenceSource);
  }

  return {
    policyNumber,
    policyholderName,
    dateOfIncident,
    typeOfLoss,
    amountClaimed,
    description,
    warnings: [],
    meta: {
      pageCount,
      extractorVersion: PDF_EXTRACTOR_VERSION,
    },
  };
}

export async function extractClaimFromPdfBuffer(buffer: Buffer): Promise<PdfExtractionOutput> {
  const decoded = await extractPdfTextLines(buffer);
  const fields = extractClaimFieldsFromLines(decoded.lines, decoded.pageCount);
  return {
    rawText: decoded.rawText,
    fields,
  };
}
