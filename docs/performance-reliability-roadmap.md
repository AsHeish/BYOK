# Performance and reliability roadmap

Reviewed 25 December 2026 against version 3.0.0 on branch `OptimizedBuild`, including uncommitted changes. All 434 tests passed at review time.

## Status

Items 1 to 3 are implemented. The sections below describe the code before those changes.

- **1, retries:** done as described. Jev's field-text helper and **Test connection** still do not retry.
- **2, observation:** elements are capped to what the prompt can hold and positioned once each. At 10,009 nodes an observation fell from about 650-800 ms to about 300 ms, and at 25,009 nodes from about 1.9 s to 0.8-0.9 s, so the 200 ms target is **not yet met**. Per-action observations remain, because later actions in a batch are bound to them.
- **3, loops:** done, with a warning on the third identical proposal and a stop on the fifth. Parallel workers are not covered.

## Priorities

| # | Change | Improves | Effort |
|---|---|---|---|
| 1 | Retry model requests on 429, 5xx and network errors | Reliability | Small |
| 2 | Stop building a full observation where it is not needed, and cap the elements processed | Speed | Small to medium |
| 3 | Detect repeated no-progress actions in the LLM loop | Reliability, cost | Small |
| 4 | Wait for a target to stop moving before clicking it | Reliability | Small |
| 5 | Request schema-constrained output where the provider supports it | Reliability, speed | Medium |
| 6 | Persist run checkpoints | Reliability | Medium |
| 7 | Add an outcome benchmark and CI | Makes every other item measurable | Medium |
| 8 | Record and replay successful tasks | Speed, cost on repeat tasks | Large |
| 9 | Optional trusted input through `chrome.debugger` | Reliability on strict sites | Large |

Start item 7 early with a handful of tasks, so items 2 to 5 can be compared before and after.

## What is already in line with other tools

Keep these: stable element IDs, stale-target guards, occlusion hit-testing, evidence-based settlement waits, evidence-backed completion checks, prompt-cache-friendly message order, the Jev fast path, and screenshot fallback after repeated failures.

## Measured: observation cost

The built `content.js` was run in headless Edge on synthetic pages (rows of text, link, button and input). Values are the median of 5 calls on one development machine and exclude extension messaging. Real pages will differ.

| DOM nodes | Elements returned | One observation | One settlement sample | Element JSON |
|---|---|---|---|---|
| 509 | 300 | 36 ms | 3 ms | 57 KB |
| 2,509 | 1,500 | 182 ms | 9 ms | 289 KB |
| 10,009 | 6,000 | 899 ms | 39 ms | 1.1 MB |
| 25,009 | 15,000 | 1,945 ms | 119 ms | 2.9 MB |

The model never sees most of this. `formatObservation` in [prompts.ts](../src/background/prompts.ts) trims the observation to the token budget (16,000 characters by default).

## Recommendations

### 1. Retry transient model errors

**Today:** [modelClient.ts](../src/background/modelClient.ts) retries timeouts (immediately, up to four attempts) and two compatibility downgrades. A 429, 500, 529 or dropped connection fails the run, and the user has to choose **Continue from this page**.

**Elsewhere:** Anthropic's SDKs [retry connection errors, timeouts, 408, 409, 429 and 5xx](https://platform.claude.com/docs/en/api/errors), honor `retry-after` and `x-should-retry`, and otherwise back off exponentially from 0.5 to 8 seconds.

**Do:**
- Apply the same rule in the request loop, with jitter and an attempt limit.
- Keep the wait cancellable by Stop, and show it in chat like the timeout retry.
- Do not keep retrying a 429 that has no `retry-after` and reports a spending limit.

Retrying here is safe for the page: no action runs until a response arrives. A retried request may be billed again.

### 2. Make observation cheaper

**Today:** every successful action returns a full `observePage()` result (`withFreshObservation` in [actions.ts](../src/content/actions.ts)), and the next step observes again after settlement. On a large page a 10-action batch can pay this cost about 11 times. [domMap.ts](../src/content/domMap.ts) also computes details and a fingerprint for every visible element, including off-screen ones the prompt will drop.

**Do, in this order:**
1. Profile one observation to see which part dominates (element details, readable text or DOM walking). This was not profiled.
2. Between actions in a batch, return only what the caller reads: document ID, URL, form state and the target. Check the Jev path first, which reuses the full observation.
3. Rank elements by viewport distance and cap them before building details. Keep the total count. Keep radios and checkboxes in the priority group, as the prompt lists them first.
4. Walk the DOM once per observation and pass the result to the form-state, text and element functions.

**Proposed target:** under 200 ms at 10,000 nodes.

### 3. Detect loops in the LLM planner

**Today:** repeated fills, selects and drags are skipped, and two failed steps trigger a screenshot. The unchanged-state check (`progressKey` in [index.ts](../src/background/index.ts)) is used by Jev only. Clicks or scrolls that "succeed" without changing anything can run until `maxSteps`.

**Do:** apply the same key in the LLM loop. After 2 repeats, tell the model the page did not change and attach a screenshot. After about 4, stop and ask the user (or report a partial result in autonomous mode).

### 4. Check that the target is stable

**Today:** actions check identity, visibility, enabled state and occlusion. The frame-based wait runs after the action, so a control that is still sliding or animating can be clicked at a stale position.

**Elsewhere:** [Playwright's actionability checks](https://playwright.dev/docs/actionability) require an element to keep the same bounding box for two consecutive animation frames before clicking.

**Do:** compare the bounding box across two frames before the hit test, with a short deadline so endlessly animating controls still work.

### 5. Use schema-constrained output

**Today:** requests ask for `json_object`, which guarantees valid JSON at most, not the action shape. A bad reply costs another full step.

**Elsewhere:** [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) constrains completed, non-refusal output to a supplied JSON Schema. [Claude offers the same](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) with rare exceptions documented.

**Do:** send a strict `json_schema` for the action format, and fall back to `json_object` when the endpoint rejects it, using the existing compatibility-retry pattern. Keep validating the reply, and handle refusals and truncated output.

### 6. Persist run checkpoints

**Today:** the resume checkpoint is a variable in the service worker. If the worker restarts, the run is marked `interrupted` and starts over.

**Elsewhere:** Chrome warns that [global variables are lost when a service worker shuts down](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) and recommends storage.

**Do:** save requirements, evidence, findings and the tab ID after each step (`chrome.storage.session` covers worker restarts). Record an action before running it and its result after, so a resume never repeats a send whose outcome is unknown.

### 7. Measure outcomes

**Today:** unit tests are thorough, but the repository has no CI workflow, linter, browser end-to-end test or task benchmark.

**Elsewhere:** web agents are judged on task success. [WebCanvas](https://arxiv.org/abs/2406.12373), for example, checks key intermediate states instead of exact click paths.

**Do:**
- Add CI that runs typecheck, tests and build.
- Write 20 to 30 tasks against local fixture pages with a code check for each outcome: forms, pagination, lazy loading, overlays, shadow DOM, a large table.
- Record success rate, steps, median and p95 step time, tokens and cost. Use a real model for benchmarks and a scripted model server for CI.
- Fix the test failure when Vitest is run from a lowercase drive path (`c:\`).

Splitting [index.ts](../src/background/index.ts) (about 5,200 lines) into the planner loop, Jev loop, action execution and tab handling would make items 3 and 6 safer to change.

### 8. Replay successful tasks

**Elsewhere:** [Stagehand](https://docs.stagehand.dev/v4/best-practices/caching) replays a cached action without a model call and falls back to inference when the selector no longer resolves. Its managed cache needs Browserbase, so this would have to be built locally. Skyvern is reported to [cache runs as scripts with an agent fallback](https://dev.to/stevengonsalvez/browser-tools-for-ai-agents-part-2-the-framework-wars-browser-use-stagehand-skyvern-4gn) (third-party write-up).

**Do:** offer "Save as repeatable task". Store each step's role, accessible name and context rather than the element ID. Replay through the existing guards and hand back to the planner on any mismatch. Do not store form values or secrets, and keep form approval on.

### 9. Trusted input (optional)

**Today:** input is synthetic DOM events, which some sites ignore (the README notes this for drag and drop).

**Option:** the [`chrome.debugger` API](https://developer.chrome.com/docs/extensions/reference/api/debugger) gives access to CDP `Input` and `Accessibility`.

**Cost:** Chrome shows a warning bar in every window while attached. As far as I know, `debugger` also cannot be an optional permission (not checked in this review), so it may need a separate build. Do this only if the benchmark shows real failures from synthetic input.

## Not recommended now

- **A separate planner and validator model for every step.** Skyvern and [Nanobrowser](https://deepwiki.com/sriakula1/nanobrowser) are described this way (third-party sources), but it adds model calls. Completion is already validated here.
- **Model-written browser code.** [browser-use 1.0](https://github.com/browser-use/browser-use/blob/main/browser_use/agent/service.py) moved to running model-written Python cells. That would bypass this extension's per-action validation and guards.
- **Observation diffs to save tokens.** Each request sends only the current observation, so the model has no earlier one to apply a diff to.

## Limits of this review

The review covered the main loop, model client, observation, settlement and action guards. Parallel workers, side-panel rendering and PDF handling were not examined. Only observation cost was measured; the other findings come from reading the code.
