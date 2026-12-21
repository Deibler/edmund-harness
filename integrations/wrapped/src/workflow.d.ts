export const meta: { name: string; phases: string[] };
export function runWorkflow<
  R,
  A,
  F,
  V,
  D extends { stop: boolean; followUp: A | null },
  S,
  I,
  O,
>(host: {
  phase: (name: string) => void;
  agent: {
    study: () => Promise<R>;
    direct: (research: R) => Promise<A[]>;
    investigate: (assignment: A, index: number) => Promise<F>;
    verify: (finding: F, index: number) => Promise<V>;
    resolve: (research: R, branches: V[], more: boolean) => Promise<D>;
    write: (research: R, decision: D, branches: V[]) => Promise<S>;
    illustrate: (story: S) => Promise<I>;
    inspect: (story: S, images: I, research: R, decision: D, branches: V[]) => Promise<O>;
  };
}): Promise<O>;
