<p align="center"><img src="assets/kiln.svg" width="96" height="96" alt="Kiln logo: a cream kiln arch with an orange fire opening on a dark rounded square"></p>

<p align="center"><a href="https://ko-fi.com/wallxack"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support Kiln on Ko-fi" height="36"></a></p>

# Kiln

Kiln is a free, open-source desktop app and CLI for keeping, testing and installing coding-agent prompts, skills and agents for Claude Code, Codex and GitHub Copilot. Test an exact revision on your own project, approve it, and install that approved copy wherever your agents look. Keep your library on this machine or sync approvals through GitHub. Kiln runs on Windows, macOS and Linux.

**[Website](https://wallxack.github.io/kiln/)** · **Download: [Windows](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-Setup-0.33.0.exe) · [macOS](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-arm64.dmg) · [Linux](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-x86_64.AppImage)** · [All releases](https://github.com/waLLxAck/kiln/releases) · [Report an issue](https://github.com/waLLxAck/kiln/issues) · **[❤️ Sponsor](https://ko-fi.com/wallxack)**

## Screenshots

![Kiln showing the code-review skill: an install switch per folder, and the Claude copy flagged as edited outside Kiln](docs/screenshots/skill-installs.png)

One skill, a switch per install location, and every folder it's in, including a copy edited outside Kiln.

| | |
| --- | --- |
| ![A YouTube video distilled into a prompt, techniques, an insight and a tool](docs/screenshots/video-distilled.png) | ![A prompt tested read-only on a local project, with a pass verdict](docs/screenshots/experiment-result.png) |
| A video distilled into a prompt, techniques, an insight and a tool, each linked to its minute. | The prompt tested read-only on your own project, with the agent's verdict for that exact revision. |
| ![An older copy of a skill compared line by line with the approved version](docs/screenshots/drift-compare.png) | ![Agent instructions, permissions and hooks in one editor](docs/screenshots/config-files.png) |
| An older copy found in another folder, compared with the approved version. | Agent instructions, permissions and hooks in one editor, with previous versions. |

Screenshots of Kiln on Windows with a made-up library; the agent's replies in them are scripted. [All screenshots and how they're made](docs/screenshots/).

## What it does

- **One library** for prompts, skills and agent definitions, with revision history, collections, search and tags. Skills and agents in checked folders appear automatically as drafts.
- **An install switch per location** (personal folders and any project folder) for each skill, with every copy shown, including ones edited outside Kiln, and a line-by-line comparison against the approved version.
- **Capture** text, links, images and files, and **distill a YouTube video** into prompts, techniques, insights and tools, each linked to its minute.
- **Experiments**: run an exact revision read-only on your own project with Codex or Claude Code, and keep the output and the agent's pass/fail/uncertain verdict with that revision. Add your own verdict beside it, re-test after an edit, or ask the agent to improve the item from a result.
- **Approval** pins an exact revision. Your own approvals stay local by default or publish to your repository in a GitHub library. New edits become drafts.
- **Config files**: agent instructions, permissions, MCP settings, hooks and shell profiles in one editor, with syntax checks and previous versions.
- **A CLI** (`kiln`, from a source build) with JSON results, using the same library and approval rules as the desktop app.
- **`kiln sync`** pulls your library from GitHub and installs newly approved and listed skills, leaving copies edited on this machine alone unless you pass `--force`. `kiln sync --dry-run` shows what would change first.
- **`kiln doctor`** lists what is wrong with your library and this machine's copies, why, and the command for each problem, so you can hand it to an agent.
- **No API key**: agent runs use your existing, signed-in Codex or Claude Code CLI and its account usage. Editing, approval and installation do not call a model.

The [user guide](docs/GUIDE.md) covers every feature in detail, along with limits and product boundaries.

## Download

[Kiln 0.33.0](https://github.com/waLLxAck/kiln/releases/tag/v0.33.0) is a stable update for everyone through the usual [GitHub updater](docs/GUIDE.md#updating-the-installed-app). Only the hosted [Kiln Cloud pilot](#free-and-kiln-cloud) needs an invitation. See [what changed in 0.33.0](docs/releases/0.33.0.md).

| Platform | File | Status |
| --- | --- | --- |
| Windows (x64) | [`Kiln-Setup-0.33.0.exe`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-Setup-0.33.0.exe) | Supported |
| macOS, Apple silicon | [`Kiln-0.33.0-arm64.dmg`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-arm64.dmg) (or [`.zip`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-arm64.zip)) | New, untested |
| macOS, Intel | [`Kiln-0.33.0-x64.dmg`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-x64.dmg) (or [`.zip`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-x64.zip)) | New, untested |
| Linux (x64) | [`Kiln-0.33.0-x86_64.AppImage`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-x86_64.AppImage), [`kiln_0.33.0_amd64.deb`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/kiln_0.33.0_amd64.deb) or [`Kiln-0.33.0-x64.tar.gz`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/Kiln-0.33.0-x64.tar.gz) | New, tried on one Arch desktop |

Before opening a manual download, compare its SHA-256 checksum with [`SHA256SUMS.txt`](https://github.com/waLLxAck/kiln/releases/download/v0.33.0/SHA256SUMS.txt). If it differs, don’t run the file.

The macOS builds have only been started on CI runners; the Linux build has been tried on one Arch Linux desktop. Please [report what breaks](https://github.com/waLLxAck/kiln/issues), or [build from source](#build-from-source).

- **Windows.** The installer is unsigned. SmartScreen may warn you about an unknown publisher.
- **macOS.** Drag Kiln to Applications. The app is ad-hoc signed and isn’t notarized by Apple. Gatekeeper may block it.
- **Linux.** Run `chmod +x Kiln-0.33.0-x86_64.AppImage` and open the AppImage. It needs FUSE 2. Alternatively, unpack the tar.gz and run `kiln-workbench`, or install the Debian package with `sudo apt install ./kiln_0.33.0_amd64.deb`.

On first launch, choose **Start with a local library** to work without GitHub. There’s no automatic backup, so export a copy to keep elsewhere. You can connect GitHub later. To use a GitHub library, install Git and sign in with the [GitHub CLI](https://cli.github.com/) (`gh`). Agent runs need the official Codex or Claude Code CLI. Video distillation uses the [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) included with Kiln, so it needs no separate install. [Full install notes](docs/GUIDE.md#installing).

## Free, and Kiln Cloud

The desktop app, CLI, local libraries, GitHub publishing, Git-based machine reports and `kiln sync` are free. None needs a Kiln Cloud account or subscription.

**Hosted Kiln Cloud is an optional, invitation-only development pilot.** Use only synthetic, non-sensitive test data. There’s no public signup or payment. The pilot supports personal, expiring links to one approved skill. Anyone with the link can open it. Email-restricted links are disabled and remote requests are paused.

If you’re invited, choose **Connect to Kiln Cloud** on the welcome screen or in the sidebar. Keep Kiln running and sign in with Google through Clerk in your system browser if prompted. The browser returns you to Kiln on the same computer. It connects by itself and links to your other machines. No server setup or code entry is needed by default. [Link a second machine](docs/GUIDE.md#link-two-machines) the same way, or [require your approval for new machines](docs/GUIDE.md#choose-what-each-machine-can-do) first.

**New in 0.27.0.** [Guided sync](docs/GUIDE.md#set-up-cloud-sync) lets you share approved skills with all linked machines (**Core**), choose **Selected machines** or keep a skill **Local only**. Review the skills and folders before **Confirm and sync**, or choose **Later** to keep using [manual sync](docs/GUIDE.md#publish-approve-and-sync-here). Signing in alone uploads no skills.

Click the sidebar Cloud status to review pending changes. Filter **Library** by scope, review several assignments together and compare machines in **Machines**. The hosted pilot requires local confirmation for every install, update and removal. Publishing a received Cloud revision to GitHub requires [separate consent](docs/KILN_CLOUD_GITHUB_HOLD.md).

**Self-hosting** is available in the same download. Kiln keeps your saved server choice. To [run your own server](docs/KILN_SELF_HOST.md), use the MIT-licensed server, account and guest sites with your own Clerk, Convex and hosting accounts. You manage access and cover any provider costs. No Kiln subscription is required.

See [Kiln Cloud in the guide](docs/GUIDE.md#kiln-cloud) and [access, recovery and export help](docs/KILN_CLOUD_SUPPORT.md).

## Build from source

Requires Node.js 24 LTS (22.16 or newer), npm and Git.

```sh
git clone https://github.com/waLLxAck/kiln.git
cd kiln
npm ci
npm run build
npm run dev          # run the desktop app
npm run cli -- --help
```

Installers are built on their own platform with `npm run dist:win`, `npm run dist:mac` or `npm run dist:linux`. See [DEVELOPMENT.md](docs/DEVELOPMENT.md) for the workspace layout, tests, releases and diagnostics, and [ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the code fits together.

## Contributing

Issues and pull requests are welcome. [Open an issue](https://github.com/waLLxAck/kiln/issues) for bugs, questions or ideas; for a bug, include the steps, what you expected and what happened. Keep pull requests focused, run `npm run check` and `npm test` first (and `npm run test:desktop` for desktop UI changes), and describe user-facing changes in [docs/GUIDE.md](docs/GUIDE.md).

## Support

Kiln is free and built by one developer. If it saves you time, you can [support it on Ko-fi](https://ko-fi.com/wallxack). Starring the repository, reporting issues and telling people about it help too. See the [support page](https://wallxack.github.io/kiln/support/).

## License

[MIT](LICENSE). Third-party notices are in [THIRD_PARTY.md](THIRD_PARTY.md).
