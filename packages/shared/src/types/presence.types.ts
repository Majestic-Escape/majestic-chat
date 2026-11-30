import { z } from "zod";

// Presence (online / last seen). A socket only counts as "online" while its
// page says it is visible: `active: true` in the handshake auth, then
// `presence:set` on every change. A client that never says so is never shown
// online (old site bundles, the mobile app until it adopts this).

/** presence:set — the page became visible (true) or hidden (false). */
export const PresenceSetInputSchema = z.object({
  active: z.boolean(),
});
export type PresenceSetInput = z.infer<typeof PresenceSetInputSchema>;

/** PUT /api/chat/presence/settings — WhatsApp's "Last seen and online", on/off. */
export const PresenceSettingsInputSchema = z
  .object({
    sharePresence: z.boolean(),
  })
  .strict();
export type PresenceSettingsInput = z.infer<typeof PresenceSettingsInputSchema>;

/**
 * What a watcher may know about the other person in a conversation.
 * `visible: false` — nothing to show (either side keeps it private).
 * Otherwise `online`, and `at`: since when online, or when last seen
 * (ISO string; null = never seen since presence existed).
 */
export interface PresenceState {
  userId?: string;
  visible: boolean;
  online?: boolean;
  at?: string | null;
  // visible:false only because the other person has not written in this
  // conversation yet (WhatsApp hides you from people you never wrote to);
  // their first message here is the moment to ask again.
  pending?: boolean;
}

/**
 * What one chat instance tells another about a user (server-side event
 * `presence:query`): presence fields only, never a socket, handshake or token.
 * `pending` = the user left this instance less than the offline grace ago.
 */
export interface PresenceView {
  active: boolean;
  since?: number;
  pending?: boolean;
  leftAt?: number;
  lastActiveAt?: number;
}

export type PresenceWatchResponse =
  | ({ success: true } & PresenceState)
  | { success: false; code: string; error: string };
