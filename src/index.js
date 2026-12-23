import { executeEdit, liveAgentOf, describeInPlace, retireLegacyMarkers } from './lib/inplace.js';
import { isHumanUserMessage, withdrawnTurns } from './lib/surface.js';
import { CANDIDATES_PATH, CUTS_PATH, INPLACE_PATH, endpoint, RequestBoundaryError } from './lib/route.js';

export const name = 'chat-rewind';
export const inject = [];

// 每轮只提供第一条用户消息，避免把同轮追加指令误判为整轮起点。
function candidates(events) {
  const turns = [];
  let activeTurn = null;
  let current;
  for (const event of events) {
    if (event.type === 'turn/start') {
      activeTurn = event.data.turn;
      current = undefined;
    } else if (event.type === 'turn/end' && event.data.turn === activeTurn) {
      if (current) current.edit = event.data.reason?.kind !== 'completed';
      activeTurn = null;
    } else if (Number.isInteger(activeTurn) && !current && isHumanUserMessage(event)) {
      current = { turn: activeTurn, userSeq: event.seq, edit: true };
      turns.push(current);
    }
  }
  return { turns, activeTurn };
}

export function apply(ctx) {
  const checked = new WeakSet();
  ctx.on('agent/pre-step', ({ agent, turn, step }, next) => {
    const session = agent.session;
    if (!checked.has(session)) {
      try {
        retireLegacyMarkers(session, turn, step);
        checked.add(session);
      } catch (error) {
        // 旧数据兼容失败不能阻断用户正常发送。
        console.warn('[chat-rewind] Legacy marker cleanup failed', error.message);
      }
    }
    return next();
  });
  ctx.inject(['webServer'], scope => {
    const routes = new Map();
    const pending = new Set();
    const readEvents = async id => liveAgentOf(ctx, id)?.session?.snapshotEvents?.()
      ?? (await ctx.get('sessionQuery')?.readSession(id))?.events ?? [];
    routes.set(CANDIDATES_PATH, async ({ sessionId }) => candidates(await readEvents(sessionId)));
    routes.set(CUTS_PATH, async ({ sessionId }) => ({ hiddenTurns: withdrawnTurns(await readEvents(sessionId)) }));
    routes.set(INPLACE_PATH, async ({ sessionId, seq }) => {
      if (pending.has(sessionId)) throw new RequestBoundaryError(409, 'Rewind in progress');
      const agent = liveAgentOf(ctx, sessionId);
      if (!agent?.session) throw new RequestBoundaryError(409, 'Session not active');
      const { turns, activeTurn } = candidates(agent.session.snapshotEvents());
      const target = turns.find(t => t.userSeq === seq);
      if (!target) throw new RequestBoundaryError(409, 'Invalid message');
      if (agent.status !== 'idle' && activeTurn !== target.turn) {
        throw new RequestBoundaryError(409, 'Stop the current reply first');
      }
      // 先验证目标，过期按钮不能中断其他请求。
      if (!describeInPlace(agent.session, seq).prompt) throw new RequestBoundaryError(409, 'No text to edit');
      pending.add(sessionId);
      try {
        return await executeEdit({ ctx, sessionId, seq, activeTurn, readEvents });
      } finally {
        pending.delete(sessionId);
      }
    });
    for (const [path, action] of routes) {
      const handler = endpoint(action, path === INPLACE_PATH, () => ctx.get('webRuntime')?.trustedHosts ?? []);
      scope.effect(() => scope.webServer.register({ kind: 'exact', path, handler }), `chat-rewind: ${path}`);
    }
  });
}
