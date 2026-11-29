import type { ServerResponse } from "node:http";
import type { EvenMessage } from "../even/events.js";

const MAX_MESSAGES_PER_SESSION = 500;

interface BufferedEntry {
  id: number;
  msg: EvenMessage;
}

interface SessionBusState {
  messages: BufferedEntry[];
  clients: Set<ServerResponse>;
  nextId: number;
  activeTurnStartId: number | null;
}

export interface MessageBus {
  pushMessage: (sessionId: string, msg: EvenMessage) => number;
  getMessages: (sessionId: string, after: number) => Array<{ id: number } & EvenMessage>;
  broadcast: (sessionId: string, msg: EvenMessage, id: number) => void;
  emit: (sessionId: string, msg: EvenMessage) => void;
  addClient: (sessionId: string, res: ServerResponse, needReplay: boolean) => () => void;
  clientCount: () => number;
  sessionHasClients: (sessionId: string) => boolean;
  closeAllClients: () => void;
}

export function createMessageBus(): MessageBus {
  const sessions = new Map<string, SessionBusState>();

  function getSession(sessionId: string): SessionBusState {
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        messages: [],
        clients: new Set(),
        nextId: 1,
        activeTurnStartId: null,
      };
      sessions.set(sessionId, s);
    }
    return s;
  }

  function pushMessage(sessionId: string, msg: EvenMessage): number {
    const s = getSession(sessionId);
    const id = s.nextId++;
    s.messages.push({ id, msg });

    if (msg.type === "user_prompt" && s.activeTurnStartId === null) {
      s.activeTurnStartId = id;
    }
    if (msg.type === "status" && msg.state === "busy" && s.activeTurnStartId === null) {
      s.activeTurnStartId = id;
    }
    if (msg.type === "status" && msg.state === "idle") {
      s.activeTurnStartId = null;
    }

    // Preserve the active turn's start so mid-turn reconnects keep user_prompt + status:busy.
    const retainFrom = Math.min(id - MAX_MESSAGES_PER_SESSION + 1, s.activeTurnStartId ?? Infinity);
    const removeCount = s.messages.findIndex((entry) => entry.id >= retainFrom);
    if (removeCount > 0) {
      s.messages.splice(0, removeCount);
    }

    return id;
  }

  function getMessages(sessionId: string, after: number): Array<{ id: number } & EvenMessage> {
    const s = sessions.get(sessionId);
    if (!s) return [];
    return s.messages
      .filter((m) => m.id > after)
      .map((m) => ({ id: m.id, ...m.msg }));
  }

  function broadcast(sessionId: string, msg: EvenMessage, id: number): void {
    const s = sessions.get(sessionId);
    if (!s || s.clients.size === 0) return;
    const data = JSON.stringify(msg);
    for (const res of [...s.clients]) {
      try {
        res.write(`id: ${id}\ndata: ${data}\n\n`);
      } catch {
        s.clients.delete(res);
      }
    }
  }

  function emit(sessionId: string, msg: EvenMessage): void {
    if (!sessionId) return;
    const id = pushMessage(sessionId, msg);
    broadcast(sessionId, msg, id);
  }

  function addClient(sessionId: string, res: ServerResponse, needReplay: boolean): () => void {
    const s = getSession(sessionId);
    if (needReplay) {
      for (const entry of s.messages) {
        res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry.msg)}\n\n`);
      }
    }
    s.clients.add(res);
    return () => {
      s.clients.delete(res);
    };
  }

  function clientCount(): number {
    let total = 0;
    for (const s of sessions.values()) {
      total += s.clients.size;
    }
    return total;
  }

  function sessionHasClients(sessionId: string): boolean {
    const s = sessions.get(sessionId);
    return Boolean(s && s.clients.size > 0);
  }

  function closeAllClients(): void {
    for (const s of sessions.values()) {
      for (const res of [...s.clients]) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      s.clients.clear();
    }
  }

  return {
    pushMessage,
    getMessages,
    broadcast,
    emit,
    addClient,
    clientCount,
    sessionHasClients,
    closeAllClients,
  };
}
