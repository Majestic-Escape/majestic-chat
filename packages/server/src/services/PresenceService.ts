import {
  CHAT_CONFIG,
  ChatError,
  ConversationRefInputSchema,
  ErrorCode,
  OBJECT_ID_RE,
  PresenceWatchResponse,
  SOCKET_EVENTS,
  SocketData,
  getPresenceRoom,
} from '@majestic/chat-shared';
import type { TypedServer, TypedSocket } from '../socket/server';
import type { ChatService } from './ChatService';
import { PresenceRepository } from '../repositories/PresenceRepository';
import { logger as baseLogger, logFailure } from '../lib/logger';

/**
 * Online / last seen, WhatsApp-style.
 *
 * A socket is "active" while its page is visible (the client says so in the
 * handshake and on every change). Per user and per instance we keep only
 * "has an active socket here" (L):
 *   - L false → true: announce online at once (and store it as seen now);
 *   - L true → false: remember when, and after the grace ask the whole
 *     cluster; if no instance has an active socket for them, store and
 *     announce "last seen <when they left>". A change in between (a reload, a
 *     tab shown again) bumps the generation and the pending check is dropped.
 * Every store write answers the user's privacy switch: a hidden user (or an
 * unreadable store) is never announced.
 *
 * Announcements go only to `presence:<userId>`, a room a socket can join only
 * through `watch`, i.e. as the other participant of one of that user's
 * conversations. Clients never name the user they watch.
 */
type UserState = { local: boolean; gen: number; timer?: NodeJS.Timeout; leftAt?: number };
type SocketView = { data?: Partial<SocketData> };

const WARN_INTERVAL_MS = 5 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();
const fail = (code: string, error: string): PresenceWatchResponse => ({ success: false, code, error });

export class PresenceService {
  private readonly users = new Map<string, UserState>();
  private readonly repo = new PresenceRepository();
  private readonly graceMs: number;
  private readonly logger = baseLogger.child({ module: 'presence' });
  private clusterWarnedAt = 0;

  constructor(
    private readonly io: TypedServer,
    private readonly chatService: ChatService,
    opts: { graceMs?: number } = {}
  ) {
    this.graceMs = opts.graceMs ?? CHAT_CONFIG.PRESENCE_OFFLINE_GRACE_MS;
  }

  /** A socket connected; only a strict `auth.active === true` counts as visible. */
  attach(socket: TypedSocket): void {
    const userId = socket.data.user?.id;
    if (!userId) return;
    const active = socket.handshake.auth?.active === true;
    socket.data.active = active;
    if (active) socket.data.activeSince = Date.now();
    this.localChanged(userId);
  }

  /** The page became visible / hidden. */
  setActive(socket: TypedSocket, active: boolean): void {
    const userId = socket.data.user?.id;
    if (!userId || socket.data.active === active) return;
    const now = Date.now();
    socket.data.active = active;
    if (active) socket.data.activeSince = now;
    else socket.data.lastActiveAt = now;
    this.localChanged(userId);
  }

  /** After 'disconnect' (the socket has already left every room). */
  detach(socket: TypedSocket): void {
    const userId = socket.data.user?.id;
    if (userId) this.localChanged(userId);
  }

  /** Users with state on this instance (online here, or inside the grace). Test/diagnostics. */
  trackedCount(): number {
    return this.users.size;
  }

  private localActive(userId: string): boolean {
    const ids = this.io.sockets.adapter.rooms.get(`user:${userId}`);
    if (!ids) return false;
    for (const id of ids) if (this.io.sockets.sockets.get(id)?.data.active === true) return true;
    return false;
  }

  private localChanged(userId: string): void {
    const now = this.localActive(userId);
    let st = this.users.get(userId);
    if (!st) {
      if (!now) return; // never online here: nothing to announce
      st = { local: false, gen: 0 };
      this.users.set(userId, st);
    }
    if (now === st.local) return;
    st.local = now;
    st.gen += 1;
    if (now) {
      if (st.timer) clearTimeout(st.timer);
      st.timer = undefined;
      st.leftAt = undefined;
      void this.announce(userId, true, Date.now());
      return;
    }
    st.leftAt = Date.now();
    const gen = st.gen;
    st.timer = setTimeout(() => void this.settle(userId, gen), this.graceMs);
    st.timer.unref?.();
  }

  private async settle(userId: string, gen: number): Promise<void> {
    const st = this.users.get(userId);
    if (!st || st.gen !== gen || st.leftAt === undefined) return;
    st.timer = undefined;
    const leftAt = st.leftAt;
    const sockets = await this.clusterSockets(userId);
    if (this.users.get(userId) !== st || st.gen !== gen) return; // back meanwhile
    this.users.delete(userId);
    if (sockets.some((s) => s.data?.active === true)) return; // online on another instance; it settles there
    await this.announce(userId, false, leftAt);
  }

  private async announce(userId: string, online: boolean, at: number): Promise<void> {
    const stored = await this.repo.markSeen(userId, new Date(at));
    if (!stored || stored.hidden) return; // private, or the switch is unreadable: say nothing
    this.io.to(getPresenceRoom(userId)).emit(SOCKET_EVENTS.PRESENCE_UPDATE, { userId, visible: true, online, at: iso(at) });
  }

  /** Every socket of the user on every instance; this instance's only if the cluster cannot answer. */
  private async clusterSockets(userId: string): Promise<SocketView[]> {
    try {
      return await this.io.in(`user:${userId}`).fetchSockets();
    } catch (error) {
      const now = Date.now();
      if (now - this.clusterWarnedAt > WARN_INTERVAL_MS) {
        this.clusterWarnedAt = now;
        this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'Presence: cluster check failed - using this instance only');
      }
      return this.io.local.in(`user:${userId}`).fetchSockets();
    }
  }

  /** Online since the earliest visible tab, else the latest moment anyone saw them. */
  private async stateOf(userId: string, storedLastSeen?: Date): Promise<{ online: boolean; at: string | null }> {
    const sockets = await this.clusterSockets(userId);
    let since = Infinity;
    let last = storedLastSeen ? storedLastSeen.getTime() : 0;
    for (const s of sockets) {
      if (s.data?.active === true) since = Math.min(since, s.data.activeSince ?? Date.now());
      else if (s.data?.lastActiveAt) last = Math.max(last, s.data.lastActiveAt);
    }
    if (since !== Infinity) return { online: true, at: iso(since) };
    const st = this.users.get(userId);
    if (st?.timer && st.leftAt) last = Math.max(last, st.leftAt); // left this instance inside the grace
    return { online: false, at: last ? iso(last) : null };
  }

  /** Watch the other participant of a conversation the socket's user belongs to (replaces any watch). */
  async watch(socket: TypedSocket, data: unknown): Promise<PresenceWatchResponse> {
    const me = socket.data.user?.id;
    if (!me) return fail(ErrorCode.UNAUTHORIZED, 'Not authenticated');
    const parsed = ConversationRefInputSchema.safeParse(data);
    if (!parsed.success) return fail(ErrorCode.VALIDATION_ERROR, 'Invalid conversation');

    let other: string | undefined;
    try {
      const conversation = await this.chatService.getConversation(parsed.data.conversationId, me);
      other = conversation.participants.find((p) => p.userId !== me)?.userId;
    } catch (error) {
      this.unwatch(socket);
      if (error instanceof ChatError) return fail(error.code, error.message);
      logFailure(this.logger, error, { userId: me }, 'Presence watch failed');
      return fail(ErrorCode.INTERNAL_ERROR, 'Presence unavailable');
    }
    if (!other || !OBJECT_ID_RE.test(other)) {
      this.unwatch(socket);
      return { success: true, visible: false };
    }

    const docs = await this.repo.read([me, other]);
    if (!docs) {
      this.unwatch(socket);
      return fail(ErrorCode.INTERNAL_ERROR, 'Presence unavailable');
    }
    // WhatsApp's rule: hide yours and you see no one's (and get no updates).
    if (docs.get(me)?.hidden) {
      this.unwatch(socket);
      return { success: true, userId: other, visible: false };
    }
    const room = getPresenceRoom(other);
    if (socket.data.presenceRoom !== room) this.unwatch(socket);
    // Always (re)join: idempotent and local, and it heals a room a privacy reset
    // took this socket out of while `presenceRoom` still named it.
    await socket.join(room);
    socket.data.presenceRoom = room;
    // Theirs is hidden: stay in the room so their switching it back on reaches us.
    if (docs.get(other)?.hidden) return { success: true, userId: other, visible: false };
    return { success: true, userId: other, visible: true, ...(await this.stateOf(other, docs.get(other)?.lastSeenAt)) };
  }

  unwatch(socket: TypedSocket): void {
    const room = socket.data.presenceRoom;
    if (!room) return;
    socket.data.presenceRoom = undefined;
    void socket.leave(room);
  }

  /**
   * The user flipped their switch. Their own pages and everyone watching them
   * watch again (and get the new answer); hiding also takes their sockets out
   * of the rooms they watch, so a client that ignores the reset still gets
   * nothing more.
   */
  async settingChanged(userId: string, hidden: boolean): Promise<void> {
    this.io.to(`user:${userId}`).to(getPresenceRoom(userId)).emit(SOCKET_EVENTS.PRESENCE_RESET);
    if (!hidden) return;
    for (const s of await this.clusterSockets(userId)) {
      const room = s.data?.presenceRoom;
      if (room) void (s as unknown as { leave: (r: string) => unknown }).leave(room);
    }
  }
}

let instance: PresenceService | null = null;
/** The process-wide service (index.ts); REST reaches sockets through it. */
export function initPresence(service: PresenceService): PresenceService {
  instance = service;
  return service;
}
export function getPresence(): PresenceService | null {
  return instance;
}
