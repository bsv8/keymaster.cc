import { defineWorkerRequestRoute, parseChainFeePolicy, type BsvNetwork, type ChainFeePolicies, type CoordinatorClientRequest } from "@keymaster/contracts";

type Request = Extract<CoordinatorClientRequest, { kind: "chain.fee-policy.update" | "chain.fee-policy.reset" }>;

/** 只改变用户明确指定的网络。持久化成功之后才发布新费率。 */
export function createFeePolicyRoute(ports: {
  network(): BsvNetwork;
  runGeneration(): string;
  overrides(): Partial<ChainFeePolicies>;
  commit(policies: Partial<ChainFeePolicies>): Promise<void>;
}, changed: () => void) {
  return defineWorkerRequestRoute<Request>({
    kinds: ["chain.fee-policy.update", "chain.fee-policy.reset"],
    policy: () => ({ scheduling: "serial", validateEpoch: true }),
    async execute(request, { requestId }) {
      let next = { ...ports.overrides() };
      if (request.kind === "chain.fee-policy.update") {
        next[ports.network()] = parseChainFeePolicy(request.policy);
      } else if (request.network === undefined) {
        next = {};
      } else if (request.network === "main" || request.network === "test") {
        delete next[request.network];
      } else {
        return { requestId, runGeneration: ports.runGeneration(), ack: { status: "validation-error", message: "Invalid network" } };
      }
      await ports.commit(next);
      changed();
      return { requestId, runGeneration: ports.runGeneration(), ack: { status: "accepted" } };
    },
  });
}
