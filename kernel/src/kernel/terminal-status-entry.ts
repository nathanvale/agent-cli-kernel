export type StatusHandle = {
  readonly working: (report?: {
    readonly message?: string;
    readonly progress?: number;
  }) => void;
  readonly blocked: (report: {
    readonly kind: "question" | "auth" | "permission";
    readonly message?: string;
  }) => void;
  readonly span: (segment: string) => StatusHandle;
  readonly clear: () => void;
};

const inert: StatusHandle = Object.freeze({
  working: () => undefined,
  blocked: () => undefined,
  span: () => inert,
  clear: () => undefined,
});

export function terminalStatus(context: {
  readonly signal: AbortSignal;
}): StatusHandle;
export function terminalStatus(): StatusHandle {
  return inert;
}
