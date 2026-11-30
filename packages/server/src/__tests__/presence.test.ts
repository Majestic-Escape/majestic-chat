// Presence (online / last seen): opt-in visibility, online at once, offline
// after a grace with the moment the user left, reload never announced as
// leaving, participant-only watching (one watch per socket), privacy both
// ways, cost per transition. Real socket.io-client and a real server on a
// MongoMemoryReplSet; no Redis (single instance, local fetchSockets).
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { ErrorCode, SOCKET_EVENTS, getPresenceRoom } from '@majestic/chat-shared';
import { createSocketServer, TypedServer } from '../socket/server';
import { socketAuthMiddleware } from '../middleware/socketAuth';
import { registerMessageEvents, __rateLimitMap } from '../events/messageEvents';
import { registerTypingEvents } from '../events/typingEvents';
import { registerPresenceEvents } from '../events/presenceEvents';
import { ChatService } from '../services/ChatService';
import { PresenceService } from '../services/PresenceService';
import { PresenceRepository } from '../repositories/PresenceRepository';
import { conversationRoutes } from '../routes/conversationRoutes';
import { resetMessagingToggle } from '../lib/messagingToggle';
import { initPresence } from '../services/PresenceService';
import { startDb, stopDb, clearDb, makeConversation, HOST_ID, GUEST_ID, STRANGER_ID } from './helpers/db';

const GRACE = 300;
const REMOTE_DEADLINE = 250;
const HOST_B = 'ddddddddddddddddddddddd4';
type Update = { userId: string; visible: boolean; online: boolean; at: string };
type WatchAck = { success: boolean; userId?: string; visible?: boolean; online?: boolean; at?: string | null; code?: string };

let httpServer: HttpServer;
let io: TypedServer;
let url: string;
let presence: PresenceService;
const repo = new PresenceRepository();
const clients: ClientSocket[] = [];
const commands: { name: string; coll: string }[] = [];
const token = (userId: string) => jwt.sign({ userId, firstName: 'U' }, 'test-jwt-secret');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function connect(userId: string, auth: Record<string, unknown> = { active: true }): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const s = ioc(url, { auth: { token: token(userId), ...auth }, transports: ['websocket'], reconnection: false, forceNew: true });
    clients.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', (e) => reject(e));
  });
}
function watch(s: ClientSocket, conversationId: unknown): Promise<WatchAck | { timedOut: true }> {
  return new Promise((resolve) => {
    s.timeout(3000).emit(SOCKET_EVENTS.PRESENCE_WATCH as never, { conversationId } as never, (err: Error | null, res: WatchAck) =>
      resolve(err ? { timedOut: true } : res)
    );
  });
}
function updates(s: ClientSocket): Update[] {
  const arr: Update[] = [];
  s.on(SOCKET_EVENTS.PRESENCE_UPDATE as never, (u: Update) => {
    arr.push(u);
  });
  return arr;
}
async function waitUntil(fn: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await sleep(15);
  }
}
const inRoom = (s: ClientSocket, userId: string) => io.sockets.adapter.rooms.get(getPresenceRoom(userId))?.has(s.id as string) === true;
const stored = async (userId: string) => (await mongoose.connection.db!.collection('presences').findOne({ _id: userId } as never)) as { lastSeenAt?: Date; hidden?: boolean } | null;
const count = (name: string, coll = 'presences') => commands.filter((c) => c.name === name && c.coll === coll).length;
/** A message from each sender, straight into the collection (only its existence matters here). */
async function wrote(conversationId: string, ...senders: string[]): Promise<void> {
  for (const senderId of senders) {
    await mongoose.connection.db!.collection('messages').insertOne({ conversationId, senderId, content: { text: 'hi' }, type: 'text', clientMessageId: 'c-' + Math.random().toString(36).slice(2), readBy: [], createdAt: new Date() });
  }
}
/** A conversation both people have written in (presence is shown only to someone the other person wrote to). */
async function talk(opts: { hostId?: string; guestId?: string; propertyId?: string } = {}): Promise<string> {
  const id = await makeConversation(opts);
  await wrote(id, opts.hostId ?? HOST_ID, opts.guestId ?? GUEST_ID);
  return id;
}

beforeAll(async () => {
  await startDb({ monitorCommands: true });
  mongoose.connection.getClient().on('commandStarted', (e) => {
    const cmd = e.command as Record<string, unknown>;
    commands.push({ name: e.commandName, coll: String(cmd[e.commandName] ?? '') });
  });
  const app = express();
  app.use(express.json());
  app.use('/api/chat', conversationRoutes);
  httpServer = createServer(app);
  io = createSocketServer(httpServer);
  io.use(socketAuthMiddleware);
  const chatService = new ChatService();
  presence = initPresence(new PresenceService(io, chatService, { graceMs: GRACE, remoteDeadlineMs: REMOTE_DEADLINE }));
  registerMessageEvents(io, chatService);
  registerTypingEvents(io);
  registerPresenceEvents(io, presence);
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const c of clients) c.disconnect();
  io.close();
  await new Promise<void>((r) => httpServer.close(() => r()));
  await stopDb();
});
beforeEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  await sleep(GRACE + 150); // every leftover offline settles before the next test
  await clearDb();
  __rateLimitMap.clear();
  commands.length = 0;
});

describe('who counts as online', () => {
  test('opt-in: a socket that never says it is visible is never online', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    expect(await watch(guest, conv)).toMatchObject({ success: true, userId: HOST_ID, visible: true, online: false, at: null });
    await connect(HOST_ID, {}); // no `active`
    await connect(HOST_ID, { active: 'true' }); // not strictly true
    await sleep(GRACE + 200);
    expect(seen).toEqual([]);
    expect(await watch(guest, conv)).toMatchObject({ online: false, at: null });
  });

  test('online is announced at once to a watcher', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    const t0 = Date.now();
    await connect(HOST_ID);
    await waitUntil(() => seen.length === 1, 1000);
    expect(seen[0]).toMatchObject({ userId: HOST_ID, visible: true, online: true });
    expect(Math.abs(Date.parse(seen[0].at) - t0)).toBeLessThan(1000);
  });

  test('offline comes after the grace, stamped with the moment they left', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    expect(await watch(guest, conv)).toMatchObject({ visible: true, online: true });
    const left = Date.now();
    host.disconnect();
    await sleep(GRACE - 120);
    expect(seen).toEqual([]); // still "online" inside the grace
    await waitUntil(() => seen.length === 1, GRACE + 1000);
    expect(seen[0]).toMatchObject({ userId: HOST_ID, online: false });
    const at = Date.parse(seen[0].at);
    expect(Math.abs(at - left)).toBeLessThan(200); // when they left, not when the server noticed
    expect((await stored(HOST_ID))?.lastSeenAt?.getTime()).toBe(at);
  });

  test('a reload inside the grace is never announced as leaving', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    host.disconnect();
    await sleep(80);
    await connect(HOST_ID);
    await sleep(GRACE * 2 + 200);
    expect(seen.filter((u) => !u.online)).toEqual([]);
  });

  test('a hidden tab goes offline after the grace; visible again comes back online', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    const hiddenAt = Date.now();
    host.emit(SOCKET_EVENTS.PRESENCE_SET as never, { active: false } as never);
    await waitUntil(() => seen.length === 1, GRACE + 1000);
    expect(seen[0].online).toBe(false);
    expect(Math.abs(Date.parse(seen[0].at) - hiddenAt)).toBeLessThan(200);
    host.emit(SOCKET_EVENTS.PRESENCE_SET as never, { active: true } as never);
    await waitUntil(() => seen.length === 2, 1000);
    expect(seen[1].online).toBe(true);
  });

  test('one visible tab keeps the user online while another is hidden or closed', async () => {
    const conv = await talk();
    const tab1 = await connect(HOST_ID);
    const tab2 = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    tab1.emit(SOCKET_EVENTS.PRESENCE_SET as never, { active: false } as never);
    await sleep(GRACE + 200);
    expect(seen).toEqual([]);
    const left = Date.now();
    tab2.disconnect();
    await waitUntil(() => seen.length === 1, GRACE + 1000);
    expect(seen[0].online).toBe(false);
    expect(Math.abs(Date.parse(seen[0].at) - left)).toBeLessThan(200);
  });

  test('state for a user is dropped once they are offline', async () => {
    const host = await connect(HOST_ID);
    expect(presence.trackedCount()).toBe(1);
    host.disconnect();
    await sleep(GRACE + 200);
    expect(presence.trackedCount()).toBe(0);
  });

  test('a change during the cluster check aborts the offline (no stale "left")', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    // pretend there is a second instance whose answer is slow
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const svc = presence as unknown as { clusterSize: () => Promise<number> };
    const realSize = svc.clusterSize;
    const ioAsk = io as unknown as { serverSideEmitWithAck: (...a: unknown[]) => Promise<unknown[]> };
    const realAsk = ioAsk.serverSideEmitWithAck;
    svc.clusterSize = async () => 2;
    ioAsk.serverSideEmitWithAck = async () => {
      await gate;
      return [];
    };
    try {
      host.disconnect();
      await sleep(GRACE + 50); // the settle is now waiting for the other instance
      await connect(HOST_ID); // back before it finished
      release();
      await sleep(300);
      expect(seen.filter((u) => !u.online)).toEqual([]);
    } finally {
      svc.clusterSize = realSize;
      ioAsk.serverSideEmitWithAck = realAsk;
    }
  });
});

describe('watching', () => {
  test('a stranger learns nothing (same answer as an unknown conversation)', async () => {
    const conv = await talk();
    const stranger = await connect(STRANGER_ID);
    const foreign = await watch(stranger, conv);
    const unknown = await watch(stranger, 'eeeeeeeeeeeeeeeeeeeeeee5');
    expect(foreign).toMatchObject({ success: false, code: ErrorCode.USER_NOT_PARTICIPANT });
    expect(unknown).toEqual(foreign);
    expect(inRoom(stranger, HOST_ID) || inRoom(stranger, GUEST_ID)).toBe(false);
  });

  test('junk payloads answer VALIDATION_ERROR; a watch without an ack is ignored', async () => {
    const guest = await connect(GUEST_ID);
    for (const junk of [undefined, null, 42, 'x', { $ne: null }, '../../etc']) {
      expect(await watch(guest, junk)).toMatchObject({ success: false, code: ErrorCode.VALIDATION_ERROR });
    }
    const conv = await talk();
    guest.emit(SOCKET_EVENTS.PRESENCE_WATCH as never, { conversationId: conv } as never);
    await sleep(150);
    expect(inRoom(guest, HOST_ID)).toBe(false);
    expect(guest.connected).toBe(true);
  });

  test('snapshot: online since the earliest visible tab; offline with the stored last seen', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    const t0 = Date.now();
    const host = await connect(HOST_ID);
    await connect(HOST_ID);
    const on = (await watch(guest, conv)) as WatchAck;
    expect(on).toMatchObject({ visible: true, online: true });
    expect(Math.abs(Date.parse(on.at as string) - t0)).toBeLessThan(500);
    const left = Date.now();
    for (const c of clients.filter((c) => c !== guest)) c.disconnect();
    void host;
    await sleep(GRACE + 200);
    const off = (await watch(guest, conv)) as WatchAck;
    expect(off).toMatchObject({ visible: true, online: false });
    expect(Math.abs(Date.parse(off.at as string) - left)).toBeLessThan(300);
  });

  test('a hidden tab is still Online inside the grace, then last seen when it went hidden', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const hiddenAt = Date.now();
    host.emit(SOCKET_EVENTS.PRESENCE_SET as never, { active: false } as never);
    await sleep(50);
    const guest = await connect(GUEST_ID);
    expect(await watch(guest, conv)).toMatchObject({ visible: true, online: true }); // same as anyone already watching
    await sleep(GRACE + 200);
    const snap = (await watch(guest, conv)) as WatchAck;
    expect(snap).toMatchObject({ visible: true, online: false });
    expect(Math.abs(Date.parse(snap.at as string) - hiddenAt)).toBeLessThan(200);
  });

  test('switching threads: only the newly watched person is followed', async () => {
    const convA = await talk();
    const convB = await talk({ hostId: HOST_B, propertyId: 'prop-2' });
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, convA);
    expect(await watch(guest, convB)).toMatchObject({ userId: HOST_B });
    expect(inRoom(guest, HOST_ID)).toBe(false);
    expect(inRoom(guest, HOST_B)).toBe(true);
    await connect(HOST_ID);
    await connect(HOST_B);
    await waitUntil(() => seen.length >= 1, 1000);
    await sleep(100);
    expect(seen.map((u) => u.userId)).toEqual([HOST_B]);
  });

  test('back-to-back watches end on the last one (serialised)', async () => {
    const convA = await talk();
    const convB = await talk({ hostId: HOST_B, propertyId: 'prop-2' });
    const guest = await connect(GUEST_ID);
    const acks = await Promise.all([watch(guest, convA), watch(guest, convB), watch(guest, convA), watch(guest, convB)]);
    expect(acks.every((a) => (a as WatchAck).success)).toBe(true);
    expect(inRoom(guest, HOST_B)).toBe(true);
    expect(inRoom(guest, HOST_ID)).toBe(false);
  });

  test('unwatch leaves the room', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    await watch(guest, conv);
    expect(inRoom(guest, HOST_ID)).toBe(true);
    guest.emit(SOCKET_EVENTS.PRESENCE_UNWATCH as never);
    await waitUntil(() => !inRoom(guest, HOST_ID), 1000);
  });
});

describe('privacy', () => {
  test('a user who hides theirs shows nothing and announces nothing', async () => {
    const conv = await talk();
    await repo.setHidden(HOST_ID, true);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    expect(await watch(guest, conv)).toEqual({ success: true, userId: HOST_ID, visible: false });
    const host = await connect(HOST_ID);
    host.disconnect();
    await sleep(GRACE + 250);
    expect(seen).toEqual([]);
    expect((await stored(HOST_ID))?.lastSeenAt).toBeInstanceOf(Date); // kept, never sent
  });

  test("a user who hides theirs cannot see anyone's (WhatsApp rule)", async () => {
    const conv = await talk();
    await repo.setHidden(GUEST_ID, true);
    await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    expect(await watch(guest, conv)).toEqual({ success: true, userId: HOST_ID, visible: false });
    expect(inRoom(guest, HOST_ID)).toBe(false);
  });

  test('last seen never moves back in time', async () => {
    const later = new Date('2026-11-30T10:00:00.000Z');
    expect(await repo.markSeen(HOST_ID, later)).toEqual({ hidden: false });
    await repo.markSeen(HOST_ID, new Date('2026-11-29T10:00:00.000Z'));
    expect((await stored(HOST_ID))?.lastSeenAt?.toISOString()).toBe(later.toISOString());
  });
});

describe('privacy switch (REST)', () => {
  const rest = (method: string, tok: string | null, body?: unknown) =>
    fetch(`${url}/api/chat/presence/settings`, {
      method,
      headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const resets = (s: ClientSocket) => {
    const box = { n: 0 };
    s.on(SOCKET_EVENTS.PRESENCE_RESET as never, () => {
      box.n++;
    });
    return box;
  };

  test('reads as shared until switched off; never cached', async () => {
    const res = await rest('GET', token(GUEST_ID));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ success: true, data: { sharePresence: true } });
    expect((await rest('PUT', token(GUEST_ID), { sharePresence: false })).status).toBe(200);
    expect(await (await rest('GET', token(GUEST_ID))).json()).toEqual({ success: true, data: { sharePresence: false } });
    expect((await stored(GUEST_ID))?.hidden).toBe(true);
  });

  test('only a strict boolean body is accepted; no token is 401', async () => {
    for (const bad of [{}, { sharePresence: 'false' }, { sharePresence: 0 }, { sharePresence: true, userId: STRANGER_ID }, [true]]) {
      expect((await rest('PUT', token(GUEST_ID), bad)).status).toBe(400);
    }
    expect((await rest('GET', null)).status).toBe(401);
    expect((await rest('PUT', null, { sharePresence: false })).status).toBe(401);
    expect((await rest('PUT', 'garbage', { sharePresence: false })).status).toBe(401);
    expect(await stored(GUEST_ID)).toBeNull();
  });

  test('ten changes a minute per user, then 429', async () => {
    for (let i = 0; i < 10; i++) expect((await rest('PUT', token(GUEST_ID), { sharePresence: i % 2 === 0 })).status).toBe(200);
    expect((await rest('PUT', token(GUEST_ID), { sharePresence: true })).status).toBe(429);
  });

  test('hiding resets the hider and their watchers; the watcher then sees nothing', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const hostResets = resets(host);
    const guestResets = resets(guest);
    expect(await watch(guest, conv)).toMatchObject({ visible: true, online: true });
    expect((await rest('PUT', token(HOST_ID), { sharePresence: false })).status).toBe(200);
    await waitUntil(() => hostResets.n === 1 && guestResets.n === 1, 1000);
    expect(await watch(guest, conv)).toEqual({ success: true, userId: HOST_ID, visible: false });
  });

  test("hiding takes the hider out of the rooms they watch, even if their client ignores the reset", async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    await watch(guest, conv);
    expect(inRoom(guest, HOST_ID)).toBe(true);
    expect((await rest('PUT', token(GUEST_ID), { sharePresence: false })).status).toBe(200);
    await waitUntil(() => !inRoom(guest, HOST_ID), 1000);
  });

  test('switching back on reaches watchers who were told nothing', async () => {
    const conv = await talk();
    await repo.setHidden(HOST_ID, true);
    await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const guestResets = resets(guest);
    expect(await watch(guest, conv)).toMatchObject({ visible: false });
    expect((await rest('PUT', token(HOST_ID), { sharePresence: true })).status).toBe(200);
    await waitUntil(() => guestResets.n === 1, 1000);
    expect(await watch(guest, conv)).toMatchObject({ visible: true, online: true });
  });

  test('answers 503 like every chat route while an admin has messaging off', async () => {
    const settings = mongoose.connection.useDb(process.env.MAIN_DB_NAME || 'master-db', { useCache: true }).collection('settings');
    await settings.updateOne({ _id: 'messaging' } as never, { $set: { enabled: false } }, { upsert: true });
    resetMessagingToggle();
    try {
      const res = await rest('PUT', token(GUEST_ID), { sharePresence: false });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code?: string }).code).toBe(ErrorCode.MESSAGING_DISABLED);
      expect(await stored(GUEST_ID)).toBeNull();
    } finally {
      await settings.deleteOne({ _id: 'messaging' } as never);
      resetMessagingToggle();
    }
  });
});

describe('budgets and cost', () => {
  test('watch is limited to 30 a minute per user', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    const acks = [];
    for (let i = 0; i < 31; i++) acks.push(await watch(guest, conv));
    expect(acks.slice(0, 30).every((a) => (a as WatchAck).success)).toBe(true);
    expect(acks[30]).toMatchObject({ success: false, code: ErrorCode.RATE_LIMITED });
  });

  test('visibility flips past 60 a minute are dropped', async () => {
    const host = await connect(HOST_ID);
    for (let i = 0; i < 61; i++) host.emit(SOCKET_EVENTS.PRESENCE_SET as never, { active: i % 2 === 1 } as never);
    // 60 accepted flips end on active (the 60th is i=59 → true); the 61st (false) is dropped
    await sleep(GRACE + 250);
    const guestConv = await talk();
    const guest = await connect(GUEST_ID);
    expect(await watch(guest, guestConv)).toMatchObject({ online: true });
  });

  test('coming online costs one findAndModify; a watch costs one find', async () => {
    const conv = await talk();
    commands.length = 0;
    await connect(HOST_ID);
    await sleep(100);
    expect(count('findAndModify')).toBe(1);
    const guest = await connect(GUEST_ID);
    await sleep(100);
    commands.length = 0;
    await watch(guest, conv);
    expect(count('find')).toBe(1);
    expect(count('findAndModify')).toBe(0);
  });
});

// ---- review fixes (C1, I1, I2/I3/M2, M1, M3, M4) ----
const resetCount = (s: ClientSocket) => {
  const box = { n: 0 };
  s.on(SOCKET_EVENTS.PRESENCE_RESET as never, () => {
    box.n++;
  });
  return box;
};
const putShare = (userId: string, sharePresence: boolean) =>
  fetch(`${url}/api/chat/presence/settings`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token(userId)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sharePresence }),
  });
const repoOf = () => (presence as unknown as { repo: PresenceRepository }).repo;

describe('only someone the other person wrote to sees them (C1)', () => {
  test('a person who never wrote in the conversation is not shown, and nothing is followed', async () => {
    const conv = await makeConversation();
    await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    expect(await watch(guest, conv)).toEqual({ success: true, userId: HOST_ID, visible: false, pending: true });
    expect(inRoom(guest, HOST_ID)).toBe(false);
  });

  test("the watcher's own messages do not unlock the other person's status", async () => {
    const conv = await makeConversation();
    await wrote(conv, GUEST_ID);
    await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    expect(await watch(guest, conv)).toMatchObject({ visible: false, pending: true });
  });

  test('once the other person writes, watching shows them', async () => {
    const conv = await makeConversation();
    await wrote(conv, GUEST_ID);
    await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    await watch(guest, conv);
    await wrote(conv, HOST_ID);
    expect(await watch(guest, conv)).toMatchObject({ visible: true, online: true });
    expect(inRoom(guest, HOST_ID)).toBe(true);
  });
});

describe('the cluster is asked for presence fields only (I1)', () => {
  test('presence never calls fetchSockets (handshakes and tokens stay on their instance)', async () => {
    const operatorProto = Object.getPrototypeOf(io.to('x')) as { fetchSockets: () => Promise<unknown> };
    const spy = jest.spyOn(operatorProto, 'fetchSockets');
    try {
      const conv = await talk();
      const host = await connect(HOST_ID);
      const guest = await connect(GUEST_ID);
      await watch(guest, conv);
      host.disconnect();
      await sleep(GRACE + 200);
      expect((await putShare(GUEST_ID, false)).status).toBe(200);
      await sleep(100);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('another instance learns only whether, since when and until when', async () => {
    await connect(HOST_ID);
    const handler = io.listeners('presence:query' as never)[0] as (id: string, cb: (v: unknown) => void) => void;
    expect(typeof handler).toBe('function');
    const view = (await new Promise<unknown>((r) => handler(HOST_ID, r))) as Record<string, unknown>;
    expect(view).toMatchObject({ active: true });
    expect(Object.keys(view).every((k) => ['active', 'since', 'pending', 'leftAt', 'lastActiveAt'].includes(k))).toBe(true);
    const junk = await new Promise((r) => handler('../x' as string, r));
    expect(junk).toEqual({ active: false });
  });
});

describe('cost under reconnects and glances (I2, I3, M2)', () => {
  test('a reconnect loop inside the grace writes once', async () => {
    commands.length = 0;
    let s = await connect(HOST_ID);
    for (let i = 0; i < 15; i++) {
      s.disconnect();
      s = await connect(HOST_ID);
    }
    await sleep(150);
    expect(count('findAndModify')).toBe(1);
  });

  test('inside the grace a new watcher already sees Online, and coming back costs nothing', async () => {
    const conv = await talk();
    const t0 = Date.now();
    const host = await connect(HOST_ID);
    host.disconnect();
    await sleep(50);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    const snap = (await watch(guest, conv)) as WatchAck;
    expect(snap).toMatchObject({ visible: true, online: true });
    expect(Math.abs(Date.parse(snap.at as string) - t0)).toBeLessThan(500);
    await sleep(100);
    commands.length = 0;
    await connect(HOST_ID); // back inside the grace
    await sleep(GRACE + 200);
    expect(count('findAndModify')).toBe(0);
    expect(seen).toEqual([]);
  });

  test('online announcements are capped at 10 a minute per user', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    for (let i = 0; i < 11; i++) {
      const h = await connect(HOST_ID);
      h.disconnect();
      await sleep(GRACE + 150);
    }
    expect(seen.filter((u) => u.online).length).toBe(10);
  });
});

describe('races and failures (M1, M3, M4)', () => {
  test('hiding while a watch is reading the store leaves the hider in no room', async () => {
    const conv = await talk();
    const guest = await connect(GUEST_ID);
    const repo = repoOf();
    const realRead = repo.read.bind(repo);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    repo.read = async (ids: string[]) => {
      const r = await realRead(ids);
      await gate;
      return r;
    };
    try {
      const inflight = watch(guest, conv);
      await sleep(150); // the watch read "shared" and is held
      expect((await putShare(GUEST_ID, false)).status).toBe(200);
      await sleep(150);
      release();
      await inflight;
      await sleep(150);
      expect(inRoom(guest, HOST_ID)).toBe(false);
    } finally {
      repo.read = realRead;
    }
  });

  test('a store failure at the offline check is retried once', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    const repo = repoOf();
    const realMark = repo.markSeen.bind(repo);
    let failures = 1;
    repo.markSeen = async (id: string, at: Date) => (failures-- > 0 ? null : realMark(id, at));
    try {
      const left = Date.now();
      host.disconnect();
      await waitUntil(() => seen.some((u) => !u.online), GRACE * 3 + 1500);
      const off = seen.find((u) => !u.online)!;
      expect(Math.abs(Date.parse(off.at) - left)).toBeLessThan(200);
    } finally {
      repo.markSeen = realMark;
    }
  });

  test('saving the same setting again tells no one', async () => {
    const host = await connect(HOST_ID);
    const r = resetCount(host);
    expect((await putShare(HOST_ID, false)).status).toBe(200);
    await waitUntil(() => r.n === 1, 1000);
    expect((await putShare(HOST_ID, false)).status).toBe(200);
    await sleep(300);
    expect(r.n).toBe(1);
  });
});

describe('other instances that cannot answer (Redis outage, stuck instance)', () => {
  type Svc = { size: { n: number; until: number } | null };
  test('Redis down while another instance was known: the leave is still announced, decided locally', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    const adapter = io.of('/').adapter as unknown as { serverCount: () => Promise<number> };
    const realCount = adapter.serverCount;
    const ioAsk = io as unknown as { serverSideEmitWithAck: (...a: unknown[]) => Promise<unknown[]> };
    const realAsk = ioAsk.serverSideEmitWithAck;
    (presence as unknown as Svc).size = { n: 2, until: Date.now() + 60_000 }; // "two instances", cached
    adapter.serverCount = async () => {
      throw new Error('Connection is closed.');
    };
    ioAsk.serverSideEmitWithAck = () => new Promise(() => {}); // the adapter swallows the error and never calls back
    try {
      const left = Date.now();
      host.disconnect();
      await waitUntil(() => seen.some((u) => !u.online), GRACE + 1500);
      expect(Math.abs(Date.parse(seen.find((u) => !u.online)!.at) - left)).toBeLessThan(200);
    } finally {
      adapter.serverCount = realCount;
      ioAsk.serverSideEmitWithAck = realAsk;
      (presence as unknown as Svc).size = null;
    }
  });

  test('another instance that never answers: bounded, then decided locally', async () => {
    const conv = await talk();
    const host = await connect(HOST_ID);
    const guest = await connect(GUEST_ID);
    const seen = updates(guest);
    await watch(guest, conv);
    const adapter = io.of('/').adapter as unknown as { serverCount: () => Promise<number> };
    const realCount = adapter.serverCount;
    const ioAsk = io as unknown as { serverSideEmitWithAck: (...a: unknown[]) => Promise<unknown[]> };
    const realAsk = ioAsk.serverSideEmitWithAck;
    adapter.serverCount = async () => 2;
    (presence as unknown as Svc).size = null;
    ioAsk.serverSideEmitWithAck = () => new Promise(() => {});
    try {
      const snap = (await watch(guest, conv)) as WatchAck; // a watch is bounded too
      expect(snap).toMatchObject({ visible: true, online: true });
      host.disconnect();
      // grace + deadline, one retry (grace + deadline), then the local decision
      await waitUntil(() => seen.some((u) => !u.online), 2 * (GRACE + REMOTE_DEADLINE) + 1500);
    } finally {
      adapter.serverCount = realCount;
      ioAsk.serverSideEmitWithAck = realAsk;
      (presence as unknown as Svc).size = null;
    }
  });
});
