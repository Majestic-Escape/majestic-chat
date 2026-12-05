import net, { AddressInfo } from 'net';

/**
 * A minimal RESP2 Redis for cost tests: key/value storage with expiry, real
 * Pub/Sub fan-out (the Socket.IO adapter subscribes and publishes through it)
 * and a log of every command it receives. Only what the chat server sends is
 * understood; anything else answers an error (and is still logged).
 * Expiry runs on the monotonic clock, so a test may fake Date.now.
 */
export interface FakeRedis {
  url: string;
  /** "<COMMAND> <first argument>" per command received since the last reset. */
  log: string[];
  reset(): void;
  /** Commands since the last reset, by name. */
  counts(): Record<string, number>;
  close(): Promise<void>;
}

type Conn = net.Socket & { subs: Set<string>; psubs: Set<string> };

const CRLF = '\r\n';
const simple = (s: string) => Buffer.from(`+${s}${CRLF}`);
const int = (n: number) => Buffer.from(`:${n}${CRLF}`);
const bulk = (v: Buffer | string | null): Buffer => {
  if (v === null) return Buffer.from(`$-1${CRLF}`);
  const b = Buffer.isBuffer(v) ? v : Buffer.from(v);
  return Buffer.concat([Buffer.from(`$${b.length}${CRLF}`), b, Buffer.from(CRLF)]);
};
const arr = (items: Buffer[]) => Buffer.concat([Buffer.from(`*${items.length}${CRLF}`), ...items]);
const now = () => Number(process.hrtime.bigint() / 1_000_000n);
const globToRe = (g: string) => new RegExp('^' + g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');

/** One complete command (an array of bulk strings, all a client sends) at `pos`, or null while incomplete. */
function parseCommand(buf: Buffer, pos: number): { args: Buffer[]; next: number } | null {
  let eol = buf.indexOf(CRLF, pos);
  if (eol < 0) return null;
  const n = Number(buf.toString('latin1', pos + 1, eol));
  let p = eol + 2;
  const args: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    eol = buf.indexOf(CRLF, p);
    if (eol < 0) return null;
    const start = eol + 2;
    const end = start + Number(buf.toString('latin1', p + 1, eol));
    if (buf.length < end + 2) return null;
    args.push(buf.subarray(start, end));
    p = end + 2;
  }
  return { args, next: p };
}

export async function startFakeRedis(): Promise<FakeRedis> {
  const store = new Map<string, { value: Buffer; expiresAt: number | null }>();
  const subs = new Map<string, Set<Conn>>();
  const psubs = new Map<string, { re: RegExp; conns: Set<Conn> }>();
  const conns = new Set<Conn>();
  const log: string[] = [];

  const get = (key: string): Buffer | null => {
    const e = store.get(key);
    if (e && e.expiresAt !== null && e.expiresAt <= now()) store.delete(key);
    return store.get(key)?.value ?? null;
  };

  const publish = (channel: string, payload: Buffer): number => {
    let n = 0;
    for (const c of subs.get(channel) ?? []) {
      c.write(arr([bulk('message'), bulk(channel), bulk(payload)]));
      n++;
    }
    for (const [pattern, p] of psubs) {
      if (!p.re.test(channel)) continue;
      for (const c of p.conns) {
        c.write(arr([bulk('pmessage'), bulk(pattern), bulk(channel), bulk(payload)]));
        n++;
      }
    }
    return n;
  };

  const handle = (conn: Conn, args: Buffer[]): Buffer | null => {
    const cmd = args[0].toString().toUpperCase();
    const a = args.slice(1);
    const s = (i: number) => a[i].toString();
    log.push(`${cmd} ${a[0]?.toString().slice(0, 48) ?? ''}`.trim());
    switch (cmd) {
      case 'PING':
        return simple('PONG');
      case 'INFO':
        return bulk(`# Server${CRLF}redis_version:7.2.0${CRLF}loading:0${CRLF}`);
      case 'CLIENT':
      case 'SELECT':
      case 'AUTH':
        return simple('OK');
      case 'QUIT':
        conn.end(simple('OK'));
        return null;
      case 'GET':
        return bulk(get(s(0)));
      case 'MGET':
        return arr(a.map((k) => bulk(get(k.toString()))));
      case 'SET': {
        let expiresAt: number | null = null;
        let nx = false;
        for (let i = 2; i < a.length; i++) {
          const opt = s(i).toUpperCase();
          if (opt === 'PX') expiresAt = now() + Number(s(++i));
          else if (opt === 'EX') expiresAt = now() + Number(s(++i)) * 1000;
          else if (opt === 'NX') nx = true;
        }
        if (nx && get(s(0)) !== null) return bulk(null);
        store.set(s(0), { value: Buffer.from(a[1]), expiresAt });
        return simple('OK');
      }
      case 'SETEX':
        store.set(s(0), { value: Buffer.from(a[2]), expiresAt: now() + Number(s(1)) * 1000 });
        return simple('OK');
      case 'DEL': {
        let n = 0;
        for (const k of a) if (get(k.toString()) !== null && store.delete(k.toString())) n++;
        return int(n);
      }
      case 'EVAL': {
        // Only the moderation lock's compare-token scripts: release (del) and renew (pexpire).
        const key = s(2);
        if (get(key)?.toString() !== s(3)) return int(0);
        if (s(0).includes("'del'")) store.delete(key);
        else store.get(key)!.expiresAt = now() + Number(s(4));
        return int(1);
      }
      case 'PUBLISH':
        return int(publish(s(0), a[1]));
      case 'SUBSCRIBE':
      case 'PSUBSCRIBE':
      case 'UNSUBSCRIBE':
      case 'PUNSUBSCRIBE': {
        const pattern = cmd.startsWith('P');
        const mine = pattern ? conn.psubs : conn.subs;
        const names = a.length ? a.map((x) => x.toString()) : [...mine];
        return Buffer.concat(
          names.map((name) => {
            if (cmd.includes('UNSUB')) {
              mine.delete(name);
              (pattern ? psubs.get(name)?.conns : subs.get(name))?.delete(conn);
            } else if (pattern) {
              if (!psubs.has(name)) psubs.set(name, { re: globToRe(name), conns: new Set() });
              psubs.get(name)!.conns.add(conn);
              mine.add(name);
            } else {
              if (!subs.has(name)) subs.set(name, new Set());
              subs.get(name)!.add(conn);
              mine.add(name);
            }
            return arr([bulk(cmd.toLowerCase()), bulk(name), int(conn.subs.size + conn.psubs.size)]);
          })
        );
      }
      case 'PUBSUB': // NUMSUB <channel>...
        return arr(a.slice(1).flatMap((ch) => [bulk(ch), int(subs.get(ch.toString())?.size ?? 0)]));
      default:
        return Buffer.from(`-ERR unknown command '${cmd}'${CRLF}`);
    }
  };

  const server = net.createServer((socket) => {
    const conn = Object.assign(socket, { subs: new Set<string>(), psubs: new Set<string>() });
    conns.add(conn);
    let buf: Buffer = Buffer.alloc(0);
    conn.on('data', (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let pos = 0;
      let cmd: ReturnType<typeof parseCommand>;
      while ((cmd = parseCommand(buf, pos))) {
        pos = cmd.next;
        const out = handle(conn, cmd.args);
        if (out) conn.write(out);
      }
      buf = buf.subarray(pos);
    });
    const drop = () => {
      conns.delete(conn);
      for (const c of conn.subs) subs.get(c)?.delete(conn);
      for (const p of conn.psubs) psubs.get(p)?.conns.delete(conn);
    };
    conn.on('close', drop);
    conn.on('error', drop);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `redis://127.0.0.1:${(server.address() as AddressInfo).port}`,
    log,
    reset: () => {
      log.length = 0;
    },
    counts: () => {
      const out: Record<string, number> = {};
      for (const line of log) {
        const name = line.split(' ')[0];
        out[name] = (out[name] ?? 0) + 1;
      }
      return out;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of conns) c.destroy();
        server.close(() => resolve());
      }),
  };
}
