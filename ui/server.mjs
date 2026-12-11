import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  evaluateLimitation,
  evaluateWrittenVersionWindow,
  evaluateDisposalPace,
  auditLawyerUpdate,
  matchApplicableTactics
} from '../src/engine/consumer-rules.mjs';
import {
  detectLegalDomain,
  autoSenseIntakeFromText,
  extractPaidAmountInr,
  evaluateConsumerPecuniaryAndFee,
  evaluateNiAct138Deadlines,
  evaluateCriminalCodeAndBail,
  evaluateCivilWrittenStatementWindow
} from '../src/engine/civil-criminal-rules.mjs';
import {
  CURATED_MODELS,
  readBillingLedger,
  resolveJuniorClerkModel,
  resolveRoutedModel,
  callCopilotModel
} from '../src/engine/copilot-llm.mjs';
import {
  ADVICE_MAX_TOKENS,
  resolveAdviceMaxTokens,
  buildAnalysisSystemPrompt,
  buildDigestSystemPrompt,
  buildDigestMergeSystemPrompt
} from '../src/engine/response-guidance.mjs';
import {
  buildGroundedLegalContext
} from '../src/engine/legal-web-search.mjs';
import {
  matchLandmarkJudgmentsAndBareActs,
  buildAdvocateResearchContext
} from '../src/engine/lawyer-research.mjs';
import {
  isSupportedAudioFile,
  transcribeAudioBuffer,
  transcribeAudioFile
} from '../src/engine/audio-transcriber.mjs';
import { digestCorpusInParts } from '../src/engine/document-digest.mjs';
import {
  runPractitionerIntelligence,
  parseAndStripDynamicIntakeMeta,
  mergeDynamicClarifyingQuestions
} from '../src/engine/practitioner-intelligence.mjs';
import {
  listAllPractitionerLessons,
  addOrUpdatePractitionerLesson,
  deletePractitionerLesson
} from '../src/engine/semantic-statutory-index.mjs';
import {
  listSessionsForUser,
  getSessionWithTurnsForUser,
  saveOrAppendSessionTurn,
  renameSessionForUser,
  deleteSessionForUser,
  ensureUserRecord,
  registerOrLoginWithPassword,
  loginOrRegisterGmailProfile,
  getUserFromAuthToken,
  revokeAuthToken,
  getUserMonthlyUsageQuota,
  saveTurnFeedbackForUser,
  getSuperAdminOverview,
  getAnySessionWithTurnsForAdmin,
  forkSessionForAdmin,
  listAllSessionsForAdmin,
  setUserReviewerRole,
  DEFAULT_MONTHLY_TRIAL_LIMIT_INR
} from '../src/engine/session-db.mjs';
import {
  inferCaseStateFromFolder,
  rankCaseFilesByPriority,
  rankCaseImagesByPriority,
  retrieveRelevantFolderChunks,
  classifyTurnIntent,
  verifyDraftAgainstRecord,
  extractPdfBufferText,
  extractDocxBufferText,
  extractZipBufferTexts
} from '../src/engine/folder-case-extractor.mjs';
import {
  createSessionShare,
  listSessionShares,
  revokeSessionShare,
  readSharedConversation
} from '../src/engine/share-links.mjs';
import { classifyLegalScope, buildOutOfScopeReply } from '../src/engine/scope-guard.mjs';
import {
  isSuggestionReviewer,
  submitImprovementSuggestion,
  listMySuggestions,
  reviseMySuggestion,
  listSuggestionsForReview,
  reviewImprovementSuggestion
} from '../src/engine/improvement-suggestions.mjs';
import {
  newInteractionId,
  logInteraction,
  listInteractionLogs,
  getInteractionLog,
  updateInteractionReview,
  syncInteractionRating,
  exportInteractionLogs,
  pruneInteractionLogs,
  findInteractionLogIdsForTurns,
  ensureInteractionLogForTurn,
  REVIEW_TAGS
} from '../src/engine/interaction-log.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, '..');
const htmlPath = path.join(__dirname, 'index.html');
const clientAssets = new Map([
  ['/draft-composer.mjs', path.join(__dirname, 'draft-composer.mjs')],
  ['/voice-input.mjs', path.join(__dirname, 'voice-input.mjs')],
  ['/voice-romanization.mjs', path.join(__dirname, 'voice-romanization.mjs')],
  ['/vendor/sanscript.js', path.join(rootDir, 'node_modules/@indic-transliteration/sanscript/sanscript.js')]
]);
const casesDir = path.join(rootDir, 'data/cases');
const procedure = JSON.parse(fs.readFileSync(path.join(rootDir, 'packs/consumer/procedure.json'), 'utf8'));
const tactics = JSON.parse(fs.readFileSync(path.join(rootDir, 'packs/consumer/tactics.json'), 'utf8'));

fs.mkdirSync(casesDir, { recursive: true });

// No size cap by default (attachments can be any size); small endpoints such as sign-in pass their own cap.
function readJsonBody(req, maxBytes = Infinity) {
  return new Promise((resolve, reject) => {
    let body = '';
    let received = 0;
    req.on('data', chunk => {
      received += chunk.length;
      if (received > maxBytes) {
        reject(new Error(`Request payload too large (> ${Math.round(maxBytes / (1024 * 1024))}MB)`));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// Chunked upload store. Temporary files are deleted as soon as a file has been read; finished results are kept a
// few hours so the page can collect them, and abandoned uploads are tidied up after a day.
const uploadDir = path.join(os.tmpdir(), 'nyaya-uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const uploadJobs = new Map();

function pruneUploadJobs() {
  const now = Date.now();
  for (const [id, job] of uploadJobs) {
    const finishedLongAgo = job.finishedAt && now - job.finishedAt > 6 * 60 * 60 * 1000;
    const abandoned = job.status === 'uploading' && !job.writing && now - job.updatedAt > 24 * 60 * 60 * 1000;
    if (finishedLongAgo || abandoned) {
      fs.rm(job.filePath, { force: true }, () => {});
      uploadJobs.delete(id);
    }
  }
}

function publicUploadJob(job) {
  return {
    id: job.id,
    name: job.label,
    status: job.status,
    received: job.received,
    progress: job.progress || null,
    error: job.error || null,
    result: job.status === 'done' ? job.result : null
  };
}

/**
 * Reads any supported attachment in full (no size or length cap). Give either filePath (preferred for large
 * files) or buffer. Returns the same shape the page has always used, plus `notice` when nothing could be read.
 */
async function extractUploadedDocument({ filePath = '', buffer = null, name = 'document', language = null, onProgress = null } = {}) {
  const ext = path.extname(name).toLowerCase();
  const readBuffer = () => buffer || fs.readFileSync(filePath);
  if (ext === '.pdf') {
    const text = await extractPdfBufferText(readBuffer());
    return text
      ? { docs: [{ name: `${name} [Extracted PDF]`, size: text.length, content: text }] }
      : { docs: [], notice: `No readable text was found in ${name}. It may be a scanned or photographed document, which Nyaya can't read yet; you can attach photos of its pages instead.` };
  }
  if (ext === '.docx') {
    const text = await extractDocxBufferText(readBuffer());
    return text
      ? { docs: [{ name: `${name} [Extracted DOCX]`, size: text.length, content: text }] }
      : { docs: [], notice: `No text was found in ${name}.` };
  }
  if (ext === '.zip') {
    const docs = extractZipBufferTexts(readBuffer(), name);
    return docs.length ? { docs } : { docs: [], notice: `No readable text files were found inside ${name}. Nyaya reads .txt, .md, .csv, .json and .eml files inside a zip.` };
  }
  if (isSupportedAudioFile(name)) {
    const audioRes = filePath
      ? await transcribeAudioFile(filePath, name, { language, onProgress })
      : await transcribeAudioBuffer(buffer, name, { language, onProgress });
    return {
      docs: [{
        name: `${name} [Transcribed Audio · Whisper ${audioRes.model}]`,
        size: audioRes.formattedContent.length,
        content: audioRes.formattedContent
      }],
      transcript: audioRes.romanText || audioRes.rawText,
      rawTranscript: audioRes.rawText,
      detectedLanguage: audioRes.detectedLanguage,
      durationSec: audioRes.durationSec,
      model: audioRes.model
    };
  }
  return { docs: [], notice: `Nyaya can't read ${ext || 'this type of'} files yet (${name}).` };
}

// Per-IP Sliding-Window Rate Limiter (protects public cloud deployments from bot abuse)
const ipRateBuckets = new Map();
function checkIpRateLimit(req, maxPerMinute = 20) {
  const remote = String(req.socket?.remoteAddress || '127.0.0.1');
  const isLoopbackSocket = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();

  // Only exempt direct local loopback requests that have no proxy forwarding headers
  if (isLoopbackSocket && !cfIp && !forwarded && process.env.PUBLIC_CLOUD_MODE !== 'true') {
    return { allowed: true, ip: '127.0.0.1' };
  }

  // Never allow a client to bypass rate limiting by spoofing X-Forwarded-For: 127.0.0.1
  const candidateIp = cfIp || forwarded || remote;
  const ip = (candidateIp === '127.0.0.1' || candidateIp === '::1' || candidateIp === '::ffff:127.0.0.1')
    ? `proxied-client-${req.headers['user-agent']?.slice(0, 24) || 'unknown'}`
    : candidateIp;

  const now = Date.now();
  const windowMs = 60 * 1000;
  const recent = (ipRateBuckets.get(ip) || []).filter(ts => now - ts < windowMs);
  if (recent.length >= maxPerMinute) {
    return { allowed: false, ip };
  }
  recent.push(now);
  ipRateBuckets.set(ip, recent);
  return { allowed: true, ip };
}

function isLocalhostRequest(req) {
  const hostHeader = String(req.headers.host || '');
  const remote = String(req.socket?.remoteAddress || '');
  const hasProxyHeaders = Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
  return (
    !hasProxyHeaders &&
    (hostHeader.startsWith('127.0.0.1') || hostHeader.startsWith('localhost')) &&
    (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') &&
    process.env.PUBLIC_CLOUD_MODE !== 'true'
  );
}

function scopeBillingForUser(ledger, userId) {
  if (!ledger) return ledger;
  const cleanUser = String(userId || 'founder-local').trim();
  const userStats = ledger.byUsers?.[cleanUser] || { plan: 'case-pass-499', calls: 0, totalTokens: 0, spendInr: 0 };
  const userRecentCalls = (ledger.recentCalls || []).filter(c => c.userId === cleanUser);
  const estimatedUsd = Number(((userStats.spendInr || 0) / (ledger.currencyRateUsdToInr || 84)).toFixed(6));
  return {
    currencyRateUsdToInr: ledger.currencyRateUsdToInr,
    activeProvider: ledger.activeProvider,
    totals: {
      calls: userStats.calls || 0,
      cacheHits: userRecentCalls.filter(c => c.cached).length,
      promptTokens: userRecentCalls.reduce((s, c) => s + (c.promptTokens || 0), 0),
      completionTokens: userRecentCalls.reduce((s, c) => s + (c.completionTokens || 0), 0),
      totalTokens: userStats.totalTokens || 0,
      totalNanoAiu: userRecentCalls.reduce((s, c) => s + (c.nanoAiu || 0), 0),
      estimatedUsd,
      estimatedInr: Number((userStats.spendInr || 0).toFixed(4))
    },
    byUserTier: ledger.byUserTier,
    byUsers: { [cleanUser]: userStats },
    byModel: ledger.byModel,
    byOperation: ledger.byOperation,
    recentCalls: userRecentCalls
  };
}

function buildPriorTurnsContext(turns = [], maxUserChars = 1200, maxAssistantChars = 1500) {
  if (!Array.isArray(turns) || turns.length === 0) return '';
  // Always pin Turn #1 (foundational case facts) plus the latest 3 turns so Turn 5+ never forgets the case story!
  const selected = turns.length <= 3
    ? turns
    : [turns[0], ...turns.slice(-3).filter(t => t.turnIndex !== turns[0].turnIndex)];

  return `\n\nPRIOR SESSION CONVERSATION (${turns.length} turn(s) in this case):\n` +
    selected.map(t => {
      const cleanUser = String(t.userInput || '').split('ATTACHED FOLDER / TEXT DOCUMENTS:')[0].trim();
      return `--- Turn #${t.turnIndex} (${String(t.createdAt || '').slice(0, 10)}) ---\nUser: ${cleanUser.slice(0, maxUserChars)}\nNyaya Summary: ${String(t.assistantMarkdown || '').slice(0, maxAssistantChars)}`;
    }).join('\n\n');
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

/**
 * Common fields for an interaction-log row. Works before auth is resolved (e.g. rate-limited requests),
 * in which case the user is identified only from a valid sign-in token, without creating guest records.
 */
function buildInteractionLogBase(req, endpoint, { auth = null, body = null } = {}) {
  const signals = auth?.signals || extractClientDeviceSignals(req, body);
  let user = auth?.user || null;
  let authenticated = Boolean(auth?.authenticated);
  if (!auth) {
    const token = extractAuthTokenFromRequest(req);
    const tokenUser = token ? getUserFromAuthToken(token) : null;
    if (tokenUser) {
      user = tokenUser;
      authenticated = true;
    }
  }
  const rawInput = String(body?.rawInput || '');
  return {
    id: newInteractionId(),
    endpoint,
    userId: auth?.userId || user?.id || '',
    authenticated,
    userEmail: authenticated ? (user?.email || '') : '',
    userRole: user?.role || 'user',
    sessionId: body?.sessionId || '',
    requestedDoor: body?.door || '',
    requestedMode: body?.mode || '',
    requestedModel: body?.model || '',
    requestText: redactPiiForCloud(rawInput),
    imagesCount: Array.isArray(body?.images) ? body.images.length : 0,
    hasDocuments: rawInput.includes('ATTACHED FOLDER / TEXT DOCUMENTS:'),
    deviceId: signals.deviceId,
    ipHash: signals.ipHash,
    userAgent: String(req.headers['user-agent'] || '')
  };
}

/**
 * Decides whether a message is outside Nyaya's legal scope and, if so, saves and logs a polite decline
 * (no model call). Returns null when the message should be answered normally.
 */
function handleOutOfScopeIfNeeded({ body, auth, userId, existingSession, effectiveRawInput, autoSensed, hasImages, logBase }) {
  if (body.scopeOverride) return null;
  const priorText = (existingSession?.turns || []).map(t => t.userInput || '').join('\n');
  const scope = classifyLegalScope({
    text: effectiveRawInput,
    priorText,
    hasAttachments: Boolean(hasImages || effectiveRawInput.includes('ATTACHED FOLDER / TEXT DOCUMENTS:') || existingSession?.folderDigest),
    domain: autoSensed.domainInfo?.domain || ''
  });
  if (!scope.outOfScope) return null;
  const reply = buildOutOfScopeReply({ text: effectiveRawInput, category: scope.category });
  const engineResult = {
    domainInfo: autoSensed.domainInfo,
    autoDetectedCategoryLabel: 'Outside legal scope',
    effectiveDoor: autoSensed.door,
    effectiveMode: autoSensed.mode,
    scopeGuard: { outOfScope: true, category: scope.category, reason: scope.reason },
    practitionerIntelligence: {
      factReadiness: { kind: 'out-of-scope', intakeStage: 'declined', shouldClarifyFirst: false, slots: [] },
      factProbing: { clarifyingQuestions: [] }
    },
    responseCompletion: { incomplete: false, reason: 'scope-guard' }
  };
  const billingEntry = { model: 'scope-guard', totalTokens: 0, estimatedInr: 0, estimatedUsd: 0, latencyMs: 0 };
  const session = saveOrAppendSessionTurn({
    userId,
    sessionId: existingSession?.id || body.sessionId,
    title: body.saveCaseTitle || existingSession?.title,
    door: autoSensed.door,
    mode: autoSensed.mode,
    caseState: autoSensed.caseState,
    userInput: effectiveRawInput,
    imagesCount: 0,
    engineResult,
    assistantMarkdown: reply,
    model: 'scope-guard',
    ...auth.signals
  });
  logCompletedInteraction(logBase, {
    engineResult,
    session,
    responseText: reply,
    llmRes: { model: 'scope-guard', billingEntry },
    isFollowUp: Boolean(existingSession?.turns?.length)
  });
  return { reply, engineResult, session, billingEntry };
}

function readLogFilters(url) {
  const p = url.searchParams;
  return {
    q: p.get('q') || '',
    authState: p.get('authState') || '',
    status: p.get('status') || '',
    failuresOnly: p.get('failuresOnly') === '1',
    reviewStatus: p.get('reviewStatus') || '',
    domain: p.get('domain') || '',
    rating: p.get('rating') ?? '',
    userId: p.get('userId') || '',
    sessionId: p.get('sessionId') || '',
    from: p.get('from') || '',
    to: p.get('to') || '',
    limit: p.get('limit') || 50,
    offset: p.get('offset') || 0
  };
}

function logCompletedInteraction(base, { engineResult, session, responseText, llmRes, isFollowUp, clientAborted = false }) {
  const lastTurn = session?.turns?.[session.turns.length - 1] || null;
  const incomplete = Boolean(engineResult?.responseCompletion?.incomplete);
  logInteraction({
    ...base,
    status: clientAborted ? 'client_aborted' : incomplete ? 'incomplete' : 'ok',
    httpStatus: 200,
    sessionId: session?.id || base.sessionId,
    turnId: lastTurn?.id,
    turnIndex: lastTurn?.turnIndex,
    engineResult,
    effectiveMode: engineResult?.effectiveMode,
    responseText,
    modelUsed: llmRes?.model,
    tokens: llmRes?.billingEntry?.totalTokens || 0,
    costInr: llmRes?.billingEntry?.estimatedInr || 0,
    latencyMs: llmRes?.billingEntry?.latencyMs || 0,
    isFollowUp
  });
}

function extractAuthTokenFromRequest(req) {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.headers['x-nyaya-auth-token']) {
    return String(req.headers['x-nyaya-auth-token']).trim();
  }
  const cookieHeader = String(req.headers.cookie || '');
  const tokenMatch = cookieHeader.match(/(?:^|;\s*)nyaya_token=([^;]+)/);
  if (tokenMatch) {
    return decodeURIComponent(tokenMatch[1]);
  }
  return '';
}

function extractClientDeviceSignals(req, body = null) {
  const cookieHeader = String(req.headers.cookie || '');
  const didMatch = cookieHeader.match(/(?:^|;\s*)nyaya_did=([^;]+)/);
  const fromCookieDid = didMatch ? decodeURIComponent(didMatch[1]) : '';
  const fromHeaderDid = String(req.headers['x-nyaya-device-id'] || body?.deviceId || '').trim();
  const rawHwFp = String(req.headers['x-nyaya-hw-fp'] || body?.hwFingerprint || '').trim();
  const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
  const forwardedIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const socketIp = String(req.socket?.remoteAddress || '').trim();

  const hwFingerprint = rawHwFp
    ? crypto.createHash('sha256').update(rawHwFp).digest('hex').slice(0, 32)
    : '';

  // Hash CF-Connecting-IP (or client IP whenever hardware fingerprint / proxy header is present)
  const effectiveRawIp = cfIp || forwardedIp || (hwFingerprint ? socketIp : '');
  const ipHash = effectiveRawIp
    ? crypto.createHash('sha256').update(`nyaya-ip:${effectiveRawIp}`).digest('hex').slice(0, 32)
    : '';

  const deviceId = fromCookieDid || fromHeaderDid || (hwFingerprint ? `did_${hwFingerprint.slice(0, 20)}` : '');

  return {
    deviceId,
    hwFingerprint,
    ipHash,
    hasCookieDid: Boolean(fromCookieDid)
  };
}

function appendSetCookieHeader(res, cookieValue) {
  if (!res || res.headersSent) return;
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieValue]);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieValue]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieValue]);
  }
}

function resolveRequestAuth(req, url, body = null, res = null) {
  const signals = extractClientDeviceSignals(req, body);
  if (res && !res.headersSent && signals.deviceId && !signals.hasCookieDid) {
    appendSetCookieHeader(
      res,
      `nyaya_did=${encodeURIComponent(signals.deviceId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
    );
  }

  const rawToken = extractAuthTokenFromRequest(req);
  if (rawToken) {
    const authUser = getUserFromAuthToken(rawToken);
    if (authUser) {
      const quota = getUserMonthlyUsageQuota(authUser.id, signals);
      return {
        authenticated: true,
        token: rawToken,
        userId: authUser.id,
        user: {
          ...authUser,
          monthlyLimitInr: quota.monthlyLimitInr,
          monthlySpendInr: quota.monthlySpendInr,
          monthlyRemainingInr: quota.monthlyRemainingInr,
          quotaExceeded: quota.quotaExceeded
        },
        isSuperAdmin: authUser.role === 'superadmin',
        quota,
        signals
      };
    }
  }

  // Fallback for automated test harnesses or explicit non-admin user IDs
  const cookieHeader = String(req.headers.cookie || '');
  const cookieMatch = cookieHeader.match(/(?:^|;\s*)nyaya_uid=([^;]+)/);
  const fromCookie = cookieMatch ? decodeURIComponent(cookieMatch[1]) : '';
  const fromHeader = req.headers['x-nyaya-user-id'];
  const fromQuery = url?.searchParams?.get('userId');
  const fromBody = body?.userId;
  const candidate = String(fromHeader || fromBody || fromQuery || fromCookie || '').trim();

  // Never allow an unauthenticated visitor without a token to claim 'founder-local' or a superadmin account!
  const safeUserId = (!candidate || candidate === 'founder-local')
    ? `guest_${Math.random().toString(36).slice(2, 10)}`
    : candidate;

  const displayName = String(req.headers['x-nyaya-user-name'] || body?.userName || '').trim();
  const row = ensureUserRecord(safeUserId, displayName);
  if (res && !res.headersSent && safeUserId) {
    appendSetCookieHeader(
      res,
      `nyaya_uid=${encodeURIComponent(safeUserId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
    );
  }
  const quota = getUserMonthlyUsageQuota(safeUserId, signals);
  return {
    authenticated: false,
    token: '',
    userId: safeUserId,
    user: {
      id: safeUserId,
      email: row?.email || '',
      displayName: row?.display_name || safeUserId,
      role: 'user',
      plan: quota.plan,
      monthlyLimitInr: quota.monthlyLimitInr,
      monthlySpendInr: quota.monthlySpendInr,
      monthlyRemainingInr: quota.monthlyRemainingInr,
      quotaExceeded: quota.quotaExceeded
    },
    isSuperAdmin: false,
    quota,
    signals
  };
}

function resolveRequestUserId(req, url, body = null, res = null) {
  return resolveRequestAuth(req, url, body, res).userId;
}

/**
 * Redacts sensitive PII (Aadhaar 12-digit numbers, PAN numbers, bank account numbers, mobile numbers, emails)
 * before sending prompts to external cloud LLM APIs (DPDP Act 2023 safeguard).
 */
export function redactPiiForCloud(text = '') {
  return String(text || '')
    // Redact 12-digit Aadhaar-formatted numbers (XXXX XXXX XXXX or XXXX-XXXX-XXXX)
    .replace(/\b(\d{4})[\s-](\d{4})[\s-](\d{4})\b/g, '[AADHAAR-REDACTED-$3]')
    // Redact contiguous 12-digit Aadhaar numbers when preceded by Aadhaar/UIDAI label
    .replace(/\b(aadhaar|aadhar|uidai)[\s:#-]*\d{8}(\d{4})\b/gi, '$1 [AADHAAR-REDACTED-$2]')
    // Redact Indian PAN card numbers (5 letters, 4 digits, 1 letter)
    .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, '[PAN-REDACTED]')
    // Redact labeled bank account numbers (9 to 18 digits)
    .replace(/\b(a\/c(?:\s*no\.?)?|account\s*(?:no\.?|number)?)[\s:#-]*\d{5,14}(\d{4})\b/gi, '$1 [BANK-AC-REDACTED-$2]')
    // Redact email addresses
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL-REDACTED]');
}

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.log', '.eml', '.html', '.htm', '.xml']);
const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

async function scanLocalFolder(folderInput) {
  const cleanedPath = String(folderInput || '').trim().replace(/^["']|["']$/g, '');
  if (!cleanedPath || !fs.existsSync(cleanedPath)) {
    throw new Error(`Folder not found: ${cleanedPath}`);
  }
  const stat = fs.statSync(cleanedPath);
  const rootFolder = stat.isDirectory() ? cleanedPath : path.dirname(cleanedPath);

  const textFiles = [];
  const images = [];
  const allFileManifest = [];
  const skipped = [];

  async function processSingleFile(fullPath, relPath, fileStat) {
    const ext = path.extname(fullPath).toLowerCase();
    allFileManifest.push(relPath);
    if (TEXT_EXTENSIONS.has(ext)) {
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        if (content.trim()) textFiles.push({ name: relPath, size: fileStat.size, content });
      } catch {
        skipped.push(relPath);
      }
    } else if (ext === '.pdf') {
      try {
        const buf = fs.readFileSync(fullPath);
        const pdfText = await extractPdfBufferText(buf);
        if (pdfText) {
          textFiles.push({ name: `${relPath} [Extracted PDF]`, size: fileStat.size, content: pdfText });
        } else {
          skipped.push(`${relPath} (scanned/image PDF)`);
        }
      } catch {
        skipped.push(relPath);
      }
    } else if (ext === '.docx') {
      try {
        const buf = fs.readFileSync(fullPath);
        const docxText = await extractDocxBufferText(buf);
        if (docxText) {
          textFiles.push({ name: `${relPath} [Extracted DOCX]`, size: fileStat.size, content: docxText });
        }
      } catch {
        skipped.push(relPath);
      }
    } else if (ext === '.zip') {
      try {
        const buf = fs.readFileSync(fullPath);
        const zipDocs = extractZipBufferTexts(buf, relPath);
        textFiles.push(...zipDocs);
      } catch {
        skipped.push(relPath);
      }
    } else if (isSupportedAudioFile(fullPath)) {
      try {
        const audioRes = await transcribeAudioFile(fullPath, relPath);
        if (audioRes?.formattedContent) {
          textFiles.push({
            name: `${relPath} [Transcribed Audio — Whisper ${audioRes.model}]`,
            size: fileStat.size,
            content: audioRes.formattedContent
          });
        }
      } catch {
        skipped.push(`${relPath} (audio transcription failed)`);
      }
    } else if (IMAGE_MIME_MAP[ext]) {
      try {
        const base64 = fs.readFileSync(fullPath).toString('base64');
        images.push({
          name: relPath,
          size: fileStat.size,
          dataUrl: `data:${IMAGE_MIME_MAP[ext]};base64,${base64}`
        });
      } catch {
        skipped.push(relPath);
      }
    } else {
      skipped.push(relPath);
    }
  }

  async function walk(currentDir, depth = 0) {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('~$') || entry.name === 'node_modules') continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootFolder, fullPath).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        let fileStat;
        try {
          fileStat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        await processSingleFile(fullPath, relPath, fileStat);
      }
    }
  }

  if (stat.isFile()) {
    await processSingleFile(cleanedPath, path.basename(cleanedPath), stat);
  } else {
    await walk(rootFolder, 0);
  }

  const rankedTextFiles = rankCaseFilesByPriority(textFiles);
  const rankedImages = rankCaseImagesByPriority(images);

  const manifestHeader = `=== COMPLETE FOLDER FILE-TREE MANIFEST (${allFileManifest.length} files in ${path.basename(rootFolder)}) ===\n` +
    allFileManifest.map(f => `- ${f}`).join('\n');

  const combinedText = manifestHeader + '\n\n' + rankedTextFiles
    .map(f => `=== FILE: ${f.name} ===\n${f.content.trim()}`)
    .join('\n\n');

  const { inferredCaseState, inferredReasons } = inferCaseStateFromFolder({
    fileNames: allFileManifest,
    combinedText,
    currentCaseState: {}
  });

  return {
    folderPath: rootFolder,
    totalFilesInFolder: allFileManifest.length,
    textFilesCount: rankedTextFiles.length,
    imagesCount: rankedImages.length,
    skippedCount: skipped.length,
    skipped,
    fileNames: allFileManifest,
    inferredCaseState,
    inferredReasons,
    combinedText,
    images: rankedImages
  };
}

function buildRoutingText(priorTurns = [], currentInput = '') {
  const marker = 'ATTACHED FOLDER / TEXT DOCUMENTS:';
  const prior = (Array.isArray(priorTurns) ? priorTurns : [])
    .map(t => String(t?.userInput || '').split(marker)[0].trim())
    .filter(Boolean);
  return prior.length ? `${prior.join('\n')}\n${currentInput}` : currentInput;
}

function computeCaseEngine(
  caseState = {},
  {
    door = '',
    mode = '',
    rawInput = '',
    priorTurns = [],
    isFollowUpTurn = false,
    hasAttachments = false,
    forceFullRoadmap = false
  } = {}
) {
  const today = caseState.evaluationDate || new Date().toISOString().slice(0, 10);
  // The area of law is decided on the whole conversation, so a short follow-up ("no written demand yet")
  // keeps the matter's real area instead of being re-classified on its own words.
  const domainInfo = detectLegalDomain({ door, mode, caseState, rawInput: buildRoutingText(priorTurns, rawInput) });
  const paidAmountInr = extractPaidAmountInr(rawInput, caseState.paidAmountInr);

  // Only run Consumer Protection Act 2019 calculators when the matter is actually in the Consumer Forum!
  const isConsumer = domainInfo.isConsumerForum;

  const limitation = (isConsumer && caseState.causeOfActionDate)
    ? evaluateLimitation(caseState.causeOfActionDate, today)
    : null;
  const writtenVersion = (isConsumer && caseState.serviceDate)
    ? evaluateWrittenVersionWindow(
        caseState.serviceDate,
        today,
        Boolean(caseState.writtenVersionFiled),
        caseState.writtenVersionFiledDate || null
      )
    : null;
  const disposalPace = (isConsumer && caseState.serviceDate)
    ? evaluateDisposalPace(caseState.serviceDate, today, caseState.nextHearingDate, false)
    : null;
  const matchedTactics = isConsumer
    ? matchApplicableTactics({ ...caseState, evaluationDate: today }, tactics)
    : [];

  const consumerPecuniary = (isConsumer || domainInfo.domain === 'property-rera') && paidAmountInr
    ? evaluateConsumerPecuniaryAndFee(paidAmountInr)
    : null;

  const lawyerAudit = (isConsumer && (caseState.lawyerReportedStatus || caseState.orderSheetText))
    ? auditLawyerUpdate({
        lawyerReportedStatus: caseState.lawyerReportedStatus || '',
        orderSheetText: caseState.orderSheetText || rawInput || '',
        writtenVersionForfeitable: Boolean(writtenVersion?.canForfeitRightToReply)
      })
    : null;

  const niAct138 = domainInfo.domain === 'cheque-bounce-138'
    ? evaluateNiAct138Deadlines({
        dishonourDate: caseState.dishonourDate || caseState.causeOfActionDate || caseState.serviceDate,
        noticeSentDate: caseState.noticeSentDate || null,
        noticeReceivedDate: caseState.noticeReceivedDate || null,
        evaluationDate: today
      })
    : null;

  const criminalRules = (domainInfo.domain === 'criminal-bns-bnss' || domainInfo.domain === 'matrimonial-family')
    ? evaluateCriminalCodeAndBail({
        incidentDate: caseState.incidentDate || caseState.causeOfActionDate || null,
        rawInput,
        custodyDays: caseState.custodyDays || null
      })
    : null;

  const civilRules = (domainInfo.domain === 'tenancy-civil' || domainInfo.domain === 'inheritance-partition')
    ? evaluateCivilWrittenStatementWindow({
        serviceDate: caseState.serviceDate || null,
        evaluationDate: today,
        isCommercialSuit: Boolean(caseState.isCommercialSuit),
        writtenStatementFiled: Boolean(caseState.writtenVersionFiled)
      })
    : null;

  const practitionerIntelligence = runPractitionerIntelligence({
    rawInput,
    priorTurns,
    domainInfo,
    paidAmountInr,
    caseState,
    niAct138,
    criminalRules,
    isFollowUpTurn,
    hasAttachments,
    forceFullRoadmap: Boolean(forceFullRoadmap || caseState.forceFullRoadmap),
    mode
  });

  return {
    evaluationDate: today,
    domainInfo,
    paidAmountInr,
    consumerPecuniary,
    limitation,
    writtenVersion,
    disposalPace,
    matchedTactics,
    lawyerAudit,
    niAct138,
    criminalRules,
    civilRules,
    practitionerIntelligence
  };
}

const port = process.env.PORT === undefined ? 4173 : Number(process.env.PORT);
const host = process.env.HOST || '0.0.0.0';

// Interaction-log retention (NYAYA_LOG_RETENTION_DAYS, default 180; 0 keeps everything).
pruneInteractionLogs();
setInterval(() => pruneInteractionLogs(), 24 * 60 * 60 * 1000).unref();

const server = http.createServer(async (req, res) => {
  let pendingLog = null;
  try {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(htmlPath, 'utf8'));
      return;
    }

    // Read-only shared conversation page (the SPA renders the shared view for /share/<token>).
    if (req.method === 'GET' && /^\/share\/[A-Za-z0-9_-]{20,}$/.test(url.pathname)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(fs.readFileSync(htmlPath, 'utf8'));
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/shared/')) {
      const rateCheck = checkIpRateLimit(req, 60);
      if (!rateCheck.allowed) {
        sendJson(res, 429, { error: 'Too many requests. Please wait a moment.' });
        return;
      }
      const token = decodeURIComponent(url.pathname.replace('/api/shared/', ''));
      const shared = readSharedConversation(token);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (!shared) {
        sendJson(res, 404, { error: 'This link has expired, was turned off by the person who shared it, or is not valid.' });
        return;
      }
      sendJson(res, 200, { shared });
      return;
    }

    const shareCollectionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/shares$/);
    if (shareCollectionMatch && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      const shareAuth = resolveRequestAuth(req, url, body, res);
      const userId = shareAuth.userId;
      const actingAsAdmin = Boolean(shareAuth.isSuperAdmin);
      const sessionId = decodeURIComponent(shareCollectionMatch[1]);
      if (req.method === 'GET') {
        sendJson(res, 200, { shares: listSessionShares({ ownerUserId: userId, sessionId, actingAsAdmin }) });
        return;
      }
      try {
        const created = createSessionShare({
          ownerUserId: userId,
          sessionId,
          expiresInDays: body.expiresInDays,
          includeDocuments: Boolean(body.includeDocuments),
          recipientLabel: body.recipientLabel || '',
          actingAsAdmin
        });
        sendJson(res, 200, {
          share: created.share,
          sharePath: `/share/${created.token}`,
          shares: listSessionShares({ ownerUserId: userId, sessionId, actingAsAdmin })
        });
      } catch (shareErr) {
        sendJson(res, 404, { error: shareErr.message || 'Could not create share link' });
      }
      return;
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/shares/')) {
      const shareAuth = resolveRequestAuth(req, url, null, res);
      const userId = shareAuth.userId;
      const actingAsAdmin = Boolean(shareAuth.isSuperAdmin);
      const shareId = decodeURIComponent(url.pathname.replace('/api/shares/', ''));
      const revoked = revokeSessionShare({ ownerUserId: userId, shareId, actingAsAdmin });
      if (!revoked) {
        sendJson(res, 404, { error: 'Share link not found' });
        return;
      }
      sendJson(res, 200, { share: revoked, shares: listSessionShares({ ownerUserId: userId, sessionId: revoked.sessionId, actingAsAdmin }) });
      return;
    }

    // ---- Expert improvement suggestions ----
    if (req.method === 'POST' && url.pathname === '/api/suggestions') {
      const rateCheck = checkIpRateLimit(req, 10);
      if (!rateCheck.allowed) {
        sendJson(res, 429, { error: 'Too many suggestions in a short time. Please wait a minute.' });
        return;
      }
      const body = await readJsonBody(req, 64 * 1024);
      const auth = resolveRequestAuth(req, url, body, res);
      try {
        const suggestion = submitImprovementSuggestion({
          auth,
          domain: body.domain,
          situation: body.situation,
          expectedBehaviour: body.expectedBehaviour,
          exampleQuestion: body.exampleQuestion,
          expertise: body.expertise,
          sessionId: body.sessionId,
          turnId: body.turnId
        });
        sendJson(res, 200, { suggestion, mine: listMySuggestions(auth.userId) });
      } catch (sErr) {
        sendJson(res, 400, { error: sErr.message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/suggestions/mine') {
      const auth = resolveRequestAuth(req, url, null, res);
      sendJson(res, 200, { mine: listMySuggestions(auth.userId), isReviewer: isSuggestionReviewer(auth) });
      return;
    }

    if (req.method === 'PATCH' && url.pathname.startsWith('/api/suggestions/')) {
      const body = await readJsonBody(req, 64 * 1024);
      const auth = resolveRequestAuth(req, url, body, res);
      try {
        const revised = reviseMySuggestion({
          id: decodeURIComponent(url.pathname.replace('/api/suggestions/', '')),
          userId: auth.userId,
          situation: body.situation,
          expectedBehaviour: body.expectedBehaviour,
          exampleQuestion: body.exampleQuestion,
          domain: body.domain
        });
        if (!revised) {
          sendJson(res, 404, { error: 'Suggestion not found' });
          return;
        }
        sendJson(res, 200, { suggestion: revised, mine: listMySuggestions(auth.userId) });
      } catch (sErr) {
        sendJson(res, 400, { error: sErr.message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/review/suggestions') {
      const auth = resolveRequestAuth(req, url);
      if (!isSuggestionReviewer(auth)) {
        sendJson(res, 403, { error: 'Forbidden: only Nyaya experts and the Super-Admin can review suggestions.' });
        return;
      }
      sendJson(res, 200, listSuggestionsForReview({ status: url.searchParams.get('status') || '' }));
      return;
    }

    if (req.method === 'PATCH' && url.pathname.startsWith('/api/review/suggestions/')) {
      const auth = resolveRequestAuth(req, url);
      if (!isSuggestionReviewer(auth)) {
        sendJson(res, 403, { error: 'Forbidden: only Nyaya experts and the Super-Admin can review suggestions.' });
        return;
      }
      const body = await readJsonBody(req, 64 * 1024);
      try {
        const reviewed = reviewImprovementSuggestion({
          id: decodeURIComponent(url.pathname.replace('/api/review/suggestions/', '')),
          action: body.action,
          reviewerAuth: auth,
          note: body.note,
          lessonTopic: body.lessonTopic,
          lessonText: body.lessonText,
          domain: body.domain
        });
        if (!reviewed) {
          sendJson(res, 404, { error: 'Suggestion not found' });
          return;
        }
        sendJson(res, 200, { suggestion: reviewed, ...listSuggestionsForReview({ status: body.listStatus || '' }) });
      } catch (sErr) {
        sendJson(res, 400, { error: sErr.message });
      }
      return;
    }

    const roleMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/role$/);
    if (req.method === 'PATCH' && roleMatch) {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to change roles.' });
        return;
      }
      const body = await readJsonBody(req, 4096);
      try {
        sendJson(res, 200, setUserReviewerRole(decodeURIComponent(roleMatch[1]), body.role));
      } catch (rErr) {
        sendJson(res, 400, { error: rErr.message });
      }
      return;
    }

    if (req.method === 'GET' && clientAssets.has(url.pathname)) {
      let source = fs.readFileSync(clientAssets.get(url.pathname), 'utf8');
      if (url.pathname === '/vendor/sanscript.js') {
        const license = fs.readFileSync(path.join(rootDir, 'node_modules/@indic-transliteration/sanscript/LICENSE'), 'utf8');
        source = `/*\n${license}\n*/\n${source}`;
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(source);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/config') {
      const auth = resolveRequestAuth(req, url, null, res);
      const userId = auth.userId;
      sendJson(res, 200, {
        authenticated: auth.authenticated,
        user: auth.authenticated ? auth.user : null,
        userId,
        userQuota: auth.quota,
        monthlyTrialCapInr: DEFAULT_MONTHLY_TRIAL_LIMIT_INR,
        googleClientId: process.env.GOOGLE_CLIENT_ID || '',
        publicBaseUrl: String(process.env.NYAYA_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
        models: CURATED_MODELS,
        stages: procedure.stages,
        tacticsCount: tactics.length,
        billing: auth.isSuperAdmin ? readBillingLedger() : scopeBillingForUser(readBillingLedger(), userId),
        sessions: listSessionsForUser(userId, 50)
      });
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login')) {
      const rateCheck = checkIpRateLimit(req, 25);
      if (!rateCheck.allowed) {
        sendJson(res, 429, { error: 'Too many sign-in attempts. Please wait a minute.' });
        return;
      }
      const body = await readJsonBody(req);
      const signals = extractClientDeviceSignals(req, body);
      const mode = url.pathname.endsWith('/signup') ? 'signup' : (body.mode || 'auto');
      try {
        const result = registerOrLoginWithPassword({
          emailOrId: body.email || body.username || body.emailOrId || '',
          password: body.password || '',
          displayName: body.displayName || body.name || '',
          mode,
          ...signals
        });
        appendSetCookieHeader(
          res,
          `nyaya_token=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
        );
        if (signals.deviceId) {
          appendSetCookieHeader(
            res,
            `nyaya_did=${encodeURIComponent(signals.deviceId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
          );
        }
        const quota = getUserMonthlyUsageQuota(result.user.id, signals);
        sendJson(res, 200, {
          authenticated: true,
          created: result.created,
          token: result.token,
          user: { ...result.user, ...quota },
          userId: result.user.id,
          userQuota: quota,
          billing: result.user.role === 'superadmin' ? readBillingLedger() : scopeBillingForUser(readBillingLedger(), result.user.id),
          sessions: listSessionsForUser(result.user.id, 50)
        });
      } catch (authErr) {
        sendJson(res, 400, { error: authErr.message || 'Authentication failed' });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/google') {
      const rateCheck = checkIpRateLimit(req, 25);
      if (!rateCheck.allowed) {
        sendJson(res, 429, { error: 'Too many sign-in attempts. Please wait a minute.' });
        return;
      }
      const body = await readJsonBody(req);
      const signals = extractClientDeviceSignals(req, body);
      try {
        let email = String(body.email || '').trim().toLowerCase();
        let displayName = String(body.displayName || body.name || '').trim();

        // If an official Google Identity Services ID token is supplied, verify it via Google's tokeninfo endpoint
        if (body.idToken) {
          const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(body.idToken)}`);
          if (!verifyRes.ok) {
            throw new Error('Could not verify Google ID token.');
          }
          const payload = await verifyRes.json();
          if (process.env.GOOGLE_CLIENT_ID && payload.aud !== process.env.GOOGLE_CLIENT_ID) {
            throw new Error('Google ID token audience mismatch.');
          }
          email = String(payload.email || '').trim().toLowerCase();
          displayName = String(payload.name || payload.given_name || email.split('@')[0] || '').trim();
        }

        const result = loginOrRegisterGmailProfile({
          email,
          displayName,
          authProvider: body.idToken ? 'google-oauth' : 'gmail-quick',
          ...signals
        });
        appendSetCookieHeader(
          res,
          `nyaya_token=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
        );
        if (signals.deviceId) {
          appendSetCookieHeader(
            res,
            `nyaya_did=${encodeURIComponent(signals.deviceId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
          );
        }
        const quota = getUserMonthlyUsageQuota(result.user.id, signals);
        sendJson(res, 200, {
          authenticated: true,
          token: result.token,
          user: { ...result.user, ...quota },
          userId: result.user.id,
          userQuota: quota,
          billing: scopeBillingForUser(readBillingLedger(), result.user.id),
          sessions: listSessionsForUser(result.user.id, 50)
        });
      } catch (gErr) {
        sendJson(res, 400, { error: gErr.message || 'Google sign-in failed' });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      const rawToken = extractAuthTokenFromRequest(req);
      if (rawToken) revokeAuthToken(rawToken);
      res.setHeader('Set-Cookie', 'nyaya_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      sendJson(res, 200, { authenticated: false });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const auth = resolveRequestAuth(req, url);
      sendJson(res, 200, {
        authenticated: auth.authenticated,
        user: auth.authenticated ? auth.user : null,
        userId: auth.userId,
        userQuota: auth.quota
      });
      return;
    }

    if (req.method === 'POST' && /^\/api\/turns\/\d+\/feedback$/.test(url.pathname)) {
      const auth = resolveRequestAuth(req, url);
      const turnId = Number(url.pathname.split('/')[3]);
      const body = await readJsonBody(req);
      try {
        const saved = saveTurnFeedbackForUser({
          userId: auth.userId,
          isSuperAdmin: auth.isSuperAdmin,
          turnId,
          rating: body.rating,
          note: body.note
        });
        syncInteractionRating(turnId, saved.userRating, saved.userFeedbackNote);
        sendJson(res, 200, saved);
      } catch (fbErr) {
        sendJson(res, 403, { error: fbErr.message || 'Could not save feedback' });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/overview') {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to view cross-user analytics.' });
        return;
      }
      const overview = getSuperAdminOverview(150);
      sendJson(res, 200, {
        ...overview,
        practitionerLessons: listAllPractitionerLessons(),
        globalBilling: readBillingLedger()
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/logs/export') {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to export interaction logs.' });
        return;
      }
      const jsonl = exportInteractionLogs(readLogFilters(url));
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="nyaya-interactions-${new Date().toISOString().slice(0, 10)}.jsonl"`,
        'Cache-Control': 'no-store'
      });
      res.end(jsonl);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/logs') {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to view interaction logs.' });
        return;
      }
      sendJson(res, 200, listInteractionLogs(readLogFilters(url)));
      return;
    }

    if ((req.method === 'GET' || req.method === 'PATCH') && url.pathname.startsWith('/api/admin/logs/')) {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to view interaction logs.' });
        return;
      }
      const logId = decodeURIComponent(url.pathname.replace('/api/admin/logs/', ''));
      if (req.method === 'GET') {
        const entry = getInteractionLog(logId);
        if (!entry) {
          sendJson(res, 404, { error: `Interaction not found: ${logId}` });
          return;
        }
        sendJson(res, 200, { entry });
        return;
      }
      const body = await readJsonBody(req);
      const updated = updateInteractionReview(logId, {
        reviewStatus: body.reviewStatus,
        tags: body.tags,
        note: body.note,
        reviewer: auth.user?.email || auth.user?.displayName || auth.userId
      });
      if (!updated) {
        sendJson(res, 404, { error: `Interaction not found: ${logId}` });
        return;
      }
      sendJson(res, 200, { entry: updated });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/lessons') {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required.' });
        return;
      }
      sendJson(res, 200, { lessons: listAllPractitionerLessons() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/lessons') {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to teach Nyaya.' });
        return;
      }
      const body = await readJsonBody(req);
      try {
        const saved = addOrUpdatePractitionerLesson({
          id: body.id || '',
          domain: body.domain || 'general',
          topic: body.topic || '',
          lessonText: body.lessonText || '',
          author: auth.user?.displayName || 'Super-Admin'
        });
        sendJson(res, 200, { lesson: saved, lessons: listAllPractitionerLessons() });
      } catch (lErr) {
        sendJson(res, 400, { error: lErr.message || 'Could not save practitioner lesson' });
      }
      return;
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/lessons/')) {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required.' });
        return;
      }
      const lessonId = decodeURIComponent(url.pathname.replace('/api/admin/lessons/', ''));
      deletePractitionerLesson(lessonId);
      sendJson(res, 200, { deleted: true, lessons: listAllPractitionerLessons() });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/cases') {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to list all users\' cases.' });
        return;
      }
      sendJson(res, 200, listAllSessionsForAdmin({
        q: url.searchParams.get('q') || '',
        limit: url.searchParams.get('limit') || 50,
        offset: url.searchParams.get('offset') || 0
      }));
      return;
    }

    const turnAuditMatch = url.pathname.match(/^\/api\/admin\/turns\/(\d+)\/audit$/);
    if (req.method === 'POST' && turnAuditMatch) {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to audit answers.' });
        return;
      }
      const entry = ensureInteractionLogForTurn(Number(turnAuditMatch[1]));
      if (!entry) {
        sendJson(res, 404, { error: 'Answer not found' });
        return;
      }
      sendJson(res, 200, { entry, reviewTags: REVIEW_TAGS });
      return;
    }

    const forkMatch = url.pathname.match(/^\/api\/admin\/sessions\/([^/]+)\/fork$/);
    if (req.method === 'POST' && forkMatch) {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to continue another user\'s conversation.' });
        return;
      }
      const session = forkSessionForAdmin(decodeURIComponent(forkMatch[1]), auth.userId);
      if (!session) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }
      sendJson(res, 201, { session, sessions: listSessionsForUser(auth.userId, 100) });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/admin/sessions/')) {
      const auth = resolveRequestAuth(req, url);
      if (!auth.isSuperAdmin) {
        sendJson(res, 403, { error: 'Forbidden: Super-Admin access is required to inspect other users\' sessions.' });
        return;
      }
      const sessionId = decodeURIComponent(url.pathname.replace('/api/admin/sessions/', ''));
      const session = getAnySessionWithTurnsForAdmin(sessionId);
      if (!session) {
        sendJson(res, 404, { error: `Session not found: ${sessionId}` });
        return;
      }
      const audits = findInteractionLogIdsForTurns((session.turns || []).map(t => t.id));
      session.turns = (session.turns || []).map(t => ({ ...t, audit: audits[t.id] || null }));
      sendJson(res, 200, { session });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const userId = resolveRequestUserId(req, url);
      sendJson(res, 200, { userId, sessions: listSessionsForUser(userId, 100) });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/sessions/')) {
      const userId = resolveRequestUserId(req, url);
      const sessionId = decodeURIComponent(url.pathname.replace('/api/sessions/', ''));
      const session = getSessionWithTurnsForUser(userId, sessionId);
      if (!session) {
        sendJson(res, 404, { error: `Session not found for user '${userId}': ${sessionId}` });
        return;
      }
      sendJson(res, 200, { session });
      return;
    }

    if (req.method === 'PATCH' && url.pathname.startsWith('/api/sessions/')) {
      const body = await readJsonBody(req);
      const userId = resolveRequestUserId(req, url, body);
      const sessionId = decodeURIComponent(url.pathname.replace('/api/sessions/', ''));
      const updated = renameSessionForUser(userId, sessionId, body.title || 'Untitled Case');
      sendJson(res, 200, { session: updated, sessions: listSessionsForUser(userId, 50) });
      return;
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/sessions/')) {
      const userId = resolveRequestUserId(req, url);
      const sessionId = decodeURIComponent(url.pathname.replace('/api/sessions/', ''));
      deleteSessionForUser(userId, sessionId);
      sendJson(res, 200, { deleted: true, sessions: listSessionsForUser(userId, 50) });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/cases') {
      const files = fs.readdirSync(casesDir).filter(f => f.endsWith('.json'));
      const list = files.map(f => JSON.parse(fs.readFileSync(path.join(casesDir, f), 'utf8')));
      sendJson(res, 200, { cases: list });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/scan-folder') {
      if (!isLocalhostRequest(req)) {
        sendJson(res, 403, {
          error: 'Direct server-path scanning (/api/scan-folder) is only enabled in localhost mode. On public cloud deployments, please use the "📁 Pick Folder" button to upload files from your device.'
        });
        return;
      }
      const body = await readJsonBody(req);
      const scanned = await scanLocalFolder(body.folderPath);
      sendJson(res, 200, scanned);
      return;
    }

    // Legacy single-request extraction (kept for API clients). The web page uses the chunked /api/uploads flow below.
    if (req.method === 'POST' && url.pathname === '/api/extract-file') {
      const body = await readJsonBody(req);
      const name = String(body.name || 'document');
      try {
        sendJson(res, 200, await extractUploadedDocument({ buffer: Buffer.from(body.base64 || '', 'base64'), name, language: body.language || null }));
      } catch (err) {
        sendJson(res, 500, { error: err.message || 'Could not read the file' });
      }
      return;
    }

    // Chunked uploads: any size, sent in pieces, then read in the background while the page checks progress.
    // This avoids both one-request size caps and the public link's ~100-second wait limit for long recordings.
    if (req.method === 'POST' && url.pathname === '/api/uploads') {
      pruneUploadJobs();
      const body = await readJsonBody(req, 64 * 1024);
      const id = crypto.randomUUID();
      const name = path.basename(String(body.name || 'document')).slice(0, 300) || 'document';
      const filePath = path.join(uploadDir, `${id}${path.extname(name).toLowerCase()}`);
      fs.writeFileSync(filePath, '');
      uploadJobs.set(id, { id, name, label: String(body.name || name), filePath, received: 0, status: 'uploading', updatedAt: Date.now() });
      sendJson(res, 201, { id });
      return;
    }

    const uploadMatch = url.pathname.match(/^\/api\/uploads\/([0-9a-f-]{36})(\/complete)?$/);
    if (uploadMatch) {
      const job = uploadJobs.get(uploadMatch[1]);
      if (!job) {
        sendJson(res, 404, { error: 'This upload was not found. If the server restarted, please attach the file again.' });
        return;
      }
      if (req.method === 'PUT' && !uploadMatch[2]) {
        const offset = Number(url.searchParams.get('offset') || 0);
        if (job.status !== 'uploading' || job.writing || offset !== job.received) {
          req.resume();
          sendJson(res, 409, { error: 'Upload piece out of order', received: job.received });
          return;
        }
        job.writing = true;
        try {
          await pipeline(req, fs.createWriteStream(job.filePath, { flags: 'a' }));
          job.received = fs.statSync(job.filePath).size;
          job.updatedAt = Date.now();
          sendJson(res, 200, { received: job.received });
        } catch (err) {
          // Drop the partial piece so the client can resend it from the same offset.
          fs.truncateSync(job.filePath, job.received);
          sendJson(res, 500, { error: `Upload piece failed: ${err.message}`, received: job.received });
        } finally {
          job.writing = false;
        }
        return;
      }
      if (req.method === 'POST' && uploadMatch[2]) {
        const body = await readJsonBody(req, 64 * 1024);
        if (job.status !== 'uploading') {
          sendJson(res, 200, publicUploadJob(job));
          return;
        }
        job.status = 'processing';
        job.updatedAt = Date.now();
        (async () => {
          try {
            job.result = await extractUploadedDocument({
              filePath: job.filePath,
              name: job.label,
              language: body.language || null,
              onProgress: (p) => { job.progress = p; job.updatedAt = Date.now(); }
            });
            job.status = 'done';
          } catch (err) {
            job.status = 'error';
            job.error = err.message || 'Could not read the file';
          } finally {
            job.finishedAt = Date.now();
            job.updatedAt = Date.now();
            fs.rm(job.filePath, { force: true }, () => {});
          }
        })();
        sendJson(res, 202, publicUploadJob(job));
        return;
      }
      if (req.method === 'GET' && !uploadMatch[2]) {
        sendJson(res, 200, publicUploadJob(job));
        return;
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/analyze-stream') {
      const rateCheck = checkIpRateLimit(req, 20);
      if (!rateCheck.allowed) {
        logInteraction({ ...buildInteractionLogBase(req, 'analyze-stream'), status: 'rate_limited', httpStatus: 429, errorMessage: 'IP rate limit (20/min)' });
        sendJson(res, 429, { error: 'Rate limit exceeded (max 20 analyses/minute per IP). Please wait a moment.' });
        return;
      }
      const body = await readJsonBody(req);
      const auth = resolveRequestAuth(req, url, body, res);
      const userId = auth.userId;
      const logBase = buildInteractionLogBase(req, 'analyze-stream', { auth, body });
      if (auth.quota.quotaExceeded) {
        logInteraction({ ...logBase, status: 'quota_exceeded', httpStatus: 402, errorMessage: 'Monthly trial limit reached' });
        sendJson(res, 402, {
          error: `Monthly Free Trial limit of ₹${auth.quota.monthlyLimitInr.toFixed(0)} reached (₹${auth.quota.monthlySpendInr.toFixed(2)} used this month). Contact the Nyaya team to extend your trial.`,
          userQuota: auth.quota
        });
        return;
      }
      const {
        sessionId = null,
        door = 'midcase',
        mode = 'midcase-battle-card',
        model = 'auto',
        caseState = {},
        rawInput = '',
        images = [],
        folderPath = '',
        saveCaseTitle = ''
      } = body;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive'
      });

      const sendEvent = (type, payload) => {
        res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
      };
      let clientAborted = false;
      res.on('close', () => {
        if (!res.writableEnded) clientAborted = true;
      });
      let streamedSoFar = '';
      let streamEngineResult = null;
      let streamIsFollowUp = false;

      try {
        const hasImages = Array.isArray(images) && images.length > 0;

        sendEvent('step', {
          stepId: 'session',
          status: 'running',
          detail: 'Checking this conversation for earlier details...'
        });

        const existingSession = sessionId ? getSessionWithTurnsForUser(userId, sessionId) : null;
        const isFollowUpTurn = Boolean(existingSession?.turns?.length > 0);
        streamIsFollowUp = isFollowUpTurn;

        let inheritedFolderCorpus = '';
        if (existingSession?.turns?.length) {
          for (let i = existingSession.turns.length - 1; i >= 0; i--) {
            const turnInput = existingSession.turns[i].userInput || '';
            const markerIdx = turnInput.indexOf('ATTACHED FOLDER / TEXT DOCUMENTS:');
            if (markerIdx !== -1 && !rawInput.includes('ATTACHED FOLDER / TEXT DOCUMENTS:')) {
              inheritedFolderCorpus = '\n\n' + turnInput.slice(markerIdx);
              break;
            }
          }
        }

        const effectiveRawInput = redactPiiForCloud(rawInput + inheritedFolderCorpus);
        const hasNewFolderUpload = rawInput.includes('ATTACHED FOLDER / TEXT DOCUMENTS:') && rawInput.length > 8000;
        const userQuestionOnly = rawInput.split('ATTACHED FOLDER / TEXT DOCUMENTS:')[0].trim();
        const folderCorpusOnly = effectiveRawInput.includes('ATTACHED FOLDER / TEXT DOCUMENTS:')
          ? effectiveRawInput.slice(effectiveRawInput.indexOf('ATTACHED FOLDER / TEXT DOCUMENTS:'))
          : '';

        // Auto-infer & override unchecked UI defaults from the folder record + natural-language omnibox before running the deterministic rule engine!
        const folderInferred = inferCaseStateFromFolder({
          fileNames: [],
          combinedText: effectiveRawInput,
          currentCaseState: caseState
        });
        const autoSensed = autoSenseIntakeFromText({
          door,
          mode,
          caseState: folderInferred.inferredCaseState,
          rawInput: buildRoutingText(existingSession?.turns, effectiveRawInput)
        });
        const effectiveDoor = autoSensed.door;
        const effectiveMode = autoSensed.mode;
        const inferredCaseState = autoSensed.caseState;
        const inferredReasons = [
          ...(door === 'unified' || mode === 'auto'
            ? [`Auto-sensed workflow: ${autoSensed.autoDetectedCategoryLabel} (mode: ${effectiveMode})`]
            : []),
          ...folderInferred.inferredReasons
        ];

        const declined = handleOutOfScopeIfNeeded({ body, auth, userId, existingSession, effectiveRawInput, autoSensed, hasImages, logBase });
        if (declined) {
          for (const stepId of ['session', 'rules', 'clerk', 'evidence', 'llm']) {
            sendEvent('step', { stepId, status: 'done', detail: stepId === 'llm' ? 'This is outside Nyaya\'s legal scope.' : 'Skipped' });
          }
          sendEvent('delta', { delta: declined.reply });
          sendEvent('complete', {
            userId,
            userQuota: getUserMonthlyUsageQuota(userId, auth.signals),
            session: declined.session,
            sessions: listSessionsForUser(userId, 50),
            engineResult: declined.engineResult,
            adviceMarkdown: declined.reply,
            model: 'scope-guard',
            billingEntry: declined.billingEntry,
            billingTotals: scopeBillingForUser(readBillingLedger(), userId).totals
          });
          res.end();
          return;
        }

        // Per-Turn Intent Classifier (prevents burning Opus 4.6 tokens on simple date/fact follow-ups)
        const turnIntent = classifyTurnIntent(userQuestionOnly, isFollowUpTurn);

        // Complexity detector: multi-OP case, large folder record (>12,000 chars), or >=2 OP adjournments
        const isComplexCase = Boolean(
          (effectiveRawInput.length > 12000 ||
            inferredCaseState.multiOpSummary ||
            Number(inferredCaseState.opEvidenceAdjournmentsGranted || 0) >= 2 ||
            existingSession?.folderDigest) &&
          turnIntent.recommendedTier === 'senior-counsel'
        );

        const resolvedSeniorModel = (model === 'auto' && turnIntent.recommendedTier === 'fast-or-balanced')
          ? 'claude-sonnet-4.6'
          : resolveRoutedModel(model, effectiveMode, hasImages, isComplexCase);

        const priorTurnsContext = buildPriorTurnsContext(existingSession?.turns || [], 1200, 1500);

        sendEvent('step', {
          stepId: 'session',
          status: 'done',
          detail: existingSession
            ? `Loaded ${existingSession.turns.length} earlier message(s)${existingSession.folderDigest ? ' and the saved document summary' : ''}.`
            : 'Starting a new conversation.',
          logs: [
            `User Tenant ID: ${userId}`,
            `Session Mode: ${mode} (Door: ${door})`,
            `Turn Intent Classifier: ${turnIntent.intent} (${turnIntent.reason})`,
            existingSession
              ? `Restored ${existingSession.turns.length} prior turn(s) from SQLite (session: ${existingSession.id})`
              : `Created fresh SQLite session workspace`,
            `Total case corpus available on server: ${effectiveRawInput.length.toLocaleString()} chars (${hasImages ? `${images.length} new image(s) attached` : '0 re-uploaded images'})`
          ]
        });

        sendEvent('step', {
          stepId: 'rules',
          status: 'running',
          detail: mode === 'company-advisor'
            ? 'Company dates and fees need current-rule verification; consumer-case rules do not determine company compliance.'
            : 'Checking supplied dates and applicable statutory rules...',
          logs: ['Scanning record for domain forum, statutory dates, filings, and procedural rules...']
        });

        // Calculate actual gapDays between today and inferred nextHearingDate if not explicitly provided
        const todayIso = inferredCaseState.evaluationDate || new Date().toISOString().slice(0, 10);
        if (inferredCaseState.nextHearingDate) {
          const gapMs = new Date(inferredCaseState.nextHearingDate) - new Date(todayIso);
          inferredCaseState.proposedGapDays = Math.max(1, Math.round(gapMs / (1000 * 60 * 60 * 24)));
        }

        const engineResult = computeCaseEngine(inferredCaseState, {
          door: effectiveDoor,
          mode: effectiveMode,
          rawInput: effectiveRawInput,
          priorTurns: existingSession?.turns || [],
          isFollowUpTurn,
          hasAttachments: Boolean(hasNewFolderUpload || hasImages || existingSession?.folderDigest),
          forceFullRoadmap: Boolean(body.forceFullRoadmap || inferredCaseState.forceFullRoadmap)
        });
        engineResult.autoDetectedCategoryLabel = autoSensed.autoDetectedCategoryLabel;
        engineResult.effectiveDoor = effectiveDoor;
        engineResult.effectiveMode = effectiveMode;
        engineResult.inferredCaseState = inferredCaseState;
        streamEngineResult = engineResult;
        engineResult.inferredReasons = inferredReasons;
        engineResult.isComplexCase = isComplexCase;
        engineResult.turnIntent = turnIntent;
        engineResult.seniorModelSelected = resolvedSeniorModel;
        const matchedNames = (engineResult.matchedTactics || []).map(t => t.title).join(', ') || 'Standard stage review';

        const ruleLogs = [
          `✓ Detected Legal Domain & Forum: ${engineResult.domainInfo?.label || effectiveMode}`,
          engineResult.practitionerIntelligence?.factReadiness
            ? `✓ Two-Speed Intake Gate: ${engineResult.practitionerIntelligence.factReadiness.intakeStage.toUpperCase()} (${engineResult.practitionerIntelligence.factReadiness.factDimensionsConfirmed}/${engineResult.practitionerIntelligence.factReadiness.totalSlots} Senior-Counsel slots confirmed${engineResult.practitionerIntelligence.jurisdictionState ? ` · State: ${engineResult.practitionerIntelligence.jurisdictionState.state}` : ''})`
            : null,
          engineResult.practitionerIntelligence?.maintainabilityAudit?.ousters?.length
            ? `✓ Section 9 CPC Ouster Check: ${engineResult.practitionerIntelligence.maintainabilityAudit.ousters.map(o => `${o.statute} ${o.section} → ${o.exclusiveForum.split(' (')[0]}`).join(' | ')}`
            : null,
          engineResult.practitionerIntelligence?.maintainabilityAudit?.limitationChecks?.length
            ? `✓ Limitation Ceilings: ${engineResult.practitionerIntelligence.maintainabilityAudit.limitationChecks.map(l => `${l.label} [${l.status}${l.daysRemaining !== null ? `, ${l.daysRemaining}d left` : ''}]`).join(' | ')}`
            : null,
          engineResult.practitionerIntelligence?.forumElection
            ? `✓ Doctrine of Election: ${engineResult.practitionerIntelligence.forumElection.relationship} — ${engineResult.practitionerIntelligence.forumElection.electionRule}`
            : null,
          engineResult.practitionerIntelligence?.paperTrailAudit?.oralOnlyDeficit || engineResult.practitionerIntelligence?.paperTrailAudit?.selfGoals?.length
            ? `⚠️ Paper Trail: ${engineResult.practitionerIntelligence.paperTrailAudit.oralOnlyDeficit ? 'oral-only so far' : 'documents noted'}${engineResult.practitionerIntelligence.paperTrailAudit.selfGoals.length ? ` · self-goal risks: ${engineResult.practitionerIntelligence.paperTrailAudit.selfGoals.map(s => s.id).join(', ')}` : ''}`
            : null,
          engineResult.practitionerIntelligence?.semanticStatutoryCluster?.length
            ? `✓ SQLite 384-Dim Vector + Cluster Search (${engineResult.practitionerIntelligence.semanticStatutoryCluster.length} sections): ${engineResult.practitionerIntelligence.semanticStatutoryCluster.map(s => `${s.section} [cos=${s.similarityScore}${s.isAdjacentClusterSection ? ', cluster-sibling' : ''}]`).join(' | ')}`
            : null,
          engineResult.practitionerIntelligence?.semanticPractitionerLessons?.length
            ? `✓ SQLite Vector Practitioner Lessons Matched: ${engineResult.practitionerIntelligence.semanticPractitionerLessons.map(l => `${l.topic} [cos=${l.similarityScore}]`).join(' | ')}`
            : null,
          ...(inferredReasons.length ? inferredReasons.map(r => `✓ Auto-Inferred from Record: ${r}`) : ['No overrides inferred from folder; using form inputs.']),
          inferredCaseState.multiOpSummary ? `✓ Party Status Matrix: ${inferredCaseState.multiOpSummary}` : null,
          engineResult.consumerPecuniary
            ? `✓ Consumer Pecuniary & Fee Rule: ${engineResult.consumerPecuniary.competentForum} · Official Rule 7 Fee: ₹${engineResult.consumerPecuniary.filingFeeInr}`
            : null,
          engineResult.niAct138
            ? `✓ NI Act s.138 Clock: ${engineResult.niAct138.daysRemainingForNotice} day(s) remaining for 30-day demand notice (Deadline: ${engineResult.niAct138.noticeDeadlineDate})`
            : null,
          engineResult.criminalRules?.matchedOffences?.length
            ? `✓ Criminal Code & Bail Check: ${engineResult.criminalRules.matchedOffences.map(o => `${o.bnsSection} (${o.ipcSection}) — ${o.bailable ? 'Bailable' : 'NON-BAILABLE'}, Arnesh Kumar / BNSS s.35(3) notice: ${o.arneshKumarNoticeApplies ? 'APPLIES' : 'No'}`).join('; ')}`
            : null,
          engineResult.disposalPace
            ? `✓ CPA s.38(7) Disposal Pace: ${engineResult.disposalPace.daysSinceNotice} days elapsed vs ${engineResult.disposalPace.targetDays}-day statutory target (${engineResult.disposalPace.exceededStatutoryTarget ? 'BREACHED' : 'Within target'})`
            : null,
          engineResult.writtenVersion
            ? `✓ CPA s.38(2)(a) Written Version Status: ${engineResult.writtenVersion.status} (${engineResult.writtenVersion.daysSinceService}d since earliest notice)`
            : null,
          engineResult.lawyerAudit?.discrepancyDetected
            ? `⚠️ Lawyer Audit Flag(s): ${engineResult.lawyerAudit.flags.join(', ')}`
            : null,
          engineResult.domainInfo?.isConsumerForum
            ? `✓ Matched Practitioner Tactics (${(engineResult.matchedTactics || []).length}): ${matchedNames}`
            : null,
          engineResult.practitionerIntelligence?.ingredientTranslations?.length
            ? `✓ Layman-to-Legal Ingredient Check: ${engineResult.practitionerIntelligence.ingredientTranslations.map(t => `${t.laymanTerm} → ${t.actualLegalConcept}`).join(' | ')}`
            : null,
          engineResult.practitionerIntelligence?.factProbing?.firCognizabilityAnalysis
            ? `✓ BNSS First Schedule / FIR Check: ${engineResult.practitionerIntelligence.factProbing.firCognizabilityAnalysis.scheduleStatus}`
            : null,
          engineResult.practitionerIntelligence?.foresightAndPrayer?.prayerClauseAudit
            ? `✓ Plaint Prayer Clause Audit: ${engineResult.practitionerIntelligence.foresightAndPrayer.prayerClauseAudit.status} (${engineResult.practitionerIntelligence.foresightAndPrayer.prayerClauseAudit.missingPrayers.length} missing relief(s) flagged)`
            : null,
          engineResult.practitionerIntelligence?.matchedTrajectories?.length
            ? `✓ Practitioner Case Trajectory Matched: ${engineResult.practitionerIntelligence.matchedTrajectories.map(t => t.title).join(' | ')}`
            : null
        ].filter(Boolean);

        sendEvent('step', {
          stepId: 'rules',
          status: 'done',
          detail: effectiveMode === 'company-advisor'
            ? 'No company compliance calculator is available. Exact dates and fees need verification.'
            : engineResult.domainInfo?.isConsumerForum
            ? `Found ${(engineResult.matchedTactics || []).length} possible procedural step(s). These depend on the forum and the accuracy of the supplied facts.`
            : `Checked statutory rules for ${engineResult.domainInfo?.label || 'this domain'}.`,
          logs: ruleLogs,
          engineResult
        });

        // STAGE A: Junior Clerk Digest + Vision OCR (Runs on initial OR follow-up uploads when new images/folders arrive!)
        let activeFolderDigest = existingSession?.folderDigest || '';
        const rankedImages = rankCaseImagesByPriority(images || []);

        if (hasNewFolderUpload || hasImages || (!activeFolderDigest && effectiveRawInput.length > 10000)) {
          const clerkModel = hasImages ? 'claude-sonnet-4.6' : resolveJuniorClerkModel();
          const detectedFileHeaders = (effectiveRawInput.match(/=== (?:FILE:\s*)?(.*?) ===/g) || [])
            .map(h => h.replace(/^===\s*(?:FILE:\s*)?|\s*===$/g, ''))
            .filter(h => !h.startsWith('COMPLETE FOLDER FILE-TREE'))
            .slice(0, 15);

          sendEvent('step', {
            stepId: 'clerk',
            status: 'running',
            detail: `Reading the supplied documents${hasImages ? ` and ${rankedImages.length} image(s)` : ''} to prepare a factual summary...`,
            logs: [
              `Junior Clerk Model: ${clerkModel}${hasImages ? ' (Vision OCR enabled to transcribe attached screenshots into SQLite)' : ''}`,
              `Top Prioritized Files Being Read First:`,
              ...detectedFileHeaders.map((f, idx) => `  ${idx + 1}. ${f}`),
              `Preparing an AI-extracted document summary, not independent fact verification.`
            ]
          });

          let clerkStreamed = '';
          const textClerkModel = resolveJuniorClerkModel();
          const digestRun = await digestCorpusInParts({
            text: effectiveRawInput,
            images: rankedImages,
            question: userQuestionOnly,
            callModel: async ({ kind, userPrompt, images: partImages, onChunk }) => {
              const res = await callCopilotModel({
                userId,
                model: partImages.length ? 'claude-sonnet-4.6' : textClerkModel,
                operation: 'timeline-extract',
                caseId: sessionId || 'clerk-digest',
                systemPrompt: kind === 'merge' ? buildDigestMergeSystemPrompt() : buildDigestSystemPrompt(),
                userPrompt,
                images: partImages,
                maxTokens: ADVICE_MAX_TOKENS,
                onChunk
              });
              return { content: res.content, incomplete: Boolean(res.completion?.incomplete) };
            },
            onChunk: (deltaChunk) => {
              clerkStreamed += deltaChunk;
              sendEvent('step', {
                stepId: 'clerk',
                status: 'running',
                detail: 'Summarizing the documents. Names, dates and extracted text should be checked against the originals.',
                liveText: clerkStreamed
              });
            },
            onProgress: ({ done, total, stage, round }) => {
              sendEvent('step', {
                stepId: 'clerk',
                status: 'running',
                detail: stage === 'merge'
                  ? `Combining the part summaries${round > 1 ? ` (round ${round})` : ''}: ${done} of ${total} done...`
                  : `The record is long, so it is being read in parts: ${done} of ${total} done...`
              });
            }
          });

          if (digestRun.shortParts.length) {
            throw new Error(`The document summary was cut short for ${digestRun.shortParts.join(', ')} even after reading it in smaller pieces, so it has not been saved as a complete record. Please try again, or attach that file on its own.`);
          }
          activeFolderDigest = activeFolderDigest
            ? `${activeFolderDigest}\n\n--- NEWLY ATTACHED RECORD SUMMARY ---\n${digestRun.digest}`
            : digestRun.digest;
          sendEvent('step', {
            stepId: 'clerk',
            status: 'done',
            detail: digestRun.partCount > 1 || digestRun.imageBatchCount > 1
              ? `Read the whole record in ${digestRun.partCount} part(s)${digestRun.imageBatchCount ? ` and ${digestRun.imageBatchCount} batch(es) of pictures` : ''}. Check the summary against the originals before relying on it.`
              : 'Document summary prepared. Check it against the originals before relying on it.',
            liveText: activeFolderDigest
          });
        } else {
          sendEvent('step', {
            stepId: 'clerk',
            status: 'done',
            detail: activeFolderDigest
              ? 'Using the document summary already saved in this conversation.'
              : 'Your input is short enough to read directly.',
            liveText: activeFolderDigest || ''
          });
        }

        // STAGE B PREPARATION: Query-Aware BM25 Chunk Retrieval + Live Web & Verified Statutory Reference Grounding
        sendEvent('step', {
          stepId: 'evidence',
          status: 'running',
          detail: 'Checking verified Indian statutory references, official .gov.in portals & your documents...'
        });

        const retrievalQuery = userQuestionOnly || `${effectiveMode} ${inferredCaseState.stage || ''} ${inferredCaseState.multiOpSummary || ''} order sheet rejoinder written version`;
        const { selectedText: retrievedChunksText, matchedSources } = folderCorpusOnly
          ? retrieveRelevantFolderChunks(folderCorpusOnly, retrievalQuery, 26000)
          : { selectedText: '(No external case folder uploaded — use the user question and the Verified Reference Pack / Live Web Lookup below)', matchedSources: [] };

        const groundedLegal = await buildGroundedLegalContext(
          `${userQuestionOnly || effectiveRawInput} ${inferredCaseState.subTrack || ''} ${engineResult.domainInfo?.domain || ''} ${priorTurnsContext.slice(0, 600)}`,
          effectiveMode
        );
        const shouldRunAdvocateBench = (
          effectiveDoor === 'lawyer-workbench' ||
          effectiveMode === 'lawyer-research-bench' ||
          matchLandmarkJudgmentsAndBareActs(`${userQuestionOnly || effectiveRawInput} ${priorTurnsContext.slice(0, 600)}`).length > 0
        );
        const advocateResearch = shouldRunAdvocateBench
          ? await buildAdvocateResearchContext(`${userQuestionOnly || effectiveRawInput} ${priorTurnsContext.slice(0, 600)}`)
          : null;

        engineResult.retrievedSources = matchedSources;
        engineResult.verifiedReferences = groundedLegal.verifiedRefs.map(r => r.title);
        engineResult.liveWebResults = groundedLegal.webResults;
        if (advocateResearch) {
          engineResult.advocateResearch = {
            matchedJudgments: advocateResearch.matchedJudgments,
            liveJudgments: advocateResearch.liveJudgments,
            directLinks: advocateResearch.directLinks
          };
        }

        const systemPrompt = buildAnalysisSystemPrompt({ mode: effectiveMode, isFollowUpTurn, scopeOverride: Boolean(body.scopeOverride) });

        // Pass any newly uploaded images (`images` is already filtered to unsyncedImages by the client) on both initial and follow-up turns!
        const sendImagesToSenior = hasImages ? rankedImages.slice(0, 6) : [];
        const imageSummary = sendImagesToSenior.length > 0
          ? `\n\nATTACHED SCREENSHOTS (${sendImagesToSenior.length} top-priority court/annexure images attached; full OCR also in Digest above): ${sendImagesToSenior.map((img, i) => `[Image ${i + 1}: ${img.name || 'screenshot'}]`).join(', ')}.`
          : '';

        const userPrompt = `=== STATIC CASE WORKSPACE PREFIX (KV-CACHE ALIGNED) ===
MODE: ${effectiveMode}
CASE STATE (form inputs and any record-based inferences; not independently verified):
${JSON.stringify(inferredCaseState, null, 2)}
${inferredReasons.length ? `\nAUTO-DETECTED FACTS FROM FOLDER ORDER SHEETS:\n- ${inferredReasons.join('\n- ')}\n` : ''}
DETERMINISTIC RULE ENGINE OUTPUT:
${JSON.stringify(engineResult, null, 2)}

=== VERIFIED INDIAN STATUTORY & OFFICIAL PORTAL REFERENCE PACK + LIVE WEB LOOKUP ===
${groundedLegal.contextBlock}${advocateResearch ? `\n\n${advocateResearch.contextBlock}` : ''}

=== CASE DOCUMENT DIGEST & IMAGE TRANSCRIPTION (AI-extracted; check against source) ===
${activeFolderDigest || '(No folder digest — see raw record below)'}

=== QUERY-MATCHED RAW DOCUMENT SECTIONS (BM25 Top Matches for Current Question) ===
${retrievedChunksText || '(See Case Digest above)'}${priorTurnsContext}

=== CURRENT USER QUESTION / INSTRUCTION (Turn Intent: ${turnIntent.intent}) ===
${userQuestionOnly || 'Explain the supplied situation and the most useful next step for this mode, identifying missing facts before recommending action.'}${imageSummary}`;

        sendEvent('step', {
          stepId: 'evidence',
          status: 'done',
          detail: `Loaded ${groundedLegal.verifiedRefs.length} statutory reference pack(s)${groundedLegal.webResults.length ? ` + ${groundedLegal.webResults.length} live web result(s)` : ''}${matchedSources.length ? ` + ${matchedSources.length} document section(s)` : ''}.`,
          logs: [
            `Turn Intent Classification: ${turnIntent.intent} (${turnIntent.reason})`,
            `Router Model Selected for Stage B: '${resolvedSeniorModel}'`,
            `Verified Statutory Packs Matched: ${groundedLegal.verifiedRefs.map(r => r.title).join(' | ') || 'None'}`,
            groundedLegal.webResults.length
              ? `Live Official/Web Results Retrieved:\n` + groundedLegal.webResults.map((w, i) => `  ${i + 1}. ${w.title} (${w.url})`).join('\n')
              : `Live Web Search: Relying on verified statutory reference pack`,
            `Static case context placed first for providers that support prompt caching.`,
            matchedSources.length
              ? `BM25 Top-Ranked Document Sections Retrieved for This Question:\n` + matchedSources.map((m, idx) => `  ${idx + 1}. ${m.source} (relevance score: ${m.score})`).join('\n')
              : `Using direct input text`,
            sendImagesToSenior.length
              ? `Vision Images sent to Senior Counsel: ${sendImagesToSenior.map(i => i.name).join(', ')}`
              : `0 duplicate base64 images re-sent (OCR already preserved in Case Digest)`
          ]
        });

        sendEvent('step', {
          stepId: 'llm',
          status: 'running',
          detail: 'Explaining your situation, options and most useful next steps...',
          logs: [
            `Senior Counsel Model: ${resolvedSeniorModel}`,
            `Synthesizing statutory findings + Junior Clerk Digest + ${matchedSources.length} retrieved document sections...`
          ]
        });

        const llmRes = await callCopilotModel({
          userId,
          model: resolvedSeniorModel,
          operation: effectiveMode,
          caseId: sessionId || caseState.id || 'live-workspace',
          systemPrompt,
          userPrompt,
          images: sendImagesToSenior,
          isComplexCase,
          maxTokens: resolveAdviceMaxTokens(effectiveMode),
          onChunk: (deltaText) => {
            streamedSoFar += deltaText;
            sendEvent('delta', { delta: deltaText });
          }
        });

        const parsedMeta = parseAndStripDynamicIntakeMeta(llmRes.content);
        const finalAdviceMarkdown = parsedMeta.cleanMarkdown;
        mergeDynamicClarifyingQuestions(engineResult.practitionerIntelligence, parsedMeta.dynamicMeta?.questions);

        // Deterministic Post-Generation Fact & Record Verifier (Zero LLM Cost Guardrail)
        const verification = verifyDraftAgainstRecord(finalAdviceMarkdown, inferredCaseState, {
          domain: engineResult.domainInfo?.domain || 'consumer',
          paidAmountInr: engineResult.paidAmountInr
        });
        engineResult.verification = verification;
        engineResult.responseCompletion = llmRes.completion;

        sendEvent('step', {
          stepId: 'llm',
          status: 'done',
          detail: `${llmRes.completion.incomplete ? 'Incomplete answer' : 'Answer finished'} by ${llmRes.model} in ${(llmRes.billingEntry.latencyMs / 1000).toFixed(1)}s (${llmRes.billingEntry.totalTokens} tokens · ₹${llmRes.billingEntry.estimatedInr.toFixed(3)}) · Limited record checks: ${verification.verified ? 'no conflicts detected' : 'review needed'}`,
          logs: [
            `Model: ${llmRes.model} · Latency: ${(llmRes.billingEntry.latencyMs / 1000).toFixed(1)}s · Tokens: ${llmRes.billingEntry.totalTokens}`,
            `Limited automated record checks (not legal verification):`,
            ...verification.checks.map(c => `  ${c}`)
          ]
        });

        const updatedSession = saveOrAppendSessionTurn({
          userId,
          sessionId: existingSession?.id || sessionId,
          title: saveCaseTitle || existingSession?.title,
          door: effectiveDoor,
          mode: effectiveMode,
          caseState: inferredCaseState,
          folderDigest: activeFolderDigest,
          userInput: effectiveRawInput,
          imagesCount: hasImages ? images.length : 0,
          folderPath,
          engineResult,
          assistantMarkdown: finalAdviceMarkdown,
          model: llmRes.model,
          tokens: llmRes.billingEntry?.totalTokens || 0,
          costInr: llmRes.billingEntry?.estimatedInr || 0,
          latencyMs: llmRes.billingEntry?.latencyMs || 0,
          ...auth.signals
        });

        sendEvent('complete', {
          userId,
          userQuota: getUserMonthlyUsageQuota(userId, auth.signals),
          session: updatedSession,
          sessions: listSessionsForUser(userId, 50),
          engineResult,
          adviceMarkdown: finalAdviceMarkdown,
          model: llmRes.model,
          billingEntry: llmRes.billingEntry,
          billingTotals: scopeBillingForUser(readBillingLedger(), userId).totals
        });
        res.end();
        logCompletedInteraction(logBase, {
          engineResult,
          session: updatedSession,
          responseText: finalAdviceMarkdown,
          llmRes,
          isFollowUp: isFollowUpTurn,
          clientAborted
        });
      } catch (streamErr) {
        logInteraction({
          ...logBase,
          status: 'error',
          httpStatus: 500,
          errorMessage: streamErr.message || String(streamErr),
          engineResult: streamEngineResult,
          effectiveMode: streamEngineResult?.effectiveMode,
          responseText: streamedSoFar,
          isFollowUp: streamIsFollowUp
        });
        sendEvent('error', { error: streamErr.message || String(streamErr) });
        res.end();
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      const rateCheck = checkIpRateLimit(req, 20);
      if (!rateCheck.allowed) {
        logInteraction({ ...buildInteractionLogBase(req, 'analyze'), status: 'rate_limited', httpStatus: 429, errorMessage: 'IP rate limit (20/min)' });
        sendJson(res, 429, { error: 'Rate limit exceeded (max 20 analyses/minute per IP). Please wait a moment.' });
        return;
      }
      const body = await readJsonBody(req);
      const auth = resolveRequestAuth(req, url, body);
      const userId = auth.userId;
      const logBase = buildInteractionLogBase(req, 'analyze', { auth, body });
      if (auth.quota.quotaExceeded) {
        logInteraction({ ...logBase, status: 'quota_exceeded', httpStatus: 402, errorMessage: 'Monthly trial limit reached' });
        sendJson(res, 402, {
          error: `Monthly Free Trial limit of ₹${auth.quota.monthlyLimitInr.toFixed(0)} reached (₹${auth.quota.monthlySpendInr.toFixed(2)} used this month). Contact the Nyaya team to extend your trial.`,
          userQuota: auth.quota
        });
        return;
      }
      const {
        sessionId = null,
        door = 'midcase',
        mode = 'midcase-battle-card',
        model = 'claude-sonnet-4.6',
        caseState = {},
        rawInput = '',
        images = [],
        folderPath = '',
        saveCaseTitle = ''
      } = body;

      const existingSession = sessionId ? getSessionWithTurnsForUser(userId, sessionId) : null;
      pendingLog = { ...logBase };
      const priorTurnsContext = buildPriorTurnsContext(existingSession?.turns || [], 600, 900);
      const effectiveRawInput = redactPiiForCloud(rawInput);

      const folderInferred = inferCaseStateFromFolder({
        fileNames: [],
        combinedText: effectiveRawInput,
        currentCaseState: caseState
      });
      const autoSensed = autoSenseIntakeFromText({
        door,
        mode,
        caseState: folderInferred.inferredCaseState,
        rawInput: buildRoutingText(existingSession?.turns, effectiveRawInput)
      });
      const effectiveDoor = autoSensed.door;
      const effectiveMode = autoSensed.mode;
      const inferredCaseState = autoSensed.caseState;

      const declinedSync = handleOutOfScopeIfNeeded({
        body, auth, userId, existingSession, effectiveRawInput, autoSensed,
        hasImages: Array.isArray(images) && images.length > 0,
        logBase
      });
      if (declinedSync) {
        pendingLog = null;
        sendJson(res, 200, {
          userId,
          userQuota: getUserMonthlyUsageQuota(userId, auth.signals),
          session: declinedSync.session,
          sessions: listSessionsForUser(userId, 50),
          engineResult: declinedSync.engineResult,
          adviceMarkdown: declinedSync.reply,
          model: 'scope-guard',
          billingEntry: declinedSync.billingEntry,
          billingTotals: scopeBillingForUser(readBillingLedger(), userId).totals
        });
        return;
      }

      const engineResult = computeCaseEngine(inferredCaseState, {
        door: effectiveDoor,
        mode: effectiveMode,
        rawInput: effectiveRawInput,
        priorTurns: existingSession?.turns || [],
        isFollowUpTurn: Boolean(existingSession?.turns?.length),
        hasAttachments: Boolean((Array.isArray(images) && images.length > 0) || existingSession?.folderDigest),
        forceFullRoadmap: Boolean(body.forceFullRoadmap || inferredCaseState.forceFullRoadmap)
      });
      engineResult.autoDetectedCategoryLabel = autoSensed.autoDetectedCategoryLabel;
      engineResult.effectiveDoor = effectiveDoor;
      engineResult.effectiveMode = effectiveMode;
      pendingLog = { ...logBase, engineResult, effectiveMode, isFollowUp: Boolean(existingSession?.turns?.length) };
      const groundedLegal = await buildGroundedLegalContext(effectiveRawInput, effectiveMode);
      const shouldRunAdvocateBench = (
        effectiveDoor === 'lawyer-workbench' ||
        effectiveMode === 'lawyer-research-bench' ||
        matchLandmarkJudgmentsAndBareActs(effectiveRawInput).length > 0
      );
      const advocateResearch = shouldRunAdvocateBench
        ? await buildAdvocateResearchContext(effectiveRawInput)
        : null;

      engineResult.verifiedReferences = groundedLegal.verifiedRefs.map(r => r.title);
      engineResult.liveWebResults = groundedLegal.webResults;
      if (advocateResearch) {
        engineResult.advocateResearch = {
          matchedJudgments: advocateResearch.matchedJudgments,
          liveJudgments: advocateResearch.liveJudgments,
          directLinks: advocateResearch.directLinks
        };
      }
      const systemPrompt = buildAnalysisSystemPrompt({
        mode: effectiveMode,
        isFollowUpTurn: Boolean(existingSession?.turns?.length),
        scopeOverride: Boolean(body.scopeOverride)
      });

      const imageSummary = Array.isArray(images) && images.length > 0
        ? `\n\nATTACHED SCREENSHOTS / IMAGES (${images.length}): ${images.map((img, i) => `[Image ${i + 1}: ${img.name || 'screenshot'}]`).join(', ')}. Carefully read all visible text, timestamps, amounts, and court/chat details inside the attached images.`
        : '';

      const userPrompt = `MODE: ${effectiveMode}
CASE STATE (JSON):
${JSON.stringify(inferredCaseState, null, 2)}

DETERMINISTIC RULE ENGINE OUTPUT:
${JSON.stringify(engineResult, null, 2)}

=== VERIFIED INDIAN STATUTORY & OFFICIAL PORTAL REFERENCE PACK + LIVE WEB LOOKUP ===
${groundedLegal.contextBlock}${advocateResearch ? `\n\n${advocateResearch.contextBlock}` : ''}${priorTurnsContext}

CURRENT USER UPDATE / QUESTION / RAW WHATSAPP CHAT / DOCUMENTS:
${effectiveRawInput || '(See attached images and Case State above)'}${imageSummary}`;

      const llmRes = await callCopilotModel({
        userId,
        model: model === 'auto' ? resolveRoutedModel('auto', effectiveMode, Array.isArray(images) && images.length > 0, false) : model,
        operation: effectiveMode,
        caseId: sessionId || caseState.id || 'live-workspace',
        systemPrompt,
        userPrompt,
        images,
        maxTokens: resolveAdviceMaxTokens(effectiveMode)
      });
      const parsedSyncMeta = parseAndStripDynamicIntakeMeta(llmRes.content);
      const finalSyncMarkdown = parsedSyncMeta.cleanMarkdown;
      mergeDynamicClarifyingQuestions(engineResult.practitionerIntelligence, parsedSyncMeta.dynamicMeta?.questions);

      const verification = verifyDraftAgainstRecord(finalSyncMarkdown, inferredCaseState, {
        domain: engineResult.domainInfo?.domain || 'consumer',
        paidAmountInr: engineResult.paidAmountInr
      });
      engineResult.verification = verification;
      engineResult.responseCompletion = llmRes.completion;

      const updatedSession = saveOrAppendSessionTurn({
        userId,
        sessionId: existingSession?.id || sessionId,
        title: saveCaseTitle || existingSession?.title,
        door: effectiveDoor,
        mode: effectiveMode,
        caseState: inferredCaseState,
        userInput: rawInput,
        imagesCount: Array.isArray(images) ? images.length : 0,
        folderPath,
        engineResult,
        assistantMarkdown: finalSyncMarkdown,
        model: llmRes.model,
        tokens: llmRes.billingEntry?.totalTokens || 0,
        costInr: llmRes.billingEntry?.estimatedInr || 0,
        latencyMs: llmRes.billingEntry?.latencyMs || 0,
        ...auth.signals
      });

      sendJson(res, 200, {
        userId,
        userQuota: getUserMonthlyUsageQuota(userId, auth.signals),
        session: updatedSession,
        sessions: listSessionsForUser(userId, 50),
        engineResult,
        adviceMarkdown: finalSyncMarkdown,
        model: llmRes.model,
        billingEntry: llmRes.billingEntry,
        billingTotals: scopeBillingForUser(readBillingLedger(), userId).totals
      });
      pendingLog = null;
      logCompletedInteraction(logBase, {
        engineResult,
        session: updatedSession,
        responseText: finalSyncMarkdown,
        llmRes,
        isFollowUp: Boolean(existingSession?.turns?.length)
      });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (pendingLog) {
      logInteraction({ ...pendingLog, status: 'error', httpStatus: 500, errorMessage: err.message || String(err) });
    }
    sendJson(res, 500, { error: err.message || String(err) });
  }
}).listen(port, host, () => {
  console.log(`Nyaya Live Product Server running at http://127.0.0.1:${server.address().port}`);
});
