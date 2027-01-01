/**
 * Multi-layer email validation:
 * 1) Strict syntax check (rejects malformed/invalid addresses)
 * 2) Fake, placeholder, and RFC-reserved domain / dummy local-part blocking
 * 3) Curated disposable / temporary email provider blocking (including subdomains)
 * 4) Async DNS MX / RFC 7505 Null-MX / A/AAAA dead-domain check (bounded cache + timeout)
 */
import dns from 'node:dns/promises';

const DNS_TIMEOUT_MS = 3_000;
const CACHE_VALID_TTL_MS = 60 * 60 * 1000; // 1 hour
const CACHE_DEAD_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 500;

const RESERVED_OR_FAKE_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example.edu',
  'example.co',
  'test.com',
  'testing.com',
  'tester.com',
  'fake.com',
  'fakemail.com',
  'dummy.com',
  'sample.com',
  'noemail.com',
  'nomail.com',
  'none.com',
  'na.com',
  'null.com',
  'asdf.com',
  'asdfg.com',
  'qwert.com',
  'qwerty.com',
  'abc.com',
  'abcd.com',
  'xyz.com',
  'email.com',
  'mail.com',
  'mail.test',
  'localhost',
  'localdomain',
  'invalid.com',
  'notreal.com',
  'spam.com',
  'trash.com',
  'temp.com',
  'demo.com',
]);

const RESERVED_TLDS = [
  '.invalid',
  '.test',
  '.example',
  '.localhost',
  '.local',
  '.onion',
  '.internal',
];

const FAKE_LOCAL_PARTS = new Set([
  'test',
  'testing',
  'tester',
  'fake',
  'fakemail',
  'dummy',
  'sample',
  'asdf',
  'asdfg',
  'qwerty',
  'abc',
  'abcd',
  'xyz',
  'none',
  'null',
  'na',
  'n/a',
  'noreply',
  'no-reply',
  'do-not-reply',
  'donotreply',
  'spam',
  'trash',
  'temp',
  'tempmail',
  'throwaway',
  'nobody',
  'anonymous',
  '123',
  '1234',
  '12345',
  '123456',
  '000',
  '0000',
  'aaa',
  'aaaa',
  'xxx',
]);

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  '10mail.org',
  '10minutemail.co.uk',
  '10minutemail.com',
  '10minutemail.de',
  '10minutemail.net',
  '10minutemail.org',
  '20minutemail.com',
  '33mail.com',
  'airmail.cc',
  'anonbox.net',
  'armyspy.com',
  'binkmail.com',
  'burnermail.io',
  'byom.de',
  'crazymailing.com',
  'cuvox.de',
  'dayrep.com',
  'deadaddress.com',
  'discard.email',
  'discardmail.com',
  'discardmail.de',
  'dispostable.com',
  'dodgit.com',
  'dropmail.me',
  'einrot.com',
  'emailfake.com',
  'emailondeck.com',
  'emailtemporario.com.br',
  'ephemail.net',
  'fakeinbox.com',
  'fakemailgenerator.com',
  'fastacura.com',
  'filzmail.com',
  'fleckens.hu',
  'flyspam.com',
  'generator.email',
  'getairmail.com',
  'getnada.com',
  'getonemail.com',
  'gmailnator.com',
  'grr.la',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'gustr.com',
  'harakirimail.com',
  'hatespam.org',
  'hidemail.de',
  'hmamail.com',
  'incognitomail.com',
  'incognitomail.net',
  'incognitomail.org',
  'inboxbear.com',
  'inboxkitten.com',
  'instant-mail.de',
  'ip6.li',
  'jetable.com',
  'jetable.fr.nf',
  'jetable.net',
  'jetable.org',
  'jourrapide.com',
  'kasmail.com',
  'koszmail.pl',
  'kurzepost.de',
  'letthemeatspam.com',
  'lol.ovpn.to',
  'lookugly.com',
  'mail-temp.com',
  'mail-temporaire.fr',
  'mailcatch.com',
  'maildrop.cc',
  'maildu.de',
  'mailexpire.com',
  'mailforspam.com',
  'mailhazard.com',
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'mailinator2.com',
  'mailismagic.com',
  'mailmetrash.com',
  'mailmoat.com',
  'mailnator.com',
  'mailnesia.com',
  'mailnull.com',
  'mailsac.com',
  'mailscrap.com',
  'mailshell.com',
  'mailsiphon.com',
  'mailslite.com',
  'mailtemp.info',
  'mailtemp.net',
  'mailtothis.com',
  'mailtrash.net',
  'meltmail.com',
  'mintemail.com',
  'moakt.com',
  'moakt.ws',
  'mohmal.com',
  'mt2014.com',
  'mt2015.com',
  'mytemp.email',
  'mytrashmail.com',
  'nada.email',
  'nada.ltd',
  'neverbox.com',
  'no-spam.ws',
  'nobulk.com',
  'noclickemail.com',
  'nogmailspam.info',
  'nomail.xl.cx',
  'nospam.ze.tc',
  'nospam4.us',
  'nowmymail.com',
  'objectmail.com',
  'one-time.email',
  'oneoffemail.com',
  'opayq.com',
  'ownmail.net',
  'pokemail.net',
  'proxymail.eu',
  'putthisinyourspamdatabase.com',
  'rcpt.at',
  'receiveee.com',
  'rhyta.com',
  'rppkn.com',
  's0ny.net',
  'sharklasers.com',
  'shiftmail.com',
  'shortmail.com',
  'smellfear.com',
  'sneakemail.com',
  'sofimail.com',
  'sogetthis.com',
  'spam4.me',
  'spamavert.com',
  'spambob.com',
  'spambob.net',
  'spambob.org',
  'spambog.com',
  'spambog.de',
  'spambog.ru',
  'spambox.us',
  'spamcannon.com',
  'spamcannon.net',
  'spamcon.org',
  'spamcorptastic.com',
  'spamex.com',
  'spamfree24.org',
  'spamgourmet.com',
  'spamgourmet.net',
  'spamgourmet.org',
  'spamhereplease.com',
  'spamhole.com',
  'spamify.com',
  'spaml.com',
  'spaml.de',
  'spammotel.com',
  'spamobox.com',
  'spamspot.com',
  'spamthis.co.uk',
  'supergreatmail.com',
  'superrito.com',
  'suremail.info',
  'teleworm.us',
  'temp-mail.io',
  'temp-mail.org',
  'temp-mail.ru',
  'tempail.com',
  'tempalias.com',
  'tempe-mail.com',
  'tempemail.co.za',
  'tempemail.com',
  'tempemail.net',
  'tempinbox.co.uk',
  'tempinbox.com',
  'tempmail.com',
  'tempmail.de',
  'tempmail.eu',
  'tempmail.it',
  'tempmail.net',
  'tempmail.plus',
  'tempmail.us',
  'tempmailo.com',
  'tempomail.fr',
  'temporaryemail.net',
  'temporaryforwarding.com',
  'temporaryinbox.com',
  'tempr.email',
  'thankyou2010.com',
  'throwaway.email',
  'throwawaymail.com',
  'tmail.ws',
  'tmailinator.com',
  'tmpmail.net',
  'tmpmail.org',
  'tradermail.info',
  'trash-mail.at',
  'trash-mail.com',
  'trash-mail.de',
  'trash2009.com',
  'trashmail.at',
  'trashmail.com',
  'trashmail.de',
  'trashmail.me',
  'trashmail.net',
  'trashmail.org',
  'trashmail.ws',
  'turual.com',
  'uggsrock.com',
  'veryrealemail.com',
  'wegwerfmail.de',
  'wegwerfmail.net',
  'wegwerfmail.org',
  'wh4f.org',
  'willselfdestruct.com',
  'yepmail.net',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'zoemail.org',
]);

const domainDnsCache = new Map();

function matchesDomainSet(domain, set) {
  let current = domain;
  while (current) {
    if (set.has(current)) return true;
    const dotIdx = current.indexOf('.');
    if (dotIdx === -1) break;
    current = current.slice(dotIdx + 1);
  }
  return false;
}

function isStrictEmailSyntax(email) {
  if (!email || email.length > 160 || /[\r\n\s<>]/.test(email)) return false;
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || !domain || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
    if (!/^[a-z0-9-]+$/i.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,24}$/i.test(tld)) return false;
  return true;
}

/**
 * Synchronous validation checking syntax, fake/reserved patterns, and disposable providers.
 * Valid personal email providers (gmail.com, yahoo.com, outlook.com, etc.) are allowed
 * because ownership is verified via Email OTP.
 */
export function checkEmailSync(rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!isStrictEmailSyntax(email)) {
    return {
      ok: false,
      email,
      reason: 'invalid',
      message: `*${email || 'That'}* is not a valid email address. Please enter a valid email (e.g. name@domain.com).`,
    };
  }

  const [local, domain] = email.split('@');

  if (matchesDomainSet(domain, DISPOSABLE_EMAIL_DOMAINS)) {
    return {
      ok: false,
      email,
      reason: 'disposable',
      message: `Temporary/disposable email addresses (*${email}*) aren't allowed. Please enter a real email address.`,
    };
  }

  if (
    RESERVED_TLDS.some((suffix) => domain.endsWith(suffix)) ||
    matchesDomainSet(domain, RESERVED_OR_FAKE_DOMAINS) ||
    FAKE_LOCAL_PARTS.has(local)
  ) {
    return {
      ok: false,
      email,
      reason: 'fake',
      message: `Fake or placeholder email addresses (*${email}*) aren't allowed. Please enter your real email address.`,
    };
  }

  return { ok: true, email };
}

function setDnsCache(domain, entry) {
  if (domainDnsCache.size >= MAX_CACHE_ENTRIES && !domainDnsCache.has(domain)) {
    const oldest = domainDnsCache.keys().next().value;
    if (oldest !== undefined) domainDnsCache.delete(oldest);
  }
  domainDnsCache.set(domain, entry);
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' }));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isDefiniteMissingDnsError(err) {
  const code = String(err?.code || '').toUpperCase();
  return code === 'ENOTFOUND' || code === 'NXDOMAIN' || code === 'ENODATA';
}

/**
 * Full pre-OTP email validation: sync checks + bounded DNS MX / Null-MX / A/AAAA check.
 * Fails open only on transient DNS timeouts/network errors because Email OTP itself
 * proves the inbox is live.
 */
export async function validateEmailForOtp(
  rawEmail,
  { dnsResolver = dns, useCache = true, nowMs = Date.now() } = {},
) {
  const sync = checkEmailSync(rawEmail);
  if (!sync.ok) return sync;

  const domain = sync.email.split('@')[1];
  if (useCache) {
    const cached = domainDnsCache.get(domain);
    if (cached && cached.expiresAt > nowMs) {
      return cached.ok
        ? { ok: true, email: sync.email }
        : {
            ok: false,
            email: sync.email,
            reason: 'dead',
            message: `The email domain *@${domain}* appears inactive or cannot receive emails. Please enter a working email address.`,
          };
    }
  }

  try {
    const mxRecords = await withTimeout(dnsResolver.resolveMx(domain), DNS_TIMEOUT_MS);
    const activeMx = Array.isArray(mxRecords)
      ? mxRecords.filter((rec) => rec && String(rec.exchange || '').trim().length > 0)
      : [];
    if (activeMx.length > 0) {
      if (useCache) setDnsCache(domain, { ok: true, expiresAt: nowMs + CACHE_VALID_TTL_MS });
      return { ok: true, email: sync.email };
    }
    // RFC 7505 Null MX (exchange === "") explicitly signals the domain accepts no mail.
    if (Array.isArray(mxRecords) && mxRecords.length > 0) {
      if (useCache) setDnsCache(domain, { ok: false, expiresAt: nowMs + CACHE_DEAD_TTL_MS });
      return {
        ok: false,
        email: sync.email,
        reason: 'dead',
        message: `The email domain *@${domain}* does not accept emails. Please enter a working email address.`,
      };
    }
  } catch (err) {
    const code = String(err?.code || '').toUpperCase();
    if (code === 'ENOTFOUND' || code === 'NXDOMAIN') {
      if (useCache) setDnsCache(domain, { ok: false, expiresAt: nowMs + CACHE_DEAD_TTL_MS });
      return {
        ok: false,
        email: sync.email,
        reason: 'dead',
        message: `The email domain *@${domain}* does not exist. Please check for typos and enter a real email address.`,
      };
    }
    if (code !== 'ENODATA') {
      // Transient DNS issue / timeout — let Email OTP be the final proof of deliverability.
      return { ok: true, email: sync.email, dnsWarning: true };
    }
  }

  // RFC 5321 implicit MX fallback: check A / AAAA records when MX returns ENODATA/empty.
  try {
    const [aRes, aaaaRes] = await Promise.allSettled([
      withTimeout(dnsResolver.resolve4(domain), DNS_TIMEOUT_MS),
      withTimeout(dnsResolver.resolve6(domain), DNS_TIMEOUT_MS),
    ]);
    const hasIp =
      (aRes.status === 'fulfilled' && Array.isArray(aRes.value) && aRes.value.length > 0) ||
      (aaaaRes.status === 'fulfilled' && Array.isArray(aaaaRes.value) && aaaaRes.value.length > 0);
    if (hasIp) {
      if (useCache) setDnsCache(domain, { ok: true, expiresAt: nowMs + CACHE_VALID_TTL_MS });
      return { ok: true, email: sync.email };
    }
    const bothMissing =
      aRes.status === 'rejected' &&
      isDefiniteMissingDnsError(aRes.reason) &&
      aaaaRes.status === 'rejected' &&
      isDefiniteMissingDnsError(aaaaRes.reason);
    if (bothMissing) {
      if (useCache) setDnsCache(domain, { ok: false, expiresAt: nowMs + CACHE_DEAD_TTL_MS });
      return {
        ok: false,
        email: sync.email,
        reason: 'dead',
        message: `The email domain *@${domain}* appears inactive or cannot receive emails. Please enter a working email address.`,
      };
    }
  } catch {
    return { ok: true, email: sync.email, dnsWarning: true };
  }

  return { ok: true, email: sync.email, dnsWarning: true };
}

export function clearEmailDnsCache() {
  domainDnsCache.clear();
}
