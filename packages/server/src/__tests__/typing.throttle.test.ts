// Typing throttle: per (user, conversation) at most one typing:start goes out
// per TYPING_THROTTLE_MS, and a typing:stop only for a start that went out.
// Every forwarded event is a Redis PUBLISH (the adapter publishes even with
// one instance), so a client re-sending typing at the light-event limit must
// not become 300 publishes a minute. Real sockets, no Redis; the window is
// shortened through the env override.
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { CHAT_CONFIG, SOCKET_EVENTS } from '@majestic/chat-shared';
import { createSocketServer, TypedServer } from '../socket/server';
import { socketAuthMiddleware } from '../middleware/socketAuth';
import { registerMessageEvents } from '../events/messageEvents';
import { registerTypingEvents } from '../events/typingEvents';
import { ChatService } from '../services/ChatService';
import { startDb, stopDb, clearDb, makeConversation, HOST_ID, GUEST_ID } from './helpers/db';

type Update = { conversationId: string; userId: string; isTyping: boolean };
const WINDOW_MS = 800;

let httpServer: HttpServer;
let io: TypedServer;
let url: string;
const clients: ClientSocket[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await sleep(10);
  }
}
function connect(userId: string): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const s = ioc(url, { auth: { token: jwt.sign({ userId, firstName: 'U' }, 'test-jwt-secret') }, transports: ['websocket'], reconnection: false, forceNew: true });
    clients.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}
async function join(s: ClientSocket, conversationId: string): Promise<void> {
  s.emit(SOCKET_EVENTS.CONVERSATION_JOIN, { conversationId });
  const room = `${CHAT_CONFIG.ROOM_PREFIX}${conversationId}`;
  await waitUntil(() => io.sockets.adapter.rooms.get(room)?.has(s.id as string) === true);
}
function collect(s: ClientSocket): Update[] {
  const seen: Update[] = [];
  s.on(SOCKET_EVENTS.TYPING_UPDATE, (u: Update) => seen.push(u));
  return seen;
}
const start = (s: ClientSocket, conversationId: string) => s.emit(SOCKET_EVENTS.TYPING_START, { conversationId });
const stop = (s: ClientSocket, conversationId: string) => s.emit(SOCKET_EVENTS.TYPING_STOP, { conversationId });
const flags = (seen: Update[]) => seen.map((u) => u.isTyping);

/** Host and guest connected and joined to a fresh conversation; `seen` = what the guest receives. */
async function pair() {
  const conv = await makeConversation();
  const host = await connect(HOST_ID);
  const guest = await connect(GUEST_ID);
  await join(host, conv);
  await join(guest, conv);
  return { conv, host, guest, seen: collect(guest) };
}

beforeAll(async () => {
  await startDb();
  process.env.TYPING_THROTTLE_MS = String(WINDOW_MS);
  httpServer = createServer(express());
  io = createSocketServer(httpServer);
  io.use(socketAuthMiddleware);
  registerMessageEvents(io, new ChatService());
  registerTypingEvents(io);
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  delete process.env.TYPING_THROTTLE_MS;
  for (const c of clients) c.disconnect();
  io.close();
  await new Promise<void>((r) => httpServer.close(() => r()));
  await stopDb();
});
beforeEach(clearDb);
afterEach(() => {
  for (const c of clients.splice(0)) c.disconnect();
});

describe('typing throttle (per user and conversation)', () => {
  it('repeated typing:start inside the window is dropped without an error; one after it goes out again', async () => {
    const { conv, host, seen } = await pair();
    const errors: unknown[] = [];
    host.on(SOCKET_EVENTS.ERROR, (e) => errors.push(e));
    for (let i = 0; i < 5; i++) start(host, conv);
    await waitUntil(() => seen.length > 0);
    const firstSeenAt = Date.now(); // the server sent it, and opened the window, before this
    await sleep(300);
    expect(seen).toEqual([{ conversationId: conv, userId: HOST_ID, isTyping: true }]);
    await sleep(Math.max(0, firstSeenAt + WINDOW_MS + 50 - Date.now()));
    start(host, conv); // still typing after the window: one more start goes out
    await waitUntil(() => seen.length === 2);
    expect(flags(seen)).toEqual([true, true]);
    expect(errors).toEqual([]);
    expect(host.connected).toBe(true);
  });

  it('typing:stop goes out only after a start that went out, and once', async () => {
    const { conv, host, seen } = await pair();
    stop(host, conv); // nothing was started
    await sleep(200);
    expect(seen).toEqual([]);
    start(host, conv);
    for (let i = 0; i < 3; i++) stop(host, conv);
    await sleep(300);
    expect(flags(seen)).toEqual([true, false]);
  });

  it('a new burst right after a stop is held to the end of the window, not lost (the site sends one start per burst)', async () => {
    const { conv, host, seen } = await pair();
    const t0 = Date.now();
    start(host, conv);
    stop(host, conv); // message sent
    start(host, conv); // typing the next one at once
    await sleep(200);
    expect(flags(seen)).toEqual([true, false]);
    await waitUntil(() => seen.length === 3);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(WINDOW_MS - 50);
    expect(flags(seen)).toEqual([true, false, true]);
    stop(host, conv); // and the held start, once out, is stopped like any other
    await waitUntil(() => seen.length === 4);
    expect(flags(seen)).toEqual([true, false, true, false]);
  });

  it('a held start is cancelled by a stop before it goes out, and dropped if its socket leaves', async () => {
    const { conv, host, seen } = await pair();
    start(host, conv);
    stop(host, conv);
    start(host, conv); // held
    stop(host, conv); // cancels it: nothing more to say
    await sleep(WINDOW_MS + 300);
    expect(flags(seen)).toEqual([true, false]);

    const { conv: conv2, host: host2, seen: seen2 } = await pair();
    start(host2, conv2);
    stop(host2, conv2);
    start(host2, conv2); // held
    await sleep(100);
    host2.disconnect();
    await sleep(WINDOW_MS + 200);
    expect(flags(seen2)).toEqual([true, false]);
  });

  it('per user and conversation: other conversations and the other participant are not held back; two tabs of one user share the window', async () => {
    const { conv, host, guest, seen } = await pair();
    const other = await makeConversation({ propertyId: 'prop-2' });
    const tab2 = await connect(HOST_ID);
    await join(host, other);
    await join(guest, other);
    await join(tab2, conv);
    const hostSees = collect(host);
    start(host, conv);
    start(host, other); // another conversation: its own window
    start(guest, conv); // the other participant: their own window
    start(tab2, conv); // same user, same conversation: inside the window, dropped
    await sleep(300);
    expect(seen.map((u) => [u.conversationId, u.isTyping])).toEqual([
      [conv, true],
      [other, true],
    ]);
    expect(hostSees.map((u) => [u.userId, u.isTyping])).toEqual([[GUEST_ID, true]]);
    stop(tab2, conv); // the stop from the second tab ends the user's typing there
    await waitUntil(() => seen.length === 3);
    expect(seen[2]).toMatchObject({ conversationId: conv, isTyping: false });
  });
});
