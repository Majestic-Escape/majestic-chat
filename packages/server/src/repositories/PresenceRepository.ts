import mongoose from 'mongoose';
import { logger } from '../lib/logger';

/**
 * One small document per user who has been online since presence existed:
 * `{ _id: userId, lastSeenAt, hidden }` in this service's own database
 * (`presences`). `lastSeenAt` only ever moves forward (`$max`); `hidden` is the
 * user's "Last seen and online" switch turned off. Reads and writes are
 * bounded (maxTimeMS + a hard deadline) and never throw: a failure answers
 * null / false and the caller degrades (no broadcast, no status shown).
 */
interface PresenceDoc {
  _id: string;
  lastSeenAt?: Date;
  hidden?: boolean;
}

const presenceSchema = new mongoose.Schema<PresenceDoc>(
  {
    _id: { type: String, required: true },
    lastSeenAt: { type: Date },
    hidden: { type: Boolean },
  },
  { collection: 'presences', versionKey: false, timestamps: false }
);
export const PresenceModel =
  (mongoose.models.Presence as mongoose.Model<PresenceDoc>) || mongoose.model<PresenceDoc>('Presence', presenceSchema);

const QUERY_MAX_TIME_MS = 2000;
const DEADLINE_MS = 2500;
const WARN_INTERVAL_MS = 5 * 60 * 1000;
let lastWarnAt = 0;

function warn(op: string, error: unknown): void {
  const now = Date.now();
  if (now - lastWarnAt < WARN_INTERVAL_MS) return;
  lastWarnAt = now;
  logger.warn({ op, err: error instanceof Error ? error.message : String(error) }, 'Presence store unavailable - status not shown');
}

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => undefined); // a late rejection after the deadline must not go unhandled
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('presence store timed out')), DEADLINE_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class PresenceRepository {
  /** Record that the user was online at `at` (never earlier than what is stored); null = store unavailable. */
  async markSeen(userId: string, at: Date): Promise<{ hidden: boolean } | null> {
    try {
      const doc = await bounded(
        PresenceModel.findOneAndUpdate(
          { _id: userId },
          { $max: { lastSeenAt: at } },
          { upsert: true, new: true, projection: { hidden: 1 }, maxTimeMS: QUERY_MAX_TIME_MS }
        )
          .lean()
          .exec()
      );
      return { hidden: doc?.hidden === true };
    } catch (error) {
      warn('markSeen', error);
      return null;
    }
  }

  /** Stored state for these users (absent = never seen, shared); null = store unavailable. */
  async read(userIds: string[]): Promise<Map<string, { lastSeenAt?: Date; hidden?: boolean }> | null> {
    try {
      const docs = await bounded(
        PresenceModel.find({ _id: { $in: userIds } }, { lastSeenAt: 1, hidden: 1 })
          .maxTimeMS(QUERY_MAX_TIME_MS)
          .lean()
          .exec()
      );
      return new Map(docs.map((d) => [d._id, { lastSeenAt: d.lastSeenAt, hidden: d.hidden }]));
    } catch (error) {
      warn('read', error);
      return null;
    }
  }

  /** The user's switch; false = could not be saved. */
  async setHidden(userId: string, hidden: boolean): Promise<boolean> {
    try {
      await bounded(
        PresenceModel.updateOne({ _id: userId }, { $set: { hidden } }, { upsert: true }).maxTimeMS(QUERY_MAX_TIME_MS).exec()
      );
      return true;
    } catch (error) {
      warn('setHidden', error);
      return false;
    }
  }
}
