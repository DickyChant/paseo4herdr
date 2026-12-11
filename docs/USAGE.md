# Using paseo4herdr

This guide covers day-to-day use of `v0.2.0-alpha.1`. See the [README](../README.md) for setup and [TROUBLESHOOTING.md](TROUBLESHOOTING.md) for common problems.

## The Herdr screen

Open it from **Herdr** in Paseo's sidebar, from the command center (**Open Herdr home**), or from the **Herdr** button in the composer of any Herdr chat. It refreshes every 4 seconds, and **Refresh** reloads it at once.

The screen shows, top to bottom:

| Element | What it is |
|---|---|
| **Herdr unavailable: …** | Red line when the plugin can't reach Herdr. The text names the socket it tried. See [Herdr is unavailable](TROUBLESHOOTING.md#herdr-is-unavailable). |
| Workspace cards | One card per Herdr workspace, titled with the workspace's name, with its folder (the first pane's working directory) and every terminal in it, agents and plain shells alike. A workspace with none shows "No terminals in this workspace." |
| Terminal rows | One row per Herdr pane in the workspace's tabs. See below. |
| **New agent in this workspace** | At the bottom of a workspace card that has a folder. Creates a new pane in that Herdr workspace (a shell, nothing is launched) and binds a Paseo chat to it. See [Starting a chat](#importing-an-agent-or-starting-one). |
| **Open existing agent** | At the top. A picker of Herdr agents only (panes with a detected agent), filterable by text; each entry shows its workspace, tab and pane names. Picking one opens its chat, or attaches a chat to the running agent first when it has none. |
| **Open existing terminal** | At the top. A picker of Herdr terminals only (panes with no agent), filterable the same way. Picking one opens it as a Paseo terminal running `herdr terminal attach`. |
| **Start a chat** | A folder field plus **New agent**, for a folder that has no workspace yet. It opens a new Herdr workspace in that folder and works on its first pane, like **New agent in this workspace**. Hidden when Herdr is unreachable. |
| **New workspace** | A folder field, an optional label, and **Create workspace**. Creates an empty Herdr workspace (not focused in Herdr); the label defaults to the folder's name. |
| Machine sections | Below the local cards, one section per saved SSH machine of Herdr (`herdr machine list`), titled with its name and its state, then its workspaces as cards. Shown only when Herdr has saved machines; the local cards then sit under **This machine**. See [Agents on other machines](#agents-on-other-machines). |
| **Connection** | The effective Herdr target (socket, session, whether auto-start is on), the Herdr version when connected, and "(auto-started by Paseo)" when Paseo started the Herdr server. |

### Agent rows

The screen defaults to **Compact** view so every pane fits on a short row: its status badge (symbol and word on wide screens; symbol beside the title with the status word in the place line on phones), name (plus harness on wide screens), where it is (`api-server › tests`, plus a pane name or `pane 2` when the tab holds several panes), one time fact (`read-only` in warning tone when input is unavailable, or a cooling prompt-cache alert if blocked, else last activity, time in state, or session start), and its main button.

Switch to **Expanded** using the **Compact / Expanded** toggle beside **Sort** and **Grouped / Flat** to show all inline times and model, the details block (exact times with their source, folder, raw pane id such as `w2:p1`, raw terminal id, and the attach command with **Copy**), and the secondary actions (**Open in terminal**, **New agent in this pane**, **Restart**, **Archive N duplicate chats**, and **Turn on shell input**). The name is the terminal title with the prompt glyph removed, else the Herdr agent name.

Time in state counts from when the plugin first saw the agent, so right after a daemon restart it reads `≥ 52m`. A time the plugin can't know is left out; prompt-cache estimates apply to Anthropic models only and are always marked "est.".

The row above the cards sets the order and density: **Sort** picks the field (Herdr order by default, last activity, state changed, cache cold at, session started, status, title, harness, model, workspace, tab, pane, folder, has chat, input ready, duplicates), the arrow reverses it, **Grouped / Flat** switches between one card per workspace and one list, and **Compact / Expanded** switches every row on the screen at once (no per-row expand). Picking a field resets the direction to its natural one (newest first for times). Agents with no value for the field go last. Both choices are saved per host (`herdr-overview-view` and `herdr-overview-density`).

Status is Herdr's own: **Idle**, **Working**, **Blocked** (waiting for a decision), **Done** or **Unknown**.

A pane with no agent (a plain shell, vim, a build) is listed too. Its state reads **Shell** or the program's name, never an agent status, and it has no times, no cache estimate and no transcript. It sorts after every agent in the status sort. Its row has **Open existing terminal**, which opens a Paseo terminal running `herdr terminal attach`. In **Expanded** view, a shell with shell input off also shows **Turn on shell input** (see [Shell input](#shell-input-is-off-by-default)).

Actions are buttons in the row; nothing sits behind a per-row menu. **Compact** view shows only the row's single main button; switch to **Expanded** for the secondary actions, details and **Copy**.

| Button | On | What it does |
|---|---|---|
| **Open existing agent** | An agent that has a Paseo chat | Opens that chat. When several live chats are bound to one agent, the newest owns the row. |
| **Open agent** | An agent with no chat yet | Creates a chat attached to the running agent (no new process), loads its earlier conversation, and opens it. Tapping the row's text does the same. |
| **Open existing terminal** | A pane with no agent | Opens a Paseo terminal named `Herdr: <name>` in the pane's folder, running `herdr terminal attach <terminal id>`. |
| **Open in terminal** | An agent (Expanded only, unless it has no chat action) | Opens a Paseo terminal running `herdr agent attach`. Shown only when the daemon can find `herdr` on its `PATH` and the `herdr` CLI would reach the same socket by session name; a custom socket path that the session name wouldn't reach hides it. |
| **New agent in this pane** | A shell with no chat, shell input on (Expanded only, unless terminal attach is unavailable) | Binds a chat to that shell. |
| **Restart agent** / **Restart to enable input** | A restartable agent (Expanded only) | The restart described in [Read-only agents](#read-only-agents-and-restart-to-enable-input). It fails with a message unless the agent is idle or done. |
| **Archive N duplicate chats** | An agent with extra chats bound to it (Expanded only) | Archives them; the row's own chat is kept. |
| **Import it instead** | After "Couldn't open a chat" | Opens the folder's workspace; use Paseo's **Import session** there and pick the agent by the name and pane shown in the toast. |
| **Copy** | Every row (Expanded only) | Copies the attach command to run in any terminal on the same computer. |

- Pi agents use **Pi (Herdr)**. Claude Code, Codex, Cursor CLI and DSH agents use **Claude Code (Herdr)**, **Codex (Herdr)**, **Cursor (Herdr)** and **DSH (Herdr)**, which show the agent's own conversation (see [Claude Code, Codex, Cursor and DSH](#claude-code-codex-cursor-and-dsh)). Other detected agents use **Generic (Herdr)**, which shows screen samples.
- If creating the chat fails, the row shows "Couldn't open a chat: …".

## Agents on other machines

Herdr can reach other computers over SSH as **saved machines** (`herdr machine add`, listed by `herdr machine list`). The Herdr screen lists the agents on those machines below the local ones, one section per machine, with the same cards, rows, sorting and **Compact / Expanded** view. The plugin reads each machine with `herdr --machine <machine> api snapshot` (one SSH round trip for the whole machine) on the daemon host; Herdr's local socket has no machine parameter. The list of other machines refreshes every 5 seconds on its own, so a slow machine never holds up the local list.

Each section's title line says how the machine answered:

| State | Meaning |
|---|---|
| **Online, Herdr 0.9.4** | The last read worked. A Herdr older than 0.9.3 there is shown in warning tone ("chats need 0.9.3 or newer there"). |
| **Checking…** | The first read is still running; nothing is listed yet. |
| **Slow to answer; showing the list from 30 s ago** | A read has taken longer than the screen waits (2.5 s); the previous list stays, and the read keeps going in the background. |
| **Offline: … Showing the last list, from 5 min ago.** | The last read failed or got no answer within 10 s. The reason is Herdr's own (for example "remote Herdr server is stopped or incompatible") or "No answer within 10 s". The last good list stays on screen. An offline machine is tried again after 20 seconds, not on every refresh. |

**Opening a chat.** Tap a remote agent, or its **Open agent** button. The chat uses **Remote (Herdr)** whatever the agent is (Claude Code, Codex, Pi or any other kind): it works like [Generic](#generic-screen-samples), with the agent's terminal text read by `herdr --machine <machine> pane read`, prompts sent by `herdr --machine <machine> agent prompt`, and **Stop** sending `esc` with `herdr --machine <machine> pane send-keys`. Its title ends with ` · <machine>`, and it is filed under your home folder on the daemon host, because the agent's folder is a path on the other computer (so an agent whose folder Herdr doesn't report can still be opened). When the agent in a terminal is restarted or replaced (another process in the pane), its old chat goes read-only and the row no longer links it: **Open agent** attaches a new chat to the new process. The list checks this with one `herdr --machine <machine> pane process-info` per terminal that has a remote chat, only for machines that just answered. An open remote chat checks its agent every 4 seconds (three `herdr --machine` calls); if the machine stops answering, input is suspended like any lost Herdr connection.

**Model, effort and mode of remote agents.** A remote chat whose agent is Claude Code, Codex or Grok has the same pickers as a local one. Each change is typed with `herdr --machine <machine> agent prompt` (and Shift+Tab or a menu number with `pane send-keys`) while the agent is idle, and confirmed from its screen. The remote session file can't be read, so the current model comes from the screen (Claude Code's latest `/model` reply or start banner, Codex's and Grok's status line); Codex's permission mode stays unknown until changed from Paseo. The model lists are this PC's (Claude Code's list, Codex's model cache, `grok models`), and because Paseo asks a provider, not a chat, for its models, **Remote (Herdr)** lists all three kinds' models together: picking one of another kind is refused. Unlike on this PC, the remote machine's own saved defaults are not put back: Claude Code and Grok save a `/model` or `/effort` change there as that machine's default for new sessions, as when typed in its terminal.

**What is not available for remote agents:** their own transcripts (messages, tool calls) are not read, only terminal text; nothing is started, restarted or created on other machines (no **New agent in this workspace**, **Restart** or shell input); remote plain terminals are listed but have no chat; **Open in terminal** is not offered (Herdr does not forward an interactive attach; the copyable command is `herdr --remote <target>`); remote agents are not in **Open existing agent** or in Paseo's **Import session** list; duplicate-chat cleanup is local only.

**Choosing machines.** **Settings → Plugins → herdr-harness → Other machines**: **Show other machines** (on by default) and one switch per saved machine. Every saved, enabled machine is included by default, including machines saved later. A machine switched off is not contacted at all, and with **Show other machines** off no machine is contacted: the setting is checked before every `herdr --machine` call, so an open chat with a switched-off machine stops reading it too, shows the lost-connection notice, and refuses prompts with "Machine … is switched off in the Herdr plugin settings (Other machines) …" until the machine is switched on again. A setting that can't be read counts as the default (every machine on). A machine disabled in Herdr (`herdr machine disable`) is never contacted and its switch is greyed. Stored per host (`herdr-machines`).

The plugin never starts, stops or replaces a Herdr server on another machine: `herdr --machine` forwards one request to a server that is already running.

## Only Herdr items are listed

The screen, both pickers and the folder suggestions show Herdr's own workspaces, tabs and panes. Paseo's workspaces, tabs and chats that are not bound to a Herdr pane are never listed or offered. The two creation forms, **Start a chat** and **New workspace**, make Herdr workspaces; neither makes a plain Paseo workspace or chat. (Herdr chats still appear in Paseo's own sidebar, which a plugin can't hide.)

## Importing an agent or starting one

**Import** a running Herdr agent by tapping it on the Herdr screen, or through Paseo's **Import session** with **Pi (Herdr)**, **Claude Code (Herdr)**, **Codex (Herdr)**, **Cursor (Herdr)**, **DSH (Herdr)** or **Generic (Herdr)**, depending on the agent. Import a Herdr Pi session through **Pi (Herdr)** to attach to its existing process. Paseo's built-in Pi provider starts a second process on the session file.

An imported chat takes its title from the first message in its history. When the history has none (every freshly imported Generic chat), the plugin adds one message row whose first line is the title (terminal title for detected agents, else transcript title, else agent name, else harness and pane; plain shell panes skip live terminal titles so shell command lines are not saved to history) and which says that nothing was sent to the pane.

**Start** a chat from the Herdr screen by binding it to a pane. To launch Pi, Claude Code or Codex directly, choose **Pi (Herdr)**, **Claude Code (Herdr)** or **Codex (Herdr)** in Paseo's standard agent creation form, with the model, thinking level and (Claude Code, Codex) permission mode you want: the plugin opens a Herdr workspace or tab in the folder and starts the agent there with those settings. The folder must already be trusted by the agent (Claude Code and Codex stop at a "trust this folder?" question in a new folder; answer it once in a terminal).

1. **New agent in this pane** (on a row) binds a chat to that existing pane.
2. **New agent in this workspace** (on a workspace card) first creates a new tab with one shell pane in that Herdr workspace (not focused in Herdr), then binds a chat to it.
3. **Start a chat** (folder field) opens a new Herdr workspace in that folder and does the same on its first pane.

A new pane is a plain shell. Chatting with a plain shell needs the shell setting on. With it off (the default) the new pane opens as a Paseo terminal and the screen goes straight to it, so you can type in it and start whatever should run there. If the daemon can't open the terminal (it can't find `herdr`), a dialog explains and offers **OK** and **Don't show this again**; after the second, the same text appears as a toast three times as long. That choice is the host-scoped plugin setting `herdr-overview-notices`.

### Shell input is off by default

Shell input lets a Paseo chat type your messages into a plain shell as commands, so it is off until you turn it on. Turn it on in either of two ways:

- Tap **Turn on shell input** on a shell row (in **Expanded** view) or in the new-terminal dialog. It saves the same plugin setting as the next route; the explanation sits next to the button.
- Open **Settings > Plugins > herdr-harness > Allow shell input** and switch it on.

Nothing turns it on for you. Each move of the switch stores a new enable epoch, so chats that opted in earlier stay disarmed; see [Shell input](#shell-input-opt-in-off-by-default) below for the whole model.

### Folder fields

The folder fields suggest as you type (after a 150 ms pause), with a label for where each suggestion came from:

| Label | Source |
|---|---|
| **Herdr** | A folder one of Herdr's agents or panes is in |
| **Paseo** | A folder of one of Paseo's workspaces |
| (none) | A directory found on the daemon's disk |

An empty field lists up to 15 known folders; a typed path lists up to 20 matches. Typing a path lists its matching subdirectories; hidden directories appear only when what you typed after the last `/` starts with `.`. Choosing a suggestion fills the field with the path and a trailing `/`, so you can keep descending.

A leading `~` or `~/` is expanded by the daemon, using the daemon user's home directory, which is not necessarily the home of the machine you are looking at. The path must end up absolute and must exist as a directory.

## Chatting from Paseo and from the terminal

Pi runs once in its Herdr pane. You can use Paseo and the terminal to talk to the same process.

- **Paseo to Pi.** The companion accepts plain text while Pi is idle, with no pending messages, unfinished turn, terminal draft or active dialog. Send or clear a draft in the terminal before prompting from Paseo. If delivery is uncertain, check the terminal. The plugin never resends the prompt.
- **Terminal to Paseo.** The plugin follows Pi's session file and shows new messages and replies as Pi writes them.
- **Model and thinking level.** Paseo's changes apply to the running Pi session while it is idle. A model switched in the terminal also appears in Paseo.
- **Stop.** Paseo asks the verified Pi process to abort the current turn through the companion. Pi remains running.

If you switch sessions with `/new` or `/resume` in the terminal, the old Paseo chat becomes read-only. Open the current conversation from the Herdr screen.

## Continuing a chat in another agent

A chat can't change its agent, because the conversation lives in that agent's own history. Instead, type `/continue-in codex`, `/continue-in claude` or `/continue-in grok` in the chat, or pick **Continue this chat in …** in the Command Center (Ctrl+K). `/continue-in` with no name switches between Claude Code and Codex.

The daemon writes the chat's messages to a private file under `~/.cache/paseo-herdr/attachments/` (the oldest messages are left out when it is long; tool calls and reasoning are always left out). It then starts the other agent in the same folder, with its default settings, and asks it to read that file, summarize where things stand and wait for your go-ahead. The new chat appears in the same workspace; the old chat and its agent are left as they are. This works for Herdr agents on this PC, not for chats with agents on other machines.

## Grok

Grok Build panes (Herdr kind `grok`) have their own provider, **Grok (Herdr)**. The chat works like [Generic](#generic-screen-samples): sampled terminal text, prompts typed with Herdr's `agent.prompt`, Stop as `esc`. In addition:

- **Model, effort and permission mode.** The model list is `grok models`; effort is low, medium, high or xhigh; the modes are Ask, Accept edits, Plan, Auto-review (Grok's default), Don't ask and Always-approve. A new agent started from Paseo's creation form gets them as `-m`, `--reasoning-effort` and `--permission-mode`. On a running, idle agent, `/model <id> [effort]` or `/effort <level>` is typed and Shift+Tab pressed until the input box's border (`Grok 4.6 (low) · plan`) shows the choice; only Ask, Plan, Auto-review and Always-approve are in that cycle.
- **Your defaults stay.** Grok saves a model, effort or mode change, and the options it was started with, as the default for new sessions in `~/.grok/config.toml`. The plugin puts the file back afterwards when nothing else in it changed; the running agent keeps the choice.
- The folder must already be trusted by Grok (it asks "Do you trust the contents of this directory?" in a new one).

## Claude Code, Codex, Cursor and DSH

These agents keep running in their Herdr pane, as with Generic, but the chat shows their own conversation instead of screen samples: your prompts (from Paseo or typed in the terminal), the agent's replies and reasoning, and its tool calls with their results (shell commands, file reads and edits, searches, sub-agents). Rows appear as the agent writes them to its session file, a message at a time. Approvals and other questions are answered in the terminal; the chat shows the agent as blocked meanwhile.

| Agent | Herdr kind | Session file | How the plugin finds it |
|---|---|---|---|
| Claude Code | `claude` | `~/.claude/projects/<folder>/<session id>.jsonl` (`CLAUDE_CONFIG_DIR` honoured) | The session id Herdr reports for the pane. Without one: the newest session of the agent's folder written since the process started. |
| Codex | `codex` | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`CODEX_HOME` honoured; also `archived_sessions`) | The rollout the Codex process holds open; else `codex resume <id>` (any date); else the thread id Herdr reports, if it is a top-level interactive thread of this folder; else the newest interactive rollout of the folder written since the process started that no other Codex in the folder could have written. Codex creates the file at the first prompt, so a fresh Codex shows an empty chat until then. |
| Cursor CLI | `cursor` | `~/.cursor/chats/<md5 of folder>/<chat id>/store.db` (read-only), plus `~/.cursor/projects/<folder>/agent-transcripts/<chat id>/<chat id>.jsonl` | The chat store the process holds open; else `--resume`; else the folder's newest chat since the process started. Messages, tool calls and tool results come from the store; the transcript adds how the last turn ended, and is used alone where the store cannot be read (Node older than 22.13). |
| DSH | `dsh-tui` | `~/.dsh/sessions/<folder>/<session id>/session.v4.jsonl.zstd` (`DSH_HOME` honoured) | The `dsh` process under the pane (its supervisor is skipped): `--resume`/`--session`; else the newest session of its folder written since it started that no other DSH in the folder could have written. |

- **Prompts** go through Herdr's `agent.prompt` while the agent is idle, as with Generic; a prompt sent while it works is refused. Before each prompt the plugin empties the agent's input line (Ctrl+U, once per line) for Claude Code, Codex and Cursor: after a Stop, Claude Code and Cursor put the stopped prompt back in their input box, and the next prompt would otherwise be joined to it. A draft you were typing in that terminal is cleared too. DSH gets no clearing keys (not verified).
- **Your prompt appears once.** When the agent writes a prompt sent from Paseo to its session file, it replaces Paseo's own copy rather than adding a second row.
- **Stop** sends Esc to the pane. The turn ends when Herdr reports the agent idle; the agent's own record of the stop (for example "Interrupted by the user.") follows as a notice.
- **A new session in the same pane** (`/clear`, `/new`, `/resume`, a new Cursor chat) is followed within a few seconds: a notice "… moved to another session" and the new session's messages follow in the same chat. Earlier rows stay.
- **Commands that start no work** (such as `/clear` sent from Paseo) leave Herdr's status idle, so Paseo ends that turn after about 15 seconds without activity, as with Generic. A prompt sent before then is refused with "Agent is already working"; send it again.
- **Pictures and files:** a picture attached in Paseo is saved on this machine under `~/.cache/paseo-herdr/attachments/` (private to you, removed after 7 days) and the message gets a line `[Image: <path>]`; an uploaded file gets `[File: <path>]`. The agent opens the file itself, which Claude Code, Codex and Cursor do. Claude Code may ask once before reading a file outside the project folder; allow `Read(~/.cache/paseo-herdr/attachments/**)` in its permissions to skip that. For an agent on another machine, each picture and file is first copied there over that machine's SSH target (`herdr machine list`, with this PC's SSH keys, agent and Kerberos tickets), into `~/.cache/paseo-herdr/attachments/` on it (private, removed after 7 days), and the line names the copy; if the copy fails the message is not sent and the reason is shown. Files are limited to 50 MB there. Not for plain shells (the message is refused with the reason). Supported pictures: PNG, JPEG, GIF, WebP, up to 20 MB.
- **Context meter:** Paseo's context and token meter is filled from the agent's session file after each model call. Claude Code records the tokens it sent (all of them count as context used); the window size comes from the model id (1M for the Claude 5 family, Opus 4.6-4.8 and Sonnet 4.6, 200K for older models). Codex records both in its `token_count` events. Agents on other machines, Grok and the screen-sampled agents have no session file here, so their meter stays empty.
- **Model, thinking and permission mode (Claude Code and Codex).** Paseo's pickers list the agent's models (Claude Code: Fable, Opus, Sonnet, Haiku; Codex: the models in `~/.codex/models_cache.json`), their effort levels and the permission modes (Claude Code: Manual, Accept edits, Plan, Auto, Don't ask, Bypass permissions; Codex: Read only, Ask for approval, Approve for me, Full access). A new agent starts with them as command-line options. On a running agent a change is typed into its terminal while it is idle, then read back before Paseo shows it: Claude Code gets `/model` and `/effort` and Shift+Tab presses until its footer shows the mode (a mode outside its Shift+Tab cycle, such as Bypass permissions in an agent not started with it, is refused); Codex gets `/model <model> --reasoning=<level>` and a pick in its `/permissions` menu (Full Access's warning is confirmed, since choosing it in Paseo is the answer). The change is for that agent only: Claude Code saves `/model` and `/effort` as the default for new sessions, so the plugin puts the `model` and `modelSettings` entries of `~/.claude/settings.json` back afterwards; Codex's changes are session-only already. These commands appear in the chat as messages (`/model claude-opus-5-5`). The current model and level come from the session file (Claude Code) or the footer (Codex), and a change made in the terminal shows in Paseo; Codex's permission mode is only known after its first turn or a change from Paseo. Cursor and DSH have no controls.
- **Not available:** restarting these agents from Paseo, and answering approvals from Paseo.

Limits per agent:

- **Codex and DSH without a session id.** When nothing names the session, a file counts as this pane's only if no other interactive Codex (or DSH) in the same folder could have written it: files other agents hold open or resumed by id are theirs, and a file created after another such agent started is never taken (that agent may have started a new session), unless that agent holds its own current file open. So when two Codex agents that keep no file open share a folder, only the one that started first and wrote its session before the other started is followed; the other shows the notice. Paseo remembers what it saw of other agents for as long as the daemon runs, so a file stays excluded after its agent exits or moves on to another session: a file another agent held or resumed is never taken, and neither is one created while another agent was running, unless that agent was then known to be on an older session. What happened while the daemon was not running, or while no chat of that folder was open, is not known; a session of an agent that started, wrote and exited unseen can be taken if it is the newest one written since this pane's agent started. When every candidate is in doubt the chat shows "Another … agent works in this folder …" and nothing else until it can tell; a chat already following a file keeps it. Background processes without a terminal (such as the Codex app-server daemon) do not count as agents; `codex exec`, IDE and sub-agent threads are never candidates. A session started inside the same process (DSH `--profile web-tui` serving Web and TUI, or a Codex `/new` after another Codex started in the folder) cannot be told apart: the chat stays on the file it has. Run agents in separate folders, or resume by id, to avoid this.
- **Cursor** stores no timestamps, so rows carry the time Paseo read them. A prompt stopped before its first step may never be recorded by Cursor (Paseo still shows the prompt it sent), and several stops in a row with nothing recorded in between show one "Turn aborted." notice. Without `node:sqlite` (Node older than 22.13 on the daemon host) the chat comes from the JSONL transcript, which has no tool results.
- **DSH** session files are zstd-compressed and need Node 22.15 or later on the daemon host; on older Node the chat shows a notice instead of rows.
- **Finding the session file** uses `/proc` (Linux): the process's working directory, start time, open files and environment. On macOS, Claude Code still works through Herdr's session id; the others fall back to the newest file of the pane's folder.

## Claude Code's permission and question dialogs

When Claude Code stops to ask (a permission such as "Bash command · Do you want to proceed?", or an AskUserQuestion with options), the chat shows it as a card. **Allow** and **Deny** press the dialog's "Yes" and "No" numbers; answers to questions are entered the way you would in the terminal (a number picks a single-choice option, numbers tick multiple-choice ones, "Type something else" takes typed text, and several questions end with "Submit answers"); **Chat instead** presses Esc. Every key is checked against the screen first and nothing is pressed if the dialog changed. A dialog with several questions shows one at a time, so the plugin reads them by switching tabs with → (which picks nothing) and back with ← when the dialog first appears. Only the plain "Yes" is offered, not "Yes, and always allow …"; choose that in the terminal. A dialog answered in the terminal takes the card down. Agents on other machines get the same cards, except that a typed answer has to be given in their terminal (Herdr does not forward typed text there). Other agents (Codex, Grok, DSH) still show the "needs approval in the terminal" notice.

## Extension dialogs

Answer Pi extension dialogs in the terminal. When the agent reports that it is blocked, Paseo can show a notice. Use **Open in terminal** or run the attach command shown on the Herdr screen.

## Read-only agents and Restart to enable input

A running Pi agent may need to load a newly installed or updated input companion. The Herdr screen marks unavailable input as **read-only**. Run `/reload` in Pi or restart it after [verifying the companion](TROUBLESHOOTING.md#verify-the-install), then reopen the agent from the Herdr screen (reloading mints a new companion instance, so an already-open chat becomes read-only).

In **Expanded** view, **Restart to enable input** can restart an idle or finished agent with a saved session. The confirmation describes the restart and the loss of unsent terminal text. The plugin sends SIGTERM, waits up to 5 seconds for the process to exit, starts Pi in the same pane with `--session`, and waits up to 30 seconds to verify input.

The old chat stays read-only. If the agent had a chat, the plugin opens a fresh one on the same conversation after the restart and archives the old one; archived chats can be restored from Paseo's archive.

A chat can also freeze while it is open, with a warning notice naming the reason:

| Notice | Cause |
|---|---|
| Input companion unavailable | The agent has no input companion, or its identity didn't match. Restart it, as above. |
| The bound agent was replaced | Another process took over the pane, the Pi process was replaced, or Pi ran `/reload`, `/new`, `/resume`, or `/fork`. Input is never sent to a replacement; reopen the current session from the Herdr screen. |
| The native session changed / The native conversation branched | The conversation in the pane is no longer the one this chat followed. Open the current one from the Herdr screen. |
| Pi agent unavailable | The agent is gone from Herdr, or can't be recovered unambiguously. |
| This Pi agent is already open in another conversation | Another live Paseo chat owns this agent; the other one keeps control. |
| History unavailable | The agent has no readable session file. |

A separate, non-freezing warning, "Conversation continued in another process", appears when another Pi process continues the same conversation in a separate copy. The copy isn't followed; the chat stays on the original file.

## Herdr and Pi going away

If the plugin loses its connection to Herdr, the chat shows "Lost connection to Herdr" and input is suspended. Input resumes when the connection is restored. If a turn was running for more than 60 seconds of outage it is marked failed ("the agent may still be running in the terminal").

If an agent disappears from Herdr (for example, the pane is closed or Herdr restarts and the agent isn't recovered), its chat goes read-only with the notice "Pi agent unavailable". Tapping an agent that replaces it on the Herdr screen opens a new chat.

## Settings

Open **Herdr settings** from the command center, or use **Settings → Plugins → herdr-harness**.

| Setting | Effect |
|---|---|
| **Enable Pi agents** | On by default for new installs. Turning it off hides Pi agents from discovery and disables new Pi imports and launches. Existing open chats can finish or stop. |
| **Herdr session** | A named Herdr session; empty means the default session. |
| **Herdr socket path** | An explicit socket path. Overrides everything else when set. |
| **Other machines** | **Show other machines** and one switch per saved SSH machine; see [Agents on other machines](#agents-on-other-machines). |

On upgrade from `v0.1.x`, stored `enableOmp: false` keeps Pi disabled unless an explicit `enablePi` value is present. Old `herdr-omp` bindings keep their original identity and cannot reconnect through Pi or Generic.

Press **Save** after editing the two text fields. The **Effective target** section shows the socket, the session, whether auto-start is on and, when it is off, why.

### How the Herdr socket is chosen

The first match wins:

| Order | Source | Auto-start |
|---|---|---|
| 1 | **Herdr socket path** setting | Off. Paseo only connects. |
| 2 | `HERDR_SOCKET_PATH` in the daemon's environment | Off |
| 3 | **Herdr session** setting (non-default name) | **On** |
| 4 | `HERDR_SESSION` in the daemon's environment | Off |
| 5 | The default session | Off. The default Herdr session is never started automatically. |

Sockets are looked up under `$XDG_CONFIG_HOME/herdr`, else `~/.config/herdr`: `herdr.sock` for the default session and `sessions/<name>/herdr.sock` for a named one. `HERDR_SESSION=default` and a **Herdr session** of `default` both mean the default session.

Auto-start runs `herdr --session <name> server` detached, and waits up to 10 seconds for it to answer. It only happens when the socket is absent or refusing connections, never because of a version or protocol error. Paseo never stops Herdr.

The plugin reads the environment of the Paseo daemon, not of your shell. Set `HERDR_SOCKET_PATH` or `HERDR_SESSION` where the daemon is started.

### One Herdr session at a time

A chat remembers the Herdr session it was created on. After you change settings to another session, new operations use the new target, but reopening a chat that belongs to the old session fails with "This conversation belongs to Herdr session …, but the Herdr plugin now targets …". Change the settings back to reopen it. Open chats are never moved to another Herdr.

## Shell input (opt-in, off by default)

By default a plain shell pane is refused. A conversation can be opted into **shell input**, which makes what you type in Paseo run as commands in that shell. Treat it like giving the chat a terminal.

- **Plugin setting (the global gate).** Shell input works only while the plugin setting **Allow shell input** is on. It is off by default. Switch it on at Settings > Plugins > herdr-harness > Allow shell input, or with **Turn on shell input** on the Herdr screen (the same setting, one tap, never done for you). The plugin's own RPCs and bind option never change it, but Paseo's generic settings API can: treat the gate as a guard against an accidental opt-in, not against a hostile Paseo client. While it is off every conversation is treated as if it had not opted in, persisted ones included: opening one clears its flag and freezes it, an open one freezes at its next check, and `allowShell` at bind and `herdr.chat.allow-shell {enabled: true}` are refused. Each time the settings screen moves the switch, on or off, it stores a new **enable epoch** in the same settings document; a conversation records the epoch it opted in under and counts as opted in only while the setting still holds that epoch. So turning the setting off and on again re-arms nothing, closed conversations included: opt in again. A later write that only flips `allowShell` back to true (a script using Paseo's generic settings API) keeps the epoch the off-save stored, which no conversation holds, so it re-arms nothing either. Restoring a whole settings file saved while the switch was on is different: it brings back that epoch, and with it the opt-in of every conversation made under it that stayed closed while the switch was off. A setting that **cannot be read right now** (a failed or invalid read, or not read yet) is not "off": prompts are refused with a message saying the settings could not be read, the status shows unknown, and no conversation's opt-in is forgotten; when the read works again the same conversation types again. Only a successful read of a setting that is off or holds another epoch clears the opt-in. Migration: a persisted flag with no epoch (stored before epochs existed) is treated as off and cleared at the next open, and a setting that is on without an epoch (not written by the settings screen switch) keeps the gate closed; turn the switch off and on once in the settings screen.
- **Turn it on at bind time** by passing `allowShell: true` in the `herdrBind` provider option together with the shell pane's `terminalId`. Herdr must list the pane without a detected agent, and the shell must be at an idle prompt when the chat opens; a busy or non-shell foreground at open freezes the conversation. A pane where Herdr detects an agent is refused.
- **Turn it on or off later** with the management RPC `herdr.chat.allow-shell` with `{ "agentId": "<Paseo agent id>", "enabled": true | false }`. On reaches only a conversation that is open in the plugin and records the current enable epoch. Off is a kill switch: the conversation goes read-only at once, a prompt that is still being delivered is stopped before anything is typed (and if Enter has not been pressed yet, it is not pressed: the text stays on the command line), and nothing more is typed. Off for an agent id that matches no open conversation is an error saying nothing was stopped now (a conversation that is open but has no Paseo agent id in its environment cannot be reached this way; turn off **Allow shell input** instead); for a closed conversation the plugin remembers the revocation until it restarts and clears the flag at the next open (Paseo owns the stored flag; the plugin setting is the durable switch). On is refused while the conversation is open and bound to an agent. The flag is saved with the chat. The Herdr screen has no control for it: this is RPC only.
- **What happens.** The notice "Prompt text runs as shell commands." shows when the chat opens and with every prompt. A prompt must be one line of plain text (no newline or control character) of at most 1000 UTF-8 bytes. Text that breaks that rule types nothing (even if the shell is busy): the chat shows an error row with the reason and returns to idle, so `paseo send` exits `0` (read `paseo logs` for the `[Error]` line). Other refusals (shell input off, read-only chat, busy shell with valid text) still fail the prompt. For an accepted prompt, Paseo first clears the shell's command line (Ctrl+E, Ctrl+U), then types the text and presses Enter. The plugin accepts a command only while the shell itself holds the foreground alone. **Sending another message is not a safe busy-command probe:** Paseo core can interrupt the current turn before delivering the new prompt to the plugin. In the live trial on Paseo 0.16.0-beta.2, this sent Ctrl+C, killed the running command, and then ran the new command once the shell was idle. A direct prompt reaching the plugin while it is busy is refused, but that check cannot undo an earlier core interrupt. **Stop** also sends Ctrl+C to a running foreground command. Wait for completion before sending another message; use the terminal to inspect a command you need to preserve. The turn ends when the shell has its prompt back. Delivered prompts show as your messages in the conversation. A prompt that starts an interactive program (`ssh`, `python`, `vim`, a nested shell) keeps the turn open until that program exits; Ctrl+C from Stop does not exit most of them.
- **If delivery is uncertain.** When typing or Enter fails or times out, text may be sitting on the command line or may have run. Paseo never sends it again, and it also refuses further shell prompts in that conversation, even after Stop or the idle window, until you check the terminal and then reopen the conversation. (`herdr.chat.shell-acknowledge {agentId}` releases it too; it is RPC only, the screen has no control for it.)
- **Authority and interruption.** Shell input gives any authorized Paseo client, agent, schedule or relay peer that can send to this chat command execution as the daemon user. The opt-in and foreground checks reduce accidental input; they do not isolate commands or guarantee that a running command survives a new message. The plugin cannot distinguish a deliberate Stop from a core interrupt preceding a replacement prompt. Automated callers (`paseo send`, schedules, scripts) sending to a shell chat should check `paseo logs` for `[Error]` rows rather than relying solely on exit code `0`, because malformed-text refusals complete with an error row so the chat stays idle.
- **Safety checks.** Before each prompt Paseo re-checks the pane, the shell's process, its start time, the plugin setting and the flag. The shell must hold the foreground **alone**: another process in its group (job control off) counts as busy. Herdr's own list of the foreground group omits processes it cannot read (on macOS: root and setuid ones such as `sudo` and `su`), so Paseo also lists every process of the machine and requires the shell to be the only one in its group (macOS: `/bin/ps -A -o pid=,pgid=`; Linux: it reads field 5 of every `/proc/<pid>/stat`, so no `ps` binary is needed, and a process that exits during the scan is skipped; if `/proc` is mounted with `hidepid` (other than `0`/`off`) or `subset=pid`, other users' processes are invisible, so the shell counts as unknown and is refused; a scan taking over 2 s counts as unknown too); if the listing fails or cannot be parsed (any other `/proc` read error included), or Herdr gives no argv for the shell, the shell counts as unknown and prompts are refused. If the shell exits, is replaced, runs another program in place (`exec vim`, `exec tmux`, `exec login`) or runs a script or `-c` command, the conversation goes read-only. `exec zsh` or `exec bash` keeps the same pid and start time, so the conversation continues into the replacement shell (it is still an interactive command shell). A multiplexer (tmux, screen, zellij) or `login` is never treated as a shell. If Paseo cannot read the pane's processes it refuses new prompts without ending a running turn. Each idle shell conversation runs one process listing per two-second poll and two more per prompt (about 0.2 s of `ps` each on a busy Mac); many idle shell conversations add up.
- **Limits.** Typing in the terminal at the same moment can interleave with a prompt; Paseo cannot see keystrokes you type yourself, and the window between the last foreground check and the write is a few requests wide, not zero. The shell is recognised by the kernel process name only (bash, zsh, fish, sh, dash, ash, ksh, csh, tcsh, nu, pwsh, xonsh, elvish) and Herdr's own shell pid. **Do not opt in a shell that uses vi key bindings** (`set -o vi`, `bindkey -v`): in command mode the prompt is read as editing commands, and Enter may run a recalled history line instead of your text (macOS `/bin/bash` 3.2 has no bracketed paste to prevent it). Clearing the command line uses emacs-style keys, which behave per shell: in bash and zsh emacs keymaps Ctrl+E goes to the end of the line and Ctrl+U kills the line; in a vi keymap Ctrl+E is a literal or unbound and Ctrl+U may kill only back to the cursor; in canonical-mode shells (dash, plain `sh`) Ctrl+U erases the line. A multi-line continuation (an open `for` loop or here-document) is not detected, so later prompts join it. A shell started with an option that takes a value (`zsh -o vi`, `bash --rcfile FILE`, `bash -O extglob`) is read as running a script, because its value looks like a script operand: the conversation goes read-only (fail closed); start the shell without such options, or put them in its rc file. Any builtin or shell loop that runs without starting a program looks idle (`read`, `select`, `wait`, `while :; do …; done`, a builtin `sleep` in ksh93): a prompt sent then is queued as typeahead and runs when it finishes. `;`, `&&` and `$(...)` in a prompt run several commands; that is your own text. Shell panes are not listed in the Herdr screen or Paseo's import list.

## Known limits

- Replies appear a message at a time, not token by token.
- Pi, Claude Code, Codex, Cursor and DSH have transcript replay (see [Claude Code, Codex, Cursor and DSH](#claude-code-codex-cursor-and-dsh) for their limits). For other agents detected by Herdr, Generic shows an initial screen sample, at most one fresh sample per observed turn end, and your Paseo prompts. Open the terminal for other agent controls. Plain shells require [shell opt-in](#shell-input-opt-in-off-by-default).
- Only plain-text messages can be sent from Paseo.
- If an agent disappears from Herdr, its chat goes read-only; a new chat is needed for any agent that replaces it.
- Agents on other machines are terminal text only (see [Agents on other machines](#agents-on-other-machines)). Their process identity is the pid plus the command line and shell Herdr reports, because `/proc` and `ps` on the other machine can't be read through Herdr: a replacement with the same pid, command line and shell would not be noticed.

### Generic screen samples

A Generic or shell chat shows sampled visible pane output, not a native transcript or a streaming terminal.
Initial history replay can show one screen sample. While the chat is open, screen repaints do not add rows:
Herdr's observed turn end publishes at most one fresh screen sample, under a distinct row id. Completed,
canceled and failed turns use the same rule, including turns started in the terminal and observed by Herdr.
The sample is read after the end is observed; it is not an exact capture at the instant a command exited.

If the screen cannot be read at turn end, the plugin retries on later reconciles while idle. It does not
publish the last cached partial screen as final output. Starting another observed turn discards that pending
sample. Disconnects, reconnects and idle repaints alone add no sample. A turn that ends while disconnected
can only produce a sample if the turn tracker recognizes its end after reconnecting. Freezing or closing a
chat stops reads; it does not manufacture a final screen. Reopening starts a new sampling lifetime; existing
Paseo history is not rewritten or deduplicated. Open the terminal for continuous output or an unobserved turn.
