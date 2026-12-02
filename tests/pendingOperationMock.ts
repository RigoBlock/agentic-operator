import { PendingOperation, type PendingSimulation } from "../src/services/pendingOperation.js";

export interface MockPendingOperationNamespace {
  records: Map<string, PendingSimulation>;
  namespace: {
    idFromString(id: string): string;
    get(id: string): PendingOperation;
  };
}

export function createMockPendingOperationNamespace(): MockPendingOperationNamespace {
  const records = new Map<string, PendingSimulation>();
  const durables = new Map<string, PendingOperation>();
  return {
    records,
    namespace: {
      idFromString: (id) => id,
      get: (id) => {
        const existing = durables.get(id);
        if (existing) return existing;
        let queue = Promise.resolve();
        const state = {
          storage: {
            get: async () => records.get(id),
            put: async (_key: string, value: PendingSimulation) => { records.set(id, value); },
            delete: async () => { records.delete(id); },
            setAlarm: async () => undefined,
          },
          blockConcurrencyWhile: <T>(callback: () => Promise<T>): Promise<T> => {
            const result = queue.then(callback);
            queue = result.then(() => undefined, () => undefined);
            return result;
          },
        };
        const durable = new PendingOperation(state as any);
        durables.set(id, durable);
        return durable;
      },
    },
  };
}
