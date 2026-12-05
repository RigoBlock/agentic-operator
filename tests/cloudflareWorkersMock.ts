export class RpcTarget {}
export class WorkerEntrypoint {}
export class DurableObject {
  constructor(public ctx: unknown, public env: unknown) {}
}
export class WorkflowEntrypoint {}

export const tracing = {
  startActiveSpan(_name: string, run: (span: unknown) => unknown) {
    return run({ isTraced: false, setAttribute() {}, end() {} });
  },
  getActiveSpan() {
    return undefined;
  },
};
