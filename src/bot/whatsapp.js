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
import { getRepresentativeContact } from '../config/settings.js';
import { Candidate } from '../models/Candidate.js';
import { Lead } from '../models/Lead.js';
import { Session } from '../models/Session.js';
import { computeReplyDelayMs, handleBotMessage } from './flow.js';

const MAX_SEEN_IDS = 1000;
const SEEN_TTL_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30000;

function extractIncomingText(message) {
  if (!message || typeof message !== 'object') return '';
  const type = getContentType(message);
  if (!type) return '';

  const content = message[type];
  if (type === 'ephemeralMessage' || type === 'viewOnceMessage' || type === 'viewOnceMessageV2') {
    return extractIncomingText(content?.message);
  }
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
    this.stopping = false;
    this.delayAbortController = new AbortController();
    this.startPromise = null;
    this.seenMessageIds = new Map();
    this.userQueues = new Map();
  }

  getStatus() {
    return {
      status: this.status,
      qrDataUrl: this.status === 'qr' ? this.qrDataUrl : null,
      qrUpdatedAt: this.status === 'qr' ? this.qrUpdatedAt : null,
      connectedUser: this.status === 'connected' ? this.connectedUser : null,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
    };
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

  markSeen(msgId) {
    if (!msgId) return false;
    const now = Date.now();

    // Evict stale entries and bound memory footprint.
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
      this.connectedUser = {
        id,
        phone: jidToPhone(id ? jidNormalizedUser(id) : ''),
        name: this.sock?.user?.name || '',
      };
      logger.info({ phone: this.connectedUser.phone }, 'WhatsApp session connected');
      return;
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMessage = lastDisconnect?.error?.message || 'Connection closed';
      this.qrDataUrl = null;
      this.qrUpdatedAt = null;
      this.connectedUser = null;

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

  async _handleIncomingMessage(sock, msg) {
    const remoteJid = msg?.key?.remoteJid;
    if (!remoteJid || msg?.key?.fromMe || !isDirectUserJid(remoteJid)) {
      return;
    }

    const msgId = msg?.key?.id;
    if (this.markSeen(msgId)) {
      return;
    }

    const text = extractIncomingText(msg.message).trim();
    if (!text) {
      return;
    }

    const sessionJid = remoteJid;
    const phone = jidToPhone(remoteJid, msg?.key?.remoteJidAlt);
    const pushName = String(msg?.pushName || '').trim().slice(0, 120);

    await this.enqueueForJid(sessionJid, async () => {
      if (!getDbStatus().connected) {
        logger.warn({ jid: sessionJid }, 'Skipping bot reply because MongoDB is disconnected');
        await sock.sendMessage(remoteJid, {
          text: 'Our service is temporarily unavailable. Please try again in a moment.',
        });
        return;
      }

      const now = Date.now();
      const ttlMs = this.config.sessionTtlHours * 60 * 60 * 1000;
      const expiresAt = new Date(now + ttlMs);

      const existingSession = await Session.findOne({ jid: sessionJid }).lean();
      const activeSession =
        existingSession && (!existingSession.expiresAt || existingSession.expiresAt.getTime() > now)
          ? existingSession
          : null;

      const [candidates, rep] = await Promise.all([
        Candidate.find({ active: true }).lean(),
        getRepresentativeContact(this.config.rep),
      ]);

      const { nextSession, replies, lead } = handleBotMessage({
        session: activeSession,
        text,
        candidates,
        config: {
          rep,
          showNameInSummary: this.config.showNameInSummary,
          maxProfilesPerSearch: this.config.maxProfilesPerSearch,
        },
      });

      // Persist updated conversation state.
      await Session.findOneAndUpdate(
        { jid: sessionJid },
        {
          $set: {
            state: nextSession.state,
            requirement: nextSession.requirement,
            matchedCandidateIds: nextSession.matchedCandidateIds,
            expiresAt,
          },
        },
        { upsert: true },
      );

      // Persist lead event before sending closing replies so nothing is lost on transient send failure.
      if (lead) {
        await Lead.create({
          type: lead.type,
          phone,
          jid: sessionJid,
          pushName,
          requirement: lead.requirement,
          candidateIds: lead.candidateIds,
          queryText: lead.queryText,
          status: 'NEW',
        });
      }

      for (const reply of replies) {
        if (this.stopping || this.sock !== sock) {
          return;
        }

        const waitMs = computeReplyDelayMs(reply);
        logger.debug(
          { jid: remoteJid, replyType: reply.type, waitMs },
          'Applying reply delay before sending WhatsApp message',
        );

        try {
          await sock.sendPresenceUpdate('composing', remoteJid);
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
          if (reply.type === 'image') {
            try {
              await sock.sendMessage(remoteJid, {
                image: { url: reply.url },
                caption: reply.caption,
              });
            } catch (err) {
              logger.error(
                { err: err.message, candidateId: reply.candidateId },
                'Failed to send candidate CV image on WhatsApp',
              );
              await sock.sendMessage(remoteJid, {
                text: `We could not load the CV image for *${reply.candidateId}* right now. Our representative will share it with you shortly.`,
              });
            }
          } else if (reply.type === 'text' && reply.text) {
            await sock.sendMessage(remoteJid, { text: reply.text });
          }
        } finally {
          try {
            await sock.sendPresenceUpdate('paused', remoteJid);
          } catch {
            // Non-critical cleanup
          }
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
    this.reconnectAttempts = 0;
    this.lastError = null;
  }

  async stop() {
    this.stopping = true;
    this.cancelReconnect();
    this.delayAbortController.abort();
    this._teardownSocket();
    if (this.status !== 'logged_out') {
      this.status = 'disconnected';
    }
  }
}
