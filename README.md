# VSUEE Skill — Visayas State University E-Learning Toolkit & Agent Skill

[![CI](https://github.com/M1Vj/vsuee-skill/actions/workflows/ci.yml/badge.svg)](https://github.com/M1Vj/vsuee-skill/actions)
[![Node Version](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![AI Agent Skill](https://img.shields.io/badge/Agent_Skill-Gemini_%7C_Codex_%7C_Claude-orange.svg)](skills/vsuee/SKILL.md)

High-performance CLI toolkit and AI agent skill for the **Visayas State University E-Learning Environment (VSUEE)** running Moodle at [elearning.vsu.edu.ph](https://elearning.vsu.edu.ph).

Engineered for students, researchers, and autonomous coding agents (Gemini CLI, Codex, Claude Code, Cursor) across macOS, Linux, and Windows who need instant access to course syllabi, assignments, lecture slides, submission rubrics, calendar deadlines, and last-minute instructor updates without fighting slow web interfaces.

---

## Highlights

- ⚡ **Direct HTTP/AJAX Engine**: Sub-second queries for courses, assignments, quizzes, and forum threads without heavy browser rendering overhead.
- 🔄 **Intelligent Snapshot Diffing**: Detects newly uploaded lecture notes, unhidden exam topics, and moved deadlines with surgical change reporting (`vsuee sync`, `vsuee diff`).
- 📅 **RFC 5545 iCalendar Export**: Exports available course deadlines and quiz windows into standard `.ics` files with 24-hour `VALARM` notifications for Apple Calendar, Google Calendar, and Microsoft Outlook.
- 🚀 **Parallel Batch Downloads**: High-speed concurrent downloads with bounded worker pools, progress indicators, MIME type detection, and incremental deduplication.
- 🔐 **Encrypted Password Storage**. Encrypts the saved password in `~/.config/vsuee/session.json` using AES-256-GCM and a separate local keyfile. Supports background re-authentication on 6-hour sliding window timeouts.
- 📸 **Targeted Visual Proof**: Playwright fallback to capture crisp element screenshots (`--selector`) or full-page captures for quiz timers, submission tables, and grades.
- 🤖 **Agent-Ready Native Skill**: Includes a standardized [`SKILL.md`](skills/vsuee/SKILL.md) specification enabling AI agents to read lecture pages, inspect rubrics, verify submission statuses, and monitor updates autonomously.
- 🌐 **Cross-Platform**: Fully supported across macOS, Linux, and Windows with zero platform lock-in.

---

## Table of Contents

- [Installation](#installation)
- [Quick Start](#quick-start)
- [AI Agent Skill Setup](#ai-agent-skill-setup)
- [Command Reference](#command-reference)
  - [1. Authentication & Session Management](#1-authentication--session-management)
  - [2. Courses & Syllabus Inspection](#2-courses--syllabus-inspection)
  - [3. Deadlines, Assignments & Grades](#3-deadlines-assignments--grades)
  - [4. File & Media Downloads](#4-file--media-downloads)
  - [5. Change Detection & Monitoring](#5-change-detection--monitoring)
  - [6. Visual Inspection & Screenshots](#6-visual-inspection--screenshots)
- [Common Workflows & Runbooks](#common-workflows--runbooks)
- [Security & Privacy](#security--privacy)
- [Academic Integrity](#academic-integrity)
- [Development & Testing](#development--testing)
- [License](#license)

---

## Installation

### Prerequisites
- Node.js >= 18.0.0
- Optional browser mode and screenshots need the `playwright` package and its matching Chromium binary. HTTP-only commands need neither.

### Universal Installation (macOS, Linux, Windows)

#### Option 1: Global Link (Recommended for all platforms)
Clone the repository to any directory of your choice and link it globally:

```bash
git clone https://github.com/M1Vj/vsuee-skill.git
cd vsuee-skill
npm link
```
The `vsuee` executable will now be available globally in your PATH across any terminal or shell.

#### Option 2: Direct Symlink (macOS & Linux)
```bash
# Clone to your preferred directory (e.g. ~/.local/share/vsuee or ~/vsuee-skill)
git clone https://github.com/M1Vj/vsuee-skill.git ~/vsuee-skill
cd ~/vsuee-skill

# Link executable to your local bin directory:
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/vsuee.mjs" ~/.local/bin/vsuee

# Ensure ~/.local/bin is in your PATH (e.g. in ~/.bashrc or ~/.zshrc)
```

#### Option 3: Global npm Package Install
```bash
npm install -g .
```

### Optional browser setup

Use a Node.js version supported by the installed Playwright release. For Global Link or Direct Symlink, run these from the VSUEE checkout. For Global npm Package Install, run them from the directory where you’ll use `vsuee`:

```bash
npm install --no-save playwright
npx playwright install chromium
```

`--no-save` leaves your dependency manifest and lockfile unchanged, but installs into `node_modules`. The second command downloads Chromium without signing in to the portal. If multiple Playwright copies are installed, VSUEE checks its own module paths and known global locations before the current directory. Use the CLI from the first loadable copy that provides Chromium, not a later copy. For example, if the selected package is `/opt/homebrew/lib/node_modules/playwright`, use `node /opt/homebrew/lib/node_modules/playwright/cli.js install chromium`. VSUEE does not try another copy if browser launch fails. Install and launch as the same OS user and, if you set `PLAYWRIGHT_BROWSERS_PATH`, use the same value for both.

---

## Quick Start

### 1. Authenticate

```bash
# Standard interactive login (saves encrypted credentials for seamless auto-relogin)
vsuee login

# Or open interactive browser to log in visually:
vsuee login-browser

# Verify connection health
vsuee status
```

### 2. View Courses & Deadlines

```bash
# List enrolled courses with progress
vsuee courses

# View upcoming deadlines and timeline events
vsuee timeline
```

To export your deadlines as `.ics`, follow the [private calendar export and import steps](#2-exporting-deadlines-to-apple-or-google-calendar).

### 3. Check for New Updates

```bash
# Sync courses and check if instructors uploaded slides or changed deadlines
vsuee sync

# Or compare remote portal live against local baseline
vsuee diff --live
```

---

## AI Agent Skill Setup

`vsuee` includes a portable agent skill specification following the open agent skill standard.

### For Gemini CLI / Antigravity
```bash
mkdir -p ~/.gemini/config/plugins/vsuee/skills/vsuee
cp skills/vsuee/SKILL.md ~/.gemini/config/plugins/vsuee/skills/vsuee/SKILL.md
```

### For Codex CLI
```bash
mkdir -p ~/.codex/skills/vsuee
cp skills/vsuee/SKILL.md ~/.codex/skills/vsuee/SKILL.md
```

### For Claude Code
```bash
mkdir -p ~/.claude/skills/vsuee
cp skills/vsuee/SKILL.md ~/.claude/skills/vsuee/SKILL.md
```

Once installed, agents will automatically discover `vsuee` commands when asked questions like:
- *"Check my upcoming deadlines on VSU eLearning."*
- *"Did my professor upload any new slides today?"*
- *"Download all lecture PDFs for CSci 144."*
- *"Show me the rubric and submission status for Assignment 3."*
- *"Export my VSU exam and quiz schedule to Apple Calendar."*

---

## Command Reference

### 1. Authentication & Session Management

| Command | Description |
| :--- | :--- |
| `vsuee status` | Inspect connection health, student profile, sesskey presence, and auto-relogin status |
| `vsuee login` | Log in with student credentials (stores encrypted secret for auto-relogin) |
| `vsuee login --no-save-credentials` | Log in without persisting credentials |
| `vsuee login-browser` | Open interactive Chromium window to log in and capture session cookie |
| `vsuee session get` | Output active session state as formatted JSON |
| `vsuee session set <cookie>` | Manually apply an existing `MoodleSession` cookie |
| `vsuee session auto <on\|off>` | Toggle automatic background re-authentication on session timeout |
| `vsuee credentials set [user] [pass]` | Store encrypted credentials for background auto-relogin |
| `vsuee credentials status` | Inspect saved credential state |
| `vsuee credentials clear` | Remove stored credentials |
| `vsuee touch`, `vsuee keepalive` | Refresh the 6-hour sliding session window |
| `vsuee session clear` | Remove the locally saved session and credentials; does not sign out on the server |

### 2. Courses & Syllabus Inspection

| Command | Description |
| :--- | :--- |
| `vsuee courses` | List active enrolled courses and completion percentages |
| `vsuee courses --all` | List all enrolled courses including past, future, and hidden shells |
| `vsuee courses --filter <type>` | Filter courses: `inprogress`, `past`, `future`, `hidden`, `all` |
| `vsuee courses --search <query>` | Search courses by title or course code (e.g. `CSci 144`) |
| `vsuee course <course_id>` | View course outline, section topics, activities, quizzes, and files |
| `vsuee course <course_id> --all` | Include empty sections and hidden items |
| `vsuee read <page_id>` | Read full text content of a Moodle Page lecture module |
| `vsuee url <url_id>` | Inspect external links, embedded YouTube videos, or drive targets |
| `vsuee quiz <quiz_id>` | Inspect quiz open/close dates, time limits, attempts, and directions |
| `vsuee forum <forum_id>` | View announcements and discussion threads from a course forum |
| `vsuee export [course_id]` | Export course outline or catalog with assignment tables to Markdown |

### 3. Deadlines, Assignments & Grades

| Command | Description |
| :--- | :--- |
| `vsuee timeline` | View upcoming calendar events, quizzes, and deadlines in chronological order |
| `vsuee calendar` | View comprehensive upcoming schedule across courses |
| `vsuee calendar --export [file.ics]` | Export schedule to standard RFC 5545 `.ics` file (defaults to `~/Downloads/vsuee_calendar.ics`) |
| `vsuee assignments` | List assignments across all courses |
| `vsuee assignments --pending` | Show only pending/unsubmitted assignments |
| `vsuee assignments --course <id>` | Filter assignments to a specific course |
| `vsuee assign <assign_id>` | View assignment prompt, deadline, rubrics, and submission status |
| `vsuee assign <id> --download-rubric` | Download instructor prompt files and save parsed `rubric_criteria.md` |
| `vsuee assign <id> --download-submission` | Download student's previously submitted files |
| `vsuee submission <assign_id>` | Detailed submission status, online text, grades, teacher feedback, and rubrics |
| `vsuee submissions [course_id]` | Summary matrix of submission statuses across assignments |
| `vsuee submit <id> --file <path>` | Submit assignment file in draft mode with interactive preview |
| `vsuee submit <id> --text <str>` | Submit online text response in draft mode |
| `vsuee submit <id> --file <p> --final` | Finalize submission for grading (agrees to honor statement if required) |
| `vsuee submit <id> --file <p> --yes` | Bypass confirmation prompt (recommended for automation scripts) |
| `vsuee grades` | View gradebook overview across courses |
| `vsuee grades --course <id>` | View detailed grade report for a specific course |

### 4. File & Media Downloads

| Command | Description |
| :--- | :--- |
| `vsuee download <course_id>` | Batch download all course slides, PDFs, and files |
| `vsuee download <course_id> -c <n>` | Parallel batch download with bounded concurrency (default: 4, limits: 1–16) |
| `vsuee download <course_id> --type <ext>` | Filter by extension: `pdf`, `pptx`, `docx`, `xlsx`, `zip`, `video`, `audio` |
| `vsuee download <course_id> --section <n>` | Download files exclusively from a specific course section |
| `vsuee download <course_id> --include-assign` | Download lecture materials AND assignment prompt attachments |
| `vsuee download <course_id> --force` | Force re-download overwriting existing local files |
| `vsuee download <course_id> --dest <dir>` | Specify target destination directory (default: `~/Downloads/VSUEE`) |
| `vsuee file <mod_id\|url>` | Download an individual file, slide, or module directly |
| `vsuee file <mod_id> --dest <path>` | Download module to a specific filename or folder |
| `vsuee images <target>` | Extract embedded diagrams, infographics, and charts from page/forum/course |
| `vsuee images <course_id> --deep` | Scan child lessons for images. Pasted URLs scan only the linked page; use the course ID or `course <id>` for child lessons. |

An incomplete scan can still save images from readable lessons. For a completeness check, use the human-readable output and look for `Scan steps not completed`. `--json` reports transfer results; an empty result or zero exit code does not prove every lesson was read.

### 5. Change Detection & Monitoring

| Command | Description |
| :--- | :--- |
| `vsuee sync` | Sync course catalog, detect new lessons, modified files, and deadline changes |
| `vsuee sync --download-new` | Auto-download new, unhidden, or updated lecture materials |
| `vsuee sync --course <id>` | Sync and diff a specific course only; leave other courses’ timeline changes for a later check. If course-aware timeline data is unavailable, the snapshot is left unchanged. |
| `vsuee diff` | Inspect differences between last two local sync snapshots |
| `vsuee diff --live` | Live diff comparing remote portal against local snapshot |
| `vsuee watch` | Continuous foreground monitoring loop (default: checks every 15 mins) |
| `vsuee watch --once` | Check once; exits nonzero if the check fails |
| `vsuee watch --interval <mins>` | Configure watch interval (1 to 35,791 minutes) |
| `vsuee watch --download-new` | Auto-download new slides as soon as uploaded |
| `vsuee daemon install` | Register background macOS LaunchAgent (`edu.vsu.vsuee-watcher`) |
| `vsuee daemon status` | Check daemon running status, PID, and log file sizes |
| `vsuee daemon logs` | View recent stdout and stderr daemon logs |
| `vsuee daemon stop` | Stop daemon |
| `vsuee daemon start` | Start daemon |
| `vsuee daemon uninstall` | Unload and delete daemon LaunchAgent plist |

A malformed snapshot is reported instead of silently replaced. Keep a copy of the named file from `~/.config/vsuee/snapshots/` before moving it aside. If it was `latest.json`, the next successful `vsuee sync` establishes a new baseline. An unreadable `previous.json` blocks local diff; the next snapshot save rotates the valid latest into that historical slot.

Sync and watch serialize updates to one local snapshot directory. If an update is already running, manual sync fails without changing the snapshot; continuous watch tries again at its next interval. A normal watcher stop cancels pending HTTP requests and waits for cleanup without starting another download or save. A file commit already in progress can finish. If a process was force-stopped and left `snapshot-writer.lock`, stop the daemon, verify no sync or watch process is using that snapshot directory, and remove only the empty `snapshot-writer.lock` directory before retrying. Do not remove it merely because it is old.

### 6. Visual Inspection & Screenshots

*(Requires `playwright`)*

| Command | Description |
| :--- | :--- |
| `vsuee screenshot <target>` | Capture full-page screenshot of course, quiz, or assignment |
| `vsuee screenshot <target> --selector <css>` | Capture a focused element screenshot (e.g. `.submissionstatustable`, `.quizinfo`) |
| `vsuee screenshot course <id> --section <n>` | Capture a specific course section |
| `vsuee screenshot <target> --viewport-only` | Capture visible viewport instead of full scrollable page |
| `vsuee screenshot <target> --out <file>` | Specify output image path |
| `vsuee browser [url]` | Launch authenticated Chromium browser session |

---

## Common Workflows & Runbooks

### 1. Catching Last-Minute Instructor Uploads
Run `vsuee sync` once to establish a baseline if you have no snapshot yet.
Later, use `vsuee sync --download-new` to check and download newly detected files
in one run.

If you want to preview changes before deciding, use `vsuee diff --live`. It
contacts the portal without replacing the saved snapshot. A plain `vsuee sync`
advances the snapshot, so a second sync may no longer see the same files as new.
If you already synced or saw a warning that automatic downloads failed, use
`vsuee courses --search "CSci 144"` with your own course code. Copy the number
labeled `ID` for the matching course, then use it in
`vsuee download <course-id>`. This retries the course materials, not just the
failed file. To keep the retry separate from existing downloads, add
`--dest ~/Downloads/VSUEE-retry` and choose a folder you haven't used before.
If the change report includes the file link you need, you can use it instead.

### 2. Exporting Deadlines to Apple or Google Calendar
The macOS example exports into a new private folder inside Downloads, leaving earlier exports untouched. It opens the new file only if the export succeeds and the file contains this exporter’s exact `BEGIN:VEVENT` line. That check blocks empty exports, but it does not validate the file or confirm every deadline was exported. An empty export might mean there are no deadlines or that the exporter couldn’t read Moodle. Check the portal before assuming there are no deadlines. On other systems, export to a new file in a private folder and confirm it contains the expected events before importing it. Replacing an existing file can retain its permissions.

```bash
(
  export_dir=$(mktemp -d "$HOME/Downloads/vsuee-calendar.XXXXXX") || exit
  calendar="$export_dir/vsuee_calendar.ics"
  vsuee calendar --export "$calendar" || exit
  if ! LC_ALL=C grep -Eq "^BEGIN:VEVENT$(printf '\r')?$" "$calendar"; then
    printf '%s\n' 'Could not confirm any calendar events. Nothing was opened.' >&2
    exit 1
  fi
  open "$calendar"
)
```

Save exported `.ics` files in a private folder and import them into a private calendar.
Some event descriptions can include assignment links, submission status, or
grades. `--no-assignments` skips entries from the separate assignment list.
Moodle timeline entries can still include assignment links, and existing Moodle
event descriptions are preserved.

A [Google Calendar import is a snapshot](https://support.google.com/calendar/answer/37118),
not a live sync. Generated event end times are placeholders; use the official
timetable to check class or exam clashes.

### 3. Downloading Course Materials for Offline Study
```bash
# Download all lecture slides (PPTX and PDF) for course 1610 with 4 parallel streams
vsuee download 1610 --type pdf --dest ~/Documents/CSci144 -c 4
vsuee download 1610 --type pptx --dest ~/Documents/CSci144 -c 4
```

### 4. Background Monitoring on macOS
The Mac’s LaunchAgent runs without an open terminal while the Mac is awake and
you’re signed in to your Mac account. Keep your VSUEE session and network working.
This is not a cloud watcher and does not check while the Mac is off or signed out.
See [Apple’s LaunchAgent guide](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html).

```bash
# Check every 15 minutes, download new files, and trigger macOS desktop notifications
vsuee daemon install --interval 15 --download-new

# Check whether the agent is loaded
vsuee daemon status
```

On Windows or Linux, use `vsuee watch --interval 15` in an open terminal.
Press `Ctrl+C` to stop, or use `vsuee watch --once` for a single check.
Add `--download-new` only if you want the watcher to download detected files.

---

## Security & Privacy

1. **Local-Only Storage**: All sessions, hashes, and configuration live in `~/.config/vsuee/`. No telemetry, analytics, or third-party servers are used.
2. **Saved Password Encryption.** Version 2 encrypts the saved password with AES-256-GCM using a separate random secret in `~/.config/vsuee/machine.key`. Anyone with both files can decrypt the password. Existing saved passwords remain usable and upgrade on the next session save.
3. **File Permissions.** On POSIX systems, the key, session, and snapshot files are written with `0600` permissions. The session cookie and sesskey are stored as plaintext in the session file.
4. **Credential Masking.** Command logs, diff summaries, and JSON outputs never expose plaintext passwords. The text form of `vsuee status` redacts the sesskey. Its JSON output and `vsuee session get` can expose session secrets.

---

## Academic Integrity

- **Strict Quiz & Exam Boundary**: In adherence with the Visayas State University Student Honor Code and AI safety principles, `vsuee` **strictly disables and rejects** any automated quiz-answering, question solving, or test-taking automations. Quizzes are strictly inspectable for deadlines, open/close windows, and syllabus review only.
- **Assignment Submissions**: Legitimate student-authored assignment files and online text responses can be submitted via `vsuee submit`. To prevent accidental or premature submissions, submissions default to draft mode, require interactive confirmation (`[y/N]`), verify SHA-256 hashes, and log local receipts in `~/.config/vsuee/submissions.log`.
- **Confirmation Gate**: Grade-impacting actions always require explicit user confirmation.

---

## Development & Testing

Start with the offline unit suite. It uses mock data and does not need portal
credentials. The `npm test` and `npm run test:unit` commands run the same suite.

```bash
# Offline unit tests
npm test

# All test files; live integration stays off unless explicitly enabled
npm run test:all

# Opt in to live portal checks with an active saved session
npm run test:live
```

Use the live command only when you intend to contact the university portal.
Without `VSUEE_LIVE_TEST=1`, the integration file does not load a session or
check the portal. Setting `VSUEE_SKIP_LIVE=1` keeps it offline even if
`VSUEE_LIVE_TEST=1` is set.

---

## License

[MIT](LICENSE) © 2026 Vj Mabansag
