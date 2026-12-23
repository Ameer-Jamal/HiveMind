# Advanced usage

Optional features for people who want more control. None are needed to get started; see the [README](../README.md) first.

## Recover work after a timeout

Maintenance attempts default to a five-minute runtime, configurable with `maintenanceTimeoutSeconds`. The global timeout and any task deadline can shorten that window. An expiry while queued means no worker ran.

If an attempt stops, inspect `get TASK_ID` and its `continuation` field. Dispatcher preserves the incremental diff and attempt evidence when available. Review and keep useful progress, then assign only the remaining changes or checks. Use `hivemind dispatch apply TASK_ID --partial` to apply an incomplete patch after review. The command checks that changes were captured and the worker has stopped. It does not mark the task successful.

## Usage report

```sh
hivemind dispatch report          # text tables
hivemind dispatch report --json   # same data as JSON
hivemind dispatch report --open   # open a local dashboard snapshot in your browser
hivemind dispatch report --html > report.html
```

`report` is read-only. It opens the task database read-only and makes no provider or account calls. It does not refresh usage or create configuration. The 24-hour, 7-day, 30-day, and 90-day views show the activity retained in Dispatcher:

- **Assignments:** tasks counted by their final agent, with work types, preflight blocks, and coordinator outcomes. Attempts can span multiple agents for a single task.
- **Coordinator outcomes:** successful `apply` records `applied`. After reviewing a result, use `hivemind dispatch record-outcome TASK_ID accepted` for a finished report or review, `finished_elsewhere` if you took over, or `rejected` if the result was unusable. Delivery acknowledgement only confirms receipt. Older results stay unknown until reviewed.
- **Attempts:** worker runs grouped by agent, provider pool and model, with successes, blocks, unavailable (quota or availability) results, failures and mean duration. The `model source` column shows where the model came from: `observed` (named unambiguously in the worker's structured output), `resolved` (the model passed to the worker CLI), `cli_default` (no model was passed, so the CLI's default is unknown locally) or `unknown`.
- **Current allowance:** the cached usage record for each agent. Source is `provider_reported`, `manual_estimate` (`usage-set`) or `unknown`, with age, remaining percentage and cooldown. Provider-reported windows, such as `5h` and `weekly`, are listed separately. Local attempt counts for 5h, 24h and 7d are dispatcher task counts. They are not quota.

Each attempt stores compact metadata in its task record: agent, pool, requested, resolved and observed model, timing, outcome, routing category and the cached allowance freshness at the start. The report counts retries and sums reported tokens, with a sample count to show how many attempts supplied token data. Records written before this metadata existed are still counted. For those, agent and outcome are recovered from saved artifacts. Model, reported tokens, and pool information are shown when the artifacts establish them. Other records stay unrecorded. The report never shows goals, paths, file lists, summaries, errors, routing text, session IDs or task IDs.

Optional `reportHistory.codex` and `reportHistory.opencode` point to native CLI SQLite stores for historical model coverage. Lookups are read-only and match both the worker session ID and its Dispatcher checkout. Report output contains no direct chats, session IDs, or native history paths.

## Routing preview

`hivemind dispatch route-preview TASK.json` compares the current router with the experimental ranking using cached subscription state. It does not queue tasks or refresh account usage. The preview makes no model calls.

## Budget pacing

Pacing is visible in the report and preview. Set `"pacing": { "enabled": true }` in the private config to use it for live subscription routing. Dispatcher keeps the Codex reserve and compares each fresh window’s remaining percentage with the time left until reset. A pool that is spending ahead of pace is deferred when another eligible worker is available. A configured `agents.AGENT.surplusModel` is used for non-maintenance work only when every available window is fresh and has surplus. Configure it for the same subscription pool. Explicit model or agent choices use the normal override rules.

For a window the provider does not expose, save a fresh balance using `hivemind dispatch budget-set FILE.json`. The example below represents a $200 monthly Claude allowance with $120 left. Replace the sample amounts and timestamps with your own observed balance and period boundaries. Use Unix milliseconds and the account’s actual reset date.

```json
{
  "agent": "claude",
  "windows": [
    {
      "name": "monthly",
      "unit": "usd",
      "allowance": 200,
      "remaining": 120,
      "startedAt": 1793491200000,
      "observedAt": 1795651200000,
      "resetsAt": 1796083200000
    }
  ]
}
```

Each update replaces the agent’s manual windows. An empty array clears them. By default, manual observations age out after 24 hours. Update the balance from the provider before relying on it again. Dispatcher does not assume more money became available after reset or estimate account-wide usage from its own worker runs. Pacing guides routing and model choice, and cannot guarantee a provider or team spending ceiling.

## OpenCode Go allowance

`hivemind dispatch usage-refresh opencode` reads the first-party OpenCode Go allowance endpoint without invoking a model. Set `"opencodeGoUsage": true` to also read it during doctor and worker readiness checks. This sends your OpenCode Go credential to OpenCode's usage endpoint, so it is off by default. The dashboard indicates when allowance is unavailable.
