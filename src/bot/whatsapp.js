import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getContentType,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { getDbStatus } from '../config/db.js';
import { logger, waLogger } from '../config/logger.js';
import { getGroupMenuMessage, getRepresentativeContact } from '../config/settings.js';
import { Candidate } from '../models/Candidate.js';
import { GroupConfig } from '../models/GroupConfig.js';
import { Lead } from '../models/Lead.js';
import { Session } from '../models/Session.js';
import { Settings } from '../models/Settings.js';
import { renderCandidateListPng } from '../services/listImage.js';
import { sendCandidateProfileEmail } from '../services/mailer.js';
import { computeReplyDelayMs, handleBotMessage } from './flow.js';
import { matchesWakeWord, stripMentionIds } from './parser.js';

const MAX_SEEN_IDS = 1000;
const SEEN_TTL_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30000;
const EXPIRY_SWEEP_INTERVAL_MS = 10_000;
const STALE_EXPIRY_SKIP_MS = 10 * 60 * 1000;
const DELAY_GRACE_MS = 60_000;
const GROUP_CACHE_TTL_MS = 30_000;

const EMPTY_REQUIREMENT = {
  raw: '',
  modules: [],
  experienceMin: null,
  experienceMax: null,
  role: '',
};

function unwrapMessageContent(message) {
  if (!message || typeof message !== 'object') return null;
  const type = getContentType(message);
  if (!type) return null;
  const content = message[type];
  if (type === 'ephemeralMessage' || type === 'viewOnceMessage' || type === 'viewOnceMessageV2') {
    return unwrapMessageContent(content?.message);
  }
  return { type, content };
}

function extractIncomingText(message) {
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

function normalizeBareId(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const normalized = jidNormalizedUser(jid);
  const [userPart, domain] = normalized.split('@');
  if (!userPart || !domain) return '';
  return `${userPart.split(':')[0]}@${domain}`;
}

function getBotBareIds(sock) {
  return [sock?.user?.id, sock?.user?.lid]
    .filter(Boolean)
    .map((id) => normalizeBareId(id))
    .filter(Boolean);
}

function getBotNumericIds(sock) {
  return getBotBareIds(sock)
    .map((id) => id.split('@')[0])
    .filter(Boolean);
}

function isBotMentioned(msg, sock) {
  const mentioned = extractMentionedJids(msg?.message);
  if (mentioned.length === 0) return false;

  const botIds = new Set(getBotBareIds(sock));
  if (botIds.size === 0) return false;

  return mentioned.some((jid) => botIds.has(normalizeBareId(jid)));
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
    this.userQueues = new Map();
    this.groupCache = { fetchedAt: 0, groups: [] };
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

  async clearAuthDir() {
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
      const expired = await Session.find({
        state: { $ne: 'NEW' },
        expiresAt: { $lte: now },
      })
        .select('_id jid targetJid replyMode expiresAt')
        .limit(25)
        .lean();

      const cleanupMs = this.config.sessionTtlHours * 60 * 60 * 1000;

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
                sourceGroupJid: '',
                replyMode: 'dm',
                requirement: EMPTY_REQUIREMENT,
                matchedCandidateIds: [],
                selectedCandidateIds: [],
                includeInterviewSlots: false,
                preferredInterviewSlot: '',
                cleanupAt: new Date(claimNow.getTime() + cleanupMs),
              },
            },
          ).lean();

          if (!claimed) {
            return;
          }

          // Do not spam noisy expiry messages inside WhatsApp groups.
          if (
            claimed.replyMode === 'group' ||
            isGroupJid(claimed.targetJid || claimed.jid) ||
            String(claimed.jid || '').includes('@g.us')
          ) {
            logger.info({ jid: doc.jid }, 'Silently expired inactive group session');
            return;
          }

          const overdueMs = claimNow.getTime() - (claimed.expiresAt?.getTime?.() || claimNow.getTime());
          if (overdueMs > STALE_EXPIRY_SKIP_MS) {
            logger.info({ jid: doc.jid, overdueMs }, 'Reset stale expired session silently');
            return;
          }

          const notifyJid = claimed.targetJid || claimed.jid;
          if (!isDirectUserJid(notifyJid)) {
            return;
          }

          try {
            await sock.sendMessage(notifyJid, { text: this.config.sessionTimeoutMessage });
            logger.info({ jid: notifyJid }, 'Sent session expiry Thank You message');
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
    await fs.mkdir(this.authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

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
            replyMode: 'dm',
            requirement: EMPTY_REQUIREMENT,
            matchedCandidateIds: [],
            selectedCandidateIds: [],
            includeInterviewSlots: false,
            preferredInterviewSlot: '',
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

  async _sendReplies({ sock, targetJid, replies, quotedMsg, mentionJid, candidates }) {
    const baseOptions = quotedMsg ? { quoted: quotedMsg } : undefined;
    const mentionList = mentionJid && isGroupJid(targetJid) ? [mentionJid] : undefined;

    for (const reply of replies) {
      if (this.stopping || this.sock !== sock) {
        return;
      }

      const waitMs = computeReplyDelayMs(reply);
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
        await delay(waitMs, undefined, { signal: this.delayAbortController.signal });
      } catch (err) {
        if (err?.name === 'AbortError') {
          return;
        }
        throw err;
      }

      if (this.stopping || this.sock !== sock) {
        return;
      }

      try {
        if (reply.type === 'full_list_image') {
          try {
            const pngBuffer = renderCandidateListPng(candidates, { heading: reply.heading });
            await sock.sendMessage(
              targetJid,
              {
                image: pngBuffer,
                mimetype: 'image/png',
                caption: reply.caption,
                ...(mentionList ? { mentions: mentionList } : {}),
              },
              baseOptions,
            );
          } catch (err) {
            logger.error({ err: err.message }, 'Failed to render/send full list PNG');
            const fallbackLines = candidates
              .map(
                (c) =>
                  `• *${c.candidateId}* — ${c.title || c.roleLabel || 'Specialist'} | ${(c.modules || []).join(', ')} | ${c.serviceNowExperience || `${c.experienceYearsMin}+ yrs`}`,
              )
              .join('\n');
            await sock.sendMessage(
              targetJid,
              {
                text: `${reply.heading || 'Available Profiles'}\n\n${fallbackLines}\n\n${reply.caption || ''}`.trim(),
                ...(mentionList ? { mentions: mentionList } : {}),
              },
              baseOptions,
            );
          }
        } else if (reply.type === 'image') {
          try {
            await sock.sendMessage(
              targetJid,
              {
                image: { url: reply.url },
                caption: reply.caption,
                ...(mentionList ? { mentions: mentionList } : {}),
              },
              baseOptions,
            );
          } catch (err) {
            logger.error(
              { err: err.message, candidateId: reply.candidateId },
              'Failed to send candidate CV image on WhatsApp',
            );
            await sock.sendMessage(
              targetJid,
              {
                text: `We could not load the CV image for *${reply.candidateId}* right now. Our representative will share it with you shortly.`,
                ...(mentionList ? { mentions: mentionList } : {}),
              },
              baseOptions,
            );
          }
        } else if (reply.type === 'text' && reply.text) {
          await sock.sendMessage(
            targetJid,
            {
              text: reply.text,
              ...(mentionList ? { mentions: mentionList } : {}),
            },
            baseOptions,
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

  async _handleIncomingMessage(sock, msg) {
    const remoteJid = msg?.key?.remoteJid;
    if (!remoteJid || msg?.key?.fromMe) {
      return;
    }

    const fromGroup = isGroupJid(remoteJid);
    if (!fromGroup && !isDirectUserJid(remoteJid)) {
      return;
    }

    const msgId = msg?.key?.id;
    if (this.markSeen(msgId)) {
      return;
    }

    const rawText = extractIncomingText(msg.message).trim();
    const mentioned = fromGroup ? isBotMentioned(msg, sock) : false;
    if (!rawText && !mentioned) {
      return;
    }
    const text = fromGroup && mentioned ? stripMentionIds(rawText, getBotNumericIds(sock)) : rawText;

    const pushName = String(msg?.pushName || '').trim().slice(0, 120);

    // Resolve sender identity cleanly (prefer @s.whatsapp.net alt JID when available).
    const rawParticipant = fromGroup ? msg?.key?.participant : remoteJid;
    const altParticipant = fromGroup ? msg?.key?.participantAlt : msg?.key?.remoteJidAlt;
    if (!rawParticipant) {
      return;
    }
    const senderJid =
      typeof altParticipant === 'string' && altParticipant.endsWith('@s.whatsapp.net')
        ? altParticipant
        : rawParticipant;
    const phone = jidToPhone(rawParticipant, altParticipant);

    // In groups, ignore silently when DB is offline (never spam unconfigured groups).
    if (!getDbStatus().connected) {
      if (!fromGroup && matchesWakeWord(text, this.config.wakeWords)) {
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

      const hasWake = matchesWakeWord(text, this.config.wakeWords);
      explicitlyTriggeredInGroup = mentioned || hasWake;
      replyMode = groupConfig.replyMode === 'group' ? 'group' : 'dm';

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
            .select('_id')
            .lean();
          if (!existingGroupSession) {
            return;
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

      // If a DM reply continues a session that started inside a group (replyMode='dm'),
      // preserve that group's employee filter, menu text, and CC emails across the whole flow.
      let effectiveGroupConfig = groupConfig;
      if (!fromGroup && activeSession?.sourceGroupJid && ownerPhone) {
        effectiveGroupConfig = await GroupConfig.findOne({
          ownerPhone,
          jid: activeSession.sourceGroupJid,
        }).lean();
      }

      const [candidates, rep, groupMenuMessage] = await Promise.all([
        getScopedCandidates(effectiveGroupConfig),
        getRepresentativeContact(this.config.rep),
        effectiveGroupConfig ? getGroupMenuMessage() : Promise.resolve(''),
      ]);

      const { ignore, nextSession, replies, lead, emailAction } = handleBotMessage({
        session: activeSession,
        text,
        candidates,
        config: {
          rep,
          wakeWords: this.config.wakeWords,
          showNameInSummary: this.config.showNameInSummary,
          maxProfilesPerSearch: this.config.maxProfilesPerSearch,
          groupTriggered: explicitlyTriggeredInGroup,
          isGroupSession: Boolean(effectiveGroupConfig),
          groupName: effectiveGroupConfig?.name || '',
          groupMenuMessage,
        },
      });

      if (ignore) {
        return;
      }

      const sourceGroupJid = effectiveGroupConfig?.jid || '';
      const groupName = effectiveGroupConfig?.name || '';
      const finalReplyMode = fromGroup ? replyMode : activeSession?.replyMode || 'dm';

      if (nextSession.state === 'NEW') {
        if (existingSession) {
          await Session.findOneAndUpdate(
            { jid: sessionKey },
            {
              $set: {
                state: 'NEW',
                targetJid: '',
                sourceGroupJid: '',
                replyMode: 'dm',
                requirement: EMPTY_REQUIREMENT,
                matchedCandidateIds: [],
                selectedCandidateIds: [],
                includeInterviewSlots: false,
                preferredInterviewSlot: '',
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
              sourceGroupJid,
              replyMode: finalReplyMode,
              requirement: nextSession.requirement,
              matchedCandidateIds: nextSession.matchedCandidateIds,
              selectedCandidateIds: nextSession.selectedCandidateIds || [],
              includeInterviewSlots: Boolean(nextSession.includeInterviewSlots),
              preferredInterviewSlot: nextSession.preferredInterviewSlot || '',
              expiresAt: new Date(now + timeoutMs + DELAY_GRACE_MS),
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
          const senderTag = rawParticipant.split('@')[0].split(':')[0];
          await sock.sendMessage(
            remoteJid,
            {
              text: `@${senderTag} Please check your DM! I have sent the details to you privately.`,
              mentions: [rawParticipant],
            },
            { quoted: msg },
          );
        } catch (err) {
          logger.warn({ err: err.message }, 'Failed to send DM redirect notice in group');
        }
      }

      const outgoingReplies = [...replies];

      if (emailAction) {
        const candidateMap = new Map(
          candidates.map((c) => [String(c.candidateId).toUpperCase(), c]),
        );
        const selectedCandidates = (emailAction.candidateIds || [])
          .map((id) => candidateMap.get(String(id).toUpperCase()))
          .filter(Boolean);

        const ccEmails = Array.isArray(effectiveGroupConfig?.ccEmails)
          ? effectiveGroupConfig.ccEmails
          : [];

        const emailResult = await sendCandidateProfileEmail({
          to: emailAction.to,
          ccEmails,
          candidates: selectedCandidates,
          groupName,
          includeInterviewSlots: emailAction.includeInterviewSlots,
          preferredInterviewSlot: emailAction.preferredInterviewSlot || '',
        });

        await Lead.create({
          type: emailAction.includeInterviewSlots ? 'INTERVIEW_REQUEST' : 'EMAIL_CV_REQUEST',
          phone,
          jid: senderJid,
          pushName,
          groupJid: sourceGroupJid,
          groupName,
          email: emailAction.to,
          ccEmails: emailResult.ccEmails || ccEmails,
          includeInterviewSlots: emailAction.includeInterviewSlots,
          preferredInterviewSlot: emailAction.preferredInterviewSlot || '',
          emailStatus: emailResult.status,
          requirement: emailAction.requirement || EMPTY_REQUIREMENT,
          candidateIds: selectedCandidates.map((c) => c.candidateId),
          queryText: '',
          status: 'NEW',
        });

        const footer = `_Thank you for connecting with EdgeExa! Send *${emailAction.primaryWakeWord || 'edgeexa'}* anytime to start again._`;
        if (emailResult.status === 'SENT') {
          outgoingReplies.push({
            type: 'text',
            text: [
              emailAction.includeInterviewSlots
                ? `We have emailed the employee details, CV, and your requested interview slot (*${emailAction.preferredInterviewSlot}*) to *${emailAction.to}*.`
                : `We have emailed the employee details and CV to *${emailAction.to}*.`,
              '',
              footer,
            ].join('\n'),
          });
        } else {
          outgoingReplies.push({
            type: 'text',
            text: [
              `We noted your email (*${emailAction.to}*), and our representative will share the requested details shortly.`,
              '',
              footer,
            ].join('\n'),
          });
        }
      }

      await this._sendReplies({
        sock,
        targetJid: targetReplyJid,
        replies: outgoingReplies,
        quotedMsg: fromGroup && replyMode === 'group' ? msg : null,
        mentionJid: fromGroup && replyMode === 'group' ? rawParticipant : null,
        candidates,
      });

      if (nextSession.state !== 'NEW' && !this.stopping && this.sock === sock) {
        const sentAt = Date.now();
        await Session.findOneAndUpdate(
          { jid: sessionKey, state: nextSession.state },
          {
            $set: {
              expiresAt: new Date(sentAt + timeoutMs),
              cleanupAt: new Date(sentAt + cleanupMs),
            },
          },
        );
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
    this._teardownSocket();
    if (this.status !== 'logged_out') {
      this.status = 'disconnected';
    }
  }
}
