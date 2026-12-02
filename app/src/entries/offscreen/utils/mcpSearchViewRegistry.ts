import { sanitizeMcpPageState, type IMcpPageState } from "../../shared/mcpPageState.ts";
import type {
  IMcpSearchViewApplyMessage,
  IMcpSearchViewApplyResult,
  IMcpSearchViewPatch,
  IMcpSearchViewResolveResult,
  IMcpSearchViewTarget,
  McpSearchViewUpdate,
} from "../../shared/mcpSearchView.ts";

type SearchViewPort = Pick<chrome.runtime.Port, "postMessage" | "onMessage" | "onDisconnect">;
type Pending = {
  jobId?: string;
  finish: (result: IMcpSearchViewApplyResult) => void;
};
type SearchView = {
  port: SearchViewPort;
  state: IMcpPageState;
  filters?: IMcpSearchViewTarget["filters"];
  pending: Map<number, Pending>;
};

function visibleSearchState(value: unknown) {
  const state = sanitizeMcpPageState(value);
  return state?.visible === true && state.route === "SearchEntity" ? state : undefined;
}

/** Each connection belongs to one mounted options page, never to a global active tab. */
export function createMcpSearchViewRegistry(timeoutMs = 4_000) {
  const views = new Map<string, SearchView>();
  let nextRequestId = 0;

  function attach(port: SearchViewPort) {
    let instanceId: string | undefined;
    let view: SearchView | undefined;
    port.onMessage.addListener((raw: McpSearchViewUpdate) => {
      if (!raw || typeof raw !== "object") return;
      if (raw.kind === "state") {
        if (typeof raw.instanceId !== "string" || !/^[\w-]{1,100}$/.test(raw.instanceId)) return;
        if (instanceId && instanceId !== raw.instanceId) return;
        const state = visibleSearchState(raw.state);
        if (!state) return;
        if (!view) {
          if (views.has(raw.instanceId)) return;
          instanceId = raw.instanceId;
          view = { port, state, filters: raw.filters, pending: new Map() };
          views.set(instanceId, view);
        } else {
          view.state = state;
          view.filters = raw.filters;
        }
      } else if (raw.kind === "applied" && view && instanceId) {
        const execution = view.pending.get(raw.requestId);
        if (!execution) return;
        const state = visibleSearchState(raw.state);
        if (!state || state.jobId !== execution.jobId || view.state.jobId !== execution.jobId) {
          execution.finish({ status: "conflict", instanceId });
        } else {
          view.state = state;
          execution.finish({ status: "applied", instanceId, state });
        }
      }
    });
    port.onDisconnect.addListener(() => {
      if (instanceId && view && views.get(instanceId) === view) views.delete(instanceId);
      for (const entry of view?.pending.values() ?? []) entry.finish({ status: "not_open", instanceId });
    });
  }

  function resolve(input: { instanceId?: string; jobId?: string }): IMcpSearchViewResolveResult {
    if (input.instanceId) {
      const view = views.get(input.instanceId);
      if (!view) return { status: "not_open" };
      if (input.jobId !== undefined && view.state.jobId !== input.jobId) return { status: "conflict" };
      return {
        status: "found",
        target: { instanceId: input.instanceId, jobId: view.state.jobId, state: view.state, filters: view.filters },
      };
    }
    const candidates = [...views.entries()].filter(
      ([, view]) => input.jobId === undefined || view.state.jobId === input.jobId,
    );
    if (!candidates.length) return { status: "not_open" };
    if (candidates.length !== 1) return { status: "ambiguous" };
    const [instanceId, { state, filters }] = candidates[0];
    return { status: "found", target: { instanceId, jobId: state.jobId, state, filters } };
  }

  function apply(target: IMcpSearchViewTarget, patch: IMcpSearchViewPatch): Promise<IMcpSearchViewApplyResult> {
    const { instanceId, jobId } = target;
    const view = views.get(instanceId);
    if (!view) return Promise.resolve({ status: "not_open", instanceId });
    if (view.state.jobId !== jobId) return Promise.resolve({ status: "conflict", instanceId });
    if (view.pending.size) return Promise.resolve({ status: "conflict", instanceId });
    const requestId = ++nextRequestId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish({ status: "timeout", instanceId }), timeoutMs);
      function finish(result: IMcpSearchViewApplyResult) {
        clearTimeout(timer);
        view!.pending.delete(requestId);
        resolve(result);
      }
      view.pending.set(requestId, { jobId, finish });
      try {
        const message: IMcpSearchViewApplyMessage = { kind: "apply", requestId, jobId, patch };
        view.port.postMessage(message);
      } catch {
        finish({ status: "not_open", instanceId });
      }
    });
  }

  return { attach, resolve, apply };
}
