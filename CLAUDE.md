# CLAUDE.md — `majestic-chat`

Guidance for Claude Code when working in this repository.

## What this repo is

Real-time chat backend (and a thin client SDK) powering the in-app messaging between guests and hosts on the Majestic Escape platform. It is consumed by:

- `user.website` (Next.js app at `majesticescape.in`; dev and staging at `majestic-escape-dev.duckdns.org` and `majestic-escape-staging.duckdns.org`): guest `/messages` and host `/host/inbox` pages
- `majestic-escape-rag-ai-chat-widget` — uses the same socket infrastructure for the AI support `/support` namespace

This is not a standalone product — every change here ripples into the consumers above.

## Layout

Yarn-style npm workspaces monorepo. Three packages:

```
packages/
  server/     → Socket.IO + Express server (this is what runs in prod)
  client/     → React hooks + socket manager consumed by user.website
  shared/     → Types, Zod schemas, constants, moderation rules — imported by both
```

### `packages/server/src/` — the deployed server

| Path | Role |
|---|---|
| `index.ts` | Boots Express, Mongo, Socket.IO, registers events |
| `lib/database.ts` | Mongoose connect (reads `MONGODB_URI`) |
| `lib/liveNames.ts` | `withLiveFirstNames` — participant first names read live from server.me's `users` (main DB, same pool) |
| `lib/logger.ts` | Pino logger |
| `socket/server.ts` | `createSocketServer` — Socket.IO setup, CORS, ping/pong, connection-state-recovery, optional Redis adapter |
| `middleware/socketAuth.ts` | JWT verification on socket handshake (must accept tokens from `server.me`) |
| `events/messageEvents.ts` | `send_message`, `mark_read`, `join_conversation` etc. |
| `events/typingEvents.ts` | `typing_start` / `typing_stop` broadcast |
| `events/presenceEvents.ts` | `presence:set` / `presence:watch` / `presence:unwatch` (online / last seen) |
| `services/PresenceService.ts` | Who is online, the offline grace, watching, privacy resets (see "Presence") |
| `repositories/PresenceRepository.ts` | `presences` collection: `lastSeenAt` (`$max`) + the `hidden` switch |
| `services/ChatService.ts` | Conversation + message CRUD, used by routes and events |
| `services/ModerationService.ts` | Content filtering hooks |
| `services/UnreadCountService.ts` | Aggregates unread counts per role (host/guest) |
| `routes/conversationRoutes.ts` | REST: `/api/chat/conversations`, `/api/chat/unread-count`, etc. |
| `repositories/` | Mongoose model wrappers |

### `packages/shared/src/` — shared with consumers

Zod schemas, TS types, error classes, and CHAT_CONFIG constants live here. **Never duplicate types in server or client** — add them here and re-export.

## Running locally

From repo root:

```bash
npm install                # installs all workspaces
npm run dev:server         # starts the chat server only
```

The server's `dev` script reads `dotenv_config_path=../../.env`, i.e. **the chat repo's root `.env`** (not `packages/server/.env`).

Default port: `3002` (overridable via `PORT`).

## Environment variables

Required:
- `JWT_SECRET` — must equal `server.me`'s secret so user tokens validate.
- `MONGODB_URI` — Atlas connection string. **Cluster + DB-name encode the env**:
  - Prod   (Oracle, `majesticescape.in`):      `…@majesticescapewebsite.nvgz1dl.mongodb.net/majestic-chat?…`
  - Dev, staging (`chat.majestic-escape-dev.duckdns.org`, `chat.majestic-escape-staging.duckdns.org`): DB `majestic-chat`, each on its own Atlas cluster
  - Local                                    : `…@majestic-escape.nk49u.mongodb.net/majestic-chat-localdev?…`
  - **Prod was migrated from `nk49u` → `nvgz1dl` on 2026-05-22** to put prod chat on the real prod cluster (same one as server.me prod), giving cluster-level isolation from dev/local — not just DB-name separation. Before the move, `nk49u/majestic-chat` had accumulated months of dev-era test conversations (pre-`-dev`/`-localdev` split) that surfaced on prod `/messages`; those were purged and the 6 real-property conversations were copied across as part of the migration.

Optional:
- `REDIS_URL` — enables horizontal scaling via Redis adapter; safe to omit locally
- `CORS_ORIGIN` — comma-separated allow-list. Defaults to `localhost:{3000,3001,3002}` if unset.
- `MAIN_API_URL` — `server.me` base URL for property/user validation **and session freshness**: every socket handshake and REST call asks `POST {MAIN_API_URL}/auth/check-token` once per token (`lib/session.ts`, verdict cached in memory + Redis for 5 min; 401/403/404 = rejected, network/5xx = fail-open for 30 s) and connected sockets are re-checked every 15 min (`socket/server.ts`). Without it, tokens are only signature-checked (logout-all / bans / deleted users are not enforced).
- `PORT` — defaults to `3001` in code, `3002` in deployed `.env`
- `LOG_LEVEL` — `debug` | `info` | `warn` | `error`
- `MAIN_DB_NAME` — server.me's database on the **same cluster** as `MONGODB_URI` (default `master-db`), read for live participant first names (`lib/liveNames.ts`, see "Participant names" below). The chat DB user needs `read` on it; without it the stored snapshots are served (degraded mode, one warning per 5 min).
- `TYPING_THROTTLE_MS`: typing-indicator window per user + conversation (default `3000`; `0` = no window, a stop still needs a start before it; read at startup): at most one `typing:start` and one `typing:stop` go out per window (`events/typingEvents.ts`, see "Typing" under Message send semantics).

## Data isolation — critical

Production lives on a **different Atlas cluster** from dev/local:

- **Prod chat**: `nvgz1dl` cluster (`majesticescapewebsite.nvgz1dl.mongodb.net`), DB `majestic-chat`. Same cluster as `server.me` prod (`master-db` lives there too — separate DB). Credentials: `majesticescapein_db_user`.
- **Dev and staging chat** (`chat.majestic-escape-dev.duckdns.org`, `chat.majestic-escape-staging.duckdns.org`): each on its own free Atlas cluster (projects "Majestic Escape Development" and "Majestic Escape Staging"), DB `majestic-chat`. Neither shares a cluster with live.
- **Local chat**: `nk49u` cluster (`majestic-escape.nk49u.mongodb.net`), DB `majestic-chat-localdev`. Same cluster as `server.me` preview (`master-db` lives there too, as a separate DB). Credentials: `admin`.

Different clusters mean different credentials AND different hostnames, so a DB-name typo can no longer cross prod and dev. Inside `nk49u` only local chat is in use (and the historical un-suffixed `majestic-chat` DB still exists there as a fallback backup of the pre-migration prod data; do not write to it). Do not "fix" a misbehaving local server by pasting in the prod URI: you'll write to real customer threads.

If you see suspicious "production-looking" data in dev (or vice-versa), check **which cluster** the URI points at first, then the DB segment.

Pre-migration history: before 2026-05-22, prod chat lived on `nk49u/majestic-chat` (shared cluster with dev/local). Months of pre-split dev test conversations had accumulated in that DB and were surfacing on prod `/messages` — that's why the move happened.

## Auth model

Tokens are minted by `server.me` (HS256 with `JWT_SECRET`). This server only **verifies** them — sockets in `middleware/socketAuth.ts`, REST via the inline `verifyToken` in `routes/conversationRoutes.ts` — it never issues them. Never add a login endpoint here.

The verified payload's `userId` becomes the actor for all downstream chat operations (`decodeToken` also requires it to be a 24-hex ObjectId). Trust nothing from `socket.handshake.query` beyond the token. A token that `server.me` reports as invalidated (`tokenVersion` rotated, ban, deleted user) is rejected with `Token invalidated` on connect / 401 on REST, and a live socket is disconnected at the next 15-minute re-check.

## Common tasks

### Message send semantics (read before touching `sendMessage`)

- **Idempotent on `(conversationId, clientMessageId)`** — unique index. A retry of a logical send **reuses the same `clientMessageId`**; the server answers `created: false`, touches no DB state, and still re-broadcasts `message:new` (delivery is *at-least-once*; every client de-duplicates by message id / `clientMessageId`).
- **The insert and the conversation update (`lastMessage`, per-recipient unread `$inc`) run in one Mongo transaction** (`MessageRepository.createWithConversationUpdate`) — both or neither, so a crash between commit and broadcast is healed by the client's same-id retry. Needs a replica set (every Atlas tier; tests use `MongoMemoryReplSet`).
- **Acks carry an error `code`** (`MessageResponse.code`). Clients treat only deterministic codes (`VALIDATION_ERROR`, `MESSAGE_NOT_FOUND`, `USER_NOT_PARTICIPANT`, `MODERATION_BLOCKED`, `RATE_LIMITED`, …) as "nothing was stored"; anything else (`INTERNAL_ERROR`, timeout, disconnect) is ambiguous and must be retried with the same id.
- **Reply / quote**: a client may send `replyTo: { messageId }` only. The server resolves it with `MessageRepository.findReplyTarget(conversationId, id)` (same conversation, not deleted — one `MESSAGE_NOT_FOUND` for unknown/foreign/deleted) and stores a `ReplyRef` snapshot `{ messageId, senderId, text (≤ REPLY_SNIPPET_MAX), type }` built by `buildReplyRef` in shared. Never trust quoted text from a client; never nest `replyTo`.
- **Text cap**: `CHAT_CONFIG.MAX_MESSAGE_LENGTH` (4000) is enforced by the Zod schema on every send.
- Redis is an **optional** cache (`lib/cache.ts`): reads degrade to Mongo when it is unavailable; never let a Redis failure fail a send. The helpers (`cacheGet/cacheMget/cacheSetEx/cacheDel`) swallow every error, open a 10 s breaker after a failure (no Redis command at all while it is open), and remember keys whose write/invalidation was skipped so they are `DEL`'d the first time Redis answers again — an outage never leaves a stale conversation / unread entry behind. Use them; never call `getRedisClient()` from a service.
- **Unread totals** (`UnreadCountService.recalculateUnread`) are serialised per user+role — two concurrent sends to the same recipient cannot write an older aggregate last.
- **Attachments are rejected** (`content.attachments` must be empty) until an upload path exists; legacy rows with attachments still render/quote.
- **Every socket payload is validated with `safeParse` before any field is read** (ObjectId-shaped ids, `clientMessageId` ≤ 128 chars, `message:read` ≤ 200 ids). Malformed input answers `VALIDATION_ERROR` (ack for `message:send`, `error` event for the rest) and never throws. Catch blocks must not touch the raw payload.
- **Rate limits are per process** (in-memory): 60 `message:send`/min/user, 300 light events (join/leave/typing/read)/min/user, 20 conversation creations/min/user. With N running copies the effective limit is N×. Production runs one live copy (me-b's standby starts only if me-a fails), so that is fine; move the counters to Redis before scaling out.
- **Existence oracle**: unknown and foreign conversations answer the same `USER_NOT_PARTICIPANT` / 403 on join, send and REST; `message:read` silently ignores ids outside the conversation.
- **Join / leave are serialised per socket** (`serial()` in `messageEvents.ts`) so room membership follows emission order; `typing:*` is only broadcast for rooms the socket has actually joined and never echoes to the typist's own sockets.
- **Typing is throttled per user + conversation** (per process, `TYPING_THROTTLE_MS`, 3 s): every forwarded update is a Redis PUBLISH even with one instance, and the light budget alone let one client publish 300 a minute (~430k Upstash commands a day; the free tier is 500K a month). A `typing:start` inside the window is dropped (one after it goes out again: still typing); a `typing:stop` goes out only for a start that went out and was not stopped; a start right after a stop is **held to the end of the window**, not dropped (the site sends one start per burst, so a quick second message would otherwise show no "Typing…"), and a stop first cancels it. Extras are dropped silently, no error. Worst case 2 publishes per 3 s per user + conversation (`typing.throttle.test.ts`, `redis-cost.test.ts`).
- **History pagination** is cursor-based on `(createdAt, _id)` (index `{ conversationId, createdAt: -1, _id: -1 }`); the cursor must belong to the conversation; `limit` is clamped to `MAX_PAGE_SIZE` and invalid `limit`/`cursor` answer 400.
- **`unread:update` carries `conversationId`** (additive) so a client can notice a conversation it has never listed and refresh.
- **Read receipts** (`ChatService.markAsRead`): the reader's per-conversation counter is never reset to 0. It moves by what the receipt newly marked read and converges to the readBy truth (`MessageRepository.countUnreadFor`): raised when below it, and compared-and-set down to it when above (the CAS matches only if nothing moved the counter since it was read, so a message that lands during the receipt is never lost — `ConversationRepository.applyReadToUnreadCount`). The update runs with `timestamps: false` — a read must not bump `updatedAt`, which orders conversation lists. Only a changed counter invalidates the caches and recounts the role total; a repeated receipt costs the cached total plus the two broadcasts.
- **Opening the inbox fast (REST).** Browsers cache the CORS preflight for `PREFLIGHT_MAX_AGE_S` (`lib/corsOptions.ts`, 2 h; it only depends on the origin allow-list) — without it every call paid an extra round trip. JSON bodies ≥ 1 KB are gzipped for clients that accept it (`lib/gzipJson.ts`, mounted on the chat router; zlib, no dependency; Socket.IO is untouched). `verifyWithMainApi` is single-flight per token (the list, the unread count and the socket handshake arrive together and used to call server.me three times). Cache writes on read paths (`conv:`, `convlist:*`) are fire-and-forget (`void cacheSetEx`) — the helper swallows and heals failures, so they need not delay the response. The site keeps its own copy of the list, listing summaries and the newest 40 messages of recently opened threads on the device (user.website `lib/conversationsCache.js`, `lib/chat/threadCache.js`) and revalidates on mount, so the REST shapes here are part of that contract.
- **`moderation` on the wire never carries `originalContent`** (`publicModeration` in `MessageRepository.transformDocument`): for flagged and legacy rows it held the text as typed, before masking, and went out with history and `message:new`. No client reads the block; it is kept minus that field for compatibility.
- **Logging** (`lib/logger.ts` `logFailure`): a `ChatError` with a 4xx status is expected client behaviour (or a probe) and logs at `warn` with `code`/`statusCode`/`reason`; everything else is a real fault and logs at `error` with the Error under `err`. Do not log expected rejections at `error` — that is what pages people.
- **Shutdown** (`lib/shutdown.ts`): SIGTERM/SIGINT close every socket first (clients reconnect to the replacement instance), then Redis and Mongo, with an 8 s hard deadline — do not add work after `io.close()` that can hang.

### Contact lock-down invariants (read before touching moderation, participants or history reads)

The product rule: a guest and a host must never be able to exchange phone numbers, emails, handles, links, payment ids or an exact address through chat, and neither party ever sees the other's last name. Everything below exists to keep that true across two instances, retries and legacy data.

- **One detector, one corpus.** `packages/shared/src/moderation/patterns.ts` is the only contact detector (normaliser → PHONE / INTL_PHONE / SPLIT_PHONE / EMAIL / OBFUSCATED_EMAIL / EMAIL_PROVIDER / UPI / URL / SOCIAL / OFF_PLATFORM / ADDRESS block, CONTACT_INTENT flag-only). Its contract is the golden corpus `packages/shared/src/moderation/__fixtures__/contact-vectors.json`; `moderation.corpus.test.ts` pins the file's sha256, `server.me` carries a byte-identical copy plus a generated CommonJS mirror (`utils/contactModeration.js`, emitted by `packages/shared/scripts/emit-contact-moderation-cjs.js`), and the release harness (`tests/pw-final/corpus-parity.mjs`) fails when the two files differ. To change a rule: edit `patterns.ts`, regenerate the corpus, re-pin **both** repos, re-emit the mirror. Never special-case a vector in one repo.
- **The normaliser is judged by what the reader sees.** `normalizeForModeration` folds per code point (NFKC, Unicode digits, look-alikes, number words, joiners) and keeps an `original`↔`normalised` offset map **per UTF-16 code unit** — an emoji is one piece but two units, and mapping per piece shifted every later offset so a hit that ended the text was dropped (`😀 my number 9876543210` went through; audit 2026-09-20). Pictographs (`\p{So}`) fold to a separator, format controls (`\p{Cf}`: bidi controls, tags, ZW*) are stripped, and each right-to-left-override segment (U+202E … U+202C) is judged reversed, because that is the order the recipient reads. When adding a normalisation step, add the vector that fails without it (mutants C15–C18 in the closure report).
- **A blocked candidate is never stored and never becomes context.** `ChatService.sendMessage` runs *lock → idempotency check → context read → detect → persist* inside one per-`(conversation, sender)` critical section (`lib/moderationLock.ts`). The context is Mongo, not Redis: `MessageRepository.moderationContext` — the sender's newest messages up to 1500 normalised characters (hard cap 400 rows, 7 days) **plus** every older row flagged `moderation.fragment` (anything that can be a piece of an identifier: a digit, an @, a TLD-like token, a provider / social / payment word, a joiner, a handle-like token; ≤ 200 rows / 3000 chars), so filler messages cannot flush a half-typed number out of the window. Only persisted logical messages count, exactly once per `clientMessageId`. The detector judges the candidate against that context in three variants (parts separated, everything glued, the candidate's own boundaries glued) and scans digit fragments in either order ("rest 56789" sent before "part 91234"). Do not add a Redis window, a per-process cache or a "fast path" that skips the section — that is exactly how `98765` + `43210` sent from two sockets on two instances gets through. Index `(conversationId, senderId, createdAt, _id)` serves the two context queries.
- **The lock**: Redis `SET NX PX` with a random token, compare-and-delete release and owner-checked renewal (Lua, `RELEASE_SCRIPT` / `RENEW_SCRIPT`); Mongo `moderationlocks` (TTL index, insert / compare-delete) when Redis is unavailable; in-process FIFO queue in front of both, and memory-only when `REDIS_URL` is unset. Contention past the bounded backoff answers the definitive, retryable `MODERATION_BUSY` (429) — a message is never accepted outside the section. A Redis outage therefore never weakens the protection; it just costs two extra Mongo ops per send. Measured cost (`tests/pw-final/chat-cost.mjs`): a plain send went from 8 to 10 Redis commands (acquire + compare-and-delete release, whose return value doubles as the fencing check) and from 2 to 3 Mongo finds (the context query); an idempotent retry from 5 to 7 Redis commands. Since 2026-12-05 a send costs **7** (GET `conv:`, lock SET + EVAL, **one** DEL for the conversation and both participants' lists, SETEX of the recipient's total, PUBLISH `message:new` + `unread:update`): the recomputed total goes into the push without a second GET, and the send path no longer fills `conv:` on a miss only to drop it after the commit. The read receipt that follows costs 4 (one DEL, SETEX, two PUBLISH). Pinned on the wire by `redis-cost.test.ts` (fake Redis, production wiring): update its budgets on purpose when a hot path changes.
- **Legacy rows are untrusted.** Every message written by this code carries `moderation.version: 2` (`MODERATION_VERSION`); rows without it were moderated by the old single-message detector. `MessageRepository` masks them on every read, *history-aware*: a page containing legacy rows also loads up to `LEGACY_CONTEXT_ROWS` adjacent legacy rows per sender on both sides, masks across the whole sequence with `maskContactInfoParts`, and returns exactly the requested page. `lastMessage` previews and `replyTo` snippets of legacy rows are masked conservatively (any fragment-bearing token ⇒ `•••`). Do not add a read path (REST, socket, cache, aggregation) that returns `content.text` without going through these helpers.
- **Participant names are server-resolved and first-name only.** `POST /conversations` ignores every client-supplied name; the host's first name comes from the property (cached under `prophost2:<propertyId>` as an object; the legacy `prophost:<propertyId>` key keeps the **bare host id** because the pre-lock-down server parses it as a string — never write an object there), the guest's from `GET {MAIN_API_URL}/guests/info/:id` with the caller's token, each accepted only if `isAcceptableName` passes. `lastName` is never written, and `ConversationRepository.toPublicParticipant` drops it from Mongo reads *and* cache reads (a pre-deploy `conv:` / `convlist:` entry can still hold one). Do not serialise a participant with any field beyond `userId, role, joinedAt, firstName`.
- **Participant first names are resolved live on read** (`lib/liveNames.ts` `withLiveFirstNames`). The stored `firstName` is a snapshot from thread creation, so a rename in server.me (admin edit of `users.firstName`) never reached hosts or the app. The name-carrying REST paths now read `users.firstName` from the main DB (`MAIN_DB_NAME`, default `master-db`, same cluster) via `mongoose.connection.useDb(…, { useCache: true })` — the default pool, no new sockets — with **one** `find({ _id: { $in } }, { projection: { firstName: 1 }, maxTimeMS: 2000 })` over the distinct participant ids (only 24-hex ids; 2.5 s hard deadline). Where: `findByUserId` / `findByUserIdAndRole` on a **cache miss only**, before the list is cached (so a rename shows within `CONVLIST_TTL`, 120 s, and a cache hit costs nothing); `GET /conversations/:id` after `getConversation`; `POST /conversations` on both branches (after `toPublicConversation` — the create branch used to return raw `toJSON()` with participant `_id`/`id`). A live name is cleaned (trim, whitespace collapsed, control/format characters stripped, capped at 60) and used only if `isAcceptableName` passes; otherwise the stored snapshot if **it** passes; otherwise `firstName` is omitted (clients show "Guest"/"Host"). Any error (unreachable, timeout, a prod DB user without read on `master-db` → "not authorized") serves the policy-filtered snapshots with HTTP 200 and logs `Live participant names unavailable` at `warn` at most once per 5 min with the error name/code only. **Cost: +1 find per list cache miss, per detail call and per POST — never on a hot path.** `findById` / `ChatService.getConversation` (the permission check behind send, history, read and socket join) must NOT call it, and the `conv:` cache keeps the snapshot; no socket event carries names. Guarded by `live-names.test.ts` (MC-NAME-01…04, MC-PRIV-01, command-monitored cost checks).
- **The rejection is explained, not silent.** `ChatError.moderationBlocked` carries the user-facing reason (`MODERATION_BLOCKED_MESSAGE`); the site toasts it and keeps the composer text. `MODERATION_BUSY` / `MODERATION_UNAVAILABLE` are retryable with the same `clientMessageId`.
- **Tests that guard all of this**: `moderation.corpus.test.ts` (corpus + pin), `moderation.window.test.ts` (split identifiers, 7-day window, two-socket race, in-process queue, Mongo fallback, `MODERATION_BUSY`, legacy masking across pages, participants/cache), `messaging.audit.test.ts` (forged names ignored), `reply.audit.test.ts` (no URL in hostile quoted text), and S16 of `tests/pw-final/chat-cluster.mjs` on the real two-instance stack (corpus over the socket, cross-instance splits, 25-round race, Redis outage, pre-deploy cache entry, Redis cost per send). Keep them green; extend the corpus rather than a single test when a new tactic is found.

### Admin "Messaging" switch (read before adding a route, a socket event or a read path)

An admin can switch guest↔host messaging off (admin.site → Settings → "Guest ↔ Host Messaging"; written by the widget service, `majestic-escape-rag-ai-chat-widget/src/lib/featureToggles.ts`). While it is off **nothing in this service answers** — the point is that a hidden button is a courtesy and these gates are the control.

- **Where the flag lives**: `settings` collection, document `_id: "messaging"`, field `enabled: boolean`, in the shared app database (`MAIN_DB_NAME`, default `master-db`, same cluster — the same `useDb` path as `liveNames`; the chat DB user needs `read` on it). It lives outside this service on purpose: it must stay readable (and flippable) while this service is the thing that is down. `lib/messagingToggle.ts` reads it: 10 s cache, single-flight, 2.5 s deadline, `maxTimeMS` 2 s — **one `findOne` by `_id` per 10 s per instance on the REST path, one per 5 s per instance while any socket is connected (the sweep forces a refresh), none on an idle instance**. The first read of a process logs `Messaging switch read` with the database name and what it found — if an admin's flips ever seem ignored, compare that `db` with the widget service's `MONGODB_URI` database (a mismatch reads "absent" forever and leaves messaging ON).
- **Fail-open**: document absent, malformed (`enabled` not a boolean) or unreadable never turns messaging off. A failed read keeps the last value seen (an admin's OFF survives a database blip) and otherwise leaves it ON. Do not "fix" this to fail closed: hiding every inbox on a Mongo blip is the outage the switch exists to prevent (the AI switch in the widget service is the fail-closed one because it guards a bill).
- **Three gates, all in `middleware/messagingGate.ts`, all BEFORE authentication** (a probe learns nothing about tokens, conversations or users, and costs no `check-token` call): `messagingGate` = first thing on the `/api/chat` router (503 `{ success:false, code:"MESSAGING_DISABLED", message }`, `Cache-Control: no-store`; `/health` stays up); `messagingSocketGate` = first `io.use` (handshake refused, `connect_error.data.code`, which the client does not retry); `messagingPacketGate` = `socket.use` on every connected socket (synchronous read of the last value seen — no await per packet, so packet order is kept — then ack `{ success:false, code:"MESSAGING_DISABLED" }`, emit `messaging:disabled`, disconnect). A 5 s sweep in `socket/server.ts` (skipped when no socket is connected) refreshes the value and drops every local socket with `messaging:disabled`.
- **A new REST route or socket event is covered automatically** as long as it is mounted on the existing router / `io`. A NEW router, a second `io`, or a route mounted on `app` directly is NOT — add the gate. `messaging-switch.test.ts` asserts the order of the three gates in the source.
- **Propagation**: ≤ ~5 s while any socket is connected (the sweep refreshes the shared cache), ≤ ~10 s on an otherwise idle instance; switching back ON lands within ~3 s (while OFF the cache is 3 s, one tiny read per 3 s per instance at most).
- Guarded by `messaging-switch.test.ts` (REST × token/garbage/none, handshake, live socket, idle sweep, fail-open, single-flight, wiring) and `tests/pw-final` evidence `messaging-switch/`.

### Presence: online / last seen (read before touching connections, rooms or `user:<id>`)

WhatsApp's header line: the other participant is "Online", or "Last seen today at 4:32 pm", and each user can hide theirs (then they see no one's).

- **Online = a visible page, opt-in.** A socket counts only with a strict `handshake.auth.active === true`, then `presence:set { active }` on every visibility change (the site sends both from `lib/socket.js`). A client that never says so (old site bundles, the mobile app) is never shown online. A visible but idle tab still counts (no idle detection).
- **Who may see whom.** Only someone the person **wrote to**: `presence:watch` answers `{ visible:false, pending:true }` until the watched user has a message in that conversation (the last message is a free check, else one indexed `exists` on `(conversationId, senderId, …)`). Anyone can open an empty conversation with any host, so a bare conversation must never be enough. The site re-asks when that person's first message arrives.
- **Transitions** (`services/PresenceService.ts`), per user and per instance, on "has an active socket here": false→true announces online and stores it as seen now (at most `PRESENCE_ANNOUNCE_PER_MINUTE` = 10 a minute per user: a reconnect loop cannot become a write stream). true→false starts a countdown of `PRESENCE_OFFLINE_GRACE_MS` (10 s); **coming back during it announces and writes nothing**, and snapshots count a running countdown as online, so a reload or a glance at another tab costs nothing and nobody sees "Last seen" flash. When the countdown ends the other instances are asked; if none has the user active or counting down, store and announce "last seen <the moment they left>". A change in between bumps a generation and the pending check is dropped; a failed check or store write is retried once. State is dropped once a user is offline.
- **Between instances: presence fields only.** `presence:query` (server-side event with ack, answered with a `PresenceView`: `active`, `since`, `pending`, `leftAt`, `lastActiveAt`) and `presence:drop` (a hider's watches). **Never `fetchSockets` here**: its replies carry every socket's handshake, bearer token included, through Redis. The instance count (`adapter.serverCount()`, one `PUBSUB NUMSUB`) is cached 30 s; **alone (production today) nothing goes through Redis**, and an announcement with no listener on this instance is not sent at all. Limit: for up to 30 s after a second instance appears, this one still acts alone (a watcher on the new one can miss one transition until it watches again). Before asking, the count is read fresh: it fails fast while Redis is down (then this instance decides alone), because the adapter's `serverSideEmitWithAck` swallows that error and never answers; the question itself has a 6 s deadline (above the adapter's 5 s), a miss is retried once, then the instance decides alone.
- **Store**: `presences` in this service's DB, `{ _id: userId, lastSeenAt, hidden }`. `lastSeenAt` only moves forward (`$max`). Every call is bounded (maxTimeMS 2 s, 2.5 s deadline) and never throws (`null`/`false`, one warn per 5 min). **The write that stamps a transition returns `hidden`; a hidden user or an unreadable store is never announced** (privacy first). Hidden users' last seen is still kept, never sent.
- **Watching** (`presence:watch { conversationId }`, ack): the participant check is `chatService.getConversation` (same no-oracle answer as join); the watched user is the other participant, derived on the server (a client never names a user). One watch per socket, serialised; a new watch replaces the old. The socket **joins the room before the switches are read**, so a flip landing in between reaches it. WhatsApp's rule: a watcher who hides theirs gets `{ visible:false }` and is in no room; a hidden target answers `{ visible:false }` but the watcher stays in `presence:<target>` so switching back on reaches them. Otherwise the ack is `{ visible:true, online, at }` (online since the earliest visible tab or countdown; else the latest of stored last seen, a connected hidden tab's `lastActiveAt`, or a countdown's `leftAt`).
- **Wire**: `presence:update { userId, visible:true, online, at(ISO) }` only to `presence:<userId>`; `presence:reset` to `user:<id>` and `presence:<id>` when `<id>` really changes the switch (a repeated save tells no one: it would also say "active now"). Clients apply a report only if its `at` is not older than what they show, only the latest watch answer counts, and updates after a `visible:false` answer wait for a visible one.
- **Privacy switch (REST)**: `GET /api/chat/presence/settings` → `{ sharePresence }`; `PUT { sharePresence: boolean }` (strict body, 10/min/user, `Cache-Control: no-store`). On the same router, so the admin Messaging gate and `verifyToken` apply. Hiding also takes the hider's sockets out of the rooms they watch on every instance, so a client that ignores the reset gets nothing more.
- **Budgets** (per user, per process): 30 watches/min, 60 `presence:set`/min, 10 online announcements/min, plus the shared light budget for `presence:unwatch`.
- **Cost, one instance** (production; measured by `presence.test.ts` command monitoring and `tests/pw-final/presence/cluster.mjs`): coming online = 1 `findAndModify`; going offline (after 10 s away) = 1 `findAndModify`; a watch = 1 `find` on `presences` (+ the existing `conv:` read, + 1 `exists` on messages unless the last message is theirs); a privacy change = 1 `findAndModify`. Redis: at most one `PUBSUB NUMSUB` per 30 s while presence is busy, nothing else. With several instances each transition adds 1 PUBLISH and each check a request PUBLISH plus one reply per other instance. A deploy (every socket reconnects) costs one online write per connected user.
- **Known limits**: a deploy or crash drops running countdowns (timers die with the process); users who leave during that window keep the last seen of when they came online. A phone that loses the network without hiding the page stays online until Socket.IO's ping timeout (up to ~85 s).
- Guarded by `presence.test.ts` (opt-in, grace, reload, hidden tab, multi-tab, generation race, oracle parity, junk payloads, who-may-see-whom, switching, serialisation, privacy both ways + REST + no-op saves, join-before-read race, retry, no `fetchSockets`, reconnect-loop and glance cost, announce cap, budgets, Mongo cost) and `tests/pw-final/presence/` (two instances with a token check on every Redis message, real browsers, Playwright MCP).

### Adding a new socket event
1. Define the event name + payload schema in `packages/shared/src/types.ts` (or a typed sub-module)
2. Add a handler in `packages/server/src/events/<file>.ts` and register it from `index.ts`
3. Call it from `packages/client/src/hooks/useChat.ts` (or a new hook)
4. If it persists data, route through `ChatService` — never touch Mongoose models from event handlers directly

### Adding a REST endpoint
Add to `routes/conversationRoutes.ts` (or create a sibling under `routes/`). Mount it in `index.ts` under `/api/chat`. Always wrap in the auth middleware.

### Changing a Mongo schema
Update the Mongoose model under `repositories/`, AND update the corresponding Zod/TS type in `packages/shared`. Run a quick scan of `services/` for `.find()` / `.update()` calls that may now mismatch.

## Upstash keep-alive cron

`.github/workflows/redis-keepalive.yml` PINGs the Upstash instance and touches a
`keepalive:last-run` key every 5 days. **Upstash archives free-tier databases
after a minimum of 30 days of inactivity** — and this repo's Socket.IO adapter,
conversation cache and unread counts all live there, so archival means a cold,
broken chat backend.

Requires a `REDIS_URL` **repo secret** (Settings → Secrets and variables →
Actions). The workflow splits the URL into host/port/password so the credential
travels via `REDISCLI_AUTH` in the environment and never appears in argv.

Two caveats that are easy to get wrong:

- `cron: "0 6 */5 * *"` is **not** literally every 5 days. It fires on days 1, 6,
  11, 16, 21, 26 and resets at the month boundary, so the worst-case gap is
  **6 days** (26th → 1st). Still well inside the 30-day window.
- **GitHub disables scheduled workflows after 60 days of repository inactivity,
  and only new commits reset that timer** — issues, PRs, tags and manual
  `workflow_dispatch` runs do not count. A quiet period here would silently kill
  the schedule. That is why a PING-only backup copy lives in
  `majestic-escape-ops`, which is actively committed. Either workflow alone keeps
  the database warm; don't delete one assuming the other is redundant noise.

## Testing & deploy

- `npm test` at the workspace root runs the server's Jest suite (`packages/server/src/__tests__`, ts-jest + `mongodb-memory-server` replica set + real `socket.io-client`; no Redis). First run downloads a mongod binary (~65 MB) into `node_modules/.cache`. Build `shared` first (`npm run build:shared`) — the server imports it from `dist`. `messaging.audit.test.ts` covers the hardened contract (payload validation, oracle parity, typing gate, read bounds, pagination, session freshness against a stub main API, the Redis breaker, graceful shutdown); the `reply.*` suites cover send semantics; `redis-cost.test.ts` counts the Redis commands of a send, a read receipt, a presence transition and 60 s of typing spam against an in-process fake Redis (`helpers/fakeRedis.ts`, the Redis adapter included) and `typing.throttle.test.ts` pins the typing throttle. Jest must exit on its own — close every Redis client (`closeRedisClients()`) and socket a test opens.
- Real-stack harnesses (not in this repo): `D:/majestic-escape/tests/pw-final/chat-cluster.mjs` (two instances behind the Redis adapter: rooms/isolation, ordering, rate limits, Redis outage, instance restart, load) and the Playwright bodies `chat-system` / `chat-restart` / `chat-reply` / `chat-network` for the site; evidence under `tests/pw-final/evidence/`.
- `npm run lint` is declared per package but ESLint is not installed yet.
- Production: Oracle servers (no longer Railway). Live on me-a; me-b keeps a built standby copy that starts only if me-a's chat fails. Every commit on `production` is deployed automatically within a few minutes by `me-autodeploy` (`majestic-escape-ops`, `oracle/deploy/autodeploy.sh`), which emails the owner per deploy.
- Env vars live in `/etc/majestic/chat.env` on each server; after changing them, `sudo systemctl restart me-chat` on me-a.

## Things to avoid

- **Don't add a login/registration flow here.** Auth lives in `server.me`.
- **Don't bypass `ChatService`** for writes — it enforces participant checks and moderation.
- **Don't add Express routes that read JWT but skip the auth middleware** — easy way to leak a user's conversations.
- **Don't import from `packages/server` into `packages/client`.** They're shipped to different environments. Use `packages/shared`.
- **Don't swap CORS to `*`** to chase a connection error — fix the origin instead.
- **Don't add `.env`, `.env.local`, `.env.*` to git.** Atlas/JWT credentials live there.

## Consumers to keep in mind when changing the wire protocol

- `user.website/src/lib/socket.js` — singleton SocketManager
- `user.website/src/contexts/UnreadCountContext.jsx`
- `user.website/src/app/(landing)/messages/Messaging.jsx` — guest UI
- `user.website/src/app/host/inbox/page.jsx` — host UI
- `user.website/src/lib/chat/presence.js`, `src/components/chat/PresenceSubtitle.jsx`, `src/components/privacy-settings.jsx`: presence line and the privacy switch

Any breaking change to event names, payload shapes, or REST response shapes requires coordinated updates in the above files. Ship the shared types first, server second, consumers last.
