import { CHAT_CONFIG, ErrorCode, PresenceSetInputSchema, SOCKET_EVENTS } from '@majestic/chat-shared';
import { TypedServer, TypedSocket } from '../socket/server';
import { PresenceService } from '../services/PresenceService';
import { checkRateLimit, lightLimit } from './messageEvents';
import { logger as baseLogger, logFailure } from '../lib/logger';

/**
 * presence:set (page visible / hidden), presence:watch (ack = current state of
 * the other participant), presence:unwatch. Watch/unwatch are serialised per
 * socket so the last request wins; every payload is validated first.
 */
export function registerPresenceEvents(io: TypedServer, presence: PresenceService): void {
  const logger = baseLogger.child({ module: 'presenceEvents' });

  io.on('connection', (socket: TypedSocket) => {
    const user = socket.data.user;
    if (!user) return;
    presence.attach(socket);

    let chain: Promise<unknown> = Promise.resolve();
    const serial = (op: () => Promise<unknown>) => {
      chain = chain.then(op, op);
      return chain;
    };

    socket.on(SOCKET_EVENTS.PRESENCE_SET, (data: unknown) => {
      if (!checkRateLimit(`presence-set:${user.id}`, CHAT_CONFIG.PRESENCE_SET_PER_MINUTE).allowed) return;
      const parsed = PresenceSetInputSchema.safeParse(data);
      if (!parsed.success) {
        socket.emit(SOCKET_EVENTS.ERROR, { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid presence' });
        return;
      }
      presence.setActive(socket, parsed.data.active);
    });

    socket.on(SOCKET_EVENTS.PRESENCE_WATCH, (data: unknown, callback: unknown) => {
      if (typeof callback !== 'function') return; // nothing to answer to
      const ack = callback as (r: unknown) => void;
      if (!checkRateLimit(`presence-watch:${user.id}`, CHAT_CONFIG.PRESENCE_WATCH_PER_MINUTE).allowed) {
        ack({ success: false, code: ErrorCode.RATE_LIMITED, error: 'Too many requests' });
        return;
      }
      void serial(async () => {
        try {
          ack(await presence.watch(socket, data));
        } catch (error) {
          logFailure(logger, error, { userId: user.id }, 'Presence watch failed');
          ack({ success: false, code: ErrorCode.INTERNAL_ERROR, error: 'Presence unavailable' });
        }
      });
    });

    socket.on(SOCKET_EVENTS.PRESENCE_UNWATCH, () => {
      if (!lightLimit(user.id).allowed) return;
      void serial(async () => presence.unwatch(socket));
    });

    socket.on('disconnect', () => presence.detach(socket));
  });
}
