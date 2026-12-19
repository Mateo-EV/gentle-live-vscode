/**
 * Gentle Live Edits: Pi/Gentle Shell extension.
 * Sends successful file edits to a Neovim socket after each write/edit tool call.
 * POSIX: a filesystem Unix domain socket. Windows: a named pipe.
 * Does not alter tool execution or persist source code to disk.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createConnection } from "node:net";

const MAX_FILE_BYTES = 256 * 1024;
const IS_WINDOWS = process.platform === "win32";
const CACHE_HOME = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
// Windows has no Unix domain sockets: libuv and Node only accept a named pipe,
// and both reject a filesystem path with EACCES. Keep this in sync with
// lua/gentle_live.lua's DEFAULT_PIPE.
const PIPE_PREFIX = "\\\\.\\pipe\\";
const DEFAULT_PIPE = PIPE_PREFIX + "gentle-live";
const SOCKET =
  process.env.GENTLE_LIVE_SOCKET || (IS_WINDOWS ? DEFAULT_PIPE : join(CACHE_HOME, "nvim", "gentle-live.sock"));
const textDecoder = new TextDecoder("utf-8", { fatal: true });

type Snapshot = { project: string; path: string; before: string };
type Payload = Snapshot & { kind: "change"; after: string };

// A best-effort sender is invisible when it misfires, which makes "nothing
// appeared in Neovim" impossible to diagnose. Keep a bounded local trace.
const LOG_ENABLED = process.env.GENTLE_LIVE_LOG !== "0";
const LOG_PATH = join(homedir(), ".pi", "agent", "gentle-live.log");
const LOG_MAX_BYTES = 128 * 1024;

function log(line: string): void {
  if (!LOG_ENABLED) return;
  try {
    if ((statSync(LOG_PATH, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) writeFileSync(LOG_PATH, "");
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never affect the agent.
  }
}

function normalizeProject(cwd: string): string | null {
  try { return realpathSync(cwd); } catch { return null; }
}

// Windows filesystem semantics: case-insensitive, and a project may be the path itself.
function withinProject(project: string, candidate: string): boolean {
  if (IS_WINDOWS) {
    const root = project.toLowerCase();
    const path = candidate.toLowerCase();
    // A bare prefix would accept a sibling such as "nvim-old" for project "nvim".
    const prefix = root.endsWith(sep) ? root : root + sep;
    return path === root || path.startsWith(prefix);
  }
  return candidate === project || candidate.startsWith(project + sep);
}

function targetPath(toolName: string, input: unknown, project: string): string | null {
  if (toolName !== "write" && toolName !== "edit") return null;
  if (!input || typeof input !== "object") return null;
  const candidate = (input as { path?: unknown }).path;
  if (typeof candidate !== "string" || candidate.length === 0) return null;
  const absolute = resolve(project, candidate);
  // Guard against writing outside the project (and against paths that resolve
  // to symlinks pointing outside the project).
  if (!withinProject(project, absolute)) return null;
  try {
    const canonical = realpathSync(absolute);
    if (!withinProject(project, canonical)) return null;
    return canonical;
  } catch {
    // A newly created file won't have a realpath yet.
    return absolute;
  }
}

function snapshot(file: string): string | null {
  try {
    const size = statSync(file).size;
    if (size > MAX_FILE_BYTES) return null;
    const bytes = readFileSync(file);
    if (bytes.includes(0)) return null; // binary
    return textDecoder.decode(bytes);
  } catch (error) {
    // Missing file is valid before a 'write' call; all other errors are ignored.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    return null;
  }
}

function send(message: Payload): Promise<void> {
  // A timeout and best-effort handling mean the editor cannot block the agent.
  return new Promise((done) => {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; done(); } };
    const socket = createConnection({ path: SOCKET });
    socket.setTimeout(400);
    socket.on("connect", () => { log(`sent ${message.path} -> ${SOCKET}`); socket.end(JSON.stringify(message) + "\n"); });
    socket.on("error", (error: NodeJS.ErrnoException) => { log(`send failed ${error.code}→ ${SOCKET}`); finish(); });
    socket.on("close", finish);
    socket.on("timeout", () => { socket.destroy(); finish(); });
  });
}

export default function gentleLiveEdits(pi: ExtensionAPI) {
  const inFlight = new Map<string, Snapshot>();
  log(`loaded socket=${SOCKET} platform=${process.platform}`);

  pi.on("tool_call", (event, ctx) => {
    const project = normalizeProject(ctx.cwd);
    if (!project) {
      log(`tool_call ${event.toolName} skipped: unresolved cwd=${ctx.cwd}`);
      return;
    }
    const file = targetPath(event.toolName, event.input, project);
    if (!file) {
      if (event.toolName === "write" || event.toolName === "edit") {
        log(`tool_call ${event.toolName} skipped: path outside project=${project}`);
      }
      return;
    }
    const before = snapshot(file);
    if (before === null) {
      log(`tool_call ${event.toolName} skipped: unreadable, binary or too large ${file}`);
      return;
    }
    log(`tool_call ${event.toolName} staged ${file}`);
    inFlight.set(event.toolCallId, { project, path: file, before });
  });

  pi.on("tool_result", async (event) => {
    const previous = inFlight.get(event.toolCallId);
    if (!previous) {
      log(`tool_result ${event.toolName} skipped: no staged snapshot for ${event.toolCallId}`);
      return;
    }
    inFlight.delete(event.toolCallId);

    // A failed write/edit may have applied partially or not at all: never present
    // it as a completed Pi edit.
    if (event.isError) {
      log(`tool_result ${event.toolName} failed, not reported ${previous.path}`);
      return;
    }

    const after = snapshot(previous.path);
    if (after === null || previous.before === after) {
      log(`tool_result ${event.toolName} produced no content change on ${previous.path}`);
      return;
    }
    await send({ ...previous, kind: "change", after });
  });

  pi.on("session_shutdown", () => inFlight.clear());
}
