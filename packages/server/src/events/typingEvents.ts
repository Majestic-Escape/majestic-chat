import { SOCKET_EVENTS, ConversationRefInputSchema, getRoomName } from '@majestic/chat-shared';
import { TypedServer, TypedSocket } from '../socket/server';
import { logger as baseLogger, logFailure } from '../lib/logger';
import { lightLimit } from './messageEvents';

/**
 * Typing indicators are best-effort and carry no data, so they are gated by
 * room membership instead of a lookup: a socket may only signal typing in a
 * conversation it has joined, and a join is only granted to a participant
 * (messageEvents). Anything else is dropped — a stranger cannot make "typing…"
 * appear in a thread they are not part of.
 *
 * The update goes to every socket in the room except the typing user's own
 * sockets (`user:<id>` holds all of a user's connections on every instance),
 * so a host typing on one device never sees "Typing…" on another. This is a
 * plain adapter broadcast — no cluster-wide fetchSockets() round trip per
 * keystroke.
 */
function emitTyping(io: TypedServer, socket: TypedSocket, conversationId: string, isTyping: boolean): boolean {
  const roomName = getRoomName(conversationId);
  if (!socket.data.joinedRooms?.has(roomName)) return false;
  io.to(roomName)
    .except(`user:${socket.data.user.id}`)
    .emit(SOCKET_EVENTS.TYPING_UPDATE, {
      conversationId,
      userId: socket.data.user.id,
      isTyping,
    });
  return true;
}

/**
 * Throttle, per user and conversation on this process. Every forwarded update
 * is a Redis PUBLISH (the adapter publishes even when this is the only
 * instance), and the light-event budget alone let one client send 300 a
 * minute (~430k Upstash commands a day). So:
 *  - typing:start goes out at most once per TYPING_THROTTLE_MS (3 s): a repeat
 *    inside the window is dropped (the room already shows "Typing…"), one after
 *    it goes out again (still typing);
 *  - typing:stop goes out only for a start that went out and was not stopped;
 *  - a start right after a stop, inside the window, is held to the end of the
 *    window instead of dropped: the site sends one start per burst, so a quick
 *    second message would otherwise show no "Typing…" at all. A stop first
 *    cancels it.
 * Extras are dropped silently. At most one start and one stop per window.
 */
const DEFAULT_THROTTLE_MS = 3000;
type Gate = { lastStart: number; open: boolean; held?: NodeJS.Timeout };

export function registerTypingEvents(io: TypedServer): void {
  const logger = baseLogger.child({ module: 'typingEvents' });
  const envMs = Number(process.env.TYPING_THROTTLE_MS);
  const throttleMs = process.env.TYPING_THROTTLE_MS && envMs >= 0 ? envMs : DEFAULT_THROTTLE_MS;
  const gates = new Map<string, Gate>();
  // A closed gate whose window has passed holds nothing back. Open ones stay:
  // their stop must still go out, however late.
  // shortcut: a client that vanishes mid-typing leaves its open gate behind (one small entry per user + conversation); drop it on disconnect if memory ever shows it.
  setInterval(() => {
    const now = Date.now();
    for (const [key, g] of gates) if (!g.open && !g.held && now - g.lastStart >= throttleMs) gates.delete(key);
  }, 60_000).unref();

  const start = (socket: TypedSocket, conversationId: string, g: Gate) => {
    clearTimeout(g.held);
    g.held = undefined;
    if (!emitTyping(io, socket, conversationId, true)) return;
    g.lastStart = Date.now();
    g.open = true;
  };

  io.on('connection', (socket: TypedSocket) => {
    const handle = (isTyping: boolean) => (data: unknown) => {
      const user = socket.data.user;
      if (!user) {
        return;
      }
      if (!lightLimit(user.id).allowed) {
        return;
      }
      const parsed = ConversationRefInputSchema.safeParse(data);
      if (!parsed.success) {
        return;
      }
      const { conversationId } = parsed.data;
      try {
        if (!socket.data.joinedRooms?.has(getRoomName(conversationId))) {
          logger.debug({ userId: user.id, conversationId }, 'Typing ignored: not in room');
          return;
        }
        const key = `${user.id}:${conversationId}`;
        let g = gates.get(key);
        if (!isTyping) {
          if (g?.held) {
            // the held start never went out: nothing to stop
            clearTimeout(g.held);
            g.held = undefined;
          } else if (g?.open) {
            g.open = false;
            emitTyping(io, socket, conversationId, false);
          }
          return;
        }
        if (!g) gates.set(key, (g = { lastStart: -Infinity, open: false }));
        const wait = g.lastStart + throttleMs - Date.now();
        if (wait <= 0) {
          start(socket, conversationId, g);
        } else if (!g.open && !g.held) {
          const gate = g;
          gate.held = setTimeout(() => {
            gate.held = undefined;
            try {
              if (socket.connected) start(socket, conversationId, gate);
            } catch (error) {
              logFailure(logger, error, { userId: user.id }, 'Typing event failed');
            }
          }, wait);
          gate.held.unref();
        }
      } catch (error) {
        logFailure(logger, error, { userId: user.id }, 'Typing event failed');
      }
    };

    // TYPING:START - User started typing
    socket.on(SOCKET_EVENTS.TYPING_START, handle(true));

    // TYPING:STOP - User stopped typing
    socket.on(SOCKET_EVENTS.TYPING_STOP, handle(false));
  });
}
