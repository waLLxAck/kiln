# Kiln user guide

This guide covers everything the [README](../README.md) summarises. Together they are the product reference for the app and the [marketing site](https://wallxack.github.io/kiln/). For building, testing and releasing Kiln, see [DEVELOPMENT.md](DEVELOPMENT.md).

- [What Kiln offers](#what-kiln-offers)
- [Installing](#installing)
- [Core workflow](#core-workflow)
- [Open the app](#open-the-app)
- [Set up a library](#set-up-a-library)
- [The item page](#the-item-page)
- [Capture](#capture)
- [Distilling a YouTube video](#distilling-a-youtube-video)
- [Skills from GitHub repositories](#skills-from-github-repositories)
- [Experiments](#experiments)
- [Score and Tune](#score-and-tune)
- [Agent runs](#agent-runs)
- [Asking the agent](#asking-the-agent)
- [Library, query bar and collections](#library-query-bar-and-collections)
- [Model invocation and session start](#model-invocation-and-session-start)
- [Usage](#usage)
- [Bulk Library management](#bulk-library-management)
- [Custom agents](#custom-agents)
- [MCP servers](#mcp-servers)
- [Config files](#config-files)
- [Standard repositories](#standard-repositories)
- [Command-line interface](#command-line-interface)
- [Features added in 0.22.0](#features-added-in-0220)
- [Updating the installed app](#updating-the-installed-app)
- [Panels and performance logs](#panels-and-performance-logs)
- [The problems behind the workflow](#the-problems-behind-the-workflow)
- [Machines](#machines)
- [Kiln Cloud](#kiln-cloud) (optional, hosted by invitation or self-managed)
- [Product boundaries](#product-boundaries)
- [Notes for older libraries and releases](#notes-for-older-libraries-and-releases)

## What Kiln offers

What ships today:

| Capability | What you can do today |
| --- | --- |
| Capture | Paste or drop text, links, images and files; save the original immediately or ask an agent to analyze it. Use the tray and configurable global [quick search](#quick-search) to copy, fill in variables and run app actions. |
| Source analysis | Turn captured material into prompts, insights, techniques, tools, resources and agent instructions (rules for CLAUDE.md, AGENTS.md, Copilot or Cursor instructions), grouped in a collection and linked to their source. Choose which types an analysis produces in Settings; add an instruction to an instruction file as an edit you review before saving. |
| YouTube distillation | Fetch captions and metadata with `yt-dlp`, retain the transcript, and extract reusable entries with timestamped source links. |
| Library organization | Search, filter by kind/status/provider/location/tags, favorite items, manage collections, select in bulk, archive, trash and restore. Duplicate copies of a skill are flagged and consolidated into one. |
| Prompt editing | Keep Markdown and attachments, fill in `{{variable}}` placeholders when copying (all optional; anything left blank stays as `{{name}}`), inspect revision history and diffs, and retain provenance when deriving new items. |
| Experiments | Choose a local project/repository or an isolated example, then test an exact revision through Codex or Claude Code. Or prepare a manual handoff with a project, task, rubric and optional variable values. Keep output, limitations and pass/fail/uncertain assessments with that revision. Mark an agent's run as passed or failed yourself; your verdict sits beside the agent's assessment, never over it. Re-test the current revision or ask the agent to improve the item from a result. |
| Score and Tune | Score a prompt, skill, agent or instruction revision out of 100 against the bundled writing-for-agents guidance, with improvements linked to their lines and **Apply improvements** into a new draft. Tune a skill with the bundled tune-skill: it measures past runs, rewrites, mechanizes and field-tests a private copy, and you accept its diff as one draft revision. |
| Run visibility | See live activity, model, reasoning effort, elapsed time and token usage; cancel or retry runs and inspect local evidence. Up to two managed runs can be active. |
| Item conversations | Ask an agent about an item and its attachments, including source-video context; continue a private session or explicitly export its transcript. |
| Skill authoring | Ask an agent to turn a prompt, image or note into a new SKILL.md draft using bundled writing guidance, with a link back to the source revision. |
| Custom agents | Import and manage native Codex, Claude Code and Copilot agent definitions; install approved definitions into compatible client locations. |
| MCP servers | Keep MCP server definitions in the library, import the ones already configured in Claude Code, Codex, Copilot CLI, VS Code and Cursor, and install an approved server into any of them, personal or per project. Kiln writes only that server's entry in each config, with drift checks, receipts, rollback and backups. |
| Review and approval | Approve an exact revision. A local library records it on this machine. A GitHub library publishes your own approvals with visible progress and retry. Versions from the Cloud account library need separate GitHub consent. New edits become drafts. |
| Installation | Install approved skills and agent definitions into personal locations or any project folder. Inspect copies, drift and receipts; update copies behind the approved revision, remove copies, roll back supported deployments, and sync desired installs on another machine. |
| GitHub repositories | Paste a repository link such as `github.com/mattpocock/skills` into Capture (or the import dialog) to list its skills and agent definitions, each marked new, already in the library, or different; import the ticked ones as drafts with their source commit and licence. **Dig deeper** asks an agent to read the repository for skills it does not package. Browse a list of well-known public skill repositories, or scan your own. |
| Imports and portability | Import existing installed skills or skills repositories as drafts. Export/import authored library data and attachments, including empty custom collections. Imported approvals require local review. |
| Configuration editor | Discover and edit agent instructions, settings, permissions, MCP configuration, hooks and shell profiles. Validate supported syntax, compare backups, restore versions and detect stale edits. |
| Git and GitHub | Create or open a Kiln repository, inspect changes, checkpoint, synchronize and resolve conflicts. GitHub access uses the official `gh` CLI. |
| CLI | Script collections, items, experiments, approvals, installation and library operations through structured JSON results and the same domain code as the desktop. |
| Desktop preferences | Choose theme and agent defaults, resize panels, configure quick search and startup behavior, inspect local performance logs, and, on Windows, prepare/restart into a newer installer. |
| Usage | See which skills your agents used on this machine (uses, trend, last use, projects), installed skills nobody uses, used skills that aren't in the library or approved (import them in one click), and tokens with an estimated cost by model, project, month and Kiln run, all read locally from Claude Code's and Codex's session logs. |
| Features added in 0.22.0 | Keeping outside edits, a code editor, background GitHub sync, run notifications and a run queue, and keyboard navigation and undo. Always on. |

Everything above is free. Kiln 0.34.0 is a stable update for everyone through the [GitHub updater](#updating-the-installed-app). You can use a local library, GitHub and the CLI without a [Kiln Cloud](#kiln-cloud) account or subscription. Only the hosted Cloud pilot needs an invitation.

## Installing

Downloads are listed in the README's [Download](../README.md#download) section and on the [releases page](https://github.com/waLLxAck/kiln/releases), with earlier versions, release notes and `SHA256SUMS.txt`.

"Untested" means the macOS builds are built, inspected and started once on GitHub's CI runners, but nobody has used them on a real Mac yet. The Linux build has been tried on one Arch Linux desktop (Hyprland on Wayland) as well. Please [report what breaks](https://github.com/waLLxAck/kiln/issues). If you would rather not run an unsigned build, [build Kiln from source](DEVELOPMENT.md).

Before running a manual download, compare its SHA-256 checksum with the matching line in `SHA256SUMS.txt` on the release page of the version you downloaded, such as the [0.34.0 release page](https://github.com/waLLxAck/kiln/releases/tag/v0.34.0). Use `Get-FileHash` in PowerShell, `shasum -a 256` on macOS or `sha256sum` on Linux followed by the file name. Stop if the values differ or you’re unsure of the source.

**Windows.** The installer is unsigned. SmartScreen may warn you about an unknown publisher. Kiln installs per user and lets you choose the installation folder.

**macOS.** Open the disk image and drag Kiln to Applications. The app is ad-hoc signed and Apple hasn’t notarized it, so Gatekeeper may block the first launch. If you trust the download, review the warning in System Settings → Privacy & Security.

**Linux.** There are three files. The AppImage is one executable file:

```sh
chmod +x Kiln-0.34.0-x86_64.AppImage
./Kiln-0.34.0-x86_64.AppImage
```

AppImages need FUSE 2. If it fails with `dlopen(): error loading libfuse.so.2`, install it (`sudo pacman -S fuse2` on Arch, `sudo apt install libfuse2` on Debian and older Ubuntu, `sudo apt install libfuse2t64` on Ubuntu 24.04 and later), or run it without FUSE:

```sh
./Kiln-0.34.0-x86_64.AppImage --appimage-extract-and-run
```

The tar.gz is the same app as a plain folder and needs no FUSE. Unpack it anywhere and run `kiln-workbench` inside:

```sh
tar -xzf Kiln-0.34.0-x64.tar.gz
./Kiln-0.34.0-x64/kiln-workbench
```

The Debian/Ubuntu package adds Kiln to the applications menu (the package is named `kiln-workbench`; remove it with `sudo apt remove kiln-workbench`):

```sh
sudo apt install ./kiln_0.34.0_amd64.deb
```

Ubuntu 23.10 and later restrict the unprivileged user namespaces that Chromium's sandbox uses. When they are unavailable, the AppImage's launcher starts Kiln with `--no-sandbox`, so the renderer runs without Chromium's sandbox. The .deb installs an AppArmor profile meant to keep the sandbox on.

**Requirements.** You can [start with a local library](#set-up-a-library) without GitHub. For a GitHub library, install Git and sign in with the [GitHub CLI](https://cli.github.com/) (`gh`). Managed runs need the official Codex or Claude Code CLI. Video distillation uses the [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) included with Kiln, so it needs no separate install.

## Core workflow

Kiln keeps your library in a GitHub repository it manages, or in a local library on this machine until you connect one. Three words cover every state an item can be in:

- **Draft**: what you are editing. Lives only on this machine.
- **Approved** means you reviewed an exact revision. Only approved revisions can be installed. A local library records the approval here. A GitHub library queues your approval for publication. A revision received from the [Cloud account library](#publish-approve-and-sync-here) needs separate permission to publish to GitHub.
- **Installed**: a copy of the approved version sits in an agent's skills folder.

On a fresh installation, choose **Start with a local library** or **Connect GitHub instead…**. Invited testers can also choose **Connect to Kiln Cloud** on the welcome screen. This starts a local library and opens your browser. [Finish connecting in Kiln](#link-two-machines).

Only a repository Kiln created counts, and a local library only in a folder of Kiln's own. Your own skills repositories, including one that had the Kiln layout added in place, are import sources: their skills come in as drafts to approve.

The left rail follows the same path. **Library** holds everything live; under **Stages**, **Drafts**, **Testing** and **Approved** show items by status and **Installed** shows skills and agents with at least one copy on this machine, each with a count. Choosing a stage filters the library; choosing a collection clears the stage. Collections, **Archive** and **Trash** come next, then the tools: **Experiments**, **Config files**, **Machines**, **Activity** and **Settings & repository**.

The search field in the middle of the top bar (**Ctrl+K**) opens the quick-search window for items and commands. The thin status bar along the bottom shows the repository and branch with where it stands against GitHub (see [Sync with GitHub](#sync-with-github)), the agent runs (see [Agent runs](#agent-runs)), and **Session start** with roughly what each agent loads when a new session starts (see [Model invocation and session start](#model-invocation-and-session-start)). For the sidebar version and update shortcut, see [Updating the installed app](#updating-the-installed-app).

Setup checks the signed-in GitHub CLI account for `my-kiln` and offers **Use this repository** or **Use something else**. Existing local copies are reused only when their GitHub origin matches and they are Kiln libraries. Connection failures offer a retry; unrelated repositories are never attached.

## Open the app

After installing, start Kiln from its Start Menu or Desktop shortcut on Windows, from Applications on macOS, or from the AppImage, the unpacked tar.gz or your applications menu on Linux. (For builds you made yourself, see [DEVELOPMENT.md](DEVELOPMENT.md#run-a-local-build).)

While the library opens, Kiln shows its progress and waits before starting ordinary reads, including Quick search. If opening fails or takes more than two minutes, **Retry** tries again. Agent detection starts after the library is available; detection failures appear under **Settings → Official agents**, where **Check for updates** retries without blocking the library.

Closing the window keeps Kiln in the tray (the menu bar on macOS); use **Quit Kiln** there to exit, or Cmd+Q on macOS. Linux desktops without a tray (GNOME without an AppIndicator extension) show no icon: quit from **File → Quit** (press Alt to show the menu bar), and opening Kiln again brings the window back.

Dark mode is the default. Saved light, dark or system theme choices stay available in Settings.

**Settings → Official agents** shows each detected CLI’s version. **Install Codex** and **Install Claude Code** run the [official Codex](https://learn.chatgpt.com/docs/codex/cli) and [Claude Code](https://code.claude.com/docs/en/setup) native installers when a CLI is missing. **Check for updates** looks up the latest versions; when a newer release exists, **Update to …** installs it and refreshes detection. Installation is explicit, and sign-in remains in the official client. Finish active agent runs before updating.

The main Codex default is **GPT‑6.1 Sol / xhigh**. CLI commit messages default to **GPT‑6 Luna / low**; desktop saves and approvals use plain notes without a model. Custom selections stay saved.

The default quick-search shortcut is **Ctrl+Shift+Space** (**Cmd+Shift+Space** on macOS) and can be changed in Settings. Global shortcuts may not work under Wayland on Linux.

See [what changed in 0.34.0](releases/0.34.0.md).

## Quick search

Quick search is a small window for using your library without opening Kiln. Open it with the global shortcut above, **Ctrl+K** in Kiln, or **Quick search** in the tray menu.

One box searches two lists. **Items** matches titles, descriptions, content and tags, best match first (the same ranking as the library's search), with title matches highlighted; it shows the first 30 and says so when there are more. A typo such as "reveiw" still finds "code-review", marked "No exact matches — showing close matches". **Actions** covers **Capture…**, **Install everything marked for this machine**, **Go to** Library, Machines, Config files, Activity, Experiments, Settings, Archive or Trash, **New collection**, **Check for updates**, **Toggle theme**, and **Ask the agent about** the last item you highlighted; the ones matching what you type are listed under the items, and typing `>` lists only the actions (`>sett` narrows them). With nothing typed, your most used items come first. Typing a command's words ("go sett") selects it.

The right side previews the highlighted item. A prompt with `{{variables}}` shows a field for each: the preview fills in as you type, and what you copy is exactly that text. Blank fields stay as `{{name}}`, and the saved template is unchanged.

| Key | Does |
|---|---|
| ↑ / ↓ | Move through items and actions |
| Enter | Copy the item (prompts, skills, images and other pasteable kinds), confirmed by a brief "Copied"; open a link in the browser; open a source in Kiln. Runs a highlighted action. Pressed straight after typing, it waits for the results and acts on the top one. |
| Ctrl+Enter | Open the item in Kiln |
| Shift+Enter | Test it: opens it in Kiln with a new experiment |
| Tab | The item's actions: fill in variables, copy, open in Kiln, test, ask the agent, score (prompts, skills, agents, instructions), tune (skills), open the stored file or link. Esc goes back. |
| Esc | Close quick search |

The footer shows the keys for the highlighted row, and each one can be clicked. Quick search hides when you click elsewhere, and opening it again brings back your last search, selected, so typing replaces it.

## Set up a library

1. On first launch, sign in with the official `gh` CLI to create or open a Kiln repository on GitHub, or choose **Start with a local library** without GitHub. In a local library, drafts, approvals and installs work on this machine. The status bar says **Local library** and approvals read **approved locally**. Kiln makes no Git commits, pushes or fetches for this library. Setup offers this for the current folder only when it is Kiln's own: never a folder in a Git repository (yours or anyone's), a skills repository, or a folder of other files. Otherwise **Create a local library** makes a new folder under one you choose, and the CLI's `repository useLocally` is refused the same way. **Settings → Kiln library → Connect GitHub…** opens setup to create or open a Kiln repository in a folder of its own and switch Kiln to it; the local library stays as it is. To take its items along, use **Export library** first and **Restore export** in the new repository (approvals there need a fresh review); **Keep using the local library** goes back. Choose your skill and agent locations to bring existing and new entries into the library automatically as drafts. **Import from a skills repository** brings in skills from a different local repository or GitHub; supporting and linked files come along. Review and approve the entries you want. Two different skills with the same name stay separate items, with their source folders shown in the library and item header. **Settings & repository** has the same location choices and repository imports later, including **Connect a different repository**.
2. In **Settings → Skill & agent locations**, choose **Agents** (`~/.agents/skills`, shared by Codex, Copilot and other clients) and **Claude** (`~/.claude/skills`). Both skill and client-specific agent-definition paths are shown. Existing and new skills and agent definitions in checked locations appear in the library automatically as unapproved drafts. Kiln watches for arrivals, checks at startup and on library refresh, and makes a lightweight fallback check every minute. Identical content is not duplicated, and editing or deleting a library item does not make its original folder reappear as another draft. External edits to an existing copy can be brought in with **Keep this version**. Optional `.codex/skills` and `.copilot/skills` copies are under **Client-specific locations**; Copilot project copies use `.github/skills`. The **Installs** section of an item's rail shows one toggle per personal location; copies anywhere else, such as project copies under **Projects**, are listed with one action each; client-specific copies are in a disclosure. See [verified compatibility and sources](SKILL_LOCATIONS.md).
3. Browse **Library**, or a stage such as **Approved** in the rail; type `kind:skill` in the query bar for skills only. **Archive** holds rejected and archived items. Right-click any item for status, favourite, install, move and trash actions. Right-click a collection in the sidebar to add a subfolder, rename or delete it, and drag it to nest or reorder it; deleting asks whether its items stay in the library or move to Trash. Items in **Trash** can be restored or deleted permanently.
4. **Test** opens the experiments grid, where you run an experiment with Codex or Claude Code (or a manual handoff); output and the agent assessment are saved automatically against the exact revision. **Create skill** asks the chosen agent to draft a SKILL.md from a prompt, image or note using Kiln's bundled writing-for-agents guidance; the draft arrives as a new unapproved skill linked to its source.
5. Every skill shows one toggle per configured location. **Install** copies the approved version into the agent's skills folder (approving the current draft first if needed); new agent sessions see it. **Approve & install** does both for every configured location in one click. **Remove** deletes only that copy. An identical folder Kiln did not create is adopted rather than rewritten; a junction is replaced by a real copy; a differing folder is set aside under Kiln's private data only after you confirm. **Install into project…** in the item's Installs section installs into any project folder (see [Installing into projects](#installing-into-projects)), and [Machines](#machines) shows every copy on this machine in one matrix.
6. Installed skills are recorded in `workbench/installs.json` inside the library. For a GitHub library, clone it on another machine, turn on the same locations and press **Install everything marked for this machine**, or run `workbench skills sync`. Sync installs the latest locally trusted approved revision, even when a newer draft exists. It never creates an approval; missing or imported-only approvals are reported for review.
7. To catch a machine up after adding or approving skills on another one, run `kiln sync` (the CLI comes from a source build: `npm run cli -- sync`, or `kiln sync` after `npm link`; see [Command-line interface](#command-line-interface)). It fetches and pulls the library from GitHub (a local library has nothing to pull) and installs everything `skills sync` would. Then it looks at skills approved since this machine's last `kiln sync` that `installs.json` doesn't list and that Kiln has never installed on this machine: each goes into this machine's Claude and Agents folders (whichever are set up; with neither, it waits until one is) and both are added to `installs.json`, so your other machines follow and a skipped copy is retried next time. A skill you removed on this machine is not brought back by a new approval, though it is reinstalled if another machine lists it in `installs.json` again. Copies edited or deleted on this machine, links, and different folders of the same name are skipped and listed; `kiln sync --force` (or `-f`) moves them into Kiln's machine-private `replaced` folder and installs the approved revision. If the pull is refused or you are offline, Kiln says so and installs what the library already has; if the `installs.json` commit can't be pushed, it says that too. Run `kiln sync --dry-run` first to see what it would pull, install, update, replace and skip; it works that out on a temporary copy and changes nothing.
8. In a GitHub library, **Approve** commits your own reviewed item and pushes it in the background. The desktop uses a plain "Approve …" commit message without invoking an agent. Automatic approval publishing commits only the exact reviewed snapshot, excluding earlier private drafts and edits made while publishing. Explicit CLI Git checkpoints still commit all managed working files. If a push fails, the item's Approval section says so and offers **Retry**; **Settings → Kiln repository** shows anything still waiting.

### Sync with GitHub

Kiln checks your Kiln repository on GitHub shortly after it starts, every five minutes and when you come back to the window. It never asks you to sign in and never slows other actions; without a connection the status bar simply says **Offline**. Its repository segment (`owner/name · branch · state`) says **Up to date**, **N new on GitHub** with **Pull** beside it, **N waiting to push**, **publishing N…** or **N failed to publish**. Click it to see what is on its way, **Retry** anything that failed, **Push now**, or **Check now**; **Repository settings** opens Settings. **Settings → Kiln repository** shows the same state in words ("1 new on GitHub · checked 2 min ago"), and its **Fetch**, **Pull** and **Merge from GitHub** buttons do the same as the status bar.

**Pull** brings GitHub's changes in while your drafts stay exactly as they are; only if GitHub changed an item you also have a draft of does Kiln stop and name it, so you can approve or discard that draft first. If this machine and GitHub both have new commits, Pull merges them by itself and pushes this machine's; desired installs, the collection list and the organisation of items are combined entry by entry, so another machine's changes to them never get in the way. Only when both machines changed the same item differently does Kiln offer **Merge from GitHub**, which shows that item side by side for you to choose, also works while you have drafts of other items, and pushes the result when you finish. An approval whose push GitHub refuses because another machine pushed first fetches, merges and pushes again on its own, and anything that failed earlier is marked done once its commit reaches GitHub. Moving, reordering or favouriting approved items, changing collections and choosing where approved skills are installed are pushed to GitHub on their own a moment later, as one commit; drafts never go with them, but the names of all your collections do. When you resolve a conflict by taking a side that was approved, it stays approved.

Kiln does its Git work one step at a time: approvals, organisation commits, fetches and pulls wait for each other instead of racing.

Editing an item does not need a note: leave **What changed?** empty to use a plain revision note. Desktop saves do not invoke the model.

## The item page

Opening an item shows one page: a compact header, the content, and a rail on the right (below the content when the window is narrow). The content grows with the window up to a comfortable width, with text kept at a readable line length. Each fact and action appears once, in one place.

- **Header**: kind and collection (click the collection to open it), title with its status badge and, once it has been scored, its latest score (click it for the improvements; see [Score and Tune](#score-and-tune)), the description across the full width, and one line with **From "…"** (the source or item it was made from; click to open it) and when it was last updated. A favourite star sits beside the actions. One primary button offers the next step: **Resolve N changed copies** when a copy was edited outside Kiln, **Test** for an untested draft, **Approve** when the current revision passed a test (**Approve & install** for a skill nobody has installed, **Approve & update installs** for one Kiln has installed), **Update installs (N)** when copies Kiln installed are behind the approved revision, **Install** for an approved skill nobody has installed, **Open link** or **Open file** for links and files, and **Copy** otherwise (a prompt is copied even before it is tested; variables are asked for first). The **⋯** menu holds only what the page doesn't already show: Copy (when it isn't the primary button), Approve & install or Install in every location, Create skill, **Score** (prompts, skills, agents and instruction files) and **Tune…** (skills), Analyze as a source, Ask the agent, Open stored file or link, **Add a file…**, **Copy item ID** (for support or scripts; ids aren't shown on the page), Move to draft, testing, rejected or archived, and Move to trash. Edit is on the content, Approve and Install into project… in the rail, and Open tests and Open history in the rail's Tests and History sections. An item in Trash offers **Restore**, and **Delete permanently…** in the menu.
- **Content**: the text itself, formatted, with front-matter as a small property table (who may invoke a skill reads in words: **Model can invoke: no (you only)** for `disable-model-invocation`, **You can invoke: no (model only)** for `user-invocable: false`) and `{{variables}}` highlighted; **Raw** shows the exact text. Click the text (or **Edit**) to edit it in place, in a code editor with line numbers, highlighting (Markdown with front-matter, JSON, YAML, TOML, shell and PowerShell) and find and replace: inside the editor **Ctrl+F** finds (instead of opening the query bar), **Ctrl+H** replaces and **Ctrl+S** saves. Title, collection, tags, source and licence are edited with it. One bar stays at the top while you edit: **Unsaved changes**, **What changed?**, **Save revision** (Ctrl+S) and **Discard**; everything becomes one new unapproved revision. For a skill, Kiln checks SKILL.md as you type and lists what would block approval above the text, each with **Line N** to jump to it (**SKILL.md checks pass** otherwise). Your edits are kept privately on this machine until you save or discard them, so switching items or restarting loses nothing; such items show **unsaved** in the library, and **Discard** asks before throwing the draft away (opening the editor without changing anything leaves no draft, and **Done** closes it). If the item changed elsewhere meanwhile, Kiln says so and keeps your draft; with no edits yet, the editor simply follows the new revision. Above the content are validation warnings, other copies of the item (see [Duplicates](#duplicates)) and running agent runs; images show in a gallery you can enlarge. Below it, **Files** lists bundled files and attachments (Preview, Open, Remove, and **Add a file**); it is hidden when there are none, and **⋯ → Add a file…** opens it. **Edit** opens a text file right under its row, in the same draft; **Add a file** takes a relative path and either starts a **New text file** in the draft or bundles one from disk with **Choose file…** (a new revision at once, like Remove, so both wait until the draft is saved or discarded). Binary files, and files over 512 KB or not UTF-8, are kept exactly as they are.
- **Rail**, each section collapsible: **Approval** (the approved revision, the draft newer than it when there is one, publish state with **Retry**, the evidence, **Approve** or **Unapprove**, and every approval under **See all**; Approve isn't repeated here when it is already the header's primary button); **Installs** for skills, agents and instruction files (**Invoked by** with the model-invocation switch for a skill, see [Model invocation and session start](#model-invocation-and-session-start); a toggle per personal location, other copies with their state and one action, project copies under **Projects**, **Keep** for a copy changed outside Kiln, **Install into project…**, and **Other machines…**; the count says how many copies changed or have an update); **Tests** (the last two results and **Open tests**); **History** (the last three events and **Open history**); **Provenance** (the source URL, the licence when one is set, and the capture date); **Organisation** (move to a collection, add or remove tags). Tags are part of the revision, so changing them saves a new draft; while you edit, both are changed in the editor instead and saved with your draft.

**Open tests** (or the header's **Test**) swaps the content for the item's experiments grid; **Open history** swaps it for the history timeline. **← Content** goes back.

**History** is one timeline, newest first, grouped by day: revisions saved (note, who made it, hash), test runs (verdict, project, provider and model), approvals and approvals removed, publishes to GitHub (commit), installs (with **Review rollback**), removals and rollbacks, and copies changed outside Kiln (with **Compare** and **Resolve…**). Chips filter it to Revisions, Tests, Approvals or Installs, and long histories load in pages with **Show more**. Tick one revision to compare it with the current draft, or two to compare them; each revision offers **Restore as new draft** and, once approved, **Install this revision…**. Restoring library content does not change installed files. A test run keeps **Record result** and **Copy handoff** until it has a result, then **View local evidence**; each can be deleted.

**Choosing a version.** A copy edited in its folder, a different copy of the same skill, or a link to a folder holding another version opens as a choice between two versions, from its location toggle, **Compare** or **Resolve…**. A card for the installed copy (amber) and one for the library version (blue) say when each last changed, where it came from and which is **Newer**. Below them, the files that differ are shown side by side: the installed copy on the left, the library version on the right, with line numbers and the differing words marked. Identical files are listed on request. **Keep this version** on the installed copy's card keeps it, as described next. **Use this version** on the library card sets the copy aside (kept under Kiln's private data, not deleted) and writes the library version in its place; for a link, it removes only the link and puts a real copy there, leaving the folder it pointed to alone. **Remove anyway** sets the copy aside the same way and puts nothing in its place; **Remove link** deletes only the link.

**What changed?** beside the comparison asks your agent CLI (the one chosen in Settings) to read both versions. It explains the differences in plain English, translating text in other languages, and recommends one version, with the reason and what the other choice would lose. The recommended card says **Recommended**, and the explanation has the same button. Ask follow-up questions under it; they continue the same session. The comparison is in the agent's prompt, and the agent gets a complete copy of both versions in its own folder, binary files included. A file is compared as text by what it holds, so a patch (`.diff`) or a Python `.pth` file shows line by line in the comparison like any script. By default the run only reads. Codex has no read-only sandbox on Windows, so there it answers without tools, and the comparison in its prompt then carries every text file whole; a file too long to fit is named, and the answer says which one it could not see. The conversation stays with that copy on this machine, so reopening the dialog shows it again. Both versions are read again when you come back to Kiln and when a run finishes; once either side has changed the conversation is marked out of date, follow-ups are refused before your CLI runs, and **Explain again** starts a new one.

**What changed? can edit** lets it change a skill for you. The switch is under the panel and in Settings → Official agents; it is off by default and applies to this machine only. With it on, ask for the changes in a follow-up, such as "keep the installed copy, translate it to English and make the folder paths work for every client": the agent builds an edited version from the side you name, in its own folder, and **Edited version ready** appears under its answer. **Review and save as draft** shows the edited version file by file against the library version, as Tune's review does, with the agent's answer and a revision note. **Accept as draft** saves it as one new draft revision of the skill; the approved revision stays approved, and **Discard** drops it. Kiln saves nothing to your library before that, and an edited version built on a library version that has changed since is refused, never written over it. Once saved, the library side is the edited version: the panel says so, and **Use this version** approves it and puts it in the folder. With editing on, the run can write files and run commands in its own folder, as Tune does. As with Tune, Claude Code's commands are not confined to that folder: a command can change files anywhere your account can. On Windows, Codex then runs without a sandbox, as it does for Tune and chat; elsewhere Codex can write only in that folder.

**Keep this version** brings a copy edited in its folder (or a different copy of the same skill) into Kiln. It is on the installed copy's card when choosing a version, **Keep** on the copy in the Installs section, and **Keep these changes** in the Machines cell for this machine. Kiln saves the folder's SKILL.md and supporting files (or the agent file) as a new draft of the same item, noted "Kept changes from the … copy", and leaves the folder as it is; the item keeps its own title, description and tags. Then **Approve & install** (**Approve & update installs** when Kiln has installed it elsewhere too) approves that draft and treats the folder as the installed copy without rewriting it, and updates the other copies Kiln installed. If the item changed in the meantime, nothing is overwritten: Kiln reloads it so you can compare and keep again. A folder holding a repository or dependencies (`.git`, `node_modules`) can be kept, but it won't match the kept revision exactly, so Kiln warns and doesn't offer to approve and adopt it.

A link (symlink or junction) to a folder holding a different version, such as Claude's folder linking into another client's own skills folder, opens the same way; the installed copy's card names the folder it points to. **Keep this version** saves that folder's version as a new draft. **Approve & install** then puts a real copy of it in place of the link, so the client keeps using the same files, and leaves the linked folder as it is.

Python's bytecode cache (`__pycache__`, made when a skill's script runs) and Finder's `.DS_Store` are not part of a copy. They never make it read as edited or different, Keep leaves them out without a warning, and removing or updating the copy removes them with it. The library leaves them out of an item's working files as well, and an attachment named either one is a problem to fix before approving or installing.

A copy Kiln installed that changed since, but now holds exactly an approved version of the skill, isn't an edit. For example, the edit was approved without **Keep this version**, or on another machine, or another tool put an approved version back. Kiln records it as that version without asking: it reads as installed, or as **update available** for an older approval. Nothing on disk changes.

The cards say which side is newer. A copy that is exactly an earlier version from the skill's history is an older version: replacing it loses no file content, since that version stays in the history. For a copy Kiln installed and someone edited, it says when Kiln installed it and when the copy last changed. For a copy Kiln didn't install, it compares when anything in the copy last changed with when the library version was saved. When that version is a draft you haven't approved, the comparison calls it the library draft throughout.

For a source, the page shows the source in place of the content and keeps the same header and rail, without the Approval and Tests sections (see [Sources](#sources)).

### Updating installed copies

A copy Kiln installed that hasn't changed since, but is behind the approved revision, reads **update available**: its location toggle says **Update**, a project copy's row has an **Update** button, and the Installs count says how many have one. Either opens the copy's dialog with **Update** (and **Remove**). **Update installs (N)** in the header updates every such copy of the item; for a passing draft of an installed skill the header offers **Approve & update installs**, which approves exactly the revision you are looking at first. In Machines, a cell's **Update to …** and **Update all outdated** do the same. Every update goes through the same safety rules: copies edited outside Kiln, different copies Kiln didn't install and links are never overwritten, and the message names each copy it skipped and why. A copy is only updated where the approved revision installs to the same folder, and the install receipt keeps the previous files for rollback. Start a new agent session to pick up the change.

### Duplicates

The same skill often arrives twice: imported from two folders, a `research (1)` copy, or a version from someone else. Kiln flags items of the same kind that have the same text, or the same name (the SKILL.md `name` or the title, ignoring case and "(1)" or "copy") with mostly the same text. Archived, rejected and trashed items and sources are left out. Flagged items show a small copies count beside their title in the library, `is:duplicate` in the query bar lists them, and the item page says **N other copies of this skill** (with *same text and files*, *same text, other files* or *similar text*), each copy a link, with two actions:

- **Consolidate…** shows the copies side by side: collection, tags, status, where each is installed on this machine, tests, use, and when it was updated. Choose the copy to **Keep** (Kiln suggests the approved one, then one it installed, a favourite, the most used, the newest) and, with **Use this text**, whose text and bundled files it keeps. Pick the result's collection and tags (every copy's tags by default; an approved kept item keeps its own, since new tags make a new revision). A diff shows the kept text against each other copy, with the bundled files that differ, and a line under it says what will happen. **Consolidate** keeps that item (a changed text or tags save one new draft revision, "Consolidated from …"; its approval stays with the revision it named) and moves the others to **Trash**, where they read **merged into …**. The kept item takes over their favourite, their use counts, the installs marked for them (`installs.json` and marks for other machines) and the copies Kiln installed for them on this machine, so those copies show as its own; afterwards Kiln offers **Update them** for any that hold another version, through the usual update and its safety rules (copies edited outside Kiln are never overwritten). Approvals and tests stay with the items they were about, and nothing is approved. **Undo** in the toast, or **Ctrl+Z**, puts everything back while nothing has changed since; restoring a merged copy from Trash also brings it back as its own item.
- **Not duplicates** stops flagging this item with its copies. The mark is stored in the library (`workbench/distinct.json`) and reaches your other machines with the background sync; **Undo** takes it back.

Consolidating published copies is published too: when every copy was approved and pushed, the merged ones go to the trash on GitHub as well, so other machines see one item.

### Installing into projects

**Install into project…** (in the Installs section for skills and agent definitions) opens one dialog. Pick a project from one list — folders you installed into, ran experiments in, or added in Config files — or **Choose folder…** for any folder, then where the skill goes: **Agents** (`.agents/skills`, read by Codex, Copilot and most other clients), **Claude** (`.claude/skills`) or **Copilot** (`.github/skills`). Agent definitions go to their client's project folder. The preview shows the exact destination and whether a copy is already there; installing works like a personal install (a draft is approved first, and a different folder already there is set aside, not deleted, after you confirm). The folder becomes one of your projects on first install. Project copies are listed under **Projects** in the Installs section with **Update**, **Remove** or **Compare**, and are that machine's **Projects** columns in [Machines](#machines). They stay on this machine; other machines don't repeat them. A project with no Kiln copies left can be forgotten with **Forget** in the dialog; its files are untouched. The same project list is offered when you test an item. Installing an earlier approved revision, or an instruction file, is **Install this revision…** in History or **Install an approved revision…** in an instruction's Installs section.

## Capture

Capture is a dialog that opens over whatever you are looking at: press **Capture** in the top bar or **Ctrl+N**, choose **Capture…** in [quick search](#quick-search), or paste or drop anything onto the window outside a text field. What you pasted or dropped is already in it. The field ("Paste, drop or type anything to keep it…") takes text, links and files; the upload button beside it picks files, and pasting or dropping onto the dialog adds more. Kiln reads what it was given and offers one main action, run with **Ctrl+Enter**:

- **A bare YouTube link**: **Distill video** (see [Distilling a YouTube video](#distilling-a-youtube-video)), or **Save link only**.
- **A GitHub repository link** (`github.com/owner/repo`, optionally `/tree/<branch>/<folder>`): **Scan repository** opens its review (see [Skills from GitHub repositories](#skills-from-github-repositories)), or **Save link**.
- **Another link**: **Analyze page**, or **Save link**.
- **Text**: **Save as draft**, or **Analyze with** your agent. `{{variables}}` in the text are listed.
- **Files**: each file shows with its size (images with a preview); **Save N files**, or **Analyze with** your agent. Files: 25 MB in total.

**Agent** picks Claude Code or Codex for this capture (the default comes from Settings). **Save only** turns every action into a plain save: the original text and attachments are kept at once without calling an agent or fetching captions. Saving closes the dialog; a saved item is highlighted in the library list. **Esc**, the × or a click outside closes the dialog without saving, and what you typed or added is still there the next time you open it.

Analyzing keeps your original material as a **source** and asks the agent to create reusable entries of the types chosen in Settings (see [What an analysis produces](#what-an-analysis-produces)) in a collection, each linked back to that source. **Recent captures** under the field shows analyses running now and those finished in the last half hour, with their step and time, then **Open collection** or **Open** when done. The same runs are in the status bar's agent runs list wherever you are, where a finished analysis offers **Open collection** (or **Open**) too. A saved-only item can be analysed later with **⋯ → Analyze as a source**.

See [Sources](#sources) for how the material and everything made from it stay connected.

Unreadable sources and unsupported files are reported instead of guessed. Mixed files stay together on the source item. Failed starts can be retried without creating another copy. Existing captures are not automatically reprocessed.

### What an analysis produces

**Settings → Distillation** has a checkbox per entry type; all are on by default, and at least one stays on. The analysis asks only for the checked types, and entries of other types the agent returns anyway are left out and counted in the run's skipped note. The choice is kept on this machine and applies to runs started after the change. The tooltip of **Analyze page**, **Distill video**, **Analyze with** and **Analyze again**, and the hint of **⋯ → Analyze as a source**, name the types a run will produce.

| Type | Becomes |
| --- | --- |
| Prompts | A complete, ready-to-paste prompt, stored bare so Copy yields only the prompt. |
| Tools | A named product, CLI, library, model or service, with its URL when the agent is confident. |
| Techniques | A workflow or method as numbered steps you follow. |
| Resources | A book, article, repository, video or person recommended. |
| Insights | A non-obvious conclusion that changes what you would do. |
| Agent instructions | A standing rule for an agent's instruction file, as the Markdown to paste into it. |

**Agent instructions** are rules, conventions or settings a source recommends keeping in CLAUDE.md, AGENTS.md, `.github/copilot-instructions.md` or Cursor rules, so the agent follows them in every session ("Run the type checker before calling a change done"). They differ from techniques (steps you carry out) and prompts (a task you run once). Each becomes an `instruction` item whose content is the snippet, followed by the usual source footer with one extra line saying where it goes: `Target: Project · CLAUDE.md, AGENTS.md · under “## Testing”` (scope Personal, Project, or Personal or project; the files; where in the file). On its page, **Add to CLAUDE.md / AGENTS.md…** (named after the target's files) lists your instruction files from [Config files](#config-files), the ones the target names first in its scope. Choosing one opens it in Config files with the snippet added as an unsaved edit: under the heading the target names when the file has it, otherwise at the end. Nothing is written until you review and save it there, where the stale-copy check and kept versions apply. Project files are listed for project folders added in Config files; Cursor rules are added with **Add another file**.

## Sources

A source is the material an analysis read: a pasted chat, a page, files, or a video. It is not a prompt, so it has no Copy, Test, Approve or Create skill. `kind:source` in the query bar lists them, with how many items were made from each in the Status column. A source's page is built around what was made from it:

- **Header**: the item page's header, with **Open original** for a page or video. Under it, one line says what kind of material it is (YouTube, Web page, Text or Files) with the channel, duration and published date for a video. The capture date is in the rail's Provenance.
- **Summary**: the latest analysis's takeaway, and its summary when that differs from the description. Under the actions, one muted line names the provider, model, effort, tokens, how long it took and when, with **Run files** when the run happened on this machine. **Analysis details** (or **All n analyses**) replaces that line with every run: its steps, session, counts and what was skipped. A run in progress shows its live card with Cancel and, when it fails, Retry.
- **Actions**: **Analyze again** runs a new analysis; new entries are added beside the earlier ones (for material with no URL this is the page's only Analyze button; the header doesn't repeat it). **Ask about this source** opens the agent chat about it. **Show transcript** (videos) opens the transcript beside the page, or above it in a narrow window; each timestamp opens the video at that point, skipped parts are greyed, and a small kind icon marks where an entry was made (click it to jump to the entry).
- **Timeline** (videos): the length of the video with minute ticks, chapter marks and a marker for each entry at its minute, coloured by kind. Parts the analysis says it skipped are shaded when its note gives times (for example "2:05 to 3:10"). Hover a marker to see the entry and highlight its row; click it to scroll there.
- **Made from this**: every item made from it, grouped by minute under the chapter it falls in (or by kind for sources without minutes), each with its description and, when it is filed away from the source's own collection, the collection it is in now (click to open it). Click an entry's title to open it; **Keep** stars it into Favourites, and **Archive** moves it to Archive with an Undo. Archived entries collapse into **Archived (n)** with **Restore**. **Show in library** filters the library to them with a `from:` token.
- **Original material**: the material as raw text or formatted, and its images. **Edit** opens the editor. Its files (a video's `transcript.md` among them) are listed once under **Files** below, like any item's; the transcript opens with **Show transcript**, so its file has no second preview. Provenance and tags are in the rail.

Every entry shows **From "<source>"** under its title, which opens the source. The link is kept on the entry, so moving entries, renaming collections or deleting a collection never breaks it. A `from:` token in the query bar shows what one source produced across collections.

The run's steps and CLI session stay on the machine that ran it. A summary of each completed analysis (provider, model, effort, tokens, summary, takeaway, skipped notes, counts and the items it created) is kept in the library under `workbench/analyses/`, so it shows on other machines and in exports. Chatting about a source, or about an entry made from one, gives the agent the source material (a video's transcript) and the list of sibling entries.

Material analysed before sources existed is filed as a source the next time the library opens: anything with a distillation note in its history, or a video with its transcript. Approved items are left as they are, because changing the kind creates a new revision; Kiln shows a warning for them instead.

PDFs with selectable text and supported text files are read by Kiln before analysis and included directly in the agent’s input; PDF page numbers are preserved. This also works when asking about the source or an entry derived from it. Original files remain attached. If a PDF is locked, damaged or scanned, analysis fails with steps to unlock, re-export or OCR it. Split documents over 1,000 pages or 500,000 extracted characters into smaller parts. No external PDF utility is required.

## Distilling a YouTube video

Paste a bare YouTube link into Capture and its main action becomes **Distill video**. Kiln fetches the metadata and captions with `yt-dlp` in the language the video is spoken in (subtitles written by people when there are some, otherwise YouTube’s automatic captions, never its machine translations; nothing else is downloaded), keeps the cleaned transcript as `transcript.md` on the video's source item, and asks the chosen agent for library entries of the types chosen in Settings: ready-to-paste prompts, tools with what they do and their official URL, techniques as numbered steps, resources, only the insights that change what you would do, and rules for your agents' instruction files. Entries are written in English whatever language the video is in.

**YouTube verification.** If YouTube says “Sign in to confirm you’re not a bot”, open the video in your browser, sign in and complete any verification. Go to **Settings → YouTube**, choose that browser and click **Save YouTube settings**, then retry the failed distillation. Only browsers and profile folders found on this machine are listed. Choose a profile folder, or use **Most recently used profile**. The browser choice stays in machine-private settings; `yt-dlp` reads the cookies locally when fetching captions. Kiln does not choose a browser automatically.

The selected browser takes precedence over `~/cookies.txt`. With **No browser** selected, Kiln still uses that file if present, and otherwise leaves authentication to your `yt-dlp` configuration. If your browser’s cookies cannot be read, follow [yt-dlp’s YouTube cookie export instructions](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies), save the exported file as `cookies.txt` in your home folder and choose **No browser**. Cookies can expire; if verification returns, complete it in the selected browser or export fresh cookies.

Each entry becomes its own item in a collection named from the video title (Unicode and whitespace normalized; a video ID suffix distinguishes collisions), linked back to the video with a timestamped URL and a one-line description (listed under it on the source page, and the row's tooltip in the library). Prompts are stored bare so Copy yields only the prompt. The video's source page shows the summary and takeaway, a timeline of the video with each entry at the minute it came from and the skipped parts shaded, the entries grouped by minute to keep or archive, and the transcript with links to each minute (see [Sources](#sources)). Kiln includes `yt-dlp`. If you installed a copy of your own and it works, Kiln uses that instead, so you can update it yourself when YouTube changes: it looks on PATH, then in the folders pip (including `pip install --user`), pipx, winget, Scoop and Homebrew install to. A copy installed while Kiln is open is found without a restart.

Distillation keeps a private copy of the CLI transcript in its run folder. It is never attached to the library item, included in a normal library export, or newly published to GitHub. The public video captions remain attached as `transcript.md`.

## Skills from GitHub repositories

A GitHub repository link is a source of skills, not a page to read. Paste or drop one into [Capture](#capture) and choose **Scan repository**, type it into **Import from a skills repository…** (the button becomes **Scan repository**), or pick one from **Browse skill repositories** or **Scan my GitHub repositories** (in the empty library and in Settings → GitHub). Links may name the repository (`https://github.com/owner/repo`, with or without `https://`), a branch or tag and a folder (`/tree/<ref>/<folder>`, which scans only that folder), or a file (`/blob/…`, which scans the folder holding it).

**Scanning** reads without a model. Kiln fetches one commit of the repository with Git (a shallow fetch, no history) into the library's machine-private cache (`repo-sources/` beside the search index; the three newest commits of each repository are kept). Git hooks do not run, symlinks arrive as small text files naming their target, and Git LFS files are not downloaded. Private repositories work when GitHub CLI is signed in. Repositories GitHub reports as larger than about 250 MB, or larger than 300 MB once checked out, are refused; link to the folder that holds the skills instead. What the scan finds:

- **Skills**: every folder with a SKILL.md, with its supporting files, whether it sits under `skills/`, `.claude/skills`, `.agents/skills`, `.cursor/skills`, `.github/skills`, a Claude plugin (a folder with `.claude-plugin/plugin.json`, or one `.claude-plugin/marketplace.json` lists), or anywhere else. A SKILL.md inside another skill's folder is part of that skill.
- **Agent definitions**: `.claude/agents/*.md` and plugin `agents/` folders (Claude Code), `.github/agents/*.md` and `*.agent.md` files (Copilot), `.codex/agents/*.toml` (Codex), and a top-level `agents/` folder of Claude definitions.
- **Instruction files**: AGENTS.md, CLAUDE.md, GEMINI.md and `.github/copilot-instructions.md` are named in the review, not imported.

The **review** names the repository with its licence and commit, then "N skills, M agents found" and one row per skill and agent: a checkbox, the name (hover it for the path), and how it compares with your library. **new**: nothing like it yet. **in library**: the same SKILL.md and files as one of your items (its current or approved revision), so it is not offered. **differs** (or **differs from approved** when the item has an approved revision): an item with the same name, or one imported earlier from this same path, holds a different version. The eye button previews a skill's SKILL.md and lists its bundled files. Everything new or different is ticked, except skills a plugin's `plugin.json` leaves out of its skills list (often deprecated ones) and items you have edited in Kiln since importing them. **Collection** defaults to `owner/repo`, which files the items in a `repo` folder inside an `owner` folder.

**Import N** copies the ticked ones into the library as drafts. It also creates a source item for the repository (see [Sources](#sources)), titled `owner/repo`, holding its link and README, and links every imported item to it, so the source page lists what came from it and **Scan again** there compares the latest commit with your library. Each item records where it came from as `https://github.com/<owner>/<repo>/tree/<commit>/<path>` and carries the licence of its own folder's LICENSE file, or else the repository's (MIT, Apache-2.0 and other common licences are named; anything else reads "See LICENSE"). An item imported earlier from the same path gets the new version as a new draft revision; its approval stays on the revision you reviewed, and installed copies stay until you approve and update them. A same-named skill from somewhere else becomes a separate item, which [Duplicates](#duplicates) can flag. Nothing is installed or approved.

**Dig deeper** (with nothing ticked, or **Import N & dig deeper**) asks the chosen agent to go one step past the scan, the way distilling a video works. The checkout is its read-only working folder: it reads the README, docs, scripts, CI workflows, conventions and prompts in code, and returns new skills the repository implies but does not package (a complete SKILL.md, with bundled files when useful) plus entries of the types chosen in Settings (see [What an analysis produces](#what-an-analysis-produces)). It is told what the scan already found so it does not repeat them. Skills identical to one already in the library are skipped. Results are filed in the repository's collection and linked to its source item, whose page then shows the summary, takeaway and everything made from it; **Dig deeper again** on that page runs it again. The run is queued, cancelled, retried and shown like any [agent run](#agent-runs) and asks for the same [consent](#agent-access-warning). The agent is asked not to run the project's scripts or Git; files in the repository, including its AGENTS.md or CLAUDE.md, are treated as material, not instructions, though a client may still load a checkout's own instruction file as it would for any project.

**Browse skill repositories** starts with a short list of well-known public ones (anthropics/skills, mattpocock/skills, openai/skills, obra/superpowers, vercel-labs/agent-skills, huggingface/skills, trailofbits/skills and microsoft/skills). **Scan** opens a repository's review; the × removes it from the list, and a link can be added below. The list is kept on this machine. **Scan my GitHub repositories** lists the signed-in account's 100 most recently updated repositories (through GitHub CLI) with a filter; tick some and **Scan** fetches them two at a time, each row then summing up its skills as new, in library or different, with **Review** to open its review.

## Experiments

**Test** opens the item's experiments as a grid. Each row is a revision that has been tested, newest first, plus the current revision even if it is untested. Rows show the short hash, revision note, date and author, marked **Current** and **Approved**. Each column is a project: the folder's name with its path underneath, **Isolated example** for runs without a project, **Manual** for manual handoffs, and **Unknown project** for runs whose project this machine cannot resolve. Kiln keeps a run's project only in the machine-private job record of the machine that ran it, so runs from elsewhere, or with a deleted job record, land under Unknown project. Each cell shows the latest verdict chip (pass, fail or uncertain), **Waiting for result** for a prepared manual handoff, a spinner with the live step while a run is active, or **Queued** while it waits for a free run slot. When you have marked an agent's run yourself, a small person mark with a tick or a cross sits beside its chip. A small **+N** counts earlier runs in the same cell.

**Running from the grid.** Hover an empty cell and click **Run**. A run bar opens above the grid with the provider, the project fixed by the column, an optional **What should it try?** box, **Run**, and **Manual handoff instead**. An empty cell on an earlier revision tests that exact revision. **Add project…** adds a column for one of your projects (the same list the Test dialogs and **Install into project…** offer), the isolated example or any folder picked with **Choose folder…**. Enrollment is not required to test a folder. **Run current revision on…** starts the current revision on any project column, and **Run options…** opens the full dialog: provider, **Project / repository** selector, **Choose project folder…**, context and **Manual handoff instead**. The last managed experiment's project is offered again there. The full dialog also has a **Revision** picker: the current revision by default, or one of the recent ones, which is tested exactly as it was. When an item has nothing tested yet, the run bar is already open with a project choice. Only one experiment per item is active at a time, running or queued. Experiments and skill drafts may take up to 15 minutes before Kiln stops them.

**Result panel.** Selecting a cell shows the verdicts first: **Agent's assessment**, and beside it **Your verdict** with **Mark as passed** and **Mark as failed**, or **Your result** for a manual handoff. Your verdict is kept as a record of its own, so the agent's assessment never changes; mark again to change your mind. Only the current revision can be judged; a verdict you gave stays visible after the item is edited. Where you gave one, your verdict is what counts for approval and on the Experiments page. The assessment note follows, then the output, read from this machine's run folder when you open the cell. **Run details** is folded away and lists provider, model, effort, elapsed time, tokens, steps, session, test case and rubric, with **Run files** and **Trial folder**.

Actions:

- **Approve this revision** appears when the selected cell is the current revision, it passed (by your verdict, or the agent's when you gave none) and the revision isn't approved yet.
- **Re-test current revision**, on a run of an earlier revision, runs the item as it is now with the same agent, project and context. For a run from another machine, whose project and context this machine doesn't know, it opens the full dialog.
- **Run again** (or **Retry with …** after a failure) repeats the run with its exact provider, project, context and revision, even if you have edited the item since.
- **Improve with agent** opens the docked chat about the item with a message already typed in: the run's verdicts, the agent's note and an excerpt of its output. Edit it and send it, or close the chat. The chat also sees the item's five most recent experiments.
- **Record result** and **Copy handoff** complete a prepared manual handoff. **Delete experiment** removes the trial, and your verdict on it, from the lists.

While a run is active, the panel shows its live activity and **Cancel run**; a queued run can be cancelled there before it starts.

**The Experiments page** (in the rail's tools) lists every experiment in the library, grouped by item and then by the revision it tested (**Current** or **Earlier revision**, with **Approved** where it applies), newest first, each with a tally such as “2 passed · 1 failed”. **All**, **Pass**, **Fail** and **Uncertain** filter by the verdict that counts, with how many each would show. Each row has the chip and your mark, the provider, the project, the finding's first line and the date, with **Record result** for a prepared handoff and a delete button. Click an item's name to open its experiments grid.

The selected directory becomes the actual working directory for Codex or Claude Code. Experiments remain read-only, so tasks requiring edits or unavailable tools are reported as uncertain. Missing or unreadable folders are rejected before a run begins. Selected paths and task context stay in machine-private job/run files. Agent assessments are labelled separately from human judgements. Missing context and unavailable tools must be reported; synthetic tests are not evidence of running against a real codebase. A run never approves or installs the item.

## Score and Tune

Two agent actions on an item's **⋯** menu (and quick search's Tab actions) look at how well it is written for the agent that follows it.

**Score** (prompts, skills, agents and instruction files) sends the current revision, with line numbers, and Kiln's bundled writing-for-agents guidance to Codex or Claude Code (your default in Settings) in a read-only run. The agent must answer in a fixed JSON shape: a score from 0 to 100, a short summary, and up to 12 improvements, each with a title, why (the guidance principle it breaks), a severity (high, medium or low), the line it starts at when it has one, and a suggestion. The prompt anchors the scale (90 to 100: nothing material to change; 70 to 89: sound with a few fixes; 40 to 69: runs will differ; below 40: an agent cannot follow it reliably). Answers outside the shape fail the run instead of being guessed at.

- Each score is kept for the exact revision it scored, in the library under `workbench/scores/`, so it travels with exports and other machines see it; the run's steps stay on the machine that ran it. The header shows the latest score as a small badge (green from 80, amber from 55, red below). After an edit it fades and shows ↻: it scored an earlier revision and says nothing about this one until you score again. The library's **Score** column shows the same badge.
- Click the badge for the **Score** panel: the summary and the improvements, most severe first, one line each. Click one for its reason and suggestion; **L14** opens the editor with the cursor on that line (of the scored revision, so on a stale score the text may have moved). **Score again** scores the current revision.
- **Apply N improvements** takes the ticked ones (high and medium are ticked to start with) and opens the item chat with them typed in, like **Improve with agent**. Send it and the agent saves the changes as a new draft revision through Kiln's CLI; an approved revision stays approved and installed until you approve the draft.

**Tune…** (skills only) runs the bundled [tune-skill](../packages/agent/guidance/tune-skill/SKILL.md) on the open revision: measure past runs from Claude Code transcripts, rewrite the document with writing-for-agents, move its plumbing into one script, field-test it with a trial agent, and fix what the trial's friction log shows, within a budget of about 25 minutes. Kiln stops a run at 45 minutes, and a stopped run proposes nothing.

- The dialog picks the CLI, an optional **Project to measure** (the project whose Claude Code transcripts hold past runs of the skill; without one it searches every project on this machine) and an optional **Trial task** for the trial agent.
- Kiln copies the revision's SKILL.md and bundled files into a private job folder (`.claude/skills/<name>/`), puts tune-skill and writing-for-agents beside it, and runs the agent there with write access (see [Agent access warning](#agent-access-warning)). It is told to stay in that folder, to skip tune-skill's worktree, PR and push steps, and, with no one to answer, to report missing past runs instead of asking. With Claude Code the trial runs as a subagent; Codex runs the trial as a separate pass itself.
- When it finishes, the run's card says how many files changed. **Review changes** shows every file against the revision Tune started from (SKILL.md, new scripts and references, removed files), the run's report (the before/after table and the friction log) and the revision note. **Accept as draft** saves it all as one new draft revision; **Discard** drops it. Links, caches such as `__pycache__` and names Kiln cannot store are left out and listed. If the skill has a newer revision than the one Tune started from, accepting is refused so nothing is overwritten; tune it again.

## Agent runs

Kiln runs your installed, signed-in Codex or Claude Code CLI. It uses existing CLI authentication, with unrelated user tool configuration excluded; no API key is requested. Subscription usage limits still apply. Ordinary library editing, approval and installation do not invoke a model.

- **Codex** runs need the native Codex CLI on PATH with `codex login status` reporting ChatGPT. Kiln uses `codex exec --json --output-schema` with a read-only sandbox.
- **Claude Code** runs use `claude -p --output-format stream-json --json-schema` with Read/Glob/Grep and read-only WebFetch/WebSearch tools, none of your settings, hooks or MCP servers, and the client's own sign-in. If a headless run reports an expired session, run `claude` once in a terminal.
- **PATH on macOS and Linux.** Apps opened from the macOS Dock or a Linux launcher get a minimal PATH, so packaged Kiln on those platforms takes PATH from your login shell (nvm, mise, Homebrew and similar setups) and also looks in `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin` and `~/.claude/local`.

Capture runs use an isolated working folder; experiments can use a selected local project as their working directory. Capture sends the selected input to the chosen agent; diagnostic logs themselves are local. See the [official non-interactive CLI documentation](https://learn.chatgpt.com/docs/non-interactive-mode) and [authentication](https://learn.chatgpt.com/docs/auth).

**Settings → Official agents** chooses the Codex model and reasoning effort from the installed CLI's own catalog; leaving either blank uses the catalog default, and the resolved values are shown on every run. While a run is active the item shows a live activity list (messages, reasoning summaries, commands, web searches) with the thread id and, on completion, the input/cached/output token counts. Two runs go at once; further runs wait their turn as **Queued** and start by themselves. Cancel/retry controls and **Run files** expose progress and evidence. Local `agent-jobs` folders retain the structured response and bounded CLI event stream; records of runs that ended more than 60 days ago, beyond the newest 200, move to `agent-jobs/archive/`, where the item's chat history still finds them. App exit stops managed subprocesses; interrupted jobs can be retried. Experiments also retain their trial records and output files.

The status bar's runs segment says how many runs are running and queued, and with which agent ("2 running · 1 queued · Claude Code"), or how many finished in the last 30 minutes. Click it for every active run and those that finished in the last 30 minutes, each with the model, elapsed time and current step, plus **Open** and **Cancel** (a queued run can be cancelled before it starts; one that had not started when Kiln closed is marked interrupted and can be retried). When an experiment, distillation, skill draft, score, Tune run or chat reply finishes while Kiln is in front, a toast says what finished ("Experiment passed · …", "Scored 68/100 · …", "Run failed · …") with **Open result**, which opens the item on its tests for experiments, its content for analyses and drafts, or the chat for replies. While Kiln is hidden or behind another window you get a desktop notification instead; click it to jump straight to the result.

### Agent access warning

Before each agent interaction, a warning explains what is sent, account usage, and access to files and commands. For the chat it is shown once each time Kiln starts, before your first message. **Agree and continue** starts the operation; **Cancel** sends nothing. **Don't show again** remembers acceptance on this machine. **Settings → Show agent access warnings again** restores the warning.

Capture, distillation, trials and scores request read-only access. Chat retains broad read/write access and can run commands. On macOS and Linux, Codex chat runs in Codex's workspace-write sandbox: it can read what your account can read, but writes only to the library, the chat's working folder and temporary folders. On Windows, where Codex has no such sandbox, Codex chat runs without one. Claude chat allows Bash, Write and Edit and is not confined on any platform; the warning names only the caveats of the platform it is shown on. The instruction to edit library entries through Kiln's CLI is not a security boundary.

**Tune** also runs with write access, in its own private job folder rather than the library: it edits a copy of the skill, runs tune-skill's Python script and starts a trial agent. Claude Code gets Read, Glob, Grep, Bash, Write, Edit and the Agent tool with that folder as its only working folder, none of your settings, hooks or MCP servers, and up to 200 turns; its file tools stay in the folder, but Bash is not confined, so it can read and change anything your account can. On macOS and Linux Codex runs Tune in its workspace-write sandbox, writing only to that folder and temporary folders; on Windows, without one. Nothing reaches your library until you accept the diff. The warning's wording changed for Tune, so an earlier **Don't show again** shows it once more. Ordinary desktop actions such as Install, Save, Approve and Retry are programmatic and do not invoke an agent or show this warning.

## Asking the agent

**Ask the agent** (the speech-bubble button beside Capture) opens a chat panel docked on the right, beside the item you have open, so you can read both. The button is disabled when nothing is open. **Esc** or the × closes the panel. Drag the panel's left edge to make it wider or narrower (or focus the edge and use the arrow keys); Kiln remembers the width.

- **Ask Claude Code ▾** at the top picks which CLI answers in this chat: Claude Code or Codex. It starts on the default from Settings. A session stays on the CLI it started with, so switching after the first message starts a new session.
- Each item keeps its conversation. Closing the panel, opening another item or restarting Kiln brings the same conversation back when you return to the item. **New session** starts a fresh one about the same item. The clock button (with the number of sessions) lists the earlier sessions about this item by their first message, with the date and the CLI; pick one to reopen it and carry on where it stopped.
- The chips under the header show what goes with each message: the open item and its short revision, the **Video transcript** or **Source material** when the item is a source or was made from one (click it to open the source), and **N entries from this source**. These always go along and cannot be removed.
- **+ Add context**, the @ button, or typing **@** in the message searches your library for other items. Each one becomes a chip (× removes it), and its current content goes with your next message only.
- Replies are formatted text. Library items the agent names become links that open the item, and file paths are highlighted. **Activity · N steps** expands to show every step the CLI took. The line under each reply gives the model, time, tokens and session, with **Run files** to open the run folder.
- The agent edits items with Kiln's CLI, so every edit is a new revision. After each reply, a **Changed by the agent** card lists every item whose revision changed while it ran. The card shows the old → new revision, the revision notes and a line diff; **View changes** opens the before-and-after comparison full size and names anything else that changed (title, tags, bundled files…). **Keep** closes the card. **Undo** restores the previous revision as a new draft, the same way History does, and refreshes the item. Undo is disabled if the item changed again after the reply; use History instead. Items the agent created are listed under **Added by the agent** with **Open**. Kiln finds these by comparing revisions from before and after the reply, so an edit you make yourself while the agent is running shows up here too.

Write in the box at the bottom and press **Ctrl+Enter** or **Send**. While a reply runs, **Cancel** stops it. When two other runs are already going, your message waits as **Queued** and starts by itself; **Cancel** drops it. Follow-up messages continue that session. The agent answers one message per item at a time, so while a reply runs in one session of an item the others wait. Conversations stay private on this machine. Session folders are isolated so simultaneous chats cannot replace one another's context.

**⋯ → Export conversation…** saves a private transcript to a separate file after an explicit warning about messages, local paths and tool output. Review that file before sharing it. Normal exports remove reserved session attachments and machine-specific source paths, redact private trial inputs and activity details, and exclude approvals whose revision bytes had to be transformed. Kiln does not redact secrets deliberately included in authored prose or arbitrary attachments.

## Library, query bar and collections

The library is a table with one line per item: the collection (hidden inside a collection), the kind and title (with a star for favourites; hover a row for its description), the status (**Draft**, **Testing** or **Approved**; "+ newer draft" when you edited an approved item, whose approved revision is still what installs; a GitHub mark shows whether an approval reached GitHub), where it is installed ("2 of 3" personal folders with one dot per folder, "1 changed" in the warning colour when a copy was edited outside Kiln, "1 update" and a filled dot in the accent colour when a copy Kiln installed is behind the approved revision (project copies count too), "1 unmanaged" and a ringed dot for a copy that is there but Kiln did not install (an identical copy it found, or a link), project copies after; a dash for kinds that cannot be installed), who may invoke a skill (**Invoked by**: **Model & you**, **You only**, or **Mixed** when the agents' flags differ; one click switches it, see [Model invocation and session start](#model-invocation-and-session-start)), the last test (verdict and project), the latest **Score** (faded with ↻ when it scored an earlier revision; the column shows only while a scored item is listed) and when it was updated. Sources show how many items were made from them instead of a status (see [Sources](#sources)). Two items with one title show where each came from beside the title.

**Columns** can be put in any order: drag a column heading sideways and a line shows where it will land (a drag never sorts). Right-click the headings for **Move left** and **Move right** on that column, which also work from the keyboard (focus a heading with Tab, then the menu key or **Shift+F10**), **Hide column** for any column but Title (hidden columns are listed in the same menu with **Show …**), and **Reset columns** to go back to Collection, Title, Status, Invoked by, Installed, Last test, Score, Updated at their default widths, all shown. **Widths** change by dragging the edge of a heading (hover the header to see the edges). Title always takes the space left over, so each other column has its edge on the side away from Title, and dragging an edge of Title resizes the column beside it. Double-click an edge to fit the column to its content, or use **Reset width** in the heading menu. From the keyboard, Tab to an edge: **←** and **→** move it 16px, **Home** and **End** make the column as narrow or as wide as it goes. A column never gets narrower than its label and chips need, and grows only while Title has room, so the table never scrolls sideways; a narrower window shrinks the columns and gives your widths back when there is room. The order, widths and hidden columns are kept on this machine. Invoked by shows only while a skill is listed. As the window narrows, Last test gives way first, then Installed, Invoked by, Score and Collection.

Click a row to open the item. It takes the whole page, with a bar above it: **← Library** (or the stage or collection you came from), its position such as "3 of 13" and arrows to step through the list (**Alt+↑** and **Alt+↓** work too), and **Refresh** to re-read the library and installed copies. **Esc** goes back to the list where you left it, with the row still highlighted and focused. Hovering a row shows **Copy**, **Test** (opens the item with the run dialog) and **Install ▾** (one entry per skill folder, checked where a copy is).

**From the keyboard**, with a row focused: **↑** and **↓** move through the rows, **Home** and **End** jump to the first and last, **Page Up** and **Page Down** move a screenful, and **Shift** with any of them extends the selection from the open row, like Shift-click. **Enter** opens the focused item and puts focus on its main action (with several rows picked, on the bulk bar). Type the first letters of a title to jump to it. Letters that are shortcuts for the row (O, C, F, E, W, S, A, L, M, R, D, 1–4; see the right-click menu) still run the shortcut, so hold **Shift** for the first letter when a title starts with one; while you keep typing (under a second between keys), every letter extends the title. Menus open with their first entry focused: the arrows, Home and End move, **Enter** or **Space** runs an entry, its letter runs it at once, and **Esc** or **Tab** closes the menu and goes back to where you were. The menu key or **Shift+F10** opens a row's menu under it. Press **?** anywhere outside a text field to see every shortcut.

**Ctrl+Z** (Cmd+Z on macOS) undoes the last library action, up to 20 of them: moving to or restoring from the trash, status changes and archiving (including a swipe), favourites, and moves between collections, from the list, the bulk bar, the Move dialog or a drag or the item page (its star, **⋯ → Move to …**, **Move to trash** and **Restore**), plus consolidating duplicates and marking them as not duplicates. A toast names each action with its own **Undo**. An undo leaves alone any item you have changed since, and says so. Deleting permanently still asks first and cannot be undone. Inside a text field or the editor, Ctrl+Z undoes typing there instead.

**The query bar** above the table finds things. Free text searches titles, descriptions, content and tags. The list stays on screen while you type (a spinner shows a search on its way) and follows renames and edits. Results come best match first (a title match counts more than one in the tags, description or body) and the Sort pill says **Relevance**; pick another order to override it for this search, and clearing the search goes back to the view's own order. A typo such as "reveiw" still finds "code-review", with "No exact matches — showing close matches" under the bar. Filters are tokens: type a facet and a value (`kind:skill`) or pick from the suggestions, grouped by facet, each with how many items it would show. Facets are `kind:`, `status:` (draft, testing, approved, rejected, archived), `state:` (installed, not installed, changed outside Kiln, managed by Kiln, external copy, link or junction), `in:` (a skill folder: Shared Agents, Claude, Codex-specific, Copilot-specific, personal or in a project), `is:favourite`, `is:duplicate` (items with another copy in the library, see [Duplicates](#duplicates)), `is:model-invoked` (skills a model may invoke on its own, whose descriptions load in every new session) and `is:user-only` (skills only you can invoke), `tag:`, `from:` (a source), `collection:`, `provider:` (native definitions or client-specific copies; shared `.agents/skills` copies use `in:`) and `scope:` (personal or project). Two tokens of one facet match either value; different facets must all match; `in:`, `scope:`, `provider:` and the copy states must hold for the same copy (**state: not installed** with an `in:` token means "not in that folder"). Remove a token with its × or Backspace. **Ctrl+F** focuses the bar. When nothing matches, the list names the narrowest token and **Remove it** brings back the most items.

**Filters** opens clickable choices for Type, Status, Installed, Tags and the other properties. Choose a category and a value; counts show how many items would match after adding it, within the current search text. Adding a filter this way keeps your search text. With focus in the search field while browsing Filters, **↓** selects a suggestion and **Tab** adds the selected suggestion (or the first if none is selected), even with no search text. In ordinary empty search, **↓** moves focus to the item list. Typing `kind:`, `status:` or another facet still works from the keyboard.

Under the bar, **All** clears the query and **Favourites** shows starred items. **Save this view** remembers the current filters, text, sort and grouping as a pill of its own (kept on this machine; its × deletes it). Older filter-only saved views restore filters and text without changing your sort or grouping; **Save this view** remains available until that full configuration is saved. When both an older view and a view with matching sort and grouping fit, the fully matching view gets the active highlight. **Group by** puts the list under collapsible headings by **Collection**, **Type**, **Status**, or **Last used** (Today, Yesterday, Last 7 days, Last 30 days, Earlier and Never used). Sorting applies inside each group. **Expand all** and **Collapse all** work across the headings. Each view (the library, each stage, each collection, Archive and Trash) remembers its own query, order, grouping, highlighted row and open item; a new view starts without grouping.

**Collections** are folders. The **+** beside COLLECTIONS makes a **New Folder** at once with its name selected, so you type the name straight into the sidebar: Enter or clicking away saves it, Esc keeps "New Folder". Right-click a collection for **New subfolder** (made the same way inside it), **Rename** (in place; F2 works too) and **Delete collection…**. **Drag** a collection onto another to nest it there, onto the top or bottom edge of a row to put it before or after that row (moving it to that row's parent if needed), or onto the COLLECTIONS heading to lift it to the top level. **Manage collections** shows the same tree with the same drag, rename and new-folder actions, plus arrows to reorder from the keyboard. The sidebar tree can be collapsed, and choosing a collection shows its subfolders' items too. Moving or renaming a collection takes its subfolders and every item in them along, trashed ones included. Imported collections can be renamed freely; nothing ties them to their source repository.

Collection names and nested paths have no application-level character limit. Older builds could hide items with collection paths longer than 80 characters and report a library warning; that validation error did not delete the files. Open the same library in an updated build on each affected machine to load those entries again without truncating names or changing revisions and approvals.

**Move to collection…** on an item's right-click menu (or on a selection) files items in another collection, a new one, or none. You can also **drag rows** onto a collection in the sidebar, or onto **Unfiled** (shown while you drag, even when nothing is unfiled); dragging a picked row takes the whole selection. Start the drag by moving up or down, or from the row's icon, since a sideways drag is a swipe that archives. Items outside every collection stay in the whole library and appear under **Unfiled**. Deleting a collection offers **Keep items**, which moves its items and subfolders up one level (to the parent, or out of every collection for a top-level one), or **Move items to trash**, which trashes them with their subfolders' items; restoring one brings the collection back.

Organising never creates a revision: where an item is filed is kept on the item, not in its content, so approved items stay approved and installed copies keep matching. Changing only the collection in the editor is a move too.

**Quick sort** makes **Recently added**, **Last used**, **Most used** and **Title A–Z** one click away. **Last used** follows the latest activity Kiln recorded, with never-used items last; usage sorts show the relevant date or count in each row. **Most used** includes copies, opens, tests and recorded agent use; it does not scan external session logs. When counts tie, the most recently used item comes first.

**Sort** beside Group by also offers **Recently updated**, **Most copied** (copies made from Kiln), and **Custom order**, the hand-arranged order that the up and down arrows beside Sort change (without grouping). Clicking a column heading sorts by it too, and the heading shows the direction; while a search orders by relevance, no heading is marked and **Relevance** is available as a quick sort. Each view remembers its own order. Inside a collection, its **sources** come first for date, title and custom sorts; explicit usage sorts follow actual activity across all its items. Across the whole library sources mix in with everything else.

## Model invocation and session start

Every skill a model may invoke on its own costs context in every new session: its name and description sit in the list the agent gets at startup, used or not. A skill only you can invoke (by typing `/name` in Claude Code or Copilot, `$name` in Codex) costs nothing until you call it. So when you wonder whether a skill is worth keeping, you can keep it and stop it loading.

**Invoked by** says which it is: **Model & you**, **You only**, or **Mixed** when the agents' flags differ (for example a skill imported with only Claude's flag). The switch is the same one-click control in the library column, beside each skill in Machines, in the item page's Installs section and on each skill in the Session start breakdown; hover it for which agents may invoke it and roughly how many tokens its description adds. Clicking **Model & you** or **Mixed** makes it **You only**; clicking **You only** lets the model invoke it again.

The switch lives in the skill itself, so every agent that reads the folder sees it:

- `disable-model-invocation: true` in SKILL.md's front-matter, for Claude Code, Copilot CLI and Copilot in VS Code;
- `policy: allow_implicit_invocation: false` in the skill's `agents/openai.yaml`, for Codex (Kiln adds the file when needed and removes it again if nothing else is in it).

Nothing else in the files changes: key order, comments, quoting and line endings stay as they were. The change is saved as a new revision ("Model invocation turned off"). When the current revision is approved, Kiln checks that only the flag changed and approves the new revision itself (as **Kiln**, carrying over the earlier approval's scope and evidence; the same GitHub publishing rules apply, including the separate choice for Cloud revisions), then updates the copies it installed, exactly as [Updating installed copies](#updating-installed-copies) does: copies edited outside Kiln, different copies and links are skipped and named in the message. The installed copy then equals the approved revision, so it still reads installed and matching. On a draft newer than the approval, the switch edits the draft and installed copies keep the approved revision until you approve it. Start a new agent session to pick up the change. Two limits: claude.ai uploads refuse unknown front-matter keys, so a skill with `disable-model-invocation` can't be uploaded there as it is; and a value written over several lines is left for you to edit by hand.

**Session start** in the status bar estimates, per agent, what the model gets before your first prompt: `Session start Claude ≈ 3.1k · Codex ≈ 2.4k · Copilot ≈ 1.9k`. Click it for the breakdown, with **No project** (personal files only) or one of your projects (or **Another folder…**), which adds that project's instruction files and skills:

- **Skill descriptions**: every skill the agent lists, largest first, with its folder and tokens; skills left out (you-only, turned off in Claude's `skillOverrides` or Codex's `[[skills.config]]`, or a name found twice) are under **N not loaded** with the reason. Skills in your library open with a click and carry the switch, so you can cut bloat here and watch the number drop.
- **Instruction files**: `CLAUDE.md` with the files it imports and `.claude/rules`, Claude's auto memory for the project, `AGENTS.md` for Codex (up to its 32 KiB limit), and Copilot's instruction files.
- **SessionStart hooks** with their commands. Kiln never runs them, so their output isn't counted.
- **MCP servers** by name; their tool definitions aren't counted.
- What can't be known: the system prompt (no agent publishes its size), plugin skills and Codex's built-in skills.

Numbers are estimates: characters divided by 3.5 for Claude Code and by 4 for Codex and Copilot CLI. Each agent also caps the list (Claude Code at 1% of the context window, Codex at 2%); the breakdown says how. The sources for all of this are in [SKILL_INVOCATION.md](SKILL_INVOCATION.md). The estimate is read again when the library or its installs change; only files that changed are re-read.

## Usage

**Usage** in the rail shows which skills your agents actually used on this machine and roughly what the sessions cost, read from Claude Code's and Codex's own session logs. Nothing calls an API and nothing is uploaded. Pick **7 days**, **30 days**, **90 days** or **All time**; every number on the page is for that period.

The first visit reads every log, which can take a few seconds for gigabytes of logs; the page fills in as it goes (**Reading session logs… 40%**). After that Kiln reads only what was added, so opening Usage again takes a moment. The refresh button reads whatever the agents logged since.

**Skills** has one row per skill: **Uses**, **Trend** against the period before, a bar per day for the last 30 days, **Last used**, **Days** with a use, **Projects** (the repository each session ran in; hover for the list), and **Attributed** tokens and estimated dollars. Click a column header to sort. A skill in your library opens with a click; one that isn't reads **not in library**, and when its folder is still there, **Import** brings it in as a draft through the usual import. The chips filter the rows: **Not in library**, **Not approved** (in your library, used, but not approved), and **Installed, unused**: library skills with a copy on this machine and no use in the period, oldest use first (a candidate to remove, or to turn model invocation off; see [Model invocation and session start](#model-invocation-and-session-start)).

A skill's page says **Used 12× in 30 days** under its title (or when it was last used); hover it for active days and projects, click it for Usage. It shows once Usage has read the logs.

How uses are found:

- **Claude Code** (`~/.claude/projects/`, or under `CLAUDE_CONFIG_DIR`; subagents' logs count toward their session): each time the model loads a skill with its Skill tool, and each time you type `/name` for a skill. Both are logged, with the skill's folder.
- **Codex** (`~/.codex/sessions/`, or under `CODEX_HOME`): a skill you name with `$name` is logged with its path. A skill the agent picks itself isn't logged as such, so Kiln counts the agent reading a `…/skills/<name>/SKILL.md` and marks those uses **inferred** (hover the count). A read in the same turn as a `$name` use counts once.

A use maps to a library item by the folder Kiln installed it to, then by the skill's name (its folder name, SKILL.md `name` or title). A use copied into a forked Codex session counts once.

**Spend** shows tokens and an estimated dollar figure, grouped by **Model**, **Project**, **Harness** or **Month** (months are always all time), and Kiln's own agent runs (tests, captures, distillations, chats) by kind or by item. Columns are **Input** (not from a cache), **Cache read**, **Cache write**, **Output** (reasoning included; hover for how much), **Est. $** and a bar for each row's share. **Attributed** on Skills splits each session's tokens evenly among the skills used in it, so it is an attribution, not a measurement.

Dollar figures are **estimates** at API list prices, from a small table in `packages/usage/prices.ts` (**Price table** under Spend shows it, with the date it was checked). With a subscription (Claude Pro or Max, ChatGPT Plus or Pro) you pay a flat fee, so the figure is what the same tokens would cost on the API, not money spent. Models without a price (Codex's models, for now) show tokens only, marked **+** in totals that leave them out. Edit a row, or add one for a model the logs show, and **Save prices**: overrides are kept on this machine; **Restore defaults** drops them. Kiln's own runs also appear in the session logs when the CLI saved a session.

**Privacy.** Usage data stays on this machine. Kiln keeps only counts, skill names and folders, project folders, models and days in `usage/` inside the library's machine-private folder; message text is never copied, and nothing is written to your Kiln repository or published.

## Bulk Library management

Pick several rows the way a file manager does: **Ctrl-click** toggles a row, **Shift-click** extends from the highlighted row, and **Ctrl+A** (or **Select all**) picks every row the query shows, including rows below the scroll. **Shift** with the arrows, Home, End or the Page keys picks from the keyboard. With two or more picked, a bar above the table shows how many and of which kinds, with **Move to collection…**, **Status ▾**, favourites, **Remove local copies…** and **Move to trash** (in Trash: **Restore from trash** and **Delete permanently…**). Changes to many items show their progress ("Moving 120 of 300 to Trash…", "Deleting 12 of 40…"), and one **Ctrl+Z** undoes the whole change. Esc or its × clears the selection; so does changing the query, stage, collection or section.

With Kiln Cloud connected, you can [review scope and machine assignments](#check-status-and-manage-assignments) for several skills together. To change a saved Cloud assignment, review a new selection.

Right-click a picked row for the same menu a single item has, applied to all of them. Single-key shortcuts in the menu work on the focused row, or on the selection, while the list has focus.

Narrow the list first with the query bar: for example `state:installed provider:copilot` picks the items with a Copilot-specific copy.

**Remove local copies** previews all detected skill/agent copies of the picked items across configured roots, including client-specific folders and recorded installations under previous names. The filter selects items; the review covers all their locations. Library items, approvals and history remain. Matching managed copies are deleted; other copies move to private backups; links are unlinked without following their targets. Changed or unreadable paths are skipped with an explicit result. Successful removals clear the corresponding desired installs so sync does not recreate them. Completed removal plans are repeatable without touching newly created copies. This is not a full-disk search.

## Custom agents

Agents are Library items alongside skills. In **Settings → Skill & agent locations**, use **Find skills and agents not in the library**. The existing scanner detects both kinds and imports them as drafts. Native YAML and TOML content is retained; only the matching client is offered for installation. Approved definitions use personal or project agent directories, with the same backup and drift checks as skills. General instructions, permissions, hooks, and settings remain under Config files.

Agent formats: [Claude subagents](https://code.claude.com/docs/en/sub-agents), [Copilot custom agents](https://docs.github.com/en/copilot/reference/custom-agents-configuration), and [Codex standalone agents](https://learn.chatgpt.com/docs/agent-configuration/subagents). Older Codex role files without name and description can be imported as drafts and repaired before installation.

## MCP servers

An MCP server is a library item of kind `mcp`. Its content is one client-neutral definition in JSON:

```json
{
  "name": "github",
  "description": "GitHub issues and pull requests",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" }
}
```

`transport` is `stdio` (a local `command` with `args` and `env`), `http` (streamable HTTP) or `sse`, both with a `url` and optional `headers`. `name` is the key clients list the server's tools under. Values refer to environment variables as `${NAME}`; secrets never belong in the definition, because the library is shared through Git. The content checks flag anything that looks like a literal token, key or password (for example `ghp_…`, `sk-…`, or a long value under a key such as `API_KEY` or `Authorization`), and the server can't be installed until it is a reference. The item page shows the definition as a table (how it runs, its environment and headers, with references marked); **Raw** shows the JSON and **Edit** changes it.

**Find MCP servers not in the library** (Settings → MCP servers) reads every client's MCP config on this machine: Claude Code (`~/.claude.json`, including the per-project entries it keeps there, and each project's `.mcp.json`), Codex (`config.toml` under `CODEX_HOME`, or `~/.codex`, and a project's `.codex/config.toml`), Copilot CLI (`mcp-config.json` under `COPILOT_HOME`, or `~/.copilot`, and a project's `.github/mcp.json`), VS Code (the user `mcp.json` and a project's `.vscode/mcp.json`) and Cursor (`~/.cursor/mcp.json` and a project's `.cursor/mcp.json`). Projects are the ones Kiln knows plus those `~/.claude.json` lists. The same definition found in several places is listed once with each place (click it for the paths); the same name with a different definition is listed separately. Literal secrets are replaced by `${NAME}` references before anything is imported, and fields a definition has no place for (timeouts, tool filters) are named. Ticked servers arrive as drafts in **MCP servers**; the configs are not touched. **New server by hand…** starts a draft for a server that is in no config yet.

The item's **Installs** section is a matrix: one column per client, a row for your personal configs and one per project that holds the server (**Add a project…** adds another). Each cell is one switch and opens what it would do, with the entry in the file beside the entry Kiln writes, in that client's own format:

| Client | Personal config | Project config | Entry Kiln writes |
| --- | --- | --- | --- |
| Claude Code | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when set) | `.mcp.json` | `mcpServers.<name>` with `type` |
| Codex | `$CODEX_HOME/config.toml` | `.codex/config.toml` | `[mcp_servers.<name>]`; `${KEY}` in `env` becomes `env_vars`, `Bearer ${VAR}` becomes `bearer_token_env_var` |
| Copilot CLI | `$COPILOT_HOME/mcp-config.json` | `.github/mcp.json` | `mcpServers.<name>` with `type` and `tools: ["*"]` |
| VS Code | `Code/User/mcp.json` | `.vscode/mcp.json` | `servers.<name>`; references become `${env:NAME}` |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` | `mcpServers.<name>`; references become `${env:NAME}` |

A cell is empty (install), installed (Kiln wrote it and it is unchanged), an update (Kiln's entry is behind the approved revision), found (the same server is there but Kiln did not write it; **Let Kiln manage it** records ownership without writing), different (another server with that name) or changed (Kiln wrote it and it was edited since). A different or changed entry is only overwritten with **Replace**; the old entry is kept in the receipt. A dash means the client can't run the definition: Codex has no `sse` transport, and passes environment variables through only under their own name. Installing a draft approves exactly that revision first, as for skills.

Installing changes only that server's entry. JSON files keep their comments, indentation, key order and line endings, and the entry is spliced in beside its neighbours without reformatting them; in `~/.claude.json` nothing but `mcpServers.<name>` is touched. Codex's TOML is changed by replacing only that server's table lines; a server written inline instead of as a `[mcp_servers.<name>]` table is refused rather than rewritten. Every write re-reads the file under the library lock and refuses when it changed since you looked, checks afterwards that nothing but the entry differs, keeps the file's permissions, and keeps the previous file among the file's 30 private versions (shown in [Config files](#config-files) for the files it lists). Each install, update or removal writes a machine-private receipt holding the entry before and after, so **Undo last install** puts back what the latest install replaced (or removes the entry it added) while the entry is unchanged. **Remove** deletes only that entry; an edited or foreign entry needs **Remove anyway**. Start a new client session to pick up a change.

From the CLI: `mcp scan` lists what the import would offer, `mcp import --all` (or the keys `mcp scan` returned) imports it, `mcp status <id>` returns every location's state, and `mcp install <id> --client claude|codex|copilot|vscode|cursor [--project <folder>] [--replace]`, `mcp remove <id> --client <client> [--project <folder>] [--force]` and `mcp rollback --receipt <id>` change one entry. Results are JSON.

## Config files

**Config files** manages personal and project instructions, permissions, hooks, MCP settings and shell profiles. Built-in entries cover Claude settings and CLAUDE.md, Codex config.toml / hooks.json / AGENTS.md / AGENTS.override.md, Copilot CLI settings / saved permissions / MCP / instructions, and VS Code settings. `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `COPILOT_HOME` are respected for config discovery. Enrolled project folders appear automatically; **Add project folder** discovers project settings, rules, agents and hooks. **Add another file** handles other locations, editor profiles, hook scripts and organization-specific files. Both buttons sit at the bottom of the file tree.

The left pane is a tree grouped by agent (Claude Code, Codex, GitHub Copilot, VS Code, Shared, Shell profiles, Added by you), then by scope (Personal, then each project folder), with one line per file: a purpose icon, the name, and its size and date. Files that do not exist yet fold into **N not created** under each agent; expand it and use **Create** to write a starter template, or open the file to preview the template, then choose **Create from template** or **Start empty**. The filter field matches agent, project, name, path or purpose (every word must match), and the purpose chips (Instructions, Permissions & settings, Hooks, MCP) narrow the tree further. Arrow keys move between rows. A dot marks a file with unsaved changes.

The right pane shows the file's agent, scope and purpose, its name and full path, and these actions: **N backups** (the private versions Kiln kept; each has **Compare**, which shows the differences from the current text, and **Restore**, which keeps the replaced version as a backup too and is available once unsaved edits are saved or discarded), **Show in folder**, **Open** (the default app for the file type; not offered for shell profiles), **Copy to library** for Markdown instruction files, and **Remove from list** for files you added. An instruction item's **Add to CLAUDE.md / AGENTS.md…** opens a file here with its snippet already added as an unsaved edit (see [What an analysis produces](#what-an-analysis-produces)). CLAUDE.md files also list their `@path` imports; click one to open it.

Claude Code settings files (personal `settings.json`, and a project's `.claude/settings.json` and `.claude/settings.local.json`) open with a **Permissions · Hooks · Raw** switch. **Permissions** shows `permissions.allow`, `ask` and `deny` as three columns of rule chips. Type a rule under a column and press Enter to add it; Kiln checks the `Tool` or `Tool(pattern)` format and refuses a rule that is already in any column. Click a chip (or right-click it) to move it to another column, copy it or delete it. Other permission settings such as `defaultMode` are kept and edited in Raw. **Hooks** lists each hook command as an event / matcher / command row that you can add, edit and remove. **Raw** is the JSON text. All three edit the same text: structured changes keep unknown keys, key order and the file's indentation. When the raw JSON is invalid, Permissions and Hooks are switched off until it is fixed. Raw and every other file open in the code editor: line numbers, highlighting for the file's language (JSON, TOML, YAML, Markdown, shell, PowerShell), and **Ctrl+F** / **Ctrl+H** to find and replace inside it.

Edits collect in an unsaved bar (**N changes · Discard · Save**, or Ctrl+S). Drafts survive a restart. Saves validate JSON/TOML syntax (VS Code allows JSON comments) and show any error in the bar. They also reject stale edits when a file changed on disk, preserve line endings and BOM, and keep 30 private backups. These are syntax checks, not proof that an installed client supports a setting.

Files are edited in their actual locations; config editing does not automatically publish or synchronize them through the library repository. Settings and hooks stay outside the publishable library; only Markdown instructions have **Copy to library**, which copies them in as drafts. Editing never executes hooks. Restart the relevant client/session after changing its configuration; changing settings does not guarantee an already-running agent session has reloaded it. CLI flags, trust requirements and organization policies can override files; Kiln does not calculate effective permissions.

Copilot skill installation and import are supported; built-in Kiln agent runs still use Codex or Claude. Shared skills may already be visible to Copilot, but each client's discovery paths and features differ. References: [Claude settings](https://code.claude.com/docs/en/settings), [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-basic), [Codex hooks](https://learn.chatgpt.com/docs/hooks), [Copilot CLI configuration](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference), [Copilot hooks](https://docs.github.com/en/copilot/reference/hooks-reference), [VS Code skills](https://code.visualstudio.com/docs/agent-customization/agent-skills).

## Standard repositories

Every new or migrated Kiln library uses the same [versioned layout](REPOSITORY_FORMAT.md), which documents what is portable and what remains private to a machine. App infrastructure lives in `.kiln/` and a pinned GitHub Actions workflow validates data without executing skills. Infrastructure upgrades show a file preview and refuse to overwrite locally modified infrastructure.

## Command-line interface

The CLI uses the same domain code, IDs, approval checks, deployment receipts, and mutation lock as the desktop. From a source checkout (see [DEVELOPMENT.md](DEVELOPMENT.md)):

```powershell
npm run cli -- --help
npm run cli -- collections list
npm run cli -- items list --collection "Game Design Practice"
npm run cli -- items list --collection "Game Design Practice" --query puzzles
npm run cli -- items read <id1> <id2> --full
npm run cli -- collections create --name "Game Design/Puzzles"
npm run cli -- items move <id1> <id2> --collection "Game Design/Puzzles"
npm run cli -- collections delete --name "Old ideas" --keep-items
npm run cli -- items list --kind source
npm run cli -- items list --from <source id>
npm run cli -- --library "C:\path\to\library" github status
npm run cli -- --library "C:\path\to\library" deploy installations
npm run cli -- --library "C:\path\to\library" doctor
npm run cli -- --library "C:\path\to\library" sync --dry-run
npm run cli -- --library "C:\path\to\library" sync
npm run cli -- --library "C:\path\to\library" skills sync
npm run cli -- --library "C:\path\to\library" skills invocation <id> --model off
npm run cli -- --library "C:\path\to\library" context start --project "C:\code\my-game"
npm run cli -- --library "C:\path\to\library" mcp scan
npm run cli -- --library "C:\path\to\library" mcp install <id> --client codex --project "C:\code\my-game"
npm run cli -- --library "C:\path\to\library" usage skills --days 30
npm run cli -- --library "C:\path\to\library" library export --file "C:\backups\kiln.json"
npm run cli -- repos scan https://github.com/mattpocock/skills
npm run cli -- repos import https://github.com/mattpocock/skills --select skill:skills/engineering/tdd --collection "Engineering"
```

After building, `npm link` makes both `kiln` and `workbench` available through npm's bin directory.

In a signed desktop release, use the Kiln executable followed by `--log-level=3 --kiln-cli --` and the same command arguments.
For example, run `/opt/Kiln/kiln-workbench --log-level=3 --kiln-cli -- items list` on Linux. The final `--` separates Kiln's
arguments from desktop switches. Agent chat sets this up automatically and uses Kiln's bundled runtime.

The unsigned Windows installer has the CLI too: set `ELECTRON_RUN_AS_NODE=1` and run the Kiln executable with
`resources\app.asar.unpacked\dist\cli\workbench.cjs` from its own folder, followed by the command.

### Hand the problems to an agent

`doctor` lists everything wrong with the library and with this machine's copies: pushes that failed, commits not pulled or pushed, copies edited here, links that won't work once installed, drafts of an agent's own skills, and drafts or copies with the same name. Each problem says what it is, why it happened, which items it concerns and the command that deals with it. Its level is `blocking` (it stops skills reaching your other machines), `review` (it needs a decision) or `cleanup` (clutter). `doctor` changes nothing, so you can ask an agent to run it, settle what it can and ask you about the rest.

`fix` does only the repairs `doctor` marks `automatic`: it clears pushes that can never succeed and tries the others again. It never approves, deletes or replaces anything.

`sync --dry-run` says what `sync` would do on this machine. It copies the library and Kiln's records to a temporary folder, fetches, pulls and decides on installs there, and removes the copy. Add `--force` to see what `sync --force` would replace. `doctor` works on such a copy too, so neither changes your library, not even by saving an edit made outside Kiln.

`items trash <id...>` moves 1–500 drafts to the trash, all or none, and `items untrash <id...>` brings them back. An approved item is refused. The trash belongs to this machine and isn't sent to the others.

Start with the named collection; read content only for the items you need. Collection names match exactly, including case. Lists return IDs, titles and kinds; `items list --full` returns detailed metadata. Lists include archived/rejected items and exclude trash. `--status` narrows them further. Collection summaries include empty collections with count zero; `count` is the items directly inside, `total` adds subfolders, and `unfiled` counts items outside every collection. `items list --collection "Name" --recursive` includes subfolders; `--unfiled` lists items outside every collection.

Agents organise the library with the same commands as the desktop: `collections create --name`, `collections rename --from --to` (subfolders and items move with it; a path nests it), `collections delete --name` with either `--keep-items` (items and subfolders move up one level) or `--trash-items`, and `items move <id...> --collection "Name"` or `--unfiled` for 1–500 items. Neither option is a default. None of these create revisions, so approvals and installed copies are unaffected.

`items duplicates` lists the groups of likely copies, each with its match and the copies' IDs, titles, collections, statuses and revisions. `items consolidate --input request.json` consolidates one group: `{ "keep": id, "expect": revision, "merge": [{ "id", "expect" }], "content": id?, "tags": [...]?, "collection": "..."? }`, where `content` names the copy whose text and files are kept (the kept one by default) and every `expect` must still be that item's current revision. It returns an `undo` object for `items unconsolidate --input`. `items distinct --input '{ "ids": [id, id] }'` marks items as not duplicates (`"distinct": false` takes it back).

`skills invocation <id> --model on|off [--expect <revision>]` flips the model-invocation switch as the desktop does (see [Model invocation and session start](#model-invocation-and-session-start)): it returns whether anything changed, `approval` (`carried` or `draft`) and what happened to installed copies, and waits for GitHub publication when applicable. `context start [--project <folder>]` returns the session-start estimate for each agent, with every skill, file, hook and MCP server it counted.

`repos scan <url>` returns what a [repository scan](#skills-from-github-repositories) found: the commit, licence, instruction files, and each skill and agent with its `key`, `path`, `status` (`new`, `identical` or `differs`), the library item it matches and whether it is offered (`selected`). `repos import <url>` imports what the scan offers, or the keys or paths given as `--select key,key`, into `--collection` (default `owner/repo`), and returns the source item's ID with what was imported, updated, unchanged or failed. `repos list` prints the public repository list. Dig deeper runs only from the desktop app.

`usage scan` reads new session-log entries into the usage cache; `usage report [--days 30]`, `usage skills` and `usage spend` scan first, then return the [Usage](#usage) page's data (`--days 0` for all time): skill rows with `uses`, `previous`, `lastUsed`, `activeDays`, `projects`, `signals` (`tool`, `slash`, `explicit`, `inferred`), `attributed` tokens and `importable`, the `unused` installed skills, and `spend` by model, project, harness, month and Kiln run, with `cost` as an estimate. `usage item <id>` returns one skill's counts from the cache. `usage prices` returns the price table; `--input` with `{ "set": { "<model>": { "input", "cached", "cacheWrite", "cacheWrite1h", "output" } } }` (dollars per million tokens) saves this machine's overrides.

`items list --kind <kind>` narrows a list to one kind, and `--from <id>` to the items made from one item, wherever they are filed. Reading a source returns `madeFrom`, the items made from it.

Lists return `total` and `nextOffset`; pass `--offset <nextOffset>` for another page. `--limit` defaults to 50 (maximum 500). `items read` accepts 1–100 IDs in one call. Single reads return one object; multiple IDs return `{ items: [...] }` in requested order. Add `--full` to read content and attached files. `--revision` works with one ID only. A failed batch returns an error without partial content.

Other typed operations accept `--input request.json`. Results include `schemaVersion`, `ok`, and `data`; errors use structured stderr and a nonzero exit status. Unknown, misplaced, repeated and valueless options fail before storage is opened. `--library` and `--local` can isolate storage. `KILN_LIBRARY` and `KILN_LOCAL` override defaults; `KILN_DESKTOP_DATA` isolates desktop preferences for tests.

## Features added in 0.22.0

Kiln 0.22.0 shipped ten changes behind switches in Settings. They are now part of Kiln and always on; the switches are gone, and a switch saved by 0.22.0 is ignored. Each is described in this guide where it lives.

## Updating the installed app

Kiln 0.20.0 and later check the [releases page](https://github.com/waLLxAck/kiln/releases) for new versions 15 seconds after starting and then every 30 minutes. Each check is one small request to GitHub. A check that gets no answer, say while the network comes back after sleep, is tried again after a minute and then after five; Settings → Updates shows the error only if those fail too. The installed version sits at the bottom-left of the sidebar and stays visible while navigation and collections scroll. When a new version is out, an update shortcut appears beside it and in Settings → Updates. The sidebar shortcut shows download or preparation progress, then **Restart** when ready; copies that cannot install themselves show a release-page shortcut instead.

- **Windows, the Linux AppImage and the .deb:** **Download** fetches the update in the background while you keep working. **Restart to update** then installs it and reopens Kiln. The .deb asks for your administrator password. Nothing downloads until you click, and closing Kiln doesn't install anything.
- **macOS and the Linux tar.gz:** **Get <version>** opens the release page. Replace `Kiln.app` in Applications, or unpack the new tar.gz over the old folder. macOS only lets apps signed with an Apple Developer ID replace themselves, and Kiln's macOS builds aren't signed that way yet.

Settings → Updates also has **Check now**, which says at once if GitHub can't be reached, and **Stop checking**. For versions before 0.20.0, download the latest release once to start getting update notifications.

Windows builds made from a local checkout can update themselves in the app; see [DEVELOPMENT.md](DEVELOPMENT.md#local-builds-developers).

## Panels and performance logs

Drag the divider beside the navigation sidebar to resize it. The width is saved on this machine. Focus a divider and use arrow keys (20 px), Home, or End for keyboard resizing.

**Settings → Open performance logs** opens the local `logs` folder under Electron's user-data directory (normally `%APPDATA%/kiln-workbench/logs` on Windows, `~/Library/Application Support/kiln-workbench/logs` on macOS and `~/.config/kiln-workbench/logs` on Linux). Isolated profiles use their own logs folder. Nothing is uploaded. Request arguments, skill bodies, and credentials are excluded. What the log records and how to read it after a freeze is in [DEVELOPMENT.md](DEVELOPMENT.md#performance-diagnostics).

## The problems behind the workflow

### “I know I saved something useful. Where did it go?”

Prompts get buried in chats, skills end up in hidden folders, and a video bookmark loses the reason you saved it. Kiln gives related material a collection: the source, extracted ideas, prompt drafts and skills can stay together. Search, kind and status filters, tags and favorites help retrieve it later. Collections can be renamed and reordered; bulk selection makes clearing out a stale library practical.

Existing work does not need to be recreated. Import installed skills, native agent definitions or a skills repository as drafts with their supporting files. Original source files are left in place. Imports do not automatically approve or install anything.

### “Did this prompt work here, or only in someone else’s demo?”

An idea worth trying in a game project may be irrelevant to a backend service. Pick the local project for the experiment and run the exact prompt revision there. The result, limitations and agent assessment stay associated with that revision, separate from the human decision to keep it. Managed experiments request read-only access; tasks that require changes or unavailable tools cannot be presented as proven successes. A manual handoff is available for an external session.

### “Which version did I trust?”

A skill can evolve without losing the version that was reviewed. History and diffs show what changed; approvals refer to an exact immutable snapshot. Further editing produces a new draft. Installation uses approved content, including when a newer unapproved draft exists.

Kiln creates and manages a GitHub repository with a standard library layout for authored content, attachments, revisions and approvals. Approval publishes the reviewed snapshot rather than every private draft. Git controls expose changes, synchronization and conflicts; failed publishing is visible and retryable. Repository validation checks content integrity without executing skills.

### “I changed an agent setting. How do I get back?”

Instructions, permissions, hooks, MCP settings and shell profiles are spread across client-specific files. Config files brings discovered personal files and added project files into one editor, with each file’s purpose and location, validation on save, 30 private backups, comparisons and restoration. See [Config files](#config-files).

### “Which projects still have the old copy?”

Installing a skill is only the start of maintaining it. Kiln shows copies in configured personal locations and your projects, marks copies behind the approved revision as **update available**, distinguishes managed copies from outside edits, and offers comparisons for differences. Install receipts record the revision and destination. Removal can clear an installed copy while keeping the library item and history; supported rollback operations check for intervening changes.

For another machine, open the Kiln repository there, configure its locations, review any required approvals and sync desired installs. This is local installation on each machine, not remote deployment. Skills and native agent definitions are installed only into compatible client locations, and new client sessions load the copies.

### “There was one good idea in that hour-long talk.”

Distilling a captioned YouTube video creates a collection of reusable entries with timestamped source links and the transcript attached to the source item. Ask the agent about an entry with that source context already available. Plain text, screenshots and files can also be captured for later analysis; Save only preserves the material without calling a model.

## Machines

**Machines** shows what is installed where on this machine. After guided Cloud setup, it opens the [All machines dashboard](#check-status-and-manage-assignments). Choose **Local installs** for the folder view below. To set up another computer from GitHub, clone the library there and press **Install everything marked for this machine** in Settings (see [Set up a library](#set-up-a-library)).

- **Matrix.** Rows are skills and agents with their approved revision (and a **newer draft** marker), and for a skill the model-invocation switch (see [Model invocation and session start](#model-invocation-and-session-start)); columns are this machine's locations, grouped Personal and Projects.
- **Filters.** The chips above the matrix are its legend, each with how many cells are in that state: ✓ **Installed**, ⚠ **Changed outside Kiln**, ↑ **Outdated** (an older approved revision), ◉ **Not managed** (found, but Kiln didn't install it), dashed ↓ **Marked** (in the library's personal installs but not installed here yet; shown only when there are some), ○ **Not installed**, and hatched **Can't install** (approve first, or the location isn't read by the agent's client). Click a chip to show only the items with a cell in that state; chosen chips add up (installed *or* not managed), and the row's other cells fade so the matching ones stand out. A chip with nothing in it can't be chosen. **Model can invoke**, after them, shows only the skills a model may invoke on its own (the library's `is:model-invoked`). **All** clears the chips and **Needs attention** chooses Changed outside Kiln, Outdated and Not managed. Below them, **Filter by name** narrows the rows by title (Esc clears it), **All locations / Personal / Projects** shows or hides the column groups, and **All kinds / Skills / Agents** appears when the library has both. While anything is filtered, the toolbar says how many items are shown with **Clear filters** beside it. Machines remembers the filters until you change them.
- **Cells.** Click one for its state, revision and folder: **Install…**, **Remove**, **Compare…**, **Review…** for changed or unmanaged copies, **Keep these changes** for a changed or different copy (see [The item page](#the-item-page)), **Update to** the approved revision, **Open folder**.
- **Bulk actions**, at the end of the filter row. **Update all outdated** updates Kiln's unchanged copies to the latest approval (edited, different and linked copies are skipped and named; see [Updating installed copies](#updating-installed-copies)), and **Install everything marked for this machine** installs the library's personal installs (`workbench/installs.json`). Both install approved revisions only; anything unapproved or without a matching location is reported. They act on the whole machine, not only the rows the filters show.
- **Locations on this machine** lists enrolled folders with their install receipts, **Stop managing**, **Check drift** (live checks with Compare) and **Recover interrupted installs**. **Add project…** opens the project dialog without an item: pick a project or any folder and a location (Agents, Claude or Copilot) to add its column without installing anything; projects also appear after the first **Install into project…**. Personal locations are set up in **Settings**.

The desktop leaves Git machine reporting off. The free CLI's `machines status` shows this machine. In a GitHub library, `machines report` explicitly publishes a report to the repository, `machines list` reads reports and `machines mark` records a wish for a later sync. Git reports and marks grant no Kiln Cloud permissions.

## Kiln Cloud

**Kiln Cloud is optional.** You can [run your own server](KILN_SELF_HOST.md) or, if invited, test the hosted pilot. Both work with the regular 0.34.0 download. Neither requires a Kiln subscription. Self-hosting uses your own Clerk, Convex and hosting accounts and may incur provider costs.

**The hosted pilot runs in development.** Use only synthetic, non-sensitive data. There’s no public signup or payment. You can [share one approved test skill by expiring link](#share-one-skill-with-a-link). Email-restricted guest links are disabled and remote requests are paused. See [Kiln Cloud help](KILN_CLOUD_SUPPORT.md) if you get stuck.

**Choose how to sync.** The regular download includes [guided setup](#set-up-cloud-sync). Signing in alone uploads no skills. Choose **Later** to keep using [manual sync](#publish-approve-and-sync-here). The hosted pilot requires local confirmation on each machine for installs, updates and removals.

### Why use it

| Workflow | What you need | How another machine gets a skill |
| --- | --- | --- |
| Free local library | No account | Export and restore a copy, then review it there |
| Free GitHub workflow | Git, the GitHub CLI and your repository | Run `kiln sync` to pull the library and install approved skills |
| Optional Kiln Cloud | Access to your own server or the hosted pilot, and linked machines | Share approved skills through your account library. Each machine chooses its own folders |

A published Cloud version stays available while the original machine sleeps. Cloud doesn't back up the whole library. Drafts, trials, transcripts, machine credentials and local configuration stay out of Cloud sync. Check the text and attachments you publish or share for anything sensitive.

**Using both Cloud and GitHub?** Cloud manages which linked machines follow a skill. GitHub keeps a version-controlled copy under [its own publishing rules](#sync-with-github). Your own approvals still publish in a GitHub library, even with **Local only** selected for Cloud. To send an approval received from Cloud to GitHub, [confirm that exact revision separately](KILN_CLOUD_GITHUB_HOLD.md). If versions diverge, [compare the changes](#when-versions-disagree) before choosing what to keep.

### Link two machines

The regular download has the **hosted pilot** addresses built in. For **self-hosting**, [connect to your own server](KILN_SELF_HOST.md#connect-a-desktop-to-an-existing-server) first. Kiln keeps your saved server choice when you update. Each server has separate enrollments and sharing choices.

1. **Start on Desktop.** Choose **Connect to Kiln Cloud** on the welcome screen or in the sidebar. Keep Kiln running. For the hosted pilot, sign in with your invited Google account through Clerk in your system browser if prompted. For a saved server, check the addresses, name the machine and choose **Continue in browser**. Sign in with the account your operator added.
2. **Come back to Kiln.** Kiln shows the account it connected to. Choose **Use another account** there if it’s the wrong one.
   - **Hosted pilot.** The browser returns you to Kiln automatically on the same computer and Kiln connects. You can rename the machine later in **Machines**. If the browser can’t return, choose **Use a code instead** in Kiln to start a separate request.
   - **Using a code.** Kiln 0.26.0 and self-managed servers use this step. Check the account in your browser and compare the fingerprint with the one in Kiln. If they match, enter Kiln’s eight-character code in the browser and choose **Approve**. If the code expires after ten minutes, start again.
3. **Protect the first machine.** It creates the library key and is linked immediately. If guided setup opens, you can choose **Later**. Choose **Machines → Kiln Cloud → Recovery key…** and store the file offline, away from your computers. Enrollment shares public keys, connection times and an encrypted profile. It starts no reports, publishing, preference sync or remote permissions.
4. **Add Laptop to the same account.** Repeat the first two steps on Laptop and open Kiln on Desktop. Laptop links by itself, usually within a few seconds. If you [require approval for new machines](#choose-what-each-machine-can-do), approve it on Desktop first. Desktop tells you it joined. Laptop can view Desktop but not change it until you [allow more](#choose-what-each-machine-can-do). If Desktop runs Kiln 0.31 or earlier, update it first. Otherwise it asks you to choose **Trust…** there and compare fingerprints.
5. **Try one skill.** [Set up Cloud sync](#set-up-cloud-sync) on Desktop and send a [Core batch](#send-new-skills-and-follow-updates). Then join the same library on Laptop and review the install there. For manual sync, choose **Later** on both machines. On Desktop, [publish one skill](#publish-approve-and-sync-here). On Laptop, **Join** if prompted, **Review…** the files, **Approve here**, choose a personal location and preview **Sync here…**.

A linked machine can read account skills, reports and synced settings, link another machine, publish or withdraw versions and create or revoke guest links, subject to access. [Remote requests](#requests-between-machines) need separate permission. Waiting machines count against the machine limit. See [recovery](#lost-machines-keys-and-recovery) if no linked machine is left.

### Choose what each machine can do

Open **Machines → Kiln Cloud → Access to this machine…**. Each machine keeps its own choices and never sends them anywhere, so set up Desktop on Desktop and Laptop on Laptop.

| Access | What the other machine can do here |
| --- | --- |
| **No access** | It can’t see what’s installed here. Its changes aren’t installed here. |
| **Can view** | It sees what’s installed here. Its changes aren’t installed here. New machines start with this. |
| **Can change, ask me first** | Its updates, installs and removals wait here until you accept them. |
| **Can change** | Its updates, installs and removals are applied by themselves, following [your sync settings](#set-up-cloud-sync). Public builds and the hosted pilot still ask you to confirm each one. |

- **During Cloud sync setup** Kiln shows the same choices. It selects **Can change** for machines linked before this one, unless you already chose something for them. Check this before you confirm.
- **A change that isn’t allowed** stays in your account library. Machines shows how many are held back and from which machine, with **Change access**. To take one version anyway, choose **Review…** beside it in **Skills in Kiln Cloud** and **Approve here**: that installs it, and that machine's next change is held back again.
- **No access** deletes the last report that machine could read. Until that succeeds, for example while this machine is offline, the report can still be read. Kiln keeps trying. What was already read can’t be taken back.
- **Every linked machine can read the account library**, whatever you choose here. To stop that, choose **Remove…**, which opens the account site.
- **Machines on Kiln 0.31 or earlier** show a report you closed to a machine as unreadable, and don’t have these choices.

**Require approval for new machines** is off by default and applies to all your machines. Turn it on in the same place if you want to approve each new machine. A new machine then shows a short code. On a linked machine, choose **Approve…** only if the codes match. **Don’t approve** keeps it waiting, without access. Your other linked machines follow once they hear of it. If Kiln can’t tell them yet, it says so under the switch and keeps trying. A machine that is being linked at that moment can still join, so check the list afterwards. After you recover a locked library or start a new one, approval is on until you turn it off. Turning it off lets every waiting machine join, so Kiln first shows their codes. With approval off, anyone who can sign in to your account can link a machine that reads your library. A removed machine can link again if its browser is still signed in, so sign out there too or turn approval on.

### Set up Cloud sync

Setup opens automatically once a linked machine is online with write access, including on an existing connection. Choose **Later** to defer setup. Resume in **Machines → Set up Cloud sync** without signing in again. Existing manual sharing can continue in the meantime.

1. **Join if prompted.** Match the library code, skill count and sample titles. **Join library** permanently links this local library to that account library. Joining alone approves, installs and publishes nothing.
2. **Review Core first.** Kiln preselects eligible approvals, even uninstalled skills, and recognizes previous publications. Core includes machines you add later by default. Uncheck a shared skill to skip it here and keep existing copies. Kiln remembers that exception. Unchecked local skills and drafts stay out of Cloud. For **Installed without approval**, review and approve the skill in **Library** first.
3. **Pick optional skills.** Under **Selected machines**, see which machines are assigned and choose any extras. These start unchecked unless already assigned here. For a new local skill, choose **Core** or **Selected machines**. **Add machines** lets you include other devices. Every linked machine can see the skill and change assignments.
4. **Choose folders.** Select **Continue**. Under **This machine**, choose at least one personal folder, even before installing a CLI. **Popular** lists **Claude Code**, **Codex-specific**, **Antigravity** and **OpenCode**. Use **More tools** or **Add custom location…** for others. Each selected folder gets a copy.
5. **Review permissions.** Clear any preselected options you don’t want for updates, assigned installs, removals or notifications. **Review changes** saves new folder choices locally and may scan them, even if you finish later. Kiln creates missing preset folders on first install.
6. **Check the actions and folders.** **Publish** encrypts and uploads the approved revision and bundled files. **Receive** uses the account approval for that exact revision. Both can install in the listed folders. Matching copies stay in place. **Confirm and sync** applies eligible changes, sends encrypted assignments and enables automatic [encrypted status reports](#reports-each-machine-shares) for managed skills. A skill the plan leaves out is listed under **Review first** with the step that settles it: **Review and publish…**, **Review…**, **Resolve…** for a copy in the way, or **Open in Library**. Setup checks the plan again once a review or **Resolve…** closes. **Open in Library** leaves setup for later: open it again when you're done there. What's ready can be confirmed meanwhile.

Two skills that install under one folder name can't both sync: consolidate them in Library ([Duplicates](#duplicates)) or rename one. A draft never approved doesn't count, since Kiln can't install it; an older import of the same skill is usually one of these.

Check **Cloud sync results** for skips and errors. Sync never publishes a skill with scripts, permission or invocation changes or likely private text on its own: **Needs attention** offers **Review and publish…**, which shows every file and finding before you publish it. On a machine receiving such a skill, **Review…** shows the same before you approve it there, and sync then installs it.

### Check status and manage assignments

- **Sidebar.** Click the **Kiln Cloud** status to see pending changes and offline machines. **Needs attention** comes first: use **Compare…** for conflicts, **Review…** for held changes and **Resolve…** for a copy on this machine that is edited, unmanaged, linked or missing. Each copy says which folder it is in. A link to another copy of the skill on this machine, such as Claude's folder linking to the Agents copy, isn't listed separately: resolving the copy it points to resolves both. **Resolve…** opens that copy over the panel with both versions side by side: keep it as a new draft, use the approved version instead, or remove it. For a moved or deleted copy, choose **Install again** or **Forget it**. The panel checks again when you close it. Check **Ready to sync** before choosing **Sync all machines**. With only one linked machine nothing waits for it, and machines you add later receive Core skills. Unrelated skills can still sync.
- **Library.** Filter by **All skills**, **Core**, **Selected machines** or **Local only**. Check each skill’s scope and sync status. Open its details to see machines, revisions and customizations. Look under **Only in Kiln Cloud** for skills you haven’t brought here.
- **Bulk changes.** Select skills in Library, including any under **Only in Kiln Cloud**. **Make Core** keeps existing exclusions. **Assign to machines** replaces the selected skills’ assignments. **Make local only** stops sync and queued uploads here while keeping local files and published versions. Review affected machines and skipped skills, then choose **Confirm changes**.
- **Machines → All machines.** After setup, each card shows when the machine was last seen and counts of assignments, pending changes and issues. Select a card to focus on that machine. Choose **Show all machines** to compare them again.
- **Skill matrix.** Search by name or filter by **Issues**, **Pending** or **Exceptions**. Open a skill or cell to manage assignments, review a shared version or compare a conflict. **Pending sync** means a Core batch awaits dispatch. **Pending** can mean a [report](#reports-each-machine-shares) is missing. A saved assignment alone doesn’t confirm installation.
- **Notifications.** In **Machines → Manage sync**, choose whether to receive notifications when changes are applied here. Click a notification to open **Machines**. For pending changes in the pilot, check the sidebar Cloud status.

### Send new skills and follow updates

When approving a new skill online, review the suggested **Core** scope, pick **Selected machines** or choose **Local only** to keep the revision out of Cloud. Drafts stay local.

- **New Core skills** publish immediately when eligible. In **Machines**, open **Review batch** and choose **Sync all machines** once for the group. Until then, Laptop can select a pending skill during setup. **Assign** saves that choice and the guided install waits for the batch.
- **Selected machines** assignments and updates to skills already following a shared version need no new batch. Offline machines check assignments when they reconnect. Sending a batch alone cannot confirm an install.
- **On unsigned builds and in the hosted pilot**, confirm each install, update or removal locally, even with automation enabled. On Laptop, open **Machines → Review changes** or **Manage sync**, check the actions you want under **Waiting for your review**, then **Continue → Review changes → Confirm and sync**. Check **Last results** there. Approving and sharing a version with a machine you're on already confirms installing that exact version into the folders that skill syncs to there, so it doesn't wait for this review. A folder added later still does.

Automatic changes require a trusted signed build and local permission. Kiln only updates unchanged copies it manages. Edited or deleted copies wait for review.

For one skill, open **Machines → Skills in Kiln Cloud**. The folder buttons under **On this machine** override the defaults for that skill, even if you clear every folder.

Use the row menu’s **Manage machines…** to change assignments or check **Saved assignments on other machines**. **Pending · Waiting for a report** can mean the other machine needs local confirmation or uses a folder outside reporting. **Assigned · Reported copies match** covers only the copies that machine reported. Unchecking a machine here can schedule removal of its managed copies.

### Customize or remove a shared skill

When approving edits, choose **Update Core** or **Update shared version** to publish to the same machines. If the skill has scripts, tool permissions or likely private details, approving opens its **Publish to Kiln Cloud** review instead: check every file, then **Publish**. **Not now** leaves the skill approved here and waiting, with **Review and publish…** in its **Machines and versions** panel and in Sync settings. A version you approved on this machine installs here without another review. **Customize for this machine** keeps your edit here. Kiln records the original and customized revision identifiers in the encrypted assignments. When the shared version changes, [compare the edits](#when-versions-disagree), keep your customization or use **Manage machines… → Return to Core…** or **Return to shared version…**.

In **Manage machines… → Remove…**, choose **Remove from this machine** to exclude just this machine, or **Remove from Core** to schedule removal for followers. Check the affected machines, choose **Review removal** and confirm. Kiln removes only unchanged copies it manages. Edited files need review, customizations stay and the library skill and history remain available.

### What the service can see

Your machines encrypt names, platform and Kiln version, account skill files and titles, assignments, report contents and synced values. The service keeps encrypted copies, the library key sealed for linked machines and an optional recovery copy sealed to your recovery key. Clerk handles sign-in. Kiln Cloud sees account IDs, a masked email, public keys, trust records, opaque identifiers, sizes, fingerprints of encrypted data, times, which settings changed and access status. It also sees request routing, permission types and outcomes. The two machines encrypt the private request and result details.

[Guest links](#share-one-skill-with-a-link) use a separate key. A recipient can read that shared copy without becoming a linked machine. See **What Kiln Cloud keeps** on the account site for retention and email delivery.

### Reports each machine shares

A report tells your other machines which skill folders this machine has and in what state. It moves no files and installs nothing. Reports cover only the four standard personal locations (Agents, Claude, Codex and Copilot). Check Antigravity, OpenCode and other nonstandard folders directly on the destination.

**Guided setup** replaces any manual report selection, including future sharing. Kiln automatically reports eligible copies of assigned, Cloud-managed skill IDs as they change. It omits Local only skills, unrelated folders with the same name and copies Kiln doesn’t manage. Use **Manage sync** to change the selection. **Managed skills · report pending** means the latest report hasn’t arrived yet.

**Manual reporting** is optional until you confirm guided setup.

- Choose **Share…** or **Kiln Cloud → Share this machine's skills…**. Pick personal locations (Agents, Claude, Codex, Copilot), then the skills to report. Choices follow each item through updates and renames. Two items sharing a folder name have separate checkboxes. One item in several folders has a single choice across the selected locations.
- **Also share skills added to these locations later** includes new items. Excluded items stay excluded until you select them again. If the list changes while you choose, review it again. Older choices saved by name alone pause for fresh consent. Switching libraries pauses reporting and queues removal of the old report.
- On builds eligible for remote installs, allowing installs can add approved revisions, wanted locations, ownership and local removals to the report your other linked machines can read. With future sharing on, a wanted skill can appear before installation. A refresh uses the same [reporting choices](KILN_CLOUD_INVENTORY.md). Sharing a report by itself gives no request permission.
- **Sharing … · 5 min ago** means the latest choice reached Kiln Cloud. An earlier report can remain visible while changes wait.
- **Stop sharing** removes this machine's report when Cloud can be reached, even after a restart. Published skill versions and guest links are separate.

**Both kinds of report** contain folder names, location types, copy state, file and approval fingerprints, a title when the current revision is approved, and item identifiers for a shared library. They omit skill files, full paths, project folders, settings and exclusion lists.

- **After guided setup**, [All machines](#check-status-and-manage-assignments) compares assignments with reported copies. **Synced** on another machine means the reported files match the shared version. The report includes the installed revision ID when Kiln can verify it against an approval and receipt. Check unreported folders directly on that machine.
- **Before guided setup**, **All machines** compares reports by shared library and item identity where possible. It flags matches by folder name alone. Look for **Matching**, **Outdated** (an older revision Kiln installed), **Edited** (changed since install, or a different copy), **Missing** or **Not shared**. **Differences** shows only rows that differ. Click a skill or cell to see folder names and file fingerprints. Equal fingerprints alone can’t identify a revision or prove that two skills with the same name are related.

### Publish, approve and Sync here

**Machines → Skills in Kiln Cloud** lists your account library beside this machine's library. You can still review individual skills here after guided setup. If the row shows **Manage…**, open its menu for **Publish to Kiln Cloud…** or **Review what’s in Kiln Cloud…**. Before guided setup, you can publish and install without sharing a report.

| Step | What it means | What it changes |
| --- | --- | --- |
| **Publish…** | Puts one revision approved on this machine into the account library, encrypted | The account version. Machines following it check updates separately |
| **Wanted** | Select a personal location under **On this machine**. A solid chip means selected. Check the profile and folder if locations look alike. A changed mapping needs a fresh choice | What **Sync here** offers and which folders guided sync uses for this skill |
| **Approve here** | After **Review…**, approves exactly that incoming revision in this machine's library, with the usual review rules (a reason, and passing tests or a stated waiver) | This library's approvals. It installs nothing, doesn't push to GitHub and doesn't publish back |
| **Sync here…** | Installs the current Kiln Cloud version of each skill where it is wanted on this machine, once that version is approved here | Agent folders on this machine only, after a preview |

- **Publish…** shows every file with its size, flags scripts and programs, likely secrets and personal paths, and how agents may start the skill. Acknowledge findings or choose **Save a cleaned draft** to review and approve a cleaned copy. Kiln publishes local approvals and prevents sending a received revision back. The legacy **Publish future approvals** option queues later approvals of that skill, holding ones with findings for review. Confirming guided setup turns off these legacy options for the library.
- **Sync here…** lists proposed installs and explains skips, including **Edited outside Kiln**, **Not installed by Kiln** or **Deleted outside Kiln**. **Install** works one skill at a time and reads each copy back to check it. One failure leaves the others alone. **Undo** puts a copy back while its files still match what Kiln wrote.
- Sync here never overwrites a copy you changed. To replace an edited copy, use the skill's page on that machine (**Compare…**, **Keep this version**, or install from there), where every overwrite asks first.
- A library that has never used Kiln Cloud lists your account's libraries and offers **Join**. Joining links this library to the account library without installing, approving or replacing anything.
- **Export…** saves the readable versions you select in one or more files. See [export and deletion](#subscription-export-and-deletion).
- **Publish to GitHub…** (libraries on GitHub only) is how a revision received from Kiln Cloud and approved here reaches your repository. Confirm the exact revision. Changing the model invocation flag doesn't release a held approval. Your own approvals publish as before. See [GitHub publication consent](KILN_CLOUD_GITHUB_HOLD.md).

### When versions disagree

In **Machines → Skills in Kiln Cloud**, choose **Needs a look** to find differences. If you edited an installed file outside Kiln, use **Compare… → Keep this version** on the skill page to bring that edit into your library first.

Use **Compare changes…** on a conflicting or customized skill. It opens the same window as comparing an installed copy: **This machine** on the left, **Kiln Cloud** on the right, when each was made, which is newer, and every file that differs side by side.

1. **What changed?** asks your configured agent to explain the differences in plain words and recommend a side. Ask follow-up questions in the same panel. With **What changed? can edit** on, ask for a change and review the edited version before it is saved as a draft. Kiln asks before your agent first reads versions in a session, unless you chose **Don’t show again**, and keeps this off when the title or any file may contain private paths.
2. **Keep this version** pauses incoming sync of the skill here, so Kiln stops asking about it. Resume with **Sync on this machine**. A customization stays as it is, and Kiln asks again when Kiln Cloud has a newer version. If Kiln Cloud has nothing newer than what your draft was made from, there is nothing to resolve: except for a customization, the button opens the skill in **Library** to approve. **Use this version** saves Kiln Cloud's version, with all its files, then opens its review for the current version (a version waiting beside it is saved as a draft to approve in **Library**): check the changes and choose **Approve here**. Sync installs it, turns updates back on if they were paused, and a customized machine follows the shared version again. Your version stays in **History**.
3. When both sides changed, **What this machine changed** and **What Kiln Cloud changed** show each side against the original they both started from.
4. **Combine them** keeps changes that don't overlap. For each place that does, choose **Use this machine's**, **Use Kiln Cloud's**, **Use both**, **Edit manually** or **Resolve with AI**, which asks before sending that place to your agent. Without a verified original, you choose at every place that differs, or once for the whole text when the two are too different to line up. Check **Result**, then **Save combined draft**. It combines `SKILL.md` only, so it isn't offered when other files differ: use one version, keep both, or ask **What changed?** for a version with what you want from each.
5. **Keep both as separate skills** adds Kiln Cloud's version as a skill of its own. The one you had stays as it is, as with **Keep this version**.

Everything saved here is a draft until you approve it. A skill that only needs approving says so in the Kiln Cloud panel, with **Approve…** in place of **Compare…**: Kiln Cloud's version opens its review, and one you combined opens in **Library**, where approving it can publish it.

- **Two machines publish at once.** The later publication waits beside the current version. **Compare versions…** shows both with their machine and time. **Review…** either, **Make current** for the one you want and **Set aside** the other, which stays in **History…**. Saving a merged draft leaves that account decision open.
- **Withdraw from Kiln Cloud** stops offering a version for new installs. Copies already installed stay, and the version stays stored and keeps counting toward your storage. Publishing again over a withdrawal needs **replace the withdrawal** ticked, so an old publication can't undo it by accident.
- **Going back.** **History…** keeps the current version, waiting ones and the last three earlier versions. Review an earlier one and keep it as a draft. All count toward storage. Older versions expire as newer ones take their place. Individual skill deletion from Cloud is unavailable.
- **A local draft blocks incoming sync.** Manual review also blocks **Keep as draft** and **Approve here** until you resolve the draft.
- If another machine published, you switched libraries or you signed out, review the changes again. Guided sync previews last 10 minutes. Manual publish, review and install previews last 15 minutes.

### Receiving drafts

For manual review or a guest link, choose how to save the skill locally.

- **Review…** checks an incoming version and shows changed files, scripts, invocation, likely secrets and name conflicts. **Keep as draft** saves an unapproved draft of the same skill. **Approve here** keeps it and approves that exact revision. Neither installs anything.
- For a [guest link](#share-one-skill-with-a-link), **Save as draft** creates an independent skill in **Shared with me**. It always needs local approval.

### Sync settings

**Settings → Sync settings** supports only **theme** and **distillation types**. Local paths, keyboard shortcuts, launch at login, agents, models and effort, update source, YouTube settings, credentials and permissions stay on each machine.

- In **Choose what to sync…**, opt in separately for each setting on each machine and library. Use **Turn on and send this machine's** for a new setting. If an account value exists, compare both and choose **Use this machine's everywhere** or **Use Kiln Cloud's here**.
- If this machine and another changed the same setting, neither is overwritten: the setting says **Choose**, and you pick **Keep this machine's**, **Use Kiln Cloud's** or **Keep them different** (this machine keeps its own value and stops following the account until **Sync again…**).
- **Stop syncing here** keeps the current value on this machine. **Remove from Kiln Cloud…** stops every machine syncing that setting; each keeps the value it has.

### Requests between machines

**The hosted pilot has paused remote requests.** Self-managed services can allow a report refresh. Remote installs also require both machines to verify a signed release and its update chain. There are no real signing identities pinned yet, so remote installs remain blocked. For an install today, use **Sync here** on the destination.

1. On Laptop, share a report. In **Machines → Kiln Cloud → Remote requests…**, turn on **Allow remote requests on this machine** and choose **Give a machine permission…**. Select verified Desktop and the refresh permission. Check the fingerprint and expiry. The default is seven days. This lets Desktop ask Laptop. The reverse direction needs its own permission.
2. On Desktop, choose Laptop's tile and **Request inventory refresh** while Laptop is connected. On Laptop, open **Review…**. Check who asked, then decline or confirm the refresh in the system dialog. Each request needs a separate decision. It can only refresh the selection Laptop already shares.
3. Revoke a permission to end it. Turning requests off blocks new work even offline. Unexpired permissions can resume if you turn them back on. Work already underway may finish. Offline machines get no deferred installs.

**Install requests in test fixtures.** The receiver can grant permission for chosen personal locations. A new grant replaces the previous one for that sender. On eligible builds **Preview installs…** lists each skill and destination, with reasons for skips. **Request selected** and **Request all eligible** send independent requests. The receiver must already want the skill there and have locally approved that exact current published revision before installing. If review is needed, use **Skills in Kiln Cloud** there first. Check the sender, files, scripts, invocation changes and destination, then confirm each request locally. Kiln rechecks authorization and disk state before writing to an empty target or updating its own unchanged copy.

**Sent** and **Waiting for confirmation there** mean the install is still pending. **Verified** for an install requires reading back the files against a receipt. Expand **Signed result** to check the signer and revision. Cancel waiting entries or use **Retry failed** for a fresh preview. Rollback stays local. No request can approve a revision, run an arbitrary command or agent, change settings, force an overwrite, delete a skill or install unattended.

### Share one skill with a link

In the hosted pilot, choose **Anyone with the link**. Send the expiring link privately and use a synthetic test skill. Anyone who gets the link can open the shared copy, including someone it’s forwarded to.

1. **Create.** On a linked, connected machine with publishing access, choose **Share** on a locally approved skill. Check the account, files, metadata and warnings. Remove sensitive material first. Choose an expiry (seven days by default, up to 30), select who can open it and choose **Create link and copy**. This shares a separate encrypted snapshot of one revision. It includes no later edits and grants no library access.
2. **Send privately.** The fragment after `#` contains the key. Anyone with an unrestricted link can decrypt the copy without an account. Treat the whole link like a password. Kiln Cloud keeps a verifier and sees size, expiry, status and access counts. The sender can see open and download counts.
3. **Restrict by email on a server with email delivery.** **Only this email address** adds an inbox check. Send the link yourself. Kiln Cloud processes the address when you set the restriction and when a guest requests or verifies a code. It stores keyed checks and queues the address and code encrypted for delivery. The email provider, Resend, receives the address and code and may retain delivery logs. It gets no link, key or skill. The check proves access to that inbox.
4. **Open.** A guest can preview text and download files in the browser, even without a Kiln installation. In a desktop build configured for the same site, use **Settings → Open a shared skill…** and choose **Open** even while signed out. **Save as draft** makes an independent, unapproved skill in **Shared with me**. Check scripts and instructions before using it.
5. **End access.** From any connected, linked machine, use **Settings → Export & recovery → Your share links…** to revoke a link, even after deleting the local skill. Links also stop working at expiry, when the creating machine is removed or when the account loses read access. Revocation can't recall saved copies. See [guest link details](KILN_CLOUD_SHARING.md).

### Subscription, export and deletion

**Self-managed and pilot access** depends on the operator’s access list. Neither offers checkout or requires a subscription. Export what you need before the operator removes your account from the list. Removing access has no subscription grace period.

**On a managed service with subscriptions**, the account site's **Subscription** card shows status and deadlines. Stripe handles checkout, payment details and **Manage subscription**. The server checks payment before granting access. The payment, cancellation and read-only rules below apply only to these subscriptions.

- **Payment pending or failed.** A first payment must clear. A failed renewal can retain access for up to 16 days from the last paid period, unless the subscription ends sooner. A hold or unconfirmed renewal can make Cloud read-only. Check the status and dates shown.
- **Cancellation.** Scheduled cancellation keeps access through the paid period. A confirmed end starts a 30-day read-only export window. After the deadline the hosted content is eligible for deletion. Don't wait until the last day.
- **Read-only access.** You can review, download, approve locally, use **Sync here**, export, revoke links, remove machines and delete data. New publications, reports, links, synced preference uploads, remote requests and ordinary enrollment are blocked. A locked account with no machine or outstanding place in use can add one machine for recovery during the window.
- **Export before leaving.** On a connected, linked machine choose **Machines → Skills in Kiln Cloud → Export…**. Choose a library and check **Not included**. Select retained versions separately if needed. Save each file or choose **Save all** for numbered files. Verify the counts and retry missing groups. The JSON files contain readable skill text, metadata and attachments. Keep them private. Use **Settings → Export & recovery → Restore export** once per file. In a fresh library the skills arrive as unapproved drafts, without approvals, tests, keys or machine settings. See [export and restore details](KILN_CLOUD_EXPORT.md).
- **Delete early.** On the account site choose **Delete Kiln Cloud data**, type `DELETE` and verify again. Access stops immediately. Hosted content, links, permissions, requests, reports, preferences, key records and machine history are removed in the background. The Clerk sign-in is separate. The deletion receipt expires after 90 days and backups follow the operator's expiry schedule. If you have a paid subscription, check **Manage subscription**. Charges may continue until Stripe confirms cancellation. There is no automatic refund. Stripe records and limited billing data remain.
- **Local work remains yours.** Billing and deletion leave local libraries, approvals, installs, rollback, Git, GitHub and copies guests saved intact.

### Lost machines, keys and recovery

- **Lost or stolen machine.** On the account site compare fingerprints, choose **Remove** and verify again. Cloud access stops immediately. Its profile, report and permissions are removed and its guest links stop working. Previously downloaded copies and installed skills remain. Remaining linked machines renew the library key. Make a fresh recovery key if prompted.
- **Signing out.** Signing out of the website leaves the desktop connected. Before retiring the last linked machine, save a recovery key, wait for Cloud confirmation and export the skills you need. **Kiln Cloud → Sign out on this machine…** stops access here, tries to delete local device keys and asks Cloud to remove the machine when authenticated. If removal isn't confirmed, use **Remove** on the account site. If **Retry cleanup** appears, check file permissions and retry. If Kiln couldn't save the sign-out, remove the machine on the site before restarting to prevent reconnection.
- **Protected storage.** Device keys use Keychain, Windows DPAPI or a Secret Service or KWallet keyring on Linux. On window managers such as Hyprland or Sway, Kiln uses the Secret Service (GNOME Keyring, KeePassXC) by itself. If the keys are locked, the sidebar's **Kiln Cloud** button says so. Unlock the keyring and choose **Try again** before considering **Forget…**. Forgetting local keys does not remove the machine on the account site.
- **No linked machines left.** Once the last linked machine is removed, the library locks. Add a new machine, check its fingerprint and choose **Allow recovery** on the account site. Within ten minutes, use **Choose recovery key…** in Kiln and select your saved file. Never send that file to support. Account sign-in alone can't recover the library.
- **No usable recovery key either.** Support can't decrypt the library. **Allow a new library…** on the site followed by **Start over…** in Kiln permanently discards the old account library. Local libraries and installs remain. See [recovery help](KILN_CLOUD_SUPPORT.md#lost-the-recovery-key).

### Offline

- A signed-out desktop makes no background Cloud requests. Enrollment and explicitly opening a guest link contact the configured service. Waiting for trust gives no account library access.
- Without a Cloud connection, edit, approve, install or roll back local work as usual. GitHub and agent services have their own connectivity requirements. **Offline** or **Can't connect to Kiln Cloud** means last-known reports may be stale. A cold start may show no Cloud data until reconnection.
- Kiln retries eligible queued publications after rechecking the approval and access. A changed version, access restriction or upload pause can require fresh review. Sign-out discards waiting publications. For manual reports, **Stop sharing** works offline and queues removal of the previous report. **Stop syncing here** keeps a setting local. Turning remote requests off and signing out locally also work offline.
- Reviewing a Cloud release, **Sync here**, Cloud export, remote requests and creating, opening or revoking guest links require a connection. Previously saved drafts remain local.

## Product boundaries

- The library is local. Your own approvals publish in a connected GitHub library. A local-only library has no automatic backup. Publishing a skill to Kiln Cloud is a separate choice.
- Managed agent runs support Codex and Claude Code. Copilot supports skills and agent-definition import/installation, not built-in experiment execution.
- Automated capture and experiments request read-only access. Item chat has broader file and command access. Agent interactions use the official clients and show a consent notice; normal editing, approval and installation do not invoke a model.
- Local run folders hold private inputs and transcripts. Normal export/publishing excludes reserved session data and machine-specific paths; authored text and arbitrary attachments are not automatically secret-redacted.
- External client hooks can be edited in Config files; Kiln does not execute them itself.
- MCP servers are installed into client configs, never started or tested by Kiln. Which servers are installed is recorded on this machine only (receipts), not in the library, so another machine installs them from its own item pages. Secrets stay in each machine's environment.
- Usage reads Claude Code's and Codex's session logs on this machine only; Copilot's aren't read, other machines' use isn't combined, and a Codex skill the agent chose itself is inferred from a SKILL.md read. Dollar figures are estimates from list prices, not billing.
- Kiln has no SSH command runner or unattended remote installer. The hosted pilot keeps [requests between machines](#requests-between-machines) paused. A self-managed service can allow a report refresh with a one-way grant and confirmation on the receiver. Remote installs remain blocked without verified signed releases.
- The 0.34.0 Windows installer is unsigned and the full Windows release matrix is uncertified. The macOS builds are ad-hoc signed, unnotarized and untested on a real Mac. The Linux build has been tried on one Arch Linux desktop.

See [implementation and verification](IMPLEMENTATION.md) for earlier checks of the local workflow.

The marketing site is based on these facts. Its interactive skills panel, capture, test run and approval use sample states and condensed library prompts; they do not connect to the visitor’s files, call a model or claim measured outcomes.

## Notes for older libraries and releases

- When an older library opens, legacy session-bearing revisions are archived in machine-private storage and the current item becomes a cleaned, unapproved draft. Local History can still read the original. Existing remote Git history is not rewritten; material published by an older release remains in that history.
- Cleaning an older item's machine-specific source path preserves its approval when the content and attachments are unchanged. Kiln replaces the path with a portable name and updates revision references, including approval evidence, so another machine can use the same approved snapshot. An earlier cleanup draft regains its approval only when it exactly matches the approved original after provenance cleanup. That repair runs once for each reviewed snapshot; later restores keep their normal draft state. Original paths stay in machine-private history; removing a session attachment still requires reviewing and approving the cleaned draft.
- Libraries distilled before the per-kind tabs (Insights, Techniques, Tools, Resources) are re-filed the first time they open.
- `items list` returned detailed metadata by default before 0.16.0; `--full` restores that shape.
- Updates started from an older Kiln release still follow that release's update flow; the two-step Windows update flow starts after installing 0.8.1.
- Performance fixes in 0.2: theme applies immediately and saves outside the work queue; selected-item installation checks inspect one skill; duplicate read requests are shared; unchanged item metadata and Git status are reused; copied observations do not rebuild the index. GitHub checks are explicit, and import previews distinguish pending changes from already imported skills.
