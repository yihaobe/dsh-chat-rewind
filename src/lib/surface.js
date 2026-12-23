/**
 * In-place rewind planning, and the client-side visibility input it produces.
 *
 * DSH appends to an immutable session log; the model-visible "surface" is an
 * ordered subset of that log. A rewind appends ONE `developer/message` whose
 * `surfaceOp` replaces the target user message and every surface node after it,
 * so the next request derives its context from before the target. The log itself
 * is never modified — the rendered transcript and the audit view still hold
 * everything.
 *
 * These functions are pure: they take the committed events and the ordered
 * surface seqs and return a plan, so they are unit-testable without a session.
 */

/** Producer kind carried by every marker this plugin appends. */
export const MARKER_SOURCE_KIND = 'session-rewind';

// 旧版标记必须同时匹配来源、操作和完整内容，绝不根据用户文本单独判断。
export function isLegacyMarker(event) {
  const data = event?.data;
  return event?.type === 'user/message' && event.surfaceOp?.op === 'replace'
    && data?.source?.kind === MARKER_SOURCE_KIND && data.role === 'user'
    && Array.isArray(data.content) && data.content.length === 1
    && data.content[0]?.type === 'text' && data.content[0].text === '(session-rewind)';
}

function isCut(event) {
  return isLegacyMarker(event) || (event?.type === 'developer/message'
    && event.data?.message?.source?.kind === MARKER_SOURCE_KIND
    && event.data.message.content?.length === 0 && event.surfaceOp?.op === 'replace');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A genuinely user-authored message: runtime context, instruction files and
 * projected notes are all `user/message` events with a different source kind.
 * @param {object} event
 * @returns {boolean}
 */
export function isHumanUserMessage(event) {
  return isRecord(event)
    && event.type === 'user/message'
    && isRecord(event.data)
    && isRecord(event.data.source)
    && event.data.source.kind === 'user';
}

/**
 * Join the text blocks of one message content array.
 * @param {unknown} content
 * @returns {string}
 */
export function textOf(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type !== undefined && block.type !== 'text') continue;
    if (typeof block.text === 'string' && block.text !== '') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * Every user-authored message currently on the surface, newest first.
 * @param {readonly object[]} events
 * @param {readonly number[]} surface
 * @param {number} [limit]
 * @returns {Array<{ seq: number, time: number, preview: string, index: number }>}
 */
export function listCandidates(events, surface, limit = 100) {
  const onSurface = new Set(Array.isArray(surface) ? surface : []);
  const ordered = [];
  for (const event of events) {
    if (!isHumanUserMessage(event)) continue;
    if (typeof event.seq !== 'number' || !onSurface.has(event.seq)) continue;
    ordered.push(event);
  }
  const result = [];
  for (let index = ordered.length - 1; index >= 0 && result.length < limit; index -= 1) {
    const event = ordered[index];
    result.push({
      seq: event.seq,
      time: typeof event.time === 'number' ? event.time : 0,
      preview: textOf(event.data?.content),
      index: result.length + 1,
    });
  }
  return result;
}

/**
 * Plan one in-place rewind.
 *
 * `surfaceStart` is the target's own surface seq and `surfaceEnd` is the LAST
 * surface node — not the target — because the replace op shadows everything the
 * model still sees after the target as well.
 *
 * @param {readonly object[]} events
 * @param {readonly number[]} surface
 * @param {number} seq
 * @returns {{ targetSeq: number, surfaceStart: number, surfaceEnd: number, shadowedSeqs: number[] }}
 * @throws {Error & { code: string }}
 */
export function planInPlace(events, surface, seq) {
  const fail = (code, message) => {
    const error = new Error(message);
    error.code = code;
    return error;
  };
  const nodes = Array.isArray(surface) ? surface : [];
  if (nodes.length === 0) throw fail('no-user-messages', 'this session has no rewritable message');
  const target = events.find((event) => event?.seq === seq);
  if (target === undefined) throw fail('not-a-user-message', 'that message is not in this session');
  if (!isHumanUserMessage(target)) {
    throw fail('not-a-user-message', 'only your own messages can be rewound to');
  }
  const targetIndex = nodes.indexOf(seq);
  if (targetIndex < 0) {
    throw fail('not-on-surface', 'that message is no longer part of the model context');
  }
  const shadowedSeqs = nodes.slice(targetIndex);
  return {
    targetSeq: seq,
    surfaceStart: shadowedSeqs[0],
    surfaceEnd: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
  };
}

/**
 * The earliest surface cut this plugin has already executed, or null.
 *
 * The Chat view renders append-origin nodes only, so a declared rewind does not
 * remove the withdrawn rows by itself; the client hides every node at or after
 * this seq. Hiding is monotonic — an older cut always wins — so one number is
 * enough to describe any number of executed rewinds.
 *
 * @param {readonly object[]} events
 * @returns {number | null}
 */
export function hiddenFromSeq(events) {
  let earliest = null;
  for (const event of events) {
    if (!isCut(event)) continue;
    const start = event.surfaceOp;
    const startSeq = isRecord(start) && start.op === 'replace' ? start.startSeq : undefined;
    if (typeof startSeq !== 'number') continue;
    if (earliest === null || startSeq < earliest) earliest = startSeq;
  }
  return earliest;
}

/**
 * The Turn of the earliest executed cut, for views that can only address whole
 * Turns (the rendered Chat rows carry `data-chat-turn`, not a seq).
 * @param {readonly object[]} events
 * @returns {number | null}
 */
export function hiddenFromTurn(events) {
  const start = hiddenFromSeq(events);
  if (start === null) return null;
  let turn = null;
  let inside = null;
  for (const event of events) {
    if (!isRecord(event)) continue;
    if (typeof event.seq !== 'number' || event.seq > start) break;
    if (event.type === 'turn/start' && Number.isInteger(event.data?.turn)) inside = event.data.turn;
    else if (event.type === 'turn/end' && Number.isInteger(event.data?.turn)) inside = null;
  }
  turn = inside;
  return Number.isInteger(turn) ? turn : null;
}

/**
 * Turns whose rows belong to a withdrawn stretch of the log.
 *
 * A Session can be rewound more than once, and each rewind appends its own
 * marker, so the withdrawn turns are the union over every marker of the turns
 * spanned by `[surfaceOp.startSeq, markerSeq)`. Taking only the earliest marker —
 * as the first version did — leaves the turns withdrawn later still on screen.
 *
 * @param {readonly unknown[]} events
 * @returns {readonly number[]}
 */
export function withdrawnTurns(events) {
  const spans = [];
  for (const event of events) {
    if (!isCut(event)) continue;
    if (typeof event.seq !== 'number') continue;
    const op = event.surfaceOp;
    if (!isRecord(op) || op.op !== 'replace' || typeof op.startSeq !== 'number') continue;
    spans.push({ from: op.startSeq, before: event.seq });
  }
  if (spans.length === 0) return [];
  const turns = new Set();
  let current = null;
  for (const event of events) {
    if (!isRecord(event) || typeof event.seq !== 'number') continue;
    const turn = event.data?.turn;
    if (Number.isInteger(turn) && (event.type === 'turn/start' || event.type === 'turn/end')) current = turn;
    if (!Number.isInteger(current)) continue;
    for (const span of spans) {
      if (event.seq >= span.from && event.seq < span.before) {
        turns.add(current);
        break;
      }
    }
  }
  return [...turns].sort((left, right) => left - right);
}

// DSH 对空开发者节点返回 null：保留替换边界，不产生任何模型消息。
export function markerPayload(id, turn, step, kind = MARKER_SOURCE_KIND) {
  return {
    turn, step,
    message: { role: 'developer', id, content: [], source: { kind } },
  };
}
