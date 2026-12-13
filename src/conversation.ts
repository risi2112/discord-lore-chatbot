// Remembers each answer's question and reply so follow-ups have context.
// A conversation starts with one /q answer; its "Follow up" button carries the
// conversation id. The first follow-up opens a thread, and every later answer in
// that thread joins the same conversation.

import type { Env } from "./env";

export interface Turn {
  q: string;
  a: string;
}

export interface Conversation {
  campaign: string;
  title: string; // the first question, used to name the thread
  turns: Turn[];
  threadId?: string;
  threadAnswers?: number; // answers posted in the follow-up thread so far
  cardMessageId?: string; // the first answer card, which the follow-up thread hangs off
  about?: { question: string; answer: string }; // shown in the follow-up pop-up (TL;DR posts)
}

// Follow-ups per thread, so the bot stays a lookup tool rather than a chat partner.
export const MAX_THREAD_ANSWERS = 5;
export const threadFull = (conv: Conversation | null | undefined) => (conv?.threadAnswers ?? 0) >= MAX_THREAD_ANSWERS;
export const THREAD_FULL_NOTE = `That's ${MAX_THREAD_ANSWERS} follow-ups in this thread. For more, start a new /q in the channel, or ask Arri.`;

const KEEP_TURNS = 6; // older turns drop off so prompts stay small
const KEEP_FOR_SECONDS = 14 * 24 * 60 * 60; // two weeks, enough to span a few game nights
const MAX_ANSWER_CHARS = 1200;

const convKey = (id: string) => `conv:${id}`;
const threadKey = (threadId: string) => `thread:${threadId}`;

export function newConversationId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export async function loadConversation(env: Env, id: string): Promise<Conversation | null> {
  return env.LORE.get<Conversation>(convKey(id), "json");
}

export async function conversationForThread(env: Env, threadId: string): Promise<string | null> {
  return env.LORE.get(threadKey(threadId));
}

export async function saveConversation(env: Env, id: string, conv: Conversation): Promise<void> {
  const trimmed: Conversation = {
    ...conv,
    turns: conv.turns.slice(-KEEP_TURNS).map((t) => ({ q: t.q, a: t.a.slice(0, MAX_ANSWER_CHARS) })),
  };
  await env.LORE.put(convKey(id), JSON.stringify(trimmed), { expirationTtl: KEEP_FOR_SECONDS });
}

export async function linkThread(env: Env, threadId: string, convId: string): Promise<void> {
  await env.LORE.put(threadKey(threadId), convId, { expirationTtl: KEEP_FOR_SECONDS });
}
