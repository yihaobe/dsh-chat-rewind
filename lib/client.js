(() => {
// The IIFE wrapper exists so every binding stays script-local: a revisioned
// re-load (HMR) of a classic script would otherwise die on the shared global
// lexical environment with "Identifier has already been declared".
const loader = typeof window === 'undefined' ? undefined : window.__ModuleLoader__;
if (loader === undefined || loader === null || typeof loader.load !== 'function') return;
loader.load({
  id: 'dsh-chat-rewind',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const safeRequire = (id) => {
      try {
        const value = require(id);
        return value === undefined ? null : value;
      } catch {
        return null;
      }
    };

    const React = safeRequire('react');
    const jsxRuntime = safeRequire('react/jsx-runtime');

    const jsx = jsxRuntime !== null && typeof jsxRuntime.jsx === 'function' ? jsxRuntime.jsx : null;
    const jsxs = jsxRuntime !== null && typeof jsxRuntime.jsxs === 'function' ? jsxRuntime.jsxs : null;

    /** 用户消息出现时即挂载，不依赖第一轮回复完成。 */
    const SLOT_NAME = 'conversation.chat.user-actions';
    const PLUGIN_ID = 'chat-rewind';
    const NS = 'chat-rewind';
    const STYLE_ID = 'dsh-chat-rewind/turn-tail';
    const CANDIDATES_ROUTE = '/api/chat-rewind.candidates';
    const INPLACE_ROUTE = '/api/chat-rewind.inplace';
    const CUTS_ROUTE = '/api/chat-rewind.cuts';
    const HIDDEN_ATTR = 'data-chat-rewind-hidden';
    /** Hard cap for one edit/rewind request, so a stuck request cannot wedge the UI. */
    const REQUEST_TIMEOUT_MS = 25_000;

    /** One per-message bridge per session, shared by every TurnRewind instance. */
    const bridgeRegistry = new Map();

    //#region dictionaries
    const zh = {
      'message.title': '仅回退对话并回填原文，不改文件',
      'message.editTitle': '编辑这条消息',
      'notice.already': '这条消息已经回退过了，已从界面隐藏。',
      'notice.failed': '操作失败',

      'notice.partial': '对话已撤回，但原文回填失败，请从执行轨迹复制原文。',

      'notice.busy': '上一个操作还在进行，请稍候…',
    };
    const en = {
      'message.title': 'Rewind chat only and refill the composer',
      'message.editTitle': 'Edit this message',
      'notice.already': 'That message was already rewound; its row is now hidden.',
      'notice.failed': 'The operation failed',

      'notice.partial': 'Message withdrawn, but the composer was not filled. Copy the text from the trajectory.',

      'notice.busy': 'The previous action is still running; please wait…',
    };
    //#endregion

    //#region stylesheet
    const SHEET = [
      '[data-chat-rewind-hidden="true"]{display:none !important}',
      '.dshChatRewindHost{display:flex;width:100%;justify-content:flex-end;align-items:center;gap:6px;padding:2px 6px 0;min-height:20px}',
      '.dshChatRewindPersistent{opacity:1 !important;visibility:visible !important;pointer-events:auto !important}',

    ].join('\n');
    //#endregion

    function installStyle() {
      if (typeof document === 'undefined') return;
      const existing = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`);
      if (existing !== null && existing.textContent === SHEET) return;
      const tag = existing ?? document.createElement('style');
      if (existing !== null) {
        // A revisioned reload must replace the previous text, not duplicate it.
        tag.textContent = SHEET;
        return;
      }
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = SHEET;
      (document.head ?? document.documentElement)?.appendChild(tag);
    }

    function fill(template, params) {
      const text = String(template);
      if (params === null || params === undefined) return text;
      return text.replace(/\{(\w+)\}/gu, (match, name) => {
        const value = params[name];
        return value === undefined || value === null ? match : String(value);
      });
    }

    const prefersChinese = typeof navigator !== 'undefined'
      && typeof navigator.language === 'string'
      && navigator.language.toLowerCase().startsWith('zh');
    const fallbackDict = prefersChinese ? zh : en;

    function localMessage(key, params) {
      const template = fallbackDict[key] ?? en[key] ?? key;
      return fill(template, params);
    }

    /** Hidden turn-tail host: keeps one bridge alive per rendered Session. */
    function TurnRewind(props) {
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined;
      const tr = typeof props.tr === 'function' ? props.tr : localMessage;
      React.useEffect(() => {
        if (sessionId === undefined) return undefined;
        const existing = bridgeRegistry.get(sessionId);
        if (existing !== undefined) {
          existing.refs += 1;
          existing.bridge.refresh();
          return () => releaseBridge(sessionId, existing);
        }
        let bridge;
        try {
          bridge = createRowBridge({ ctx: props.ctx, sessionId, tr, inputActions: props.inputActions });
        } catch (error) {
          warn(error);
          return undefined;
        }
        const entry = { refs: 1, bridge };
        bridgeRegistry.set(sessionId, entry);
        return () => releaseBridge(sessionId, entry);
      }, [sessionId]);
      return null;
    }

    function releaseBridge(sessionId, entry) {
      entry.refs -= 1;
      if (entry.refs > 0) return;
      bridgeRegistry.delete(sessionId);
      try { entry.bridge.dispose(); } catch (error) { warn(error); }
    }

    function createRowBridge({ ctx, sessionId, tr, inputActions }) {
      const state = {
        disposed: false,
        turnToSeq: new Map(),
        activeTurns: new Set(),
        hiddenTurns: new Set(),
        buttons: new Map(),
        refreshTimer: 0,
        observer: null,
        scheduled: 0,
        busy: false,
        candidatesRequest: 0,
        cutsRequest: 0,
      };

      const serviceOf = (name) => {
        try {
          const value = ctx?.get?.(name);
          return value === undefined ? undefined : value;
        } catch {
          return undefined;
        }
      };

      const postJson = async (route, body, timeoutMs = REQUEST_TIMEOUT_MS) => {
        const abort = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = abort === null ? 0 : window.setTimeout(() => abort.abort(), timeoutMs);
        let response;
        try {
          response = await fetch(route, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            credentials: 'same-origin',
            ...(abort === null ? {} : { signal: abort.signal }),
          });
        } finally {
          window.clearTimeout(timer);
        }
        const value = await response.json().catch(() => null);
        if (!response.ok) {
          const error = new Error(
            (value !== null && typeof value === 'object' && typeof value.message === 'string'
              ? value.message
              : `${tr('notice.failed')}（HTTP ${response.status}）`),
          );
          error.status = response.status;
          error.code = value !== null && typeof value === 'object' && typeof value.code === 'string' ? value.code : null;
          throw error;
        }
        return value;
      };

      /** Put a message body back into this session's composer. */
      const setComposer = (text) => {
        if (typeof text !== 'string' || text === '') return false;
        try {
          if (inputActions !== undefined && inputActions !== null && typeof inputActions.setDraft === 'function') {
            inputActions.setDraft(text);
            inputActions.focus?.();
            if (typeof inputActions.persistDraft === 'function') inputActions.persistDraft();
            return true;
          }
        } catch {
          /* fall through to the facade */
        }
        try {
          const conversation = serviceOf('conversation');
          const sessions = serviceOf('sessions');
          const scope = typeof sessions?.scope === 'function' ? sessions.scope(sessionId) : undefined;
          const input = conversation?.input;
          if (input !== undefined && scope !== undefined) {
            input.for(scope).setDraft(text);
            if (typeof input.for(scope).focus === 'function') input.for(scope).focus();
            return true;
          }
        } catch {
          /* fall through to the raw element */
        }
        try {
          const element = document.querySelector('[data-composer-input]');
          if (element === null) return false;
          element.textContent = text;
          return true;
        } catch {
          return false;
        }
      };

      /**
       * Hide exactly the rows of the Turns a rewind withdrew.
       *
       * The attribute (plus a `display: none !important` rule in SHEET) is used
       * instead of an inline style because the Chat re-renders its rows and would
       * drop an inline override; an unknown attribute survives that. Turns the user
       * starts after rewinding are not in the set, so they stay visible.
       */
      const applyHiding = () => {
        if (state.disposed) return;
        const rows = document.querySelectorAll('[data-chat-turn]');
        for (const row of rows) {
          const turn = Number(row.getAttribute('data-chat-turn') ?? NaN);
          if (!Number.isInteger(turn)) continue;
          if (state.hiddenTurns.has(turn)) {
            if (!row.hasAttribute(HIDDEN_ATTR)) row.setAttribute(HIDDEN_ATTR, 'true');
          } else if (row.hasAttribute(HIDDEN_ATTR)) {
            row.removeAttribute(HIDDEN_ATTR);
          }
        }
      };


      const runRewind = async (seq, notice, fromTurn = null) => {
        if (state.disposed) return false;
        if (state.busy) {
          notice(tr('notice.busy'));
          return false;
        }
        state.busy = true;
        try {
          const result = await postJson(INPLACE_ROUTE, { sessionId, seq });
          if (state.disposed) return true;
          if (Array.isArray(result.hiddenTurns) && result.hiddenTurns.length > 0) {
            for (const turn of result.hiddenTurns) {
              if (Number.isInteger(turn)) state.hiddenTurns.add(turn);
            }
          } else if (Number.isInteger(result.hiddenFromTurn)) {
            state.hiddenTurns = new Set([result.hiddenFromTurn]);
          }
          state.cutsRequest++;
          applyHiding();
          if (!setComposer(result.prompt)) notice(tr('notice.partial'));
          return true;
        } catch (error) {
          const code = error !== null && typeof error === 'object' ? error.code ?? null : null;
          if (code === 'not-on-surface') {
            // Already withdrawn by an earlier rewind: hide the row and say so,
            // instead of reporting a failure the user cannot act on.
            const turn = Number.isInteger(fromTurn) ? fromTurn : null;
            if (Number.isInteger(turn)) {
              state.hiddenTurns.add(turn);
              applyHiding();
            }
            notice(tr('notice.already'));
            return true;
          }
          notice(error instanceof Error && error.message !== '' ? error.message : tr('notice.failed'));
          return false;
        } finally {
          state.busy = false;
          schedule();
        }
      };

      const notice = (text) => {
        // A transient status line pinned to the chat, so a failure is visible.
        let tag = document.querySelector('[data-chat-rewind-notice]');
        if (tag === null) {
          tag = document.createElement('div');
          tag.setAttribute('data-chat-rewind-notice', '');
          tag.style.cssText = [
            'position:fixed',
            'left:50%',
            'bottom:96px',
            'transform:translateX(-50%)',
            'z-index:70',
            'padding:4px 10px',
            'border-radius:999px',
            'background:var(--dsw-alias-bg-base,#fff)',
            'border:1px solid var(--dsw-alias-border-l2)',
            'color:var(--dsw-alias-label-primary)',
            'font-family:var(--dsw-font-family)',
            'font-size:11px',
            'box-shadow:0 8px 20px rgba(0,0,0,.16)',
          ].join(';');
          document.body.appendChild(tag);
        }
        tag.textContent = text;
        window.clearTimeout(notice.timer);
        notice.timer = window.setTimeout(() => {
          try {
            tag.remove();
          } catch {
            /* already gone */
          }
        }, 4200);
      };

      const turnOfRow = (row) => {
        const own = Number(row.getAttribute('data-chat-turn') ?? NaN);
        if (Number.isInteger(own)) return own;
        const holder = typeof row.closest === 'function' ? row.closest('[data-chat-turn]') : null;
        const inherited = Number(holder?.getAttribute('data-chat-turn'));
        return Number.isInteger(inherited) ? inherited : undefined;
      };

      const updateButton = (button, editMode) => {
        if (button.dataset.mode === String(editMode)) return;
        button.dataset.mode = String(editMode);
        button.title = editMode ? tr('message.editTitle') : tr('message.title');
        button.setAttribute('aria-label', button.title);
        button.innerHTML = [
          '<svg viewBox="0 0 24 24" width="16" height="16" fill="none"',
          ' stroke="currentColor" stroke-width="1.8" stroke-linecap="round"',
          ' stroke-linejoin="round" aria-hidden="true" focusable="false">',
          editMode
            ? '<path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />'
            : '<path d="M9 14 4 9l5-5" /><path d="M4 9h9.5a6 6 0 0 1 6 6v.5" />',
          '</svg>',
        ].join('');
      };

      const inject = () => {
        if (state.disposed) return;
        for (const row of state.buttons.keys()) if (!row.isConnected) state.buttons.delete(row);
        const rows = Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]'));
        for (const row of rows) {
          const turn = turnOfRow(row);
          if (!Number.isInteger(turn)) continue;
          const seq = state.turnToSeq.get(turn);
          if (seq === undefined || seq === null) continue;
          const existingButton = row.querySelector('[data-chat-rewind-btn]');
          if (existingButton !== null) {
            updateButton(existingButton, state.activeTurns.has(turn));
            continue;
          }
          // Always host the control in its own container at the end of the row.
          // The official action row only paints on hover, so putting the control
          // there made it invisible until the pointer was over the message.
          // The control belongs on the official action line, right of the copy
          // button. That line is laid out by hashed class names, but its
          // `[data-clock]` marker is stable. It also paints only on hover, so the
          // line is pinned visible below — which puts this control and the shipped
          // icons on screen together, without needing a hover.
          const actions = row.querySelector('[data-clock]');
          let anchor = actions;
          if (anchor === null || anchor === undefined) {
            const hostParent = row.querySelector('[data-slot="conversation.chat.node"]') ?? row;
            anchor = document.createElement('div');
            anchor.setAttribute('data-chat-rewind-host', '');
            anchor.className = 'dshChatRewindHost';
            hostParent.appendChild(anchor);
          } else if (!anchor.classList.contains('dshChatRewindPersistent')) {
            anchor.classList.add('dshChatRewindPersistent');
          }
          const button = document.createElement('button');
          button.type = 'button';
          button.setAttribute('data-chat-rewind-btn', '');
          const editMode = state.activeTurns.has(turn);
          updateButton(button, editMode);
          button.style.cssText = [
            'display:inline-flex',
            'align-items:center',
            'justify-content:center',
            'flex:none',
            'width:20px',
            'height:20px',
            'padding:0',
            'margin-inline-start:2px',
            'border:0',
            'border-radius:4px',
            'background:transparent',
            'cursor:pointer',
            // The action row is hover-gated; without this the first click only
            // entered the hover state and the second one fired.
            'pointer-events:auto',
            'color:var(--dsw-alias-label-secondary, currentColor)',
            'line-height:0',
            'vertical-align:middle',
          ].join(';');
          button.addEventListener('mouseenter', () => {
            button.style.background = 'var(--dsw-alias-interactive-bg-hover)';
          });
          button.addEventListener('mouseleave', () => {
            button.style.background = 'transparent';
          });
          button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            void runRewind(seq, notice, turn);
          });
          anchor.appendChild(button);
          state.buttons.set(row, button);
        }
      };

      const schedule = () => {
        if (state.disposed || state.scheduled !== 0) return;
        state.scheduled = window.setTimeout(() => {
          state.scheduled = 0;
          try {
            inject();
            applyHiding();
          } catch (error) {
            warn(error);
          }
          // A message sent after the last fetch has no target yet: re-read the
          // candidate map (throttled) so the newest row gets a control too.
          try {
            const unmapped = Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')).some(
              (row) => row.querySelector('[data-chat-rewind-btn]') === null,
            );
            if (unmapped && Date.now() - candidatesAt > 1500) void loadCandidates();
          } catch {
            /* ignore */
          }
        }, 120);
      };

      let candidatesAt = 0;
      const loadCandidates = async () => {
        if (state.disposed) return;
        candidatesAt = Date.now();
        const requestId = ++state.candidatesRequest;
        try {
          const value = await postJson(CANDIDATES_ROUTE, { sessionId });
          if (state.disposed || requestId !== state.candidatesRequest) return;
          window.clearTimeout(state.refreshTimer);
          state.refreshTimer = 0;
          if (Number.isInteger(value.activeTurn)) {
            state.refreshTimer = window.setTimeout(loadCandidates, 2000);
          }
          const next = new Map();
          const active = new Set();
          for (const candidate of Array.isArray(value.turns) ? value.turns : []) {
            if (!Number.isInteger(candidate?.turn) || !Number.isInteger(candidate?.userSeq)) continue;
            next.set(candidate.turn, candidate.userSeq);
            if (candidate.edit === true) { active.add(candidate.turn); }
          }
          state.turnToSeq = next; state.activeTurns = active;
          schedule();
        } catch {
          /* the bridge simply stays empty */
        }
      };

      const loadCuts = async () => {
        const requestId = ++state.cutsRequest;
        try {
          const value = await postJson(CUTS_ROUTE, { sessionId });
          if (state.disposed || requestId !== state.cutsRequest) return;
          if (Array.isArray(value.hiddenTurns)) {
            state.hiddenTurns = new Set(value.hiddenTurns.filter((turn) => Number.isInteger(turn)));
          } else if (Number.isInteger(value.hiddenFromTurn)) {
            state.hiddenTurns = new Set([value.hiddenFromTurn]);
          }
          applyHiding();
        } catch {
          /* ignore */
        }
      };

      try {
        state.observer = new window.MutationObserver(() => {
          schedule();
        });
        state.observer.observe(document.body, { childList: true, subtree: true });
      } catch {
        state.observer = null;
      }
      void loadCandidates();
      void loadCuts();
      schedule();
      return {
        /** Re-read the cut and the candidate map after an external rewind. */
        refresh() {
          if (state.refreshTimer) return;
          state.refreshTimer = window.setTimeout(loadCandidates, 100);
        },
        dispose() {
          state.disposed = true;
          try {
            state.observer?.disconnect();
          } catch {
            /* ignore */
          }
          window.clearTimeout(state.scheduled);
          window.clearTimeout(state.refreshTimer);
          document.querySelectorAll(`[${HIDDEN_ATTR}]`).forEach(row => row.removeAttribute(HIDDEN_ATTR));
          document.querySelectorAll('.dshChatRewindPersistent').forEach(row => row.classList.remove('dshChatRewindPersistent'));
          document.querySelectorAll('[data-chat-rewind-host]').forEach(row => row.remove());
          for (const button of state.buttons.values()) {
            try {
              button.remove();
            } catch {
              /* ignore */
            }
          }
          state.buttons.clear();

          try {
            document.querySelector('[data-chat-rewind-notice]')?.remove();
          } catch {
            /* ignore */
          }
        },
      };
    }

    /**
     * @param {object} ctx DSH Cordis client context.
     */
    function apply(ctx) {
      if (jsx === null || jsxs === null || React === null) return;
      if (typeof React.useState !== 'function'
        || typeof React.useRef !== 'function'
        || typeof React.useEffect !== 'function') return;

      try {
        installStyle();
      } catch {
        /* a missing <head> only costs styling */
      }

      let boundTranslate = null;
      const tr = (key, params) => {
        if (boundTranslate !== null) {
          try {
            return boundTranslate(key, params);
          } catch {
            /* fall back to the bundled dictionaries */
          }
        }
        return localMessage(key, params);
      };

      try {
        ctx.inject(['locale'], (scope) => {
          try {
            scope.effect(() => scope.locale.register(NS, { zh, en }), 'chat-rewind: dictionaries');
            const bound = scope.locale.bind(NS);
            if (typeof bound === 'function') boundTranslate = bound;
          } catch {
            /* bundled dictionaries remain in charge */
          }
        });
      } catch {
        /* the locale service is optional */
      }

      // `ctx` is handed to the components so they can reach `sessions` /
      // `uiWorkspace` lazily: resolving them at registration time would pin a
      // service instance that a plugin reload has already replaced.
      const component = (props) => jsx(TurnRewind, { ...props, ctx, tr });

      try {
        ctx.inject(['slots'], (scope) => {
          try {
            scope.slots.inject(SLOT_NAME, () => scope.slots.register({
              name: SLOT_NAME,
              id: PLUGIN_ID,
              order: -1,
              inject: () => ({ tr }),
            }, component));
          } catch (error) {
            warn(error);
          }
        });
      } catch (error) {
        warn(error);
      }
    }

    function warn(error) {
      try {
        // eslint-disable-next-line no-console
        console.warn('[dsh-chat-rewind]', error);
      } catch {
        /* nothing else to do */
      }
    }

    exports.apply = apply;
    /** The Chat turn-tail slot is the only service this plugin needs. */
    exports.inject = [];
    return module.exports;
  },
});
})();
