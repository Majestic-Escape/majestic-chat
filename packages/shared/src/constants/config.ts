export const CHAT_CONFIG = {
  // Pagination
  DEFAULT_PAGE_SIZE: 50,
  MAX_PAGE_SIZE: 100,

  // Timeouts (ms)
  TYPING_TIMEOUT: 3000,
  // Increased ping timeout to prevent "transport close" disconnects
  // Server waits 60s for pong before considering connection dead
  SOCKET_PING_TIMEOUT: 60000,
  // Ping interval - server sends ping every 25s
  SOCKET_PING_INTERVAL: 25000,
  // Connection recovery - allow 2 minutes for reconnection
  CONNECTION_RECOVERY_DURATION: 120000,

  // Rate limits (per user, per minute, per process)
  MESSAGES_PER_MINUTE: 60,
  // Cheap events still touch Redis/Mongo (join → conversation lookup) or fan
  // out to a room (read, typing); a generous cap stops a flood from one user.
  LIGHT_EVENTS_PER_MINUTE: 300,
  CONVERSATIONS_PER_MINUTE: 20,
  UPLOADS_PER_HOUR: 30,
  // Presence (online / last seen). Watching costs a lookup and a cluster
  // check, so it has its own small budget; a visibility flip is free unless
  // it changes the user's state.
  PRESENCE_WATCH_PER_MINUTE: 30,
  PRESENCE_SET_PER_MINUTE: 60,
  PRESENCE_SETTINGS_PER_MINUTE: 10,
  // Online announcements (a store write + a broadcast) per user: a reconnect
  // loop or a flapping tab cannot turn into a stream of writes.
  PRESENCE_ANNOUNCE_PER_MINUTE: 10,
  // A user whose last visible tab went away (closed, reloaded, hidden) still
  // shows "online" this long, so a reload or a quick app switch is not
  // announced as leaving. Their last seen is the moment they left, not this.
  PRESENCE_OFFLINE_GRACE_MS: 10000,

  // Wire bounds
  MAX_CLIENT_MESSAGE_ID_LENGTH: 128,
  MAX_READ_BATCH: 200,

  // Message text limits (UTF-16 code units). MAX_MESSAGE_LENGTH is enforced on
  // every send; REPLY_SNIPPET_MAX bounds the snapshot stored on a reply.
  MAX_MESSAGE_LENGTH: 4000,
  REPLY_SNIPPET_MAX: 280,

  // File limits
  MAX_FILE_SIZE: 25 * 1024 * 1024, // 25MB
  ALLOWED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  ALLOWED_DOC_TYPES: [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],

  // Room naming
  ROOM_PREFIX: 'conversation:',
} as const;

export const getRoomName = (conversationId: string): string =>
  `${CHAT_CONFIG.ROOM_PREFIX}${conversationId}`;

/** Sockets watching one user's online / last seen (joined only via presence:watch). */
export const getPresenceRoom = (userId: string): string => `presence:${userId}`;
