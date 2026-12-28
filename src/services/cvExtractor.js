import crypto from 'node:crypto';
import mammoth from 'mammoth';
import { extractText } from 'unpdf';
import { z } from 'zod';
import { logger } from '../config/logger.js';

export const PDF_MIME_TYPE = 'application/pdf';
export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const MAX_CV_BYTES = 10 * 1024 * 1024;
const MAX_CV_TEXT_CHARS = 24_000;
const GEMINI_TIMEOUT_MS = 18_000;
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const BACKUP_GEMINI_MODELS = ['gemini-3.1-flash-lite'];
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_RETRY_DELAY_MS = 1200;

const KNOWN_MODULES = [
  'ITOM Visibility',
  'ITOM Health',
  'Service Mapping',
  'Event Management',
  'Flow Designer',
  'IntegrationHub',
  'Integration Hub',
  'Virtual Agent',
  'Performance Analytics',
  'App Engine',
  'Now Assist',
  'Discovery',
  'SecOps',
  'AIOps',
  'ITOM',
  'ITSM',
  'ITAM',
  'ITBM',
  'CMDB',
  'CSDM',
  'HRSD',
  'SPM',
  'IRM',
  'GRC',
  'SAM',
  'HAM',
  'CSM',
  'FSM',
  'SLM',
  'UEM',
  'Neurons',
  'ISM',
];

const CERT_PATTERNS = [
  { label: 'CSA', pattern: /\b(?:CSA|Certified System Administrator)\b/i },
  { label: 'CAD', pattern: /\b(?:CAD|Certified Application Developer)\b/i },
  { label: 'CIS-ITSM', pattern: /\bCIS[\s-]+ITSM\b/i },
  { label: 'CIS-ITOM', pattern: /\bCIS[\s-]+ITOM\b/i },
  { label: 'CIS-SAM', pattern: /\bCIS[\s-]+SAM\b/i },
  { label: 'CIS-HAM', pattern: /\bCIS[\s-]+HAM\b/i },
  { label: 'CIS-HR', pattern: /\bCIS[\s-]+HR(?:SD)?\b/i },
  { label: 'CIS-CSM', pattern: /\bCIS[\s-]+CSM\b/i },
  { label: 'CIS-FSM', pattern: /\bCIS[\s-]+FSM\b/i },
  { label: 'CIS-SPM', pattern: /\bCIS[\s-]+SPM\b/i },
  { label: 'CIS-Discovery', pattern: /\bCIS[\s-]+Discovery\b/i },
  { label: 'CIS-SM', pattern: /\bCIS[\s-]+SM\b/i },
  { label: 'CIS-EM', pattern: /\bCIS[\s-]+EM\b/i },
  { label: 'CIS-SIR', pattern: /\bCIS[\s-]+SIR\b/i },
  { label: 'CIS-VR', pattern: /\bCIS[\s-]+VR\b/i },
  { label: 'CIS-RC', pattern: /\bCIS[\s-]+RC\b/i },
  { label: 'CIS-IRM', pattern: /\bCIS[\s-]+IRM\b/i },
  { label: 'CIS-PA', pattern: /\bCIS[\s-]+PA\b/i },
  { label: 'CIS-CPG', pattern: /\bCIS[\s-]+CPG\b/i },
  { label: 'CMDB / CSDM Fundamentals', pattern: /\b(?:CSDM|CMDB)\s+Fundamentals\b/i },
  { label: 'Discovery Fundamentals', pattern: /\bDiscovery\s+Fundamentals\b/i },
  { label: 'ITIL v4', pattern: /\bITIL\s*(?:v?4)\b/i },
  { label: 'ITIL v3', pattern: /\bITIL\s*(?:v?3)\b/i },
  { label: 'ITIL', pattern: /\bITIL\b/i },
];

const ROLE_KEYWORDS = [
  'Architect',
  'Lead',
  'Developer',
  'Consultant',
  'Administrator',
  'Engineer',
  'Analyst',
  'Specialist',
];

const extractedCandidateSchema = z.object({
  name: z.string().trim().max(120).default(''),
  platform: z.string().trim().max(60).default('ServiceNow'),
  title: z.string().trim().max(120).default(''),
  roleLabel: z.string().trim().max(120).default(''),
  roleTags: z.array(z.string().trim().max(60)).max(10).default([]),
  modules: z.array(z.string().trim().max(80)).max(15).default([]),
  itExperience: z.string().trim().max(60).default(''),
  serviceNowExperience: z.string().trim().max(60).default(''),
  experienceYearsMin: z.coerce.number().min(0).max(60).default(0),
  availability: z.string().trim().max(60).default(''),
  location: z.string().trim().max(100).default(''),
  workShift: z.string().trim().max(100).default(''),
  salaryRange: z.string().trim().max(100).default(''),
  certifications: z.array(z.string().trim().max(100)).max(20).default([]),
  keyProject: z
    .object({
      clientLocation: z.string().trim().max(100).default(''),
      industry: z.string().trim().max(100).default(''),
      products: z.array(z.string().trim().max(80)).max(10).default([]),
      implementations: z.string().trim().max(700).default(''),
      domainExpertise: z.string().trim().max(400).default(''),
    })
    .default({}),
  businessOutcomes: z
    .array(
      z.object({
        module: z.string().trim().max(80).default(''),
        description: z.string().trim().max(500).default(''),
      }),
    )
    .max(4)
    .default([]),
  summary: z.string().trim().max(1000).default(''),
});

export function isPdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

export function isDocxBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 30) return false;
  // ZIP magic signature: PK\x03\x04
  const isZip =
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04;
  if (!isZip) return false;
  // Confirm OOXML Word entry exists so arbitrary ZIP/XLSX/PPTX files are rejected.
  return buffer.includes(Buffer.from('word/document.xml', 'ascii'));
}

export function detectCvFileType(buffer, originalName = '') {
  if (isPdfBuffer(buffer)) {
    return { kind: 'pdf', mimeType: PDF_MIME_TYPE };
  }
  if (isDocxBuffer(buffer)) {
    return { kind: 'docx', mimeType: DOCX_MIME_TYPE };
  }
  const lowerName = String(originalName || '').toLowerCase();
  if (lowerName.endsWith('.doc')) {
    return { kind: 'unsupported_doc', mimeType: 'application/msword' };
  }
  return null;
}

export function sanitizeCvFilename(rawName, fallbackId = 'cv', kind = 'pdf') {
  const ext = kind === 'docx' ? '.docx' : '.pdf';
  const base = String(rawName || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.+/g, '.')
    .slice(0, 120);
  if (base && (base.toLowerCase().endsWith('.pdf') || base.toLowerCase().endsWith('.docx'))) {
    const stem = base.replace(/\.(pdf|docx)$/i, '');
    return `${stem || 'cv'}${ext}`;
  }
  return `${String(fallbackId).replace(/[^A-Za-z0-9_-]/g, '') || 'cv'}-CV${ext}`;
}

export function computeFileHash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function stripPiiContacts(text) {
  return String(text || '')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email removed]')
    .replace(/(?:\+?\d[\d\s\-()]{8,}\d)/g, '[phone removed]')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function extractTextFromCvBuffer(buffer, kind) {
  if (kind === 'pdf') {
    const result = await extractText(new Uint8Array(buffer), { mergePages: true });
    const raw = Array.isArray(result?.text) ? result.text.join('\n') : String(result?.text || '');
    return raw.replace(/\u0000/g, '').trim().slice(0, MAX_CV_TEXT_CHARS);
  }
  if (kind === 'docx') {
    const result = await mammoth.extractRawText({ buffer });
    return String(result?.value || '').replace(/\u0000/g, '').trim().slice(0, MAX_CV_TEXT_CHARS);
  }
  throw new Error(`Unsupported CV file type: ${kind}`);
}

function inferNameFromFilename(filename) {
  const base = String(filename || '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.(pdf|docx|doc)$/i, '')
    .replace(/\b(?:original|resume|cv|updated|latest|final|profile|copy|v\d+)\b/gi, ' ')
    .replace(/[_.-]+/g, ' ')
    .replace(/\b\d+\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base || base.length < 2) return '';
  return base
    .split(' ')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
    .slice(0, 80);
}

function inferNameFromLines(lines, filename) {
  const skipRe =
    /\b(?:resume|curriculum|vitae|profile|summary|objective|experience|education|skills|email|phone|mobile|linkedin|github|portfolio|servicenow|ivanti|developer|architect|consultant|specialist|engineer|location|address|page)\b|@|\d{4,}/i;
  for (const rawLine of lines.slice(0, 10)) {
    const line = rawLine.replace(/[|•·,:;]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!line || line.length < 3 || line.length > 48) continue;
    if (skipRe.test(line)) continue;
    const words = line.split(' ');
    if (words.length < 1 || words.length > 4) continue;
    if (words.every((w) => /^[A-Za-z][A-Za-z'.-]*$/.test(w))) {
      return words
        .map((w) => (w === w.toUpperCase() ? w.charAt(0) + w.slice(1).toLowerCase() : w))
        .join(' ');
    }
  }
  return inferNameFromFilename(filename);
}

function extractModulesFromText(text) {
  const found = [];
  const seen = new Set();
  const ordered = [...KNOWN_MODULES].sort((a, b) => b.length - a.length);
  let remaining = String(text || '');
  for (const mod of ordered) {
    const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    if (regex.test(remaining)) {
      const canonical = mod === 'Integration Hub' ? 'IntegrationHub' : mod;
      const key = canonical.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        found.push(canonical);
      }
      remaining = remaining.replace(new RegExp(`\\b${escaped}\\b`, 'ig'), ' ');
    }
  }
  return found.slice(0, 8);
}

function extractCertificationsFromText(text) {
  const found = [];
  const seen = new Set();
  for (const { label, pattern } of CERT_PATTERNS) {
    if (!pattern.test(text)) continue;
    if (label === 'ITIL' && (seen.has('ITIL v4') || seen.has('ITIL v3'))) continue;
    if (!seen.has(label)) {
      seen.add(label);
      found.push(label);
    }
  }
  return found;
}

function extractExperienceYears(text) {
  const raw = String(text || '');
  const candidates = [];
  const patterns = [
    /(?:total|overall|it|professional)\s+(?:experience|exp)\s*[:=-]?\s*(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)/gi,
    /\b(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:total\s+|overall\s+|it\s+|hands[\s-]on\s+|relevant\s+|servicenow\s+|ivanti\s+)?(?:experience|exp)\b/gi,
    /(?:servicenow|ivanti)\s+(?:experience|exp)\s*[:=-]?\s*(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)/gi,
  ];
  for (const pat of patterns) {
    for (const m of raw.matchAll(pat)) {
      const val = Math.floor(Number(m[1]));
      if (Number.isFinite(val) && val >= 0 && val <= 45) {
        candidates.push(val);
      }
    }
  }
  if (candidates.length === 0) {
    for (const m of raw.matchAll(/\b(\d{1,2})\s*\+\s*(?:years?|yrs?)\b/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 0 && val <= 45) {
        candidates.push(val);
      }
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

function extractLabeledValue(lines, labelRe, maxLen = 90) {
  for (const line of lines) {
    const m = line.match(labelRe);
    if (m && m[1]) {
      const val = stripPiiContacts(m[1]).replace(/^[:\s-]+/, '').trim();
      if (val && val.length >= 2) {
        return val.slice(0, maxLen);
      }
    }
  }
  return '';
}

function extractSummarySnippet(lines, modules, expMin, platform) {
  const headingRe = /^(?:professional\s+summary|career\s+summary|summary|profile|about\s+me|overview)\s*:?$/i;
  const stopRe = /^(?:skills|technical\s+skills|certifications|experience|work\s+experience|employment|education|projects)\s*:?$/i;
  for (let i = 0; i < lines.length; i += 1) {
    if (!headingRe.test(lines[i])) continue;
    const collected = [];
    for (let j = i + 1; j < Math.min(lines.length, i + 7); j += 1) {
      if (stopRe.test(lines[j])) break;
      const cleaned = stripPiiContacts(lines[j].replace(/^[•·\-–—*]+\s*/, ''));
      if (cleaned.length >= 12) collected.push(cleaned);
      if (collected.join(' ').length > 360) break;
    }
    if (collected.length > 0) {
      return collected.join(' ').slice(0, 420);
    }
  }
  if (modules.length > 0) {
    return `${platform} specialist (${expMin > 0 ? `${expMin}+ yrs` : 'experience noted in CV'}) with hands-on work in ${modules.slice(0, 4).join(', ')}.`;
  }
  return '';
}

/**
 * Zero-API-key deterministic heuristic parser used when GEMINI_API_KEY is absent
 * (or as fallback if the LLM request fails/times out).
 */
export function parseResumeTextHeuristic(text, filename = '') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const fullText = lines.join('\n');

  const name = inferNameFromLines(lines, filename);
  const hasServiceNow = /\bservice\s*now\b/i.test(fullText);
  const hasIvanti = /\bivant[iy]\b/i.test(fullText);
  const platform = hasIvanti && !hasServiceNow ? 'Ivanti' : 'ServiceNow';

  const modules = extractModulesFromText(fullText);
  const certifications = extractCertificationsFromText(fullText);
  const experienceYearsMin = extractExperienceYears(fullText);
  const expLabel = experienceYearsMin > 0 ? `${experienceYearsMin}+ Years` : '';

  const topChunk = lines.slice(0, 25).join(' ');
  const matchedRole =
    ROLE_KEYWORDS.find((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(topChunk)) ||
    ROLE_KEYWORDS.find((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(fullText)) ||
    'Specialist';

  const title = modules.length > 0 ? modules.slice(0, 2).join('/') : `${platform} ${matchedRole}`;
  const roleLabel = `${platform} ${matchedRole}`;
  const roleTags = [...new Set([matchedRole.toLowerCase(), 'implementation'])];

  const location = extractLabeledValue(
    lines,
    /(?:current\s+location|location|city|based\s+in)\s*[:=-]\s*(.{2,60})/i,
    80,
  );
  const availability =
    extractLabeledValue(
      lines,
      /(?:availability|notice\s+period)\s*[:=-]\s*(.{2,40})/i,
      50,
    ) || 'Immediate';
  const workShift = extractLabeledValue(
    lines,
    /(?:work\s+shift|shift|time\s*zone)\s*[:=-]\s*(.{2,60})/i,
    80,
  );
  const salaryRange = extractLabeledValue(
    lines,
    /(?:expected\s+ctc|salary\s*(?:range|expectation)?|rate)\s*[:=-]\s*(.{2,50})/i,
    80,
  );

  const summary = extractSummarySnippet(lines, modules, experienceYearsMin, platform);

  const parsed = extractedCandidateSchema.parse({
    name,
    platform,
    title,
    roleLabel,
    roleTags,
    modules,
    itExperience: expLabel,
    serviceNowExperience: expLabel,
    experienceYearsMin,
    availability,
    location,
    workShift,
    salaryRange,
    certifications,
    keyProject: {},
    businessOutcomes: [],
    summary,
  });

  const warnings = [
    'Parsed with offline heuristic mode — add GEMINI_API_KEY in .env for higher AI extraction accuracy.',
  ];
  if (!parsed.name) warnings.push('Name could not be detected cleanly; please verify.');
  if (parsed.modules.length === 0) warnings.push('No standard modules detected; please add at least 1 module.');
  if (parsed.experienceYearsMin === 0) warnings.push('Experience years not detected; please verify.');

  return { data: parsed, warnings };
}

function buildGeminiPrompt(text, filename) {
  return `Extract structured employee/candidate profile details from the resume text below.
Return ONLY valid JSON matching this exact object schema (use empty string "" or [] when missing; NEVER invent facts):
{
  "name": "Full Name",
  "platform": "ServiceNow or Ivanti (default ServiceNow unless primarily Ivanti)",
  "title": "Short specialty headline e.g. ITSM/Now Assist or IRM/ITSM",
  "roleLabel": "e.g. ServiceNow Developer or ServiceNow IRM Specialist",
  "roleTags": ["lowercase tags like specialist, developer, architect, implementation"],
  "modules": ["Core modules e.g. ITSM, ITOM, ITAM, CMDB, CSDM, IRM, GRC, HRSD, CSM, Now Assist, Discovery"],
  "itExperience": "e.g. 5+ Years",
  "serviceNowExperience": "e.g. 5+ Years",
  "experienceYearsMin": 5,
  "availability": "e.g. Immediate or 15 Days or empty if absent",
  "location": "City/Remote e.g. Hyderabad or Remote (IND)",
  "workShift": "e.g. IST / European Business Hours or empty if absent",
  "salaryRange": "Only if explicitly written in CV, else empty",
  "certifications": ["Official certs e.g. CSA, CAD, CIS-ITSM, ITIL v4"],
  "keyProject": {
    "clientLocation": "Region/country or empty",
    "industry": "e.g. Healthcare, Banking, Retail or empty",
    "products": ["Platform/modules used in main project"],
    "implementations": "Concise 2-3 sentence summary of key implementation (no phone/email)",
    "domainExpertise": "Short domain highlight or empty"
  },
  "businessOutcomes": [
    { "module": "Module name", "description": "Concise 1-2 sentence outcome (no phone/email)" }
  ],
  "summary": "Concise 2-3 line executive profile brief (STRICTLY NO phone numbers, emails, street address, or salary)"
}

Filename: ${String(filename || 'resume').slice(0, 120)}
Resume text:
${text}`;
}

function stripJsonFences(raw) {
  const trimmed = String(raw || '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function isRetryableGeminiError(err) {
  if (!err) return false;
  if (RETRYABLE_HTTP_STATUSES.has(err.status)) return true;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (err.name === 'TypeError') return true; // network/DNS fetch failure
  return false;
}

function waitMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestGeminiJson({ text, filename, apiKey, model, fetchImpl }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: buildGeminiPrompt(text, filename) }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    const errPayload = await res.json().catch(() => null);
    const reason = String(errPayload?.error?.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const err = new Error(
      reason ? `Gemini API HTTP ${res.status}: ${reason}` : `Gemini API returned HTTP ${res.status}`,
    );
    err.status = res.status;
    throw err;
  }

  const payload = await res.json();
  const rawContent = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawContent) {
    const err = new Error('Gemini API returned empty content.');
    err.status = 502;
    throw err;
  }

  return JSON.parse(stripJsonFences(rawContent));
}

export async function parseResumeWithGemini({
  text,
  filename,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  backupModels = BACKUP_GEMINI_MODELS,
  fetchImpl = fetch,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
}) {
  const modelChain = [...new Set([model, ...backupModels].map((m) => String(m || '').trim()).filter(Boolean))];
  let parsedJson = null;
  let modelUsed = modelChain[0];
  let lastErr = null;

  for (let i = 0; i < modelChain.length; i += 1) {
    const currentModel = modelChain[i];
    const maxAttempts = i === 0 ? 2 : 1; // 1 retry on primary + 1 attempt on each backup model

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        parsedJson = await requestGeminiJson({
          text,
          filename,
          apiKey,
          model: currentModel,
          fetchImpl,
        });
        modelUsed = currentModel;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        // Auth/request errors (400/401/403) fail fast — retrying or switching models won't fix a bad key/payload.
        const canMoveOn = isRetryableGeminiError(err) || err?.status === 404;
        if (!canMoveOn) {
          throw err;
        }
        // On 404 (deprecated/unavailable model), skip retrying the same model and jump straight to backup.
        if (err?.status === 404) {
          logger.warn({ model: currentModel, err: err.message }, 'Gemini model unavailable; trying backup model');
          break;
        }
        if (attempt < maxAttempts) {
          logger.warn(
            { model: currentModel, attempt, err: err.message },
            'Gemini transient error; retrying shortly',
          );
          await waitMs(retryDelayMs);
        } else if (i < modelChain.length - 1) {
          logger.warn(
            { model: currentModel, nextModel: modelChain[i + 1], err: err.message },
            'Gemini model failed after retry; trying backup model',
          );
        }
      }
    }

    if (parsedJson !== null) break;
  }

  if (parsedJson === null) {
    throw lastErr || new Error('Gemini API request failed.');
  }

  const data = extractedCandidateSchema.parse(parsedJson);

  // Sanitize accidental PII leaks out of public summary/outcome text.
  data.summary = stripPiiContacts(data.summary);
  if (data.keyProject) {
    data.keyProject.implementations = stripPiiContacts(data.keyProject.implementations);
    data.keyProject.domainExpertise = stripPiiContacts(data.keyProject.domainExpertise);
  }
  data.businessOutcomes = (data.businessOutcomes || [])
    .filter((b) => b.description)
    .map((b) => ({ module: b.module, description: stripPiiContacts(b.description) }))
    .slice(0, 3);

  if (!data.availability) {
    data.availability = 'Immediate';
  }

  const warnings = [];
  if (!data.name) warnings.push('Name missing — please fill before saving.');
  if (data.modules.length === 0) warnings.push('Modules missing — at least 1 required.');
  if (!data.workShift) warnings.push('Work shift not specified in CV.');

  return { data, warnings, modelUsed };
}

/**
 * Full CV extraction pipeline: validate -> hash -> extract text -> AI/heuristic parse.
 * Never logs raw CV text or secrets.
 */
export async function extractCandidateFromCv({
  buffer,
  filename = '',
  apiKey = '',
  model = 'gemini-3.5-flash-lite',
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('CV file is empty.');
  }
  if (buffer.length > MAX_CV_BYTES) {
    throw new Error('CV file exceeds the 10 MB limit.');
  }

  const detected = detectCvFileType(buffer, filename);
  if (!detected) {
    throw new Error('Invalid CV file. Upload a valid PDF or DOCX resume.');
  }
  if (detected.kind === 'unsupported_doc') {
    throw new Error('Legacy .doc format is not supported. Please upload .docx or .pdf.');
  }

  const cvFileHash = computeFileHash(buffer);
  const sanitizedFilename = sanitizeCvFilename(filename, 'cv', detected.kind);

  let text = '';
  try {
    text = await extractTextFromCvBuffer(buffer, detected.kind);
  } catch (err) {
    logger.warn({ err: err.message, kind: detected.kind }, 'Failed to extract text from CV');
    throw new Error(`Could not read ${detected.kind.toUpperCase()} file (it may be encrypted or corrupted).`);
  }

  if (text.length < 40) {
    throw new Error('CV appears to be scanned/image-only or empty (no readable text found).');
  }

  let extractionMode = 'heuristic';
  let result;

  if (apiKey) {
    try {
      result = await parseResumeWithGemini({ text, filename: sanitizedFilename, apiKey, model });
      extractionMode = 'gemini';
    } catch (err) {
      logger.warn({ err: err.message }, 'Gemini extraction failed; falling back to heuristic parser');
      result = parseResumeTextHeuristic(text, sanitizedFilename);
      result.warnings.unshift(`AI extraction failed (${err.message}); used offline fallback parser.`);
    }
  } else {
    result = parseResumeTextHeuristic(text, sanitizedFilename);
  }

  return {
    extracted: result.data,
    warnings: result.warnings,
    extractionMode,
    cvFileHash,
    kind: detected.kind,
    mimeType: detected.mimeType,
    sanitizedFilename,
  };
}
