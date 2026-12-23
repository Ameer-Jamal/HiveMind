import { agents, type Agent, type Config, type TaskInput } from "./config.js";
import { bedrockBlocker } from "./bedrock.js";
import { planRoute } from "./routing-plan.js";
import { route } from "./routing.js";
import { pacedModel, quotaPacing } from "./pacing.js";
import type { Store } from "./store.js";
import { subscriptionAuthenticated } from "./usage.js";

/** Cached routing preview. This code has no Bedrock invocation path. */
export function previewRoute(
  store: Store,
  config: Config,
  task: TaskInput,
  request: { urgentCompanyWork: boolean; claudeLow: boolean },
  now = Date.now(),
) {
  const available = subscriptionAuthenticated(store);
  const usage = Object.fromEntries(
    agents.map((agent) => [agent, store.usage(agent)]),
  );
  const emergency = task.bedrockEmergency;
  const previewTask: TaskInput = {
    ...task,
    ...(request.urgentCompanyWork || emergency
      ? {
          bedrockEmergency: {
            companyWork: true,
            claudeLow: request.claudeLow || emergency?.claudeLow,
          },
        }
      : {}),
  };
  const excluded: Agent[] =
    !task.prefer && previewTask.bedrockEmergency?.claudeLow ? ["claude"] : [];
  const pacing = quotaPacing(store, config, now);
  let liveAgent: Agent | undefined;
  try {
    liveAgent = route(
      previewTask,
      config,
      usage,
      available,
      excluded,
      now,
      pacing,
    ).agent;
  } catch {
    // The shadow plan supplies reasons without echoing task text.
  }
  const plan = planRoute({
    config,
    task: {
      ...task,
      capabilityReason: task.capabilityReason ? "specified in task" : undefined,
    },
    usage: Object.values(usage).filter((item) => item !== undefined),
    available,
    excluded,
    now,
    liveAgent,
  });
  const codex = store.usage("codex");
  const claude = store.usage("claude");
  const blocker = bedrockBlocker(store, config, previewTask, now, available);
  const blockers = [
    ...(blocker ? [blocker] : []),
    ...(liveAgent ? ["Use the eligible subscription route."] : []),
  ];
  const resets = [codex, claude].flatMap((item) =>
    [item?.resetsAt, item?.blockedUntil].filter(
      (time): time is number => time !== undefined && time > now,
    ),
  );
  return {
    ...plan,
    pacingEnabled: config.pacing.enabled,
    pacing,
    liveModel: liveAgent
      ? (pacedModel(liveAgent, config, task, pacing) ??
        task.model ??
        config.agents[liveAgent].model ??
        null)
      : null,
    basedOn:
      "cached subscription signals; task prerequisites are checked at dispatch",
    nextObservedResetAt: resets.length ? Math.min(...resets) : null,
    bedrock: {
      mode: "preview_only",
      configuredForLiveUse: config.bedrock?.enabled === true,
      authorizedByTask: task.bedrockEmergency?.companyWork === true,
      worthConsidering: blockers.length === 0,
      blockers,
      requiredForLiveUse: [
        "Configured AWS identity and Bedrock model",
        "Explicit authorization for this job",
      ],
    },
  };
}
