#!/usr/bin/env node

import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import fs from 'node:fs/promises';
import { existsSync, statSync, readFileSync } from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MoodleClient, expandHome, ProgressIndicator } from '../lib/moodle-client.mjs';
import { BrowserRunner } from '../lib/browser-runner.mjs';
import { SyncManager } from '../lib/sync-manager.mjs';
import { readDaemonLogs } from '../lib/daemon-logs.mjs';

const execFileAsync = promisify(execFile);

function isCompletedAssignmentStatus(status) {
  // Unfinished Moodle statuses can contain "submitted" without starting with it.
  return /^(?:submitted|graded)\b/i.test((status ?? '').trim());
}

const USAGE = `
VSUEE CLI — Visayas State University E-Learning Environment Toolkit
Portal: https://elearning.vsu.edu.ph

Usage:
  vsuee <command> [options]

Session & Connectivity:
  status                     Check session health, user profile, connectivity, and auto-relogin
  login                      Log in with username and password (saves credentials for auto-relogin)
  login-browser              Open interactive browser window to log in and save session
  session <action>           Inspect (get), set, toggle auto-relogin (auto <on|off>), save-credentials, or clear
  credentials <action>       Manage saved credentials (set [user] [pass], status, clear)
  touch, keepalive           Ping dashboard to keep 6-hour sliding session window fresh

Courses & Academic Content:
  courses                    List enrolled courses and progress (--all, --hidden, --filter, --search)
  hide <id>                  Hide a course from your Moodle overview dashboard
  unhide <id>                Unhide a course to show on your Moodle overview dashboard
  course <id>                View course syllabus, sections, modules, and completion (--all)
  read, page <id>            Read full text and instructions of a Moodle Page module
  url, link <id>             Inspect external link or video target of a Moodle URL module
  quiz <id>                  Inspect quiz details, time limits, deadlines, and attempts
  forum <id>                 View announcements and discussions from a course forum
  timeline, upcoming         View upcoming deadlines, calendar events, and action items
  calendar, ical             View calendar events or export to RFC 5545 .ics (--export <file.ics>)
  assignments                List assignments across all courses (or specify --course <id>)
  assign <id>                View full assignment description, rubric, files, and status
  submission <id>            Inspect submission status, grades, rubrics, and files (--download-rubric)
  submissions [course_id]    View submission matrix across course or all courses
  submit <id>                Submit assignment file or text (--file <path>, --text <str>, --draft, --final)
  grades                     View gradebook summary or course breakdown (--course <id>)
  download <course_id>       Parallel download course materials/slides (--concurrency, --dest, --type)
  file, get-file <id|url>    Download single module, lecture slide, or file directly (--dest, --force)
  export [course_id]         Export course syllabus or catalog to Markdown (--out <file>)

Change Detection & Sync Automations:
  sync                       Sync courses, detect new lessons, modified files, or deadline changes
  diff                       Compare changes against latest snapshot or live portal (--live)
  watch, monitor             Continuous watcher loop for last-minute instructor updates
  daemon <cmd>               Manage background monitoring daemon (install, status, logs, stop, start, uninstall)

Visual Inspection & Media Tools:
  screenshot <target>        Capture full-page or element screenshot (--selector, --out, --viewport-only)
  images <target>            Extract and download embedded content images/diagrams (--dest, --deep, -c)
  browser [url]              Launch browser session with saved session cookie

Target Shortcuts (for screenshot, images, file):
  course <id> | assign <id> | quiz <id> | page <id> | forum <id> | discuss <id> | <url>

Options:
  --all, -a                  Include all courses (including courses hidden in dashboard view)
  --include-hidden           Alias for --all to show hidden courses
  --hidden                   Show only courses hidden from dashboard view
  --filter <status>          Filter courses: inprogress, past, future, hidden, favourites, all
  --search <term>            Search courses by code or title
  --export, -e <file>        Export calendar schedule to .ics file (for Apple/Google Calendar)
  --period <period>          Calendar period: recentupcoming (default), monthnow, weeknext, custom
                             Explicit periods omit fallback rows whose range cannot be verified.
  --events <type>            Calendar events scope: all (default), courses, user
  --concurrency, -c <num>    Bounded parallel download streams (default: 4, max: 16)
  --download-rubric          Download attached rubric and guideline files for an assignment
  --download-submission      Download student's own submitted files for an assignment
  --file, -f <path>          File path to upload for assignment submission
  --text, -t <string>        Online text content for assignment submission
  --final                    Finalize assignment submission for grading (default is draft)
  --draft                    Keep assignment submission in draft mode
  --yes, -y, --confirm       Bypass interactive confirmation prompt when submitting
  --download-new             Auto-download newly detected files during sync or watch
  --dest <dir>               Target download directory or file path (default: ~/Downloads/VSUEE)
  --type <ext>               Filter downloads by file type (e.g. pdf, pptx, docx, xlsx, zip, video)
  --section <num>            Filter downloads, screenshots, or images to a specific course section
  --include-assign           Include assignment prompt and rubric attachments in downloads
  --mod, --module <id>       Specify module ID for download
  --selector <css>           CSS selector to capture screenshot of specific element
  --viewport-only            Capture only visible viewport instead of full scrollable page
  --width <px>, --height <px> Custom viewport dimensions for screenshot
  --timeout <ms>             Navigation and element search timeout in ms
  --deep                     Scan child lessons for a course ID or course selector; pasted URLs scan one page
  --include-theme            Include theme icons/logos (excluded by default)
  --out <file>               Custom output file path (screenshot, markdown export, or ics)
  --interval <mins>          Watch interval in minutes (default: 15)
  --notify                   Send desktop notifications on updates (macOS)
  --no-notify                Disable desktop notifications
  --live                     Live diff against remote portal without overwriting snapshot
  --force                    Force re-download or force snapshot save
  --pending                  Show only pending/unsubmitted assignments
  --course <id>              Filter or target by course ID
  --assign <id>              Target assignment by ID
  --quiz <id>                Target quiz by ID
  --page <id>                Target page by ID
  --forum <id>               Target forum by ID
  --discuss <id>             Target forum discussion by ID
  --json                     Output raw JSON instead of formatted text
  --quiet, -q                Minimal output (ideal for cron/scripts)
  --user <username>          Specify username/student ID
  --pass <password>          Specify password directly
  --show-password            Echo characters in plain text while typing password
  --no-save-credentials      Do not store encrypted credentials during login
  --help, -h                 Show this help message
`;

async function promptText(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function promptPassword(query, showPlain = false) {
  if (showPlain) {
    return promptText(query);
  }

  let muted = false;
  const mutableStdout = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) {
        process.stdout.write(chunk, encoding);
      }
      callback();
    },
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: mutableStdout,
    terminal: true,
  });

  return new Promise((resolve) => {
    rl.question(query, (password) => {
      process.stdout.write('\n');
      rl.close();
      resolve(password.trim());
    });
    muted = true;
  });
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function reportAutoDownloadFailures(summary) {
  const failures = summary?.files.filter(file => Object.hasOwn(file, 'error')) ?? [];
  const blockedFolders = failures.filter(file => file.errorCode === 'FOLDER_OUTPUT_NAME_COLLISION');
  if (blockedFolders.length > 0) {
    const label = blockedFolders.length === 1 ? 'folder' : 'folders';
    console.error(`${blockedFolders.length} course ${label} could not be downloaded completely because files have the same name. Open each affected folder in Moodle and save the conflicting files under different names.`);
  }
  const failed = failures.length - blockedFolders.length;
  if (failed > 0) {
    const files = failed === 1 ? 'file' : 'files';
    console.error(`${failed} course ${files} did not download. To try again, run vsuee download <course-id>.`);
  }
}

function printModuleDownload(result, target) {
  // Numeric assignment results carry a type tag. Explicit selectors return the
  // assignment summary directly, which also includes attachment errors and skips.
  const isExplicitAssignment =
    result.type === undefined && Array.isArray(result.errors) && Number.isInteger(result.skippedCount);
  const isAssignment =
    (/^\d+$/.test(target.trim()) && result.type === 'assign') || isExplicitAssignment;
  if (isAssignment && Array.isArray(result.files)) {
    if (isExplicitAssignment && result.files.length === 0) {
      console.log(`\nNo matching attachments: ${result.title || target}`);
      console.log('Downloaded:   0 file(s)');
      console.log('');
      return;
    }
    const available = result.files.filter(file => !Object.hasOwn(file, 'error'));
    const failed = result.files.length - available.length;
    const existing = available.filter(file => file.skipped).length;
    const status = failed
      ? (available.length ? 'Download incomplete' : 'Download failed')
      : 'Download completed';
    console.log(`\n${status}: ${result.title || target}`);
    if (available.length) {
      console.log(`Saved to:     ${result.destination}`);
      console.log(`Downloaded:   ${available.length - existing} file(s)`);
      if (existing) console.log(`Existing:     ${existing} file(s)`);
      for (const file of available) {
        console.log(`  - ${file.name} (${file.path})${file.skipped ? ' [existing]' : ''}`);
      }
    }
    if (failed) console.log(`Failed:       ${failed} attachment(s)`);
    console.log('');
    return;
  }
  console.log(`\nDownload completed: ${result.name || result.title || target}`);
  console.log(`Saved to:     ${result.savedPath || result.destination}`);
  if (result.size) console.log(`Size:         ${(result.size / 1024).toFixed(1)} KB`);
  if (result.isFolder === true && result.fileCount === 0) console.log('Downloaded:   0 files (empty folder)');
  if (result.skipped) console.log(`Status:       Skipped (identical file exists, use --force to overwrite)`);
  if (result.files && result.files.length > 0) {
    console.log(`Downloaded:   ${result.downloadCount} file(s)`);
    for (const f of result.files) {
      console.log(`  - ${f.name} (${f.path})`);
    }
  }
  console.log('');
}

function printAssignmentFileDownload(result, assignId, kind) {
  const isRubric = kind === 'Rubric';
  const files = isRubric ? result.downloadedFiles : result.files;
  const available = files.filter((file) => !Object.hasOwn(file, 'error'));
  const failed = files.length - available.length;
  const existing = available.filter((file) => file.skipped).length;
  const criteria = isRubric ? result.rubricMarkdownPath : null;
  const hasOutput = available.length > 0 || Boolean(criteria);

  if (!failed && !hasOutput) {
    const missing = isRubric ? 'rubric attachments or grading criteria' : 'student submitted files';
    console.log(`\n[i] No ${missing} found for assignment ${assignId}.\n`);
    return;
  }

  const downloaded = available.length - existing;
  const cachedOnly = existing > 0 && downloaded === 0 && !criteria;
  const completed = isRubric
    ? (cachedOnly ? '[✔] Rubric files available' : '[✔] Rubric download complete')
    : cachedOnly ? `[✔] Submitted Files Available: ${existing} file(s)` :
      `[✔] Submitted Files Downloaded: ${downloaded} file(s)`;
  const status = failed ? `${kind} download ${hasOutput ? 'incomplete' : 'failed'}` : completed;
  console.log('\n======================================================');
  console.log(` ${status}`);
  if (hasOutput) {
    console.log(` Saved to:  ${result.destination}`);
    if (isRubric) console.log(` Files:     ${available.length} file(s)`);
    if (existing) console.log(` Existing:  ${existing} file(s)`);
    for (const file of available) {
      console.log(`  - ${file.name} (${file.savedPath || file.path})${file.skipped ? ' [existing]' : ''}`);
    }
    if (criteria) console.log(`  - Rubric Criteria Document: ${criteria}`);
  }
  if (failed) console.log(` Failed files: ${failed}`);
  console.log('======================================================\n');
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h') || (args.length > 0 && args[0] === 'help')) {
    console.log(USAGE);
    process.exit(0);
  }

  const FLAGS_WITH_VALUE = new Set([
    '--filter', '-f',
    '--search', '-s',
    '--export', '-e',
    '--concurrency', '-c',
    '--period',
    '--events',
    '--dest',
    '--type',
    '--mod', '--module',
    '--file',
    '--text', '-t',
    '--selector', '--element',
    '--section',
    '--width',
    '--height',
    '--timeout',
    '--selector-timeout',
    '--out', '-o',
    '--interval',
    '--course',
    '--assign',
    '--quiz',
    '--page',
    '--forum',
    '--discuss',
    '--limit',
    '--id',
    '--user',
    '--pass',
  ]);

  const positionalArgs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      if (a.includes('=')) {
        continue;
      }
      if (FLAGS_WITH_VALUE.has(a)) {
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          i++;
        }
      }
      continue;
    }
    positionalArgs.push(a);
  }

  const command = positionalArgs[0] || 'status';
  const otherSessionAction = args[0] === 'session' &&
    ['get', 'set', 'auto', 'save-credentials'].includes(args[1]);
  const rawSessionIndex = args.indexOf('session');
  const rawClearAfterSession = rawSessionIndex >= 0 && args.indexOf('clear', rawSessionIndex + 1) >= 0;
  const sessionClearIntent = (command === 'session' &&
    (args[1] === 'clear' || (rawClearAfterSession && !otherSessionAction))) ||
    ((positionalArgs.length === 0 || command === 'clear') && rawClearAfterSession);
  // Unlike read-only dispatch, a local deletion must not ignore unknown options or operands.
  const sessionClearArgs = sessionClearIntent ? args.filter(arg => arg !== '--json') : [];
  const clearSession = sessionClearArgs.length === 2 &&
    sessionClearArgs[0] === 'session' && sessionClearArgs[1] === 'clear';

  const isJson = args.includes('--json');
  const watchStop = ['sync', 'watch', 'monitor'].includes(command) ? new AbortController() : null;
  const client = new MoodleClient({ signal: watchStop?.signal });

  const getArg = (flag, alias = null) => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === flag || (alias && a === alias)) {
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          return args[i + 1];
        }
      }
      if (a.startsWith(`${flag}=`)) {
        return a.slice(flag.length + 1);
      }
      if (alias && a.startsWith(`${alias}=`)) {
        return a.slice(alias.length + 1);
      }
    }
    return null;
  };

  const getPositionalArg = (index = 1) => {
    return positionalArgs[index] || null;
  };

  try {
    if (sessionClearIntent && !clearSession) throw new Error('Usage: vsuee session clear [--json]');
    let exportCourseId = null;
    if (command === 'export') {
      const selectors = [];
      let sawCommand = false;
      const outputFlags = new Set(['--out', '--dest', '--file', '-o']);
      const toggles = new Set(['--all', '-a', '--include-hidden', '--json']);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (toggles.has(arg)) continue;
        const flag = arg.split('=', 1)[0];
        if (outputFlags.has(flag) || flag === '--course') {
          const value = arg.includes('=') ? arg.slice(flag.length + 1) : args[++i];
          if (flag === '--course') selectors.push(value);
          else if (!value || value.startsWith('-')) throw new Error('Specify an export file after the output option.');
          continue;
        }
        if (arg === 'export' && !sawCommand) {
          sawCommand = true;
          continue;
        }
        // A raw malformed positional value must never disappear into an
        // unfiltered catalog via the shared command-line fallback.
        selectors.push(arg);
      }
      if (selectors.length > 1) throw new Error('Specify one course ID, using --course or a positional argument.');
      if (selectors.length) {
        const value = selectors[0];
        if (!/^\d+$/.test(value ?? '') || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
          throw new Error('Course ID must be a positive integer.');
        }
        exportCourseId = String(Number(value));
      }
    }

    // Local clearing and offline snapshot comparisons do not need session state.
    const liveDiff = command === 'diff' && args.includes('--live');
    if (!clearSession && (command !== 'diff' || liveDiff)) {
      try {
        await client.init();
      } catch (err) {
        throw new Error('Could not initialize the VSUEE config directory. Check that ~/.config/vsuee is a writable directory.', { cause: err });
      }
    }
    switch (command) {
      case 'status': {
        const status = await client.checkStatus();
        if (isJson) {
          console.log(JSON.stringify({
            ...status,
            autoRelogin: client.canAutoRelogin(),
          }, null, 2));
        } else {
          console.log('\n--- VSUEE Session Status ---');
          if (status.authenticated) {
            console.log(` Status:       CONNECTED & AUTHENTICATED`);
            console.log(` User:         ${status.user?.fullname || 'Student'} (ID: ${status.user?.id || 'N/A'})`);
            console.log(` Sesskey:      ${status.sesskey ? 'present (redacted)' : 'N/A'}`);
            console.log(` Server:       ${status.serverUrl}`);
            const autoReloginStr = client.canAutoRelogin()
              ? 'ENABLED (Background re-auth on session timeout)'
              : 'DISABLED';
            console.log(` Auto-Relogin: ${autoReloginStr}`);
            if (status.autoRelogged) {
              console.log(` Notice:       Session was automatically restored via saved credentials.`);
            }
          } else {
            console.log(` Status:       NOT AUTHENTICATED`);
            console.log(` Reason:       ${status.reason}`);
            const autoReloginStr = client.canAutoRelogin()
              ? 'ENABLED (Background re-auth on session timeout)'
              : 'DISABLED';
            console.log(` Auto-Relogin: ${autoReloginStr}`);
            console.log(` Next step:    Run \`vsuee login\` or \`vsuee login-browser\` to authenticate.`);
          }
          console.log('----------------------------\n');
        }
        break;
      }

      case 'login': {
        let username = getArg('--user') || process.env.VSUEE_USERNAME;
        let password = getArg('--pass') || process.env.VSUEE_PASSWORD;
        const showPlain = args.includes('--show-password');
        const saveCreds = !args.includes('--no-save-credentials');

        if (!username) {
          username = await promptText('VSU eLearning Username/Student ID: ');
        }
        if (!password) {
          password = await promptPassword('VSU eLearning Password (silent input): ', showPlain);
        }

        if (!username || !password) {
          console.error('Error: Username and password are required.');
          process.exit(1);
        }

        console.log(`Authenticating as "${username}" with https://elearning.vsu.edu.ph ...`);
        const res = await client.login(username, password, { saveCredentials: saveCreds });
        console.log(`\nLogin successful! Welcome, ${res.user?.fullname || username}.`);
        console.log(`Session saved securely to ~/.config/vsuee/session.json`);
        if (saveCreds) {
          console.log('Credentials encrypted and stored for background auto-relogin.\n');
        } else {
          console.log('Credentials not saved for auto-relogin (--no-save-credentials).\n');
        }
        break;
      }

      case 'login-browser': {
        console.log('Launching browser window for interactive login...');
        const runner = new BrowserRunner();
        const cookie = await runner.interactiveLogin();
        client.sessionCookie = cookie;
        await client.saveSession();
        const status = await client.checkStatus();
        console.log(`\nBrowser login succeeded! Logged in as: ${status.user?.fullname || 'Student'}\n`);
        break;
      }

      case 'session': {
        const sub = clearSession ? 'clear' : args[1] || 'get';
        if (sub === 'get') {
          console.log(JSON.stringify({
            sessionCookie: client.sessionCookie,
            sesskey: client.sesskey,
            user: client.user,
            autoRelogin: client.autoRelogin,
            hasSavedCredentials: Boolean(client.auth?.username && client.auth?.secret),
            savedUsername: client.auth?.username || null,
          }, null, 2));
        } else if (sub === 'set') {
          const cookieVal = args[2];
          if (!cookieVal) {
            console.error('Usage: vsuee session set <MoodleSessionCookieValue>');
            process.exit(1);
          }
          client.sessionCookie = cookieVal;
          await client.saveSession();
          const status = await client.checkStatus();
          console.log(`Session cookie saved. Verified status: ${status.authenticated ? 'Active (' + status.user?.fullname + ')' : 'Invalid / Expired'}`);
        } else if (sub === 'auto') {
          const state = (args[2] || '').toLowerCase();
          if (state !== 'on' && state !== 'off') {
            console.error('Usage: vsuee session auto <on|off>');
            process.exit(1);
          }
          client.autoRelogin = state === 'on';
          await client.saveSession();
          console.log(`Auto-relogin is now ${client.autoRelogin ? 'ENABLED' : 'DISABLED'}.`);
        } else if (sub === 'save-credentials') {
          const userFlag = getArg('--user');
          const passFlag = getArg('--pass');
          const positionalCreds = positionalArgs.slice(2);
          let posIdx = 0;
          let username = userFlag || positionalCreds[posIdx++] || process.env.VSUEE_USERNAME;
          let password = passFlag || positionalCreds[posIdx++] || process.env.VSUEE_PASSWORD;
          if (!username) {
            username = await promptText('VSU eLearning Username/Student ID: ');
          }
          if (!password) {
            password = await promptPassword('VSU eLearning Password (silent input): ');
          }
          if (!username || !password) {
            console.error('Error: Username and password are required.');
            process.exit(1);
          }
          await client.saveCredentials(username, password);
          console.log(`Encrypted credentials saved for user "${username}". Auto-relogin is ENABLED.`);
        } else if (sub === 'clear') {
          await client.clearSession();
          console.log('Cleared saved VSUEE session.');
        } else {
          console.error('Unknown session action. Use: get, set <cookie>, auto <on|off>, save-credentials [username] [password], clear');
          process.exit(1);
        }
        break;
      }

      case 'credentials': {
        // Normalize the global JSON flag only for the read-only status command.
        const statusArgs = args.filter(arg => arg !== '--json');
        const statusOnly = statusArgs[0] === 'credentials' &&
          (statusArgs.length === 1 || (statusArgs.length === 2 && statusArgs[1] === 'status'));
        const sub = statusOnly ? 'status' : args[1] || 'status';
        if (sub === 'set' || sub === 'save') {
          const userFlag = getArg('--user');
          const passFlag = getArg('--pass');
          const positionalCreds = positionalArgs.slice(2);
          let posIdx = 0;
          let username = userFlag || positionalCreds[posIdx++] || process.env.VSUEE_USERNAME;
          let password = passFlag || positionalCreds[posIdx++] || process.env.VSUEE_PASSWORD;
          if (!username) {
            username = await promptText('VSU eLearning Username/Student ID: ');
          }
          if (!password) {
            password = await promptPassword('VSU eLearning Password (silent input): ');
          }
          if (!username || !password) {
            console.error('Error: Username and password are required.');
            process.exit(1);
          }
          await client.saveCredentials(username, password);
          console.log(`Encrypted credentials saved for user "${username}". Auto-relogin is ENABLED.`);
        } else if (sub === 'status') {
          const hasCreds = Boolean(client.auth?.username && client.auth?.secret);
          if (isJson) {
            console.log(JSON.stringify({
              hasSavedCredentials: hasCreds,
              autoRelogin: Boolean(client.autoRelogin),
            }, null, 2));
          } else {
            console.log(`Saved credentials: ${hasCreds ? `Present for "${client.auth.username}"` : 'None'}`);
            console.log(`Auto-relogin:      ${client.autoRelogin ? 'ENABLED' : 'DISABLED'}`);
          }
        } else if (sub === 'clear' || sub === 'remove') {
          client.auth = null;
          client.autoRelogin = false;
          await client.saveSession();
          console.log('Saved credentials removed.');
        } else {
          console.error('Usage: vsuee credentials set [username] [password] | status | clear');
          process.exit(1);
        }
        break;
      }

      case 'touch':
      case 'keepalive': {
        try {
          const result = await client.touch();
          if (isJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(`\nSession refreshed at ${result.sessionRefreshedAt}. Logged in as ${result.user?.fullname || 'Student'}.\n`);
          }
        } catch (err) {
          if (isJson) {
            console.log(JSON.stringify({ success: false, error: err.message }, null, 2));
          } else {
            console.error(`\nFailed to refresh session: ${err.message}\n`);
          }
          process.exit(1);
        }
        break;
      }

      case 'courses': {
        const all = args.includes('--all') || args.includes('-a') || args.includes('--include-hidden');
        let filter = getArg('--filter') || getArg('-f');
        if (!filter) {
          if (args.includes('--hidden')) filter = 'hidden';
          else if (args.includes('--inprogress') || args.includes('--in-progress')) filter = 'inprogress';
          else if (args.includes('--past')) filter = 'past';
          else if (args.includes('--future')) filter = 'future';
          else if (args.includes('--starred') || args.includes('--favorites') || args.includes('--favourites')) filter = 'favourites';
        }
        const search = getArg('--search') || getArg('-s');
        const courses = await client.getCourses({ all, filter, search });

        if (isJson) {
          console.log(JSON.stringify(courses, null, 2));
        } else {
          const filterLabel = filter ? ` [filter: ${filter}]` : (all ? ' [all including hidden]' : '');
          console.log(`\n--- Enrolled Courses (${courses.length})${filterLabel} ---`);
          if (courses.length === 0) {
            console.log('No courses found matching criteria.');
          }
          for (const c of courses) {
            const prog = c.hasprogress && c.progress !== null ? ` [${Math.round(c.progress)}% completed]` : '';
            const hiddenBadge = c.hidden ? ' [HIDDEN]' : '';
            const favBadge = c.isFavourite ? ' [STARRED]' : '';
            console.log(`• [ID: ${c.id}] ${c.fullname}${prog}${hiddenBadge}${favBadge}`);
            console.log(`  URL: ${c.viewurl}`);
          }
          console.log('------------------------------------');
          if (!all && !filter) {
            console.log('💡 Tip: Courses hidden in Moodle are excluded by default. Use `vsuee courses --hidden` to view them, or `vsuee courses --all` for all courses.\n');
          } else {
            console.log('');
          }
        }
        break;
      }

      case 'hide':
      case 'hide-course': {
        const courseId = getArg('--course') || getPositionalArg(1);
        if (!courseId) {
          console.error('Error: Please specify course ID to hide. Example: vsuee hide 1610');
          process.exit(1);
        }
        try {
          await client.setCourseHidden(courseId, true);
          console.log(`\nCourse ${courseId} is now hidden from your Moodle overview dashboard.`);
          console.log(`Run \`vsuee courses --hidden\` to view hidden courses, or \`vsuee unhide ${courseId}\` to restore.\n`);
        } catch (err) {
          console.error(`\nFailed to hide course: ${err.message}\n`);
          process.exit(1);
        }
        break;
      }

      case 'unhide':
      case 'unhide-course': {
        const courseId = getArg('--course') || getPositionalArg(1);
        if (!courseId) {
          console.error('Error: Please specify course ID to unhide. Example: vsuee unhide 1610');
          process.exit(1);
        }
        try {
          await client.setCourseHidden(courseId, false);
          console.log(`\nCourse ${courseId} is now unhidden and visible on your Moodle overview dashboard.\n`);
        } catch (err) {
          console.error(`\nFailed to unhide course: ${err.message}\n`);
          process.exit(1);
        }
        break;
      }

      case 'course': {
        const courseId = getArg('--course') || getPositionalArg(1);
        if (!courseId) {
          console.error('Error: Please specify course ID. Example: vsuee course 1234');
          process.exit(1);
        }
        const showAll = args.includes('--all') || args.includes('-a');
        const data = await client.getCourseContents(courseId);
        if (isJson) {
          console.log(JSON.stringify(data, null, 2));
        } else {
          console.log(`\n======================================================`);
          console.log(` Course: ${data.title} (ID: ${data.id})`);
          console.log(` URL:    ${data.url}`);
          console.log(`======================================================\n`);

          for (const sec of data.sections) {
            if (!showAll && sec.activities.length === 0 && sec.number !== 0) continue;
            const hiddenSec = sec.hidden ? ' [HIDDEN FROM STUDENTS]' : '';
            console.log(`\n[Section ${sec.number}: ${sec.name}]${hiddenSec}`);
            if (sec.summary) {
              console.log(`  Summary: ${sec.summary}`);
            }
            if (sec.activities.length === 0) {
              console.log('  (No activities)');
            }
            for (const act of sec.activities) {
              const check = act.completed ? ' [✓]' : ' [ ]';
              const type = `[${act.type.toUpperCase()}]`.padEnd(11);
              const hiddenAct = act.hidden ? ' [HIDDEN]' : '';
              const fileType = act.fileType ? ` (${act.fileType.toUpperCase()})` : '';
              console.log(`  ${check} ${type} ${act.name}${fileType}${hiddenAct} (Mod ID: ${act.id})`);
              if (act.availability) console.log(`      Restriction: ${act.availability}`);
              if (act.description) console.log(`      Note: ${act.description}`);
              if (act.link) console.log(`      Link: ${act.link}`);
            }
          }
          console.log('\n');
        }
        break;
      }

      case 'read':
      case 'page': {
        const pageId = getArg('--id') || getPositionalArg(1);
        if (!pageId) {
          console.error('Error: Please specify page or module ID. Example: vsuee read 107176');
          process.exit(1);
        }
        const page = await client.getPageContent(pageId);
        if (isJson) {
          console.log(JSON.stringify(page, null, 2));
        } else {
          console.log(`\n======================================================`);
          console.log(` ${page.title} (Module ID: ${page.id})`);
          console.log(` URL: ${page.url}`);
          if (page.lastModified) console.log(` Last Modified: ${page.lastModified}`);
          console.log(`======================================================\n`);
          console.log(page.content);
          console.log('\n');
        }
        break;
      }

      case 'url':
      case 'link': {
        const urlId = getArg('--id') || getPositionalArg(1);
        if (!urlId) {
          console.error('Error: Please specify URL module ID. Example: vsuee url 262927');
          process.exit(1);
        }
        const urlDetails = await client.getUrlDetails(urlId);
        if (isJson) {
          console.log(JSON.stringify(urlDetails, null, 2));
        } else {
          console.log(`\n======================================================`);
          console.log(` URL Module: ${urlDetails.title} (ID: ${urlDetails.id})`);
          console.log(` Module URL: ${urlDetails.url}`);
          if (urlDetails.targetUrl) console.log(` Target URL: ${urlDetails.targetUrl}`);
          console.log(`======================================================\n`);
        }
        break;
      }

      case 'solve-quiz':
      case 'answer-quiz': {
        console.error('\n⚠️  Academic Integrity Policy Notice:');
        console.error('Automated quiz-answering and exam-solving are strictly disabled.');
        console.error('In adherence with the VSU Student Honor Code and AI safety principles, this toolkit');
        console.error('does not automate quiz answers or test-taking under any circumstances.\n');
        process.exit(1);
      }

      case 'quiz': {
        const quizId = getArg('--id') || getPositionalArg(1);
        if (!quizId) {
          console.error('Error: Please specify quiz ID. Example: vsuee quiz 262926');
          process.exit(1);
        }
        if (args.includes('--solve') || args.includes('--answer') || args.includes('--auto')) {
          console.error('\n⚠️  Academic Integrity Policy Notice:');
          console.error('Automated quiz-answering and exam-solving are strictly disabled.');
          console.error('In adherence with the VSU Student Honor Code and AI safety principles, this toolkit');
          console.error('does not automate quiz answers or test-taking under any circumstances.\n');
          process.exit(1);
        }
        const quiz = await client.getQuizDetails(quizId);
        if (isJson) {
          console.log(JSON.stringify(quiz, null, 2));
        } else {
          console.log(`\n======================================================`);
          console.log(` Quiz: ${quiz.title} (ID: ${quiz.id})`);
          console.log(` URL:  ${quiz.url}`);
          if (quiz.opened) console.log(` Opened:           ${quiz.opened}`);
          if (quiz.closed) console.log(` Closes:           ${quiz.closed}`);
          if (quiz.timeLimit) console.log(` Time Limit:       ${quiz.timeLimit}`);
          if (quiz.attemptsAllowed) console.log(` Attempts Allowed: ${quiz.attemptsAllowed}`);
          if (quiz.gradingMethod) console.log(` Grading Method:   ${quiz.gradingMethod}`);
          console.log(`======================================================\n`);
          if (quiz.instructions) {
            console.log(`Instructions / Description:\n${quiz.instructions}\n`);
          }
          if (quiz.attempts && quiz.attempts.length > 0) {
            console.log('Attempts History:');
            for (const row of quiz.attempts) {
              console.log(`  ${row.join(' | ')}`);
            }
            console.log('');
          }
        }
        break;
      }

      case 'forum': {
        const forumId = getArg('--id') || getPositionalArg(1);
        if (!forumId) {
          console.error('Error: Please specify forum ID. Example: vsuee forum 19515');
          process.exit(1);
        }
        const forum = await client.getForumDiscussions(forumId);
        if (isJson) {
          console.log(JSON.stringify(forum, null, 2));
        } else {
          console.log(`\n======================================================`);
          console.log(` Forum: ${forum.title} (ID: ${forum.id})`);
          console.log(` URL:   ${forum.url}`);
          console.log(`======================================================\n`);
          if (forum.intro) console.log(`${forum.intro}\n`);
          console.log('Forum coverage: retrieved page only; completeness unknown.');
          if (forum.discussions.length === 0) {
            console.log('No discussion rows were parsed on the retrieved page.');
          } else {
            console.log(`Discussions parsed on retrieved page (${forum.discussions.length}):`);
            for (const d of forum.discussions) {
              console.log(`• ${d.topic}`);
              console.log(`  Author:   ${d.author}`);
              console.log(`  Replies:  ${d.replies}`);
              if (d.lastPost) console.log(`  Last:     ${d.lastPost}`);
              console.log(`  Link:     ${d.link}\n`);
            }
          }
          console.log('');
        }
        break;
      }

      case 'timeline':
      case 'upcoming': {
        const limit = parseInt(getArg('--limit') || '20', 10);
        const events = await client.getTimeline(limit);
        if (isJson) {
          console.log(JSON.stringify(events, null, 2));
        } else {
          console.log(`\n--- Upcoming Timeline & Deadlines (${events.length}) ---`);
          if (events.length === 0) {
            console.log('No upcoming events or deadlines found.');
          }
          for (const ev of events) {
            const overdue = ev.overdue ? ' [OVERDUE!]' : '';
            const rawTime = ev.formattedtime || ev.timestart || 'N/A';
            const cleanTime = String(rawTime).replace(/<[^>]+>/g, '').trim();
            console.log(`• ${ev.name}${overdue}`);
            if (ev.coursename) console.log(`  Course:    ${ev.coursename}`);
            console.log(`  Due/Time:  ${cleanTime}`);
            if (ev.actionurl) console.log(`  Action:    ${ev.actionurl}`);
            console.log('');
          }
          console.log('--------------------------------------------------\n');
        }
        break;
      }

      case 'calendar':
      case 'schedule':
      case 'ical': {
        let courseId = getArg('--course');
        const pos1 = getPositionalArg(1);
        let exportPath = getArg('--export', '-e') || getArg('--out', '-o');

        if (pos1 && pos1.toLowerCase().endsWith('.ics')) {
          exportPath = exportPath || pos1;
        } else if (pos1 && pos1.toLowerCase() === 'export') {
          const pos2 = getPositionalArg(2);
          exportPath = exportPath || (pos2 && !pos2.startsWith('-') ? pos2 : path.join(os.homedir(), 'Downloads', 'vsuee_calendar.ics'));
        } else if (!courseId && pos1 && /^\d+$/.test(pos1)) {
          courseId = pos1;
        }

        if (!exportPath && (args.includes('--export') || args.includes('-e'))) {
          exportPath = path.join(os.homedir(), 'Downloads', 'vsuee_calendar.ics');
        }

        const period = getArg('--period') || 'recentupcoming';
        const events = getArg('--events') || 'all';
        const includeAssignments = !args.includes('--no-assignments');

        if (exportPath) {
          if (!isJson) console.log(`Exporting calendar schedule to ${exportPath}...`);
          const res = await client.exportCalendarIcs(exportPath, {
            period,
            events,
            courseId,
            includeAssignments,
          });
          if (isJson) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            if (res.nativeCalendarMalformed) {
              console.warn('Some native calendar data was malformed. The export includes only usable events.');
            }
            if (res.omittedUnverifiedPeriodFallbackEvents) {
              console.warn('Fallback events were omitted because the client could not verify the requested period.');
            }
            if (res.skippedUnresolvedCalendarTimes) {
              console.warn(`Skipped ${res.skippedUnresolvedCalendarTimes} calendar event(s) with unresolved time information.`);
            }
            console.log(`\n======================================================`);
            console.log(` [✔] Calendar Export Succeeded`);
            console.log(` Saved File:   ${res.savedPath}`);
            console.log(` Total Events: ${res.eventCount} deadlines & quizzes`);
            console.log(` File Size:    ${(res.bytes / 1024).toFixed(1)} KB`);
            const source = res.fetchedFromMoodle
              ? (period === 'recentupcoming' ? 'Moodle iCal Export + Synthesized Schedule' : 'Moodle iCal Export')
              : 'VSUEE Synthesized Schedule';
            console.log(` Source:       ${source}`);
            console.log(`======================================================\n`);
            console.log(`How to import into your calendar:`);
            console.log(` • Apple Calendar: Double-click "${res.savedPath}" or run:`);
            console.log(`   open "${res.savedPath}"`);
            console.log(` • Google Calendar: Open calendar.google.com -> Settings -> Import & Export -> Select file\n`);
          }
          break;
        }

        const limit = parseInt(getArg('--limit') || '30', 10);
        const timeline = await client.getTimeline(limit).catch(() => []);
        let filtered = timeline;
        if (courseId) {
          filtered = filtered.filter(e => String(e.courseid) === String(courseId));
        }

        let pendingAssigns = [];
        if (includeAssignments) {
          try {
            const allAssigns = await client.getAssignments(courseId);
            pendingAssigns = allAssigns.filter(a =>
              a.duedate && a.duedate !== '-' && !a.duedate.toLowerCase().includes('no due')
            );
          } catch {}
        }

        if (isJson) {
          console.log(JSON.stringify({ timeline: filtered, assignments: pendingAssigns }, null, 2));
        } else {
          console.log(`\n--- VSU eLearning Calendar & Deadlines ---`);
          if (filtered.length === 0 && pendingAssigns.length === 0) {
            console.log('No upcoming calendar events or assignment deadlines found.');
          } else {
            if (filtered.length > 0) {
              console.log(`\n[Timeline Quizzes & Activities] (${filtered.length}):`);
              for (const ev of filtered) {
                const overdueTag = ev.overdue ? ' [OVERDUE!]' : '';
                const rawTime = ev.formattedtime || ev.timestart || 'N/A';
                const cleanTime = String(rawTime).replace(/<[^>]+>/g, '').trim();
                console.log(`• ${ev.name}${overdueTag}`);
                if (ev.coursename) console.log(`  Course:    ${ev.coursename}`);
                console.log(`  Date/Time: ${cleanTime}`);
                if (ev.actionurl) console.log(`  Action:    ${ev.actionurl}`);
                console.log('');
              }
            }
            if (pendingAssigns.length > 0) {
              console.log(`[Course Assignment Deadlines] (${pendingAssigns.length}):`);
              for (const a of pendingAssigns) {
                const isSub = isCompletedAssignmentStatus(a.submissionStatus);
                const badge = isSub ? '[SUBMITTED]' : '[PENDING]';
                console.log(`• ${badge} ${a.name} (ID: ${a.id})`);
                if (a.coursename) console.log(`  Course:    ${a.coursename}`);
                console.log(`  Due Date:  ${a.duedate}`);
                console.log(`  Status:    ${a.submissionStatus} | Grade: ${a.grade}`);
                console.log(`  Action:    ${a.link}`);
                console.log('');
              }
            }
          }
          console.log('--------------------------------------------------');
          console.log('💡 Tip: Export to Apple Calendar or Google Calendar:');
          console.log('   vsuee calendar --export ~/Downloads/vsuee_deadlines.ics\n');
        }
        break;
      }

      case 'assignments': {
        const courseId = getArg('--course');
        const pendingOnly = args.includes('--pending');
        let assigns = await client.getAssignments(courseId, { alignListingColumns: true });

        if (pendingOnly) {
          assigns = assigns.filter(a => !isCompletedAssignmentStatus(a.submissionStatus));
        }

        if (isJson) {
          console.log(JSON.stringify(assigns, null, 2));
        } else {
          console.log(`\n--- Assignments (${assigns.length}${pendingOnly ? ' pending' : ''}) ---`);
          for (const a of assigns) {
            console.log(`• [ID: ${a.id}] ${a.name}`);
            if (a.coursename) console.log(`  Course:   ${a.coursename}`);
            console.log(`  Due Date: ${a.duedate}`);
            console.log(`  Status:   ${a.submissionStatus} | Grade: ${a.grade}`);
            console.log(`  Link:     ${a.link}\n`);
          }
          console.log('----------------------------------\n');
        }
        break;
      }

      case 'assign': {
        const assignId = getArg('--id') || getPositionalArg(1);
        if (!assignId) {
          console.error('Error: Please specify assignment ID. Example: vsuee assign 5678');
          process.exit(1);
        }

        const downloadRubric = args.includes('--download-rubric') || args.includes('--rubric');
        const downloadSub = args.includes('--download-submission') || args.includes('--files');
        const dest = getArg('--dest');
        const concurrency = parseInt(getArg('--concurrency', '-c') || '4', 10);

        if (downloadRubric) {
          if (!isJson) console.log(`Downloading attached rubric files for assignment ${assignId}...`);
          let progress = null;
          const rubricRes = await client.downloadAssignmentRubrics(assignId, dest, {
            concurrency,
            onStart: (ev) => {
              if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
                progress = new ProgressIndicator(ev.total, { label: 'Rubric', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
              }
              if (progress) progress.onStart(ev);
            },
            onProgress: (ev) => {
              if (progress) progress.onProgress(ev);
            },
          });
          if (progress) progress.finish();
          if (isJson) {
            console.log(JSON.stringify(rubricRes, null, 2));
          } else {
            printAssignmentFileDownload(rubricRes, assignId, 'Rubric');
          }
          break;
        }

        if (downloadSub) {
          if (!isJson) console.log(`Downloading student submitted files for assignment ${assignId}...`);
          let progress = null;
          const subRes = await client.downloadSubmissionFiles(assignId, dest, {
            concurrency,
            onStart: (ev) => {
              if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
                progress = new ProgressIndicator(ev.total, { label: 'Submission', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
              }
              if (progress) progress.onStart(ev);
            },
            onProgress: (ev) => {
              if (progress) progress.onProgress(ev);
            },
          });
          if (progress) progress.finish();
          if (isJson) {
            console.log(JSON.stringify(subRes, null, 2));
          } else {
            printAssignmentFileDownload(subRes, assignId, 'Submission');
          }
          break;
        }

        const details = await client.getAssignmentDetails(assignId);
        if (isJson) {
          console.log(JSON.stringify(details, null, 2));
        } else {
          console.log(`\n======================================================`);
          console.log(` Assignment: ${details.title} (ID: ${details.id})`);
          if (details.course) console.log(` Course:     ${details.course}`);
          console.log(` URL:        ${details.url}`);
          console.log(` Due Date:   ${details.dueDate} (${details.timeRemaining})`);
          console.log(` Status:     ${details.status} | ${details.gradingStatus}`);
          if (details.grade) console.log(` Grade:      ${details.grade}`);
          if (details.gradedBy) console.log(` Graded by:  ${details.gradedBy}`);
          if (details.gradedOn) console.log(` Graded on:  ${details.gradedOn}`);
          if (details.group) console.log(` Group:      ${details.group}`);
          console.log(`======================================================\n`);
          if (details.description) {
            console.log(`Instructions / Description:\n${details.description}\n`);
          }
          if (details.submittedFiles && details.submittedFiles.length > 0) {
            console.log(`Submitted Files (${details.submittedFiles.length}):`);
            for (const f of details.submittedFiles) {
              console.log(`  - ${f.name}${f.uploadedAt ? ` (Uploaded: ${f.uploadedAt})` : ''}`);
              console.log(`    URL: ${f.url}`);
            }
            console.log('');
          } else if (details.fileSubmissions) {
            console.log(`Submitted Files: ${details.fileSubmissions}\n`);
          }
          if (details.onlineText) {
            console.log(`Online Text Submission:\n${details.onlineText}\n`);
          }
          if (details.lastModified) {
            console.log(`Last Modified:   ${details.lastModified}`);
          }
          if (details.rubric && details.rubric.criteria) {
            console.log(`Grading Rubric Criteria (${details.rubric.criteria.length} criteria):`);
            for (const c of details.rubric.criteria) {
              console.log(`  • ${c.description}`);
              if (c.remark) console.log(`    Feedback: ${c.remark}`);
              for (const l of c.levels) {
                const mark = l.checked ? '✔ [SELECTED]' : ' ';
                console.log(`    [${mark}] ${l.score} pts: ${l.definition}`);
              }
            }
            console.log('');
          }
          if (details.submissionComments) {
            console.log(`Comments:        ${details.submissionComments}`);
          }
          if (details.rubricAttachments && details.rubricAttachments.length > 0) {
            console.log(`Attached Rubrics & Guidelines (${details.rubricAttachments.length}):`);
            for (const att of details.rubricAttachments) {
              console.log(`  - ${att.name}: ${att.url}`);
            }
            console.log('');
          }
          if (details.attachments && details.attachments.length > 0) {
            const generalAtts = details.attachments.filter(a => !details.rubricAttachments.includes(a));
            if (generalAtts.length > 0) {
              console.log(`Instructor Attachments (${generalAtts.length}):`);
              for (const att of generalAtts) {
                console.log(`  - ${att.name}: ${att.url}`);
              }
              console.log('');
            }
          }
          if (details.feedbackFiles && details.feedbackFiles.length > 0) {
            console.log(`Feedback Files (${details.feedbackFiles.length}):`);
            for (const fb of details.feedbackFiles) {
              console.log(`  - ${fb.name}: ${fb.url}`);
            }
            console.log('');
          }
          if (details.feedbackComments) {
            console.log(`Teacher Feedback Comments:\n${details.feedbackComments}\n`);
          }
          console.log(`Quick Actions:`);
          console.log(`  Download Rubric:     vsuee assign ${details.id} --download-rubric`);
          if (details.submittedFiles && details.submittedFiles.length > 0) {
            console.log(`  Download Submission: vsuee assign ${details.id} --download-submission`);
          }
          console.log('');
        }
        break;
      }

      case 'submission':
      case 'submissions': {
        const isMulti = command === 'submissions';
        const courseId = getArg('--course') || (isMulti ? getPositionalArg(1) : null);
        const assignId = isMulti ? (getArg('--id') || getArg('--assign')) : (getArg('--id') || getArg('--assign') || getPositionalArg(1));
        const downloadRubric = args.includes('--download-rubric') || args.includes('--rubric');
        const downloadSub = args.includes('--download-submission') || args.includes('--files');
        const dest = getArg('--dest');
        const concurrency = parseInt(getArg('--concurrency', '-c') || '4', 10);

        // If submissions command or no assignId, show course/all submissions
        if (isMulti || !assignId) {
          const targetCourse = courseId;
          if (!isJson) {
            if (!targetCourse) {
              console.log('Fetching assignment submissions across enrolled courses...');
            } else {
              console.log(`Fetching submissions for course ${targetCourse}...`);
            }
          }

          let progress = null;
          const report = await client.getCourseSubmissions(targetCourse, {
            concurrency,
            onStart: (ev) => {
              if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
                progress = new ProgressIndicator(ev.total, { label: 'Submissions', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
              }
              if (progress) progress.onStart(ev);
            },
            onProgress: (ev) => {
              if (progress) progress.onProgress(ev);
            },
          });
          if (progress) progress.finish();

          if (isJson) {
            console.log(JSON.stringify(report, null, 2));
          } else {
            console.log(`\n--- Assignment Submissions Report ---`);
            console.log(` Total:     ${report.total}`);
            console.log(` Submitted: ${report.submitted}`);
            console.log(` Graded:    ${report.graded}`);
            if (report.overdue > 0) {
              console.log(` Overdue:   ${report.overdue} [!]`);
            }
            if (report.unavailable > 0) {
              console.log(` Unavailable: ${report.unavailable}`);
            }
            console.log('-------------------------------------\n');

            for (const sub of report.submissions) {
              if (Object.hasOwn(sub, 'error')) {
                console.log(`• [UNAVAILABLE] ${sub.name} (ID: ${sub.id})`);
                console.log('  Status could not be inspected.');
                console.log(`  Inspect:   vsuee submission ${sub.id}\n`);
                continue;
              }
              const subBadge = sub.isSubmitted ? '[SUBMITTED]' : (sub.isOverdue ? '[OVERDUE]' : '[PENDING]');
              const gradeBadge = sub.isGraded ? `[GRADE: ${sub.grade || 'Graded'}]` : `[${sub.gradingStatus}]`;
              console.log(`• ${subBadge} ${gradeBadge} ${sub.name} (ID: ${sub.id})`);
              if (sub.course) console.log(`  Course:    ${sub.course}`);
              console.log(`  Due Date:  ${sub.dueDate} (${sub.timeRemaining})`);
              if (sub.submittedFileCount > 0) console.log(`  Files:     ${sub.submittedFileCount} submitted file(s)`);
              if (sub.hasOnlineText) console.log(`  Online:    Online text submitted`);
              if (sub.feedbackComments) console.log(`  Feedback:  ${sub.feedbackComments.slice(0, 80)}`);
              if (sub.rubricCount > 0) console.log(`  Rubrics:   ${sub.rubricCount} rubric/prompt attachment(s)`);
              console.log(`  Inspect:   vsuee submission ${sub.id}\n`);
            }
          }
          break;
        }

        // Single assignment inspection
        if (!isJson) console.log(`Inspecting submission status for assignment ${assignId}...`);
        const details = await client.getSubmissionStatus(assignId);

        if (downloadRubric) {
          if (!isJson) console.log(`Downloading attached rubric files for "${details.title}"...`);
          let progress = null;
          const rubricRes = await client.downloadAssignmentRubrics(assignId, dest, {
            concurrency,
            onStart: (ev) => {
              if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
                progress = new ProgressIndicator(ev.total, { label: 'Rubric', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
              }
              if (progress) progress.onStart(ev);
            },
            onProgress: (ev) => {
              if (progress) progress.onProgress(ev);
            },
          });
          if (progress) progress.finish();

          if (isJson) {
            console.log(JSON.stringify(rubricRes, null, 2));
          } else {
            printAssignmentFileDownload(rubricRes, assignId, 'Rubric');
          }
          break;
        }

        if (downloadSub) {
          if (!isJson) console.log(`Downloading student submission files for "${details.title}"...`);
          let progress = null;
          const subRes = await client.downloadSubmissionFiles(assignId, dest, {
            concurrency,
            onStart: (ev) => {
              if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
                progress = new ProgressIndicator(ev.total, { label: 'Submission', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
              }
              if (progress) progress.onStart(ev);
            },
            onProgress: (ev) => {
              if (progress) progress.onProgress(ev);
            },
          });
          if (progress) progress.finish();

          if (isJson) {
            console.log(JSON.stringify(subRes, null, 2));
          } else {
            printAssignmentFileDownload(subRes, assignId, 'Submission');
          }
          break;
        }

        if (isJson) {
          console.log(JSON.stringify(details, null, 2));
        } else {
          const statusBadge = details.isSubmitted ? '✔ SUBMITTED' : (details.isOverdue ? '✖ OVERDUE' : '⏳ PENDING');
          const gradeBadge = details.isGraded ? `✔ GRADED (${details.grade})` : `⏳ NOT GRADED`;

          console.log(`\n======================================================`);
          console.log(` Assignment: ${details.title} (ID: ${details.id})`);
          if (details.course) console.log(` Course:     ${details.course}`);
          console.log(` URL:        ${details.url}`);
          console.log(` Status:     [${statusBadge}] | [${gradeBadge}]`);
          console.log(` Due Date:   ${details.dueDate} (${details.timeRemaining})`);
          if (details.lastModified) console.log(` Modified:   ${details.lastModified}`);
          if (details.gradedBy)     console.log(` Graded by:  ${details.gradedBy} (${details.gradedOn || 'N/A'})`);
          if (details.group)        console.log(` Group:      ${details.group}`);
          console.log(`======================================================\n`);

          if (details.description) {
            console.log(`Instructions / Description:\n${details.description}\n`);
          }

          if (details.submittedFiles && details.submittedFiles.length > 0) {
            console.log(`Submitted Files (${details.submittedFiles.length}):`);
            for (const f of details.submittedFiles) {
              console.log(`  - ${f.name}${f.uploadedAt ? ` (Uploaded: ${f.uploadedAt})` : ''}`);
              console.log(`    URL: ${f.url}`);
            }
            console.log('');
          } else if (details.fileSubmissions) {
            console.log(`Submitted Files: ${details.fileSubmissions}\n`);
          }

          if (details.onlineText) {
            console.log(`Online Text Submission:\n${details.onlineText}\n`);
          }

          if (details.rubric && details.rubric.criteria) {
            console.log(`Grading Rubric Criteria (${details.rubric.criteria.length} criteria):`);
            for (const c of details.rubric.criteria) {
              console.log(`  • ${c.description}`);
              if (c.remark) console.log(`    Feedback: ${c.remark}`);
              for (const l of c.levels) {
                const mark = l.checked ? '✔ [SELECTED]' : ' ';
                console.log(`    [${mark}] ${l.score} pts: ${l.definition}`);
              }
            }
            console.log('');
          }

          if (details.rubricAttachments && details.rubricAttachments.length > 0) {
            console.log(`Attached Rubrics & Guidelines (${details.rubricAttachments.length}):`);
            for (const att of details.rubricAttachments) {
              console.log(`  - ${att.name}: ${att.url}`);
            }
            console.log('');
          }

          if (details.attachments && details.attachments.length > 0) {
            const generalAtts = details.attachments.filter(a => !details.rubricAttachments.includes(a));
            if (generalAtts.length > 0) {
              console.log(`Instructor Prompt Attachments (${generalAtts.length}):`);
              for (const att of generalAtts) {
                console.log(`  - ${att.name}: ${att.url}`);
              }
              console.log('');
            }
          }

          if (details.feedbackFiles && details.feedbackFiles.length > 0) {
            console.log(`Feedback Files (${details.feedbackFiles.length}):`);
            for (const fb of details.feedbackFiles) {
              console.log(`  - ${fb.name}: ${fb.url}`);
            }
            console.log('');
          }

          if (details.feedbackComments) {
            console.log(`Teacher Feedback Comments:\n${details.feedbackComments}\n`);
          }

          if (details.submissionComments) {
            console.log(`Submission Comments:\n${details.submissionComments}\n`);
          }

          console.log(`Quick Actions:`);
          console.log(`  Download Rubric:     vsuee submission ${details.id} --download-rubric`);
          if (details.submittedFiles.length > 0) {
            console.log(`  Download Submission: vsuee submission ${details.id} --download-submission`);
          }
          console.log('');
        }
        break;
      }

      case 'submit': {
        const assignId = getArg('--id') || getPositionalArg(1);
        if (!assignId) {
          console.error('Error: Please specify assignment ID. Example: vsuee submit 187160 --file report.pdf');
          process.exit(1);
        }

        const filePath = getArg('--file') || getArg('-f');
        const onlineText = getArg('--text') || getArg('-t');
        const isFinal = args.includes('--final');
        const isDraft = args.includes('--draft');
        const autoConfirm = args.includes('--yes') || args.includes('-y') || args.includes('--confirm');

        if (!filePath && !onlineText) {
          console.error('Error: Please specify either a file (--file <path>) or online text (--text <string>) to submit.');
          process.exit(1);
        }

        let fileStats = null;
        let fileHash = null;
        let resolvedPath = null;
        if (filePath) {
          resolvedPath = path.resolve(expandHome(filePath));
          if (!existsSync(resolvedPath)) {
            console.error(`Error: File not found: ${resolvedPath}`);
            process.exit(1);
          }
          fileStats = statSync(resolvedPath);
          if (fileStats.isDirectory()) {
            console.error(`Error: Path is a directory: ${resolvedPath}`);
            process.exit(1);
          }
          if (fileStats.size === 0) {
            console.error(`Error: File is empty (0 bytes): ${resolvedPath}`);
            process.exit(1);
          }
          const buffer = readFileSync(resolvedPath);
          fileHash = crypto.createHash('sha256').update(buffer).digest('hex');
        }

        if (!isJson) {
          console.log(`Loading assignment ${assignId} details for submission preview...`);
        }

        let assignInfo;
        try {
          assignInfo = await client.getAssignmentDetails(assignId);
        } catch (err) {
          console.error(`Error loading assignment ${assignId}: ${err.message}`);
          process.exit(1);
        }

        if (!isJson) {
          console.log('\n======================================================');
          console.log(` Assignment Submission Preview`);
          console.log(` Title:          ${assignInfo.title} (ID: ${assignId})`);
          if (assignInfo.course) console.log(` Course:         ${assignInfo.course}`);
          if (assignInfo.dueDate) console.log(` Due Date:       ${assignInfo.dueDate}`);
          console.log(` Current Status: ${assignInfo.status}`);
          console.log(` Mode:           ${isFinal ? 'FINAL (Submitted for grading)' : 'DRAFT (Can be updated later)'}`);
          if (filePath) {
            console.log(` File:           ${resolvedPath}`);
            console.log(` Size:           ${(fileStats.size / 1024).toFixed(1)} KB`);
            console.log(` SHA-256:        ${fileHash}`);
          }
          if (onlineText) {
            console.log(` Online Text:    ${onlineText.length > 80 ? onlineText.slice(0, 80) + '...' : onlineText}`);
          }
          console.log('======================================================\n');
          console.log('⚠️  Notice: Ensure your submission complies with the VSU Student Honor Code.');
        }

        if (!autoConfirm) {
          if (!process.stdin.isTTY) {
            console.error('Error: In non-interactive mode, you must explicitly pass --yes or --confirm to submit.');
            process.exit(1);
          }

          const answer = await promptText('\nProceed with submission to VSU eLearning? [y/N]: ');
          if (!/^y(es)?$/i.test(answer.trim())) {
            console.log('Submission cancelled by user.');
            process.exit(0);
          }
        }

        if (!isJson) {
          console.log('\nSubmitting to VSUEE...');
        }

        try {
          const result = await client.submitAssignment(assignId, {
            filePath,
            onlineText,
            final: isFinal,
            onProgress: (p) => {
              if (!isJson && !args.includes('--quiet') && !args.includes('-q')) {
                if (p.step === 'uploading') console.log(`  Uploading ${p.filename} (${(p.size / 1024).toFixed(1)} KB)...`);
                if (p.step === 'saving') console.log('  Saving submission in Moodle...');
                if (p.step === 'finalizing') console.log('  Confirming final submission statement...');
              }
            }
          });

          if (isJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log('\n✅ Submission successful and verified on VSUEE!');
            console.log(`Status:  ${result.status}`);
            console.log(`Mode:    ${result.mode.toUpperCase()}`);
            if (result.file) {
              console.log(`File:    ${result.file.name} (SHA-256: ${result.file.sha256})`);
            }
            console.log(`Audit:   ~/.config/vsuee/submissions.log`);
            console.log(`Time:    ${result.timestamp}\n`);
          }
        } catch (err) {
          console.error(`\n❌ Submission failed: ${err.message}`);
          process.exit(1);
        }
        break;
      }

      case 'grades': {
        const courseId = getArg('--course') || getPositionalArg(1);
        const report = await client.getGrades(courseId);
        if (isJson) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(`\n--- Grades Report (${report.courseId ? 'Course ' + report.courseId : 'Overview'}) ---`);
          for (const row of report.table) {
            console.log(row.join(' | '));
          }
          if (report.warning) console.log(`Warning: ${report.warning}`);
          console.log('----------------------------------------------------\n');
        }
        break;
      }

      case 'file':
      case 'get-file':
      case 'download-file': {
        let target = getPositionalArg(1);
        const subTarget = getPositionalArg(2);
        if (target && subTarget && ['mod', 'module', 'resource', 'folder', 'file', 'assign', 'assignment', 'page'].includes(target.toLowerCase())) {
          target = `${target} ${subTarget}`;
        } else if (!target) {
          target = getArg('--mod') || getArg('--module') || getArg('--id') || getArg('--file');
        }

        if (!target) {
          console.error('Error: Please specify module ID or URL. Example: vsuee file 229320, vsuee file assign 248286');
          process.exit(1);
        }
        const dest = getArg('--dest') || undefined;
        const force = args.includes('--force');
        const type = getArg('--type') || undefined;
        if (!isJson) console.log(`Downloading file/module from ${target}...`);
        const result = await client.downloadModule(target, dest, { force, typeFilter: type });
        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          printModuleDownload(result, target);
        }
        break;
      }

      case 'download': {
        const modId = getArg('--mod') || getArg('--module');
        const courseId = getArg('--course') || (!modId ? getPositionalArg(1) : null);
        const dest = getArg('--dest') || undefined;
        const force = args.includes('--force');
        const type = getArg('--type') || undefined;
        const section = getArg('--section') || undefined;
        const includeAssign = args.includes('--include-assign');

        if (modId) {
          if (!isJson) console.log(`Downloading module ${modId}...`);
          const result = await client.downloadModule(modId, dest, { force, typeFilter: type });
          if (isJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            printModuleDownload(result, modId);
          }
          break;
        }

        if (!courseId) {
          console.error('Error: Please specify course ID or --mod <id>. Example: vsuee download 1234, vsuee download --mod 5678');
          process.exit(1);
        }

        const concurrency = parseInt(getArg('--concurrency', '-c') || '4', 10);
        if (!isJson) console.log(`Fetching course materials for course ${courseId}${section ? ` (section: ${section})` : ''} [parallel streams: ${concurrency}]...`);
        let progress = null;
        let fileCounts;
        const result = await client.downloadCourseMaterials(courseId, dest, {
          force,
          typeFilter: type,
          section,
          includeAssignments: includeAssign,
          concurrency,
          ...(isJson ? {} : {
            onCourseFileCounts(counts) {
              if (Number.isSafeInteger(counts?.downloaded) && counts.downloaded >= 0 &&
                  Number.isSafeInteger(counts?.skipped) && counts.skipped >= 0) {
                fileCounts = { downloaded: counts.downloaded, skipped: counts.skipped };
              } else {
                fileCounts = undefined;
              }
            },
          }),
          onStart: (ev) => {
            if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
              progress = new ProgressIndicator(ev.total, { label: 'Downloading', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
            }
            if (progress) progress.onStart(ev);
          },
          onProgress: (ev) => {
            if (progress) progress.onProgress(ev);
          },
        });
        if (progress) progress.finish();
        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const downloaded = fileCounts?.downloaded ?? result.downloadCount;
          const skipped = fileCounts?.skipped ?? result.skippedCount;
          // A materialized empty directory is successful even when it contains no files.
          const available = downloaded > 0 || skipped > 0 ||
            result.downloadCount > 0 || result.skippedCount > 0;
          const status = result.errors.length
            ? (available ? 'Download incomplete' : 'Download failed')
            : available ? 'Download completed' : 'No matching course materials';
          console.log(`\n${status} for "${result.course}"`);
          if (available) console.log(`Saved to:     ${result.destination}`);
          console.log(`Downloaded:   ${downloaded} files`);
          if (skipped > 0) {
            console.log(`Skipped:      ${skipped} identical files (use --force to overwrite)`);
          }
          if (result.errors.length > 0) {
            console.log(`Failed items: ${result.errors.length}`);
            for (const err of result.errors) {
              console.log(`  - ${err.module}: ${err.error}`);
            }
          }
          console.log('');
        }
        break;
      }

      case 'sync': {
        const sm = new SyncManager();
        let stopped = false;
        const stop = () => {
          stopped = true;
          watchStop?.abort();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        try {
          await sm.withSnapshotWriter(async save => {
            if (stopped) throw new Error('Snapshot update interrupted before saving.');
            const all = args.includes('--all') || args.includes('-a');
            const courseId = getArg('--course') || getPositionalArg(1);
            const downloadNew = args.includes('--download-new');
            const notify = !args.includes('--no-notify') && args.includes('--notify');
            const dest = getArg('--dest') || undefined;
            const force = args.includes('--force');
            const quiet = args.includes('--quiet') || args.includes('-q');

            if (!quiet && !isJson) {
              console.log(`Synchronizing VSUEE course data (${all ? 'all including hidden' : 'active ongoing courses'})...`);
            }

            const oldSnapshot = await sm.getLatestSnapshot();
            const newSnapshot = await sm.buildSnapshot({
              client,
              classification: 'all',
              includeHidden: all,
              courseId,
              onProgress: (p) => {
                if (!quiet && !isJson && p.phase === 'course_contents') {
                  process.stdout.write(`\r[Syncing] Course ${p.current}/${p.total}: ${(p.course || '').slice(0, 35).padEnd(35)}`);
                }
              },
            });

            if (!quiet && !isJson) {
              process.stdout.write('\r'.padEnd(60) + '\r');
            }

            if (stopped) throw new Error('Snapshot update interrupted before saving.');

            const diffResult = sm.diffSnapshots(oldSnapshot, newSnapshot, { courseId, liveRefreshFailures: sm.getLiveRefreshFailures(newSnapshot) });

            // Save new snapshot if changes or initial or force
            if (diffResult.hasChanges || diffResult.isInitial || force) {
              await save(newSnapshot);
            }

            if (!stopped && notify && diffResult.hasChanges) {
              sm.notifySystem('VSUEE Course Update', `${diffResult.totalChangeCount} new update(s) detected in your courses!`);
            }

            // Auto-download new materials if requested
            let downloadSummary = null;
            if (!stopped && downloadNew && diffResult.hasChanges) {
              downloadSummary = await sm.autoDownloadNewMaterials(client, diffResult, dest);
            }

            if (isJson) {
              console.log(JSON.stringify({ ...diffResult, autoDownload: downloadSummary }, null, 2));
            } else {
              console.log(sm.formatDiffReport(diffResult, { context: 'sync' }));
              reportAutoDownloadFailures(downloadSummary);
              if (downloadSummary && downloadSummary.downloaded > 0) {
                console.log(`📥 Auto-downloaded ${downloadSummary.downloaded} new file(s) to ${dest || '~/Downloads/VSUEE'}:`);
                for (const f of downloadSummary.files) {
                  if (!f.error && !f.skipped) {
                    console.log(`   - ${f.module} (${f.course})`);
                  }
                }
                console.log('');
              }
            }
          });
        } finally {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
        break;
      }

      case 'diff': {
        const sm = new SyncManager();
        const live = liveDiff;
        const all = args.includes('--all') || args.includes('-a');
        const courseOption = getArg('--course');
        if (!live && isJson) {
          // A missing value must not fall back to a positional ID or all saved courses.
          const flags = args.filter(arg => arg === '--course' || arg.startsWith('--course='));
          if (flags.length > 1) throw new Error('Invalid course ID. Specify --course at most once.');
          if (flags.length) {
            const raw = courseOption?.trim() ?? '';
            const id = Number(raw);
            if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id <= 0) {
              throw new Error('Invalid course ID. Expected a positive integer for --course.');
            }
          }
        }
        const courseId = courseOption || getPositionalArg(1);

        let oldSnapshot;
        let newSnapshot;

        if (live) {
          oldSnapshot = await sm.getLatestSnapshot();
          if (!isJson) console.log('Fetching live course state for comparison...');
          newSnapshot = await sm.buildSnapshot({ client, courseId, includeHidden: all });
        } else {
          oldSnapshot = await sm.getPreviousSnapshot();
          newSnapshot = await sm.getLatestSnapshot();
          if (!newSnapshot) {
            throw new Error('No local snapshot found. Run `vsuee sync` first to establish a baseline.');
          }
        }

        const diffResult = sm.diffSnapshots(oldSnapshot, newSnapshot, { courseId, ...(live ? { liveRefreshFailures: sm.getLiveRefreshFailures(newSnapshot) } : {}) });

        if (isJson) {
          const output = !live && courseId && diffResult.isInitial
            ? sm.scopeInitialSavedCourseDiff(diffResult, newSnapshot, courseId)
            : diffResult;
          console.log(JSON.stringify(output, null, 2));
        } else {
          console.log(sm.formatDiffReport(diffResult, {
            context: 'diff',
            savedSnapshots: !live,
            savedCourseScope: !live && courseId && oldSnapshot ? { courseId, oldSnapshot, newSnapshot } : null,
          }));
        }
        break;
      }

      case 'watch':
      case 'monitor': {
        const sm = new SyncManager();
        const intervalFlags = args.filter(arg => arg === '--interval' || arg.startsWith('--interval='));
        if (intervalFlags.length > 1) throw new Error('Specify --interval at most once.');
        const intervalMins = intervalFlags.length ? Number(getArg('--interval')) : 15;
        // Node replaces invalid or overflowing timer delays with 1 ms.
        const maxIntervalMins = Math.floor(2_147_483_647 / 60_000);
        if (!Number.isFinite(intervalMins) || intervalMins < 1 || intervalMins > maxIntervalMins) {
          throw new Error(`--interval must be a number from 1 to ${maxIntervalMins} minutes.`);
        }
        const intervalMs = intervalMins * 60_000;
        const all = args.includes('--all') || args.includes('-a');
        const courseId = getArg('--course') || getPositionalArg(1);
        const downloadNew = args.includes('--download-new');
        const notify = !args.includes('--no-notify') && (args.includes('--notify') || process.platform === 'darwin');
        const dest = getArg('--dest') || undefined;
        const once = args.includes('--once');

        console.log('\n======================================================');
        console.log(` VSUEE Course Watcher — Monitoring for Changes`);
        console.log(` Interval:              ${once ? 'Single check' : `Every ${intervalMins} minute(s)`}`);
        console.log(` Auto-download:         ${downloadNew ? 'ENABLED' : 'DISABLED'}`);
        console.log(` Desktop Notifications: ${notify ? 'ENABLED' : 'DISABLED'}`);
        console.log(` Target:                ${courseId ? 'Course ' + courseId : (all ? 'All courses (including hidden)' : 'Active courses')}`);
        if (!once) console.log(' Press Ctrl-C to stop.');
        console.log('======================================================\n');

        let running = true;
        let wakePoll;
        const stop = () => {
          running = false;
          watchStop.abort();
          wakePoll?.();
        };

        const runCheck = async () => {
          const nowStr = new Date().toLocaleTimeString();
          let waitingForNetwork = false;
          try {
            await sm.withSnapshotWriter(async save => {
              if (!running) return;
              waitingForNetwork = true;
              await client.ensureAuthenticated();
              waitingForNetwork = false;
              if (!running) return;
              const oldSnapshot = await sm.getLatestSnapshot();
              if (!running) return;
              waitingForNetwork = true;
              const newSnapshot = await sm.buildSnapshot({ client, includeHidden: all, courseId, baseSnapshot: oldSnapshot, requireCompleteCourses: once });
              waitingForNetwork = false;
              if (!running) return;
              const diffResult = sm.diffSnapshots(oldSnapshot, newSnapshot, { courseId, liveRefreshFailures: sm.getLiveRefreshFailures(newSnapshot) });

              if (diffResult.hasChanges) {
                console.log(`\n[ALERT ${nowStr}] Change detected in course contents!`);
                console.log(sm.formatDiffReport(diffResult, { context: 'watch' }));

                if (notify) {
                  sm.notifySystem('VSUEE Course Update', `${diffResult.totalChangeCount} new update(s) detected in your courses!`);
                }

                if (downloadNew) {
                  waitingForNetwork = true;
                  const dl = await sm.autoDownloadNewMaterials(client, diffResult, dest);
                  waitingForNetwork = false;
                  if (!running) return;
                  reportAutoDownloadFailures(dl);
                  if (dl.downloaded > 0) {
                    console.log(`📥 Auto-downloaded ${dl.downloaded} new file(s).\n`);
                  }
                }

                await save(newSnapshot);
              } else if (diffResult.isInitial) {
                await save(newSnapshot);
                const count = diffResult.unrefreshedCourseCount || 0;
                const notice = count ? ` ${count} course${count === 1 ? '' : 's'} could not be refreshed. Some data may be stale.` : '';
                console.log(`[${nowStr}] Initial baseline snapshot saved (${newSnapshot.courseCount} courses, ${newSnapshot.totalModules} modules).${notice}`);
              } else {
                const next = once ? '' : ` Next check in ${intervalMins}m.`;
                const count = diffResult.unrefreshedCourseCount || 0;
                if (count) {
                  console.log(`[${nowStr}] No changes in available data. ${count} course${count === 1 ? '' : 's'} could not be refreshed. Some data may be stale.${next}`);
                } else {
                  console.log(`[${nowStr}] Checked ${newSnapshot.courseCount} courses (${newSnapshot.totalModules} modules). No new updates.${next}`);
                }
              }
            });
          } catch (err) {
            if (!running && waitingForNetwork) return;
            if (once) throw err;
            console.error(`[${nowStr}] Check warning (${err.message}).${running ? ` Retrying in ${intervalMins}m...` : ''}`);
          }
        };

        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        try {
          await runCheck();
          while (!once && running) {
            await new Promise(resolve => {
              const timer = setTimeout(resolve, intervalMs);
              wakePoll = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            wakePoll = undefined;
            if (running) await runCheck();
          }
        } finally {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
        if (!running) console.log('VSUEE Watcher stopped by user. Exiting.');
        break;
      }

      case 'export': {
        const courseId = exportCourseId;
        const outFile = getArg('--out') || getArg('--dest') || getArg('--file') || getArg('-o');
        const all = args.includes('--all') || args.includes('-a') || args.includes('--include-hidden');

        let md = '';
        const mdCell = value => String(value).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
        const mdLabel = value => String(value).replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}\[\]<>#!~&|$]/g, '\\$&');
        // A quoted summary starts a Markdown block; prevent list and thematic-break markers.
        const mdSummary = value => mdLabel(value).trimStart()
          .replace(/^-(?=(?:[ \t]*-){2,}[ \t]*$)|^[-+](?=[ \t]|$)/, '\\$&')
          .replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, '$1\\$2');
        if (courseId) {
          const c = await client.getCourseContents(courseId, { requireMatchingCourseView: true });
          md += `# ${mdLabel(c.title)} (ID: ${c.id})\n\n`;
          md += `Portal Link: [${mdLabel(c.title)}](${c.url})\n\n`;

          let failed = false;
          try {
            const assigns = await client.getAssignments(courseId, {
              strict: true, alignListingColumns: true, requireRecognizedEmpty: true,
              onIncomplete: () => { failed = true; },
            });
            if (assigns && assigns.length > 0) {
              md += `## Assignments & Deadlines (${assigns.length})\n\n`;
              md += `| ID | Assignment | Due Date | Status | Grade | Link |\n`;
              md += `|---|---|---|---|---|---|\n`;
              for (const a of assigns) {
                const link = a.link ? `[View Assignment](${a.link})` : 'N/A';
                md += `| ${a.id} | ${mdCell(a.name || 'Untitled')} | ${mdCell(a.duedate || 'No due date')} | ${mdCell(a.submissionStatus || 'Pending')} | ${mdCell(a.grade || 'No grade')} | ${link} |\n`;
              }
              md += '\n';
            }
          } catch {
            failed = true;
          }
          if (failed) md += "> Some assignment deadlines could not be loaded. This list may be incomplete.\n\n";

          for (const s of c.sections) {
            md += `## Section ${s.number}: ${mdLabel(s.name)}${s.hidden ? ' *(Hidden)*' : ''}\n\n`;
            if (s.summary) md += `> ${mdSummary(s.summary)}\n\n`;
            if (s.activities.length === 0) {
              md += `*(No activities)*\n\n`;
            }
            for (const a of s.activities) {
              const check = a.completed ? 'x' : ' ';
              const type = a.fileType ? `${a.type.toUpperCase()}:${a.fileType.toUpperCase()}` : a.type.toUpperCase();
              const link = a.link ? `([Link](${a.link}))` : '';
              md += `- [${check}] **[${mdLabel(type)}]** ${mdLabel(a.name)} ${link}\n`;
              if (a.description) md += `  - *Note:* ${mdLabel(a.description)}\n`;
              if (a.availability) md += `  - *Restriction:* ${mdLabel(a.availability)}\n`;
            }
            md += '\n';
          }
        } else {
          let courses = [];
          let failed = false;
          try {
            const catalog = await client.getCourses({
              all, strict: true, requireVerifiedCatalog: true,
              onIncomplete: () => { failed = true; },
            });
            const seenCourseIds = new Set();
            courses = catalog.filter(course => {
              const value = course?.id;
              const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
              if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || seenCourseIds.has(id)) {
                failed = true;
                return false;
              }
              seenCourseIds.add(id);
              return true;
            });
            md += failed
              ? `# Enrolled Courses Catalog (${courses.length} verified)\n\n`
              : `# Enrolled Courses Catalog (${courses.length} courses)\n\n`;
          } catch {
            failed = true;
            md += "# Enrolled Courses Catalog (course list unavailable)\n\n";
          }

          try {
            const assigns = [];
            const ambiguousModules = new Set();
            for (const course of courses) {
              try {
                const rows = await client.getAssignments(course.id, {
                  strict: true, alignListingColumns: true, requireRecognizedEmpty: true,
                  onIncomplete: () => { failed = true; },
                  onAmbiguousAssignment: id => { ambiguousModules.add(id); },
                });
                assigns.push(...rows.map(row => ({ ...row, coursename: course.fullname })));
              } catch {
                failed = true;
              }
            }
            const seenModules = new Set();
            const duplicateModules = new Set(ambiguousModules);
            for (const row of assigns) {
              if (seenModules.has(row.id)) duplicateModules.add(row.id);
              else seenModules.add(row.id);
            }
            if (duplicateModules.size) failed = true;
            const verified = assigns.filter(row => !duplicateModules.has(row.id));
            if (failed) md += "> Some assignment deadlines could not be loaded. This list may be incomplete.\n\n";
            if (verified.length > 0) {
              md += `## Upcoming Deadlines & Action Items (${verified.length})\n\n`;
              md += `| Course | Assignment | Due Date | Status | Grade | Link |\n`;
              md += `|---|---|---|---|---|---|\n`;
              for (const a of verified) {
                const cName = a.coursename || (a.courseid ? `Course ${a.courseid}` : 'General');
                const link = a.link ? `[View Assignment](${a.link})` : 'N/A';
                md += `| ${mdCell(cName)} | ${mdCell(a.name || 'Untitled')} | ${mdCell(a.duedate || 'No due date')} | ${mdCell(a.submissionStatus || 'Pending')} | ${mdCell(a.grade || 'No grade')} | ${link} |\n`;
              }
              md += '\n';
            }
          } catch {
            md += "> Some assignment deadlines could not be loaded. This list may be incomplete.\n\n";
          }

          for (const c of courses) {
            const prog = c.hasprogress && c.progress !== null ? ` — Progress: ${Math.round(c.progress)}%` : '';
            md += `### [${mdLabel(c.fullname)}](${c.viewurl})${prog}\n`;
            md += `- **ID:** ${c.id}\n`;
            if (c.shortname) md += `- **Code:** ${mdLabel(c.shortname)}\n`;
            if (c.hidden) md += `- **Status:** Hidden from view\n`;
            md += '\n';
          }
        }

        if (outFile) {
          const resolvedOut = path.resolve(process.cwd(), expandHome(outFile));
          await fs.writeFile(resolvedOut, md, 'utf8');
          console.log(`Exported markdown to: ${resolvedOut}`);
        } else {
          console.log(md);
        }
        break;
      }

      case 'daemon': {
        const subAction = (getPositionalArg(1) || 'status').toLowerCase();
        if (process.platform !== 'darwin') {
          console.error('\n[VSUEE Daemon] The `vsuee daemon` subcommand manages macOS LaunchAgents via launchd.');
          console.error('For Linux (cron or systemd):');
          console.error('  crontab -e');
          console.error('  */15 * * * * vsuee sync --download-new --notify >/dev/null 2>&1\n');
          console.error('For Windows (Task Scheduler or PowerShell):');
          console.error('  schtasks /create /tn "VSUEE-Watcher" /tr "vsuee sync --download-new --notify" /sc minute /mo 15\n');
          console.error('Or run the continuous cross-platform watcher directly in any terminal (macOS, Linux, Windows):');
          console.error('  vsuee watch --interval 15 --download-new\n');
          process.exit(1);
        }

        const plistLabel = 'edu.vsu.vsuee-watcher';
        const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
        const plistPath = path.join(plistDir, `${plistLabel}.plist`);
        const logDir = path.join(os.homedir(), '.config', 'vsuee', 'logs');
        const stdoutPath = path.join(logDir, 'daemon.stdout.log');
        const stderrPath = path.join(logDir, 'daemon.stderr.log');

        switch (subAction) {
          case 'install': {
            const intervalFlags = args.filter(arg => arg === '--interval' || arg.startsWith('--interval='));
            if (intervalFlags.length > 1) throw new Error('Specify --interval at most once.');
            const intervalMins = intervalFlags.length ? Number(getArg('--interval')) : 15;
            const maxIntervalMins = Math.floor(2_147_483_647 / 60_000);
            if (!Number.isFinite(intervalMins) || intervalMins < 1 || intervalMins > maxIntervalMins) {
              throw new Error(`--interval must be a number from 1 to ${maxIntervalMins} minutes.`);
            }

            await fs.mkdir(plistDir, { recursive: true });
            await fs.mkdir(logDir, { recursive: true });

            const intervalSec = Math.max(60, Math.round(intervalMins * 60));
            const nodeBin = process.execPath;
            const scriptPath = path.resolve(process.argv[1]);
            const all = args.includes('--all') || args.includes('-a');
            const downloadNew = args.includes('--download-new');
            const dest = getArg('--dest');
            const course = getArg('--course');

            const progArgs = [nodeBin, scriptPath, 'sync', '--notify'];
            if (all) progArgs.push('--all');
            if (downloadNew) progArgs.push('--download-new');
            if (dest) progArgs.push('--dest', expandHome(dest));
            if (course) progArgs.push('--course', course);

            const progArgsXml = progArgs.map(arg => `        <string>${escapeXml(arg)}</string>`).join('\n');
            const envPath = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

            const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${escapeXml(plistLabel)}</string>
    <key>ProgramArguments</key>
    <array>
${progArgsXml}
    </array>
    <key>StartInterval</key>
    <integer>${intervalSec}</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${escapeXml(stdoutPath)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(stderrPath)}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${escapeXml(envPath)}</string>
        <key>HOME</key>
        <string>${escapeXml(os.homedir())}</string>
    </dict>
</dict>
</plist>
`;

            try {
              await execFileAsync('launchctl', ['unload', plistPath]);
            } catch {
              // ignore error if not currently loaded
            }

            await fs.writeFile(plistPath, plistContent, 'utf8');

            try {
              await execFileAsync('launchctl', ['load', plistPath]);
            } catch (loadErr) {
              throw new Error(`Failed to load launchd agent: ${loadErr.message}`);
            }

            if (isJson) {
              console.log(JSON.stringify({
                status: 'installed',
                label: plistLabel,
                plistPath,
                intervalMinutes: intervalMins,
                intervalSeconds: intervalSec,
                stdoutPath,
                stderrPath,
                programArguments: progArgs,
              }, null, 2));
            } else {
              console.log('\n======================================================');
              console.log(' VSUEE Background Daemon Installed & Loaded');
              console.log(` Label:         ${plistLabel}`);
              console.log(` Schedule:      Every ${intervalMins} minute(s) (${intervalSec}s)`);
              console.log(` Plist:         ${plistPath}`);
              console.log(` Stdout Log:    ${stdoutPath}`);
              console.log(` Stderr Log:    ${stderrPath}`);
              console.log(` Command:       ${progArgs.join(' ')}`);
              console.log('======================================================\n');
              console.log('To check status:   vsuee daemon status');
              console.log('To view logs:      vsuee daemon logs');
              console.log('To stop:           vsuee daemon stop');
              console.log('To uninstall:      vsuee daemon uninstall\n');
            }
            break;
          }

          case 'status': {
            const installed = existsSync(plistPath);
            let loaded = false;
            let pid = null;
            let lastExitCode = null;

            if (installed) {
              try {
                const { stdout } = await execFileAsync('launchctl', ['list']);
                const lines = stdout.split('\n');
                for (const line of lines) {
                  if (line.includes(plistLabel)) {
                    loaded = true;
                    const parts = line.trim().split(/\s+/);
                    if (parts[0] && parts[0] !== '-') pid = parseInt(parts[0], 10);
                    if (parts[1] && parts[1] !== '-') lastExitCode = parseInt(parts[1], 10);
                    break;
                  }
                }
              } catch {
                // ignore launchctl error
              }
            }

            let stdoutSize = 0;
            let stderrSize = 0;
            try { stdoutSize = (await fs.stat(stdoutPath)).size; } catch {}
            try { stderrSize = (await fs.stat(stderrPath)).size; } catch {}

            if (isJson) {
              console.log(JSON.stringify({
                installed,
                loaded,
                pid,
                lastExitCode,
                plistPath,
                stdoutPath,
                stderrPath,
                stdoutSize,
                stderrSize,
              }, null, 2));
            } else {
              console.log('\n--- VSUEE Daemon Status ---');
              console.log(` Installed:     ${installed ? 'YES (' + plistPath + ')' : 'NO'}`);
              console.log(` Loaded/Active: ${loaded ? 'YES' : 'NO'}`);
              if (pid !== null) console.log(` Running PID:   ${pid}`);
              if (lastExitCode !== null) console.log(` Last Exit:     ${lastExitCode}`);
              console.log(` Stdout Log:    ${stdoutPath} (${(stdoutSize / 1024).toFixed(1)} KB)`);
              console.log(` Stderr Log:    ${stderrPath} (${(stderrSize / 1024).toFixed(1)} KB)`);
              console.log('---------------------------\n');
            }
            break;
          }

          case 'logs': {
            const { stdout: stdoutContent, stderr: stderrContent } = await readDaemonLogs(args, {
              stdoutPath, stderrPath, readFile: fs.readFile,
            });

            if (isJson) {
              console.log(JSON.stringify({ stdout: stdoutContent, stderr: stderrContent }, null, 2));
            } else {
              console.log('\n=== Daemon Stdout (last lines) ===');
              console.log(stdoutContent.trim() || '(Empty)');
              if (stderrContent && stderrContent !== '(No stderr logs found)' && stderrContent.trim()) {
                console.log('\n=== Daemon Stderr ===');
                console.log(stderrContent.trim());
              }
              console.log('\n');
            }
            break;
          }

          case 'stop': {
            if (existsSync(plistPath)) {
              try {
                await execFileAsync('launchctl', ['unload', plistPath]);
                console.log('Daemon stopped and unloaded successfully.');
              } catch (err) {
                console.error(`Warning: could not unload daemon (${err.message}).`);
              }
            } else {
              console.log('Daemon is not installed.');
            }
            break;
          }

          case 'start': {
            if (existsSync(plistPath)) {
              try {
                await execFileAsync('launchctl', ['load', plistPath]);
                console.log('Daemon loaded and started successfully.');
              } catch (err) {
                console.error(`Error loading daemon: ${err.message}`);
                process.exit(1);
              }
            } else {
              console.error('Daemon plist not found. Run `vsuee daemon install` first.');
              process.exit(1);
            }
            break;
          }

          case 'restart': {
            if (existsSync(plistPath)) {
              try { await execFileAsync('launchctl', ['unload', plistPath]); } catch {}
              await execFileAsync('launchctl', ['load', plistPath]);
              console.log('Daemon restarted successfully.');
            } else {
              console.error('Daemon is not installed.');
              process.exit(1);
            }
            break;
          }

          case 'uninstall': {
            let removedAny = false;
            if (existsSync(plistPath)) {
              try { await execFileAsync('launchctl', ['unload', plistPath]); } catch {}
              try { await fs.unlink(plistPath); removedAny = true; } catch {}
            }
            if (removedAny) {
              console.log('Daemon plist removed and unloaded successfully.');
            } else {
              console.log('Daemon was not installed.');
            }
            break;
          }

          default: {
            console.error(`Unknown daemon action: "${subAction}". Valid actions: install, status, logs, start, stop, restart, uninstall.`);
            process.exit(1);
          }
        }
        break;
      }

      case 'browser': {
        const targetUrl = getPositionalArg(1) || `${client.baseUrl}/my/`;
        const runner = new BrowserRunner({ sessionCookie: client.sessionCookie });
        console.log(`Opening browser at ${targetUrl}...`);
        await runner.openInteractiveSession({ url: targetUrl, headed: true });
        console.log('Browser window opened. Press Ctrl-C when finished.');
        break;
      }

      case 'img':
      case 'download-images':
      case 'images': {
        let target = getPositionalArg(1);
        const subTarget = getPositionalArg(2);

        if (target && subTarget && ['course', 'assign', 'assignment', 'quiz', 'page', 'forum', 'discuss', 'discussion'].includes(target.toLowerCase())) {
          target = `${target} ${subTarget}`;
        } else if (!target) {
          if (getArg('--course')) target = `course ${getArg('--course')}`;
          else if (getArg('--page')) target = `page ${getArg('--page')}`;
          else if (getArg('--assign')) target = `assign ${getArg('--assign')}`;
          else if (getArg('--quiz')) target = `quiz ${getArg('--quiz')}`;
          else if (getArg('--forum')) target = `forum ${getArg('--forum')}`;
          else if (getArg('--discuss')) target = `discuss ${getArg('--discuss')}`;
        }

        if (!target) {
          console.error('Error: Please specify target (course, page, assign, forum, discuss, or URL). Example: vsuee images 1607, vsuee images page 107176');
          process.exit(1);
        }

        const dest = getArg('--dest') || undefined;
        const deep = args.includes('--deep');
        const includeTheme = args.includes('--include-theme');
        const section = getArg('--section') || undefined;
        const concurrency = parseInt(getArg('--concurrency', '-c') || '4', 10);

        if (!isJson) {
          console.log(`Extracting content images from ${target}${section ? ` (section: ${section})` : ''} [parallel streams: ${concurrency}]...`);
          if (deep && /^(?:https?:\/\/|\/)/i.test(target.trim())) {
            console.log('A pasted URL scans one page. Use a course ID or "course <id>" to scan child lessons.');
          }
        }
        let progress = null;
        let discoveryFailures = 0;
        const result = await client.downloadImagesFromTarget(target, dest, {
          deep,
          includeTheme,
          section,
          concurrency,
          onStart: (ev) => {
            if (!progress && !isJson && !args.includes('--quiet') && !args.includes('-q')) {
              progress = new ProgressIndicator(ev.total, { label: 'Images', quiet: args.includes('--quiet') || args.includes('-q'), json: isJson });
            }
            if (progress) progress.onStart(ev);
          },
          onProgress: (ev) => {
            if (progress) progress.onProgress(ev);
          },
          type: args.includes('--page') ? 'page' : args.includes('--assign') ? 'assign' : args.includes('--quiz') ? 'quiz' : args.includes('--forum') ? 'forum' : args.includes('--discuss') ? 'discuss' : undefined,
          course: getArg('--course'),
          page: getArg('--page'),
          assign: getArg('--assign'),
          quiz: getArg('--quiz'),
          forum: getArg('--forum'),
          discuss: getArg('--discuss'),
        }, { onDiscoveryFailureCount: (count) => { discoveryFailures = count; } });
        if (progress) progress.finish();

        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const available = result.downloadCount + result.skippedCount;
          const status = result.errors.length
            ? (available ? 'Image extraction incomplete' : 'Image extraction failed')
            : discoveryFailures ? 'Image scan incomplete' : available ? 'Image extraction completed' : 'No matching images';
          console.log(`\n${status} for "${result.title}"`);
          console.log(`Target URL:    ${result.target}`);
          if (available) console.log(`Saved to:      ${result.destination}`);
          console.log(`Found:         ${result.totalFound} image(s)`);
          if (discoveryFailures) console.log(`Scan steps not completed: ${discoveryFailures}`);
          console.log(`Downloaded:    ${result.downloadCount} new, ${result.skippedCount} existing`);
          if (result.errors.length > 0) {
            console.log(`Failed items:  ${result.errors.length}`);
          }
          const images = (result.images ?? []).filter((img) => !img.error);
          if (images.length > 0) {
            console.log('\nDownloaded Images:');
            for (const img of images.slice(0, 15)) {
              const mod = img.module ? ` [${img.module}]` : '';
              const skip = img.skipped ? ' (cached)' : '';
              console.log(`  • ${path.basename(img.path || img.url)}${mod}${skip}`);
            }
            if (images.length > 15) {
              console.log(`  ... and ${images.length - 15} more`);
            }
          }
          console.log('');
        }
        break;
      }

      case 'screenshot': {
        let target = getPositionalArg(1);
        const subTarget = getPositionalArg(2);

        if (target && subTarget && ['course', 'assign', 'assignment', 'quiz', 'page', 'forum', 'discuss', 'discussion'].includes(target.toLowerCase())) {
          target = `${target} ${subTarget}`;
        } else if (!target) {
          if (getArg('--course')) target = `course ${getArg('--course')}`;
          else if (getArg('--assign')) target = `assign ${getArg('--assign')}`;
          else if (getArg('--quiz')) target = `quiz ${getArg('--quiz')}`;
          else if (getArg('--page')) target = `page ${getArg('--page')}`;
          else if (getArg('--forum')) target = `forum ${getArg('--forum')}`;
          else if (getArg('--discuss')) target = `discuss ${getArg('--discuss')}`;
          else target = `${client.baseUrl}/my/`;
        }

        const out = getArg('--out', '-o') || path.join(process.cwd(), `vsuee_screenshot_${Date.now()}.png`);
        const selector = getArg('--selector') || getArg('--element');
        const section = getArg('--section') || undefined;
        const fullPage = !args.includes('--viewport-only') && !args.includes('--no-full-page');
        const width = getArg('--width');
        const height = getArg('--height');
        const timeout = getArg('--timeout') ? parseInt(getArg('--timeout'), 10) : undefined;
        const selectorTimeout = getArg('--selector-timeout') ? parseInt(getArg('--selector-timeout'), 10) : undefined;

        const runner = new BrowserRunner({ sessionCookie: client.sessionCookie });
        if (!isJson) console.log(`Capturing screenshot of ${target}${selector ? ` (element: "${selector}")` : section ? ` (section: ${section})` : ''}...`);
        const shot = await runner.captureScreenshot(target, out, {
          selector,
          section,
          fullPage,
          width,
          height,
          timeout,
          selectorTimeout,
          type: args.includes('--page') ? 'page' : args.includes('--assign') ? 'assign' : args.includes('--quiz') ? 'quiz' : args.includes('--forum') ? 'forum' : args.includes('--discuss') ? 'discuss' : undefined,
          course: getArg('--course'),
          assign: getArg('--assign'),
          quiz: getArg('--quiz'),
          page: getArg('--page'),
          forum: getArg('--forum'),
          discuss: getArg('--discuss'),
        });

        if (isJson) {
          console.log(JSON.stringify(shot, null, 2));
        } else {
          console.log(`\nScreenshot captured successfully!`);
          console.log(`Target URL:   ${shot.url}`);
          console.log(`Saved file:   ${shot.outputPath}`);
          console.log(`File size:    ${(shot.size / 1024).toFixed(1)} KB`);
          if (shot.isElement) {
            console.log(`Element:      ${shot.selector}`);
          } else {
            console.log(`Mode:         ${shot.fullPage ? 'Full scrollable page' : 'Viewport only'}`);
          }
          console.log('');
        }
        break;
      }

      default: {
        if (isJson) {
          console.error(
            JSON.stringify({ error: true, message: `Unknown command: ${command}` }, null, 2),
          );
          process.exitCode = 1;
          return;
        }
        console.error(`Unknown command: ${command}`);
        console.log(USAGE);
        process.exit(1);
      }
    }
  } catch (err) {
    if (isJson) {
      console.error(JSON.stringify({ error: true, message: err.message }, null, 2));
    } else {
      console.error(`\n[VSUEE Error] ${err.message}\n`);
    }
    process.exit(1);
  }
}

main();
