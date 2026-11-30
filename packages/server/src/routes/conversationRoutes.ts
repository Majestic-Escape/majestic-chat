import { Router, Request, Response, NextFunction } from 'express';
import { ChatService } from '../services/ChatService';
import { ChatError, isChatError, OBJECT_ID_RE, PaginationOptionsSchema, CHAT_CONFIG, PresenceSettingsInputSchema } from '@majestic/chat-shared';
import { PresenceRepository } from '../repositories/PresenceRepository';
import { getPresence } from '../services/PresenceService';
import { checkRateLimit } from '../events/messageEvents';
import { logger, logFailure } from '../lib/logger';
import { cacheGet, cacheSetEx } from '../lib/cache';
import { verifyWithMainApi } from '../lib/session';
import { decodeToken } from '../middleware/socketAuth';
import { gzipJson } from '../lib/gzipJson';
import { messagingGate } from '../middleware/messagingGate';
import { acceptableFirstName, withLiveFirstNames } from '../lib/liveNames';
import { toPublicConversation } from '../repositories/ConversationRepository';

const router = Router();
// First, before auth: when an admin switches messaging off nothing here answers.
router.use(messagingGate);
router.use(gzipJson);
const chatService = new ChatService();

const isObjectId = (v: unknown): v is string => typeof v === 'string' && OBJECT_ID_RE.test(v);

// Conversation creation is the one REST write; a caller could otherwise mint
// documents without bound. Per user, per process, one-minute window.
const createLimit = new Map<string, { count: number; windowStart: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of createLimit) if (now - v.windowStart > 60000) createLimit.delete(k);
}, 5 * 60 * 1000).unref();
function allowCreate(userId: string): boolean {
  const now = Date.now();
  const cur = createLimit.get(userId);
  if (!cur || now - cur.windowStart > 60000) {
    createLimit.set(userId, { count: 1, windowStart: now });
    return true;
  }
  if (cur.count >= CHAT_CONFIG.CONVERSATIONS_PER_MINUTE) return false;
  cur.count++;
  return true;
}

interface AuthRequest extends Request {
  user?: {
    id: string;
    firstName: string;
  };
  /** The caller's bearer token, forwarded to server.me for the guest-name lookup. */
  token?: string;
}

// Property host validation result
interface PropertyValidationResult {
  valid: boolean;
  message?: string;
  /** The host's public first name as server.me publishes it (never client-supplied). */
  hostFirstName?: string;
}

type HostRef = { _id?: string; id?: string; firstName?: string } | string;

// Property API response structure
interface PropertyApiResponse {
  success?: boolean;
  data?: {
    host?: HostRef;
    hostId?: string;
  };
  property?: {
    host?: HostRef;
    hostId?: string;
  };
  host?: HostRef;
  hostId?: string;
}

/** A cached `prophost:` entry: the host id and (since the contact lock-down) the first name. */
interface CachedPropertyHost {
  hostId: string;
  firstName?: string;
}

/**
 * The guest's public first name from server.me (`GET /guests/info/:id`, any
 * authenticated user may read the public fields of another). Called with the
 * requester's own token; any failure just leaves the name unset (the UI
 * falls back to "Guest").
 */
async function fetchUserFirstName(userId: string, token: string | undefined): Promise<string | undefined> {
  if (!token) return undefined;
  const apiBaseUrl = process.env.MAIN_API_URL || process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:5005/api/v1';
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${apiBaseUrl}/guests/info/${userId}`, {
      signal: controller.signal,
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { user?: { firstName?: string } };
    return acceptableFirstName(body?.user?.firstName);
  } catch (error) {
    logger.warn({ userId, error: error instanceof Error ? error.message : String(error) }, 'Guest name lookup failed - name omitted');
    return undefined;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Validate that the hostId matches the property's actual host
// Redis-cached: key prophost2:{propertyId} (this format) + prophost:{propertyId} (legacy bare id), TTL: 1 hour
async function validatePropertyHost(propertyId: string, hostId: string): Promise<PropertyValidationResult> {
  try {
    // 1. Check Redis cache for resolved hostId (optional cache)
    // The pre-lock-down server stores the bare host id under prophost:<id> and
    // compares it as a string; this server needs the first name too, so it
    // writes its object under its own key and only READS the legacy one — a
    // rolling deploy or a rollback never leaves an instance reading a format it
    // cannot parse (an hour of "Host ID does not match" otherwise).
    const cacheKey = `prophost2:${propertyId}`;
    const legacyKey = `prophost:${propertyId}`;
    const cachedRaw = (await cacheGet(cacheKey)) || (await cacheGet(legacyKey));

    if (cachedRaw) {
      let cached: CachedPropertyHost;
      try {
        const parsed = JSON.parse(cachedRaw);
        cached = parsed && typeof parsed === 'object' ? parsed : { hostId: String(cachedRaw) };
      } catch {
        cached = { hostId: String(cachedRaw) };
      }
      const isValid = String(cached.hostId) === String(hostId);
      if (!isValid) {
        logger.warn({ propertyId, cachedHostId: cached.hostId, providedHostId: hostId }, 'Host ID mismatch (cached)');
        return { valid: false, message: 'Host ID does not match property owner' };
      }
      return { valid: true, hostFirstName: acceptableFirstName(cached.firstName) };
    }

    // 2. Cache miss — fetch from API
    const apiBaseUrl = process.env.MAIN_API_URL || process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:5005/api/v1';
    
    logger.debug({ apiBaseUrl, propertyId, hostId }, 'Validating property host');
    
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    
    let fetchResponse: globalThis.Response;
    try {
      fetchResponse = await fetch(`${apiBaseUrl}/properties/${propertyId}`, {
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    
    if (!fetchResponse.ok) {
      if (fetchResponse.status === 404) {
        return { valid: false, message: 'Property not found' };
      }
      logger.warn({ propertyId, status: fetchResponse.status }, 'Failed to fetch property for validation - allowing request');
      return { valid: true };
    }

    const data = await fetchResponse.json() as PropertyApiResponse;
    const property = data.data || data.property || data;

    let propertyHostId: string | undefined;
    let hostFirstName: string | undefined;
    if (typeof property.host === 'object' && property.host !== null) {
      propertyHostId = property.host._id || property.host.id;
      hostFirstName = acceptableFirstName(property.host.firstName);
    } else if (typeof property.host === 'string') {
      propertyHostId = property.host;
    } else {
      propertyHostId = property.hostId;
    }

    if (!propertyHostId) {
      logger.warn({ propertyId }, 'Property has no host field - allowing request');
      return { valid: true };
    }

    // 3. Cache the resolved host (id + public first name) for 1 hour
    const entry: CachedPropertyHost = { hostId: String(propertyHostId), ...(hostFirstName ? { firstName: hostFirstName } : {}) };
    await cacheSetEx(cacheKey, 3600, JSON.stringify(entry));
    await cacheSetEx(legacyKey, 3600, String(propertyHostId)); // keeps the pre-lock-down instances warm too

    if (String(propertyHostId) !== String(hostId)) {
      logger.warn({ propertyId, propertyHostId, providedHostId: hostId }, 'Host ID mismatch');
      return { valid: false, message: 'Host ID does not match property owner' };
    }

    logger.debug({ propertyId, hostId }, 'Property host validation successful');
    return { valid: true, hostFirstName };
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      logger.warn({ propertyId, hostId }, 'Property validation timed out - allowing request');
    } else {
      logger.error({ error, propertyId, hostId }, 'Error validating property host - allowing request');
    }
    return { valid: true };
  }
}

// Middleware to verify JWT token (signature locally, session freshness via
// server.me — cached, fail-open; see lib/session)
async function verifyToken(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ success: false, message: 'No token provided' });
      return;
    }

    const token = authHeader.split(' ')[1];
    const decoded = decodeToken(token);
    if ((await verifyWithMainApi(token)) === 'rejected') {
      res.status(401).json({ success: false, message: 'Session expired. Please log in again' });
      return;
    }

    req.user = {
      id: decoded.userId,
      firstName: decoded.firstName,
    };
    req.token = token;
    next();
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Token verification failed');
    res.status(401).json({ success: false, message: 'Invalid token' });
    return;
  }
}

// GET /api/chat/conversations - Get conversations for user (supports role filtering)
router.get('/conversations', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const role = req.query.role as string | undefined;

    let conversations;
    if (role === 'host' || role === 'guest') {
      // Server-side role filtering — avoids fetching all convs then discarding in JS
      conversations = await chatService.getConversationsByRole(userId, role);
    } else {
      conversations = await chatService.getConversations(userId);
    }
    
    res.json({ success: true, data: conversations });
  } catch (error) {
    logFailure(logger, error, { userId: req.user?.id }, 'Error fetching conversations');
    if (isChatError(error)) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Failed to fetch conversations' });
  }
});

// GET /api/chat/conversations/check - Check if conversation exists for property
router.get('/conversations/check', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const { propertyId, hostId, guestId } = req.query;

    if (!isObjectId(propertyId) || !isObjectId(hostId) || !isObjectId(guestId)) {
      res.status(400).json({
        success: false,
        message: 'Property ID, Host ID, and Guest ID are required',
      });
      return;
    }

    // Verify the requesting user is either the host or guest
    if (userId !== hostId && userId !== guestId) {
      res.status(403).json({
        success: false,
        message: 'You are not authorized to check this conversation',
      });
      return;
    }

    const conversation = await chatService.checkConversationExists(
      propertyId as string,
      hostId as string,
      guestId as string
    );

    res.json({ 
      success: true, 
      data: { 
        exists: !!conversation,
        conversationId: conversation?.id || null,
        hasMessages: !!conversation?.lastMessage
      } 
    });
  } catch (error) {
    logFailure(logger, error, { userId: req.user?.id }, 'Error checking conversation');
    if (isChatError(error)) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Failed to check conversation' });
  }
});

// POST /api/chat/conversations - Create or get existing conversation
router.post('/conversations', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Participant names are never taken from the client (a "first name" could
    // carry a phone number into the other party's inbox unmoderated): the
    // host's comes from the property record, the guest's from server.me.
    const { propertyId, hostId, guestId, bookingId } = req.body;
    const userId = req.user!.id;

    logger.debug({ propertyId, hostId, guestId, userId }, 'Creating conversation request');

    // Every id is a Mongo ObjectId (a "participant" that is not a real user id
    // would be a phantom the requester can never talk to); names are short.
    if (!isObjectId(propertyId) || !isObjectId(hostId) || !isObjectId(guestId) || (bookingId !== undefined && !isObjectId(bookingId))) {
      res.status(400).json({
        success: false,
        message: 'Property ID, Host ID, and Guest ID are required',
      });
      return;
    }
    if (hostId === guestId) {
      res.status(400).json({ success: false, message: 'Host and guest must be different users' });
      return;
    }
// Verify the requesting user is either the host or guest
    if (userId !== hostId && userId !== guestId) {
      logger.warn({ userId, hostId, guestId }, 'User not authorized to create conversation');
      res.status(403).json({
        success: false,
        message: 'You are not authorized to create this conversation',
      });
      return;
    }

    if (!allowCreate(userId)) {
      res.status(429).json({ success: false, message: 'Too many conversations created. Try again in a minute.' });
      return;
    }

    // Server-side validation: Verify hostId matches the property's actual host
    // This prevents malicious users from creating conversations with arbitrary hosts
    const propertyValidation = await validatePropertyHost(propertyId, hostId);
    if (!propertyValidation.valid) {
      logger.warn({ propertyId, hostId, userId, message: propertyValidation.message }, 'Invalid hostId for property');
      res.status(400).json({
        success: false,
        message: propertyValidation.message || 'Invalid host for this property',
      });
      return;
    }

    const guestFirstName = await fetchUserFirstName(guestId, req.token);
    const conversation = await chatService.getOrCreateConversation(
      propertyId,
      hostId,
      guestId,
      bookingId,
      { hostFirstName: propertyValidation.hostFirstName, guestFirstName }
    );

    logger.info({ conversationId: conversation.id, propertyId }, 'Conversation created/retrieved successfully');
    // Both branches: the public shape (a fresh document is raw toJSON — _id/id
    // on each participant) with live first names from the main DB.
    const [publicConversation] = await withLiveFirstNames([toPublicConversation(conversation)]);
    res.json({ success: true, data: publicConversation });
  } catch (error) {
    logFailure(logger, error, { userId: req.user?.id, body: req.body }, 'Error creating conversation');
    if (isChatError(error)) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Failed to create conversation' });
  }
});

// GET /api/chat/conversations/:id - Get single conversation
router.get('/conversations/:id', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const conversationId = req.params.id;
    if (!isObjectId(conversationId)) {
      res.status(400).json({ success: false, message: 'Invalid conversation id' });
      return;
    }

    // getConversation is the (cached, query-free) permission check shared with
    // send / history / join; only this response pays the live-name lookup.
    const conversation = await chatService.getConversation(conversationId, userId);
    const [withNames] = await withLiveFirstNames([conversation]);

    res.json({ success: true, data: withNames });
  } catch (error) {
    logFailure(logger, error, { userId: req.user?.id, conversationId: req.params.id }, 'Error fetching conversation');
    if (isChatError(error)) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Failed to fetch conversation' });
  }
});

// GET /api/chat/conversations/:id/messages - Get messages for conversation
router.get('/conversations/:id/messages', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const conversationId = req.params.id;
    if (!isObjectId(conversationId)) {
      res.status(400).json({ success: false, message: 'Invalid conversation id' });
      return;
    }
    // Bounded, validated pagination: limit 1..MAX_PAGE_SIZE (a huge or
    // non-numeric limit used to fetch an unbounded history), cursor an ObjectId.
    const { limit = '50', cursor, direction = 'before' } = req.query;
    const parsedLimit = Number.parseInt(String(limit), 10);
    const paging = PaginationOptionsSchema.safeParse({
      limit: Number.isFinite(parsedLimit) ? Math.min(parsedLimit, CHAT_CONFIG.MAX_PAGE_SIZE) : NaN,
      cursor: cursor === undefined ? undefined : String(cursor),
      direction,
    });
    if (!paging.success || (paging.data.cursor !== undefined && !isObjectId(paging.data.cursor))) {
      res.status(400).json({ success: false, message: 'Invalid pagination parameters' });
      return;
    }

    const messages = await chatService.getMessages(conversationId, userId, paging.data);

    res.json({ success: true, data: messages });
  } catch (error) {
    logFailure(logger, error, { userId: req.user?.id, conversationId: req.params.id }, 'Error fetching messages');
    if (isChatError(error)) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Failed to fetch messages' });
  }
});

// GET /api/chat/unread-count - Get total unread message count for user (role-scoped)
router.get('/unread-count', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const role = (req.query.role as string) || 'guest';

    const { UnreadCountService } = await import('../services/UnreadCountService');
    const unreadCountService = UnreadCountService.getInstance();

    // Support 'all' to return both host and guest counts in one call
    if (role === 'all') {
      const counts = await unreadCountService.getBothUnreadCounts(userId);
      res.json({ success: true, data: { host: counts.host, guest: counts.guest } });
      return;
    }

    if (role !== 'host' && role !== 'guest') {
      res.status(400).json({ success: false, message: 'Invalid role. Must be "host", "guest", or "all".' });
      return;
    }
    
    const totalUnread = await unreadCountService.getTotalUnread(userId, role);
    res.json({ success: true, data: { totalUnread, role } });
  } catch (error) {
    logFailure(logger, error, { userId: req.user?.id }, 'Error fetching unread count');
    if (isChatError(error)) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Failed to fetch unread count' });
  }
});

// The caller's own "Last seen and online" switch (WhatsApp's privacy setting).
// Only ever the caller's: the body names no user. Never cached (private).
const presenceRepo = new PresenceRepository();

// GET /api/chat/presence/settings
router.get('/presence/settings', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  const userId = req.user!.id;
  const docs = await presenceRepo.read([userId]);
  if (!docs) {
    res.status(500).json({ success: false, message: 'Failed to load privacy settings' });
    return;
  }
  res.json({ success: true, data: { sharePresence: docs.get(userId)?.hidden !== true } });
});

// PUT /api/chat/presence/settings { sharePresence: boolean }
router.put('/presence/settings', verifyToken, async (req: AuthRequest, res: Response): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  const userId = req.user!.id;
  if (!checkRateLimit(`presence-settings:${userId}`, CHAT_CONFIG.PRESENCE_SETTINGS_PER_MINUTE).allowed) {
    res.status(429).json({ success: false, message: 'Too many changes. Try again in a minute.' });
    return;
  }
  const parsed = PresenceSettingsInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'sharePresence must be true or false' });
    return;
  }
  const { sharePresence } = parsed.data;
  const saved = await presenceRepo.setHidden(userId, !sharePresence);
  if (!saved) {
    res.status(500).json({ success: false, message: 'Failed to save privacy settings' });
    return;
  }
  // Saved. Only a real change tells the user's pages and their watchers to look
  // again (a repeated save must not ping watchers: it would also say "active now").
  if (saved.changed) {
    try {
      await getPresence()?.settingChanged(userId, !sharePresence);
    } catch (error) {
      logFailure(logger, error, { userId }, 'Presence reset after a privacy change failed');
    }
  }
  res.json({ success: true, data: { sharePresence } });
});

export { router as conversationRoutes };
