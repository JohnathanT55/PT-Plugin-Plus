/**
 * Serializes page-context messages and makes a stale unmount clear a no-op.
 * A route can unmount and mount again in the same tick; the old clear must not
 * delete the replacement registration.
 */
export function createMcpPageContextLifecycle<T>(
  send: (message: T) => Promise<void> | void,
  key: (message: T) => string = () => "__default__",
) {
  const revisions = new Map<string, number>();
  let queue = Promise.resolve();

  const enqueue = (work: () => Promise<void> | void) => {
    queue = queue.then(work).catch(() => undefined);
    return queue;
  };

  const nextRevision = (message: T) => {
    const target = key(message);
    const revision = (revisions.get(target) ?? 0) + 1;
    revisions.set(target, revision);
    return { target, revision };
  };

  return {
    set(message: T) {
      nextRevision(message);
      return enqueue(() => send(message));
    },
    clear(message: T) {
      const { target, revision } = nextRevision(message);
      return enqueue(() => (revisions.get(target) === revision ? send(message) : undefined));
    },
  };
}
