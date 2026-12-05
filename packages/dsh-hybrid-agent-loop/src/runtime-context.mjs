/**
 * Durable admission state for system prompt & runtime context snapshots.
 */

import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session';
import { deepEqualJson } from '@deepseek-ai/dsh-util-values';

const SOURCE = 'runtime-context';
const CLEARED =
  '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>';

function isOwned(message) {
  return message?.source?.kind === SOURCE;
}

function sectionsOf(message) {
  return message?.source?.kind === SOURCE && message?.source?.form === 'snapshot'
    ? message.source.sections
    : undefined;
}

function textOf(message) {
  const [block] = message.content;
  return message.content.length === 1 && block?.type === 'text' ? block.text : undefined;
}

export class SystemPromptProjection {
  constructor(session) {
    this.session = session;
  }

  systemNodes() {
    const nodes = [];
    for (const seq of this.session.surface.nodes) {
      const event = this.session.eventAt(seq);
      if (event?.type !== 'system/message') continue;
      const content = event.data.message.content;
      const text = content.length === 0 ? '' : textOf(event.data.message);
      nodes.push({ seq, text });
    }
    return nodes;
  }

  project(rendered, input) {
    const nodes = this.systemNodes();
    const head = nodes[0];
    if (head === undefined) {
      return [{ message: createSystemMessage(rendered), intent: { surfaceOp: 'append' } }];
    }
    const latest = nodes.findLast((node) => node.text !== '') ?? head;
    if (!input.inHistory || rendered.length === 0 || (input.startsSeries && latest.text !== rendered)) {
      const updates = nodes
        .slice(1)
        .filter((node) => node.text !== '')
        .map((node) => this.replace(node.seq, ''));
      if (head.text !== rendered) updates.push(this.replace(head.seq, rendered));
      return updates;
    }
    if (latest.text === rendered) return [];
    return [{ message: createSystemMessage(rendered), intent: { surfaceOp: 'append' } }];
  }

  replace(seq, text) {
    return {
      message: createSystemMessage(text),
      intent: {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      },
    };
  }
}

export class RuntimeContextProjection {
  constructor(ctx, session) {
    this.retained = undefined;
    const surface = new Set(session.surface.nodes);
    for (const event of session.snapshotEvents().toReversed()) {
      if (event.type !== 'user/message' || !isOwned(event.data)) continue;
      this.retained ??= null;
      if (surface.has(event.seq)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) };
        break;
      }
    }
    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return;
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) };
      } else if (
        this.retained &&
        isReplacementSurfaceEvent(event) &&
        event.sourceEventSeqs?.includes(this.retained.seq) === true
      ) {
        this.retained = null;
      }
    });
  }

  project(sections) {
    const previous = this.retained?.sections;
    if (this.retained === undefined && sections.length === 0) return undefined;
    if (previous !== undefined && deepEqualJson(previous, sections)) return undefined;
    const intro =
      this.retained === undefined
        ? 'The following information describes your current session:'
        : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.';
    const body = sections
      .map((section) => section.text)
      .join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`);
    const snapshot =
      sections.length === 0
        ? CLEARED
        : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`;
    return createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      source: { kind: SOURCE, form: 'snapshot', sections },
    });
  }
}
