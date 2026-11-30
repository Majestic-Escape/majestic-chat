import {
  CHAT_CONFIG,
  ChatError,
  ConversationRefInputSchema,
  ErrorCode,
  OBJECT_ID_RE,
  PresenceView,
  PresenceWatchResponse,
  SOCKET_EVENTS,
  getPresenceRoom,
} from '@majestic/chat-shared';
import type { TypedServer, TypedSocket } from '../socket/server';
import type { ChatService } from './ChatService';
import { PresenceRepository } from '../repositories/PresenceRepository';
import { checkRateLimit } from '../events/messageEvents';
import { logger as baseLogger, logFailure } from '../lib/logger';

/**
 * Online / last seen, WhatsApp-style.
 *
 * A socket is "active" while its page is visible (the client says so in the
 * handshake and on every change). Per user and per instance we keep only
 * "has an active socket here" (L):
 *   - L false → true: announce online and store it as seen now. Coming back
 *     while the leave countdown below still runs announces nothing: everyone
 *     already sees them online (a countdown counts as online in snapshots).
 *   - L true → false: start a countdown of the grace. When it ends, ask the
 *     other instances; if none has the user active (or counting down), store
 *     and announce "last seen <when they left>". A change in between bumps the
 *     generation and the countdown is dropped. A failed check is retried once.
 * Every store write answers the user's privacy switch: a hidden user (or an
 * unreadable store) is never announced.
 *
 * Instances talk through server-side events carrying presence fields only
 * (`presence:query` / `presence:drop`), never fetchSockets (that would publish
 * every socket's handshake, bearer token included, through Redis). Alone (one
 * instance, production today) nothing goes through Redis at all, and an
 * announcement with no listener here is not sent.
 *
 * Announcements go only to `presence:<userId>`, joined only through `watch`:
 * as the other participant of a conversation that user wrote in.
 */
type UserState = {
  local: boolean;
  gen: number;
  timer?: NodeJS.Timeout;
  leftAt?: number;
  onlineSince?: number;
  retried?: boolean;
};

const CLUSTER_SIZE_TTL_MS = 30_000;
const CLUSTER_SIZE_FAILED_TTL_MS = 5_000;
// above the Redis adapter's own 5 s request timeout: its error comes first when it does answer
const REMOTE_DEADLINE_MS = 6_000;
const WARN_INTERVAL_MS = 5 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();
const fail = (code: string, error: string): PresenceWatchResponse => ({ success: false, code, error });

export class PresenceService {
  private readonly users = new Map<string, UserState>();
  private readonly repo = new PresenceRepository();
  private readonly graceMs: number;
  private readonly remoteDeadlineMs: number;
  private readonly logger = baseLogger.child({ module: 'presence' });
  private clusterWarnedAt = 0;
  private size: { n: number; until: number } | null = null;

  constructor(
    private readonly io: TypedServer,
    private readonly chatService: ChatService,
    opts: { graceMs?: number; remoteDeadlineMs?: number } = {}
  ) {
    this.graceMs = opts.graceMs ?? CHAT_CONFIG.PRESENCE_OFFLINE_GRACE_MS;
    this.remoteDeadlineMs = opts.remoteDeadlineMs ?? REMOTE_DEADLINE_MS;
    // Other instances: "what do you see of this user?" / "drop this hider's watches".
    io.on('presence:query', (userId: unknown, cb: unknown) => {
      if (typeof cb !== 'function') return;
      (cb as (v: PresenceView) => void)(typeof userId === 'string' && OBJECT_ID_RE.test(userId) ? this.localView(userId) : { active: false });
    });
    io.on('presence:drop', (userId: unknown) => {
      if (typeof userId === 'string' && OBJECT_ID_RE.test(userId)) this.dropWatches(userId);
    });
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

  /** Users with state on this instance (online here, or counting down). Test/diagnostics. */
  trackedCount(): number {
    return this.users.size;
  }

  private localActive(userId: string): boolean {
    const ids = this.io.sockets.adapter.rooms.get(`user:${userId}`);
    if (!ids) return false;
    for (const id of ids) if (this.io.sockets.sockets.get(id)?.data.active === true) return true;
    return false;
  }

  /** What this instance knows about the user (also what it tells the other instances). */
  private localView(userId: string): PresenceView {
    let since = Infinity;
    let lastActiveAt = 0;
    for (const id of this.io.sockets.adapter.rooms.get(`user:${userId}`) ?? []) {
      const data = this.io.sockets.sockets.get(id)?.data;
      if (!data) continue;
      if (data.active === true) since = Math.min(since, data.activeSince ?? Date.now());
      else if (data.lastActiveAt) lastActiveAt = Math.max(lastActiveAt, data.lastActiveAt);
    }
    const view: PresenceView = { active: since !== Infinity };
    if (view.active) view.since = since;
    const st = this.users.get(userId);
    if (!view.active && st?.timer && st.leftAt) {
      view.pending = true;
      view.leftAt = st.leftAt;
      if (st.onlineSince) view.since = st.onlineSince;
    }
    if (lastActiveAt) view.lastActiveAt = lastActiveAt;
    return view;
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
      if (st.timer) {
        // back inside the grace: still online for everyone, nothing to write or say
        clearTimeout(st.timer);
        st.timer = undefined;
        st.leftAt = undefined;
        return;
      }
      st.onlineSince = Date.now();
      st.leftAt = undefined;
      if (checkRateLimit(`presence-announce:${userId}`, CHAT_CONFIG.PRESENCE_ANNOUNCE_PER_MINUTE).allowed) {
        void this.announce(userId, true, st.onlineSince);
      }
      return;
    }
    st.leftAt = Date.now();
    st.retried = false;
    this.arm(userId, st);
  }

  private arm(userId: string, st: UserState): void {
    const gen = st.gen;
    st.timer = setTimeout(() => void this.settle(userId, gen), this.graceMs);
    st.timer.unref?.();
  }

  private async settle(userId: string, gen: number): Promise<void> {
    const st = this.users.get(userId);
    if (!st || st.gen !== gen || st.leftAt === undefined) return;
    st.timer = undefined;
    const leftAt = st.leftAt;
    const remote = await this.remoteViews(userId);
    if (this.users.get(userId) !== st || st.gen !== gen) return; // back meanwhile
    if (remote === null && !st.retried) return this.retry(userId, st);
    if ((remote ?? []).some((v) => v.active || v.pending)) {
      this.users.delete(userId); // still online on another instance; it settles there
      return;
    }
    const done = await this.announce(userId, false, leftAt);
    if (this.users.get(userId) !== st || st.gen !== gen) return;
    if (!done && !st.retried) return this.retry(userId, st);
    this.users.delete(userId);
  }

  /** One more countdown after a failed check or store write (watchers would keep "Online"). */
  private retry(userId: string, st: UserState): void {
    st.retried = true;
    this.arm(userId, st);
  }

  /** false = the store could not be written (worth one retry); true = done (sent, or private). */
  private async announce(userId: string, online: boolean, at: number): Promise<boolean> {
    const stored = await this.repo.markSeen(userId, new Date(at));
    if (!stored) return false;
    if (stored.hidden) return true; // private: never announced
    (await this.target([getPresenceRoom(userId)]))?.emit(SOCKET_EVENTS.PRESENCE_UPDATE, { userId, visible: true, online, at: iso(at) });
    return true;
  }

  /** Where to emit: the cluster, or (alone) this instance only and only if someone here listens. */
  private async target(rooms: string[]) {
    if ((await this.clusterSize()) > 1) return this.io.to(rooms);
    if (!rooms.some((r) => (this.io.sockets.adapter.rooms.get(r)?.size ?? 0) > 0)) return null;
    return this.io.local.to(rooms);
  }

  /** Instances sharing the adapter (cached; 1 without Redis, or while Redis cannot answer). */
  private async clusterSize(): Promise<number> {
    const now = Date.now();
    if (this.size && this.size.until > now) return this.size.n;
    try {
      const n = await this.io.of('/').adapter.serverCount();
      this.size = { n, until: now + CLUSTER_SIZE_TTL_MS };
      return n;
    } catch (error) {
      this.warnCluster(error);
      this.size = { n: 1, until: now + CLUSTER_SIZE_FAILED_TTL_MS };
      return 1;
    }
  }

  /**
   * The other instances' views of the user ([] when alone, or when Redis is down:
   * then this instance decides on its own, as everything else does in an outage);
   * null = another instance did not answer in time.
   */
  private async remoteViews(userId: string): Promise<PresenceView[] | null> {
    if ((await this.clusterSize()) <= 1) return [];
    // A fresh count before asking: it fails fast while Redis is down, whereas the
    // adapter's serverSideEmitWithAck then swallows its own error and never answers.
    this.size = null;
    if ((await this.clusterSize()) <= 1) return [];
    let timer: NodeJS.Timeout | undefined;
    const ask = this.io.serverSideEmitWithAck('presence:query', userId);
    ask.catch(() => undefined); // a late rejection after the deadline must not go unhandled
    try {
      return await Promise.race([
        ask,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('other instances did not answer in time')), this.remoteDeadlineMs);
        }),
      ]);
    } catch (error) {
      this.warnCluster(error);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private warnCluster(error: unknown): void {
    const now = Date.now();
    if (now - this.clusterWarnedAt < WARN_INTERVAL_MS) return;
    this.clusterWarnedAt = now;
    this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'Presence: other instances could not be asked - using this instance only');
  }

  /** Online since the earliest visible tab (a running countdown counts), else the latest moment anyone saw them. */
  private async stateOf(userId: string, storedLastSeen?: Date): Promise<{ online: boolean; at: string | null }> {
    const views = [this.localView(userId), ...((await this.remoteViews(userId)) ?? [])];
    let since = Infinity;
    let last = storedLastSeen ? storedLastSeen.getTime() : 0;
    for (const v of views) {
      if (v.active || v.pending) since = Math.min(since, v.since ?? Date.now());
      if (v.lastActiveAt) last = Math.max(last, v.lastActiveAt);
      if (v.leftAt) last = Math.max(last, v.leftAt);
    }
    if (since !== Infinity) return { online: true, at: iso(since) };
    return { online: false, at: last ? iso(last) : null };
  }

  /** Watch the other participant of a conversation the socket's user belongs to (replaces any watch). */
  async watch(socket: TypedSocket, data: unknown): Promise<PresenceWatchResponse> {
    const me = socket.data.user?.id;
    if (!me) return fail(ErrorCode.UNAUTHORIZED, 'Not authenticated');
    const parsed = ConversationRefInputSchema.safeParse(data);
    if (!parsed.success) return fail(ErrorCode.VALIDATION_ERROR, 'Invalid conversation');
    const { conversationId } = parsed.data;

    let other: string | undefined;
    let lastSender: string | undefined;
    try {
      const conversation = await this.chatService.getConversation(conversationId, me);
      other = conversation.participants.find((p) => p.userId !== me)?.userId;
      lastSender = conversation.lastMessage?.senderId;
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

    // Shown only to someone they wrote to (WhatsApp hides you from people you never
    // wrote to): anyone can open an empty conversation with a host. The last message
    // is a free check; otherwise one indexed exists.
    const wroteHere = lastSender === other ? true : await this.repo.hasWritten(conversationId, other);
    if (wroteHere === null) {
      this.unwatch(socket);
      return fail(ErrorCode.INTERNAL_ERROR, 'Presence unavailable');
    }
    if (!wroteHere) {
      this.unwatch(socket);
      return { success: true, userId: other, visible: false, pending: true };
    }

    // Join before reading the switches: a flip that lands in between then reaches
    // this socket (its reset, or the hider's forced leave) instead of slipping past.
    const room = getPresenceRoom(other);
    if (socket.data.presenceRoom !== room) this.unwatch(socket);
    await socket.join(room);
    socket.data.presenceRoom = room;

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

  /** This instance's sockets of the user stop watching anyone (they hid theirs). */
  private dropWatches(userId: string): void {
    for (const id of this.io.sockets.adapter.rooms.get(`user:${userId}`) ?? []) {
      const socket = this.io.sockets.sockets.get(id);
      if (socket) this.unwatch(socket);
    }
  }

  /**
   * The user flipped their switch. Their own pages and everyone watching them
   * watch again (and get the new answer); hiding also takes their sockets out
   * of the rooms they watch, on every instance, so a client that ignores the
   * reset still gets nothing more.
   */
  async settingChanged(userId: string, hidden: boolean): Promise<void> {
    (await this.target([`user:${userId}`, getPresenceRoom(userId)]))?.emit(SOCKET_EVENTS.PRESENCE_RESET);
    if (!hidden) return;
    this.dropWatches(userId);
    if ((await this.clusterSize()) > 1) this.io.serverSideEmit('presence:drop', userId);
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
