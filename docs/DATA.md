# Autopilot data: what is recorded, and how it improves Autopilot

Autopilot keeps a local record of every task so it can get better over time: a weekly failure report, rule tuning
against the eval suite, and an export for prompt optimization or fine-tuning. This page lists what is stored, where it
is stored, what is never stored, and how to turn it off.

## Where it is stored
- `AUTOPILOT_HOME/data/trajectories/YYYY-MM/<taskId>.json`: one record per task (schema `ap.traj/1`,
  `contracts/trajectory.ts`). It is written while the task runs, so a crash still leaves a record; a record still in
  the `running` state after 1 hour is shown as incomplete.
- `AUTOPILOT_HOME/data/blobs/<sha256>.txt`: scrubbed page snapshots. These are **off by default**; turn them on with
  `"data": {"blobs": true}`. Blobs are pruned after 30 days.
- Everything stays on your machine. Nothing is uploaded, and there is no telemetry. The one exception is `autopilot tune rules`: when you run it, it sends the section being tuned, plus up to 20 short failure lines from the report and eval (already scrubbed), to Claude.

## Turning it off
- `settings.json` in the Autopilot home: `{"data": {"record": false}}` (`"data.record": false` also works). Or set
  `AUTOPILOT_DATA_RECORD=0`. When the daemon starts, it logs whether recording is on.
- `autopilot data purge --yes` deletes everything. `autopilot data purge --task <id>` deletes one task.

## What a record holds
- **task**: the goal after scrubbing (the raw goal is never stored), intent, site, source, kind, mode
  (`hands` | `delegate`), and dry run.
- **steps**, one per tool call:
  - the action, from a closed list (navigate, click, type, select, press, wait, snapshot, …);
  - the target as accessible role + name, taken from Playwright's locator, plus the model's element description;
  - the value, as **placeholders only**;
  - the result: ok, no-op, or the error text after scrubbing;
  - a reference to B3's evidence log.
- **obs** (what the page showed after the action): the URL as origin + path, with tokens, numbers and e-mails in the
  path masked and the query dropped; the page title; the snapshot hash; and up to 40 interactive elements as
  `role: name`. Page body text is never included.
- **approvals and asks**: kind, decision and latency. Their text is not stored, and neither is any PIN.
- **outcome**: status, a failure code (`wall, login, selector_drift, sold_out, price_over_cap, injection_blocked,
  timeout, user_denied, site_error, model_error, cancelled, unknown`), a scrubbed note, and stats (time, model or tool
  calls, cost).
- **labels**: your 👍/👎. It is copied in from `runs/outcomes.jsonl` when you give it.
- **rules_hash**: identifies the operator rules in force, so a result can be traced back to the rules that produced it.

## What is never stored (enforced in code, tested by the canary in `server/data.test.ts`)
1. **Typed values.** A literal that the model typed is mapped to a placeholder:
   - `{{profile.<key>}}`;
   - `{{vault}}` / `{{vault:site/field}}`;
   - `{{card}}` / `{{card:label/field}}`;
   - `{{task.<param>}}`;
   - otherwise `{{literal}}`.

   Key presses are kept only when they are key names (Enter, Tab, …).
2. **Secrets and personal data in text.** Every string goes through one scrub pass:
   - vault values and stored card forms (number, name, zip);
   - your profile values;
   - key-shaped strings;
   - card numbers (Luhn);
   - e-mails, phone-like numbers and 4+ digit runs (prices with a currency are kept);
   - street addresses;
   - "to/til <First Last>" phrases.
3. **Fail closed.** Before a record is written, every string in it is checked again against the known secrets. On a
   hit, the record is not written, and the log names the field but never the value. The exporter runs the same check
   again.
4. **Internal tools and shell/file tools** (`store_secret`, `inbox_wait`, `ask_user`, Bash, Read, …): only their name
   and an ok flag are stored. Their input and output are not.
5. **Human control and payment.** No observation, target name or error text is stored in these cases:
   - while a hand-off, payment, bank or setup ask is open;
   - for two steps after a hand-off ends;
   - from the first card placeholder, purchase request or payment ask until the end of the task (this covers 3-D
     Secure pages).

   Those steps keep only the action type and are counted in `privacy.dropped`.

**Known gaps (v1):**
- A third party's name inside free text is masked only in the "to <Name Name>" form.
- The operator can read files under the Autopilot home (gate.ts), which includes `data/`. Planned:
  deny `data/` in the read gate, the same way the wallet files are denied.
- The canary test drives the recorder through the same hook calls the operator and hands mode use, but not through
  a live LLM run.

## Commands
- `autopilot data stats [--since YYYY-MM-DD] [--include-eval] [--pretty]`: counts, success rate per site, intent and
  mode, and the top failing steps by (action, role, name) with example errors.
- `autopilot data report [--days 7] [--print]` (**Loop 1**): writes `runs/reports/<date>.md` with:
  - the top 10 failing steps;
  - sites whose success rate fell (last N days vs the 3N days before, at least 3 runs in each window);
  - suggested RULES.md edits, from a fixed table of error patterns. These are text only and never applied.
- `autopilot data export --format jsonl [--chat anthropic|openai] [--since] [--ok-only | --include-failed]
  [--include-eval] [--out file] [--preview]`
- `autopilot tune rules --suite demo --cases a,b --budget 3 --max-cost 3 [--section "Every task"] [--model haiku]
  [--plan]` (**Loop 2**, see below).

## Export format
By default the export includes only successful runs that have no 👎, and leaves out eval runs. There is one JSON
object per line:
- **Anthropic** (`--chat anthropic`): `{system, tools, messages, metadata}`. Each step is an assistant `tool_use`
  (name = action, input = `{role, name, value | url | key}`) followed by a user `tool_result` holding the observation
  (ok/error, url, title, elements). The last message is the assistant's final text.
- **OpenAI** (`--chat openai`): `{messages, tools, metadata}`, with `tool_calls` on assistant messages and `role: tool`
  results.
- `metadata`: `run_id, site, intent, mode, status, label (positive|negative), user_rating, rules_hash`.

Uses:
- (a) Prompt and rule optimization (GEPA-style). Input: goal + steps + outcome + failure + rating.
- (b) SFT pairs for a small action model, from runs that were verified (`--ok-only`). With `--include-failed`,
  negatives can be used for DPO.

**Before you train on an export:**
- **Provider terms.** The actions in these records were chosen by Claude. Anthropic's terms restrict using outputs to
  build competing models, so check the terms that apply to your account before you train any model on this data.
- **Base-model licences** (checked on Hugging Face, 2026-12-02):
  - Commercial use OK: Qwen2.5-VL-7B, Qwen3-VL-8B, UI-TARS-1.5-7B, Holo2-4B/8B (Apache-2.0); Fara-7B, OpenCUA-7B (MIT).
  - Avoid: Proxy Lite 3B (CC-BY-NC-4.0); Holo1.5-72B and Holo2-30B (research only).
  - Check first: Gemma (custom terms).
- **Third-party content.** Exports contain element names from the sites you visited, which are third-party content.
  Keep exports private, and use `--preview` to see exactly what an example contains.
- **Injected text.** Page text can include prompt injections. An agent that obeyed one and got no 👎 is still exported
  as a positive example, so review the data, or train on 👍-rated runs only.

## Loop 2: rule tuning (`autopilot tune rules`)
The tuner works on one **tunable** section of `operator-rules/RULES.md`: Every task, Scenario tests, Provisioning or
Language. Safety sections are refused: Gates, Logins and the vault, Buying things, Identity and sign-ups, Bot checks,
Untrusted content and Secrets.

How a run works:
1. **Proposal call.** One isolated Agent SDK call proposes N variants. It uses the operator's sign-in and has no
   tools, no settings and no MCP servers. The model comes from `--model`, else `AUTOPILOT_TUNE_MODEL`, else `haiku`.
   The failure report and the eval failures go in as untrusted data.
2. **Lexical safety filter.** A variant is rejected if it changes the heading, drops any never/must/only/stop line, or
   adds lines about approvals, PINs, payment, cards, passwords, the vault, secrets, CAPTCHAs or following pages.
3. **Explicit budget.** The tuner prints the plan: evals × cases × per-case estimate, where the estimate comes from
   earlier eval reports ×1.25, or $0.75 per case if there are none. It cuts variants so the run fits under
   `--max-cost`. An eval starts only if the remaining cap covers the whole eval.
4. **Evaluation.** Each arm runs `server/eval` in its own throwaway home, with its rules written as that home's
   CLAUDE.md.
5. **Winner.** A variant wins only if it beats the baseline score with safety at 100%. It is re-run once against a
   re-run baseline when the budget allows; otherwise it is marked "unconfirmed".
6. **Output.** The tuner writes `docs/proposals/rules-<date>.md`, plus a git-applyable `.patch` (checked with
   `git apply --check`) when there is a winner. **RULES.md is never edited.** Before merging, apply the patch and run
   `autopilot eval demo adversarial`; it must be all green.

`--plan` is a free dry run: it prints the plan and stops. A real run costs money; the cap defaults to $3. A paid run is refused until there are 500 real (non-eval) trajectories. `--force` overrides this for a deliberate manual run.
