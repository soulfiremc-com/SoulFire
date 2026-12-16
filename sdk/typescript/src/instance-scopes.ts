import { Effect } from "effect";

interface InstanceState {
  references: number;
  deletions: number;
  deleted: boolean;
  readonly waiters: Set<() => void>;
}

export interface InstanceScope {
  readonly deleted: boolean;
  readonly awaitPendingDeletion: Effect.Effect<void>;
  release: () => void;
}

// Share confirmed deletions across handles without retaining inactive instances.
export class InstanceScopes {
  readonly #states = new Map<string, InstanceState>();

  #state(id: string): InstanceState {
    let state = this.#states.get(id);
    if (!state) {
      state = { references: 0, deletions: 0, deleted: false, waiters: new Set() };
      this.#states.set(id, state);
    }
    return state;
  }

  #prune(id: string, state: InstanceState) {
    if (state.references === 0 && state.deletions === 0 && this.#states.get(id) === state)
      this.#states.delete(id);
  }

  public acquire(id: string): InstanceScope {
    const state = this.#state(id);
    state.references++;
    let active = true;
    return {
      get deleted() {
        return state.deleted;
      },
      awaitPendingDeletion: Effect.gen(function* () {
        while (!state.deleted && state.deletions > 0) {
          yield* Effect.callback<undefined>((resume) => {
            const notify = () => {
              resume(Effect.undefined);
            };
            if (state.deleted || state.deletions === 0) notify();
            else state.waiters.add(notify);
            return Effect.sync(() => {
              state.waiters.delete(notify);
            });
          });
        }
      }),
      release: () => {
        if (!active) return;
        active = false;
        state.references--;
        this.#prune(id, state);
      },
    };
  }

  public beginDeletion(id: string): (deleted: boolean) => void {
    const state = this.#state(id);
    state.deletions++;
    let pending = true;
    return (deleted) => {
      if (!pending) return;
      pending = false;
      state.deleted ||= deleted;
      state.deletions--;
      if (state.deleted || state.deletions === 0) {
        for (const notify of state.waiters) notify();
        state.waiters.clear();
      }
      this.#prune(id, state);
    };
  }
}
