# BYOK AI Browser Agent

A minimal Manifest V3 Chrome/Edge side-panel extension that runs a bring-your-own-key AI browser agent. The user configures an OpenAI-compatible, Gemini-compatible, Groq, or custom API endpoint, enters a task, and the extension observes the current page, asks the model for one JSON action or a short action batch, executes it, and repeats until done or stopped.

## File Tree

```text
.
|-- index.html
|-- sidepanel.html
|-- package.json
|-- public
|   `-- manifest.json
|-- src
|   |-- background
|   |   |-- chromeAsync.ts
|   |   |-- index.ts
|   |   |-- modelClient.ts
|   |   |-- pdfText.ts
|   |   |-- prompts.ts
|   |   `-- safety.ts
|   |-- content
|   |   |-- actions.ts
|   |   |-- domMap.ts
|   |   |-- index.ts
|   |   `-- settlement.ts
|   |-- sidepanel
|   |   |-- App.tsx
|   |   |-- components
|   |   |   |-- ActionLog.tsx
|   |   |   |-- FileStagingPanel.tsx
|   |   |   |-- SettingsPanel.tsx
|   |   |   |-- TaskRunner.tsx
|   |   |   `-- UsageDashboard.tsx
|   |   |-- main.tsx
|   |   |-- panelWindow.ts
|   |   |-- pdfPages.ts
|   |   `-- styles.css
|   `-- shared
|       |-- defaults.ts
|       |-- fileData.ts
|       |-- ids.ts
|       |-- storage.ts
|       `-- types.ts
|-- tsconfig.json
`-- vite.config.ts
```

## Setup

```bash
npm install
npm run build
```

Then load the extension:

1. Chrome: open `chrome://extensions`.
2. Edge: open `edge://extensions`.
3. Enable Developer mode.
4. Choose **Load unpacked**.
5. Select the generated `dist` folder.
6. Click the extension icon to open the browser's right-side side panel.

Use `Ctrl+Shift+Y` on Windows/Linux or `Command+Shift+Y` on macOS to open the panel from the keyboard.

For local iteration, run `npm run build` after changes and reload the unpacked extension.
Run `npm test` for the focused agent behavior tests.

To increment and build a release, run `npm run bump:build -- patch` (replace `patch` with `minor` or `major` for those increments). You can also provide an explicit higher version, such as `npm run bump:build -- 0.3.0`. Add `--dry-run` to validate and build without changing version files. The script synchronizes `package.json`, `package-lock.json`, and `public/manifest.json`, and restores their prior versions if the build fails.

## Provider Settings

The side-panel settings support:

- `provider`: OpenAI-compatible, Gemini-compatible, Groq, or custom.
- `apiBaseUrl`: defaults to `https://api.openai.com/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`, or `https://api.groq.com/openai/v1`.
- `apiKey`: stored with `chrome.storage.local`.
- `model`: any model name accepted by the configured compatible endpoint.
- The OpenAI-compatible API is selected automatically: `api.openai.com` uses Responses (`/responses`) and other hosts use Chat Completions (`/chat/completions`). A base URL ending in either path selects that API. If the provider rejects a model on the selected endpoint, the request is retried on the other one.
- `maxSteps`: maximum observe/act loop iterations for the LLM planner, default `60`. Jev Fast phases have no numeric navigation limit.
- `observationTokenLimit`: **Observation context tokens**, default `4000`. Approximate budget for the normal page observation, estimated at four characters per token, excluding instructions, findings, and separately requested documents or screenshots.
- `maxActionsPerResponse`: **Max actions per response**, default `10`. Maximum actions accepted and executed from one model JSON response. Batches still stop on failures, stale targets, navigation, or terminal actions.
- Both limits accept positive integers without an application-defined upper ceiling and are saved with AI profiles. Larger values may increase latency, memory use, and API cost; provider context-window and output-token limits still apply.
- `requestTimeoutSeconds`: AI request timeout per attempt, default `60` seconds.
- `promptCacheMode`: `auto` selects cache hints by provider and model, `on` forces cache hints, and `off` disables them.
- `disableThinking`: **Disable model thinking** below Model requests non-thinking generation. It is off by default, preserving the provider's normal behavior, and is saved with each AI profile.
- Optional token pricing rates: input, cached input, and output USD per 1M tokens for the dashboard cost estimate.
- `autonomous`: **Work autonomously** runs tasks without waiting for you, with the LLM planner, Jev Fast, and parallel tabs. Off by default. See [Autonomous Mode](#autonomous-mode).
- `askBeforeSending`: **Ask me before sending forms** pauses the agent before it submits a form and shows the values it is about to send. On by default. See [Form Approval](#form-approval).
- `highlightActions`: **Highlight what the agent touches** briefly outlines each control on the page as the agent uses it. On by default.
- `trustedInput`: **Use real mouse and keyboard input** sends clicks, typing, and keys through the browser's debugger connection, for sites that ignore simulated input. Off by default. The browser shows a debugging bar while it is in use; cancelling that bar continues the task with simulated input. Dragging, embedded frames from other sites, and parallel tabs always use simulated input.
- `saveRunHistory`: stores sanitized run reports locally; screenshots, uploaded files, form values, and API keys are never included in reports.
- Named AI profiles: test the current connection, save new profiles, apply or update a selected profile, and delete profiles from Settings. Profiles can be exported and imported as versioned JSON. Exports include API keys in plaintext; imported name conflicts are retained as renamed copies such as `Work (imported)`. Profiles do not store Jev settings.

The provider, base URL, and API key are under **Settings > Advanced > Model and limits**, which opens by itself when the key is missing or a connection test fails.

On first use, when no model is connected, the side panel opens a short setup instead of the chat. **Test and connect** checks the connection, saves the settings, and opens the chat.

Settings changes are saved automatically after a short pause, and the header shows whether they are saved. **Save** persists them at once, returns to the chat, and also updates the selected profile. Settings preselects the profile whose provider, URL, and key match the current connection; when none clearly matches, no profile is selected and Save leaves all profiles unchanged. The profile can also be switched beside the message box.

The **Speed** presets set four values together, which can still be changed separately under **Advanced**:

| Preset   | Step limit | Actions per response | Observation tokens | Thinking         |
| -------- | ---------- | -------------------- | ------------------ | ---------------- |
| Careful  | 80         | 3                    | 8,000              | provider default |
| Balanced | 60         | 10                   | 4,000              | provider default |
| Quick    | 40         | 10                   | 2,500              | disabled         |

Each task carries the configuration currently shown in the side panel, including unsaved provider changes. The worker uses that snapshot for the entire run, including summaries and completion checks, instead of reloading a different saved provider. Requests from an outdated side panel that omit the configuration are rejected; reload the extension and reopen its side panel after an upgrade.

The extension uses `fetch` from the open side-panel document against `POST {apiBaseUrl}/responses` (OpenAI Responses JSON) or `POST {apiBaseUrl}/chat/completions` (OpenAI-compatible chat-completions JSON). Keeping model HTTP outside the Manifest V3 service worker avoids Chrome's 30-second service-worker fetch-response limit. No paid SDK is used.
Each AI request uses the configured timeout. A timed-out step gets up to four attempts. Provider compatibility downgrades for rejected prompt-cache fields and JSON response-format fields use separate bounded retries, so earlier timeouts cannot consume a promised compatibility fallback. Failed connections and HTTP 408, 409, 429 and 5xx responses get up to three retries, which follow the provider's `retry-after` and `x-should-retry` headers and otherwise back off from 0.5 seconds. A requested wait over 60 seconds, a spending-limit 429, authentication errors and other HTTP failures are returned immediately. A streamed answer is retried only while none of it has been shown. Chat shows the active timeout retry and next attempt number, while the action log retains every retry.

## Model Thinking

Enable **Settings > Advanced > Disable model thinking**, then use **Test Connection** with the current configuration. **Save** also updates the selected profile. The option applies to all LLM requests: chat, browser planning, summaries, completion checks, connection tests, and Jev Fast's field-text helper. Jev requests are unchanged.

The request parameter depends on the endpoint:

| Endpoint/model                                                                   | Disabled-thinking request                          |
| -------------------------------------------------------------------------------- | -------------------------------------------------- |
| Local or custom Qwen3/Gemma4 models (including `qwen-3.6-27b` and `gemma-4-31b`) | `chat_template_kwargs: { enable_thinking: false }` |
| OpenRouter (`openrouter.ai`)                                                     | `reasoning: { enabled: false }`                    |
| Other OpenAI-compatible, Groq, and Gemini endpoints                              | `reasoning_effort: "none"`                         |

Support depends on the provider, model, and server configuration. Some models require reasoning, some do not recognize the parameter, and some gateways ignore unsupported fields. A successful connection test confirms API acceptance, not that the model used zero reasoning tokens. Gemini 2.5 Pro and Gemini 3 models do not support fully disabling thinking. For local Qwen/Gemma deployments, the server must honor chat-template kwargs. This option does not hide or strip reasoning text; it requests non-thinking inference. Disabling thinking can reduce latency and token use, but can also reduce answer quality.

When an endpoint rejects the parameter, the error is returned; the extension does not remove the setting and silently retry with thinking enabled. Other compatibility retries retain the disabled-thinking parameter. Leave the toggle unchecked for the provider default. See [vLLM reasoning controls](https://docs.vllm.ai/en/latest/features/reasoning_outputs/), [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai#thinking), and [OpenRouter reasoning controls](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens).

## Jev Actions

Enter a TypeSafe API key under **Settings > Advanced > Jev actions**. Entering a key selects **Fast**; clearing it turns Jev off. **Off**, **Shadow**, and **Fast** remain available while a key is present. Without a key, Jev is never called and only the LLM runs. An LLM API key and model are always required.

Jev settings are global. **Save** retains them, and they stay unchanged when you switch provider or apply, save, or update AI profiles. Profile exports do not include the TypeSafe key. Earlier Jev Only settings load as Fast when a key exists, and the retired `Jev Only (default)` profile is no longer shown.

Jev chooses one operation plus compatible targets in a single TypeSafe request. Supported operations are observed link/button/checkbox clicks, empty-field fills, native dropdown selection, scrolling, short waits, completion, and fallback. For fills, put an exact value in double quotes, for example: `Search for "typescript" and open the first result`. Code supplies that exact value without an LLM helper call; Jev selects its field and value index. Existing field values are preserved. Summaries, uploads, screenshots, and narrative research answers go to the LLM planner.

The controller works in the active owned tab. When a click opens a new tab that joins the agent tab group, Jev continues there; if it cannot read that page, the LLM takes over. Observed links can leave the original site. There are no keyword-based bans on submit, transaction, account, or sensitive-looking controls, and a model's high-risk label does not itself stop execution. HTTP(S) URLs are not rejected because their paths or query parameters contain words such as delete or token. File inputs still use the explicit staged-upload workflow. Browser protocol, permission, disabled/read-only, and stale-target constraints remain.

CAUTION: Removing these policy refusals allows task instructions to cause form submissions and state-changing actions. Form approval, which is on by default and turned off by **Work autonomously**, asks before forms are submitted; other state-changing clicks are not covered. Review the task and use Stop when needed. Redaction of detected secret values remains independent of permission to interact with a control.

There is no numeric navigation cap. Repeated unchanged action/target states and prolonged unproductive waits hand control to the LLM planner; different actions, focus changes, and scroll progress are distinct. Before Jev repeats an action on an unchanged page, the page gets up to 0.8 seconds to react, so a slow result is not clicked twice. After an action Jev can also choose to wait. More than 15 runs of the same action on one URL, or 20 waits, hand control to the LLM even if the page keeps changing. Stop aborts active model/helper requests. Unlimited overall steps can continue to incur costs until completion or Stop.

Actions need a confidence of at least 0.95. Scrolling, waiting, and following ordinary links need 0.8, because they can be undone. Buttons, script links, and links that look like sign-out, payment, or account changes keep 0.95.

Completion requires both `operation=done` and a separate `completion=verified` answer at confidence >= 0.95, followed by a fresh semantic observation and evidence-ledger checks. This is model-backed verification, not an independent guarantee of task correctness. Use deterministic outcome checks for critical workflows and benchmark tasks.

The client validates the operation first, then every answer required by that operation. Invalid unused speculative answers are ignored and identified in the activity log rather than forcing LLM fallback; a `done` decision still requires a valid completion answer. Probabilities must match the offered options, remain finite in [0, 1], and select a highest-probability option. Totals within 0.02 of 1 are normalized to tolerate small rounding differences; larger errors are rejected with the question name and failure reason, without logging page content.

For native radio/checkbox clicks, an explicitly associated label is a valid click surface even when it covers the native input. Styled controls can use their visible label when the input is transparent. Unrelated overlays or another option's label remain blocked, and single-use action guards still prevent replay.

## Jev Hybrid And Shadow

Configure the LLM provider as usual and add a TypeSafe key. Fast permits field-text generation and planner fallback with that configured LLM:

- **Off** (default): the existing LLM agent runs without Jev requests.
- **Shadow**: Jev records operation/target choices; only the LLM's actions execute. No speculative text-helper calls are made. This mode adds latency and is for evaluation.
- **Fast**: Jev controls supported actions directly, rather than waiting for LLM navigation delegation. The configured LLM supplies field text only when Jev selects `generate`, or performs recovery work for unsupported/uncertain decisions with the completed-action history. A successful recovery batch can return control to Jev.

After one successful LLM recovery batch, the runtime completes the normal interaction wait and takes a fresh observation. If the page changed and no document, screenshot, or staged upload still needs the LLM, it logs **Returning control to Jev** and lets Jev continue. The resumed Jev call receives prior Jev actions and the completed LLM recovery batch; it does not restart the task or clear the evidence ledger. This supports flows such as LLM answer selection plus Continue, then Jev on the next quiz question.

To avoid repeated handoffs, two consecutive returns to Jev that execute no browser actions leave the LLM in control for the rest of the task. A return in which Jev executes an action resets that counter. Timeouts, HTTP 429, and HTTP 5xx count as such a return, so one temporary error does not turn Jev off. Other API or validation failures, text-helper failures, and staged uploads keep the LLM in control for the rest of the task. A task continued with **Continue from this page** starts with one LLM step, after which Jev can take over again. Failed or unchanged LLM batches do not trigger a return. Stop, `ask_user`, and completed tasks never restart Jev. Shadow behavior is unchanged. These handoff limits do not add a total navigation cap to Jev.

Field text uses one request with a 10-second deadline and a 1,024-token output limit. Only a JSON object containing exactly one nonempty `text` string of at most 2,000 characters is accepted; no action output is executable. The helper must not invent personal data or missing values. Its output is reused across a stale retry only when the full helper context, target fingerprint, and recent history are identical. Every generated fill is checked by the content-side guard after generation and before mutation. Helper usage appears separately from Jev decisions, and its tokens/cost are included in the normal LLM totals.

Only content-confirmed `notExecuted` refusals can retry, at most twice; then the LLM takes over. Declining to send a form ends the task. A click that unloads the page before it can answer counts as done when a new document or URL is there. Any other ambiguous mutation outcome stops instead of repeating the action or handing it to another model. Fast can hand over when no mutation is in doubt.

## Jev Safety, Data And Timing

Requests use `POST https://api.typesafe.ai/v1/systemone`, pinned to `jev-1.16.0`, with a four-second deadline and no automatic HTTP retries. The task, URL/title, up to 6,000 characters of page text, up to 80 eligible control descriptions, ordinary field values, and recent action history are sent. Detected password/credential/OTP/payment values are redacted, but detection is not universal: avoid sensitive page content. Screenshots are not part of the Jev loop. Keys stay in extension-owned storage/transport; profile exports do not include the TypeSafe key.

Each action has a single-use guard bound to the document, URL, form-state fingerprint, and selected target fingerprints. The content executor checks identity, visibility, disabled/read-only state, current geometry, and occlusion. A verified offscreen target is scrolled into view before execution; stale targets are never replaced heuristically. Missing IDs return a recoverable explanation to the planner instead of a misleading sensitive-action refusal.

Guarded interactions wait for two animation frames, capped at 80 ms; autocomplete fills wait for visible options, capped at 200 ms. The resulting atomic observation is reused for the next Jev decision, avoiding the LLM loop's extra settlement wait. These waits are not completion guarantees. After a click, Jev also waits up to 5 seconds while the tab is loading, so it never judges the page it is leaving. Navigation retains Chrome tab-completion handling, and explicit waits remain available for delayed page state.

The activity log shows Jev request latency, Fast/Shadow counts, fallbacks, helper calls, tokens/cost, and a latest-decision inspector with each head's confidence and top alternatives. Logs retain per-step decisions without storing field values in the inspector. Counters and the latest inspector state survive run-history reloads. Jev cost estimates use $0.042 per million reported input tokens with free output tokens, per [TypeSafe documentation](https://docs.typesafe.ai/models), September 22, 2026. Missing usage can undercount charges.

Compare the same tasks in Off/Fast with the same providers: record full turn duration, median/p95 latency, actual outcome success, model calls, failures, and combined cost. Shadow is for decision evaluation, not speed. Automated tests use mocks; no live Jev speed claim or universal outcome verifier is implied. Research prose and specialized repository ranking remain LLM tasks, not a Jev-only research product.

## Prompt Caching

The agent structures model requests for provider-side prefix caching:

- Static agent instructions are sent first.
- The user's task is sent as a stable message that remains unchanged during a run.
- Changing step data, previous results, and page observations are sent last.
- OpenAI and custom provider requests include `prompt_cache_key` and `prompt_cache_retention: "in_memory"` when prompt cache mode is `auto`.
- `qwen-3.6-27b` and `gemma-4-31b` use the automatic-prefix strategy and send a stable vLLM-compatible `cache_salt` instead of OpenAI retention fields.
- Prompt cache mode `on` forces those cache hints for any provider; `off` omits them.
- If a compatible endpoint rejects cache fields, the request is retried without them.
- The background console logs `cachedPromptTokens` and `promptCacheHitRate` when the provider returns OpenAI, vLLM, or compatible cache usage fields.

Automatic prefix caching for Qwen and Gemma must also be enabled on the inference server. For vLLM, start the model server with `--enable-prefix-caching`. The gateway must route repeated requests to a worker that shares the same KV cache; a client request field cannot enable or share GPU KV storage by itself. If the server omits cached-token telemetry, compare time-to-first-token or inspect server prefix-cache metrics to verify hits.

OpenAI-compatible APIs are still stateless, so the extension must send the full current prompt on every step. The cache benefit comes from the model provider reusing repeated prefix tokens internally.

The dynamic observation also begins with a compact page-state summary: viewport progress, focused element, empty fillable controls, already filled/selected controls, and visible drag/drop candidates. That high-signal state is followed by trimmed readable text and the full interactive element list.

## Uploads, Downloads, and Summaries

In the chat, **+ > Files and images** stages local files. The agent can only upload a staged file with `upload_file`; it cannot browse arbitrary local paths or silently choose files.

The background worker listens for completed browser downloads and can list recent downloads with `list_downloads`. Download metadata is included in the model context so the agent can reference recent PDF downloads by `downloadId`.

The agent can summarize normal web pages with `summarize_page`. Full-page prose is extracted with Mozilla Readability and converted to Markdown; form controls and media are removed before conversion. `read_page` provides that cleaned document to the next agent step, while `extract` remains the structured path for headings, links, tables, and forms.

It can summarize PDFs from a staged PDF, a PDF URL, the current PDF tab URL, or a recent PDF download source with `summarize_pdf`. The side panel extracts PDF text with the open-source `pdfjs-dist` package, because PDF.js cannot run in a service worker. If that fails, a lightweight fallback extractor is used.

## Completion, Waiting, and Visual Fallback

Every run has a requirement ledger. The model proposes requirements, but the extension assigns IDs and only accepts evidence IDs that the runtime actually created. A `done` action is rejected recoverably unless it is the only action, declares `outcome` as `completed` or `partial`, and every requirement is evidence-backed or explicitly blocked. A fresh page observation and final model validation run before completion is accepted.

`wait_for` polls a condition without blocking the Stop button. Supported conditions are `document_ready`, `dom_stable`, `url_changed`, `text_present`, `text_absent`, `element_hidden`, and `element_enabled`. Waits are capped at 15 seconds and return a fresh observation.

`press_key` supports `Tab`, `Shift+Tab`, `PageUp`, `PageDown`, `Enter`, `Escape`, and the arrow keys. Enter submits forms and is covered by form approval, also in chat boxes without a form. `hover` opens menus that react to pointing. `click_at` clicks a position in the latest screenshot, for canvases and maps. PageUp/PageDown scroll the selected page or nested scroll container without advancing input focus. Unknown or missing keys are rejected rather than silently becoming Tab. Skipped/repeated fills no longer automatically press Tab. Existing nonempty field values remain preserved unless the action sets `replace`, and a checkbox is unticked only by a click with `checked=false`. `read_page` reads content but does not move the viewport or create new actionable element IDs; the planner must scroll and use the current observation rather than guess IDs from earlier steps.

Before another LLM step, ordinary browser interactions automatically wait for a complete, unchanged DOM across consecutive samples (at least 1 second, capped at 3 seconds), then the loop takes a fresh observation. The stability signature includes visible text, interactive control values/states, open shadow roots, and accessible same-origin frames. Navigation actions separately wait for Chrome tab completion and then up to 1.5 seconds more.

Both waits end early when the page looks ready and shows no sign of loading. After an interaction, that means new visible text or newly enabled controls, followed by 300ms without changes. After a page load, it means text or controls in the middle of the screen, followed by 500ms without changes. Signs of loading are busy regions, spinners, skeletons, endless animations, and English loading messages. A result that arrives late without any such sign can be missed, so use `wait_for` explicitly for workflows with a specific delayed completion signal.

`find_in_page` scrolls to the words in `text`. It lists matches in normal text before matches inside web addresses, and returns the matched text plus the element ID when that text is clickable. `matchNumber` selects another match. Buttons and links with the same name carry a `nearby` field with the text of their row, so the planner can choose the right one.

After each click or input, the next prompt states what changed on the page, such as a section that opened or closed. It also gives the reason for each requirement update that was not saved. A page that does not answer within 30 seconds no longer holds up the run: the planner checks the page again, and the run fails with a message if the page still does not answer. Time spent on form approval does not count.

`inspect_screenshot` is an explicit fallback for charts, canvas, diagrams, layout, and icon-only controls. It captures only the visible active tab when that tab belongs to the current agent run. The image is resized, sent to the model once, redacted from debug logs, and never persisted. If the provider rejects visual input, the step is retried text-only and vision is disabled for that run.

## Repeated Actions

When the LLM planner asks for the same actions on a page that looks unchanged for the third time, it is told so and sent a screenshot. The fifth time, the task ends instead. Waiting is not counted. A change that shows only in pixels, such as on a canvas or an image carousel, also looks unchanged.

## Past Tasks

**Past tasks** lists saved conversations together with their run reports. Search covers both; the status and domain filters apply to reports only. Select an entry to reopen its conversation.

The browser profile stores up to 50 sanitized reports with task status, requirement progress, findings, final Markdown output, and usage. Reports can be copied, rerun on the current page, deleted individually, or cleared. Runs left active by a service-worker restart are marked `interrupted`.

## Chat

The chat shows user requests, final Markdown answers, page and PDF summaries, and questions that need user input. A question can offer up to three suggested answers; selecting one sends it. Answers have a **Copy** button, and a finished task has a summary with its steps, usage, and **Export report**. The line above the message box names the page that the next task will use. Messages without a task summary show their response time. Replies to questions retain the paused task context. Each prior user message has a rerun action that submits the same prompt as a new turn. Up to 100 chat messages are stored locally and can be cleared from the chat header. Suggestions can be edited, added, deleted, or reset under **Settings > Advanced** and are stored locally in the browser profile. They are listed on an empty chat and stay available from **+ > Suggestions** afterwards. Deleting a chat, a report, or a profile takes a second click.

On the first request, one model call receives the recent conversation and current browser observation, then returns `mode: "chat"` with a direct answer or `mode: "browser"` with the first browser action. This avoids a separate classification request. Browser-task continuations and later agent steps stay in browser mode. While work is running, the chat lists the latest steps in plain words; the full operational log is in **Activity log and usage** below the message box. Pointing at a step in either list, or focusing it with the keyboard, highlights its control on the page. The line below the steps says whether the agent is deciding, working, or waiting for approval. Pressing Enter does not send a message while a task runs, because that would cancel the task. The composer Send button becomes Stop for the full active task; Stop aborts the model HTTP request immediately and cancels the remaining task without creating an error reply.

When a request fails or the step limit is reached, **Continue from this page** starts a new run on the same tab with the requirements, evidence, and findings collected so far. Only the latest unfinished run is kept, in memory. If the service worker has restarted, the task starts again from the beginning.

## Several Windows

Each browser window runs its own task, so you can start a task in one window while another window works. Open the side panel in each window. Stop, status, logs, usage, and form approval apply only to the window of that panel. A second window starts with an empty chat.

- Windows share settings, chats, past tasks, staged files, and the message draft. Clear staged files before you start an unrelated task.
- If a chat has a running task in another window, a new task in that chat starts a new chat.
- A tab belongs to one task. A tab that you drag to another window leaves its task, and the task stops when no tab is left.
- Closing a window stops its task.
- Keep each panel open. Do not minimize a window whose task needs screenshots.
- Tasks that run at the same time share the rate limits of your API key.

## Form Approval

With **Ask me before sending forms** on, the agent pauses before it clicks a submit control, presses Enter in a form, or clicks a control whose label starts with a word such as Send, Publish, Post, or Pay. The side panel shows the site, the control, and the form's values, with passwords hidden. **Send** continues, and **Don't send, stop** ends the task. If the form changes during the review, it is not sent and the agent looks at the page again. Search and sign-in forms also ask.

This detects ordinary HTML forms and English labels. A page that submits data from an unusual control can bypass it, so it does not replace reviewing the task.

## Autonomous Mode

**Settings > Work autonomously** stops the agent from waiting for you. It applies from the next task and is not stored in AI profiles.

- Forms are sent without approval, whatever **Ask me before sending forms** was set to. That choice returns when you turn autonomous mode off.
- The model is told to decide by itself. If it still asks a question, the question is sent back to it instead of being shown. After two refused questions in a row, the next one ends the task and appears in the chat.
- When only you can supply something, such as a password or a file, the agent is told to finish the rest and report a partial result.

CAUTION: Nothing asks before a form, message, post, or purchase is sent. Use it for tasks whose result you can undo or accept, and use Stop when needed.

## Iframes and Shadow DOM

Page observation walks the top document, accessible same-origin iframe documents, and open shadow DOM roots. Mapped elements include optional `frame` and `root` context in the model prompt so repeated controls in embedded widgets can be distinguished.

Iframes from other sites are read and controlled through the content script inside them. The five largest visible ones are included, their element IDs start with the frame number, such as `f12-el-3`, and one action cannot combine elements from different frames. Frames that refuse scripts and closed shadow roots are reported as inaccessible.

## Token Dashboard

**Activity log and usage** below the message box contains the action log and a token dashboard that updates after each model request:

- prompt, cached prompt, completion, and total tokens
- cache hit requests and cached-token percentage
- last and average AI response latency
- status of the last model request
- estimated cost when pricing rates are configured in Settings

Cost estimates use the configured USD per 1M token rates. If no rates are configured, token and latency metrics still update and the cost tile shows `Not set`.

## Agent Loop

The agent loop executes one action or a bounded action batch at a time:

1. Content script observes readable page text and visible interactive elements.
2. Background service worker asks the model for strict JSON containing `mode` and the answer or first action.
3. Chat mode returns the direct answer immediately; browser mode normalizes either `action` or `actions` into ordered actions.
4. Content script executes up to 10 supported actions in order.
5. Fail-safe mode stops the remaining batch on failure, stale elements, `ask_user`, `done`, navigation, `read_page`, `inspect_screenshot`, `wait_for`, or a tab-changing action, then sends completed-action progress into the next model prompt.

`src/background/safety.ts` validates observed actions before execution. Guarded content actions reject stale documents, changed targets/form state, occlusion, and replay. Controlled file upload remains limited to the one file explicitly staged in the side panel and requires the LLM workflow.

API keys are profile-local extension data, not a secure vault. Use scoped, revocable keys.

## Model Response Format

The model must return strict JSON only and choose `mode` as `chat` or `browser`. Chat mode returns one `done` action containing the direct answer. Browser mode uses `action` for one action or `actions` for an ordered batch of up to 10 actions. The extension executes browser actions until the batch ends or a fail-safe stop condition:

```json
{
  "mode": "browser",
  "thought_summary": "short user-visible reasoning",
  "risk_level": "low",
  "actions": [
    {
      "type": "fill",
      "elementId": "el-12",
      "text": "answer text"
    },
    {
      "type": "click",
      "elementId": "el-20"
    }
  ]
}
```

Supported action types are `click`, `multi_click`, `drag`, `multi_drag`, `upload_file`, `fill`, `type`, `select`, `press_key`, `summarize_page`, `read_page`, `find_in_page`, `inspect_screenshot`, `summarize_pdf`, `list_downloads`, `scroll`, `navigate`, `go_back`, `go_forward`, `reload`, `open_tab`, `switch_tab`, `close_tab`, `wait_for`, `extract`, `ask_user`, and `done`. `go_back` and `go_forward` use browser history. `open_tab` uses `url`, while `switch_tab`, `close_tab`, and optional `reload` targeting use `tabAlias` such as `tab-2`. For multiple-answer checkbox questions, `multi_click` uses `elementIds` to select several options in one browser action. For multiple drag-and-drop pairs, `multi_drag` uses `dragPairs: [{ "elementId": "source", "targetElementId": "target" }]`. For file uploads, `upload_file` uses a page `elementId` and optional staged `fileId`; for PDFs, `summarize_pdf` can use `url`, `fileId`, or `downloadId`.

The agent tracks tabs with aliases (`tab-1`, `tab-2`, ...). A same-tab task leaves the seed tab ungrouped. When the agent first opens or adopts an additional tab, it atomically moves the seed and new tab into one visible `AI Agent` tab group; later owned tabs join that group. Only the seed tab, extension-created tabs, and popups opened by an owned tab are accessible. Removing a tab from an established group revokes agent access. The model receives a compact tracked-tab list every step, but only the active tab's DOM observation is sent. To interact with another tab, the model must switch to that alias first and wait for the next observation.

Page observations are trimmed to roughly 4,000 input tokens. Only as many elements as could fit that budget are described (534 at the default), starting with those nearest the viewport and always including radios, checkboxes, file inputs and the focused element. The readable text window is scroll-aware, so as the page scrolls down, old upper-page text drops out and lower-page text enters the model context.

## Known First-Version Limits

- Only `http` and `https` pages are supported.
- Browser internal pages, extension store pages, some PDFs, and restricted pages cannot be controlled.
- The DOM mapper is intentionally small and visible-element focused. Iframes and open shadow roots are supported; closed shadow roots remain browser-restricted.
- Drag-and-drop support uses synthetic pointer, mouse, and HTML5 drag events. Some sites only accept browser-trusted physical drag gestures, so specific quiz widgets may need targeted handling.
- Downloaded files are detected through Chrome's downloads metadata. PDF summarization can fetch the original URL or use a staged PDF, but it cannot read arbitrary downloaded file paths directly from disk.
- Screenshot fallback requires an OpenAI-compatible provider/model that accepts `image_url` message parts.
- Strong API-key encryption is not implemented because no user-held secret is collected.
