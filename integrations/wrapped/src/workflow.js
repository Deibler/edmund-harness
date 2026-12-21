// This is the entire orchestration surface. Only the host has I/O capabilities.
// No prompt can choose a model, inject a callable, change audience, or deliver.
export const meta = {
  name: "wrapped",
  phases: ["Study", "Direct", "Investigate", "Resolve", "Write", "Illustrate", "Inspect"],
};

async function pipeline(items, ...stages) {
  const pending = items.map(async (item, index) => {
    let result = item;
    for (const stage of stages) result = await stage(result, index);
    return result;
  });
  // Wait for running siblings to release their tools and save their results
  // even if one branch fails. Keep input order regardless of completion order.
  const results = await Promise.allSettled(pending);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return results.map((result) => result.value);
}

export async function runWorkflow({ phase, agent }) {
  phase("Study");
  const research = await agent.study();
  phase("Direct");
  const assignments = await agent.direct(research);
  phase("Investigate");
  const branches = await pipeline(assignments, agent.investigate, agent.verify);
  phase("Resolve");
  let decision = await agent.resolve(research, branches, true);
  if (decision.followUp) {
    const further = await agent.investigate(decision.followUp, branches.length);
    branches.push(await agent.verify(further, branches.length));
    phase("Resolve");
    decision = await agent.resolve(research, branches, false);
  }
  if (decision.stop) throw new Error("Edmund found too little reliable material for this audience.");
  phase("Write");
  const story = await agent.write(research, decision, branches);
  phase("Illustrate");
  const images = await agent.illustrate(story);
  phase("Inspect");
  return agent.inspect(story, images, research, decision, branches);
}
