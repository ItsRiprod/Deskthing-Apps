import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export type WindowsMediaTimeline = {
  durationMs: number;
  positionMs: number;
  /** Media time played since the player published positionMs. */
  elapsedMs?: number;
  isPlaying: boolean;
  /** Windows no longer lists this media session (player closed or stopped). */
  missing?: boolean;
};

export type JriverMediaStatus = {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  durationMs: number;
  positionMs: number;
  startedAtMs: number;
  isPlaying: boolean;
  hasAudioSession: boolean;
};

export type WmpMediaStatus = {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  durationMs: number;
  positionMs: number;
  startedAtMs: number;
  isPlaying: boolean;
  hasAudioSession: boolean;
};

export type MediaMonkeyStatus = {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  durationMs: number;
  positionMs: number;
  startedAtMs: number;
  isPlaying: boolean;
  hasAudioSession: boolean;
};

type BridgeResponse = Partial<WindowsMediaTimeline> & {
  requestId?: number;
  ok: boolean;
  error?: string;
  id?: string;
  title?: string;
  artist?: string;
  album?: string;
  startedAtMs?: number;
  hasAudioSession?: boolean;
  url?: string;
  process?: string;
  windowHandle?: number;
  peak?: number;
  players?: string[];
};

type PendingRequest = {
  command: string;
  child: ChildProcessWithoutNullStreams;
  resolve: (response: BridgeResponse) => void;
  timeout: NodeJS.Timeout;
};

export class WindowsMediaBridge {
  private child: ChildProcessWithoutNullStreams | undefined;
  private pending = new Map<number, PendingRequest>();
  private requestId = 0;
  private inFlightReads = new Map<string, Promise<BridgeResponse>>();
  private stopped = false;
  private lastJriverDiagnostic = "";
  private lastWmpDiagnostic = "";
  private mediaMonkeyTimeouts = 0;
  private mediaMonkeyRetryAt = 0;

  public initialize(): void {
    // Only an explicit lifecycle start can undo stop(). A late read from an
    // interrupted poll must not leave a new native bridge behind after stop.
    if (this.stopped) this.inFlightReads.clear();
    this.stopped = false;
    if (process.platform !== "win32" || this.child) return;

    const scriptPath = fileURLToPath(
      new URL("./windowsMediaBridge.ps1", import.meta.url),
    );
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "RemoteSigned",
        "-File",
        scriptPath,
      ],
      { windowsHide: true },
    );

    this.child = child;
    child.stderr.on("data", () => undefined);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (this.child !== child) return;
      try {
        const response = JSON.parse(line) as BridgeResponse;
        if (response.requestId == null) return;
        const pending = this.pending.get(response.requestId);
        if (!pending || pending.child !== child) return;
        clearTimeout(pending.timeout);
        this.pending.delete(response.requestId);
        if (pending.command === "mediamonkey_status") {
          this.mediaMonkeyTimeouts = 0;
        }
        pending.resolve(response);
      } catch {
        // Ignore PowerShell diagnostics that are not bridge responses.
      }
    });

    child.once("exit", (code, signal) => {
      if (this.child === child) {
        console.warn(
          `[WindowsMediaBridge] Worker exited (code=${code}, signal=${signal}).`,
        );
      }
      lines.close();
      this.handleStopped(child);
    });
    child.once("error", () => {
      lines.close();
      this.handleStopped(child);
    });
    child.stdin.once("error", () => {
      lines.close();
      this.handleStopped(child);
      if (!child.killed) child.kill();
    });
  }

  private handleStopped(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) {
      this.child = undefined;
      this.inFlightReads.clear();
    }
    for (const [id, pending] of this.pending) {
      if (pending.child !== child) continue;
      clearTimeout(pending.timeout);
      this.pending.delete(id);
      pending.resolve({ ok: false, error: "bridge_stopped" });
    }
  }

  // Overlapping consumers can ask for the same Windows state while its COM
  // probe is still running. Share that single probe, without caching its result
  // or changing any polling interval. Commands invalidate reads immediately.
  private readOnlyRequest(
    payload: Record<string, unknown>,
    timeoutMs = 2500,
  ): Promise<BridgeResponse> {
    const key = JSON.stringify(payload);
    const existing = this.inFlightReads.get(key);
    if (existing) return existing;
    const request = this.request(payload, timeoutMs, true).finally(() => {
      if (this.inFlightReads.get(key) === request)
        this.inFlightReads.delete(key);
    });
    this.inFlightReads.set(key, request);
    return request;
  }

  public async getTimeline(id: string): Promise<WindowsMediaTimeline | null> {
    const response = await this.readOnlyRequest({ command: "timeline", id });
    if (!response.ok && response.error === "session_not_found") {
      return {
        durationMs: 0,
        positionMs: 0,
        elapsedMs: 0,
        isPlaying: false,
        missing: true,
      };
    }
    if (
      !response.ok ||
      !Number.isFinite(response.durationMs) ||
      !Number.isFinite(response.positionMs)
    ) {
      return null;
    }
    return {
      durationMs: Math.max(0, response.durationMs as number),
      positionMs: Math.max(0, response.positionMs as number),
      elapsedMs: Number.isFinite(response.elapsedMs)
        ? Math.max(0, response.elapsedMs as number)
        : 0,
      isPlaying: Boolean(response.isPlaying),
    };
  }

  public async getCurrentSession(): Promise<{
    id: string;
    isPlaying: boolean;
  } | null> {
    const response = await this.readOnlyRequest({ command: "current" });
    if (!response.ok || !response.id) return null;
    return { id: response.id, isPlaying: Boolean(response.isPlaying) };
  }

  public async getActiveAudioPlayer(): Promise<{
    process: string;
    title: string;
    windowHandle: number;
    peak: number;
  } | null> {
    const response = await this.readOnlyRequest({
      command: "active_audio_player",
    });
    if (
      !response.ok ||
      !response.process ||
      !response.title ||
      !Number.isFinite(response.windowHandle)
    ) {
      return null;
    }
    return {
      process: response.process,
      title: response.title,
      windowHandle: response.windowHandle as number,
      peak: Number.isFinite(response.peak)
        ? Math.max(0, response.peak as number)
        : 0,
    };
  }

  public async getRunningLegacyPlayers(): Promise<string[]> {
    const response = await this.readOnlyRequest({ command: "running_players" });
    if (!response.ok || !Array.isArray(response.players)) return [];
    // Once closed, MediaMonkey is asked again as soon as it is reopened.
    if (!response.players.includes("mediamonkey")) {
      this.mediaMonkeyTimeouts = 0;
      this.mediaMonkeyRetryAt = 0;
    }
    return response.players.filter((player): player is string =>
      ["jriver", "mediamonkey", "wmp"].includes(player),
    );
  }

  /** Title, artist and album from a local file's tags. */
  public async getMediaFileInfo(
    path: string,
  ): Promise<{ title?: string; artist?: string; album?: string } | null> {
    const response = await this.readOnlyRequest(
      { command: "media_file_info", path },
      5_000,
    );
    if (!response.ok) return null;
    return {
      title: response.title || undefined,
      artist: response.artist || undefined,
      album: response.album || undefined,
    };
  }

  public async getJriverStatus(): Promise<JriverMediaStatus | null> {
    const response = await this.readOnlyRequest(
      { command: "jriver_status" },
      15_000,
    );
    const diagnostic = response.ok
      ? `${response.id || "no-id"}|${response.title || "no-title"}|${Boolean(response.isPlaying)}|${Boolean(response.hasAudioSession)}`
      : `error:${response.error || "unknown"}`;
    if (diagnostic !== this.lastJriverDiagnostic) {
      this.lastJriverDiagnostic = diagnostic;
      console.info(`[JRiver] ${diagnostic}`);
    }
    if (!response.ok || !response.id || !response.title) return null;
    return {
      id: response.id,
      title: response.title,
      artist: response.artist || undefined,
      album: response.album || undefined,
      durationMs: Number.isFinite(response.durationMs)
        ? Math.max(0, response.durationMs as number)
        : 0,
      positionMs: Number.isFinite(response.positionMs)
        ? Math.max(0, response.positionMs as number)
        : 0,
      startedAtMs: Number.isFinite(response.startedAtMs)
        ? Math.max(0, response.startedAtMs as number)
        : 0,
      isPlaying: Boolean(response.isPlaying),
      hasAudioSession: Boolean(response.hasAudioSession),
    };
  }

  public async getWmpStatus(): Promise<WmpMediaStatus | null> {
    // The first WMP remote-control attachment can take several seconds while
    // PowerShell loads the COM bridge. Allow that first attachment more time;
    // the caller retains its last verified data while this shared worker runs.
    const response = await this.readOnlyRequest(
      { command: "wmp_status" },
      15_000,
    );
    const diagnostic = response.ok
      ? `${response.id || "no-id"}|${response.title || "no-title"}|${Boolean(response.isPlaying)}|${Boolean(response.hasAudioSession)}`
      : `error:${response.error || "unknown"}`;
    if (diagnostic !== this.lastWmpDiagnostic) {
      this.lastWmpDiagnostic = diagnostic;
      console.info(`[WMP] ${diagnostic}`);
    }
    if (!response.ok || !response.id || !response.title) return null;
    return {
      id: response.id,
      title: response.title,
      artist: response.artist || undefined,
      album: response.album || undefined,
      durationMs: Number.isFinite(response.durationMs)
        ? Math.max(0, response.durationMs as number)
        : 0,
      positionMs: Number.isFinite(response.positionMs)
        ? Math.max(0, response.positionMs as number)
        : 0,
      startedAtMs: Number.isFinite(response.startedAtMs)
        ? Math.max(0, response.startedAtMs as number)
        : 0,
      isPlaying: Boolean(response.isPlaying),
      hasAudioSession: Boolean(response.hasAudioSession),
    };
  }

  public async getMediaMonkeyStatus(): Promise<MediaMonkeyStatus | null> {
    if (Date.now() < this.mediaMonkeyRetryAt) return null;
    const response = await this.readOnlyRequest({
      command: "mediamonkey_status",
    });
    if (!response.ok || !response.id || !response.title) return null;
    return {
      id: response.id,
      title: response.title,
      artist: response.artist || undefined,
      album: response.album || undefined,
      durationMs: Number.isFinite(response.durationMs)
        ? Math.max(0, response.durationMs as number)
        : 0,
      positionMs: Number.isFinite(response.positionMs)
        ? Math.max(0, response.positionMs as number)
        : 0,
      startedAtMs: Number.isFinite(response.startedAtMs)
        ? Math.max(0, response.startedAtMs as number)
        : 0,
      isPlaying: Boolean(response.isPlaying),
      hasAudioSession: Boolean(response.hasAudioSession),
    };
  }

  public async jriverCommand(
    command: "play" | "pause" | "next" | "previous" | "stop" | "seek",
    positionMs?: number,
  ): Promise<boolean> {
    const response = await this.request({
      command: `jriver_${command}`,
      positionMs,
    });
    return response.ok;
  }

  public async wmpCommand(
    command: "play" | "pause" | "next" | "previous" | "stop" | "seek",
    positionMs?: number,
  ): Promise<boolean> {
    const response = await this.request({
      command: `wmp_${command}`,
      positionMs,
    });
    return response.ok;
  }

  public async mediaMonkeyCommand(
    command: "play" | "pause" | "next" | "previous" | "stop" | "seek",
    positionMs?: number,
  ): Promise<boolean> {
    const response = await this.request({
      command: `mediamonkey_${command}`,
      positionMs,
    });
    return response.ok;
  }

  public async command(
    command: "play" | "pause" | "next" | "previous" | "seek",
    id: string,
    positionMs?: number,
  ): Promise<boolean> {
    const response = await this.request({ command, id, positionMs });
    return response.ok;
  }

  public stop(): void {
    this.stopped = true;
    const child = this.child;
    this.inFlightReads.clear();
    if (child) this.handleStopped(child);
    if (child && !child.killed) child.kill();
  }

  // Every timeout restarts the worker, so a MediaMonkey that stopped answering
  // is asked less and less often: 30 s after the second timeout, up to 5 min.
  private delayMediaMonkey(): void {
    this.mediaMonkeyTimeouts++;
    if (this.mediaMonkeyTimeouts < 2) return;
    const delay = 30_000 * 2 ** (this.mediaMonkeyTimeouts - 2);
    this.mediaMonkeyRetryAt = Date.now() + Math.min(delay, 300_000);
  }

  private request(
    payload: Record<string, unknown>,
    timeoutMs = 2500,
    readOnly = false,
  ): Promise<BridgeResponse> {
    if (this.stopped)
      return Promise.resolve({ ok: false, error: "bridge_stopped" });
    if (!readOnly) this.inFlightReads.clear();
    this.initialize();
    const child = this.child;
    if (!child?.stdin.writable) return Promise.resolve({ ok: false });

    const requestId = ++this.requestId;
    const command = String(payload.command);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        if (command === "mediamonkey_status") this.delayMediaMonkey();
        resolve({ ok: false, error: "bridge_timeout" });

        // A legacy COM call (notably MediaMonkey after its process restarts)
        // can block the PowerShell worker indefinitely. Merely timing out the
        // request leaves every later player probe queued behind that call.
        // Recycle only the stuck worker; the next request reconnects to the
        // currently running player through a fresh bridge.
        if (this.child === child) {
          console.warn(
            `[WindowsMediaBridge] Recycling worker after ${command} timed out (${timeoutMs}ms).`,
          );
          this.handleStopped(child);
          if (!child.killed) child.kill();
        }
      }, timeoutMs);
      this.pending.set(requestId, { command, child, resolve, timeout });
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, requestId })}\n`);
      } catch {
        this.handleStopped(child);
        if (!child.killed) child.kill();
      }
    });
  }
}
