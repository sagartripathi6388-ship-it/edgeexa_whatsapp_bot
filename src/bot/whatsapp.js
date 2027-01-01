import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getContentType,
  getInteractiveResponse,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { getDbStatus } from '../config/db.js';
import { logger, waLogger } from '../config/logger.js';
import { formatPhoneDisplay, normalizePhoneDigits } from '../config/phone.js';
import {
  getDmSettings,
  getGroupMenuMessage,
  getMarketMaskPolicy,
  getRepresentativeContact,
} from '../config/settings.js';
import { Candidate } from '../models/Candidate.js';
import { Client } from '../models/Client.js';
import { DmAccess } from '../models/DmAccess.js';
import { EmailOtp } from '../models/EmailOtp.js';
import { GroupConfig } from '../models/GroupConfig.js';
import { Lead } from '../models/Lead.js';
import { Session } from '../models/Session.js';
import { Settings } from '../models/Settings.js';
import { Spokesperson } from '../models/Spokesperson.js';
import { VerifiedEmail } from '../models/VerifiedEmail.js';
import { WhatsAppAuth } from '../models/WhatsAppAuth.js';
import { maskCandidateForMarket } from '../services/candidateMasker.js';
import { prepareWhatsAppImage } from '../services/imagePrep.js';
import { renderCandidateListPng, SNAPSHOT_PAGE_SIZE } from '../services/listImage.js';
import { renderCandidateSnapshotPng } from '../services/snapshotImage.js';
import { formatDuplicateMessage } from '../services/cvDedupe.js';
import { MAX_CV_BYTES } from '../services/cvExtractor.js';
import { ingestCvForNewCandidate } from '../services/cvIngest.js';
import {
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MINUTES,
  OTP_TTL_MS,
  evaluateOtpSendLimit,
  extractOtpCode,
  generateOtpCode,
  generateOtpSalt,
  hashOtp,
  verifyOtpHash,
} from '../services/emailOtp.js';
import { validateEmailForOtp } from '../services/emailValidator.js';
import {
  isMailerConfigured,
  sendCandidateProfileEmail,
  sendDmAccessRequestEmail,
  sendOtpEmail,
  sendRequirementEmail,
} from '../services/mailer.js';
import {
  EMPTY_DM_ACCESS_DRAFT,
  buildDmAccessMissingDetailsReply,
  buildDmAccessQueryPromptReply,
  buildDmGroupChoiceReply,
  buildDmQuerySubmittedReply,
  buildDmQueueReply,
  buildDmStatusLimitBlockedReply,
  buildEmailOtpPromptReply,
  evaluateDmStatusCheck,
  parseDmAccessRequestInput,
  pickDmGroupOption,
  resolveDmAccess,
  resolveDmNotifyRecipients,
} from './dmGate.js';
import {
  EXTRA_EMAILS_BUTTONS,
  MAX_DM_SESSION_EXTENSIONS,
  NAV_BUTTONS,
  buildExtraEmailsPromptBody,
  buildExtraEmailsPromptText,
  computeReplyDelayMs,
  computeSessionExpiresAt,
  handleBotMessage,
} from './flow.js';
import {
  INTAKE_STATES,
  buildIntakeCreatedText,
  buildIntakeLookupPromptText,
  buildIntakeMenuText,
  buildIntakeWrongFileText,
  handleIntakeMessage,
  isIntakeUploaderAllowed,
} from './intakeFlow.js';
import { useMongoAuthState } from './mongoAuthState.js';
import {
  extractCandidateIds,
  extractEmails,
  isGreetingOrReset,
  matchesDmWakeWord,
  matchesWakeWord,
  normalizeText,
  parseExtendCommand,
  parseRequirementInput,
  stripMentionIds,
} from './parser.js';

const MAX_SEEN_IDS = 1000;
const SEEN_TTL_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30000;
const EXPIRY_SWEEP_INTERVAL_MS = 10_000;
const STALE_EXPIRY_SKIP_MS = 10 * 60 * 1000;
const WARNING_LEAD_MS = 60_000;
const DELAY_GRACE_MS = 60_000;
const LATE_EXTEND_NOTICE_MS = 2 * 60_000;
const GROUP_CACHE_TTL_MS = 30_000;
const CHATTER_WARNING_COOLDOWN_MS = 10_000;
const MAX_SESSION_TRACKER_KEYS = 500;

const STRUCTURED_GROUP_STATES = new Set([
  'GROUP_MENU',
  'AWAITING_REQUIREMENT',
  'AWAITING_NO_MATCH_ACTION',
  'AWAITING_NEXT_ACTION',
  'AWAITING_SHORTLIST',
  'AWAITING_INTERVIEW_PROMPT',
  'AWAITING_INTERVIEW_TARGET',
  'AWAITING_INTERVIEW_SLOT',
  'AWAITING_CALENDAR_INVITE',
  'AWAITING_EMAIL_CONFIRM',
  'AWAITING_EMAIL',
  'AWAITING_EMAIL_OTP',
  'AWAITING_EXTRA_EMAILS',
]);

const SLOT_DATE_TIME_RE =
  /\b(?:am|pm|morning|afternoon|evening|night|noon|today|tomorrow|mon|monday|tue|tuesday|wed|wednesday|thu|thursday|fri|friday|sat|saturday|sun|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|ist|utc|gmt|est|pst|cst|mst|cet|next\s+week)\b|\d{1,2}:\d{2}|\d{1,2}[/-]\d{1,2}|\d{1,2}(?:st|nd|rd|th)\b/i;

function getStepHintForChatter(state) {
  switch (state) {
    case 'GROUP_MENU':
      return 'Reply 1 for List All Bench Profiles or 2 for List Specific Profiles.';
    case 'AWAITING_REQUIREMENT':
      return 'Share platform/module/experience (e.g. ServiceNow ITSM 5+ yrs), or end.';
    case 'AWAITING_NO_MATCH_ACTION':
      return 'Reply 1 to refine your search or 2 to send this requirement over email.';
    case 'AWAITING_NEXT_ACTION':
      return 'Reply with Profile ID(s) (e.g. 101), all, 2 to refine, back, or menu.';
    case 'AWAITING_SHORTLIST':
      return 'Reply with Profile ID(s) to shortlist (e.g. 102 or 102, 103), or all.';
    case 'AWAITING_INTERVIEW_PROMPT':
      return 'Reply 1 to Schedule Interview(s), 2 for Email CV Only, 3 for Profiles, or 4 to close.';
    case 'AWAITING_INTERVIEW_TARGET':
      return 'Reply 1 for All shortlist, or specific ID(s) like 101.';
    case 'AWAITING_INTERVIEW_SLOT':
      return 'Share at least 2 preferred interview slots (date & time).';
    case 'AWAITING_CALENDAR_INVITE':
      return 'Reply 1 for Yes or 2 for No regarding the calendar invite.';
    case 'AWAITING_EMAIL_CONFIRM':
      return 'Reply 1 to confirm your saved email, 2 to change it, or 3 to close.';
    case 'AWAITING_EMAIL':
      return 'Enter your email address (e.g. name@domain.com).';
    case 'AWAITING_EMAIL_OTP':
      return 'Reply with the 6-digit OTP sent to your email, resend, change email, or end.';
    case 'AWAITING_EXTRA_EMAILS':
      return 'Enter extra CC email(s) separated by commas, or reply no.';
    case 'AWAITING_SPECIFIC_INSTRUCTIONS':
      return 'Share any additional notes/instructions, or reply none to send now.';
    default:
      return 'Reply with the requested option to continue.';
  }
}

const EMPTY_REQUIREMENT = {
  raw: '',
  platform: '',
  modules: [],
  experienceMin: null,
  experienceMax: null,
  role: '',
};

export function unwrapMessageContent(message) {
  if (!message || typeof message !== 'object') return null;
  const type = getContentType(message);
  if (!type) return null;
  const content = message[type];
  if (
    type === 'ephemeralMessage' ||
    type === 'viewOnceMessage' ||
    type === 'viewOnceMessageV2' ||
    type === 'documentWithCaptionMessage'
  ) {
    return unwrapMessageContent(content?.message);
  }
  return { type, content };
}

function getMediaFileLength(raw) {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'bigint') return Number(raw);
  if (typeof raw === 'string') return Number(raw) || 0;
  if (raw && typeof raw.toNumber === 'function') return raw.toNumber();
  return 0;
}

export function extractAttachmentInfo(message) {
  const unwrapped = unwrapMessageContent(message);
  if (!unwrapped) return { kind: 'none' };
  const { type, content } = unwrapped;
  if (type === 'documentMessage') {
    const fileName = String(content?.fileName || content?.title || '').trim();
    const mimeType = String(content?.mimetype || '').toLowerCase();
    const lowerName = fileName.toLowerCase();
    const isPdfOrDocx =
      mimeType === 'application/pdf' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      lowerName.endsWith('.pdf') ||
      lowerName.endsWith('.docx');
    if (!isPdfOrDocx) {
      return {
        kind: 'unsupported',
        fileName,
        mimeType,
        fileLength: getMediaFileLength(content?.fileLength),
      };
    }
    return {
      kind: 'document',
      fileName: fileName || (mimeType.includes('wordprocessingml') ? 'resume.docx' : 'resume.pdf'),
      mimeType,
      fileLength: getMediaFileLength(content?.fileLength),
    };
  }
  if (
    type === 'imageMessage' ||
    type === 'videoMessage' ||
    type === 'audioMessage' ||
    type === 'stickerMessage'
  ) {
    return { kind: 'unsupported', fileName: '', mimeType: String(content?.mimetype || '') };
  }
  return { kind: 'none' };
}

export function extractIncomingText(message) {
  const interactive = getInteractiveResponse(message);
  if (interactive) {
    if (interactive.type === 'template' || interactive.type === 'buttons') {
      return String(interactive.id || interactive.text || '');
    }
    if (interactive.type === 'list') {
      return String(interactive.id || interactive.title || '');
    }
    if (interactive.type === 'native_flow') {
      return String(interactive.id || interactive.text || '');
    }
  }
  const unwrapped = unwrapMessageContent(message);
  if (!unwrapped) return '';
  const { type, content } = unwrapped;
  if (type === 'conversation') return String(content || '');
  if (type === 'extendedTextMessage') return String(content?.text || '');
  if (type === 'imageMessage' || type === 'videoMessage' || type === 'documentMessage') {
    return String(content?.caption || '');
  }
  if (type === 'buttonsResponseMessage') {
    return String(content?.selectedDisplayText || content?.selectedButtonId || '');
  }
  if (type === 'listResponseMessage') {
    return String(content?.title || content?.singleSelectReply?.selectedRowId || '');
  }
  return '';
}

function extractMentionedJids(message) {
  const unwrapped = unwrapMessageContent(message);
  if (!unwrapped || !unwrapped.content || typeof unwrapped.content !== 'object') {
    return [];
  }
  const mentioned = unwrapped.content?.contextInfo?.mentionedJid;
  return Array.isArray(mentioned) ? mentioned : [];
}

export function extractQuotedParticipant(message) {
  const unwrapped = unwrapMessageContent(message);
  if (!unwrapped || !unwrapped.content || typeof unwrapped.content !== 'object') {
    return '';
  }
  const participant = unwrapped.content?.contextInfo?.participant;
  return typeof participant === 'string' ? participant.trim() : '';
}

export function extractQuotedStanzaId(message) {
  const unwrapped = unwrapMessageContent(message);
  if (!unwrapped || !unwrapped.content || typeof unwrapped.content !== 'object') {
    return '';
  }
  const stanzaId = unwrapped.content?.contextInfo?.stanzaId;
  return typeof stanzaId === 'string' ? stanzaId.trim() : '';
}

export function isCrossReplyToOtherMember({
  quotedParticipant,
  quotedStanzaId = '',
  sentBotMessageIds = null,
  senderJid,
  botBareIds = [],
  botPhoneDigits = '',
}) {
  if (quotedStanzaId && sentBotMessageIds && typeof sentBotMessageIds.has === 'function') {
    if (sentBotMessageIds.has(quotedStanzaId)) return false;
  }
  if (!quotedParticipant) return false;
  const quotedBare = normalizeBareId(quotedParticipant);
  if (!quotedBare) return false;
  const senderBare = normalizeBareId(senderJid);
  if (senderBare && quotedBare === senderBare) return false;
  const botSet = new Set(botBareIds.map((id) => normalizeBareId(id)).filter(Boolean));
  if (botSet.has(quotedBare)) return false;
  const cleanBotDigits = normalizePhoneDigits(botPhoneDigits);
  const quotedDigits = normalizePhoneDigits(quotedBare.split('@')[0]);
  if (cleanBotDigits && quotedDigits && quotedBare.endsWith('@s.whatsapp.net')) {
    if (
      quotedDigits === cleanBotDigits ||
      quotedDigits.endsWith(cleanBotDigits) ||
      cleanBotDigits.endsWith(quotedDigits)
    ) {
      return false;
    }
  }
  return true;
}

export function hasOtherMemberMention({ mentionedJids = [], botBareIds = [] }) {
  if (!Array.isArray(mentionedJids) || mentionedJids.length === 0) return false;
  const botSet = new Set(botBareIds.map((id) => normalizeBareId(id)).filter(Boolean));
  return mentionedJids.some((jid) => {
    const bare = normalizeBareId(jid);
    return Boolean(bare && !botSet.has(bare));
  });
}

export function isLikelyGroupChatter(
  text,
  state,
  { wakeWords = ['edgeexa', 'edgexa'], allowBareMinutes = false, poolIds = [], knownModules = [] } = {},
) {
  if (!STRUCTURED_GROUP_STATES.has(state)) return false;
  const clean = normalizeText(text);
  if (!clean) return false;
  const lower = clean.toLowerCase();
  const strippedNoDots = lower
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .trim();
  const stripped = strippedNoDots.includes('(')
    ? strippedNoDots
    : strippedNoDots.replace(/\)+$/, '').trim();

  // Global navigation, end, resume, extend, and greeting commands are always valid.
  if (
    [
      '0',
      'end',
      'end session',
      'abort',
      'abort session',
      'pause',
      'pause session',
      'pause 10',
      'pause 10 min',
      'pause 10m',
      'resume',
      'resume step',
      'resume now',
      'restart',
      'start fresh',
      'back',
      'prev',
      'previous',
      'previous menu',
      'go back',
      'menu',
      'main menu',
      'home',
      'start over',
    ].includes(stripped)
  ) {
    return false;
  }
  if (isGreetingOrReset(clean) || matchesWakeWord(clean, wakeWords)) return false;
  if (
    parseExtendCommand(clean, {
      allowBareMinutes,
      allowBareZeroClose: state !== 'GROUP_MENU',
      allowBareExtendWords: allowBareMinutes,
    })
  ) {
    return false;
  }
  // Short bare numbers (e.g. "3", "45", "99") are menu/extend typos, not group chatter.
  if (/^\d{1,2}$/.test(stripped)) {
    return false;
  }

  const hasCandidateId = extractCandidateIds(clean, { allowBareNumbers: true }).length > 0;

  switch (state) {
    case 'GROUP_MENU':
      if (hasCandidateId) return false;
      return !/^(?:1|2|all|full(?:\s+list)?|list|snapshot|snapshots|(?:view|all)\s+bench(?:\s+profiles?)?|available(?:\s+profiles?|\s+list|\s+professionals?)?|bench(?:\s+profiles?|\s+snapshot|\s+list)?|(?:share\s+)?specific(?:\s+requirement|\s+need|\s+profile)?|requirement|need|search|filter|explore)$/i.test(
        stripped,
      );

    case 'AWAITING_REQUIREMENT': {
      if (/\bEMP[\s\-–—]?\d/i.test(clean) || /\b(?:employee|profile|candidate)\s*#?\s*\d{2,6}\b/i.test(clean)) {
        return false;
      }
      if (/^\d{3,6}$/.test(stripped) && !/^(?:19|20)\d{2}$/.test(stripped)) {
        return false;
      }
      const parsed = parseRequirementInput(clean, { knownModules });
      if (!parsed) return true;
      const wordCount = clean.split(/\s+/).filter(Boolean).length;
      const isStructured = /\b(?:platform|modules?|experience|exp|role)\s*[:=-]/i.test(clean);
      const hasStrongSignal =
        Boolean(parsed.platform) ||
        parsed.experienceMin !== null ||
        Boolean(parsed.role) ||
        isStructured;
      if (!hasStrongSignal && wordCount >= 4) {
        return true;
      }
      return false;
    }

    case 'AWAITING_NO_MATCH_ACTION':
      if (hasCandidateId) return false;
      return !/^(?:1|2|try(?:\s+again)?|search(?:\s+again)?|refine|(?:share\s+)?specific(?:\s+requirement|\s+need)?|requirement|need|share(?:\s+query|\s+requirement)?|email(?:\s+requirement)?|send(?:\s+(?:over\s+)?email)?|assist|assistance|need\s+assistance|representative|rep|callback|help)$/i.test(
        stripped,
      );

    case 'AWAITING_NEXT_ACTION':
      if (hasCandidateId) return false;
      return !/^(?:1|2|all|send\s+all|all\s+profiles?(?:\s*\(\d+\))?|all\s+snapshots?(?:\s*\(\d+\))?|show\s+all|get\s+all|request\s+cv|all\s+cv|cv|page_next|page_prev|next(?:\s+page|\s+\d+)?|prev(?:\s+page|\s+\d+)|previous\s+\d+|more|(?:share\s+)?specific(?:\s+requirement|\s+need)?|requirement|need|refine|search|filter)$/i.test(
        stripped,
      );

    case 'AWAITING_SHORTLIST': {
      if (hasCandidateId) return false;
      if (/^(?:all(?:\s*\(\d+\))?|all\s+(?:profiles?|shortlist(?:ed)?)|shortlist\s+all)$/i.test(stripped)) {
        return false;
      }
      const poolSet = new Set((Array.isArray(poolIds) ? poolIds : []).map((id) => String(id).toUpperCase()));
      for (const m of clean.matchAll(/\b(\d{3,6})\b/g)) {
        if (poolSet.has(`EMP-${m[1]}`)) return false;
      }
      return true;
    }

    case 'AWAITING_INTERVIEW_PROMPT':
      if (hasCandidateId) return false;
      return !/^(?:1|2|3|yes|y|no|nope|nah|done|cancel|end(?:\s+session)?|thanks|thank\s+you|not\s+now|not\s+interested|skip|schedule(?:\s+(?:an\s+)?interview)?|interview|book(?:\s+(?:an\s+)?interview)?|email(?:\s+(?:only|cv|details|full\s+cv))?|cv\s+only|details\s+only|send\s+(?:email|cv)|email\s+me|another|explore(?:\s+more)?|list|snapshot|profiles?|back\s+to\s+profiles?|back\s+to\s+snapshot|show\s+list)$/i.test(
        stripped,
      );

    case 'AWAITING_INTERVIEW_TARGET': {
      if (/^(?:1|all|all\s+shortlisted|both)$/i.test(stripped)) return false;
      if (hasCandidateId) return false;
      const poolSet = new Set((Array.isArray(poolIds) ? poolIds : []).map((id) => String(id).toUpperCase()));
      for (const m of clean.matchAll(/\b(\d{3,6})\b/g)) {
        if (poolSet.has(`EMP-${m[1]}`)) return false;
      }
      return true;
    }

    case 'AWAITING_INTERVIEW_SLOT':
      if (/^(?:cancel|skip|no)$/i.test(stripped)) return false;
      return !SLOT_DATE_TIME_RE.test(clean);

    case 'AWAITING_CALENDAR_INVITE':
      return !/^(?:1|2|y|n|yes|no|yeah|yep|nope|nah|sure|ok|okay|please|yes\s+please|no\s+thanks|skip|not\s+needed)$/i.test(
        stripped,
      );

    case 'AWAITING_EMAIL_CONFIRM':
      if (extractEmails(clean).length > 0) return false;
      return !/^(?:1|2|3|y|n|yes|no|confirm(?:\s+email)?|same|use\s+saved\s+email|different(?:\s+email)?|new|change(?:\s+email)?|update|edit|cancel|skip|yes\s*,?\s*(?:please|confirm|same))$/i.test(
        stripped,
      );

    case 'AWAITING_EMAIL':
      if (/^(?:no|cancel|skip)$/i.test(stripped)) return false;
      return !clean.includes('@');

    case 'AWAITING_EMAIL_OTP':
      if (extractOtpCode(clean)) return false;
      return !/^(?:resend(?:\s+otp)?|change(?:\s+email)?|new(?:\s+email)?|edit)$/i.test(stripped);

    case 'AWAITING_EXTRA_EMAILS':
      if (/^(?:skip|skip\s+cc|no|no\s+cc\s*\/\s*skip|no\s+cc|none|na|n\/a|nope|no\s+thanks|nothing)$/i.test(stripped)) return false;
      return !clean.includes('@');

    default:
      return false;
  }
}

export function formatClientEmailConfirmation({
  clientEmail = '',
  extraEmails = [],
  hasSpokesperson = false,
} = {}) {
  const cleanClient = String(clientEmail || '').trim().toLowerCase();
  const cleanExtras = (Array.isArray(extraEmails) ? extraEmails : [])
    .map((e) => String(e || '').trim().toLowerCase())
    .filter((e) => e && e !== cleanClient);
  if (hasSpokesperson) {
    return cleanExtras.length > 0
      ? `to our account associate (you're copied in CC at *${cleanClient}*, along with *${cleanExtras.join(', ')}*)`
      : `to our account associate (you're copied in CC at *${cleanClient}*)`;
  }
  return cleanExtras.length > 0
    ? `to *${cleanClient}* (CC: *${cleanExtras.join(', ')}*)`
    : `to *${cleanClient}*`;
}

export function buildGroupMention({ mentionJid = '', fallbackName = '' } = {}) {
  const bare = normalizeBareId(mentionJid);
  if (bare.endsWith('@s.whatsapp.net')) {
    const digits = bare.split('@')[0];
    if (digits) {
      return { prefix: `@${digits} `, mentions: [bare] };
    }
  }
  const cleanName = String(fallbackName || '').trim().slice(0, 60);
  if (cleanName) {
    return { prefix: `${cleanName}, `, mentions: undefined };
  }
  return { prefix: '', mentions: undefined };
}

function normalizeBareId(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const normalized = jidNormalizedUser(jid);
  const [userPart, domain] = normalized.split('@');
  if (!userPart || !domain) return '';
  return `${userPart.split(':')[0]}@${domain}`;
}

function getBotBareIds(sock) {
  return [
    ...new Set(
      [
        sock?.user?.id,
        sock?.user?.lid,
        sock?.authState?.creds?.me?.id,
        sock?.authState?.creds?.me?.lid,
      ]
        .filter(Boolean)
        .map((id) => normalizeBareId(id))
        .filter(Boolean),
    ),
  ];
}

function getBotNumericIds(sock) {
  return getBotBareIds(sock)
    .map((id) => id.split('@')[0])
    .filter(Boolean);
}

async function resolveJidWithLidMap(rawJid, sock) {
  const bare = normalizeBareId(rawJid);
  if (!bare || !bare.endsWith('@lid')) return bare;
  try {
    const mappedPn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(bare);
    const normalizedPn = mappedPn ? normalizeBareId(mappedPn) : '';
    if (normalizedPn.endsWith('@s.whatsapp.net')) {
      return normalizedPn;
    }
  } catch (err) {
    logger.debug({ err: err.message, rawJid: bare }, 'Failed to resolve PN for LID');
  }
  return bare;
}

export async function resolveMentionedJids(message, sock) {
  const mentioned = extractMentionedJids(message);
  if (mentioned.length === 0) return [];
  return Promise.all(
    mentioned.map(async (jid) => {
      const raw = normalizeBareId(jid);
      const resolved = await resolveJidWithLidMap(raw, sock);
      return { raw, resolved };
    }),
  );
}

export function isBotInResolvedMentions(resolvedMentions, botBareIds = []) {
  if (!Array.isArray(resolvedMentions) || resolvedMentions.length === 0) return false;
  const botIds = new Set(botBareIds.map((id) => normalizeBareId(id)).filter(Boolean));
  if (botIds.size === 0) return false;
  return resolvedMentions.some(
    ({ raw, resolved }) => (raw && botIds.has(raw)) || (resolved && botIds.has(resolved)),
  );
}

function jidToPhone(jid, altJid) {
  const source =
    typeof altJid === 'string' && altJid.endsWith('@s.whatsapp.net') ? altJid : jid || '';
  const [userPart] = source.split('@');
  const digits = userPart.replace(/\D/g, '');
  return digits ? `+${digits}` : source;
}

function isDirectUserJid(jid) {
  if (typeof jid !== 'string' || !jid) return false;
  if (jid === 'status@broadcast') return false;
  if (jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) {
    return false;
  }
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

async function getScopedCandidates(groupConfig) {
  if (!groupConfig || groupConfig.showAllCandidates !== false) {
    return Candidate.find({ active: true }).lean();
  }
  const assigned = Array.isArray(groupConfig.assignedCandidateIds)
    ? groupConfig.assignedCandidateIds.map((id) => String(id).trim().toUpperCase()).filter(Boolean)
    : [];
  // Never fall back to all candidates when Selected Only mode has 0 assigned IDs.
  if (assigned.length === 0) {
    return [];
  }
  return Candidate.find({ active: true, candidateId: { $in: assigned } }).lean();
}

export class WhatsAppBotManager {
  constructor(config) {
    this.config = config;
    this.authDir = path.resolve(config.waAuthDir);
    this.sock = null;
    this.status = 'idle'; // idle | connecting | qr | connected | disconnected | logged_out | error
    this.qrDataUrl = null;
    this.qrUpdatedAt = null;
    this.connectedUser = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.expirySweepTimer = null;
    this.sweepInFlight = false;
    this.stopping = false;
    this.delayAbortController = new AbortController();
    this.startPromise = null;
    this.seenMessageIds = new Map();
    this.sentBotMessageIds = new Set();
    this.retriedWarningKeys = new Set();
    this.userQueues = new Map();
    this.sessionAbortControllers = new Map();
    this.chatterWarnedAt = new Map();
    this.groupCache = { fetchedAt: 0, groups: [] };
    this.rawGroupMapCache = { fetchedAt: 0, map: {} };
    this.authBackend = 'file'; // 'mongo' | 'file'
    this.clearMongoAuth = null;
  }

  _setBoundedMap(map, key, value) {
    if (map.size >= MAX_SESSION_TRACKER_KEYS && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  _preemptSessionReplies(sessionKey) {
    const existing = this.sessionAbortControllers.get(sessionKey);
    if (existing) {
      existing.abort();
      this.sessionAbortControllers.delete(sessionKey);
    }
  }

  _createSessionAbortController(sessionKey) {
    const prev = this.sessionAbortControllers.get(sessionKey);
    if (prev) prev.abort();
    const controller = new AbortController();
    this._setBoundedMap(this.sessionAbortControllers, sessionKey, controller);
    return controller;
  }

  getStatus() {
    const liveName =
      this.connectedUser?.name ||
      this.sock?.user?.name ||
      this.sock?.authState?.creds?.me?.name ||
      '';
    return {
      status: this.status,
      qrDataUrl: this.status === 'qr' ? this.qrDataUrl : null,
      qrUpdatedAt: this.status === 'qr' ? this.qrUpdatedAt : null,
      connectedUser:
        this.status === 'connected' && this.connectedUser
          ? { ...this.connectedUser, name: liveName }
          : null,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      authBackend: this.authBackend,
    };
  }

  async fetchParticipatingGroups({ force = false } = {}) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected. Scan the QR code first.');
    }

    const now = Date.now();
    if (!force && this.groupCache.groups.length > 0 && now - this.groupCache.fetchedAt < GROUP_CACHE_TTL_MS) {
      return this.groupCache.groups;
    }

    const map = await this.sock.groupFetchAllParticipating();
    this.rawGroupMapCache = { fetchedAt: now, map: map || {} };
    const groups = Object.values(map || {})
      .filter((g) => g?.id && isGroupJid(g.id))
      .map((g) => ({
        jid: g.id,
        name: String(g.subject || 'Unnamed Group').trim(),
        size: Number(g.size || (Array.isArray(g.participants) ? g.participants.length : 0)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    this.groupCache = { fetchedAt: now, groups };
    return groups;
  }

  async findEnabledClientGroupsForPhone(phoneDigits, ownerPhone) {
    const cleanTarget = normalizePhoneDigits(phoneDigits);
    if (!cleanTarget || !ownerPhone || this.status !== 'connected' || !this.sock) {
      return [];
    }
    const enabledConfigs = await GroupConfig.find({
      ownerPhone,
      mode: { $ne: 'intake' },
      enabled: true,
    })
      .sort({ name: 1 })
      .lean();
    if (enabledConfigs.length === 0) {
      return [];
    }

    const now = Date.now();
    let groupMap = this.rawGroupMapCache.map || {};
    if (
      Object.keys(groupMap).length === 0 ||
      now - this.rawGroupMapCache.fetchedAt >= GROUP_CACHE_TTL_MS
    ) {
      try {
        const fetched = await this.sock.groupFetchAllParticipating();
        groupMap = fetched || {};
        this.rawGroupMapCache = { fetchedAt: now, map: groupMap };
      } catch (err) {
        logger.warn({ err: err.message }, 'Failed to refresh group map for DM membership check');
      }
    }

    const matches = [];
    for (const cfg of enabledConfigs) {
      let participants = Array.isArray(groupMap[cfg.jid]?.participants)
        ? groupMap[cfg.jid].participants
        : null;
      if (!participants) {
        try {
          const meta = await this.sock.groupMetadata(cfg.jid);
          participants = Array.isArray(meta?.participants) ? meta.participants : [];
        } catch (err) {
          logger.debug({ err: err.message, groupJid: cfg.jid }, 'groupMetadata lookup skipped during DM check');
          continue;
        }
      }

      let found = false;
      for (const p of participants) {
        const rawId = normalizeBareId(p?.id || '');
        const altPn = normalizeBareId(p?.phoneNumber || p?.jid || '');
        const resolvedId = altPn.endsWith('@s.whatsapp.net')
          ? altPn
          : await resolveJidWithLidMap(rawId, this.sock);
        const source = resolvedId.endsWith('@s.whatsapp.net') ? resolvedId : rawId;
        const digits = normalizePhoneDigits(source.split('@')[0]);
        if (!digits) continue;
        if (
          digits === cleanTarget ||
          digits.endsWith(cleanTarget) ||
          cleanTarget.endsWith(digits)
        ) {
          found = true;
          break;
        }
      }
      if (found) {
        matches.push(cfg);
      }
    }
    return matches;
  }

  _trackSentMessage(sentMsg) {
    const id = sentMsg?.key?.id;
    if (!id) return;
    if (this.sentBotMessageIds.size >= 500) {
      const oldest = this.sentBotMessageIds.values().next().value;
      if (oldest !== undefined) this.sentBotMessageIds.delete(oldest);
    }
    this.sentBotMessageIds.add(id);
  }

  /**
   * Sends a single proactive plain-text DM (e.g. access approval notification).
   * Never throws on connectivity or lookup failures so caller DB updates stay committed.
   */
  async sendDirectTextMessage(phoneDigits, text) {
    const cleanDigits = String(phoneDigits || '').replace(/\D+/g, '');
    const cleanText = String(text || '').trim();
    if (cleanDigits.length < 7 || cleanDigits.length > 15) {
      return { sent: false, reason: 'Invalid WhatsApp phone number.' };
    }
    if (!cleanText) {
      return { sent: false, reason: 'Notification message is empty.' };
    }
    const sock = this.sock;
    if (this.stopping || this.status !== 'connected' || !sock) {
      return { sent: false, reason: 'WhatsApp is not connected.' };
    }

    let targetJid = `${cleanDigits}@s.whatsapp.net`;
    try {
      if (typeof sock.onWhatsApp === 'function') {
        const lookup = await sock.onWhatsApp(cleanDigits);
        if (Array.isArray(lookup) && lookup.length > 0) {
          const hit = lookup.find((entry) => entry?.exists === true && entry?.jid);
          if (hit?.jid) {
            targetJid = hit.jid;
          } else if (lookup.every((entry) => entry?.exists === false)) {
            return { sent: false, reason: 'Number is not registered on WhatsApp.' };
          }
        }
      }
    } catch (err) {
      logger.warn({ err: err.message, phoneDigits: cleanDigits }, 'onWhatsApp lookup failed; falling back to default JID');
    }

    return this.enqueueForJid(targetJid, async () => {
      if (this.stopping || this.sock !== sock || this.status !== 'connected') {
        return { sent: false, reason: 'WhatsApp disconnected.' };
      }
      try {
        const sentMsg = await sock.sendMessage(targetJid, { text: cleanText });
        this._trackSentMessage(sentMsg);
        logger.info({ jid: targetJid, phoneDigits: cleanDigits }, 'Sent proactive DM notification');
        return { sent: true, jid: targetJid };
      } catch (err) {
        logger.warn({ err: err.message, jid: targetJid, phoneDigits: cleanDigits }, 'Failed to send proactive DM notification');
        return { sent: false, reason: err.message || 'Failed to send WhatsApp message.' };
      }
    });
  }

  async _isEmailVerified(ownerKey, email) {
    const cleanOwner = String(ownerKey || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanOwner || !cleanEmail) return false;
    const hit = await VerifiedEmail.exists({ phoneDigits: cleanOwner, email: cleanEmail });
    return Boolean(hit);
  }

  async _markEmailVerified(ownerKey, email) {
    const cleanOwner = String(ownerKey || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanOwner || !cleanEmail) return;
    await VerifiedEmail.findOneAndUpdate(
      { phoneDigits: cleanOwner, email: cleanEmail },
      { $set: { verifiedAt: new Date() } },
      { upsert: true },
    );
  }

  async _issueAndSendEmailOtp({ ownerKey, email, purpose = 'primary' }) {
    const cleanOwner = String(ownerKey || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanOwner || !cleanEmail) {
      return { sent: false, error: '⚠️ Could not determine email or sender identity for OTP verification.' };
    }
    if (!isMailerConfigured()) {
      return {
        sent: false,
        error: '⚠️ Email verification is temporarily unavailable. Please try again later.',
      };
    }

    const nowMs = Date.now();
    const existing = await EmailOtp.findOne({ phoneDigits: cleanOwner, email: cleanEmail }).lean();
    const limit = evaluateOtpSendLimit(existing, nowMs);
    if (!limit.allowed) {
      return {
        sent: false,
        reason: limit.reason,
        error:
          limit.reason === 'cooldown'
            ? `⏳ Please wait *${limit.waitSeconds} seconds* before requesting another OTP for *${cleanEmail}*.`
            : `⛔ Too many OTP requests for *${cleanEmail}*. Please try again in about *${limit.waitMinutes} minute${limit.waitMinutes === 1 ? '' : 's'}*.`,
      };
    }

    const otp = generateOtpCode();
    const salt = generateOtpSalt();
    const otpHash = hashOtp(otp, salt, this.config.sessionSecret);
    const sendResult = await sendOtpEmail({ to: cleanEmail, otp, expiresMinutes: OTP_TTL_MINUTES });
    if (sendResult.status !== 'SENT') {
      logger.warn(
        { email: cleanEmail, status: sendResult.status, err: sendResult.error },
        'Failed to deliver email OTP',
      );
      return {
        sent: false,
        error:
          '⚠️ I could not send the verification code to that email right now. Please try again later or enter a different email address.',
      };
    }

    const nextSendTimestamps = [...limit.recentTimestamps, nowMs].map((ts) => new Date(ts));
    await EmailOtp.findOneAndUpdate(
      { phoneDigits: cleanOwner, email: cleanEmail },
      {
        $set: {
          otpHash,
          salt,
          attempts: 0,
          sendTimestamps: nextSendTimestamps,
          lastSentAt: new Date(nowMs),
          expiresAt: new Date(nowMs + OTP_TTL_MS),
          cleanupAt: new Date(nowMs + 60 * 60 * 1000),
        },
      },
      { upsert: true },
    );

    return {
      sent: true,
      reply: buildEmailOtpPromptReply({
        email: cleanEmail,
        purpose,
        expiresMinutes: OTP_TTL_MINUTES,
      }),
    };
  }

  async _verifyEmailOtp(ownerKey, email, rawCode) {
    const cleanOwner = String(ownerKey || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const now = new Date();
    const doc = await EmailOtp.findOne({ phoneDigits: cleanOwner, email: cleanEmail }).lean();
    if (!doc || !doc.expiresAt || new Date(doc.expiresAt).getTime() <= now.getTime()) {
      return {
        ok: false,
        message: '⚠️ That verification code has expired. Tap *Resend OTP* to receive a new code.',
      };
    }
    if ((doc.attempts || 0) >= OTP_MAX_ATTEMPTS) {
      return {
        ok: false,
        message: '⚠️ Too many incorrect attempts. Tap *Resend OTP* to receive a new code.',
      };
    }
    if (verifyOtpHash(rawCode, doc.salt, doc.otpHash, this.config.sessionSecret)) {
      await EmailOtp.deleteOne({ _id: doc._id });
      await this._markEmailVerified(cleanOwner, cleanEmail);
      return { ok: true };
    }

    const updated = await EmailOtp.findOneAndUpdate(
      { _id: doc._id },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    ).lean();
    const attemptsUsed = Number(updated?.attempts || doc.attempts + 1);
    if (attemptsUsed >= OTP_MAX_ATTEMPTS) {
      await EmailOtp.updateOne({ _id: doc._id }, { $set: { expiresAt: new Date(0) } });
      return {
        ok: false,
        message: '⚠️ Too many incorrect attempts — that code is now invalid. Tap *Resend OTP* for a new code.',
      };
    }
    const left = Math.max(1, OTP_MAX_ATTEMPTS - attemptsUsed);
    return {
      ok: false,
      message: `⚠️ Incorrect OTP. Please try again _(${left} attempt${left === 1 ? '' : 's'} remaining)_.`,
    };
  }

  async _finalizeDmAccessRequest({
    sock,
    sessionKey,
    targetReplyJid,
    phone,
    phoneDigits,
    senderJid,
    pushName,
    reqName,
    reqEmail,
    cleanQuery,
    dmSettings,
    repForDm,
    now,
    cleanupMs,
  }) {
    await Session.findOneAndUpdate(
      { jid: sessionKey },
      {
        $set: {
          state: 'NEW',
          targetJid: '',
          mentionJid: '',
          sourceGroupJid: '',
          dmGroupOptionJids: [],
          dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
          pendingOtpEmail: '',
          extendCount: 0,
          warnedAt: null,
          expiresAt: new Date(now),
          cleanupAt: new Date(now + cleanupMs),
        },
      },
    );

    if (phoneDigits) {
      await DmAccess.findOneAndUpdate(
        { phoneDigits },
        {
          $set: {
            phoneDigits,
            phone: formatPhoneDisplay(phoneDigits),
            name: reqName,
            email: reqEmail,
            lastQuery: cleanQuery,
            approvalSource: 'REQUEST',
            sourceGroupNames: [],
            sourceGroupJids: [],
          },
          $setOnInsert: {
            status: 'PENDING',
            showAllCandidates: true,
          },
        },
        { upsert: true },
      );
    }

    const spDoc = dmSettings.dmSpokespersonId
      ? await Spokesperson.findOne({ _id: dmSettings.dmSpokespersonId, active: true }).lean()
      : null;
    const notify = resolveDmNotifyRecipients({
      spokespersonEmail: spDoc?.email || '',
      dmNotifyEmail: dmSettings.dmNotifyEmail || '',
      repEmail: repForDm?.email || '',
    });
    const mailResult = await sendDmAccessRequestEmail({
      to: notify.to,
      ccEmails: notify.ccEmails,
      requesterPhone: phone,
      requesterName: reqName,
      requesterEmail: reqEmail,
      queryText: cleanQuery,
    });
    await Lead.create({
      type: 'DM_ACCESS_REQUEST',
      phone,
      jid: senderJid,
      pushName: reqName || pushName,
      email: reqEmail,
      toEmails: mailResult.toEmails || (notify.to ? [notify.to] : []),
      ccEmails: mailResult.ccEmails || notify.ccEmails,
      spokespersonId: spDoc?._id || null,
      spokespersonEmail: spDoc?.email || '',
      emailStatus: mailResult.status,
      requirement: EMPTY_REQUIREMENT,
      candidateIds: [],
      queryText: cleanQuery.slice(0, 2000),
      status: 'NEW',
    });
    await this._sendReplies({
      sock,
      targetJid: targetReplyJid,
      replies: [buildDmQuerySubmittedReply()],
      quotedMsg: null,
      mentionJid: null,
      candidates: [],
    });
  }

  async fetchGroupMembers(groupJid) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected. Scan the QR code first.');
    }
    if (!isGroupJid(groupJid)) {
      throw new Error('Invalid WhatsApp group JID.');
    }

    let participants = [];
    try {
      const meta = await this.sock.groupMetadata(groupJid);
      participants = Array.isArray(meta?.participants) ? meta.participants : [];
    } catch (err) {
      logger.warn({ err: err.message, groupJid }, 'groupMetadata failed; trying participating map');
      const map = await this.sock.groupFetchAllParticipating();
      participants = Array.isArray(map?.[groupJid]?.participants) ? map[groupJid].participants : [];
    }

    const botBareIds = new Set(getBotBareIds(this.sock));
    const botDigits = normalizePhoneDigits(this.connectedUser?.phone || '');
    const seenDigits = new Set();
    const members = [];

    for (const p of participants) {
      const rawId = normalizeBareId(p?.id || '');
      const altPn = normalizeBareId(p?.phoneNumber || p?.jid || '');
      const resolvedId = altPn.endsWith('@s.whatsapp.net')
        ? altPn
        : await resolveJidWithLidMap(rawId, this.sock);

      if (botBareIds.has(rawId) || botBareIds.has(resolvedId)) {
        continue;
      }

      const digitsSource = resolvedId.endsWith('@s.whatsapp.net') ? resolvedId : rawId;
      const digits = digitsSource.split('@')[0].replace(/\D/g, '');
      if (!digits) continue;
      if (botDigits && (digits === botDigits || digits.endsWith(botDigits) || botDigits.endsWith(digits))) {
        continue;
      }
      if (seenDigits.has(digits)) continue;
      seenDigits.add(digits);

      members.push({
        id: resolvedId || rawId,
        phoneDigits: digits,
        phoneDisplay: resolvedId.endsWith('@s.whatsapp.net') ? formatPhoneDisplay(digits) : `+${digits} (LID)`,
        isAdmin: p?.admin === 'admin' || p?.admin === 'superadmin',
      });
    }

    return members.sort((a, b) => a.phoneDisplay.localeCompare(b.phoneDisplay));
  }

  async clearAuthDir() {
    if (this.clearMongoAuth) {
      try {
        await this.clearMongoAuth();
      } catch (err) {
        logger.warn({ err: err.message }, 'Failed to clear MongoDB WhatsApp auth state');
      }
      this.clearMongoAuth = null;
    } else if (getDbStatus().connected) {
      try {
        await WhatsAppAuth.deleteMany({ sessionId: 'default' });
      } catch (err) {
        logger.warn({ err: err.message }, 'Failed to clear MongoDB WhatsApp auth fallback');
      }
    }
    await fs.rm(this.authDir, { recursive: true, force: true });
  }

  cancelReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  startExpirySweep() {
    if (this.expirySweepTimer) return;
    this.expirySweepTimer = setInterval(() => {
      this.expireInactiveSessions().catch((err) => {
        logger.error({ err: err.message }, 'Session expiry sweep failed');
      });
    }, EXPIRY_SWEEP_INTERVAL_MS);
    this.expirySweepTimer.unref?.();
  }

  stopExpirySweep() {
    if (this.expirySweepTimer) {
      clearInterval(this.expirySweepTimer);
      this.expirySweepTimer = null;
    }
  }

  async expireInactiveSessions() {
    if (this.sweepInFlight || this.stopping || this.status !== 'connected') {
      return;
    }
    const sock = this.sock;
    if (!sock || !getDbStatus().connected) {
      return;
    }

    this.sweepInFlight = true;
    try {
      const now = new Date();
      const timeoutMs = (this.config.sessionTimeoutSeconds || 120) * 1000;
      const warnLeadMs = Math.min(WARNING_LEAD_MS, Math.floor(timeoutMs / 2));
      const cleanupMs = this.config.sessionTtlHours * 60 * 60 * 1000;
      const warnCutoff = new Date(now.getTime() + warnLeadMs);

      // Step 1: Send a 1-minute warning before expiry (both DMs and Groups).
      const expiringSoon = await Session.find({
        state: { $ne: 'NEW' },
        warnedAt: null,
        expiresAt: { $gt: now, $lte: warnCutoff },
      })
        .select('_id jid targetJid mentionJid replyMode expiresAt extendCount')
        .limit(25)
        .lean();

      for (const doc of expiringSoon) {
        if (this.stopping || this.sock !== sock) break;

        await this.enqueueForJid(doc.jid, async () => {
          if (this.stopping || this.sock !== sock) return;
          const claimNow = new Date();
          const claimed = await Session.findOneAndUpdate(
            {
              _id: doc._id,
              state: { $ne: 'NEW' },
              warnedAt: null,
              expiresAt: { $gt: claimNow, $lte: new Date(claimNow.getTime() + warnLeadMs) },
            },
            { $set: { warnedAt: claimNow } },
          ).lean();
          if (!claimed) return;

          const notifyJid = claimed.targetJid || claimed.jid;
          if (!isDirectUserJid(notifyJid) && !isGroupJid(notifyJid)) return;

          const inGroup = isGroupJid(notifyJid);
          const rawMentionId = inGroup && claimed.mentionJid ? claimed.mentionJid : '';
          const resolvedMentionId = rawMentionId
            ? await resolveJidWithLidMap(rawMentionId, sock)
            : '';
          const groupMention = inGroup
            ? buildGroupMention({ mentionJid: resolvedMentionId })
            : { prefix: '', mentions: undefined };
          const tagPrefix = groupMention.prefix;
          const warnMentions = groupMention.mentions;
          const warnLabel =
            warnLeadMs >= 60_000
              ? `*${Math.round(warnLeadMs / 60_000)} minute${Math.round(warnLeadMs / 60_000) === 1 ? '' : 's'}*`
              : `*${Math.round(warnLeadMs / 1000)} seconds*`;
          const dmExtendExhausted =
            !inGroup && (Number(claimed.extendCount) || 0) >= MAX_DM_SESSION_EXTENSIONS;
          const warningText = dmExtendExhausted
            ? [
                `${tagPrefix}⏳ Your session will expire in ${warnLabel} due to inactivity. You've already used your extension for this session.`,
                '• Reply to the current step to continue',
                '• Or reply *end* to end session now',
              ].join('\n')
            : [
                `${tagPrefix}⏳ Your session will expire in ${warnLabel}. Would you like to continue?`,
                '• Reply any number from *5* to *30* _(minutes)_ to extend _(e.g. *5*, *10*, *15*)_',
                '• Or reply *end* to end session now',
                '_(Or simply reply to the current step.)_',
              ].join('\n');

          const warnRetryKey = `${doc._id}:${claimed.expiresAt?.getTime?.() || 0}`;
          try {
            const warningBody = dmExtendExhausted
              ? `${tagPrefix}⏳ This session will expire in ${warnLabel} due to inactivity. You've already used your extension for this session — reply to continue or tap Exit.`
              : `${tagPrefix}⏳ This session will expire in ${warnLabel} due to inactivity. Would you like to extend it?\n_(Select a duration below, or reply with 5–30 minutes.)_`;
            const warningButtons = dmExtendExhausted
              ? [{ id: 'end', text: '❌ Exit' }]
              : [
                  { id: '5', text: '⏱️ +5 min' },
                  { id: '10', text: '⏱️ +10 min' },
                  { id: '15', text: '⏱️ +15 min' },
                  { id: 'end', text: '❌ Exit' },
                ];
            try {
              this._trackSentMessage(
                await sock.sendMessage(notifyJid, {
                  replyButtons: {
                    body: warningBody,
                    buttons: warningButtons,
                  },
                  ...(warnMentions ? { mentions: warnMentions } : {}),
                }),
              );
            } catch (btnErr) {
              logger.warn(
                { err: btnErr.message, jid: notifyJid },
                'Expiry warning replyButtons failed; falling back to plain text',
              );
              this._trackSentMessage(
                await sock.sendMessage(notifyJid, {
                  text: warningText,
                  ...(warnMentions ? { mentions: warnMentions } : {}),
                }),
              );
            }
            this.retriedWarningKeys.delete(warnRetryKey);
            logger.info({ jid: notifyJid, inGroup }, 'Sent 1-minute session expiry warning');
          } catch (err) {
            logger.warn({ err: err.message, jid: notifyJid }, 'Failed to send expiry warning');
            if (
              !this.stopping &&
              this.sock === sock &&
              !this.retriedWarningKeys.has(warnRetryKey)
            ) {
              if (this.retriedWarningKeys.size >= 200) {
                const oldest = this.retriedWarningKeys.values().next().value;
                if (oldest !== undefined) this.retriedWarningKeys.delete(oldest);
              }
              this.retriedWarningKeys.add(warnRetryKey);
              await Session.findOneAndUpdate(
                { _id: doc._id, state: { $ne: 'NEW' }, warnedAt: claimNow },
                { $set: { warnedAt: null } },
              ).catch((rollbackErr) => {
                logger.debug({ err: rollbackErr.message }, 'Failed to roll back warnedAt after send failure');
              });
            }
          }
        });
      }

      // Step 2: Expire inactive sessions and send the closing Thank You message (both DMs and Groups).
      const expired = await Session.find({
        state: { $ne: 'NEW' },
        expiresAt: { $lte: now },
      })
        .select('_id jid targetJid mentionJid replyMode expiresAt extendCount')
        .limit(25)
        .lean();

      for (const doc of expired) {
        if (this.stopping || this.sock !== sock) break;

        await this.enqueueForJid(doc.jid, async () => {
          if (this.stopping || this.sock !== sock) return;

          const claimNow = new Date();
          const claimed = await Session.findOneAndUpdate(
            {
              _id: doc._id,
              state: { $ne: 'NEW' },
              expiresAt: { $lte: claimNow },
            },
            {
              $set: {
                state: 'NEW',
                targetJid: '',
                mentionJid: '',
                sourceGroupJid: '',
                dmGroupOptionJids: [],
                dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                replyMode: 'dm',
                requirement: EMPTY_REQUIREMENT,
                matchedCandidateIds: [],
                snapshotPage: 0,
                selectedCandidateIds: [],
                emailTargetIds: [],
                includeInterviewSlots: false,
                preferredInterviewSlot: '',
                wantsCalendarInvite: null,
                extraEmails: [],
                savedEmail: '',
                navHistory: [],
                pausedUntil: null,
                pendingResumeChoice: false,
                extendCount: 0,
                pendingOtpEmail: '',
                warnedAt: null,
                cleanupAt: new Date(claimNow.getTime() + cleanupMs),
              },
            },
          ).lean();

          if (!claimed) {
            return;
          }

          const overdueMs = claimNow.getTime() - (claimed.expiresAt?.getTime?.() || claimNow.getTime());
          if (overdueMs > STALE_EXPIRY_SKIP_MS) {
            logger.info({ jid: doc.jid, overdueMs }, 'Reset stale expired session silently');
            return;
          }

          const notifyJid = claimed.targetJid || claimed.jid;
          if (!isDirectUserJid(notifyJid) && !isGroupJid(notifyJid)) {
            return;
          }

          const inGroup = isGroupJid(notifyJid);
          const rawMentionId = inGroup && claimed.mentionJid ? claimed.mentionJid : '';
          const resolvedMentionId = rawMentionId
            ? await resolveJidWithLidMap(rawMentionId, sock)
            : '';
          const groupMention = inGroup
            ? buildGroupMention({ mentionJid: resolvedMentionId })
            : { prefix: '', mentions: undefined };
          const expiryBody = inGroup
            ? this.config.groupSessionTimeoutMessage ||
              '⏱️ This session has expired due to inactivity. Thank you for connecting with *EdgeExa*. Tag me in this group anytime to begin again.'
            : this.config.sessionTimeoutMessage;

          try {
            await sock.sendMessage(notifyJid, {
              text: `${groupMention.prefix}${expiryBody}`,
              ...(groupMention.mentions ? { mentions: groupMention.mentions } : {}),
            });
            logger.info({ jid: notifyJid, inGroup }, 'Sent session expiry Thank You message');
          } catch (err) {
            logger.warn({ err: err.message, jid: notifyJid }, 'Failed to send session expiry message');
          }
        });
      }
    } finally {
      this.sweepInFlight = false;
    }
  }

  markSeen(msgId) {
    if (!msgId) return false;
    const now = Date.now();

    if (this.seenMessageIds.size >= MAX_SEEN_IDS) {
      for (const [id, ts] of this.seenMessageIds) {
        if (now - ts > SEEN_TTL_MS || this.seenMessageIds.size >= MAX_SEEN_IDS) {
          this.seenMessageIds.delete(id);
        }
        if (this.seenMessageIds.size < MAX_SEEN_IDS - 100) break;
      }
    }

    const existing = this.seenMessageIds.get(msgId);
    if (existing && now - existing < SEEN_TTL_MS) {
      return true;
    }
    this.seenMessageIds.set(msgId, now);
    return false;
  }

  enqueueForJid(jid, task) {
    const prev = this.userQueues.get(jid) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(task)
      .finally(() => {
        if (this.userQueues.get(jid) === next) {
          this.userQueues.delete(jid);
        }
      });
    this.userQueues.set(jid, next);
    return next;
  }

  async start() {
    if (this.startPromise) {
      return this.startPromise;
    }
    this.stopping = false;
    this.cancelReconnect();
    if (this.delayAbortController.signal.aborted) {
      this.delayAbortController = new AbortController();
    }
    this.startPromise = this._connect().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _connect() {
    if (this.sock) {
      this._teardownSocket();
    }

    this.status = 'connecting';
    this.lastError = null;
    let state;
    let saveCreds;

    if (getDbStatus().connected) {
      const mongoAuth = await useMongoAuthState({ sessionId: 'default' });
      state = mongoAuth.state;
      saveCreds = mongoAuth.saveCreds;
      this.clearMongoAuth = mongoAuth.clearAuth;
      this.authBackend = 'mongo';
      logger.info('Using MongoDB-backed WhatsApp auth state (persists across redeploys)');
    } else {
      await fs.mkdir(this.authDir, { recursive: true });
      const fileAuth = await useMultiFileAuthState(this.authDir);
      state = fileAuth.state;
      saveCreds = fileAuth.saveCreds;
      this.clearMongoAuth = null;
      this.authBackend = 'file';
      logger.warn('MongoDB offline; falling back to local file WhatsApp auth state');
    }

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not fetch latest WhatsApp Web version; using bundled default');
    }

    const sock = makeWASocket({
      version,
      auth: state,
      logger: waLogger,
      browser: Browsers.appropriate('EdgeExa Bot'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    this.sock = sock;

    sock.ev.on('creds.update', () => {
      if (this.sock === sock && this.connectedUser) {
        const updatedName = sock?.user?.name || sock?.authState?.creds?.me?.name || '';
        if (updatedName && updatedName !== this.connectedUser.name) {
          this.connectedUser.name = updatedName;
        }
      }
      saveCreds().catch((err) => {
        logger.error({ err: err.message }, 'Failed to save WhatsApp credentials');
      });
    });

    sock.ev.on('connection.update', (update) => {
      if (this.sock !== sock) return;
      this._handleConnectionUpdate(update).catch((err) => {
        logger.error({ err: err.message }, 'Error handling WhatsApp connection update');
      });
    });

    sock.ev.on('messages.upsert', (event) => {
      if (this.sock !== sock) return;
      if (event.type !== 'notify') return;
      for (const msg of event.messages || []) {
        this._handleIncomingMessage(sock, msg).catch((err) => {
          logger.error({ err: err.message, msgId: msg?.key?.id }, 'Failed to process WhatsApp message');
        });
      }
    });
  }

  async _handleConnectionUpdate(update) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        this.qrUpdatedAt = new Date().toISOString();
        this.status = 'qr';
        this.lastError = null;
        logger.info('New WhatsApp QR code generated; awaiting admin scan');
      } catch (err) {
        this.status = 'error';
        this.lastError = 'Failed to render QR code';
        logger.error({ err: err.message }, 'QR code generation failed');
      }
    }

    if (connection === 'open') {
      this.status = 'connected';
      this.qrDataUrl = null;
      this.qrUpdatedAt = null;
      this.lastError = null;
      this.reconnectAttempts = 0;

      const id = this.sock?.user?.id || '';
      const connectedPhone = jidToPhone(id ? jidNormalizedUser(id) : '');
      this.connectedUser = {
        id,
        phone: connectedPhone,
        name: this.sock?.user?.name || this.sock?.authState?.creds?.me?.name || '',
      };
      this.groupCache = { fetchedAt: 0, groups: [] };
      this._syncConnectedAccount(connectedPhone).catch((err) => {
        logger.warn({ err: err.message }, 'Connected account sync warning');
      });
      this.startExpirySweep();
      logger.info({ phone: this.connectedUser.phone }, 'WhatsApp session connected');
      return;
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMessage = lastDisconnect?.error?.message || 'Connection closed';
      this.qrDataUrl = null;
      this.qrUpdatedAt = null;
      this.connectedUser = null;
      this.groupCache = { fetchedAt: 0, groups: [] };

      if (this.stopping) {
        this.status = 'disconnected';
        return;
      }

      if (statusCode === DisconnectReason.loggedOut) {
        logger.warn('WhatsApp session logged out; clearing stored auth credentials');
        this.status = 'logged_out';
        this.lastError = 'Session logged out from WhatsApp. Click "Start / Generate QR" to log in again.';
        this._teardownSocket();
        await this.clearAuthDir();
        return;
      }

      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      const delayMs = isRestartRequired
        ? 1000
        : Math.min(2000 * 2 ** this.reconnectAttempts, MAX_BACKOFF_MS);

      this.reconnectAttempts = isRestartRequired ? 0 : this.reconnectAttempts + 1;
      this.status = 'disconnected';
      this.lastError = isRestartRequired ? null : errMessage;

      logger.warn({ statusCode, delayMs, attempt: this.reconnectAttempts }, 'WhatsApp disconnected; scheduling reconnect');
      this.cancelReconnect();
      this.reconnectTimer = setTimeout(() => {
        this.start().catch((err) => {
          this.status = 'error';
          this.lastError = err.message;
          logger.error({ err: err.message }, 'WhatsApp reconnect attempt failed');
        });
      }, delayMs);
    }
  }

  async _syncConnectedAccount(connectedPhone) {
    if (!connectedPhone || !getDbStatus().connected) return;

    const settings = await Settings.findOne({ key: 'default' })
      .select('lastConnectedPhone')
      .lean();
    const prevPhone = settings?.lastConnectedPhone || '';

    if (prevPhone && prevPhone !== connectedPhone) {
      // Clear stale active sessions from the previous WhatsApp account so the new
      // account never sends an expiry message to the previous account's chats.
      const now = new Date();
      const cleanupMs = this.config.sessionTtlHours * 60 * 60 * 1000;
      const resetRes = await Session.updateMany(
        { state: { $ne: 'NEW' } },
        {
          $set: {
            state: 'NEW',
            targetJid: '',
            sourceGroupJid: '',
            mentionJid: '',
            replyMode: 'dm',
            requirement: EMPTY_REQUIREMENT,
            matchedCandidateIds: [],
            selectedCandidateIds: [],
            emailTargetIds: [],
            includeInterviewSlots: false,
            preferredInterviewSlot: '',
            wantsCalendarInvite: null,
            extraEmails: [],
            savedEmail: '',
            navHistory: [],
            warnedAt: null,
            expiresAt: now,
            cleanupAt: new Date(now.getTime() + cleanupMs),
          },
        },
      );
      logger.info(
        { prevPhone, connectedPhone, resetSessions: resetRes.modifiedCount },
        'Switched WhatsApp account; reset stale active sessions',
      );
    }

    await Settings.findOneAndUpdate(
      { key: 'default' },
      { $set: { lastConnectedPhone: connectedPhone } },
      { upsert: true },
    );

    // One-time backfill for legacy GroupConfig docs saved without ownerPhone:
    // claim them ONLY if the group actually belongs to this connected account.
    const legacyCount = await GroupConfig.countDocuments({
      $or: [{ ownerPhone: '' }, { ownerPhone: { $exists: false } }],
    });
    if (legacyCount > 0 && this.status === 'connected' && this.sock) {
      try {
        const liveGroups = await this.fetchParticipatingGroups({ force: true });
        const liveJids = liveGroups.map((g) => g.jid);
        if (liveJids.length > 0) {
          await GroupConfig.updateMany(
            {
              jid: { $in: liveJids },
              $or: [{ ownerPhone: '' }, { ownerPhone: { $exists: false } }],
            },
            { $set: { ownerPhone: connectedPhone } },
          );
        }
      } catch (err) {
        logger.debug({ err: err.message }, 'Legacy group owner backfill skipped');
      }
    }
  }

  async _sendReplies({
    sock,
    targetJid,
    replies,
    quotedMsg,
    mentionJid,
    candidates,
    sessionSignal = null,
  }) {
    const baseOptions = quotedMsg ? { quoted: quotedMsg } : undefined;
    const mentionList = mentionJid && isGroupJid(targetJid) ? [mentionJid] : undefined;
    const combinedSignal = sessionSignal
      ? AbortSignal.any([this.delayAbortController.signal, sessionSignal])
      : this.delayAbortController.signal;

    let prevReplyType = '';
    for (const reply of replies) {
      if (this.stopping || this.sock !== sock || sessionSignal?.aborted) {
        return;
      }

      const isFollowUpText =
        (reply.type === 'text' || reply.type === 'reply_buttons') &&
        (prevReplyType === 'image' ||
          prevReplyType === 'full_list_image' ||
          prevReplyType === 'generated_snapshot');
      const waitMs = isFollowUpText ? 1500 : computeReplyDelayMs(reply);
      prevReplyType = reply.type;
      logger.debug(
        { jid: targetJid, replyType: reply.type, waitMs },
        'Applying reply delay before sending WhatsApp message',
      );

      try {
        await sock.sendPresenceUpdate('composing', targetJid);
      } catch (err) {
        logger.debug({ err: err.message }, 'Typing presence update failed');
      }

      try {
        await delay(waitMs, undefined, { signal: combinedSignal });
      } catch (err) {
        if (err?.name === 'AbortError') {
          return;
        }
        throw err;
      }

      if (this.stopping || this.sock !== sock || sessionSignal?.aborted) {
        return;
      }

      try {
        if (reply.type === 'full_list_image') {
          const subset =
            Array.isArray(reply.candidateIds) && reply.candidateIds.length > 0
              ? candidates.filter((c) =>
                  reply.candidateIds.map((id) => String(id).toUpperCase()).includes(String(c.candidateId).toUpperCase()),
                )
              : candidates;
          try {
            const pngBuffer = renderCandidateListPng(subset, {
              heading: reply.heading,
              page: reply.page || 0,
              pageSize: reply.pageSize || SNAPSHOT_PAGE_SIZE,
            });
            const prepared = await prepareWhatsAppImage(pngBuffer);
            // Send the Bench Snapshot table standalone (never as a quoted reply bubble)
            // with crisp jpegThumbnail + exact dimensions to avoid blurry chat-bubble previews.
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  ...prepared,
                  ...(reply.caption ? { caption: reply.caption } : {}),
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                undefined,
              ),
            );
          } catch (err) {
            logger.error({ err: err.message }, 'Failed to render/send full list PNG');
            const fallbackLines = subset
              .map(
                (c) =>
                  `• *${c.candidateId}* — ${c.title || c.roleLabel || 'Specialist'} | ${(c.modules || []).join(', ')} | ${c.serviceNowExperience || `${c.experienceYearsMin}+ yrs`}`,
              )
              .join('\n');
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  text: `${reply.heading || 'List All Bench Profiles'}\n\n${fallbackLines}\n\n${reply.caption || ''}`.trim(),
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          }
        } else if (reply.type === 'generated_snapshot') {
          const candidate = candidates.find(
            (c) => String(c.candidateId).toUpperCase() === String(reply.candidateId).toUpperCase(),
          );
          try {
            if (!candidate) throw new Error('Candidate not found in active pool');
            const pngBuffer = renderCandidateSnapshotPng(candidate);
            const prepared = await prepareWhatsAppImage(pngBuffer);
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  ...prepared,
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          } catch (err) {
            logger.error(
              { err: err.message, candidateId: reply.candidateId },
              'Failed to generate/send Profile Snapshot PNG on WhatsApp',
            );
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  text: `I'm unable to display the Profile for *${reply.candidateId}* right now. Our account associate will share it with you shortly.`,
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          }
        } else if (reply.type === 'image') {
          try {
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  image: { url: reply.url },
                  ...(reply.caption ? { caption: reply.caption } : {}),
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          } catch (err) {
            logger.error(
              { err: err.message, candidateId: reply.candidateId },
              'Failed to send candidate Profile Snapshot on WhatsApp',
            );
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  text: `I'm unable to display the Profile for *${reply.candidateId}* right now. Our account associate will share it with you shortly.`,
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          }
        } else if (reply.type === 'reply_buttons' && (reply.body || reply.text)) {
          const bodyText = String(reply.body || reply.text);
          const buttons = Array.isArray(reply.buttons)
            ? reply.buttons
                .filter((b) => b && b.id && b.text)
                .slice(0, 10)
                .map((b) => ({ id: String(b.id), text: String(b.text) }))
            : [];
          try {
            if (buttons.length === 0) {
              throw new Error('No reply buttons provided');
            }
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  replyButtons: {
                    body: bodyText,
                    ...(reply.footer ? { footer: String(reply.footer) } : {}),
                    buttons,
                  },
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          } catch (err) {
            logger.warn(
              { err: err.message, jid: targetJid },
              'Failed to send interactive replyButtons; falling back to plain text',
            );
            this._trackSentMessage(
              await sock.sendMessage(
                targetJid,
                {
                  text: String(reply.text || bodyText),
                  ...(mentionList ? { mentions: mentionList } : {}),
                },
                baseOptions,
              ),
            );
          }
        } else if (reply.type === 'text' && reply.text) {
          this._trackSentMessage(
            await sock.sendMessage(
              targetJid,
              {
                text: reply.text,
                ...(mentionList ? { mentions: mentionList } : {}),
              },
              baseOptions,
            ),
          );
        }
      } finally {
        try {
          await sock.sendPresenceUpdate('paused', targetJid);
        } catch {
          // Non-critical cleanup
        }
      }
    }
  }

  async _handleIntakeGroupMessage({
    sock,
    msg,
    remoteJid,
    rawParticipant,
    senderJid,
    phone,
    fromMe,
    text,
    mentioned,
    attachment,
    groupConfig,
  }) {
    const sessionKey = `${remoteJid}::${senderJid}`;
    const timeoutMs = (this.config.sessionTimeoutSeconds || 120) * 1000;
    const cleanupMs = this.config.sessionTtlHours * 60 * 60 * 1000;
    const senderPhoneDigits = normalizePhoneDigits(phone);
    const canUpload = isIntakeUploaderAllowed({
      groupConfig,
      senderPhoneDigits,
      fromMe,
    });

    const saveIntakeState = async (nextState) => {
      const now = Date.now();
      if (nextState === 'NEW') {
        await Session.findOneAndUpdate(
          { jid: sessionKey },
          {
            $set: {
              state: 'NEW',
              targetJid: '',
              mentionJid: '',
              sourceGroupJid: '',
              replyMode: 'group',
              warnedAt: null,
              expiresAt: new Date(now),
              cleanupAt: new Date(now + cleanupMs),
            },
          },
        );
        return;
      }
      await Session.findOneAndUpdate(
        { jid: sessionKey },
        {
          $set: {
            state: nextState,
            targetJid: remoteJid,
            mentionJid: fromMe ? '' : rawParticipant,
            sourceGroupJid: remoteJid,
            replyMode: 'group',
            warnedAt: null,
            expiresAt: new Date(now + timeoutMs),
            cleanupAt: new Date(now + cleanupMs),
          },
        },
        { upsert: true },
      );
    };

    const sendIntakeText = async (bodyText) => {
      if (this.stopping || this.sock !== sock) return;
      const intakeMention = !fromMe
        ? buildGroupMention({ mentionJid: senderJid, fallbackName: msg?.pushName })
        : { prefix: '', mentions: undefined };
      this._trackSentMessage(
        await sock.sendMessage(
          remoteJid,
          {
            text: `${intakeMention.prefix}${bodyText}`,
            ...(intakeMention.mentions ? { mentions: intakeMention.mentions } : {}),
          },
          { quoted: msg },
        ),
      );
    };

    // Serialize intake actions per group so rapid uploads cannot collide on dedupe or IDs.
    await this.enqueueForJid(remoteJid, async () => {
      if (this.stopping || this.sock !== sock) return;
      const now = Date.now();
      const existingSession = await Session.findOne({ jid: sessionKey }).lean();
      const activeState =
        existingSession &&
        INTAKE_STATES.has(existingSession.state) &&
        (!existingSession.expiresAt || existingSession.expiresAt.getTime() > now)
          ? existingSession.state
          : 'NEW';

      const activeCandidates = await Candidate.find({ active: true }).sort({ candidateId: 1 }).lean();

      const decision = handleIntakeMessage({
        sessionState: activeState,
        text,
        groupTriggered: mentioned,
        canUpload,
        attachmentKind: attachment.kind,
        candidates: activeCandidates,
      });

      if (decision.ignore) {
        return;
      }

      if (decision.action === 'INGEST_DOCUMENT') {
        if (attachment.fileLength && attachment.fileLength > MAX_CV_BYTES) {
          await saveIntakeState('INTAKE_AWAITING_CV');
          await sendIntakeText(
            '⚠️ File exceeds the *10 MB* limit. Please send a smaller *PDF (.pdf)* or *Word (.docx)* file.',
          );
          return;
        }

        await sendIntakeText('⏳ Processing CV, please wait a moment…');

        let buffer;
        try {
          buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            {
              logger: waLogger,
              reuploadRequest: sock.updateMediaMessage,
            },
          );
        } catch (err) {
          logger.error({ err: err.message, remoteJid }, 'Failed to download CV from WhatsApp intake group');
          await saveIntakeState('INTAKE_AWAITING_CV');
          await sendIntakeText('⚠️ Could not download the file from WhatsApp. Please try sending it again.');
          return;
        }

        if (!Buffer.isBuffer(buffer) || buffer.length > MAX_CV_BYTES) {
          await saveIntakeState('INTAKE_AWAITING_CV');
          await sendIntakeText(
            buffer?.length > MAX_CV_BYTES
              ? '⚠️ File exceeds the *10 MB* limit. Please send a smaller PDF or Word (.docx) file.'
              : buildIntakeWrongFileText(),
          );
          return;
        }

        const result = await ingestCvForNewCandidate({
          buffer,
          filename: attachment.fileName || 'resume.pdf',
          geminiConfig: this.config.gemini || {},
          active: true,
        });

        if (result.status === 'duplicate') {
          await saveIntakeState('INTAKE_MENU');
          await sendIntakeText(
            `${formatDuplicateMessage(result.duplicate, { forWhatsApp: true })}\n\n${buildIntakeMenuText()}`,
          );
          return;
        }

        if (result.status === 'invalid' || result.status === 'error') {
          await saveIntakeState('INTAKE_AWAITING_CV');
          await sendIntakeText(`⚠️ ${result.error}`);
          return;
        }

        await saveIntakeState('INTAKE_SNAPSHOT_LOOKUP');
        await sendIntakeText(buildIntakeCreatedText(result.candidate));
        return;
      }

      await saveIntakeState(decision.nextState);
      if (Array.isArray(decision.replies) && decision.replies.length > 0) {
        const replyController = this._createSessionAbortController(sessionKey);
        try {
          await this._sendReplies({
            sock,
            targetJid: remoteJid,
            replies: decision.replies,
            quotedMsg: msg,
            mentionJid: fromMe ? null : rawParticipant,
            candidates: activeCandidates,
            sessionSignal: replyController.signal,
          });
        } finally {
          if (this.sessionAbortControllers.get(sessionKey) === replyController) {
            this.sessionAbortControllers.delete(sessionKey);
          }
        }
      }
    });
  }

  async _handleIncomingMessage(sock, msg) {
    const remoteJid = msg?.key?.remoteJid;
    if (!remoteJid) {
      return;
    }

    const fromGroup = isGroupJid(remoteJid);
    if (!fromGroup && !isDirectUserJid(remoteJid)) {
      return;
    }

    const msgId = msg?.key?.id;
    const fromMe = Boolean(msg?.key?.fromMe);
    if (fromMe && (!fromGroup || (msgId && this.sentBotMessageIds.has(msgId)))) {
      return;
    }
    if (this.markSeen(msgId)) {
      return;
    }

    const attachment = fromGroup ? extractAttachmentInfo(msg.message) : { kind: 'none' };
    const rawText = extractIncomingText(msg.message).trim();
    const botBareIds = fromGroup ? getBotBareIds(sock) : [];
    const resolvedMentions = fromGroup ? await resolveMentionedJids(msg.message, sock) : [];
    const mentioned = fromGroup ? isBotInResolvedMentions(resolvedMentions, botBareIds) : false;
    if (!rawText && !mentioned && attachment.kind === 'none') {
      return;
    }
    const botMentionNumericIds = mentioned
      ? [
          ...new Set([
            ...getBotNumericIds(sock),
            ...resolvedMentions
              .filter(({ raw, resolved }) => botBareIds.includes(raw) || botBareIds.includes(resolved))
              .flatMap(({ raw, resolved }) => [raw, resolved])
              .map((id) => (id ? id.split('@')[0] : ''))
              .filter(Boolean),
          ]),
        ]
      : [];
    const text = fromGroup && mentioned ? stripMentionIds(rawText, botMentionNumericIds) : rawText;

    const pushName = String(msg?.pushName || '').trim().slice(0, 120);

    // Resolve sender identity cleanly (prefer @s.whatsapp.net alt JID when available).
    const rawParticipant = fromGroup
      ? msg?.key?.participant || (fromMe ? sock?.user?.id || '' : '')
      : remoteJid;
    const altParticipant = fromGroup ? msg?.key?.participantAlt : msg?.key?.remoteJidAlt;
    if (!rawParticipant) {
      return;
    }
    let resolvedAltJid =
      typeof altParticipant === 'string' && altParticipant.endsWith('@s.whatsapp.net')
        ? normalizeBareId(altParticipant)
        : '';
    if (!resolvedAltJid && rawParticipant.endsWith('@lid')) {
      try {
        const mappedPn = await sock.signalRepository?.lidMapping?.getPNForLID?.(rawParticipant);
        const normalizedPn = mappedPn ? normalizeBareId(mappedPn) : '';
        if (normalizedPn.endsWith('@s.whatsapp.net')) {
          resolvedAltJid = normalizedPn;
        }
      } catch (err) {
        logger.warn({ err: err.message, rawParticipant }, 'Failed to resolve PN for LID participant');
      }
    }
    const senderJid = resolvedAltJid || rawParticipant;
    const phone = jidToPhone(rawParticipant, resolvedAltJid);

    // In groups, ignore silently when DB is offline (never spam unconfigured groups).
    if (!getDbStatus().connected) {
      if (!fromMe && !fromGroup && matchesDmWakeWord(text, this.config.wakeWords)) {
        await sock.sendMessage(remoteJid, {
          text: 'Our service is temporarily unavailable. Please try again in a moment.',
        });
      }
      return;
    }

    let groupConfig = null;
    let sessionKey = senderJid;
    let targetReplyJid = remoteJid;
    let replyMode = 'dm';
    let sendDmRedirectNotice = false;
    let explicitlyTriggeredInGroup = false;

    const ownerPhone = this.connectedUser?.phone || '';

    if (fromGroup) {
      if (!ownerPhone) {
        return;
      }
      groupConfig = await GroupConfig.findOne({ ownerPhone, jid: remoteJid }).lean();
      if (!groupConfig || !groupConfig.enabled) {
        return;
      }

      // Dedicated internal HR / CV Intake group (no spokesperson, no leads, no client flow).
      if (groupConfig.mode === 'intake') {
        await this._handleIntakeGroupMessage({
          sock,
          msg,
          remoteJid,
          rawParticipant,
          senderJid,
          phone,
          fromMe,
          text,
          mentioned,
          attachment,
          groupConfig,
        });
        return;
      }

      // Client groups strictly ignore bot's own messages and captionless media.
      if (fromMe || (!rawText && !mentioned)) {
        return;
      }

      // Groups are strictly @tag-only and always reply inside the group.
      explicitlyTriggeredInGroup = mentioned;
      replyMode = 'group';

      if (replyMode === 'dm') {
        if (!explicitlyTriggeredInGroup) {
          return;
        }
        targetReplyJid = senderJid;
        sessionKey = senderJid;
        sendDmRedirectNotice = true;
      } else {
        targetReplyJid = remoteJid;
        sessionKey = `${remoteJid}::${senderJid}`;
        if (!explicitlyTriggeredInGroup) {
          // Allow follow-up replies ("1", "2", "EMP-103", slot, email) without re-tagging
          // only while this sender already has an active session in this group.
          const existingGroupSession = await Session.findOne({
            jid: sessionKey,
            state: { $ne: 'NEW' },
            expiresAt: { $gt: new Date() },
          })
            .select('_id state')
            .lean();
          if (!existingGroupSession) {
            const isLateExtend =
              parseExtendCommand(text, { allowBareMinutes: false })?.action === 'extend';
            if (!isLateExtend) {
              return;
            }
            const recentlyEnded = await Session.findOne({
              jid: sessionKey,
              expiresAt: { $gt: new Date(Date.now() - LATE_EXTEND_NOTICE_MS) },
            })
              .select('_id')
              .lean();
            if (!recentlyEnded) {
              return;
            }
          } else {
            const allowBareZeroClose =
              existingGroupSession.state !== 'MAIN_MENU' &&
              existingGroupSession.state !== 'GROUP_MENU';
            if (
              parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose })?.action ===
              'close'
            ) {
              this._preemptSessionReplies(sessionKey);
            }
          }
        }
      }
    }

    // In DMs, also preempt any queued stale reply when the user sends explicit abort/0.
    if (!fromGroup) {
      const mightAbort =
        parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose: true })?.action ===
        'close';
      if (mightAbort) {
        const currentDmSession = await Session.findOne({
          jid: sessionKey,
          state: { $ne: 'NEW' },
          expiresAt: { $gt: new Date() },
        })
          .select('state')
          .lean();
        if (currentDmSession) {
          const allowBareZeroClose =
            currentDmSession.state !== 'MAIN_MENU' && currentDmSession.state !== 'GROUP_MENU';
          if (
            parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose })?.action ===
            'close'
          ) {
            this._preemptSessionReplies(sessionKey);
          }
        }
      }
    }

    await this.enqueueForJid(sessionKey, async () => {
      const now = Date.now();
      const timeoutMs = (this.config.sessionTimeoutSeconds || 120) * 1000;
      const cleanupMs = this.config.sessionTtlHours * 60 * 60 * 1000;

      const existingSession = await Session.findOne({ jid: sessionKey }).lean();
      const activeSession =
        existingSession &&
        existingSession.state !== 'NEW' &&
        (!existingSession.expiresAt || existingSession.expiresAt.getTime() > now)
          ? existingSession
          : null;

      // Group chatter / cross-reply / other-member @tag guard:
      // protect active group sessions from unrelated team messages without advancing state.
      const isInteractiveReply = Boolean(getInteractiveResponse(msg.message));
      const isSessionPaused = Boolean(
        activeSession?.pausedUntil && new Date(activeSession.pausedUntil).getTime() > now,
      );
      if (
        fromGroup &&
        replyMode === 'group' &&
        isSessionPaused &&
        !explicitlyTriggeredInGroup &&
        !isInteractiveReply
      ) {
        const allowBareZeroClose =
          activeSession.state !== 'MAIN_MENU' && activeSession.state !== 'GROUP_MENU';
        const isExplicitAbort =
          parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose })?.action ===
          'close';
        if (!isExplicitAbort) {
          // Silently ignore untagged group messages while this user's session is paused.
          return;
        }
      }

      if (
        fromGroup &&
        replyMode === 'group' &&
        activeSession &&
        !isSessionPaused &&
        !explicitlyTriggeredInGroup &&
        !isInteractiveReply
      ) {
        const allowBareZeroClose =
          activeSession.state !== 'MAIN_MENU' && activeSession.state !== 'GROUP_MENU';
        const isExplicitAbort =
          parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose })?.action ===
          'close';

        if (!isExplicitAbort) {
          const taggedOtherMember = hasOtherMemberMention({
            mentionedJids: resolvedMentions.map((m) => m.resolved || m.raw),
            botBareIds,
          });
          // If the user explicitly @tagged another team member, stay completely silent.
          if (taggedOtherMember) {
            return;
          }

          let quotedOtherMember = false;
          const quotedStanzaId = extractQuotedStanzaId(msg.message);
          const quotedRaw = extractQuotedParticipant(msg.message);
          if (quotedStanzaId && this.sentBotMessageIds.has(quotedStanzaId)) {
            quotedOtherMember = false;
          } else if (quotedRaw) {
            const quotedResolved = await resolveJidWithLidMap(quotedRaw, sock);
            const senderIdsToCheck =
              quotedRaw.endsWith('@lid') && rawParticipant.endsWith('@lid')
                ? [senderJid, rawParticipant]
                : [senderJid];
            const isSelfQuote = senderIdsToCheck.some(
              (id) =>
                normalizeBareId(id) === normalizeBareId(quotedResolved) ||
                normalizeBareId(id) === normalizeBareId(quotedRaw),
            );
            const isRawBotQuote =
              !botBareIds.includes(normalizeBareId(quotedRaw)) ? false : true;
            quotedOtherMember =
              !isSelfQuote &&
              !isRawBotQuote &&
              isCrossReplyToOtherMember({
                quotedParticipant: quotedResolved,
                quotedStanzaId,
                sentBotMessageIds: this.sentBotMessageIds,
                senderJid,
                botBareIds,
                botPhoneDigits: ownerPhone,
              });
          }

          let unusualChatter = false;
          if (!quotedOtherMember) {
            let knownModules = [];
            if (activeSession.state === 'AWAITING_REQUIREMENT') {
              const scopedForCheck = await getScopedCandidates(groupConfig);
              knownModules = scopedForCheck.flatMap((c) =>
                Array.isArray(c.modules) ? c.modules : [],
              );
            }
            unusualChatter = isLikelyGroupChatter(text, activeSession.state, {
              wakeWords: this.config.wakeWords,
              allowBareMinutes: Boolean(activeSession.warnedAt),
              poolIds:
                Array.isArray(activeSession.selectedCandidateIds) &&
                activeSession.selectedCandidateIds.length > 0
                  ? activeSession.selectedCandidateIds
                  : activeSession.matchedCandidateIds || [],
              knownModules,
            });
          }

          if (quotedOtherMember || unusualChatter) {
            const lastWarnTs = this.chatterWarnedAt.get(sessionKey) || 0;
            if (now - lastWarnTs < CHATTER_WARNING_COOLDOWN_MS) {
              return;
            }
            this._setBoundedMap(this.chatterWarnedAt, sessionKey, now);
            const unwrappedForLog = unwrapMessageContent(msg.message);
            logger.info(
              {
                jid: remoteJid,
                state: activeSession.state,
                reason: quotedOtherMember ? 'quoted_other' : 'unusual_chatter',
                msgType: unwrappedForLog?.type || 'unknown',
                textLen: text.length,
              },
              'Group chatter warning triggered',
            );
            const chatterMention = buildGroupMention({
              mentionJid: senderJid,
              fallbackName: pushName,
            });
            const stepHint = getStepHintForChatter(activeSession.state);
            const leadLine = quotedOtherMember
              ? `${chatterMention.prefix}It looks like you're chatting with another team member. Would you like to pause or end this session?`
              : `${chatterMention.prefix}That message doesn't match the current step. You can reply with your command again, or pause/end this session.`;
            const warningText = [
              leadLine,
              '• Reply *pause* to pause this session for 10 minutes',
              '• Reply *end* to close this session',
              `• Or continue replying directly: _${stepHint}_`,
            ].join('\n');
            const warningBody = [
              leadLine,
              '_(Or just reply directly to continue.)_',
            ].join('\n');
            try {
              try {
                this._trackSentMessage(
                  await sock.sendMessage(
                    remoteJid,
                    {
                      replyButtons: {
                        body: warningBody,
                        buttons: [
                          { id: 'pause', text: '⏸️ Pause 10 min' },
                          { id: 'end', text: '❌ Exit' },
                        ],
                      },
                      ...(chatterMention.mentions ? { mentions: chatterMention.mentions } : {}),
                    },
                    { quoted: msg },
                  ),
                );
              } catch (btnErr) {
                logger.warn(
                  { err: btnErr.message, jid: remoteJid },
                  'Group chatter warning replyButtons failed; falling back to plain text',
                );
                this._trackSentMessage(
                  await sock.sendMessage(
                    remoteJid,
                    {
                      text: warningText,
                      ...(chatterMention.mentions ? { mentions: chatterMention.mentions } : {}),
                    },
                    { quoted: msg },
                  ),
                );
              }
            } catch (err) {
              logger.warn({ err: err.message, jid: remoteJid }, 'Failed to send group chatter warning');
            }
            return;
          }
        }
      }

      // If a DM reply continues a session that started inside a group (replyMode='dm')
      // or a user chose a group in AWAITING_DM_GROUP_CHOICE, preserve that group's scope.
      const phoneDigits = normalizePhoneDigits(phone);
      let effectiveGroupConfig = groupConfig;
      let dmScopeOverride = null;
      let dmDefaultSpokespersonId = null;
      let dmGroupEntryTrigger = explicitlyTriggeredInGroup;
      let dmWakeTriggered = false;
      let effectiveActiveSession = activeSession;
      let effectiveInputText = text;

      if (!fromGroup) {
        const [dmSettings, dmAccessDoc, repForDm] = await Promise.all([
          getDmSettings(),
          phoneDigits ? DmAccess.findOne({ phoneDigits }).lean() : Promise.resolve(null),
          getRepresentativeContact(this.config.rep),
        ]);
        dmDefaultSpokespersonId = dmSettings.dmSpokespersonId || null;

        // Shared rate-limited queue reply for both PENDING and BLOCKED (identical wording + 5-min burst limit).
        const sendRateLimitedQueueReply = async () => {
          const check = evaluateDmStatusCheck({
            dmAccessDoc,
            now: new Date(now),
          });
          if (check.shouldPersist && phoneDigits) {
            await DmAccess.findOneAndUpdate(
              { phoneDigits, status: { $in: ['PENDING', 'BLOCKED'] } },
              {
                $set: {
                  statusCheckDate: check.dateKey,
                  statusCheckCount: check.nextCount,
                  statusCheckTimestamps: check.timestamps,
                },
              },
            );
          }
          if (check.action === 'silent') {
            return;
          }
          const queueReply =
            check.action === 'limit_reached'
              ? buildDmStatusLimitBlockedReply()
              : buildDmQueueReply();
          await this._sendReplies({
            sock,
            targetJid: targetReplyJid,
            replies: [queueReply],
            quotedMsg: null,
            mentionJid: null,
            candidates: [],
          });
        };

        // Explicit admin block always takes effect immediately, even mid-session.
        if (dmAccessDoc?.status === 'BLOCKED') {
          if (existingSession) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'NEW',
                  targetJid: '',
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: [],
                  dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                  replyMode: 'dm',
                  requirement: EMPTY_REQUIREMENT,
                  matchedCandidateIds: [],
                  snapshotPage: 0,
                  selectedCandidateIds: [],
                  emailTargetIds: [],
                  includeInterviewSlots: false,
                  preferredInterviewSlot: '',
                  wantsCalendarInvite: null,
                  extraEmails: [],
                  savedEmail: '',
                  navHistory: [],
                  pausedUntil: null,
                  pendingResumeChoice: false,
                  extendCount: 0,
                  pendingOtpEmail: '',
                  warnedAt: null,
                  expiresAt: new Date(now),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
          }
          // Blocked accounts receive zero bot replies.
          logger.debug({ phoneDigits }, 'Silently dropped DM from blocked account');
          return;
        }

        // Edge Case 1 continuation: unknown DM user must provide Name, Professional Email ID, and Query (all mandatory).
        if (activeSession?.state === 'AWAITING_DM_ACCESS_QUERY') {
          const isAbort =
            parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose: true })
              ?.action === 'close';
          if (isAbort) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'NEW',
                  targetJid: '',
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: [],
                  dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                  warnedAt: null,
                  expiresAt: new Date(now),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [
                {
                  type: 'text',
                  text: `🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Send *${this.config.wakeWords?.[0] || 'edgeexa'}* anytime to reconnect._`,
                },
              ],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          const parsedAccess = parseDmAccessRequestInput(text, activeSession.dmAccessDraft, {
            wakeWords: this.config.wakeWords,
          });
          if (!parsedAccess.complete) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  dmAccessDraft: parsedAccess.draft,
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [buildDmAccessMissingDetailsReply(parsedAccess)],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          const { name: reqName, email: reqEmail, query: cleanQuery } = parsedAccess.draft;
          const otpOwnerKey = phoneDigits || senderJid;

          const dnsCheck = await validateEmailForOtp(reqEmail);
          if (!dnsCheck.ok) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  dmAccessDraft: { name: reqName, email: '', query: cleanQuery },
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [
                buildDmAccessMissingDetailsReply({
                  draft: { name: reqName, email: '', query: cleanQuery },
                  missing: ['email'],
                  rejectedEmailMessage: dnsCheck.message,
                }),
              ],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          if (await this._isEmailVerified(otpOwnerKey, dnsCheck.email)) {
            await this._finalizeDmAccessRequest({
              sock,
              sessionKey,
              targetReplyJid,
              phone,
              phoneDigits,
              senderJid,
              pushName,
              reqName,
              reqEmail: dnsCheck.email,
              cleanQuery,
              dmSettings,
              repForDm,
              now,
              cleanupMs,
            });
            return;
          }

          const otpIssue = await this._issueAndSendEmailOtp({
            ownerKey: otpOwnerKey,
            email: dnsCheck.email,
            purpose: 'dm_access',
          });
          if (!otpIssue.sent) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  dmAccessDraft: { name: reqName, email: dnsCheck.email, query: cleanQuery },
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [{ type: 'text', text: otpIssue.error }],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          await Session.findOneAndUpdate(
            { jid: sessionKey },
            {
              $set: {
                state: 'AWAITING_DM_ACCESS_OTP',
                dmAccessDraft: { name: reqName, email: dnsCheck.email, query: cleanQuery },
                pendingOtpEmail: dnsCheck.email,
                warnedAt: null,
                expiresAt: new Date(now + OTP_TTL_MS),
                cleanupAt: new Date(now + cleanupMs),
              },
            },
          );
          await this._sendReplies({
            sock,
            targetJid: targetReplyJid,
            replies: [otpIssue.reply],
            quotedMsg: null,
            mentionJid: null,
            candidates: [],
          });
          return;
        }

        // Edge Case 1 OTP verification: finalize DM access request only after email OTP succeeds.
        if (activeSession?.state === 'AWAITING_DM_ACCESS_OTP') {
          const lowerOtpInput = text.trim().toLowerCase();
          const isAbort =
            parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose: true })
              ?.action === 'close';
          if (isAbort) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'NEW',
                  targetJid: '',
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: [],
                  dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                  pendingOtpEmail: '',
                  extendCount: 0,
                  warnedAt: null,
                  expiresAt: new Date(now),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [
                {
                  type: 'text',
                  text: `🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Send *${this.config.wakeWords?.[0] || 'edgeexa'}* anytime to reconnect._`,
                },
              ],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          const draft = activeSession.dmAccessDraft || EMPTY_DM_ACCESS_DRAFT;
          const otpEmail = String(activeSession.pendingOtpEmail || draft.email || '').trim().toLowerCase();
          const otpOwnerKey = phoneDigits || senderJid;

          if (lowerOtpInput === 'change' || lowerOtpInput === 'change email' || lowerOtpInput === 'edit' || lowerOtpInput === 'back') {
            const nextDraft = { name: draft.name || '', email: '', query: draft.query || '' };
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'AWAITING_DM_ACCESS_QUERY',
                  dmAccessDraft: nextDraft,
                  pendingOtpEmail: '',
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [buildDmAccessMissingDetailsReply({ draft: nextDraft, missing: ['email'] })],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          if (lowerOtpInput === 'resend' || lowerOtpInput === 'resend otp') {
            const resent = await this._issueAndSendEmailOtp({
              ownerKey: otpOwnerKey,
              email: otpEmail,
              purpose: 'dm_access',
            });
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [resent.sent ? resent.reply : { type: 'text', text: resent.error }],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          const otpCode = extractOtpCode(text);
          if (!otpCode) {
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [buildEmailOtpPromptReply({ email: otpEmail, purpose: 'dm_access' })],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          const verified = await this._verifyEmailOtp(otpOwnerKey, otpEmail, otpCode);
          if (!verified.ok) {
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [
                {
                  type: 'reply_buttons',
                  body: verified.message,
                  text: `${verified.message}\n\n• *resend* — Resend OTP\n• *change* — Change Email\n• *end* — Exit`,
                  buttons: [
                    { id: 'resend', text: '🔄 Resend OTP' },
                    { id: 'change', text: '✏️ Change Email' },
                    { id: 'end', text: '❌ Exit' },
                  ],
                },
              ],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          await this._finalizeDmAccessRequest({
            sock,
            sessionKey,
            targetReplyJid,
            phone,
            phoneDigits,
            senderJid,
            pushName,
            reqName: draft.name || '',
            reqEmail: otpEmail,
            cleanQuery: draft.query || '',
            dmSettings,
            repForDm,
            now,
            cleanupMs,
          });
          return;
        }

        // Edge Case 2 continuation: multi-group member picking which client group they mean.
        if (activeSession?.state === 'AWAITING_DM_GROUP_CHOICE') {
          const isAbort =
            parseExtendCommand(text, { allowBareMinutes: false, allowBareZeroClose: true })
              ?.action === 'close';
          if (isAbort) {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'NEW',
                  targetJid: '',
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: [],
                  warnedAt: null,
                  expiresAt: new Date(now),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [
                {
                  type: 'text',
                  text: `🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Send *${this.config.wakeWords?.[0] || 'edgeexa'}* anytime to reconnect._`,
                },
              ],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          const optionJids = Array.isArray(activeSession.dmGroupOptionJids)
            ? activeSession.dmGroupOptionJids
            : [];
          const optionDocs =
            ownerPhone && optionJids.length > 0
              ? await GroupConfig.find({
                  ownerPhone,
                  jid: { $in: optionJids },
                  mode: { $ne: 'intake' },
                  enabled: true,
                }).lean()
              : [];
          const docMap = new Map(optionDocs.map((d) => [d.jid, d]));
          const orderedOptions = optionJids.map((jid) => docMap.get(jid)).filter(Boolean);
          const chosen = pickDmGroupOption(text, orderedOptions);
          if (!chosen) {
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [buildDmGroupChoiceReply({ groups: orderedOptions, isRetry: true })],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }

          effectiveGroupConfig = chosen;
          dmGroupEntryTrigger = true;
          effectiveActiveSession = null;
          effectiveInputText = '';
        } else if (activeSession?.sourceGroupJid && ownerPhone) {
          effectiveGroupConfig = await GroupConfig.findOne({
            ownerPhone,
            jid: activeSession.sourceGroupJid,
            mode: { $ne: 'intake' },
          }).lean();
        } else if (!activeSession) {
          // Trigger DM flow on configured wake words or greetings (hi/hello/hey) only.
          if (!matchesDmWakeWord(text, this.config.wakeWords)) {
            return;
          }
          const matchingGroups = ownerPhone
            ? await this.findEnabledClientGroupsForPhone(phoneDigits, ownerPhone)
            : [];
          const access = resolveDmAccess({
            dmAccessDoc,
            matchingGroups,
          });
          if (access.mode === 'blocked') {
            logger.debug({ phoneDigits }, 'Silently dropped DM from blocked account');
            return;
          }
          if (access.mode === 'query_gate') {
            if (access.alreadyPending) {
              await sendRateLimitedQueueReply();
              return;
            }
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'AWAITING_DM_ACCESS_QUERY',
                  targetJid: targetReplyJid,
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: [],
                  dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                  replyMode: 'dm',
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
              { upsert: true },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [buildDmAccessQueryPromptReply({ alreadyPending: false })],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }
          const upsertGroupAutoAccess = async (groupConfigs) => {
            if (!phoneDigits || !Array.isArray(groupConfigs) || groupConfigs.length === 0) return;
            // Never overwrite an explicit manual approval/block override.
            if (
              dmAccessDoc?.status === 'BLOCKED' ||
              (dmAccessDoc?.status === 'APPROVED' &&
                dmAccessDoc.approvalSource !== 'GROUP_AUTO' &&
                dmAccessDoc.approvalSource !== 'OPEN_DM')
            ) {
              return;
            }
            const groupNames = [
              ...new Set(groupConfigs.map((g) => String(g.name || 'Unnamed Group').trim()).filter(Boolean)),
            ];
            const groupJids = [...new Set(groupConfigs.map((g) => String(g.jid || '').trim()).filter(Boolean))];
            try {
              await DmAccess.findOneAndUpdate(
                { phoneDigits, status: { $ne: 'BLOCKED' } },
                {
                  $set: {
                    phoneDigits,
                    phone: formatPhoneDisplay(phoneDigits),
                    ...(pushName && !dmAccessDoc?.name ? { name: pushName } : {}),
                    status: 'APPROVED',
                    approvalSource: 'GROUP_AUTO',
                    sourceGroupNames: groupNames,
                    sourceGroupJids: groupJids,
                    statusCheckCount: 0,
                    statusCheckDate: '',
                    statusCheckTimestamps: [],
                  },
                },
                { upsert: true },
              );
            } catch (err) {
              // Ignore E11000 race if Admin blocked the same phone concurrently.
              if (err?.code !== 11000) throw err;
            }
          };

          if (access.mode === 'group_select') {
            await upsertGroupAutoAccess(access.groups);
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'AWAITING_DM_GROUP_CHOICE',
                  targetJid: targetReplyJid,
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: access.groups.slice(0, 9).map((g) => g.jid),
                  dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                  replyMode: 'dm',
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
              { upsert: true },
            );
            await this._sendReplies({
              sock,
              targetJid: targetReplyJid,
              replies: [buildDmGroupChoiceReply({ groups: access.groups })],
              quotedMsg: null,
              mentionJid: null,
              candidates: [],
            });
            return;
          }
          if (access.mode === 'group_scoped') {
            await upsertGroupAutoAccess([access.groupConfig]);
            effectiveGroupConfig = access.groupConfig;
            dmGroupEntryTrigger = true;
          } else if (access.mode === 'approved') {
            dmWakeTriggered = true;
            dmScopeOverride = {
              showAllCandidates: access.dmAccessDoc.showAllCandidates !== false,
              assignedCandidateIds: access.dmAccessDoc.assignedCandidateIds || [],
              spokespersonId: access.dmAccessDoc.spokespersonId || dmDefaultSpokespersonId,
              ccEmails: access.dmAccessDoc.ccEmails || [],
            };
          }
        } else if (
          dmAccessDoc?.status === 'APPROVED' &&
          dmAccessDoc.approvalSource !== 'GROUP_AUTO' &&
          dmAccessDoc.approvalSource !== 'OPEN_DM'
        ) {
          dmScopeOverride = {
            showAllCandidates: dmAccessDoc.showAllCandidates !== false,
            assignedCandidateIds: dmAccessDoc.assignedCandidateIds || [],
            spokespersonId: dmAccessDoc.spokespersonId || dmDefaultSpokespersonId,
            ccEmails: dmAccessDoc.ccEmails || [],
          };
        }
      }

      const [candidates, rep, groupMenuMessage, savedClient, marketMaskPolicy] = await Promise.all([
        getScopedCandidates(effectiveGroupConfig || dmScopeOverride),
        getRepresentativeContact(this.config.rep),
        effectiveGroupConfig ? getGroupMenuMessage() : Promise.resolve(''),
        phoneDigits
          ? Client.findOne({ phoneDigits }).select('email').lean()
          : Promise.resolve(null),
        getMarketMaskPolicy(),
      ]);

      // All client-facing WhatsApp messages & generated snapshots strictly use Market-masked views.
      const clientCandidates = candidates.map((c) => maskCandidateForMarket(c, marketMaskPolicy));
      const otpOwnerKey = phoneDigits || senderJid;

      // Handle active primary Email OTP verification for BOTH Group and DM flows before handleBotMessage.
      if (effectiveActiveSession?.state === 'AWAITING_EMAIL_OTP') {
        const lowerOtp = effectiveInputText.trim().toLowerCase();
        const quoted = fromGroup && replyMode === 'group' ? msg : null;
        const mention =
          fromGroup && replyMode === 'group' && senderJid.endsWith('@s.whatsapp.net')
            ? senderJid
            : null;
        const sendOtpReplies = async (list) => {
          await this._sendReplies({
            sock,
            targetJid: targetReplyJid,
            replies: list,
            quotedMsg: quoted,
            mentionJid: mention,
            candidates: clientCandidates,
          });
        };

        const isAbort =
          parseExtendCommand(effectiveInputText, { allowBareMinutes: false, allowBareZeroClose: true })
            ?.action === 'close';
        if (isAbort || lowerOtp === 'menu' || lowerOtp === 'main menu') {
          const delegated = handleBotMessage({
            session: { ...effectiveActiveSession, state: 'AWAITING_EMAIL' },
            text: isAbort ? 'end' : 'menu',
            candidates: clientCandidates,
            config: {
              rep,
              wakeWords: this.config.wakeWords,
              showNameInSummary: this.config.showNameInSummary,
              maxProfilesPerSearch: this.config.maxProfilesPerSearch,
              savedClientEmail: savedClient?.email || '',
              groupTriggered: dmGroupEntryTrigger,
              dmTriggered: dmWakeTriggered,
              isGroupSession: Boolean(effectiveGroupConfig),
              groupName: effectiveGroupConfig?.name || '',
              groupMenuMessage,
              senderPhone: phoneDigits,
              nowMs: now,
            },
          });
          if (delegated.nextSession.state === 'NEW') {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: 'NEW',
                  targetJid: '',
                  mentionJid: '',
                  sourceGroupJid: '',
                  dmGroupOptionJids: [],
                  dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                  pendingOtpEmail: '',
                  extendCount: 0,
                  warnedAt: null,
                  expiresAt: new Date(now),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
          } else {
            await Session.findOneAndUpdate(
              { jid: sessionKey },
              {
                $set: {
                  state: delegated.nextSession.state,
                  pendingOtpEmail: '',
                  navHistory: delegated.nextSession.navHistory || [],
                  warnedAt: null,
                  expiresAt: new Date(now + timeoutMs),
                  cleanupAt: new Date(now + cleanupMs),
                },
              },
            );
          }
          await sendOtpReplies(delegated.replies);
          return;
        }

        const pendingEmail = String(effectiveActiveSession.pendingOtpEmail || '').trim().toLowerCase();

        if (lowerOtp === 'back' || lowerOtp === 'change' || lowerOtp === 'change email' || lowerOtp === 'edit') {
          await Session.findOneAndUpdate(
            { jid: sessionKey },
            {
              $set: {
                state: 'AWAITING_EMAIL',
                pendingOtpEmail: '',
                savedEmail: '',
                warnedAt: null,
                expiresAt: new Date(now + timeoutMs),
                cleanupAt: new Date(now + cleanupMs),
              },
            },
          );
          await sendOtpReplies([
            {
              type: 'reply_buttons',
              body: "✏️ Please type the email address you'd like me to use.",
              text: "✏️ Please type the email address you'd like me to use.\n\n• *back* — Back\n• *menu* — Main Menu\n• *end* — End Session",
              buttons: NAV_BUTTONS,
            },
          ]);
          return;
        }

        if (lowerOtp === 'resend' || lowerOtp === 'resend otp') {
          const resent = await this._issueAndSendEmailOtp({
            ownerKey: otpOwnerKey,
            email: pendingEmail,
            purpose: 'primary',
          });
          await sendOtpReplies([resent.sent ? resent.reply : { type: 'text', text: resent.error }]);
          return;
        }

        const otpCode = extractOtpCode(effectiveInputText);
        if (!otpCode) {
          await sendOtpReplies([
            buildEmailOtpPromptReply({ email: pendingEmail, purpose: 'primary' }),
          ]);
          return;
        }

        const verified = await this._verifyEmailOtp(otpOwnerKey, pendingEmail, otpCode);
        if (!verified.ok) {
          await sendOtpReplies([
            {
              type: 'reply_buttons',
              body: verified.message,
              text: `${verified.message}\n\n• *resend* — Resend OTP\n• *change* — Change Email\n• *back* — Back\n• *menu* — Main Menu\n• *end* — Exit`,
              buttons: [
                { id: 'resend', text: '🔄 Resend OTP' },
                { id: 'change', text: '✏️ Change Email' },
                { id: 'back', text: '🔙 Back' },
                { id: 'menu', text: '📋 Main Menu' },
                { id: 'end', text: '❌ Exit' },
              ],
            },
          ]);
          return;
        }

        await Session.findOneAndUpdate(
          { jid: sessionKey },
          {
            $set: {
              state: 'AWAITING_EXTRA_EMAILS',
              savedEmail: pendingEmail,
              pendingOtpEmail: '',
              extraEmails: [],
              warnedAt: null,
              expiresAt: new Date(now + timeoutMs),
              cleanupAt: new Date(now + cleanupMs),
            },
          },
        );
        const verifiedHeader = `✅ Email *${pendingEmail}* verified!`;
        await sendOtpReplies([
          {
            type: 'reply_buttons',
            body: `${verifiedHeader}\n\n${buildExtraEmailsPromptBody(pendingEmail, { includeTextOptions: false })}`,
            text: `${verifiedHeader}\n\n${buildExtraEmailsPromptText(pendingEmail)}`,
            buttons: EXTRA_EMAILS_BUTTONS,
          },
        ]);
        return;
      }

      const {
        ignore,
        nextSession: rawNextSession,
        replies: rawReplies,
        lead,
        emailAction,
        extendSessionMinutes,
        pauseSessionMinutes,
        preserveWarning,
        preserveExpiry,
      } = handleBotMessage({
        session: effectiveActiveSession,
        text: effectiveInputText,
        candidates: clientCandidates,
        config: {
          rep,
          wakeWords: this.config.wakeWords,
          showNameInSummary: this.config.showNameInSummary,
          maxProfilesPerSearch: this.config.maxProfilesPerSearch,
          savedClientEmail: savedClient?.email || '',
          groupTriggered: dmGroupEntryTrigger,
          dmTriggered: dmWakeTriggered,
          isGroupSession: Boolean(effectiveGroupConfig),
          groupName: effectiveGroupConfig?.name || '',
          groupMenuMessage,
          senderPhone: phoneDigits,
          nowMs: now,
        },
      });

      if (ignore) {
        const isLateExtend =
          !activeSession &&
          existingSession?.expiresAt &&
          now - existingSession.expiresAt.getTime() <= LATE_EXTEND_NOTICE_MS &&
          parseExtendCommand(text, { allowBareMinutes: false })?.action === 'extend';
        if (isLateExtend && !this.stopping && this.sock === sock) {
          const primaryWake = this.config.wakeWords?.[0] || 'edgeexa';
          const inGroupReply = fromGroup && replyMode === 'group';
          const lateMention = inGroupReply
            ? buildGroupMention({ mentionJid: senderJid, fallbackName: pushName })
            : { prefix: '', mentions: undefined };
          try {
            await sock.sendMessage(
              targetReplyJid,
              {
                text: fromGroup
                  ? `${lateMention.prefix}⏱️ This session has already ended. Tag me in this group anytime to begin a new session.`
                  : `${lateMention.prefix}⏱️ This session has already ended. Send *${primaryWake}* anytime to begin a new session.`,
                ...(lateMention.mentions ? { mentions: lateMention.mentions } : {}),
              },
              inGroupReply ? { quoted: msg } : undefined,
            );
          } catch (err) {
            logger.debug({ err: err.message, jid: targetReplyJid }, 'Failed to send late-extend notice');
          }
        }
        return;
      }

      let nextSession = rawNextSession;
      let replies = rawReplies;

      // Enforce DNS dead-domain check + Email OTP on every unverified primary email.
      if (
        (effectiveActiveSession?.state === 'AWAITING_EMAIL' ||
          effectiveActiveSession?.state === 'AWAITING_EMAIL_CONFIRM') &&
        nextSession.state === 'AWAITING_EXTRA_EMAILS' &&
        nextSession.savedEmail
      ) {
        const primaryCheck = await validateEmailForOtp(nextSession.savedEmail);
        if (!primaryCheck.ok) {
          nextSession = {
            ...nextSession,
            state: 'AWAITING_EMAIL',
            savedEmail: '',
            pendingOtpEmail: '',
          };
          replies = [
            {
              type: 'reply_buttons',
              body: `⚠️ ${primaryCheck.message}`,
              text: `⚠️ ${primaryCheck.message}\n\n• *back* — Back\n• *menu* — Main Menu\n• *end* — End Session`,
              buttons: NAV_BUTTONS,
            },
          ];
        } else if (!(await this._isEmailVerified(otpOwnerKey, primaryCheck.email))) {
          const otpIssue = await this._issueAndSendEmailOtp({
            ownerKey: otpOwnerKey,
            email: primaryCheck.email,
            purpose: 'primary',
          });
          if (!otpIssue.sent) {
            nextSession = {
              ...nextSession,
              state: 'AWAITING_EMAIL',
              savedEmail: '',
              pendingOtpEmail: '',
            };
            replies = [
              {
                type: 'reply_buttons',
                body: otpIssue.error,
                text: `${otpIssue.error}\n\n• *back* — Back\n• *menu* — Main Menu\n• *end* — End Session`,
                buttons: NAV_BUTTONS,
              },
            ];
          } else {
            nextSession = {
              ...nextSession,
              state: 'AWAITING_EMAIL_OTP',
              savedEmail: primaryCheck.email,
              pendingOtpEmail: primaryCheck.email,
            };
            replies = [otpIssue.reply];
          }
        } else {
          nextSession = {
            ...nextSession,
            savedEmail: primaryCheck.email,
            pendingOtpEmail: '',
          };
        }
      }

      // Enforce full validation (syntax, fake, disposable, dead DNS) on CC emails — no OTP required for CC.
      if (
        effectiveActiveSession?.state === 'AWAITING_EXTRA_EMAILS' &&
        nextSession.state === 'AWAITING_SPECIFIC_INSTRUCTIONS' &&
        Array.isArray(nextSession.extraEmails) &&
        nextSession.extraEmails.length > 0
      ) {
        const checks = await Promise.all(
          nextSession.extraEmails.map((cc) => validateEmailForOtp(cc)),
        );
        const badChecks = checks.filter((c) => !c.ok);
        if (badChecks.length > 0) {
          const badMsg = badChecks.map((b) => `⚠️ ${b.message}`).join('\n');
          nextSession = {
            ...nextSession,
            state: 'AWAITING_EXTRA_EMAILS',
            extraEmails: [],
            pendingOtpEmail: '',
          };
          replies = [
            {
              type: 'reply_buttons',
              body: `${badMsg}\nPlease enter valid email address(es) separated by commas, or tap *Skip CC*.`,
              text: `${badMsg}\nPlease enter valid email address(es) separated by commas, or reply *no*.\n\n• *back* — Back\n• *menu* — Main Menu\n• *end* — End Session`,
              buttons: EXTRA_EMAILS_BUTTONS,
            },
          ];
        } else {
          nextSession = {
            ...nextSession,
            extraEmails: checks.map((c) => c.email),
            pendingOtpEmail: '',
          };
        }
      }

      const sourceGroupJid = effectiveGroupConfig?.jid || '';
      const groupName = effectiveGroupConfig?.name || '';
      const finalReplyMode = fromGroup ? replyMode : activeSession?.replyMode || 'dm';
      const activeMentionJid =
        fromGroup && replyMode === 'group'
          ? senderJid.endsWith('@s.whatsapp.net')
            ? senderJid
            : rawParticipant
          : '';
      const existingExpiresAt = activeSession?.expiresAt || null;

      if (nextSession.state === 'NEW') {
        if (existingSession) {
          await Session.findOneAndUpdate(
            { jid: sessionKey },
            {
              $set: {
                state: 'NEW',
                targetJid: '',
                mentionJid: '',
                sourceGroupJid: '',
                dmGroupOptionJids: [],
                dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
                replyMode: 'dm',
                requirement: EMPTY_REQUIREMENT,
                matchedCandidateIds: [],
                snapshotPage: 0,
                selectedCandidateIds: [],
                emailTargetIds: [],
                includeInterviewSlots: false,
                preferredInterviewSlot: '',
                wantsCalendarInvite: null,
                extraEmails: [],
                savedEmail: '',
                navHistory: [],
                pausedUntil: null,
                pendingResumeChoice: false,
                extendCount: 0,
                pendingOtpEmail: '',
                warnedAt: null,
                expiresAt: new Date(now),
                cleanupAt: new Date(now + cleanupMs),
              },
            },
          );
        }
      } else {
        await Session.findOneAndUpdate(
          { jid: sessionKey },
          {
            $set: {
              state: nextSession.state,
              targetJid: targetReplyJid,
              mentionJid: activeMentionJid,
              sourceGroupJid,
              dmGroupOptionJids: [],
              dmAccessDraft: EMPTY_DM_ACCESS_DRAFT,
              replyMode: finalReplyMode,
              requirement: nextSession.requirement,
              matchedCandidateIds: nextSession.matchedCandidateIds,
              snapshotPage:
                Number.isInteger(nextSession.snapshotPage) && nextSession.snapshotPage > 0
                  ? nextSession.snapshotPage
                  : 0,
              selectedCandidateIds: nextSession.selectedCandidateIds || [],
              emailTargetIds: nextSession.emailTargetIds || [],
              includeInterviewSlots: Boolean(nextSession.includeInterviewSlots),
              preferredInterviewSlot: nextSession.preferredInterviewSlot || '',
              wantsCalendarInvite:
                typeof nextSession.wantsCalendarInvite === 'boolean'
                  ? nextSession.wantsCalendarInvite
                  : null,
              extraEmails: Array.isArray(nextSession.extraEmails) ? nextSession.extraEmails : [],
              pendingOtpEmail: nextSession.pendingOtpEmail || '',
              savedEmail: nextSession.savedEmail || '',
              navHistory: Array.isArray(nextSession.navHistory) ? nextSession.navHistory : [],
              pausedUntil: pauseSessionMinutes
                ? new Date(now + pauseSessionMinutes * 60 * 1000)
                : null,
              pendingResumeChoice: Boolean(nextSession.pendingResumeChoice),
              extendCount: Number(nextSession.extendCount) > 0 ? Number(nextSession.extendCount) : 0,
              warnedAt: pauseSessionMinutes ? null : preserveWarning ? activeSession?.warnedAt || null : null,
              expiresAt: pauseSessionMinutes
                ? new Date(now + pauseSessionMinutes * 60 * 1000)
                : preserveExpiry && existingExpiresAt
                  ? new Date(existingExpiresAt)
                  : computeSessionExpiresAt({
                      nowMs: now,
                      timeoutMs:
                        nextSession.state === 'AWAITING_EMAIL_OTP' ? OTP_TTL_MS : timeoutMs,
                      extendMinutes: extendSessionMinutes || 0,
                      existingExpiresAt,
                      graceMs: DELAY_GRACE_MS,
                    }),
              cleanupAt: new Date(now + cleanupMs),
            },
          },
          { upsert: true },
        );
      }

      if (lead) {
        await Lead.create({
          type: lead.type,
          phone,
          jid: senderJid,
          pushName,
          groupJid: sourceGroupJid,
          groupName,
          requirement: lead.requirement,
          candidateIds: lead.candidateIds,
          queryText: lead.queryText,
          status: 'NEW',
        });
      }

      if (sendDmRedirectNotice) {
        try {
          const redirectMention = buildGroupMention({
            mentionJid: senderJid,
            fallbackName: pushName,
          });
          await sock.sendMessage(
            remoteJid,
            {
              text: `${redirectMention.prefix}Please check your DM — I've sent the details to you privately.`,
              ...(redirectMention.mentions ? { mentions: redirectMention.mentions } : {}),
            },
            { quoted: msg },
          );
        } catch (err) {
          logger.warn({ err: err.message }, 'Failed to send DM redirect notice in group');
        }
      }

      const outgoingReplies = [...replies];

      if (emailAction) {
        // Auto-save/update the client's WhatsApp number <-> email for future confirmations.
        if (phoneDigits) {
          try {
            const existingClient = await Client.findOne({ phoneDigits }).select('name').lean();
            await Client.findOneAndUpdate(
              { phoneDigits },
              {
                $set: {
                  phoneDigits,
                  phone: formatPhoneDisplay(phoneDigits),
                  email: emailAction.to,
                  ...(!existingClient?.name && pushName ? { name: pushName } : {}),
                },
                $setOnInsert: {
                  source: 'whatsapp',
                },
              },
              { upsert: true },
            );
          } catch (err) {
            logger.warn({ err: err.message, phoneDigits }, 'Failed to auto-save client email');
          }
        }

        const candidateMap = new Map(
          candidates.map((c) => [String(c.candidateId).toUpperCase(), c]),
        );
        const selectedCandidates = (emailAction.candidateIds || [])
          .map((id) => candidateMap.get(String(id).toUpperCase()))
          .filter(Boolean);

        const footer = effectiveGroupConfig
          ? '🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Tag me in this group anytime to reconnect._'
          : `🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Send *${emailAction.primaryWakeWord || 'Hi'}* anytime to reconnect._`;

        const ccEmails = Array.isArray(effectiveGroupConfig?.ccEmails)
          ? effectiveGroupConfig.ccEmails
          : Array.isArray(dmScopeOverride?.ccEmails)
            ? dmScopeOverride.ccEmails
            : [];
        const resolvedSpokespersonId =
          effectiveGroupConfig?.spokespersonId ||
          dmScopeOverride?.spokespersonId ||
          dmDefaultSpokespersonId ||
          null;
        const spokesperson = resolvedSpokespersonId
          ? await Spokesperson.findOne({
              _id: resolvedSpokespersonId,
              active: true,
            }).lean()
          : null;
        const extraEmails = Array.isArray(emailAction.extraEmails) ? emailAction.extraEmails : [];
        const specificInstructions = String(emailAction.specificInstructions || '').trim().slice(0, 1000);
        const notesIncludedText = specificInstructions ? ' Your additional notes have been included.' : '';

        if (emailAction.kind === 'requirement') {
          const emailResult = await sendRequirementEmail({
            to: emailAction.to,
            spokespersonEmail: spokesperson?.email || '',
            extraEmails,
            ccEmails,
            requirement: emailAction.requirement || EMPTY_REQUIREMENT,
            requesterPhone: phone,
            requesterName: pushName,
            groupName,
            specificInstructions,
          });

          const displayTo = emailResult.toEmails?.[0] || spokesperson?.email || emailAction.to;
          const displayCc = (emailResult.ccEmails || []).filter(
            (e) => String(e).toLowerCase() !== String(displayTo).toLowerCase(),
          );

          await Lead.create({
            type: 'NEED_ASSISTANCE',
            phone,
            jid: senderJid,
            pushName,
            groupJid: sourceGroupJid,
            groupName,
            email: emailAction.to,
            toEmails: emailResult.toEmails || [displayTo],
            extraEmails,
            ccEmails: emailResult.ccEmails || ccEmails,
            spokespersonId: spokesperson?._id || null,
            spokespersonEmail: spokesperson?.email || '',
            emailStatus: emailResult.status,
            requirement: emailAction.requirement || EMPTY_REQUIREMENT,
            candidateIds: [],
            queryText: '',
            notes: specificInstructions,
            status: 'NEW',
          });

          const recipientNote = formatClientEmailConfirmation({
            clientEmail: emailAction.to,
            extraEmails,
            hasSpokesperson: Boolean(spokesperson?.email),
          });

          if (emailResult.status === 'SENT') {
            outgoingReplies.push({
              type: 'text',
              text: [
                `ℹ️ Thank you — I've emailed your requirement ${recipientNote}.${notesIncludedText} Please expect an update within *2 hours*.`,
                '',
                footer,
              ].join('\n'),
            });
          } else {
            outgoingReplies.push({
              type: 'text',
              text: [
                `ℹ️ Thank you — I've recorded your requirement (CC: *${emailAction.to}*).${notesIncludedText} Please expect an update within *2 hours*.`,
                '',
                footer,
              ].join('\n'),
            });
          }
        } else if (selectedCandidates.length === 0) {
          logger.warn(
            { candidateIds: emailAction.candidateIds, to: emailAction.to },
            'Skipped outbound email because selected candidates are no longer active',
          );
          outgoingReplies.push({
            type: 'text',
            text: [
              '⚠️ The selected profile(s) are no longer available on our bench, so no email was sent. Please start a new search to view current availability.',
              '',
              footer,
            ].join('\n'),
          });
        } else {
          const emailResult = await sendCandidateProfileEmail({
            to: emailAction.to,
            spokespersonEmail: spokesperson?.email || '',
            extraEmails,
            ccEmails,
            candidates: selectedCandidates,
            includeInterviewSlots: emailAction.includeInterviewSlots,
            preferredInterviewSlot: emailAction.preferredInterviewSlot || '',
            wantsCalendarInvite: emailAction.wantsCalendarInvite,
            specificInstructions,
            marketMaskPolicy,
          });

          const displayTo = emailResult.toEmails?.[0] || spokesperson?.email || emailAction.to;
          const displayCc = (emailResult.ccEmails || []).filter(
            (e) => String(e).toLowerCase() !== String(displayTo).toLowerCase(),
          );

          await Lead.create({
            type: emailAction.includeInterviewSlots ? 'INTERVIEW_REQUEST' : 'EMAIL_CV_REQUEST',
            phone,
            jid: senderJid,
            pushName,
            groupJid: sourceGroupJid,
            groupName,
            email: emailAction.to,
            toEmails: emailResult.toEmails || [displayTo],
            extraEmails,
            ccEmails: emailResult.ccEmails || ccEmails,
            spokespersonId: spokesperson?._id || null,
            spokespersonEmail: spokesperson?.email || '',
            includeInterviewSlots: emailAction.includeInterviewSlots,
            preferredInterviewSlot: emailAction.preferredInterviewSlot || '',
            wantsCalendarInvite:
              typeof emailAction.wantsCalendarInvite === 'boolean'
                ? emailAction.wantsCalendarInvite
                : null,
            emailStatus: emailResult.status,
            requirement: emailAction.requirement || EMPTY_REQUIREMENT,
            candidateIds: selectedCandidates.map((c) => c.candidateId),
            queryText: '',
            notes: specificInstructions,
            status: 'NEW',
          });

          const recipientNote = formatClientEmailConfirmation({
            clientEmail: emailAction.to,
            extraEmails,
            hasSpokesperson: Boolean(spokesperson?.email),
          });
          const slotSummary = String(emailAction.preferredInterviewSlot || '').replace(/\n+/g, ' | ');
          const calNote =
            typeof emailAction.wantsCalendarInvite === 'boolean'
              ? ` Calendar invite: *${emailAction.wantsCalendarInvite ? 'Yes' : 'No'}*.`
              : '';

          if (emailResult.status === 'SENT') {
            const pdfNote =
              Array.isArray(emailResult.failedPdfIds) && emailResult.failedPdfIds.length > 0
                ? `\n_Note: The PDF attachment for ${emailResult.failedPdfIds.join(', ')} could not be downloaded automatically; our team will follow up directly if needed._`
                : '';
            outgoingReplies.push({
              type: 'text',
              text: [
                emailAction.includeInterviewSlots
                  ? `✅ Interview(s) request submitted — I've sent the CV${selectedCandidates.length > 1 ? 's' : ''}, profile details, and your preferred slots (*${slotSummary}*) ${recipientNote}.${calNote}${notesIncludedText} Our team will confirm on timings shortly.${pdfNote}`
                  : `✅ Done — I've sent the CV${selectedCandidates.length > 1 ? 's' : ''} and profile details ${recipientNote}.${notesIncludedText}${pdfNote}`,
                '',
                footer,
              ].join('\n'),
            });
          } else {
            outgoingReplies.push({
              type: 'text',
              text: [
                `ℹ️ Thank you — I've recorded *${emailAction.to}*.${notesIncludedText} Our representative will share the requested CV${selectedCandidates.length > 1 ? 's' : ''} and coordinate next steps shortly.`,
                '',
                footer,
              ].join('\n'),
            });
          }
        }
      }

      if (nextSession.state === 'NEW') {
        this.chatterWarnedAt.delete(sessionKey);
      }

      const replyController = this._createSessionAbortController(sessionKey);
      try {
        await this._sendReplies({
          sock,
          targetJid: targetReplyJid,
          replies: outgoingReplies,
          quotedMsg: fromGroup && replyMode === 'group' ? msg : null,
          mentionJid:
            fromGroup && replyMode === 'group' && senderJid.endsWith('@s.whatsapp.net')
              ? senderJid
              : null,
          candidates: clientCandidates,
          sessionSignal: replyController.signal,
        });
      } finally {
        if (this.sessionAbortControllers.get(sessionKey) === replyController) {
          this.sessionAbortControllers.delete(sessionKey);
        }
      }

      if (nextSession.state !== 'NEW' && !this.stopping && this.sock === sock) {
        const sentAt = Date.now();
        const finalExpiresAt =
          preserveExpiry && existingExpiresAt
            ? new Date(existingExpiresAt)
            : computeSessionExpiresAt({
                nowMs: sentAt,
                timeoutMs:
                  nextSession.state === 'AWAITING_EMAIL_OTP' ? OTP_TTL_MS : timeoutMs,
                extendMinutes: extendSessionMinutes || 0,
                existingExpiresAt,
                graceMs: 0,
              });
        await Session.findOneAndUpdate(
          { jid: sessionKey, state: nextSession.state },
          {
            $set: {
              warnedAt: preserveWarning ? activeSession?.warnedAt || null : null,
              expiresAt: finalExpiresAt,
              cleanupAt: new Date(sentAt + cleanupMs),
            },
          },
        );
        if (extendSessionMinutes) {
          logger.info(
            {
              jid: sessionKey,
              state: nextSession.state,
              extendSessionMinutes,
              expiresAt: finalExpiresAt.toISOString(),
            },
            'Extended WhatsApp session timeout',
          );
        }
      }
    });
  }

  _teardownSocket() {
    if (!this.sock) return;
    const oldSock = this.sock;
    this.sock = null;
    try {
      oldSock.ev.removeAllListeners('connection.update');
      oldSock.ev.removeAllListeners('creds.update');
      oldSock.ev.removeAllListeners('messages.upsert');
      oldSock.end(undefined);
    } catch (err) {
      logger.debug({ err: err.message }, 'Socket teardown warning');
    }
  }

  async logout() {
    this.stopping = true;
    this.cancelReconnect();
    this.stopExpirySweep();
    this.delayAbortController.abort();
    for (const c of this.sessionAbortControllers.values()) c.abort();
    this.sessionAbortControllers.clear();
    this.chatterWarnedAt.clear();
    const currentSock = this.sock;
    this.sock = null;

    if (currentSock) {
      try {
        await currentSock.logout();
      } catch (err) {
        logger.warn({ err: err.message }, 'WhatsApp logout call returned warning; clearing local auth');
      }
      try {
        currentSock.ev.removeAllListeners('connection.update');
        currentSock.ev.removeAllListeners('creds.update');
        currentSock.ev.removeAllListeners('messages.upsert');
        currentSock.end(undefined);
      } catch {
        // Ignore close errors after logout
      }
    }

    await this.clearAuthDir();
    this.status = 'logged_out';
    this.qrDataUrl = null;
    this.qrUpdatedAt = null;
    this.connectedUser = null;
    this.groupCache = { fetchedAt: 0, groups: [] };
    this.reconnectAttempts = 0;
    this.lastError = null;
  }

  async stop() {
    this.stopping = true;
    this.cancelReconnect();
    this.stopExpirySweep();
    this.delayAbortController.abort();
    for (const c of this.sessionAbortControllers.values()) c.abort();
    this.sessionAbortControllers.clear();
    this.chatterWarnedAt.clear();
    this._teardownSocket();
    if (this.status !== 'logged_out') {
      this.status = 'disconnected';
    }
  }
}
