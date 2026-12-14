import type { SQL } from "bun";
import { openPool } from "./driver.ts";

// PostgreSQL frees a closed session's connection slot a moment after the close, so the server
// needs room above this cap for the backends that are still leaving.
const MAX_OPEN_SESSIONS = 16;
const MAX_IDLE_SESSIONS = 4;

interface Session {
  readonly url: string;
  readonly client: SQL;
  busy: boolean;
}

export interface Sessions {
  use<T>(url: string, work: (client: SQL) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// A caller takes an idle session of its URL or opens one, and waits while MAX_OPEN_SESSIONS are
// busy. Only the last few idle sessions stay open, so a pass over many databases holds few.
export function openSessions(settings: Readonly<Record<string, string>> = {}): Sessions {
  const open: Session[] = [];
  const waiting: (() => void)[] = [];
  let closed = false;
  const closeOldestIdle = async (): Promise<boolean> => {
    const oldest = open.find((session) => !session.busy);
    if (oldest === undefined) return false;
    open.splice(open.indexOf(oldest), 1);
    await oldest.client.close();
    return true;
  };
  const take = async (url: string): Promise<Session> => {
    for (;;) {
      if (closed) throw new Error("The database sessions are closed.");
      const idle = open.find((session) => session.url === url && !session.busy);
      const room = open.length < MAX_OPEN_SESSIONS;
      const session = idle ?? (room ? { url, client: openPool(url, settings), busy: false } : null);
      if (session !== null) {
        if (idle !== undefined) open.splice(open.indexOf(idle), 1);
        open.push(session);
        session.busy = true;
        return session;
      }
      if (!(await closeOldestIdle())) await new Promise<void>((wake) => waiting.push(wake));
    }
  };
  const trim = async (): Promise<void> => {
    const idle = (): number => open.filter((session) => !session.busy).length;
    while (idle() > MAX_IDLE_SESSIONS && (await closeOldestIdle()));
  };
  return {
    use: async (url, work) => {
      const session = await take(url);
      try {
        return await work(session.client);
      } finally {
        session.busy = false;
        waiting.shift()?.();
        await trim();
      }
    },
    close: async () => {
      closed = true;
      for (const wake of waiting.splice(0)) wake();
      await Promise.all(open.splice(0).map(({ client }) => client.close()));
    },
  };
}
