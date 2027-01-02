# Configuration reference

Heron reads one strict JSON file and then applies environment overrides. This page lists every key and every environment variable. [`heron.config.example.json`](../heron.config.example.json) is a complete example.

## Where Heron finds the config

Heron takes the first source that is present:

1. The `--config <path>` flag.
2. `HERON_CONFIG`, a file path.
3. `HERON_CONFIG_JSON`, the whole config as a JSON string.
4. `heron.config.json` in the working directory.

Instruction file paths in the config are relative to the directory of the config file. With `HERON_CONFIG_JSON` they are relative to the working directory.

`heron config check` loads the config, reads every instruction file, and prints the effective config, the lanes, which credential variables are set, and the config digest. It makes no network calls.

## Rules for the file

- Unknown keys are errors. A typo such as `"lables"` fails the load.
- Names of gates, lanes, profiles, and harnesses match `^[a-z][a-z0-9_-]*$`.
- User ids are positive integers.
- Heron reports every decoding error at once, then stops.

## Keys

### `forge`

| Key | Type | Meaning |
| --- | --- | --- |
| `kind` | `"gitlab"` | The only supported forge. |
| `url` | string | GitLab base URL, for example `https://gitlab.example.com`. |
| `project` | string | Project path (`group/app`) or numeric project id. |
| `botUserId` | integer | The user id that `GITLAB_TOKEN` belongs to. Heron checks this before it reads or writes its report note and stops if the token belongs to another user. |

### `skipAuthors`

A list of GitLab usernames, optional, empty by default. `read_discussions` never returns a note one of them wrote, on the merge request or on a linked issue. Use it for bots whose comments are noise to a reviewer, such as a coverage or dependency bot. Heron always leaves out its own report and blocker notes, so the bot user needs no entry. See [Backends](backends.md#source-tools).

```json
"skipAuthors": ["coverage-bot", "renovate-bot"]
```

The list is part of the effective config, so changing it changes the [config digest](#config-digest).

### `admission`

| Key | Type | Meaning |
| --- | --- | --- |
| `allowedTriggerUserIds` | integer array, optional | When set, `heron review` runs only if the triggering user is in the list. The triggering user comes from `--triggered-by`, else from `GITLAB_USER_ID`. If neither is present, the review is refused. When the key is absent, anyone who can start Heron can trigger a review. |

`heron poll` acts only on [comment commands](../README.md#comment-commands) whose author is in `allowedTriggerUserIds`, and refuses to start when the key is absent, because anyone who can comment on a merge request could then spend the model credential.

### `labels`

All four keys are optional. A missing key means Heron does not manage that label.

| Key | Set when |
| --- | --- |
| `inProgress` | A review is running. Heron removes it when the review ends, also on failure. |
| `pass` | The verdict is PASS. |
| `changesRequested` | The verdict is CHANGES REQUESTED. |
| `blocked` | The verdict is BLOCKED. |

The four names must be distinct and must not contain a comma. Each label must already exist in the project or one of its parent groups. Heron refuses to add a label GitLab does not know, because GitLab would create it silently. After a review, Heron adds the verdict label and removes the other managed labels. A SUPERSEDED verdict adds no label.

### `backend` and `harnesses`

`harnesses` maps a harness key of your choice to one backend. `backend` names the harness key used by any profile that does not set its own `harness`.

| `kind` | Other keys | Credentials |
| --- | --- | --- |
| `claude-cli` | `concurrency`, optional `command` (default `claude`) | `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` |
| `codex-cli` | `concurrency`, optional `command` (default `codex`) | `CODEX_HOME`, optionally `CODEX_API_KEY` |
| `ai-sdk` | `provider: "openrouter"`, `concurrency`, optional `baseUrl` | `OPENROUTER_API_KEY` |

`concurrency` is the number of sessions Heron runs at once on that harness. See [Backends](backends.md) for what each backend runs and the vendor terms that apply.

### `profiles`

A profile is a model choice. Lanes refer to profiles by name.

| Key | Type | Meaning |
| --- | --- | --- |
| `harness` | string, optional | Harness key. Defaults to `backend`. |
| `model` | string | Model id passed to the backend unchanged. |
| `effort` | string | Reasoning effort passed to the backend. For `ai-sdk` it must be one of `xhigh`, `high`, `medium`, `low`, `minimal`, `none`. |
| `fallback` | string, optional | Another profile to try once when this profile fails with `auth`, `quota`, `vendor`, or `incomplete-turn`. |

The fallback must exist, resolve to a different harness key, and have no fallback
of its own. Heron checks every profile after environment overrides, including
profiles no lane uses. It rejects self references, cycles and chains. Two
different harness keys may use the same backend kind.

For example, a Codex profile can use a Claude profile when its login expires or
its provider cannot be reached:

```json
"profiles": {
  "primary": { "harness": "codex", "model": "<codex model>", "effort": "high", "fallback": "backup" },
  "backup": { "harness": "claude", "model": "<claude model>", "effort": "high" }
}
```

The retry keeps the same session id, role, gates, review instructions and source
commits. Heron measures each program's prompt separately, including the text
that program adds. The attempts may omit different patches.

The retry uses the fallback model and effort and acquires that harness's
concurrency permit after releasing the primary permit. Questions use the same
fallback rule as reviews. Codex reports `incomplete-turn` when its stream ends
before `turn.completed` with no recognized failure. This retry uses only the
time left in the original session limit. The limit starts after the primary
gets its concurrency permit and includes any wait for the fallback permit.
Timeouts, other missing or malformed output, tool violations, model mismatches,
schema failures and interruptions do not select a fallback. A failed fallback
ends the session and Heron reports the reasons for both failed attempts.

The report lists both attempts with their actual profile, tokens, vendor-reported
cost and failure. The fallback row says `fell back from <profile>: <kind> <detail>`.
Totals include known usage from failed attempts. Unknown usage and cost stay
`n/a`.

### `gates`

A gate is one review concern with its own instructions. `instructions` is a path to a Markdown file. [`examples/instructions/`](../examples/instructions) has four short examples.

### `lanes`, `defaultLane`, and `rules`

A lane says which gates run and which sessions run them. The order of `lanes` is the severity order: a later lane is stricter.

| `shape` | Keys | Sessions |
| --- | --- | --- |
| `single` | `gates`, `reviewer` | One session reviews all gates. |
| `gated` | `gates`, `gate`, `supervisor` | One session per gate with the `gate` profile, then one supervisor session that rules `keep`, `keep as advisory` or `drop` on each finding and may add findings, blockers included. |
| `dual` | `gates`, `branches` (two `{ gate, supervisor }` pairs), `judge` | Two independent `gated` branches, then one judge session that rules `keep`, `keep as advisory` or `drop` on each finding and adds none. The judge reads the repository like every other session. |

`defaultLane` is used when no rule fires. Each rule has:

| Key | Meaning |
| --- | --- |
| `id` | Name shown in the report. |
| `lane` | Lane to select. |
| `when` | `any`: fires when at least one changed path matches. `all`: fires only when every changed path matches. |
| `paths` | Globs, matched with Node's `path.posix.matchesGlob`. A renamed file counts under its old and its new path. |

If several rules fire, the strictest lane wins.

### `policy`

`policy.instructions` is a list of Markdown files. Heron appends their text to the instructions of every session. After them, Heron adds its own output rules: a summary of at most two sentences that says only what the change does (Heron writes what to do before merging itself), finding titles of at most 12 words, and finding bodies of at most two sentences that name the fix. A supervisor or judge is also told that a blocker is a defect the author must fix before merging, that the policy decides what blocks where it says so, and that it may lower a finding to advisory but never raise one. To make, for example, a breach of a repository rule alone advisory, say so in a policy file.

### `skills`

`skills` is an optional list of skill units: pinned excerpts of reusable review guidance, such as a design or code-quality skill, that Heron adds to the instructions of the sessions that select them. Each unit has:

- `id`: a short lower-case name, unique in the config. It starts with a letter and contains only lower-case letters, digits and hyphens. It is one line without backticks.
- `skill`: the skill's real name, as nonempty single-line text without backticks. Sessions cite it in findings and decisions.
- `source`: where the text came from: `repository` (URL), `commit` (40 hex characters), `path`, and optionally `lines`. `lines` accepts any nonempty single-line selector, including `10-18; 29-52; 76-81`, `17 first sentence only` and `7, substring from owner to end`. A positive line number such as `12` links to `#L12`. An ordered positive range such as `3-9` links to `#L3-L9`. Other selectors, including `0-2` and `24-12`, appear beside a file link without an anchor.
- `file`: the excerpt's path, relative to the config's directory.
- `sha256`: the SHA-256 of that file. Heron refuses the config when the file does not match, so a changed excerpt needs a new pin.
- `sessions`: which sessions receive it: `reviewer`, `supervisor`, `judge`, `answerer`, `gate` (every gate) or `gate:<name>` (one gate).
- `paths`: optional globs; the unit is added only when the merge request changes a matching path.

Heron places the selected units after the policy files, under a short preface: the texts are read-only criteria, the repository's rules and Heron's own rules take precedence, and a skill grants no tool or permission. Sessions that receive units must record, for each finding, which skill and which rule of it they applied, or leave the list empty. The report shows that line on every finding and lists the pinned units with their source, short hash and the sessions that received them. Without `skills`, prompts and reports are unchanged.

A supervisor or judge that receives skills records an `applied` list on each decision, empty unless a skill supports keeping the finding; every property of the structured output stays required, as strict structured-output backends demand. Each entry names a skill that session received and the rule it used. Heron merges these entries into the kept finding's existing attribution and removes duplicate skill-and-rule pairs. That attribution stays in later synthesis packets, the report and the prior-review JSON used for re-review. Empty attribution is omitted from finding packets, so packets without skills keep their earlier format.

### `limits`

A review session has no turn limit and no time limit by default. The model reads as much of the repository as it needs, and a limit that cuts it short makes the result doubtful. Both keys are optional opt-ins for an operator who must bound cost or runner time. A session that hits a limit fails, and the review is BLOCKED.

| Key | Default | Meaning |
| --- | --- | --- |
| `maxTurns` | none | Turn limit per session. `codex-cli` has no turn flag and ignores it. |
| `sessionTimeoutSeconds` | none | Wall-clock limit per session, in seconds. |

### `poll`

| Key | Default | Meaning |
| --- | --- | --- |
| `concurrency` | 2 | How many merge requests `heron poll` handles at once. Within one poll, commands on one merge request run one at a time, in the order they were written. |

`heron poll --mr 7` polls only merge request !7 if it is open and updated within `--since-minutes`. The note window still applies. Without `--mr`, it polls all open merge requests updated within that window. The caller must serialize polls per merge request with a host lock or CI `resource_group`, including when running parallel `--mr` polls.

Each merge request's review keeps to each harness's `concurrency`, but two reviews that run at once each do, so the sessions on one harness can reach `poll.concurrency` times its `concurrency`.

### `memory`

Optional. With it, Heron keeps a [team memory](../README.md#team-memory) in a Hindsight server. Without it, Heron reads and writes no memory.

| Key | Default | Meaning |
| --- | --- | --- |
| `kind` | `hindsight` | The memory server. `hindsight` is the only one. |
| `url` | required | Hindsight API base URL, such as `https://hindsight.example`. `HERON_HINDSIGHT_URL` overrides it, and setting that variable alone turns the memory on. |
| `bank` | derived | The Hindsight bank for this project. By default `heron-`, the project path in lower case with other characters turned into `-`, and 8 hex characters of the path's SHA-256, for example `heron-acme-storefront-4eb8eda7` for `acme/storefront`. Letters, digits, `.`, `_` and `-` only. |

```json
"memory": { "kind": "hindsight", "url": "https://hindsight.example" }
```

Heron sends `HERON_HINDSIGHT_API_KEY` as a bearer token when it is set. Hindsight's API needs one only when its `ApiKeyTenantExtension` is on. The key stays in the Heron process; see [Security](security.md#team-memory).

Heron creates the bank on the first `@heron learn` or `@heron dismiss`, and sets its `retain_extraction_mode` to `chunks` on every write, so the bank stores the text as written and needs no LLM. A review reads the bank through at most one recall per query: the title, one per gate, and up to four groups of 25 changed paths. It waits at most 10 seconds for all of them.

`heron config check` prints `memory: not configured`, or the URL, the bank and whether `HERON_HINDSIGHT_API_KEY` is set. It never prints the key.

## Config digest

The digest is a SHA-256 over the effective config and the content of every instruction file and skill unit. The effective config includes `memory`, so turning the memory on, or changing its URL or bank, changes the digest. Heron writes it into the hidden marker of the report note and shows the first 12 characters in the report. A change to an instruction file changes the digest. The next run after a digest change reviews the whole change, not only the newer commits.

## Environment variables

Overrides apply to the parsed JSON before Heron validates it, so an override is checked like a value from the file. An empty variable is ignored.

In a name with `*`, the `*` is a record key from the file, upper-cased, with `-` replaced by `_`. For example, the profile `second-opinion` is overridden by `HERON_PROFILE_SECOND_OPINION_MODEL`. These variables change existing profiles and harnesses only. They cannot add one.

Variables with the config key `none` are read directly and are not part of the config. Kind `secret` means the value is a credential or points to one.

<!-- env-table:start (generated by scripts/gen-env-table.ts) -->

| Variable | Config key | Kind | Meaning |
| --- | --- | --- | --- |
| `HERON_CONFIG` | none | path | Config file path when --config is absent. |
| `HERON_CONFIG_JSON` | none | json | Whole config as JSON, used when no file path is given. |
| `HERON_GITLAB_URL` | `forge.url` | string | GitLab base URL. |
| `HERON_PROJECT` | `forge.project` | string | Project path or numeric id. |
| `HERON_BOT_USER_ID` | `forge.botUserId` | int | User id that owns the report note. |
| `HERON_ALLOWED_TRIGGER_USERS` | `admission.allowedTriggerUserIds` | int-list | Comma-separated user ids allowed to trigger a review. |
| `HERON_BACKEND` | `backend` | string | Harness key for profiles that name none. |
| `HERON_DEFAULT_LANE` | `defaultLane` | string | Lane used when no rule matches. |
| `HERON_LABEL_IN_PROGRESS` | `labels.inProgress` | string | Label set while a review runs. |
| `HERON_LABEL_PASS` | `labels.pass` | string | Label for a PASS verdict. |
| `HERON_LABEL_CHANGES_REQUESTED` | `labels.changesRequested` | string | Label for a CHANGES REQUESTED verdict. |
| `HERON_LABEL_BLOCKED` | `labels.blocked` | string | Label for a BLOCKED verdict. |
| `HERON_MAX_TURNS` | `limits.maxTurns` | int | Optional turn limit per session. Unset means no limit. |
| `HERON_SESSION_TIMEOUT_SECONDS` | `limits.sessionTimeoutSeconds` | int | Optional wall-clock limit per session, in seconds. Unset means no limit. |
| `HERON_POLL_CONCURRENCY` | `poll.concurrency` | int | Merge requests heron poll handles at once. Default 2. |
| `HERON_HINDSIGHT_URL` | `memory.url` | string | Hindsight API base URL for the team memory. Setting it turns the team memory on. |
| `HERON_PROFILE_*_HARNESS` | `profiles.*.harness` | string | Harness key of one profile. |
| `HERON_PROFILE_*_MODEL` | `profiles.*.model` | string | Model of one profile. |
| `HERON_PROFILE_*_EFFORT` | `profiles.*.effort` | string | Reasoning effort of one profile. |
| `HERON_PROFILE_*_FALLBACK` | `profiles.*.fallback` | string | Terminal fallback profile on another harness key, used once for auth, quota, vendor or a silent end to a Codex turn. |
| `HERON_HARNESS_*_CONCURRENCY` | `harnesses.*.concurrency` | int | Parallel sessions on one harness. |
| `HERON_HARNESS_*_COMMAND` | `harnesses.*.command` | string | Vendor CLI path for a claude-cli or codex-cli harness. |
| `HERON_HARNESS_*_BASE_URL` | `harnesses.*.baseUrl` | string | API base URL for an ai-sdk harness. |
| `GITLAB_TOKEN` | none | secret | Bot token for the GitLab API. Never passed to a harness. |
| `GITLAB_USER_ID` | none | int | Triggering user when --triggered-by is absent; GitLab CI sets it. |
| `CLAUDE_CODE_OAUTH_TOKEN` | none | secret | Token for the claude-cli harness. |
| `ANTHROPIC_API_KEY` | none | secret | API key for the claude-cli harness, instead of CLAUDE_CODE_OAUTH_TOKEN. |
| `CODEX_HOME` | none | path | Persistent Codex home holding the codex-cli login. |
| `CODEX_API_KEY` | none | secret | API key for the codex-cli harness, instead of a login in CODEX_HOME. |
| `OPENROUTER_API_KEY` | none | secret | API key for the ai-sdk harness. |
| `HERON_HINDSIGHT_API_KEY` | none | secret | Hindsight API key, when its API requires one. Never passed to a harness. |

<!-- env-table:end -->

To change this table, edit `envVars` in [`src/config.ts`](../src/config.ts) and run `pnpm gen-env-table`. `pnpm test` fails when the table and `envVars` differ.

The table covers the variables Heron itself reads. Two more credentials pass through to a vendor CLI when set: `ANTHROPIC_API_KEY` for `claude-cli` and `CODEX_API_KEY` for `codex-cli`. [Security](security.md) lists everything a backend process receives.
