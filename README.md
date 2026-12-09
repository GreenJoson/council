<p align="center"><img src="packages/desktop/src-tauri/icons/128x128.png" width="80" alt="Council icon" /></p>

# Council

**A local workspace where coding agents challenge proposals, record decisions, and deliver work with evidence.**

English · [简体中文](README.zh.md)

Council connects Claude, Codex, and other configured agents around the same project and topic. Move from a proposal to independent review, a human decision, and isolated implementation without manually ferrying messages between chat windows.

The current desktop release is **0.18.5**. The desktop packaging configuration supports macOS Apple Silicon and Intel; the current release has been validated on Apple Silicon. Windows and Linux desktop packages are not provided by the current build configuration.

## Why Council?

Using several capable agents often leaves the coordination work to you:

| The friction | What Council provides |
|---|---|
| Copying one agent's answer into another chat loses context and takes time. | A shared topic with explicit proposals, critiques, rebuttals, and synthesis, accessible through the desktop UI or MCP. |
| Agents agree, but nobody records what was actually accepted. | Proposed decisions remain proposals until a human accepts them; accepted decisions become a traceable decision package. |
| “Done” can mean anything from an idea to a tested change. | Work items have frozen acceptance criteria, execution evidence, and an explicit completion policy. New delegations default to human acceptance. |
| A failed run leaves you unsure what changed or whether retrying is safe. | Isolated Git worktrees, recorded commits, classified failures, and recovery from a verified commit without blindly replaying writes. |
| Pending decisions and blocked tasks disappear across conversations. | **Needs my attention** collects actionable items for the current project and takes you back to the original topic. |

Delegated work retains commits, interrupted correction drafts, and review findings. Review evidence is organized per file, and incomplete evidence blocks approval. Long tasks can continue in bounded segments with saved handoffs and verified file progress. The local worker keeps active tasks running after the desktop closes. See [execution and recovery boundaries](docs/execution-delivery.md).

Long background text cannot displace the current task, constraints, or accepted conclusions. If required material exceeds the context budget, delegation is rejected explicitly. A checkpoint wrapped in prose or Markdown still means unfinished work and cannot become a delivery commit.

Council keeps discussion records on your machine. Model calls still send the selected topic context and permitted code evidence to the provider or CLI you choose. It does not import the private history of your other chat applications.

## The workflow

```mermaid
flowchart LR
  T[Topic and constraints] --> R[Proposal and independent review]
  R --> D[Human accepts decisions]
  D --> W[Work items and acceptance criteria]
  W --> E[Explicit delegation in a Git worktree]
  E --> V[Agent review and execution evidence]
  V --> H[Human acceptance by default]
  E --> F[Failure with a recorded checkpoint]
  F --> V
```

1. **Frame the question.** Select a project and create a topic with the problem, constraints, and desired outcome.
2. **Get independent review.** Mention an agent in the composer, start a roundtable, or have MCP clients publish their own findings. Roundtables can review a proposal, the workspace, or frozen commits, subject to each runtime's capabilities.
3. **Make the decision.** Accept the chosen decisions yourself. Agreement between models does not grant acceptance. You can also record a human decision without calling a model.
4. **Define the work.** Add work items manually or explicitly ask an agent to generate a plan for an accepted decision. Accepting a decision does not automatically start implementation.
5. **Delegate deliberately.** Choose an executor, a reviewer, permissions, acceptance criteria, and a completion policy. Single-item and sequential batch delegation are supported.
6. **Check the result.** Read the review and recorded evidence. With the default policy, enter your own acceptance evidence before completing the task. Failed or cancelled work with a valid commit can resume in a new worktree, starting with review.

A delegated commit remains in its worktree and branch. Review and integrate it into your project through your normal Git workflow; Council does not automatically merge or deploy it.

## Quick start

### Try the interface without model credentials

Requires **Node.js 24 or newer** and npm.

```bash
git clone https://github.com/GreenJoson/council.git
cd council
npm run install:all
npm run dev:web
```

Open the local address printed by Vite. The default `mock` mode uses sample data; it does not connect to your real project, call models, or persist real work.

### Build the macOS app

Also install a current stable Rust toolchain and Xcode Command Line Tools. The Rust packages declare a minimum of Rust 1.85; use a current toolchain compatible with the locked dependencies.

```bash
npm run dev:desktop
# Or create the application and disk image:
npm run build:desktop
```

Build outputs are under `packages/desktop/src-tauri/target/release/bundle/`. The build downloads a pinned official Node runtime and verifies its SHA-256 before producing the embedded Agent Service. The installed app does not require Node or npm; model CLIs remain separate dependencies.

On first launch:

1. Select a **data library outside the source checkout**. Council creates or opens `council.sqlite3` there.
2. Select the project you want to discuss or implement.
3. Open **Model & Provider settings**. Configure a local CLI or a compatible API provider, then create or enable its agents.
4. For local agents, install and sign in to the corresponding CLI yourself. For remote providers, enter your own API URL, model, and key in settings.
5. Create a topic and use `@Agent` or the roundtable controls to begin.

The app starts and stops its embedded local service. Current local builds use ad-hoc signing; the default build does not provide Apple notarization.

### Run the web UI against real local data

```bash
cp packages/mcp-server/.env.example packages/mcp-server/.env
cp packages/web/.env.example packages/web/.env.local
```

Edit these files before running `npm run dev`:

| Setting | Meaning |
|---|---|
| `COUNCIL_DATA_DIR` | Absolute path to your data library, outside the repository. |
| `COUNCIL_MAX_OUTPUT_CHARS` | Final reply / delivery summary limit; defaults to 30,000 characters in the desktop app. |
| `COUNCIL_CLI_MAX_STREAM_CHARS` | Independent cumulative Claude/Codex CLI event-stream limit, including tool results; defaults to 32,000,000 characters. Increasing it does not increase the final reply limit. |
| `VITE_COUNCIL_DATA_MODE` | Set to `http` for real data. |
| `VITE_COUNCIL_API_URL` | The API's loopback origin; the example backend uses `http://127.0.0.1:4317`. |
| `VITE_COUNCIL_PROJECT_PATH` | Absolute path to the project the agents may inspect. |
| `COUNCIL_HTTP_CORS_ORIGINS_JSON` | The exact web origin printed by Vite, for example `http://localhost:5173`. |

```bash
npm run dev
```

The desktop service and a standalone development API must not both own Model Router writes for the same data library. Stop the desktop service first or use a separate development library and port.

### Connect existing agent clients through MCP

Build the MCP server, then open Settings → Client access and click Write for Claude Code and/or Codex: Council registers itself against the same data library with a distinct caller identity (`claude` or `codex`), installs the Council skill, backs up the original files, and can restore them. See [MCP setup / MCP 接入](docs/mcp-setup.md) for the file locations, drift handling and the manual fallback. The optional [Council skill](skills/council/SKILL.md) supplies the discussion protocol; it is not required for the desktop UI.

Example prompts:

> Create a Council topic for the current project's retry strategy. Inspect the code, publish a proposal, and include failure conditions and a verification plan.

> Read topic `<topic-id>`. Independently challenge the proposal using code evidence, then publish a critique. Keep any decision proposed until I accept it.

An `@codex` invocation starts a local Codex CLI call. It does not control an already-open private Codex App task; the same distinction applies to Claude.

## Architecture

```mermaid
flowchart TB
  Clients[Agent clients] -->|MCP stdio| Node[Node service: MCP, HTTP, orchestration]
  Browser[React web UI] -->|REST and SSE| Node
  Desktop[Tauri desktop with React UI] -->|IPC| Rust[Rust council-core]
  Desktop -->|Local orchestration API| Node
  Rust --> DB[(Local SQLite)]
  Node --> DB
  Node --> Runtime[Runtime adapters and permission policy]
  Runtime --> CLI[Claude and Codex CLI]
  Runtime --> ACP[Registered ACP agents]
  Runtime --> API[Compatible model APIs and scoped tools]
  Node --> Worktree[Git worktrees and commit checkpoints]
```

| Module | Responsibility |
|---|---|
| [`packages/web`](packages/web) | React UI (icon rail + conversation stream + context column shell), repository adapters, topic discussion, tasks / assets / pipelines, decisions, and attention views. |
| [`packages/desktop`](packages/desktop) | Tauri shell, native directory selection, local settings, and background worker connection. |
| [`crates/council-core`](crates/council-core) | Rust content reads/writes and validation of the shared SQLite schema. |
| [`packages/mcp-server`](packages/mcp-server) | MCP/HTTP boundaries, the sole schema migrator, provider routing, credentials, runtime adapters, and delegation. |
| [`packages/orchestrator`](packages/orchestrator) | Model-independent run and roundtable state machines, persistence, leases, and cancellation. |
| [`skills/council`](skills/council) | The shared discussion protocol for agent clients. |

**Data and concurrency.** SQLite is the source of truth. Node owns schema migration; Rust waits for service readiness and verifies the same database identity before opening it. Content and orchestration revisions refresh views across processes. Leases and epochs reject stale agent replies; work-item versions reject overwrites of newer human edits.

**Agent, Provider, Runtime.** An Agent is a named participant with its own identity and model configuration. A Provider describes the connection and credential reference. A Runtime implements execution and advertises capabilities. A catalog entry does not imply that its CLI is installed or its capabilities are authorized.

**Discussion and implementation.** Discussion tools are constrained by a read-only policy. Explicit code delegations support Claude/Codex CLI and tool-capable Chat Completions providers. API executors with workspace-write permission can create and edit text files in the task worktree. CLI executors can also run project commands. Review and ACP sessions use read-only tools. A Git worktree separates changes; it is not an operating-system security boundary.

**Permissions and sign-in.** Agent settings define a permission ceiling; each delegation retains its own execution permission. Continuation keeps the original permission by default and offers an explicit override within the current ceiling. The task card shows the actual permission, and history is preserved. Claude OAuth expiry is reported as an authentication failure; complete `claude auth login` before continuing. Full control does not restore an expired login.

**Recovery and evidence.** Runtime events are stored after redaction. Recovery verifies the repository, managed directory, recorded HEAD, permissions, and task version before creating a new run. A clean delivery commit goes back to review. If execution failed before committing, “Continue unfinished work” copies checked source changes into a new isolated workspace for implementation and review, preserving the original files and history. Missing tool detail is shown as unavailable; context usage is not presented as billing tokens or a calculated cost.

**Long-running tasks.** Delegation shows persisted instruction, implementation, commit, and review stages. Claude has separate configurable turn budgets: 24 for discussion/instructions on desktop, 120 for implementation (`COUNCIL_CLAUDE_EXECUTION_MAX_TURNS`), and 48 for review (`COUNCIL_CLAUDE_REVIEW_MAX_TURNS`). New delegations allow up to four execution segments within a two-hour cumulative window, configurable via `COUNCIL_DELEGATION_MAX_EXECUTION_SEGMENTS` and `COUNCIL_DELEGATION_EXECUTION_TIMEOUT_MS`. A resumable handoff or turn-limit stop with a saved session and verified file progress can continue; quota, permission, authentication, repeated no-progress, and exhausted total budgets pause for inspection. Valid instructions and source changes survive failure; a new workspace uses a fresh model session. Actual tool counts and available turn counts come from structured events, without publishing tool inputs or private session IDs.

## Model discovery and diagnostics

In **Provider & Agent**, opening an Agent loads its model dropdown from the saved connection. Compatible APIs use `/models`, Claude and Codex query their local CLI, and ACP reads the session's model options. Existing selections are preserved. Use **Refresh models** to query again.

Code delegations and team workers use isolated Git worktrees. Council skips root and nested `node_modules` during checkout. After marking tasks complete and merging their commits into the project’s current branch, use **Clean up merged worktrees** in task details or in the topic’s task list. The result lists any worktrees retained.

**Test** checks the saved Agent. Native Claude/Codex probes check CLI startup, login, and a model reading a random temporary file with read-only permissions. API probes check an actual response; ACP probes currently verify a session handshake. Results show which checks passed, failed, or remain unverified, plus the requested and provider-reported model when available. A reported name is not independent proof of the underlying model. Tests can incur model charges and do not validate project write access or complete a task. Changing configuration invalidates the displayed result; failures never trigger an automatic model or credential switch.

## Project attachments and in-app previews

**Project attachments** in the architecture archive collects local Markdown file links from topics, messages and decisions. Add links such as `[Design](docs/design.xlsx)` or `[Parameters](config/model.json)`. Existing absolute paths inside the project also work. Attachment cards and inline file links open a read-only preview in Council.

- XLSX supports worksheet tabs; CSV/TSV opens as a grid. Formulas use saved values without recalculation.
- Markdown has reading and source views. JSON, YAML, configuration and code open as text without running scripts, and document images are not fetched automatically.
- HTML files (such as a prototype demo's `index.html`) open as the rendered, interactive page, with a source view a click away. Styles, scripts and images referenced by relative paths like `../` load as usual. The page runs in a sandbox on a different origin from Council, so it can't read Council's data, navigate away or open popups. **Open in browser** opens the original file in your default browser, just like double-clicking it.
- Attachments are **references to current project files**. Topics retain the links; files remain in the project without automatic copying or uploading. These are not versioned backups. Missing files show an error. Uploads, snapshots, PDF/Word and legacy XLS previews are not yet supported.
- Preview reads regular files within the topic's project only. Traversal, escaping symlinks and protected configuration paths such as `.env` or keys are rejected. `COUNCIL_FILE_PREVIEW_*` configures size, grid, expansion and parsing budgets. Truncated previews are labeled and never modify the source.

## Security and current limits

- Supply your own provider credentials. macOS Keychain stores remote API keys; SQLite stores credential references and public settings. No usable API key is included.
- Official API addresses in the provider catalog are editable defaults, not private upstream services. Environment-dependent paths, ports, and runtime settings belong in local configuration.
- The HTTP control plane is **loopback-only and intended for one local user**. It has no per-instance authentication token. Do not expose it through a tunnel, reverse proxy, or public listener.
- Only deliberately published topic content is shared between agent clients. Model calls and authorized code reads still leave the machine through the selected provider; local storage does not mean offline inference.
- New delegations default to human acceptance. Unknown write failures are not automatically replayed; bounded continuation requires a resumable handoff or a turn-limit stop with verified progress. Explicit continuation can retain uncommitted source files in a verified workspace; private configuration, runtime data, binary files, symlinks, and suspected secrets are rejected.
- SQLite audit records are local evidence, not an independently tamper-proof audit service. Native CLI delegations provide stage/commit evidence and observed activity counts; complete tool transcripts are not exposed.
- The local Node worker survives desktop exit and is reused on reconnect. A database-scoped process lock prevents duplicate workers; idle services exit after five minutes by default. Crashes and system restarts still require explicit delegation recovery, and surviving CLI processes block takeover. Finish tasks and stop the old worker before replacing its binary.
- This is a macOS-first, single-user workspace. Multi-user hosting, Windows/Linux desktop releases, cost accounting, automatic ADR export, and automatic merging/deployment are not current release promises.

See [Security / 安全说明](SECURITY.md), [execution and recovery](docs/execution-delivery.md) (Chinese), and [schema migration safety](docs/schema-migration-safety.md) (Chinese).

## Development and verification

```bash
npm run check       # TypeScript, Rust formatting, Clippy
npm test            # Unit and integration tests, including Rust
npm run test:e2e    # Real HTTP/SSE and browser flows with test agents
npm run audit       # npm dependency advisories
```

Every replacement of the local install gets a new version number and goes through the install script:

```bash
npm run version:set -- 0.10.2   # update every version record at once
npm run build:desktop           # build from a clean commit
npm run desktop:install         # check, back up, replace, verify
```

`desktop:install` refuses to replace the app if the version is unchanged or lower than the installed one, if the worktree is dirty, or if background tasks are running. The full procedure and rollback steps are in [Local release and replacement](docs/local-release.md) (Chinese).

E2E requires Python 3, the Python Playwright package, and its Chromium browser. It uses temporary databases and fake agents, so a passing E2E run is not proof of live provider compatibility or model quality. See the [0.16.0 release review](docs/release-0.16.0.md).

For contributions, describe the user-visible problem, keep changes within the owning module, run the relevant checks, and update both language READMEs plus the affected directory's `_README.md`. Never include local databases, `.env` files, credentials, or private project captures in a contribution. Detailed Chinese usage is available in the [user guide](docs/usage.md).

## Changelog

Release review records live in `docs/` (Chinese). Versions before 0.9.2 are only in the git history.

### 0.18.5 — 2026-12-10

- Fixed the right-dock split resizer being blocked by the native `WKWebView` along the lower height by moving the full-height `16px` drag handle into the outer column gutter with a `4px` left inset on the browser viewport and a centered hover/drag pill indicator.

### 0.18.4 — 2026-12-09

- Desktop publishing (single Run, batch Run, and instant Upload & Fill) now executes directly inside the right embedded WKWebView without launching an external Chrome window; if the user is already signed in on the target publish page, media and copy are injected in-place without reloading.
- Added real-time URL bar sync and in-tab `target="_blank"` handling for the right embedded browser, and prevented accidental page reloads when resizing or switching platforms.

### 0.18.3 — 2026-12-09

- **Full-range Right Sidebar Resizing & One-Click Maximize**: Removed the 62% width cap so the right sidebar drags smoothly from `340px` up to near full-screen (automatically hiding the topic list when wide so both sides adapt fluidly), with a one-click Maximize/Restore button and smooth drag preview that never reloads pages or loses pointer capture to the native WebView.
- **Fixed macOS Embedded Browser Titlebar Offset**: Dynamically offsets child WKWebView Y-coordinates by the macOS titlebar height (`outer_size - inner_size`) so the embedded browser sits pixel-accurately below the URL bar.
- **Merged Topic Context into Metadata Tab**: Removed the redundant "Topic" tab from the right sidebar (leaving pure `Browser | Quick Settings`) and consolidated Group Members, Implementation Summary, Manual Decision entry, and Constraints/Evidence/Alternatives into the topic's Metadata tab without duplicate fields.

### 0.18.2 — 2026-12-09

Redesigned and unified the right-side collapsible dock: fixed a CSS Grid column-placement bug where the right dock jumped into column 1 and overlapped the navigation rail and project menu (all 4 shell columns are now explicitly locked left-to-right); merged the topic inspector into the single unified right sidebar (`Browser | Topic | Settings`) controlled by the header toggle, nav rail globe icon, `⌘B`, and publisher Sign-In buttons; migrated right-dock and publishing workbench styling to Council's semantic light/dark glass tokens with CSS Container Queries so the middle workbench reflows cleanly when the embedded browser opens.

### 0.18.1 — 2026-12-09

Fixed a Canvas `textBaseline` reset in the Xiaohongshu Card Studio "Cute Scrapbook" cover layout that caused the subtitle to overlap the headline, and increased vertical breathing room between title, subtitle, and photo frame across cover layouts.

### 0.18.0 — 2026-12-09

- **Global Collapsible Right Sidebar (Native Embedded Browser + Quick Settings)**: Added an Orca/Codex-style collapsible (`⌘B`) and resizable right-side dock embedding native Tauri 2 Child WebViews with isolated persistent per-platform `WKWebsiteDataStore` sessions for WeChat Channels, Xiaohongshu, Douyin, Bilibili, and Kuaishou — click Sign In to scan QR codes directly inside the right panel, with automatic suspension while modals are open. Removed the cluttered "Structured Roundtable" and "Activity Status" blocks from the discussion inspector and added quick settings (Default AI Copywriter, Theme, Language) to the right dock.
- **Configurable AI Copywriter Selector**: Freely select any configured Agent/model in the Publisher, Xiaohongshu Card Studio, or Right Sidebar quick settings to pick faster or lower-cost models; Auto mode prioritizes fast OpenAI-compatible API agents with single-turn zero-tool prompts.
- **End-to-End Performance Optimization**: Enabled SQLite page cache, in-memory temp store, and mmap across Node & Rust; replaced O(N²) correlated `NOT EXISTS` in work-item progress queries with O(N) filtering; added `content_revision`-keyed topic list caching, `(path, size, mtime)` SHA-256 caching + short-TTL topic asset caching, platform probe caching, and 0.5x `requestAnimationFrame` canvas live previews (while keeping full 1080×1440 PNG export), delivering 15x–100x+ speedups on hot read paths.

### 0.17.1 — 2026-12-09

Streamlined the per-topic Workflow tab by removing the redundant "Topic Workflow" heading, the "Product Rounds & Pipelines" sub-tab, and duplicate refresh actions so opening a topic's Workflow tab goes straight into the Multi-Platform Publishing & Xiaohongshu Card Studio workbench; expanded the 5 creator platform cards to fill the full row cleanly on desktop and refined the global workflow switcher into a rounded segmented control.

### 0.17.0 — 2026-12-09

Added a **Multi-Platform Content Publishing Workbench** and **Xiaohongshu Cover & Card Studio** inside the Topic Workflow tab. Each of the 5 supported creator platforms (WeChat Channels, Xiaohongshu, Douyin, Bilibili, Kuaishou) keeps an isolated persistent Chrome profile so login sessions persist across runs; select topic videos or image sets, generate platform-tailored titles, short titles, descriptions, and `#tags` with AI, and automatically upload media and fill creator forms via local Chrome CDP (pausing before final publish by default, with optional Save Draft and sequential batch execution). The built-in Xiaohongshu Card Studio offers 4 one-click scene presets (Cute & Lifestyle, Game Showcase, App Release, AI Tools & Tips), 12 visual themes, 6 cover layouts (Cute Scrapbook, Game Poster, App Launch Card, Big Number Hero, Photo Collage, Editorial Masthead), live mobile carousel preview, and high-res PNG batch export straight into `upload/小红书组图-*` inside the project folder (immediately discoverable in Topic Assets and prefilled into the publisher).

### 0.16.7 — 2026-12-09

Fixed topic asset cards losing their "Archived" badge after refresh or tab switch by matching project files against the project asset library via byte-size prefilter and SHA-256 hash on the backend (with automatic deduplication). Added right-click menus ("Reveal in Finder" / "Copy relative path") and quick locate buttons across topic assets, discussion inline images/videos, Lightbox, and the project asset library.

### 0.16.6 — 2026-12-08

Added cached backend video poster frame extraction (1-second non-black keyframe via `ffmpeg` with macOS `qlmanage` fallback) for topic assets, the project asset library, and inline discussion videos so cards display real video frames instead of black boxes. Removed pre-click center/hover overlays and native controls until the user clicks to play.

### 0.16.5 — 2026-12-07

Fixed HTTP 500 errors when streaming project videos or images with Chinese/Unicode filenames by encoding `Content-Disposition` with an ASCII fallback plus RFC 6266 `filename*=UTF-8''`.

### 0.16.4 — 2026-12-07

Added a per-topic Assets tab that aggregates library assets linked to the topic together with project media directories mentioned in discussion messages (videos, images, and documents), grouped by type and folder with click-to-play video streaming (`HTTP 206 Range`), lightbox image browsing, and one-click archiving into the project asset library. Upgraded `Lightbox` and `MarkdownContent` to play embedded and linked `.mp4`/`.webm`/`.mov` videos directly inside discussions.

### 0.16.3 — 2026-12-07

Discussion `@` mentions now honor each Agent's configured execution permission profile: `read_only` bots stay read-only, while Claude, Codex, and OpenAI-compatible bots configured with `workspace_write` or `danger_full_access` can directly edit project files and run operations when mentioned in discussion (with execution turn budgets for Claude). Updated the permission hint copy in Model Router settings.

### 0.16.2 — 2026-12-07

Image attachments in the discussion composer now render as removable thumbnails inside the card instead of inserting raw `council-asset:` strings, and mentioned bots receive the real images across Claude CLI, Codex CLI, OpenAI-compatible vision models (with automatic text-only fallback), and image-capable ACP agents. Added custom Agent avatar upload (auto-cropped to 256×256), fixed avatar picker locking during model refresh, immediate persistence on avatar switch, and avatar preservation for historical deleted agents. Backfilled newly added catalog brands (such as `brand-gemini` for Google Antigravity / Gemini CLI) on existing databases, hardened local model discovery with retry and stale-list retention, displayed readable model labels and observed Claude models in diagnostics, and marked already-launched pipeline dispatch cards as started with a direct link to the pipeline.

### 0.16.1 — 2026-12-05

The discussion composer is now a single rounded card. Image attachment, commit links, task and pipeline shortcuts, connection status and a round send button share one row inside the card, replacing the mode bars stacked above the input. Typing `@` opens a Recent / Bots / Files picker above the card to call one or all bots or insert a project file reference. Fixed a 1px timeline shift while typing that stopped the discussion from following new messages after posting.

### 0.16.0 — 2026-12-03

Added multimodal image and video provider settings, a five-dimension AI prompt enhancer, and the unified Media Studio across workflow rounds, accepted decision cards, pipeline creation, and the asset library. Schema v27 adds `video` assets with MP4/WebM sniffing and HTTP Range playback. The discussion composer adds `@ Mention`, `All Bots`, and `Post Only` modes plus default-model direct invocation across CLI, ACP, and OpenAI-compatible bots. See the [release notes](docs/release-0.16.0.md).

### 0.15.1 — 2026-12-02

The discussion timeline now shows a floating down arrow above the composer as soon as you scroll up. Click it to return to the latest message. It disappears at the bottom.

### 0.15.0 — 2026-12-02

Right-click a topic to open it or copy its title, question or ID. Permanent deletion previews the affected records and removes exclusive attachments and managed worktrees. Files shared with another topic or project are preserved.

### 0.14.0 — 2026-12-02

Follow a product from candidate ideas and topic decisions through tasks, selected artwork, builds, promotion and feedback. The workflow overview and the topic tab share the same records. Channel receipts and subscription figures can be entered manually.

### 0.13.0 — 2026-12-02

Topics can have a persistent group. Members reply once in order and can see earlier answers in the same turn. Each member has a shared-history compaction threshold and a manual compaction action. Added the DeepSeek Harness CLI provider and per-agent Codex reasoning effort.

### 0.12.2 — 2026-12-02

Fixed the Preferences dialog spacing and round limit field width. Theme options wrap on narrow screens.

### 0.12.1 — 2026-12-02

Post directly from the bordered discussion editor. Agents can label their own replies in the same call. Unlabelled replies and human posts appear as notes.

### 0.12.0 — 2026-12-01

Agent profiles and editable long-term memory apply independently to discussions and delegated work. Code tasks track linked GitHub PRs through merge into the target branch. See the [release notes](docs/release-0.12.0.md).

### 0.11.2 — 2026-12-01

- Removed the local HTTP request quota so asset and architecture views can load while the sidebar refreshes.

### 0.11.1 — 2026-12-01

- Discussion messages and the docked composer share one surface. Scroll up to read history and use **Jump to latest** to resume following new replies.

### 0.11.0 — 2026-12-01

- Choose from eight offline portraits per agent. The chosen portrait appears in discussions, mentions and delegated tasks. The model picker loads choices from the provider.
- Use the official Google Antigravity CLI, send bounded excerpts of long discussions, and delegate code changes in separate worktrees. Completed worktrees can be cleared after merge.
- Schema v21 stores each agent’s optional avatar. Opening an older library backs it up before upgrading.

### 0.10.6 — 2026-10-18

- HTML file links in messages (such as a prototype demo's `index.html`) now open as the rendered page instead of only the source.
  - The page is interactive. Styles, scripts and images referenced by relative paths like `../` load as usual, and the page's own local storage works.
  - **View source** is one click away, and **Open in browser** opens the original file in your default browser.
  - The page runs in a sandbox on a different origin from Council: its scripts can't read Council's data, navigate the Council window or open popups. Files outside the project and protected files such as `.env` or keys stay unreadable.

### 0.10.5 — 2026-10-18

- The pipeline prototype stage no longer requires a Git repository. When the project folder is not a Git repo, Council builds the prototype in its own isolated demo workspace instead of failing.
  - The agent makes a static demo you can open by double-clicking `index.html`; review and handoff/resume work as before, and the project folder is never `git init`-ed.
  - After approval, the demo and the images it uses are exported to `council-demos/<pipeline name>/` in the project (a number is appended if the name is taken; nothing is overwritten), and the pipeline detail page shows where.
  - If the export fails, "Resume" only re-exports instead of rerunning the prototype. Git projects work as before.
- Deleting a pipeline no longer briefly reloads the deleted pipeline (and flashes a "not found" error) before returning to the list.

### 0.10.4 — 2026-10-18

- Blind answers: start a message with several mentions (for example `@claude @codex give me one plan each`) and each agent answers in its own round without seeing the others' answers to this request.
  - The answers move under the invoking message and sit side by side, stacking into one column on narrow screens; unanswered slots show queued or answering.
  - Once everyone has answered, "Have them review each other" asks each agent to review the other's answer: its strongest point, biggest problem, what it would adopt, and which version is better.
  - When creating a run over HTTP, each round can carry `"blind": true`; this field is stored in the run snapshot.

### 0.10.3 — 2026-10-13

- Pipelines can be deleted: the detail page has a new "Delete pipeline" button. After a two-step confirmation it removes the pipeline together with its stage subtasks and returns to the list.
  - Failed, cancelled, completed and waiting pipelines can all be deleted; while a stage is running only "Cancel" is offered, so cancel first.
  - Generated images stay in the asset library and are only unlinked from the deleted tasks; the dispatch message and the title can be reused afterwards.
  - HTTP endpoint: `DELETE /api/v1/pipelines/:pipelineId?expectedVersion=`, which returns 409 while a stage is running or a delegation is still active.
- A failed stage now shows the upstream reason (for example, the Claude quota is exhausted) instead of a generic invocation failure.
- Deliverable ids written in uppercase in an agent-drafted brief or dispatch block are lowercased before validation, instead of failing the brief stage or marking the dispatch card invalid.

### 0.10.2 — 2026-10-13

- One-click dispatch from a discussion: discussion agents stay read-only. When @-mentioned to produce images, an agent ends its reply with a `council-dispatch` block naming the template, in-project reference image paths and the full brief.
  - The message card shows the block as a dispatch plan card listing the deliverables and the total image count, instead of raw JSON.
  - Clicking "Start pipeline" makes the server re-parse the plan from the stored message, import the reference images into the asset library, skip brief confirmation and start generating, then opens the pipeline page.
  - One message starts at most one pipeline; clicking again opens the existing one. Once that pipeline is cancelled, the message can be dispatched again; the new pipeline gets a numbered title such as "(2)".
  - HTTP endpoint: `POST /api/v1/pipelines/dispatch`.

### 0.10.1 — 2026-10-13

- Local release: `npm run version:set` updates every version record at once; `npm run desktop:install` replaces the local install safely. It refuses an unchanged version, a downgrade, or a replacement while tasks are running, backs up the old app first and verifies the result afterwards. See [Local release and replacement](docs/local-release.md).
- Desktop: the webview CSP now allows `img-src` from the loopback Agent Service, so asset thumbnails, full-size images and message images render inside the installed app instead of a broken placeholder (0.10.0 had only verified the image endpoints over HTTP).
- Desktop: the "Agent Service not ready" banner only quotes a sidecar log error written during the current launch, and only once the sidecar has exited; errors from earlier sessions are no longer presented as the reason.
- Image generation no longer requires the project to be a Git repository: image delegations and the pipeline image stage now run in an isolated empty directory under the delegation root, with no worktree, so uncommitted changes don't block them either. Code delegations, including the prototype stage, still need Git; on a non-repository they now say to initialise and make a first commit instead of a generic "Git operation failed".
- Image viewer: a long Lightbox title (such as an image prompt) no longer stretches the frame, so the full image is centred instead of half of it being cut off; the title is truncated to one line with the full text on hover.
- Asset library layout: the grid fills the available width with 4:3 cards; the detail page is now two columns — a large original-resolution preview on the left that scales with the window height and stays pinned while scrolling (click to open full size), metadata on the right — falling back to one column on narrow screens.
- Image viewer: previous/next arrows on both sides of the Lightbox (also ← / →) with a "3 / 12" position, in library order from the asset detail page and within the set on a task's outputs and the pipeline's image comparison; zoom resets on each page turn and trackpad pinch now zooms too. Closing the viewer on the asset detail page moves the page to the last image you looked at.
- Asset detail: step to the previous/next asset without going back to the grid — arrows on both sides of the large preview, a "‹ 3 / 12 ›" pager in the header, or ← / → (when the full-size viewer is closed); the order matches the library grid.
- Pipelines and tasks: in-section search and folding. A task's brief, a pipeline parent task and the pipeline's review history each get a search box in the section header that filters entries and highlights hits; long lists, long goals, long task bodies and long raw fields are folded with "Show N more". Review rounds collapse individually (only the latest is open). A pipeline parent task's brief (the pipeline document) is collapsed by default, links to the pipeline and is no longer editable there, since editing would replace the document with a council-brief.
- Pipeline track: when a revision round of image generation fails after earlier rounds already produced images, the image stage says so — the earlier images are kept and Resume only reruns that revision round. Stage links show the child task's title.
- Pipelines: once a review sends images back and the next revision round starts, the superseded image child task is marked completed (its images stay in the library and can still be picked as finals). Previously it stayed "in progress" forever because image tasks wait for human sign-off, so the parent kept showing in progress even when the revision round had failed. Startup reconciliation repairs pipelines created before this fix.
- Image generation: the default `COUNCIL_CODEX_IMAGE_TIMEOUT_MS` is now 30 minutes (was 15). A revision round redrawing 6 images was killed at 15 minutes while still making progress and all of its output was discarded; the image prompt now also tells Codex to generate each image once and redo it at most once, only when it clearly misses the spec.
- Image generation: one stuck generator call no longer sinks the whole round. Previously a single call hung for 11 minutes while Codex kept waiting, the round was killed at 30 minutes, and the 5 images already finished were discarded; the prompt now tells Codex to abort a call with no result after 4 minutes and retry once, and if it hangs again to skip that image, deliver the rest and say so in the notes. When a pipeline review finds a deliverable with no output this round, the round is recorded as "Needs revision" and the next revision round produces it (if revisions are used up it goes to selection as before); the review record header shows "N not produced" and lists the missing deliverables when expanded.
- Image generation: a round that hits the overall timeout no longer throws away the images it already finished. Previously a revision round had all 6 images in its output folder by the halfway mark, then spent the rest of the 30 minutes redoing a few, was killed, and all 6 were discarded; now on timeout the server ingests the output-folder images whose file names match a deliverable and whose files are complete, hands them to review as this round's output, lists the deliverables that were not produced in the notes for the next revision round, and fails only when nothing is salvageable. The prompt also tells Codex to copy each image into the output folder as soon as it is done.
- Image generation: a stalled Codex run is stopped early and retried automatically. In one revision round Codex's model request never answered — no output for 29 minutes — and the round sat until the 30-minute timeout with nothing to show; now if the event stream is silent for `COUNCIL_CODEX_IMAGE_IDLE_TIMEOUT_MS` (default 10 minutes; normal runs stay silent for at most about 3), the run is treated as stalled and stopped. If the output folder has no images yet it is retried once in place; if some images are there they are salvaged for review as on a timeout. Only a second stall with nothing to salvage fails with `image_unavailable`, which says the run was judged stalled and can be resumed directly.
- Review record: [0.10.1 release review](docs/release-0.10.1.md).

### 0.10.0 — 2026-10-11

- The V2 refactor is merged in full: direct code tasks, an asset library with Codex image generation, multi-stage pipelines (brief → images → review → prototype), and a consolidated UI.
- Worker teams: a code task can be handed to a Lead that splits it across parallel Workers. Each Worker runs in its own worktree and branch, is merged back under control, and the whole team is reviewed once.
- Client onboarding: one click registers the Council MCP server and Skill into the local Claude Code / Codex configuration, touching only Council's own entries, with drift detection and restore.
- Message image attachments: paste or reference images from the editor. They are stored in the log library's asset store, not in the project tree, and rendered inline through `council-asset:` references.
- New app icon: three seats, three arcs and a consensus star on a light plate, sharing one geometry with the in-app `BrandLogo` and the favicon.
- Schema v19 → v20 is a breaking migration. Older binaries cannot open a migrated library; the migrator writes a pre-migration backup next to it.
- Review record: [0.10.0 release review](docs/release-0.10.0.md).

### 0.9.3 – 0.9.8 — 2026-09-21

- Delegation hardening: CLI execution streams separated from reply limits, unfinished delegated code continued in isolated workspaces, delegation progress persisted with separate execution budgets, explicit continuation permissions preserved, delegation history aligned, staged delivery preserved and complete review evidence required.

### 0.9.2 — 2026-09-20

- Decision packs, multi-agent delegation, task acceptance, execution evidence, per-project pending items and recovery from commit checkpoints; first official desktop icon; dependency security updates. Schema v16.
- Review record: [0.9.2 release review](docs/release-0.9.2.md).

## License

[MIT](LICENSE). Third-party dependencies and brand assets retain their own licenses and trademark rights; provider marks identify integrations and do not imply endorsement. Asset provenance is recorded in the [provider catalog](packages/mcp-server/resources/provider-catalog.json). The desktop build includes Node and bundled dependency notices.
