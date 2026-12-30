/**
 * Durable Inbox projection and facade — strictly compatible with
 * `@deepseek-ai/dsh-agent-loop`'s `inbox` projection contract.
 */

import { z } from 'zod';

export const inboxProjectionSchema = z
  .object({
    'next-turn': z.array(z.custom()).readonly(),
    'next-step': z.array(z.custom()).readonly(),
  })
  .readonly();

export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxProjectionSchema,
  init: () => ({ 'next-turn': [], 'next-step': [] }),
  apply(state, event) {
    if (event.type !== 'agent/inbox/spliced') return state;
    const splice = event.data;
    try {
      const inbox = state[splice.target];
      const removedCount = splice.removedCount ?? 0;
      if (
        !Number.isSafeInteger(splice.start) ||
        splice.start < 0 ||
        splice.start > inbox.length ||
        !Number.isSafeInteger(removedCount) ||
        removedCount < 0 ||
        splice.start + removedCount > inbox.length
      ) {
        throw new Error('invalid inbox splice');
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted);
      const ids = new Set();
      const combined =
        splice.target === 'next-turn'
          ? [...next, ...state['next-step']]
          : [...state['next-turn'], ...next];
      for (const message of combined) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);
        ids.add(message.id);
      }
      return splice.target === 'next-turn'
        ? { 'next-turn': next, 'next-step': state['next-step'] }
        : { 'next-turn': state['next-turn'], 'next-step': next };
    } catch (error) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error });
    }
  },
  wire: {
    viewSchema: inboxProjectionSchema,
    view: (state) => state,
  },
  stateVersion: 1,
};

export class HybridLoopInbox {
  /**
   * @param {() => { 'next-turn': readonly any[]; 'next-step': readonly any[] }} readState
   * @param {any} session
   * @param {any} dispatch
   */
  constructor(readState, session, dispatch) {
    this.readState = readState;
    this.session = session;
    this.dispatch = dispatch;
    this.discardListeners = new Set();
  }

  get nextTurn() {
    return this.readState()['next-turn'];
  }

  get nextStep() {
    return this.readState()['next-step'];
  }

  get hasPending() {
    const state = this.readState();
    return state['next-turn'].length > 0 || state['next-step'].length > 0;
  }

  clear() {
    this.splice('next-step', 0, this.nextStep.length, []);
    this.splice('next-turn', 0, this.nextTurn.length, []);
  }

  claim(target, turn) {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false);
    if (target === 'next-turn') {
      claimed.push(...this.mutate('next-turn', 0, 1, [], false));
    }
    for (const message of claimed) {
      this.dispatch.emit('agent/inbox/claimed', { message, turn });
    }
    return claimed;
  }

  append(target, message) {
    this.splice(target, this.readState()[target].length, 0, [message]);
  }

  prepend(target, message) {
    this.splice(target, 0, 0, [message]);
  }

  replace(messageId, newMessage) {
    const location = this.locate(messageId);
    if (!location) return false;
    this.splice(location.target, location.index, 1, [newMessage]);
    return true;
  }

  remove(messageId) {
    const location = this.locate(messageId);
    if (!location) return false;
    this.splice(location.target, location.index, 1, []);
    return true;
  }

  splice(target, start, deleteCount, inserted) {
    return this.mutate(target, start, deleteCount, inserted, true);
  }

  locate(messageId) {
    const state = this.readState();
    for (const target of ['next-turn', 'next-step']) {
      const index = state[target].findIndex((message) => message.id === messageId);
      if (index >= 0) return { target, index };
    }
    return undefined;
  }

  mutate(target, start, deleteCount, inserted, discardRemoved) {
    const state = this.readState();
    const inbox = state[target];
    const truncatedStart = Math.trunc(start);
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart;
    const actualStart =
      offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length);
    const truncatedDeleteCount = Math.trunc(deleteCount);
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    );
    if (actualDeleteCount === 0 && inserted.length === 0) return [];
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted);
    const ids = new Set();
    const combined =
      target === 'next-turn'
        ? [...candidate, ...state['next-step']]
        : [...state['next-turn'], ...candidate];
    for (const message of combined) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);
      ids.add(message.id);
    }
    const outcome = discardRemoved && actualDeleteCount > 0 ? 'canceled' : undefined;
    const splice = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    };
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount);
    const event = this.session.append('agent/inbox/spliced', splice);
    if (discardRemoved && removed.length) {
      for (const listener of this.discardListeners) listener();
      for (const message of removed) {
        this.dispatch.emit('agent/inbox/discarded', { message });
      }
    }
    for (const message of event.data.inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message });
    }
    return removed;
  }
}
