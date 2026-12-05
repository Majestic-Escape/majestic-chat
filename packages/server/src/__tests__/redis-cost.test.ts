// Redis commands per messaging operation, counted on the wire: the production
// wiring (Socket.IO Redis adapter, cache, moderation lock, presence) against a
// fake Redis that logs every command it receives. Upstash's free tier is 500K
// commands a month and cross-instance delivery stops past it, so these budgets
// are part of the contract: a change that adds commands to a hot path must
// update them here, on purpose. One instance, as in production.
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { CHAT_CONFIG, SOCKET_EVENTS } from '@majestic/chat-shared';
import { createSocketServer, TypedServer } from '../socket/server';
import { socketAuthMiddleware } from '../middleware/socketAuth';
import { registerMessageEvents, __rateLimitMap } from '../events/messageEvents';
import { registerTypingEvents } from '../events/typingEvents';
import { registerPresenceEvents } from '../events/presenceEvents';
import { ChatService } from '../services/ChatService';
import { PresenceService } from '../services/PresenceService';
import { conversationRoutes } from '../routes/conversationRoutes';
import { closeRedisClients, getPubSubClients, getRedisClient } from '../lib/redis';
import { startFakeRedis, FakeRedis } from './helpers/fakeRedis';
import { startDb, stopDb, makeConversation, cid, HOST_ID, GUEST_ID } from './helpers/db';

type Ack = { success: boolean; messageId?: string; code?: string };
type Cost = { total: number; byCommand: Record<string, number>; log: string[] };

let redis: FakeRedis;
let httpServer: HttpServer;
let io: TypedServer;
let url: string;
const clients: ClientSocket[] = [];
const GRACE_MS = 200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
function connect(userId: string, auth: Record<string, unknown> = {}): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const s = ioc(url, { auth: { token: jwt.sign({ userId, firstName: 'U' }, 'test-jwt-secret'), ...auth }, transports: ['websocket'], reconnection: false, forceNew: true });
    clients.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}
async function join(s: ClientSocket, conversationId: string): Promise<void> {
  s.emit(SOCKET_EVENTS.CONVERSATION_JOIN, { conversationId });
  const room = `${CHAT_CONFIG.ROOM_PREFIX}${conversationId}`;
  while (io.sockets.adapter.rooms.get(room)?.has(s.id as string) !== true) await sleep(10);
}
const once = <T>(s: ClientSocket, event: string): Promise<T> => new Promise((resolve) => s.once(event, resolve));
function send(s: ClientSocket, conversationId: string, text: string): Promise<Ack> {
  return new Promise((resolve, reject) => {
    s.timeout(5000).emit(SOCKET_EVENTS.MESSAGE_SEND, { conversationId, content: { text }, type: 'text', clientMessageId: cid() } as never, (err: Error | null, ack: Ack) =>
      err ? reject(err) : resolve(ack)
    );
  });
}

/** Commands the server issues while `op` runs (earlier fire-and-forget writes have landed first). */
async function cost(name: string, op: () => Promise<void>): Promise<Cost> {
  await sleep(200);
  redis.reset();
  await op();
  await sleep(300);
  const c = { total: redis.log.length, byCommand: redis.counts(), log: [...redis.log] };
  const detail = c.total <= 20 ? `\n  ${c.log.join('\n  ')}` : '';
  console.log(`[redis-cost] ${name}: ${c.total} commands ${JSON.stringify(c.byCommand)}${detail}`);
  return c;
}

beforeAll(async () => {
  redis = await startFakeRedis();
  process.env.REDIS_URL = redis.url;
  await startDb();
  const app = express();
  app.use(express.json());
  app.use('/api/chat', conversationRoutes);
  httpServer = createServer(app);
  io = createSocketServer(httpServer); // REDIS_URL is set: the Redis adapter, as in production
  io.use(socketAuthMiddleware);
  const chatService = new ChatService();
  registerMessageEvents(io, chatService);
  registerTypingEvents(io);
  registerPresenceEvents(io, new PresenceService(io, chatService, { graceMs: GRACE_MS }));
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  // every client connected and the adapter subscribed before anything is counted
  const { pubClient, subClient } = getPubSubClients();
  for (const c of [getRedisClient(), pubClient, subClient]) if (c.status !== 'ready') await new Promise((r) => c.once('ready', r));
  while (!redis.log.some((l) => l.startsWith('PSUBSCRIBE'))) await sleep(10);
});

afterAll(async () => {
  for (const c of clients) c.disconnect();
  io.close();
  await new Promise<void>((r) => httpServer.close(() => r()));
  closeRedisClients();
  delete process.env.REDIS_URL;
  await redis.close();
  await stopDb();
});

describe('Redis commands per operation (one instance)', () => {
  it('presence: coming online and going offline costs at most one cluster-size read', async () => {
    const c = await cost('presence online + offline', async () => {
      const s = await connect(HOST_ID, { active: true });
      await sleep(100);
      s.disconnect();
      await sleep(GRACE_MS + 300);
    });
    expect(Object.keys(c.byCommand).filter((k) => k !== 'PUBSUB')).toEqual([]);
    expect(c.byCommand.PUBSUB ?? 0).toBeLessThanOrEqual(1);
  });

  it('a message send and the read receipt the open thread answers with', async () => {
    const conv = await makeConversation();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    await join(host, conv); // the join reads (and caches) the conversation
    await join(guest, conv);

    const delivered = async (text: string) => {
      const got = Promise.all([once(guest, SOCKET_EVENTS.MESSAGE_NEW), once(guest, SOCKET_EVENTS.UNREAD_COUNT_UPDATE)]);
      const ack = await send(host, conv, text);
      expect(ack.success).toBe(true);
      await got;
      return ack.messageId as string;
    };
    let firstId = '';
    const first = await cost('send, conversation cached (first message after opening the thread)', async () => {
      firstId = await delivered('first');
    });
    // every send drops conv:<id>, so in a live conversation the next one finds no cached copy
    const next = await cost('send, live conversation (the previous send dropped the cached copy)', async () => {
      await delivered('next');
    });
    const receipt = await cost('read receipt (message:read from the recipient)', async () => {
      const got = Promise.all([once(guest, SOCKET_EVENTS.UNREAD_COUNT_UPDATE), once(host, SOCKET_EVENTS.MESSAGE_READ_ACK)]);
      guest.emit(SOCKET_EVENTS.MESSAGE_READ, { conversationId: conv, messageIds: [firstId] });
      await got;
    });

    // lock acquire + compare-and-delete release, the conversation read (GET), one DEL for the
    // conversation and both participants' lists, the recipient's unread total (SETEX), and the
    // two broadcasts (message:new, unread:update)
    const SEND = { GET: 1, SET: 1, EVAL: 1, DEL: 1, SETEX: 1, PUBLISH: 2 };
    expect(first.byCommand).toEqual(SEND);
    expect(next.byCommand).toEqual(SEND);
    // one DEL (conversation + the reader's lists), the reader's unread total, two broadcasts
    expect(receipt.byCommand).toEqual({ DEL: 1, SETEX: 1, PUBLISH: 2 });
  });

  it('60 s of typing spam at the light-event limit (300/min) publishes at most one start and one stop per 3 s', async () => {
    const convA = await makeConversation();
    const convB = await makeConversation({ propertyId: 'prop-2' });
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    for (const conv of [convA, convB]) {
      await join(host, conv);
      await join(guest, conv);
    }
    const seen: unknown[] = [];
    guest.on(SOCKET_EVENTS.TYPING_UPDATE, (u) => seen.push(u));
    // counts typing events as the server finishes them (listeners run in registration order)
    let handled = 0;
    const serverSide = io.sockets.sockets.get(host.id as string)!;
    serverSide.on(SOCKET_EVENTS.TYPING_START, () => handled++);
    serverSide.on(SOCKET_EVENTS.TYPING_STOP, () => handled++);

    // 60 s on a fake clock, one event every 200 ms, starting a fresh light-event window (a client
    // quiet for a minute). The clock stays within a minute of the real one: further ahead and
    // socket.io-client would take its heartbeat for expired and drop the connection.
    const spam = async (name: string, conversationId: string, eventFor: (i: number) => string): Promise<Cost> => {
      __rateLimitMap.delete(`light:${HOST_ID}`);
      const t0 = Date.now();
      let fakeNow = t0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      try {
        return await cost(name, async () => {
          for (let i = 0; i < CHAT_CONFIG.LIGHT_EVENTS_PER_MINUTE; i++) {
            fakeNow = t0 + i * (60_000 / CHAT_CONFIG.LIGHT_EVENTS_PER_MINUTE);
            const target = handled + 1;
            host.emit(eventFor(i), { conversationId });
            while (handled < target) await tick();
          }
        });
      } finally {
        clock.mockRestore();
      }
    };
    const alternating = await spam('typing spam, start/stop alternating, 60 s at 300/min', convA, (i) =>
      i % 2 ? SOCKET_EVENTS.TYPING_STOP : SOCKET_EVENTS.TYPING_START
    );
    seen.length = 0;
    const startsOnly = await spam('typing spam, typing:start only, 60 s at 300/min', convB, () => SOCKET_EVENTS.TYPING_START);

    expect(Object.keys(alternating.byCommand)).toEqual(['PUBLISH']);
    expect(alternating.byCommand.PUBLISH).toBeLessThanOrEqual(2 * (60_000 / 3000));
    expect(Object.keys(startsOnly.byCommand)).toEqual(['PUBLISH']);
    expect(startsOnly.byCommand.PUBLISH).toBeLessThanOrEqual(60_000 / 3000);
    // what is published is exactly what the other participant receives
    expect(seen.length).toBe(startsOnly.byCommand.PUBLISH);
  });
});
