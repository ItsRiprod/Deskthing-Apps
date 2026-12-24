import { DeskThing } from "@deskthing/server";
import { SongAbilities, SongData11 } from "@deskthing/types";
import { NowPlaying } from "./nowplayingWrapper";
import type {
  NowPlayingMessage,
  NowPlaying as NowPlayingType,
} from "node-nowplaying";
import {
  clearLocalArtworkCache,
  saveImage,
  saveLocalArtwork,
} from "./imageUtils";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import loudness from "loudness";
import { VlcHttpClient, VlcHttpStatus } from "./vlcHttp";
import { MpcWebClient, MpcStatus, MpcCommand } from "./mpcWeb";
import {
  type JriverMediaStatus,
  type MediaMonkeyStatus,
  type WmpMediaStatus,
  WindowsMediaBridge,
  type WindowsMediaTimeline,
} from "./windowsMediaBridge";

export type PreferredPlayer =
  | "auto"
  | "jriver"
  | "mediamonkey"
  | "vlc"
  | "mpc"
  | "wmp";

type PlayerKind = Exclude<PreferredPlayer, "auto"> | "other";
type MediaSession = {
  id: string;
  message: NowPlayingMessage;
  player: PlayerKind;
  updatedAt: number;
  playingSince: number;
};

const PLAYER_LABELS: Record<PlayerKind, string> = {
  jriver: "JRiver Media Center",
  mediamonkey: "MediaMonkey",
  vlc: "VLC",
  mpc: "MPC",
  wmp: "Windows Media Player",
  other: "Windows",
};

function getAudioHash(songId: string): string {
  return crypto.createHash("sha256").update(songId).digest("hex").slice(0, 16);
}

function identifyPlayer(value: string): PlayerKind {
  const normalized = value.toLowerCase();
  if (/jriver|media[ ._-]?center|mediajukebox/.test(normalized))
    return "jriver";
  if (/media[ ._-]?monkey|songsdb/.test(normalized)) return "mediamonkey";
  if (/videolan|\bvlc\b/.test(normalized)) return "vlc";
  if (/mpc[ ._-]?(?:hc|be)|media[ ._-]?player[ ._-]?classic/.test(normalized))
    return "mpc";
  if (
    /wmplayer|zunemusic|windows[ ._-]?media|microsoft\.media\.player/.test(
      normalized,
    )
  ) {
    return "wmp";
  }
  return "other";
}

/** Only Windows has several sessions; other systems have a single target. */
function nativeTarget(sessionId: string): string | undefined {
  return process.platform === "win32" ? sessionId : undefined;
}

function isBrowserProcess(value: string): boolean {
  return /(?:^|[\\/\s])(?:chrome|msedge|firefox|brave|opera|vivaldi)(?:\.exe)?(?:$|\s)/i.test(
    value.trim(),
  );
}

function getLegacyWindowTitle(value: string): string {
  return getDisplayableTitle(
    value
      .replace(
        /\s+-\s+(VLC media player|MediaMonkey|JRiver Media Center|Windows Media Player)$/i,
        "",
      )
      .replace(
        /\s+-\s+(Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Opera|Vivaldi)$/i,
        "",
      )
      .replace(/\s+-\s+YouTube$/i, ""),
  );
}

function getDisplayableTitle(value: string | undefined): string {
  const title =
    value
      ?.normalize("NFKC")
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim() || "";
  const placeholderKey = title.toLowerCase().replace(/[^a-z]/g, "");
  const isPlaceholder =
    /^(?:nothing|none|unknown|nomedia|notrack|nosong|notitle|noartist|noalbum)+$/.test(
      placeholderKey,
    );
  return isPlaceholder ? "" : title;
}

function getComparableTitle(value: string | undefined): string {
  return getDisplayableTitle(value)
    .replace(/\s+-\s+YouTube$/i, "")
    .replace(/\.(aac|flac|m4a|mkv|mov|mp3|mp4|ogg|wav|webm)$/i, "")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function getSessionTrackKey(message: NowPlayingMessage): string {
  const title = getComparableTitle(message.trackName);
  if (message.id) return `id:${message.id}:title:${title}`;
  if (message.url) return `url:${message.url}:title:${title}`;
  return `title:${title}`;
}

export class MediaStore {
  private static instance: MediaStore;
  private player: NowPlayingType;
  private nowPlayingInfo: NowPlayingMessage | undefined;
  private nowPlayingUsesMilliseconds = false;
  private sessions = new Map<string, MediaSession>();
  private sessionTimelines = new Map<
    string,
    WindowsMediaTimeline & { updatedAt: number }
  >();
  private sessionTimelineTrackKeys = new Map<string, string>();
  private sessionProgressAnchors = new Map<
    string,
    {
      trackKey: string;
      rawPositionMs: number;
      positionMs: number;
      observedAt: number;
      isPlaying: boolean;
    }
  >();
  private browserTimelineRefreshes = new Map<
    string,
    { trackKey: string; attempts: number; lastAttemptAt: number }
  >();
  private sessionSeekTargets = new Map<
    string,
    { positionMs: number; requestedAt: number }
  >();
  private sessionTransportGuards = new Map<
    string,
    {
      positionMs: number;
      observedAt: number;
      isPlaying: boolean;
      candidateSeek?: { positionMs: number; observedAt: number };
      candidateTransport?: { isPlaying: boolean; observedAt: number };
    }
  >();
  // A session Windows stopped listing. node-nowplaying sends no final event
  // when a browser closes, so only these repeated answers can retire it.
  private missingSessions = new Map<
    string,
    { firstAt: number; count: number }
  >();
  private lastAudibleBrowser: { windowHandle: number; at: number } | undefined;
  // Sessions retired because Windows no longer lists them. node-nowplaying can
  // keep sending events for such a session (seen with Firefox after closing a
  // tab); each one would otherwise bring back a Pause button for nothing.
  private retiredSessions = new Map<string, number>();
  private pendingBrowserTrackTransitions = new Map<
    string,
    {
      trackKey: string;
      previousDurationMs: number;
      startedAt: number;
    }
  >();
  private arbitratedSessionId: string | undefined;
  private currentSessionCandidateId: string | undefined;
  private currentSessionCandidateSince = 0;
  private currentSessionCandidateSamples = 0;
  private lastOwnerSwitchAt = 0;
  private ownerControlLockUntil = 0;
  // When the DeskThing paused a browser video, the next Play must resume that
  // same video: a local player that was already playing in the background
  // must not take the screen during the pause lock.
  private pausedByDeskThingAt = 0;
  private selectedSessionId: string | undefined;
  private preferredPlayer: PreferredPlayer = "auto";
  private lastSong: SongData11 | undefined;
  private lastSongSentAt = 0;
  /** The last position asked for, until the player reports a newer one. */
  private lastSeekRequest:
    | { positionMs: number; at: number; songId: string | null }
    | undefined;
  private isSubscribed = false;
  private fallbackTimer: NodeJS.Timeout | null = null;
  private fallbackBusy = false;
  private activeFallback: PlayerKind | undefined;
  private activeFallbackWindowHandle: number | undefined;
  private wmpWasOwner = false;
  private lastLegacyFallback:
    | { process: string; title: string; windowHandle: number }
    | undefined;
  private selectionTimer: NodeJS.Timeout | null = null;
  private selectionBusy = false;
  private vlc = new VlcHttpClient();
  private mpc = new MpcWebClient();
  private lastMpcSendAt = 0;
  private mpcSeekTargetMs: number | undefined;
  private mpcSeekRequestedAt = 0;
  private mpcVariant: MpcStatus["variant"] | undefined;
  private mpcTags = new Map<
    string,
    { title?: string; artist?: string; album?: string } | null
  >();
  private windowsMedia = new WindowsMediaBridge();
  private runningLegacyPlayers = new Set<PlayerKind>();
  private legacyPlaybackStates = new Map<
    PlayerKind,
    { isPlaying: boolean; playingSince: number; trackId?: string }
  >();
  private browserTimelineRecoveries = new Map<
    string,
    {
      trackKey: string;
      promise: Promise<WindowsMediaTimeline | null>;
    }
  >();
  private lifecycleGeneration = 0;
  private mediaIntentGeneration = 0;
  private stopped = false;
  private legacyPlayersUpdatedAt = 0;
  private legacyPlayersRequest: Promise<void> | undefined;
  private activeAudioPlayerCache:
    | {
        value: {
          process: string;
          title: string;
          windowHandle: number;
          peak: number;
        } | null;
        updatedAt: number;
      }
    | undefined;
  private activeAudioPlayerRequest:
    | Promise<{
        process: string;
        title: string;
        windowHandle: number;
        peak: number;
      } | null>
    | undefined;
  private jriverStatusCache:
    | { status: JriverMediaStatus | null; updatedAt: number }
    | undefined;
  private jriverStatusRequest: Promise<JriverMediaStatus | null> | undefined;
  private lastJriverSendAt = 0;
  private jriverSeekTargetMs: number | undefined;
  private jriverSeekRequestedAt = 0;
  private lastVlcSendAt = 0;
  private vlcSeekTargetMs: number | undefined;
  private vlcSeekRequestedAt = 0;
  private vlcProgressAnchor:
    | {
        songId: string;
        rawPositionMs: number;
        positionMs: number;
        observedAt: number;
        isPlaying: boolean;
      }
    | undefined;
  private mediaMonkeyStatusCache:
    | { status: MediaMonkeyStatus | null; updatedAt: number }
    | undefined;
  private mediaMonkeyStatusRequest:
    | Promise<MediaMonkeyStatus | null>
    | undefined;
  private lastMediaMonkeySendAt = 0;
  private mediaMonkeySeekTargetMs: number | undefined;
  private mediaMonkeySeekRequestedAt = 0;
  private mediaMonkeyProgressAnchor:
    | {
        songId: string;
        rawPositionMs: number;
        positionMs: number;
        observedAt: number;
        isPlaying: boolean;
      }
    | undefined;
  private wmpStatusCache:
    | { status: WmpMediaStatus | null; updatedAt: number }
    | undefined;
  private wmpStatusRequest: Promise<WmpMediaStatus | null> | undefined;
  private lastWmpSendAt = 0;
  private wmpSeekTargetMs: number | undefined;
  private wmpSeekRequestedAt = 0;
  private thumbnailCache = new Map<string, string>();
  private pendingVlcArtwork = new Set<string>();
  private legacyArtworkCache = new Map<
    string,
    {
      thumbnail?: string;
      checkedAt: number;
      pending: boolean;
      nativeThumbnail?: string;
      resolvedNativeThumbnail?: string;
    }
  >();
  private pendingVolume: number | null = null;
  private volumeBusy = false;
  private resendRequested = false;
  private cachedVolume = 0;
  private volumeCacheUpdatedAt = 0;
  private volumeCacheRequest: Promise<void> | undefined;

  private constructor() {
    this.player = new NowPlaying(this.handleMessage.bind(this));
  }

  public initializeListeners = async (): Promise<void> => {
    this.lifecycleGeneration++;
    this.stopped = false;
    await this.vlc.initialize();
    this.windowsMedia.initialize();
    if (!this.isSubscribed) {
      await this.player.subscribe();
      this.isSubscribed = true;
    }
    this.refreshVolumeCache();
    this.startFallbackPolling();
  };

  public setPreferredPlayer(player: string | undefined): void {
    const allowed: PreferredPlayer[] = [
      "auto",
      "jriver",
      "mediamonkey",
      "vlc",
      "mpc",
      "wmp",
    ];
    const nextPlayer = allowed.includes(player as PreferredPlayer)
      ? (player as PreferredPlayer)
      : "auto";

    if (nextPlayer !== this.preferredPlayer) {
      this.mediaIntentGeneration++;
      this.arbitratedSessionId = undefined;
      this.resetCurrentSessionCandidate();
    }
    this.preferredPlayer = nextPlayer;

    this.scheduleSessionSelection();
  }

  private async handleMessage(message: NowPlayingMessage): Promise<void> {
    const sessionId =
      message.deviceId ||
      message.device ||
      `anonymous-${getAudioHash(message.trackName || "media")}`;
    const player = identifyPlayer(
      `${message.deviceId || ""} ${message.device || ""}`,
    );
    const retiredCheckedAt = this.retiredSessions.get(sessionId);
    if (retiredCheckedAt !== undefined) {
      // Accept it again only once Windows lists it again (browser reopened).
      if (Date.now() - retiredCheckedAt < 2_000) return;
      this.retiredSessions.set(sessionId, Date.now());
      const timeline = await this.windowsMedia.getTimeline(sessionId);
      if (this.stopped || !timeline || timeline.missing) return;
      this.retiredSessions.delete(sessionId);
    }
    const existing = this.sessions.get(sessionId);
    const trackChanged =
      existing != null &&
      getSessionTrackKey(existing.message) !== getSessionTrackKey(message);
    if (trackChanged) {
      const previousTimeline = this.sessionTimelines.get(sessionId);
      if (isBrowserProcess(sessionId)) {
        this.pendingBrowserTrackTransitions.set(sessionId, {
          trackKey: getSessionTrackKey(message),
          previousDurationMs:
            previousTimeline?.durationMs ||
            (this.selectedSessionId === sessionId
              ? this.nowPlayingInfo?.trackDuration || 0
              : 0),
          startedAt: Date.now(),
        });
      }
      this.sessionTimelines.delete(sessionId);
      this.sessionTimelineTrackKeys.delete(sessionId);
      this.sessionProgressAnchors.delete(sessionId);
      this.browserTimelineRefreshes.delete(sessionId);
      this.sessionSeekTargets.delete(sessionId);
      this.sessionTransportGuards.delete(sessionId);
    }
    const playingSince = message.isPlaying
      ? existing?.message.isPlaying && !trackChanged
        ? existing.playingSince || Date.now()
        : Date.now()
      : 0;
    if (existing && existing.message.isPlaying !== message.isPlaying) {
      // A new native Play/Pause event supersedes the previous timeline state.
      // Retain the same track's duration during Firefox's temporary 0/0
      // responses; only invalidate freshness and replace the playback state.
      const cached = this.sessionTimelines.get(sessionId);
      if (cached)
        this.sessionTimelines.set(sessionId, {
          ...cached,
          isPlaying: message.isPlaying,
          updatedAt: 0,
        });
      if (message.isPlaying && this.selectedSessionId !== sessionId)
        this.sessionTransportGuards.delete(sessionId);
    }
    this.missingSessions.delete(sessionId);
    this.sessions.set(sessionId, {
      id: sessionId,
      message: { ...message },
      player,
      updatedAt: Date.now(),
      playingSince,
    });

    this.scheduleSessionSelection();
  }

  private scheduleSessionSelection(): void {
    if (this.selectionTimer) clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      this.selectionTimer = null;
      void this.activateSelectedSession();
    }, 120);
  }

  private async activateSelectedSession(): Promise<void> {
    // The periodic fallback pass decides the same owner. Running both at once
    // let an older result overwrite a newer decision (owner flicker).
    if (this.selectionBusy || this.fallbackBusy) {
      this.scheduleSessionSelection();
      return;
    }

    this.selectionBusy = true;
    try {
      await this.refreshRunningLegacyPlayers();
      await this.refreshLegacyPlaybackStates();
      await this.considerWindowsCurrentSession();
      const selected = this.selectSession();
      if (await this.tryActivatePlayingVlc(selected)) return;
      if (await this.tryActivateJriverFallback(selected)) return;
      if (await this.tryActivateMediaMonkeyFallback(selected)) return;
      if (await this.tryActivateWmpFallback(selected)) return;
      if (await this.tryActivateAudibleBrowser(selected)) return;
      if (!selected) {
        await this.refreshFallbackPlayer(true);
        return;
      }

      await this.refreshSessionTimeline(selected);
      if (!this.sessions.has(selected.id)) return;

      // Firefox publishes the next YouTube title before replacing the previous
      // video's completed timeline. Keep the completed item visible until the
      // new duration and position arrive together, so the client never pairs a
      // new title with the old video's full progress bar.
      if (this.pendingBrowserTrackTransitions.has(selected.id)) return;

      // VLC publishes an incomplete Windows media session on some versions.
      // Keep it for active-player arbitration, but use VLC's local API for
      // display and commands so seek and progress remain reliable.
      const vlcStatus = await this.vlc.getStatus();
      if (
        vlcStatus &&
        this.isVlcSession(selected, vlcStatus) &&
        (await this.activateVlcFallback(vlcStatus, selected.id))
      )
        return;

      await this.activateSession(selected);
    } finally {
      this.selectionBusy = false;
    }
  }

  private selectSession(): MediaSession | undefined {
    let candidates = [...this.sessions.values()]
      .filter((session) =>
        Boolean(getDisplayableTitle(session.message.trackName)),
      )
      .filter((session) => {
        const isLegacyPlayer = ["jriver", "mediamonkey", "wmp"].includes(
          session.player,
        );
        // GSMTC can retain a legacy player's last session after its process
        // exits. It must not hide the next real player merely because the stale
        // session still says Playing.
        return !isLegacyPlayer || this.runningLegacyPlayers.has(session.player);
      });

    if (this.preferredPlayer !== "auto") {
      candidates = candidates.filter(
        (session) => session.player === this.preferredPlayer,
      );
    }

    const current = this.arbitratedSessionId
      ? candidates.find((session) => session.id === this.arbitratedSessionId)
      : undefined;
    const playing = candidates
      .filter((session) => session.message.isPlaying)
      .sort((left, right) => right.playingSince - left.playingSince);

    if (current) {
      const newlyStarted = playing.find(
        (session) =>
          session.id !== current.id &&
          session.playingSince > current.playingSince &&
          session.playingSince > this.lastOwnerSwitchAt,
      );
      if (newlyStarted) {
        this.arbitratedSessionId = newlyStarted.id;
        return newlyStarted;
      }
      // Repeated Playing updates do not represent a new playback start. Keep
      // the selected reader unless another reader actually starts or resumes;
      // Pause followed by Play must still target this same reader.
      const currentIsPlaying =
        this.sessionTimelines.get(current.id)?.isPlaying ??
        current.message.isPlaying;
      const pausedOwnerMayYield =
        !currentIsPlaying && Date.now() >= this.ownerControlLockUntil;
      const sustainedChallenger = pausedOwnerMayYield
        ? playing.find(
            (session) =>
              session.id !== current.id &&
              session.playingSince > 0 &&
              Date.now() - session.playingSince >= 1_500,
          )
        : undefined;
      if (sustainedChallenger) {
        this.arbitratedSessionId = sustainedChallenger.id;
        return sustainedChallenger;
      }
      return current;
    }

    return (
      playing[0] ||
      candidates.sort((left, right) => right.updatedAt - left.updatedAt)[0]
    );
  }

  private resetCurrentSessionCandidate(): void {
    this.currentSessionCandidateId = undefined;
    this.currentSessionCandidateSince = 0;
    this.currentSessionCandidateSamples = 0;
  }

  private async considerWindowsCurrentSession(): Promise<void> {
    if (process.platform !== "win32" || this.preferredPlayer !== "auto") {
      this.resetCurrentSessionCandidate();
      return;
    }

    const current = await this.windowsMedia.getCurrentSession();
    if (
      !current ||
      !current.isPlaying ||
      current.id === this.selectedSessionId
    ) {
      this.resetCurrentSessionCandidate();
      return;
    }

    const candidate = this.sessions.get(current.id);
    if (!candidate || !getDisplayableTitle(candidate.message.trackName)) {
      this.resetCurrentSessionCandidate();
      return;
    }

    const now = Date.now();
    if (this.currentSessionCandidateId !== current.id) {
      this.currentSessionCandidateId = current.id;
      this.currentSessionCandidateSince = now;
      this.currentSessionCandidateSamples = 1;
      return;
    }

    this.currentSessionCandidateSamples += 1;
    const stableFor = now - this.currentSessionCandidateSince;
    if (
      !candidate.message.isPlaying &&
      this.currentSessionCandidateSamples >= 2 &&
      stableFor >= 500
    ) {
      // Browsers can resume without emitting another metadata callback. Only
      // treat this as a new Play after Windows current-session and its exact
      // timeline agree across polls, rather than relying on audible loudness.
      const timeline = await this.windowsMedia.getTimeline(candidate.id);
      if (timeline?.isPlaying) {
        candidate.message.isPlaying = true;
        candidate.playingSince = now;
        candidate.updatedAt = now;
        const cached = this.sessionTimelines.get(candidate.id);
        if (cached)
          this.sessionTimelines.set(candidate.id, {
            ...cached,
            isPlaying: true,
            updatedAt: 0,
          });
        this.sessionTransportGuards.delete(candidate.id);
      }
      this.resetCurrentSessionCandidate();
      return;
    }
    if (!candidate.message.isPlaying) return;
    if (candidate.playingSince <= this.lastOwnerSwitchAt) {
      this.resetCurrentSessionCandidate();
      return;
    }
    const ownerCooldownElapsed = now - this.lastOwnerSwitchAt >= 8_000;
    if (
      this.currentSessionCandidateSamples >= 2 &&
      stableFor >= 1_500 &&
      ownerCooldownElapsed
    ) {
      this.arbitratedSessionId = current.id;
      this.resetCurrentSessionCandidate();
    }
  }

  private async activateSession(session: MediaSession): Promise<void> {
    if (this.stopped) return;
    const timeline = this.sessionTimelines.get(session.id);
    const candidateIsPlaying = timeline?.isPlaying ?? session.message.isPlaying;
    const ownerPlayer =
      this.activeFallback ||
      (this.selectedSessionId
        ? this.sessions.get(this.selectedSessionId)?.player
        : undefined);
    const ownerStillAvailable =
      !ownerPlayer ||
      !["jriver", "mediamonkey", "wmp"].includes(ownerPlayer) ||
      this.runningLegacyPlayers.has(ownerPlayer);
    if (
      !candidateIsPlaying &&
      this.nowPlayingInfo?.isPlaying === true &&
      ownerStillAvailable &&
      ((this.activeFallback && session.player !== this.activeFallback) ||
        (this.selectedSessionId && session.id !== this.selectedSessionId))
    ) {
      // A delayed browser callback may claim Playing while its freshly read
      // Windows timeline already says Paused. Do not publish that paused tab
      // over the playing reader, including its incomplete native 0/0 session
      // while the richer dedicated adapter is still responding.
      session.message.isPlaying = false;
      session.playingSince = 0;
      this.arbitratedSessionId = this.selectedSessionId;
      return;
    }
    const playingLegacyFallback =
      this.activeFallback != null &&
      ["jriver", "mediamonkey", "wmp"].includes(this.activeFallback) &&
      (this.legacyPlaybackStates.get(this.activeFallback)?.isPlaying ??
        this.nowPlayingInfo?.isPlaying) === true;
    const legacyPlayingSince = this.activeFallback
      ? (this.legacyPlaybackStates.get(this.activeFallback)?.playingSince ??
        this.lastOwnerSwitchAt)
      : 0;
    if (
      playingLegacyFallback &&
      session.player !== this.activeFallback &&
      (!candidateIsPlaying || session.playingSince <= legacyPlayingSince)
    ) {
      // A browser probe started before the legacy player's latest status can
      // finish after JRiver, MediaMonkey or WMP has already taken ownership.
      // Never let that stale asynchronous result flash over a confirmed local
      // player that is still playing.
      return;
    }
    this.wmpWasOwner = session.player === "wmp";
    const message = { ...session.message };
    if (isBrowserProcess(session.id)) {
      message.trackName = getLegacyWindowTitle(message.trackName);
    }
    const sameRichLegacyFallback =
      this.activeFallback === session.player &&
      ["jriver", "mediamonkey", "wmp"].includes(session.player) &&
      (this.nowPlayingInfo?.trackDuration || 0) > 0 &&
      getComparableTitle(this.nowPlayingInfo?.trackName) ===
        getComparableTitle(message.trackName) &&
      (!timeline || timeline.durationMs <= 0);
    if (sameRichLegacyFallback) {
      // Legacy players can publish a second, incomplete GSMTC session (0 / 0)
      // just after Pause. Their dedicated bridge still owns the same track and
      // has the exact timeline, so an overlapping selection pass must not
      // replace that richer payload with the empty native one.
      return;
    }
    if (timeline) {
      const wasPlaying = session.message.isPlaying;
      // Some browsers expose playback state through GSMTC but report a 0 / 0
      // timeline for YouTube. Keep the valid node-nowplaying duration and
      // position in that case, as the local audio app did before timeline
      // arbitration was added.
      if (timeline.durationMs > 0) {
        message.trackDuration = timeline.durationMs;
        message.trackProgress = Math.min(
          timeline.positionMs,
          timeline.durationMs,
        );
      }
      message.isPlaying = timeline.isPlaying;
      session.message.isPlaying = timeline.isPlaying;
      session.playingSince = timeline.isPlaying
        ? wasPlaying
          ? session.playingSince || Date.now()
          : Date.now()
        : 0;
    }
    if (this.selectedSessionId !== session.id || this.activeFallback != null)
      this.lastOwnerSwitchAt = Date.now();
    this.arbitratedSessionId = session.id;
    this.selectedSessionId = session.id;
    this.activeFallback = undefined;
    this.activeFallbackWindowHandle = undefined;
    this.nowPlayingUsesMilliseconds = Boolean(
      timeline && timeline.durationMs > 0,
    );

    if (message.thumbnail && !message.thumbnail.startsWith("deskthing://")) {
      const thumbnailKey = getAudioHash(message.thumbnail);
      const cachedThumbnail = this.thumbnailCache.get(thumbnailKey);
      if (cachedThumbnail) {
        message.thumbnail = cachedThumbnail;
      } else {
        message.thumbnail = await saveImage(message.thumbnail, thumbnailKey);
        if (message.thumbnail)
          this.thumbnailCache.set(thumbnailKey, message.thumbnail);
        if (this.thumbnailCache.size > 32) {
          const oldestKey = this.thumbnailCache.keys().next().value;
          if (oldestKey) this.thumbnailCache.delete(oldestKey);
        }
      }
    }

    if (
      this.stopped ||
      this.selectedSessionId !== session.id ||
      this.activeFallback != null
    )
      return;
    this.nowPlayingInfo = message;
    await this.parseAndSendData();
  }

  private startFallbackPolling(): void {
    if (process.platform !== "win32" || this.fallbackTimer) return;
    this.scheduleFallbackPoll(0);
  }

  private scheduleFallbackPoll(delayMs: number): void {
    if (!this.isSubscribed || this.fallbackTimer) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null;
      void this.runFallbackPoll();
    }, delayMs);
  }

  private async runFallbackPoll(): Promise<void> {
    await this.refreshFallbackPlayer();
    if (!this.isSubscribed) return;

    // Exact timelines need a quick refresh while media is active. With no
    // active owner, one check per second is sufficient and lets the PC idle.
    const hasActiveMedia = Boolean(
      this.selectedSessionId ||
      this.activeFallback ||
      this.lastSong?.is_playing,
    );
    const hasOpenLegacyPlayer = this.runningLegacyPlayers.size > 0;
    this.scheduleFallbackPoll(
      hasActiveMedia ? 200 : hasOpenLegacyPlayer ? 500 : 2000,
    );
  }

  private async refreshRunningLegacyPlayers(force = false): Promise<void> {
    if (process.platform !== "win32") return;

    const now = Date.now();
    if (
      !force &&
      this.legacyPlayersUpdatedAt > 0 &&
      now - this.legacyPlayersUpdatedAt < 1000
    ) {
      return;
    }
    if (this.legacyPlayersRequest) {
      await this.legacyPlayersRequest;
      return;
    }

    this.legacyPlayersRequest = this.windowsMedia
      .getRunningLegacyPlayers()
      .then((players) => {
        this.runningLegacyPlayers = new Set(
          players.filter((player): player is PlayerKind =>
            ["jriver", "mediamonkey", "wmp"].includes(player),
          ),
        );
        this.legacyPlayersUpdatedAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => {
        this.legacyPlayersRequest = undefined;
      });
    await this.legacyPlayersRequest;
  }

  private rememberLegacyPlayback(
    player: PlayerKind,
    status: { isPlaying: boolean; id?: string } | null,
  ): void {
    // A transient unavailable probe is not a Pause. Otherwise recovery would
    // invent a fresh Play event and steal the currently selected reader.
    if (!status) return;
    const previous = this.legacyPlaybackStates.get(player);
    const isPlaying = status.isPlaying;
    const trackChanged =
      previous?.trackId && status.id && previous.trackId !== status.id;
    this.legacyPlaybackStates.set(player, {
      isPlaying,
      playingSince: isPlaying
        ? previous?.isPlaying && !trackChanged
          ? previous.playingSince
          : Date.now()
        : previous?.playingSince || 0,
      trackId: status.id ?? previous?.trackId,
    });
  }

  private async refreshLegacyPlaybackStates(): Promise<void> {
    // Observe every open reader, including those in the background. Otherwise
    // an early return for the current owner hides another reader's Play event.
    for (const player of this.legacyPlaybackStates.keys()) {
      if (!this.runningLegacyPlayers.has(player))
        this.rememberLegacyPlayback(player, { isPlaying: false });
    }
    await Promise.all([
      this.runningLegacyPlayers.has("jriver") ? this.getJriverStatus() : null,
      this.runningLegacyPlayers.has("mediamonkey")
        ? this.getMediaMonkeyStatus()
        : null,
      this.runningLegacyPlayers.has("wmp") ? this.getWmpStatus() : null,
    ]);
  }

  private pausedNativeOwnerHolds(player: PlayerKind): boolean {
    if (
      this.preferredPlayer !== "auto" ||
      this.activeFallback ||
      !this.selectedSessionId ||
      !this.sessions.has(this.selectedSessionId) ||
      this.pausedByDeskThingAt === 0 ||
      Date.now() >= this.ownerControlLockUntil
    )
      return false;
    // A reader started or resumed after that Pause is a new choice: it wins.
    const since = this.legacyPlaybackStates.get(player)?.playingSince || 0;
    return since <= this.pausedByDeskThingAt;
  }

  private hasNewerPlayingOwner(
    player: PlayerKind,
    nativeSession?: MediaSession,
  ): boolean {
    const playingSince =
      this.legacyPlaybackStates.get(player)?.playingSince || 0;
    if (
      nativeSession &&
      nativeSession.player !== player &&
      (this.sessionTimelines.get(nativeSession.id)?.isPlaying ??
        nativeSession.message.isPlaying) &&
      nativeSession.playingSince > playingSince
    )
      return true;
    return [...this.legacyPlaybackStates].some(
      ([other, state]) =>
        other !== player &&
        state.isPlaying &&
        state.playingSince > playingSince,
    );
  }

  private async getActiveAudioPlayer(): Promise<{
    process: string;
    title: string;
    windowHandle: number;
    peak: number;
  } | null> {
    const now = Date.now();
    if (
      this.activeAudioPlayerCache &&
      now - this.activeAudioPlayerCache.updatedAt < 250
    ) {
      return this.activeAudioPlayerCache.value;
    }
    if (this.activeAudioPlayerRequest) return this.activeAudioPlayerRequest;

    this.activeAudioPlayerRequest = this.windowsMedia
      .getActiveAudioPlayer()
      .then((reported) => {
        const value = this.ignoreSilentBrowser(reported);
        this.activeAudioPlayerCache = { value, updatedAt: Date.now() };
        return value;
      })
      .finally(() => {
        this.activeAudioPlayerRequest = undefined;
      });
    return this.activeAudioPlayerRequest;
  }

  /**
   * A browser page can keep a silent audio stream open for hours (seen with an
   * ordinary forum tab in Chrome). Without its own media session, only real
   * sound proves playback; a short hold covers quiet passages of real media.
   */
  private ignoreSilentBrowser<
    T extends { process: string; windowHandle: number; peak: number },
  >(player: T | null): T | null {
    if (!player || !isBrowserProcess(player.process)) return player;
    const now = Date.now();
    if (player.peak > 0.0001) {
      this.lastAudibleBrowser = { windowHandle: player.windowHandle, at: now };
      return player;
    }
    const recent = this.lastAudibleBrowser;
    return recent?.windowHandle === player.windowHandle &&
      now - recent.at < 5_000
      ? player
      : null;
  }

  private async refreshFallbackPlayer(fromSelection = false): Promise<void> {
    if (this.fallbackBusy || (this.selectionBusy && !fromSelection)) return;
    this.fallbackBusy = true;
    try {
      await this.refreshRunningLegacyPlayers();
      await this.refreshLegacyPlaybackStates();
      await this.considerWindowsCurrentSession();
      const nativeSession = this.selectSession();
      if (await this.tryActivatePlayingVlc(nativeSession)) return;
      if (await this.tryActivatePlayingMpc(nativeSession)) return;
      if (await this.tryActivateJriverFallback(nativeSession)) return;
      if (await this.tryActivateMediaMonkeyFallback(nativeSession)) return;
      if (await this.tryActivateWmpFallback(nativeSession)) return;
      if (await this.tryActivateAudibleBrowser(nativeSession)) return;
      if (this.preferredPlayer === "auto" || this.preferredPlayer === "vlc") {
        const vlcStatus = await this.vlc.getStatus();
        if (
          vlcStatus &&
          (!nativeSession || this.isVlcSession(nativeSession, vlcStatus)) &&
          (await this.activateVlcFallback(vlcStatus, nativeSession?.id))
        )
          return;
      }
      // A paused MPC stays the command target, as a paused VLC does.
      if (
        !nativeSession &&
        (this.preferredPlayer === "auto" || this.preferredPlayer === "mpc")
      ) {
        const mpcStatus = await this.mpc.getStatus();
        if (mpcStatus && (await this.activateMpcFallback(mpcStatus))) return;
      }

      // A paused session remains the command target. Otherwise an unrelated
      // browser video that is still playing takes over immediately after Pause
      // and the following Play command can no longer resume the same media.
      if (nativeSession) {
        await this.refreshSessionTimeline(nativeSession, true);
        if (!this.sessions.has(nativeSession.id)) return;
        if (this.pendingBrowserTrackTransitions.has(nativeSession.id)) return;
        await this.activateSession(nativeSession);
        return;
      }

      const fallback = await this.queryWindowsPlayer();
      if (!fallback) {
        // Windows removes WMP's native media and audio sessions as soon as it
        // pauses. Keep the last verified WMP owner on screen while the WMP
        // process is still open; the dedicated bridge will refresh it when
        // playback resumes or the track changes.
        if (
          this.wmpWasOwner &&
          this.runningLegacyPlayers.has("wmp") &&
          this.nowPlayingInfo?.trackName
        ) {
          this.nowPlayingInfo.isPlaying = false;
          await this.parseAndSendData();
          return;
        }
        await this.clearActiveMedia();
        return;
      }

      const fallbackKind = identifyPlayer(fallback.process);
      await this.activateLegacyFallback(fallback, fallbackKind);
    } finally {
      this.fallbackBusy = false;
    }
  }

  private findBrowserSession(processName: string): MediaSession | undefined {
    const processKey = processName.toLowerCase().replace(/\.exe$/, "");
    const browserSessions = [...this.sessions.values()]
      .filter((session) => {
        if (session.player !== "other") return false;
        const source =
          `${session.id} ${session.message.deviceId || ""} ${session.message.device || ""}`.toLowerCase();
        return source.includes(processKey);
      })
      .filter((session) =>
        Boolean(getDisplayableTitle(session.message.trackName)),
      )
      .sort((left, right) => {
        if (left.message.isPlaying !== right.message.isPlaying) {
          return left.message.isPlaying ? -1 : 1;
        }
        return right.updatedAt - left.updatedAt;
      });
    return browserSessions[0];
  }

  private async tryActivateAudibleBrowser(
    nativeSession?: MediaSession,
  ): Promise<boolean> {
    if (process.platform !== "win32" || this.preferredPlayer !== "auto") {
      return false;
    }
    const audiblePlayer = await this.getActiveAudioPlayer();
    if (!audiblePlayer || !isBrowserProcess(audiblePlayer.process))
      return false;
    if (
      nativeSession &&
      nativeSession.player !== "other" &&
      audiblePlayer.peak <= 0.0001
    ) {
      return false;
    }

    const browserSession =
      this.findBrowserSession(audiblePlayer.process) ||
      (nativeSession?.player === "other" ? nativeSession : undefined);
    if (browserSession) {
      if (
        nativeSession &&
        nativeSession.id !== browserSession.id &&
        nativeSession.message.isPlaying &&
        nativeSession.playingSince > browserSession.playingSince
      )
        return false;
      await this.refreshSessionTimeline(browserSession, true);
      if (!this.sessions.has(browserSession.id)) return true;
      if (this.pendingBrowserTrackTransitions.has(browserSession.id))
        return true;
      await this.activateSession(browserSession);
      return true;
    }

    const title = getLegacyWindowTitle(audiblePlayer.title);
    if (!title) return false;
    await this.activateLegacyFallback({ ...audiblePlayer, title }, "other");
    return true;
  }

  private async activateLegacyFallback(
    fallback: { process: string; title: string; windowHandle: number },
    fallbackKind: PlayerKind,
  ): Promise<void> {
    this.wmpWasOwner = fallbackKind === "wmp";
    this.selectedSessionId = undefined;
    this.arbitratedSessionId = undefined;
    this.resetCurrentSessionCandidate();
    this.activeFallback = fallbackKind;
    this.activeFallbackWindowHandle = fallback.windowHandle;
    this.nowPlayingUsesMilliseconds = false;
    this.nowPlayingInfo = {
      trackName: fallback.title,
      isPlaying: true,
      canFastForward: false,
      canSkip: true,
      canLike: false,
      canChangeVolume: true,
      canSetOutput: false,
      volume: this.getCachedVolume(),
      device: PLAYER_LABELS[fallbackKind],
      deviceId: `fallback:${fallback.process}`,
    };
    await this.parseAndSendData();
  }

  private async getJriverStatus(): Promise<JriverMediaStatus | null> {
    const now = Date.now();
    const cached = this.jriverStatusCache;
    if (
      !this.jriverStatusRequest &&
      (!cached || now - cached.updatedAt >= 100)
    ) {
      this.jriverStatusRequest = this.windowsMedia
        .getJriverStatus()
        .then((status) => {
          this.rememberLegacyPlayback("jriver", status);
          this.jriverStatusCache = { status, updatedAt: Date.now() };
          return status;
        })
        .catch(() => null)
        .finally(() => {
          this.jriverStatusRequest = undefined;
        });
    }

    // A slow or unavailable player probe must never delay the active reader.
    return cached && now - cached.updatedAt < 1500 ? cached.status : null;
  }

  private async tryActivateJriverFallback(
    nativeSession?: MediaSession,
  ): Promise<boolean> {
    if (
      process.platform !== "win32" ||
      (this.preferredPlayer !== "auto" && this.preferredPlayer !== "jriver")
    ) {
      return false;
    }
    if (!this.runningLegacyPlayers.has("jriver")) return false;

    const status = await this.getJriverStatus();
    if (!status?.title || !status.hasAudioSession) return false;

    const nativeIsPlaying = nativeSession
      ? (this.sessionTimelines.get(nativeSession.id)?.isPlaying ??
        nativeSession.message.isPlaying)
      : false;
    const keepPausedOwner =
      this.activeFallback === "jriver" &&
      (Date.now() < this.ownerControlLockUntil || !nativeIsPlaying);
    if (
      this.preferredPlayer === "auto" &&
      (this.pausedNativeOwnerHolds("jriver") ||
        this.hasNewerPlayingOwner("jriver", nativeSession))
    ) {
      return false;
    }
    if (
      !status.isPlaying &&
      this.preferredPlayer !== "jriver" &&
      !keepPausedOwner
    ) {
      return false;
    }

    await this.activateJriverFallback(status);
    return true;
  }

  private async activateJriverFallback(
    status: JriverMediaStatus,
  ): Promise<void> {
    if (!this.legacyPlaybackStates.has("jriver"))
      this.rememberLegacyPlayback("jriver", status);
    this.wmpWasOwner = false;
    if (this.activeFallback !== "jriver") {
      this.lastOwnerSwitchAt = Date.now();
      this.resetCurrentSessionCandidate();
    }
    this.selectedSessionId = undefined;
    this.arbitratedSessionId = undefined;
    this.activeFallback = "jriver";
    this.activeFallbackWindowHandle = undefined;
    this.nowPlayingUsesMilliseconds = true;
    const songId = `jriver:${status.id}`;
    const now = Date.now();
    // JRiver's automation answers before its position moves: hold the
    // requested position briefly so the bar does not jump back and forth.
    const seekPending =
      this.jriverSeekTargetMs != null &&
      now - this.jriverSeekRequestedAt < 1500 &&
      Math.abs(status.positionMs - this.jriverSeekTargetMs) >= 1500;
    if (this.jriverSeekTargetMs != null && !seekPending) {
      this.jriverSeekTargetMs = undefined;
      this.jriverSeekRequestedAt = 0;
    }
    const positionMs = seekPending
      ? (this.jriverSeekTargetMs as number)
      : status.positionMs;
    this.nowPlayingInfo = {
      id: songId,
      trackName: getDisplayableTitle(status.title),
      album: getDisplayableTitle(status.album) || undefined,
      artist: getDisplayableTitle(status.artist)
        ? [getDisplayableTitle(status.artist)]
        : undefined,
      isPlaying: status.isPlaying,
      trackDuration: status.durationMs > 0 ? status.durationMs : undefined,
      trackProgress:
        status.durationMs > 0
          ? Math.min(positionMs, status.durationMs)
          : undefined,
      canFastForward: true,
      canSkip: true,
      canLike: false,
      canChangeVolume: true,
      canSetOutput: false,
      volume: this.getCachedVolume(),
      device: PLAYER_LABELS.jriver,
      deviceId: "fallback:jriver:local",
    };
    const shouldSend =
      this.lastSong?.id !== songId ||
      this.lastSong?.is_playing !== status.isPlaying ||
      now - this.lastJriverSendAt >= 500;
    if (shouldSend) {
      this.lastJriverSendAt = now;
      await this.parseAndSendData();
    }
  }

  /** VLC publishes its cached cover as a file:// URL in the track metadata. */
  private getVlcArtwork(
    artworkUrl: string | undefined,
    songId: string,
  ): string | undefined {
    if (!artworkUrl) return undefined;
    const key = getAudioHash(artworkUrl);
    const cached = this.thumbnailCache.get(key);
    if (cached) return cached;
    if (!this.pendingVlcArtwork.has(key)) {
      this.pendingVlcArtwork.add(key);
      void saveImage(artworkUrl, key)
        .then(async (thumbnail) => {
          if (!thumbnail) return;
          this.thumbnailCache.set(key, thumbnail);
          while (this.thumbnailCache.size > 32) {
            this.thumbnailCache.delete(
              this.thumbnailCache.keys().next().value!,
            );
          }
          if (
            this.activeFallback === "vlc" &&
            this.nowPlayingInfo?.id === songId
          ) {
            this.nowPlayingInfo.thumbnail = thumbnail;
            await this.parseAndSendData();
          }
        })
        .catch(() => undefined)
        .finally(() => this.pendingVlcArtwork.delete(key));
    }
    return undefined;
  }

  private getLegacyArtwork(
    player: "mediamonkey" | "wmp" | "mpc",
    status: Pick<MediaMonkeyStatus, "id" | "title" | "album" | "artist">,
    songId: string,
    nativeSessionId?: string,
  ): string | undefined {
    const native = nativeSessionId
      ? this.sessions.get(nativeSessionId)
      : undefined;
    // A thumbnail from another track of the same player must never leak across
    // a track transition while native metadata catches up with direct status.
    const matchingNative =
      native?.player === player &&
      getComparableTitle(native.message.trackName) ===
        getComparableTitle(status.title) &&
      getComparableTitle(native.message.album) ===
        getComparableTitle(status.album) &&
      getComparableTitle(native.message.artist?.[0]) ===
        getComparableTitle(status.artist);
    const nativeThumbnail = matchingNative
      ? native.message.thumbnail
      : undefined;
    let entry = this.legacyArtworkCache.get(songId);
    if (!entry) {
      entry = { checkedAt: 0, pending: false };
      this.legacyArtworkCache.set(songId, entry);
      while (this.legacyArtworkCache.size > 32) {
        this.legacyArtworkCache.delete(
          this.legacyArtworkCache.keys().next().value!,
        );
      }
    }
    if (nativeThumbnail && entry.resolvedNativeThumbnail === nativeThumbnail)
      return entry.thumbnail;
    if (
      !entry.pending &&
      (Date.now() - entry.checkedAt >= 5000 ||
        (nativeThumbnail && nativeThumbnail !== entry.nativeThumbnail))
    ) {
      entry.checkedAt = Date.now();
      entry.pending = true;
      entry.nativeThumbnail = nativeThumbnail;
      const currentEntry = entry;
      const resolve = async () => {
        let thumbnail: string | undefined;
        if (nativeThumbnail) {
          thumbnail = /^(?:deskthing:\/\/|\/resource\/image\/)/.test(
            nativeThumbnail,
          )
            ? nativeThumbnail
            : await saveImage(nativeThumbnail, getAudioHash(nativeThumbnail));
        }
        if (this.legacyArtworkCache.get(songId) !== currentEntry) return;
        currentEntry.resolvedNativeThumbnail = thumbnail
          ? nativeThumbnail
          : undefined;
        return (
          thumbnail ||
          (await saveLocalArtwork(
            status.id,
            `local-${getAudioHash(status.id)}`,
          ))
        );
      };
      void resolve()
        .then(async (thumbnail) => {
          if (this.legacyArtworkCache.get(songId) !== currentEntry) return;
          const changed = currentEntry.thumbnail !== thumbnail;
          currentEntry.thumbnail = thumbnail;
          if (
            changed &&
            this.activeFallback === player &&
            this.nowPlayingInfo?.id === songId
          ) {
            this.nowPlayingInfo.thumbnail = thumbnail;
            await this.parseAndSendData();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          currentEntry.pending = false;
        });
    }
    return entry.thumbnail;
  }

  private async getMediaMonkeyStatus(): Promise<MediaMonkeyStatus | null> {
    const now = Date.now();
    const cached = this.mediaMonkeyStatusCache;
    if (
      !this.mediaMonkeyStatusRequest &&
      (!cached || now - cached.updatedAt >= 100)
    ) {
      this.mediaMonkeyStatusRequest = this.windowsMedia
        .getMediaMonkeyStatus()
        .then((status) => {
          this.rememberLegacyPlayback("mediamonkey", status);
          this.mediaMonkeyStatusCache = { status, updatedAt: Date.now() };
          return status;
        })
        .catch(() => null)
        .finally(() => {
          this.mediaMonkeyStatusRequest = undefined;
        });
    }

    return cached && now - cached.updatedAt < 1500 ? cached.status : null;
  }

  private async tryActivateMediaMonkeyFallback(
    nativeSession?: MediaSession,
  ): Promise<boolean> {
    if (
      process.platform !== "win32" ||
      (this.preferredPlayer !== "auto" &&
        this.preferredPlayer !== "mediamonkey")
    ) {
      return false;
    }
    if (!this.runningLegacyPlayers.has("mediamonkey")) return false;

    const status = await this.getMediaMonkeyStatus();
    if (!status?.title) return false;

    const nativeMatches = nativeSession?.player === "mediamonkey";
    const nativeIsPlaying = nativeSession
      ? (this.sessionTimelines.get(nativeSession.id)?.isPlaying ??
        nativeSession.message.isPlaying)
      : false;
    let keepPausedOwner =
      this.activeFallback === "mediamonkey" &&
      (Date.now() < this.ownerControlLockUntil || !nativeIsPlaying);

    // VLC does not always expose a Windows media session. When MediaMonkey is
    // merely paused, use VLC's direct local status to let an actual VLC
    // playback take ownership instead of keeping MediaMonkey forever.
    if (
      keepPausedOwner &&
      !status.isPlaying &&
      this.preferredPlayer === "auto" &&
      !nativeIsPlaying
    ) {
      const vlcStatus = await this.vlc.getStatus();
      if (vlcStatus?.state === "playing") keepPausedOwner = false;
      else if ((await this.mpc.getStatus())?.state === 2)
        keepPausedOwner = false;
    }

    if (
      this.preferredPlayer === "auto" &&
      (this.pausedNativeOwnerHolds("mediamonkey") ||
        this.hasNewerPlayingOwner("mediamonkey", nativeSession))
    ) {
      return false;
    }
    if (!status.isPlaying && !keepPausedOwner) return false;

    await this.activateMediaMonkeyFallback(
      status,
      nativeMatches ? nativeSession?.id : undefined,
    );
    return true;
  }

  private async activateMediaMonkeyFallback(
    status: MediaMonkeyStatus,
    nativeSessionId?: string,
  ): Promise<void> {
    if (!this.legacyPlaybackStates.has("mediamonkey"))
      this.rememberLegacyPlayback("mediamonkey", status);
    this.wmpWasOwner = false;
    if (this.activeFallback !== "mediamonkey") {
      this.lastOwnerSwitchAt = Date.now();
      this.resetCurrentSessionCandidate();
    }
    this.arbitratedSessionId = nativeSessionId;
    this.selectedSessionId = undefined;
    this.activeFallback = "mediamonkey";
    this.activeFallbackWindowHandle = undefined;
    this.nowPlayingUsesMilliseconds = true;

    if (nativeSessionId) {
      const nativeSession = this.sessions.get(nativeSessionId);
      if (nativeSession) {
        const wasPlaying = nativeSession.message.isPlaying;
        nativeSession.message.isPlaying = status.isPlaying;
        nativeSession.playingSince = status.isPlaying
          ? wasPlaying
            ? nativeSession.playingSince || Date.now()
            : Date.now()
          : 0;
      }
    }

    const songId = `mediamonkey:${getAudioHash(status.id)}`;
    const now = Date.now();
    const rawPositionMs =
      status.durationMs > 0
        ? Math.min(status.positionMs, status.durationMs)
        : status.positionMs;
    const seekConfirmationPending =
      this.mediaMonkeySeekTargetMs != null &&
      now - this.mediaMonkeySeekRequestedAt < 3_000 &&
      Math.abs(rawPositionMs - this.mediaMonkeySeekTargetMs) >= 1_500;
    if (
      this.mediaMonkeySeekTargetMs != null &&
      (!seekConfirmationPending ||
        now - this.mediaMonkeySeekRequestedAt >= 3_000)
    ) {
      this.mediaMonkeySeekTargetMs = undefined;
      this.mediaMonkeySeekRequestedAt = 0;
    }
    const effectivePositionMs = seekConfirmationPending
      ? (this.mediaMonkeySeekTargetMs as number)
      : rawPositionMs;
    const previousAnchor = this.mediaMonkeyProgressAnchor;
    if (
      !previousAnchor ||
      previousAnchor.songId !== songId ||
      previousAnchor.rawPositionMs !== effectivePositionMs ||
      previousAnchor.isPlaying !== status.isPlaying
    ) {
      const previousProjection =
        previousAnchor &&
        previousAnchor.songId === songId &&
        previousAnchor.isPlaying
          ? previousAnchor.positionMs + (now - previousAnchor.observedAt)
          : rawPositionMs;
      const isNaturalTick =
        previousAnchor?.songId === songId &&
        previousAnchor.isPlaying === status.isPlaying &&
        Math.abs(effectivePositionMs - previousProjection) < 1500;
      this.mediaMonkeyProgressAnchor = {
        songId,
        rawPositionMs: effectivePositionMs,
        positionMs: isNaturalTick
          ? Math.max(effectivePositionMs, previousProjection)
          : effectivePositionMs,
        observedAt: now,
        isPlaying: status.isPlaying,
      };
    }
    const anchor = this.mediaMonkeyProgressAnchor;
    const projectedPositionMs = anchor
      ? anchor.positionMs +
        (anchor.isPlaying ? Math.max(0, now - anchor.observedAt) : 0)
      : rawPositionMs;
    const boundedPositionMs =
      status.durationMs > 0
        ? Math.min(projectedPositionMs, status.durationMs)
        : projectedPositionMs;
    this.nowPlayingInfo = {
      id: songId,
      thumbnail: this.getLegacyArtwork(
        "mediamonkey",
        status,
        songId,
        nativeSessionId,
      ),
      trackName: getDisplayableTitle(status.title),
      album: getDisplayableTitle(status.album) || undefined,
      artist: getDisplayableTitle(status.artist)
        ? [getDisplayableTitle(status.artist)]
        : undefined,
      isPlaying: status.isPlaying,
      trackDuration: status.durationMs > 0 ? status.durationMs : undefined,
      trackProgress: boundedPositionMs,
      canFastForward: true,
      canSkip: true,
      canLike: false,
      canChangeVolume: true,
      canSetOutput: false,
      volume: this.getCachedVolume(),
      device: PLAYER_LABELS.mediamonkey,
      deviceId: "fallback:mediamonkey:local",
    };

    const shouldSend =
      this.lastSong?.id !== songId ||
      this.lastSong?.is_playing !== status.isPlaying ||
      now - this.lastMediaMonkeySendAt >= 500;
    if (shouldSend) {
      this.lastMediaMonkeySendAt = now;
      await this.parseAndSendData();
    }
  }

  private async getWmpStatus(): Promise<WmpMediaStatus | null> {
    const now = Date.now();
    const cached = this.wmpStatusCache;
    if (!this.wmpStatusRequest && (!cached || now - cached.updatedAt >= 100)) {
      this.wmpStatusRequest = this.windowsMedia
        .getWmpStatus()
        .then((status) => {
          this.rememberLegacyPlayback("wmp", status);
          this.wmpStatusCache = { status, updatedAt: Date.now() };
          return status;
        })
        .catch(() => null)
        .finally(() => {
          this.wmpStatusRequest = undefined;
        });
    }

    return cached && now - cached.updatedAt < 1500 ? cached.status : null;
  }

  private async tryActivateWmpFallback(
    nativeSession?: MediaSession,
  ): Promise<boolean> {
    if (
      process.platform !== "win32" ||
      (this.preferredPlayer !== "auto" && this.preferredPlayer !== "wmp")
    ) {
      return false;
    }
    if (!this.runningLegacyPlayers.has("wmp")) return false;

    // A native WMP session already has richer metadata and an exact timeline.
    if (nativeSession?.player === "wmp") return false;

    const status = await this.getWmpStatus();
    if (!status?.title) return false;

    const nativeIsPlaying = nativeSession
      ? (this.sessionTimelines.get(nativeSession.id)?.isPlaying ??
        nativeSession.message.isPlaying)
      : false;
    const keepPausedOwner =
      (this.activeFallback === "wmp" || this.wmpWasOwner) &&
      (Date.now() < this.ownerControlLockUntil || !nativeIsPlaying);
    if (
      this.preferredPlayer === "auto" &&
      (this.pausedNativeOwnerHolds("wmp") ||
        this.hasNewerPlayingOwner("wmp", nativeSession))
    ) {
      return false;
    }
    if (
      (!status.isPlaying || !status.hasAudioSession) &&
      this.preferredPlayer !== "wmp" &&
      !keepPausedOwner
    ) {
      return false;
    }

    await this.activateWmpFallback(status);
    return true;
  }

  private async activateWmpFallback(status: WmpMediaStatus): Promise<void> {
    if (!this.legacyPlaybackStates.has("wmp"))
      this.rememberLegacyPlayback("wmp", status);
    this.wmpWasOwner = true;
    if (this.activeFallback !== "wmp") {
      this.lastOwnerSwitchAt = Date.now();
      this.resetCurrentSessionCandidate();
    }
    this.selectedSessionId = undefined;
    this.arbitratedSessionId = undefined;
    this.activeFallback = "wmp";
    this.activeFallbackWindowHandle = undefined;
    this.nowPlayingUsesMilliseconds = true;
    const songId = `wmp:${getAudioHash(status.id)}`;
    const now = Date.now();
    const seekConfirmationPending =
      this.wmpSeekTargetMs != null &&
      now - this.wmpSeekRequestedAt < 1200 &&
      Math.abs(status.positionMs - this.wmpSeekTargetMs) >= 1500;
    if (
      this.wmpSeekTargetMs != null &&
      (!seekConfirmationPending || now - this.wmpSeekRequestedAt >= 1200)
    ) {
      this.wmpSeekTargetMs = undefined;
      this.wmpSeekRequestedAt = 0;
    }
    const effectivePositionMs = seekConfirmationPending
      ? (this.wmpSeekTargetMs as number)
      : status.positionMs;
    const boundedPositionMs =
      status.durationMs > 0
        ? Math.min(effectivePositionMs, status.durationMs)
        : effectivePositionMs;
    const previousProgress = Number(this.lastSong?.track_progress) || 0;
    const positionJumped =
      this.lastSong?.id === songId &&
      Math.abs(boundedPositionMs - previousProgress) >= 1500;
    this.nowPlayingInfo = {
      id: songId,
      thumbnail: this.getLegacyArtwork("wmp", status, songId),
      trackName: getDisplayableTitle(status.title),
      album: getDisplayableTitle(status.album) || undefined,
      artist: getDisplayableTitle(status.artist)
        ? [getDisplayableTitle(status.artist)]
        : undefined,
      isPlaying: status.isPlaying,
      trackDuration: status.durationMs > 0 ? status.durationMs : undefined,
      trackProgress: boundedPositionMs,
      canFastForward: true,
      canSkip: true,
      canLike: false,
      canChangeVolume: true,
      canSetOutput: false,
      volume: this.getCachedVolume(),
      device: PLAYER_LABELS.wmp,
      deviceId: "fallback:wmp:local",
    };
    const shouldSend =
      this.lastSong?.id !== songId ||
      this.lastSong?.is_playing !== status.isPlaying ||
      positionJumped ||
      now - this.lastWmpSendAt >= 500;
    if (shouldSend) {
      this.lastWmpSendAt = now;
      await this.parseAndSendData();
    }
  }

  private async tryActivatePlayingVlc(
    nativeSession?: MediaSession,
  ): Promise<boolean> {
    if (this.preferredPlayer !== "auto" && this.preferredPlayer !== "vlc") {
      return false;
    }

    const status = await this.vlc.getStatus();
    if (status?.state !== "playing") return false;

    // A stale GSMTC session can continue to claim MediaMonkey after it has
    // stopped producing audio. Let the actually audible VLC process override
    // that stale session, while a genuinely audible competing player remains
    // authoritative.
    if (
      nativeSession &&
      nativeSession.player !== "vlc" &&
      this.activeFallback !== "vlc"
    ) {
      const audiblePlayer = await this.getActiveAudioPlayer();
      if (!audiblePlayer || identifyPlayer(audiblePlayer.process) !== "vlc") {
        return false;
      }
    }

    return this.activateVlcFallback(status, nativeSession?.id);
  }

  private async activateVlcFallback(
    status: VlcHttpStatus,
    nativeSessionId?: string,
  ): Promise<boolean> {
    this.wmpWasOwner = false;
    const meta = status.information?.category?.meta || {};
    const title = getDisplayableTitle(meta.title || meta.filename);
    const duration = Number(status.length);

    if (!title || !Number.isFinite(duration) || duration <= 0) return false;

    const songId = `vlc:${status.currentplid ?? title}`;
    if (this.activeFallback !== "vlc" || this.lastSong?.id !== songId) {
      console.log(`VLC is now playing ${title}`);
    }

    const now = Date.now();
    const isPlaying = status.state === "playing";
    const rawPositionMs = Math.max(0, Number(status.time) || 0) * 1000;
    const seekConfirmationPending =
      this.vlcSeekTargetMs != null &&
      now - this.vlcSeekRequestedAt < 1200 &&
      Math.abs(rawPositionMs - this.vlcSeekTargetMs) >= 1500;
    if (
      this.vlcSeekTargetMs != null &&
      (!seekConfirmationPending || now - this.vlcSeekRequestedAt >= 1200)
    ) {
      this.vlcSeekTargetMs = undefined;
      this.vlcSeekRequestedAt = 0;
    }
    const effectivePositionMs = seekConfirmationPending
      ? (this.vlcSeekTargetMs as number)
      : rawPositionMs;
    const previousAnchor = this.vlcProgressAnchor;
    const rawPositionChanged =
      !previousAnchor || previousAnchor.rawPositionMs !== effectivePositionMs;
    if (
      !previousAnchor ||
      previousAnchor.songId !== songId ||
      previousAnchor.isPlaying !== isPlaying ||
      rawPositionChanged
    ) {
      this.vlcProgressAnchor = {
        songId,
        rawPositionMs: effectivePositionMs,
        positionMs: effectivePositionMs,
        observedAt: now,
        isPlaying,
      };
    }

    const anchor = this.vlcProgressAnchor;
    const interpolatedProgress = Math.min(
      duration * 1000,
      anchor
        ? anchor.positionMs + (anchor.isPlaying ? now - anchor.observedAt : 0)
        : effectivePositionMs,
    );
    const previousProgress = Number(this.lastSong?.track_progress) || 0;
    const positionJumped =
      this.lastSong?.id === songId &&
      Math.abs(effectivePositionMs - previousProgress) >= 1500;

    if (nativeSessionId && this.arbitratedSessionId !== nativeSessionId) {
      this.lastOwnerSwitchAt = Date.now();
    }
    this.arbitratedSessionId = nativeSessionId;
    this.selectedSessionId = undefined;
    this.activeFallback = "vlc";
    this.activeFallbackWindowHandle = undefined;
    this.nowPlayingUsesMilliseconds = true;
    if (nativeSessionId) {
      const nativeSession = this.sessions.get(nativeSessionId);
      if (nativeSession) {
        const wasPlaying = nativeSession.message.isPlaying;
        nativeSession.message.isPlaying = isPlaying;
        nativeSession.playingSince = isPlaying
          ? wasPlaying
            ? nativeSession.playingSince || Date.now()
            : Date.now()
          : 0;
      }
    }
    this.nowPlayingInfo = {
      id: songId,
      trackName: title,
      album: meta.album || undefined,
      artist: meta.artist ? [meta.artist] : undefined,
      isPlaying,
      trackDuration: duration * 1000,
      trackProgress: interpolatedProgress,
      canFastForward: true,
      canSkip: true,
      canLike: false,
      canChangeVolume: true,
      canSetOutput: false,
      shuffleState: Boolean(status.random),
      repeatState: status.repeat ? "track" : status.loop ? "all" : "off",
      volume: this.getCachedVolume(),
      thumbnail: this.getVlcArtwork(meta.artwork_url, songId),
      device: PLAYER_LABELS.vlc,
      deviceId: "fallback:vlc:http",
    };
    const shouldSend =
      this.lastSong?.id !== songId ||
      this.lastSong?.is_playing !== isPlaying ||
      positionJumped ||
      now - this.lastVlcSendAt >= 500;
    if (shouldSend) {
      this.lastVlcSendAt = now;
      await this.parseAndSendData();
    }
    return true;
  }

  private async tryActivatePlayingMpc(
    nativeSession?: MediaSession,
  ): Promise<boolean> {
    if (this.preferredPlayer !== "auto" && this.preferredPlayer !== "mpc") {
      return false;
    }
    const status = await this.mpc.getStatus();
    if (status?.state !== 2) return false;
    // MPC publishes no Windows media session. A native session of another
    // player only gives way when MPC is the one actually heard.
    if (nativeSession && this.activeFallback !== "mpc") {
      const audiblePlayer = await this.getActiveAudioPlayer();
      if (!audiblePlayer || identifyPlayer(audiblePlayer.process) !== "mpc") {
        return false;
      }
    }
    return this.activateMpcFallback(status);
  }

  /** MPC gives only the file: its tags are read once, in the background. */
  private getMpcTags(
    filePath: string,
  ): { title?: string; artist?: string; album?: string } | undefined {
    if (!filePath) return undefined;
    if (this.mpcTags.has(filePath))
      return this.mpcTags.get(filePath) || undefined;
    this.mpcTags.set(filePath, null);
    while (this.mpcTags.size > 32) {
      this.mpcTags.delete(this.mpcTags.keys().next().value!);
    }
    void this.windowsMedia
      .getMediaFileInfo(filePath)
      .then(async (tags) => {
        if (!tags || !this.mpcTags.has(filePath)) return;
        this.mpcTags.set(filePath, tags);
        if (
          this.activeFallback === "mpc" &&
          this.nowPlayingInfo?.id === `mpc:${filePath}`
        ) {
          const status = await this.mpc.getStatus();
          if (status?.filePath === filePath)
            await this.activateMpcFallback(status, true);
        }
      })
      .catch(() => undefined);
    return undefined;
  }

  private async activateMpcFallback(
    status: MpcStatus,
    forceSend = false,
  ): Promise<boolean> {
    const fileTitle = status.file.replace(/\.[^.]+$/, "");
    const tags = this.getMpcTags(status.filePath);
    const title = getDisplayableTitle(tags?.title || fileTitle);
    if (!title || status.durationMs <= 0) return false;

    this.wmpWasOwner = false;
    const songId = `mpc:${status.filePath || status.file}`;
    const label = status.variant === "mpc-be" ? "MPC-BE" : "MPC-HC";
    if (this.activeFallback !== "mpc" || this.lastSong?.id !== songId) {
      console.log(`[${label}] ${title}`);
    }
    const now = Date.now();
    const isPlaying = status.state === 2;
    // MPC answers before its position moves: hold the requested position
    // briefly so the bar does not jump back and forth.
    const seekPending =
      this.mpcSeekTargetMs != null &&
      now - this.mpcSeekRequestedAt < 1500 &&
      Math.abs(status.positionMs - this.mpcSeekTargetMs) >= 1500;
    if (this.mpcSeekTargetMs != null && !seekPending) {
      this.mpcSeekTargetMs = undefined;
      this.mpcSeekRequestedAt = 0;
    }
    const positionMs = seekPending
      ? (this.mpcSeekTargetMs as number)
      : status.positionMs;
    const previousPosition =
      this.nowPlayingInfo?.id === songId
        ? this.nowPlayingInfo.trackProgress
        : undefined;
    this.activeFallback = "mpc";
    this.mpcVariant = status.variant;
    this.selectedSessionId = undefined;
    this.nowPlayingUsesMilliseconds = true;
    this.nowPlayingInfo = {
      id: songId,
      trackName: title,
      album: tags?.album,
      artist: tags?.artist ? [tags.artist] : undefined,
      isPlaying,
      trackDuration: status.durationMs,
      trackProgress: Math.min(positionMs, status.durationMs),
      canFastForward: true,
      canSkip: true,
      canLike: false,
      canChangeVolume: true,
      canSetOutput: false,
      volume: this.getCachedVolume(),
      thumbnail: status.filePath
        ? this.getLegacyArtwork(
            "mpc",
            {
              id: status.filePath,
              title,
              album: tags?.album,
              artist: tags?.artist,
            },
            songId,
          )
        : undefined,
      device: label,
      deviceId: `fallback:${status.variant}:web`,
    };
    const positionJumped =
      previousPosition != null &&
      Math.abs(positionMs - previousPosition) > 2500;
    const shouldSend =
      forceSend ||
      this.lastSong?.id !== songId ||
      this.lastSong?.is_playing !== isPlaying ||
      positionJumped ||
      now - this.lastMpcSendAt >= 500;
    if (shouldSend) {
      this.lastMpcSendAt = now;
      await this.parseAndSendData();
    }
    return true;
  }

  private isVlcSession(session: MediaSession, status: VlcHttpStatus): boolean {
    if (session.player === "vlc") return true;

    const meta = status.information?.category?.meta || {};
    const nativeTitle = getComparableTitle(session.message.trackName);
    const vlcTitle = getComparableTitle(meta.title || meta.filename);
    if (nativeTitle.length < 5 || vlcTitle.length < 5) return false;

    return (
      nativeTitle === vlcTitle ||
      nativeTitle.includes(vlcTitle) ||
      vlcTitle.includes(nativeTitle)
    );
  }

  private async recoverBrowserTimeline(
    session: MediaSession,
    trackKey: string,
    originalTimeline: WindowsMediaTimeline,
  ): Promise<WindowsMediaTimeline | null> {
    const existing = this.browserTimelineRecoveries.get(session.id);
    if (existing)
      return existing.trackKey === trackKey ? existing.promise : null;
    const lifecycle = this.lifecycleGeneration;
    const intent = this.mediaIntentGeneration;
    const owner = this.selectedSessionId;
    const fallback = this.activeFallback;
    const ownerChangedAt = this.lastOwnerSwitchAt;
    const ownerTrackId = this.nowPlayingInfo?.id;
    const isCurrent = () =>
      !this.stopped &&
      this.lifecycleGeneration === lifecycle &&
      this.mediaIntentGeneration === intent &&
      this.selectedSessionId === owner &&
      this.activeFallback === fallback &&
      this.lastOwnerSwitchAt === ownerChangedAt &&
      this.nowPlayingInfo?.id === ownerTrackId &&
      getSessionTrackKey(
        this.sessions.get(session.id)?.message ?? session.message,
      ) === trackKey;
    const recover = async (): Promise<WindowsMediaTimeline | null> => {
      // Keep Firefox's bounded republish workaround, but retire it immediately
      // when a newer lifecycle, owner, track or explicit transport intent wins.
      const settleDelay = Math.max(0, 750 - (Date.now() - session.updatedAt));
      if (settleDelay > 0)
        await new Promise((resolve) => setTimeout(resolve, settleDelay));
      if (!isCurrent()) return null;
      const fresh = await this.windowsMedia.getTimeline(session.id);
      if (!isCurrent() || !fresh) return null;
      if (!fresh.isPlaying || fresh.durationMs > 0) return fresh;
      const previous = this.browserTimelineRefreshes.get(session.id);
      this.browserTimelineRefreshes.set(session.id, {
        trackKey,
        attempts: previous?.trackKey === trackKey ? previous.attempts + 1 : 1,
        lastAttemptAt: Date.now(),
      });
      const paused = await this.windowsMedia.command("pause", session.id);
      if (!isCurrent()) return null;
      if (!paused) return fresh;
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!isCurrent()) return null;
      // Windows cannot distinguish our own Pause from a coincident external
      // Pause. This single historical resume remains bounded; never replay it
      // after a later observation has confirmed that the player is paused.
      const resumed = await this.windowsMedia.command("play", session.id);
      if (!isCurrent()) return null;
      if (!resumed) {
        try {
          await this.player.play(session.id);
        } catch {
          /* Re-read the real state below. */
        }
        if (!isCurrent()) return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 750));
      if (!isCurrent()) return null;
      const refreshed = await this.windowsMedia.getTimeline(session.id);
      if (!isCurrent()) return null;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (!isCurrent()) return null;
      const verified = await this.windowsMedia.getTimeline(session.id);
      if (!isCurrent()) return null;
      return verified ?? refreshed ?? originalTimeline;
    };
    const entry = { trackKey, promise: recover() };
    this.browserTimelineRecoveries.set(session.id, entry);
    try {
      return await entry.promise;
    } finally {
      if (this.browserTimelineRecoveries.get(session.id) === entry)
        this.browserTimelineRecoveries.delete(session.id);
    }
  }

  /**
   * Retire a session only after two "not found" answers at least one second
   * apart, so a transient Windows enumeration gap never hides a playing video.
   */
  private async handleMissingSession(sessionId: string): Promise<void> {
    const now = Date.now();
    const seen = this.missingSessions.get(sessionId);
    if (!seen) {
      this.missingSessions.set(sessionId, { firstAt: now, count: 1 });
      return;
    }
    seen.count++;
    if (now - seen.firstAt < 1_000) return;
    const wasShown =
      this.selectedSessionId === sessionId || !this.selectedSessionId;
    this.forgetSession(sessionId);
    this.retiredSessions.set(sessionId, 0);
    if (this.retiredSessions.size > 64) {
      const oldest = this.retiredSessions.keys().next().value;
      if (oldest !== undefined) this.retiredSessions.delete(oldest);
    }
    if (wasShown) {
      await this.clearActiveMedia();
      this.scheduleSessionSelection();
    }
  }

  private forgetSession(sessionId: string): void {
    this.missingSessions.delete(sessionId);
    this.sessions.delete(sessionId);
    this.sessionTimelines.delete(sessionId);
    this.sessionTimelineTrackKeys.delete(sessionId);
    this.sessionProgressAnchors.delete(sessionId);
    this.browserTimelineRefreshes.delete(sessionId);
    this.browserTimelineRecoveries.delete(sessionId);
    this.sessionSeekTargets.delete(sessionId);
    this.sessionTransportGuards.delete(sessionId);
    this.pendingBrowserTrackTransitions.delete(sessionId);
    if (this.arbitratedSessionId === sessionId)
      this.arbitratedSessionId = undefined;
  }

  private async refreshSessionTimeline(
    session: MediaSession,
    force = false,
  ): Promise<void> {
    if (process.platform !== "win32" || this.stopped) return;
    const lifecycle = this.lifecycleGeneration;
    const browserTrackKey = getSessionTrackKey(session.message);
    const cached = this.sessionTimelines.get(session.id);
    const timelineCacheMs = isBrowserProcess(session.id) ? 250 : 1500;
    if (!force && cached && Date.now() - cached.updatedAt < timelineCacheMs)
      return;

    let timeline = await this.windowsMedia.getTimeline(session.id);
    if (
      !timeline ||
      this.stopped ||
      this.lifecycleGeneration !== lifecycle ||
      getSessionTrackKey(
        this.sessions.get(session.id)?.message ?? session.message,
      ) !== browserTrackKey
    )
      return;
    if (timeline.missing) {
      await this.handleMissingSession(session.id);
      return;
    }
    this.missingSessions.delete(session.id);
    const pendingTransition = this.pendingBrowserTrackTransitions.get(
      session.id,
    );
    const isPendingTrack = pendingTransition?.trackKey === browserTrackKey;
    const stillPreviousCompletedTimeline = Boolean(
      isPendingTrack &&
      pendingTransition.previousDurationMs > 0 &&
      Math.abs(timeline.durationMs - pendingTransition.previousDurationMs) <
        1_000 &&
      timeline.positionMs >= pendingTransition.previousDurationMs - 10_000,
    );
    const transitionTimelineReady = Boolean(
      isPendingTrack &&
      timeline.durationMs > 0 &&
      !stillPreviousCompletedTimeline,
    );
    if (transitionTimelineReady) {
      this.pendingBrowserTrackTransitions.delete(session.id);
    } else if (
      isPendingTrack &&
      Date.now() - pendingTransition.startedAt >= 45_000
    ) {
      // Do not retain an old item forever if a browser never republishes an
      // exact timeline. The normal zero-timeline recovery can continue after
      // this bounded transition window.
      this.pendingBrowserTrackTransitions.delete(session.id);
    }
    const refreshState = this.browserTimelineRefreshes.get(session.id);
    const hasCachedTimelineForTrack =
      cached != null &&
      cached.durationMs > 0 &&
      this.sessionTimelineTrackKeys.get(session.id) === browserTrackKey;
    const canRefreshBrowserTimeline =
      !refreshState ||
      refreshState.trackKey !== browserTrackKey ||
      (refreshState.attempts < 3 &&
        Date.now() - refreshState.lastAttemptAt >= 1_500);
    if (
      timeline.durationMs <= 0 &&
      timeline.isPlaying &&
      browserTrackKey &&
      isBrowserProcess(session.id) &&
      !hasCachedTimelineForTrack &&
      canRefreshBrowserTimeline
    ) {
      // Firefox may need one bounded pause/play to republish a new video's
      // missing timeline. Concurrent pollers share the same guarded attempt.
      const recoveryIntent = this.mediaIntentGeneration;
      const recoveryOwner = this.selectedSessionId;
      const recoveryFallback = this.activeFallback;
      const recoveryOwnerChangedAt = this.lastOwnerSwitchAt;
      const recoveryOwnerTrackId = this.nowPlayingInfo?.id;
      const recovered = await this.recoverBrowserTimeline(
        session,
        browserTrackKey,
        timeline,
      );
      // The helper's final check precedes this await's continuation. STOP or a
      // newer intent can run in between, so validate again before any cache write.
      if (
        !recovered ||
        this.stopped ||
        this.lifecycleGeneration !== lifecycle ||
        this.mediaIntentGeneration !== recoveryIntent ||
        this.selectedSessionId !== recoveryOwner ||
        this.activeFallback !== recoveryFallback ||
        this.lastOwnerSwitchAt !== recoveryOwnerChangedAt ||
        this.nowPlayingInfo?.id !== recoveryOwnerTrackId ||
        getSessionTrackKey(
          this.sessions.get(session.id)?.message ?? session.message,
        ) !== browserTrackKey
      )
        return;
      timeline = recovered;
    }
    const now = Date.now();
    const pendingSeek = this.sessionSeekTargets.get(session.id);
    if (pendingSeek) {
      const elapsedMs = Math.max(0, now - pendingSeek.requestedAt);
      const projectedTarget =
        pendingSeek.positionMs + (timeline.isPlaying ? elapsedMs : 0);
      const seekWasPublished =
        Math.abs(timeline.positionMs - projectedTarget) < 3_000 ||
        Math.abs(timeline.positionMs - pendingSeek.positionMs) < 3_000;

      if (seekWasPublished || elapsedMs >= 10_000) {
        this.sessionSeekTargets.delete(session.id);
      } else if (cached?.durationMs && cached.durationMs > 0) {
        // WinRT acknowledges a seek before Firefox publishes its new timeline.
        // Keep the requested position visible during that short gap instead of
        // flashing back to the pre-seek position.
        timeline = {
          ...timeline,
          durationMs: cached.durationMs,
          positionMs: Math.min(projectedTarget, cached.durationMs),
        };
      }
    }
    const cachedTrackKey = this.sessionTimelineTrackKeys.get(session.id);
    const cachedAnchor = this.sessionProgressAnchors.get(session.id);
    if (
      timeline.durationMs <= 0 &&
      cached &&
      cached.durationMs > 0 &&
      cachedTrackKey === browserTrackKey
    ) {
      const cachedPositionMs = cachedAnchor
        ? cachedAnchor.positionMs +
          (cachedAnchor.isPlaying
            ? Math.max(0, now - cachedAnchor.observedAt)
            : 0)
        : cached.positionMs;
      timeline = {
        ...timeline,
        durationMs: cached.durationMs,
        positionMs: Math.min(cachedPositionMs, cached.durationMs),
      };
    }
    const previousAnchor = this.sessionProgressAnchors.get(session.id);
    const trackKey = `${browserTrackKey}:${timeline.durationMs}`;
    const previousProjection =
      previousAnchor && previousAnchor.trackKey === trackKey
        ? previousAnchor.positionMs +
          (previousAnchor.isPlaying
            ? Math.max(0, now - previousAnchor.observedAt)
            : 0)
        : undefined;
    const existingTransportGuard = this.sessionTransportGuards.get(session.id);
    const transportChanged =
      !existingTransportGuard &&
      previousAnchor &&
      previousAnchor.trackKey === trackKey &&
      previousAnchor.isPlaying !== timeline.isPlaying &&
      previousProjection != null;

    if (transportChanged) {
      // Keep a short authoritative anchor for every pause/play transition.
      // Firefox can first publish the correct position and then send a much
      // older delayed sample several seconds later.
      const guardedPosition = Math.min(previousProjection, timeline.durationMs);
      this.sessionTransportGuards.set(session.id, {
        positionMs: guardedPosition,
        observedAt: now,
        isPlaying: timeline.isPlaying,
      });
      timeline = { ...timeline, positionMs: guardedPosition };
    } else if (existingTransportGuard) {
      let guardAge = Math.max(0, now - existingTransportGuard.observedAt);
      const guardedPosition =
        existingTransportGuard.positionMs +
        (existingTransportGuard.isPlaying ? guardAge : 0);
      let stateMatches =
        timeline.isPlaying === existingTransportGuard.isPlaying;
      const candidateTransport = existingTransportGuard.candidateTransport;
      if (!stateMatches) {
        if (
          candidateTransport?.isPlaying === timeline.isPlaying &&
          now - candidateTransport.observedAt >= 250
        ) {
          // Two fresh OS observations supersede an older Pause/Play state.
          // Keep the position anchor: delayed positions still need the same
          // protection and external seeks retain their independent checks.
          existingTransportGuard.isPlaying = timeline.isPlaying;
          existingTransportGuard.positionMs = guardedPosition;
          existingTransportGuard.observedAt = now;
          existingTransportGuard.candidateTransport = undefined;
          existingTransportGuard.candidateSeek = undefined;
          guardAge = 0;
          stateMatches = true;
        } else if (
          !candidateTransport ||
          candidateTransport.isPlaying !== timeline.isPlaying
        ) {
          existingTransportGuard.candidateTransport = {
            isPlaying: timeline.isPlaying,
            observedAt: now,
          };
        }
      } else {
        existingTransportGuard.candidateTransport = undefined;
      }
      const transportSettled =
        stateMatches && Math.abs(timeline.positionMs - guardedPosition) < 3_000;
      const candidateSeek = existingTransportGuard.candidateSeek;
      const candidateProjection = candidateSeek
        ? candidateSeek.positionMs +
          (timeline.isPlaying ? now - candidateSeek.observedAt : 0)
        : undefined;
      const confirmedExternalSeek =
        stateMatches &&
        !transportSettled &&
        candidateProjection != null &&
        now > candidateSeek!.observedAt &&
        Math.abs(timeline.positionMs - candidateProjection) < 1_500;

      if (stateMatches && !transportSettled && !confirmedExternalSeek) {
        existingTransportGuard.candidateSeek = {
          positionMs: timeline.positionMs,
          observedAt: now,
        };
      } else if (!stateMatches || transportSettled) {
        existingTransportGuard.candidateSeek = undefined;
      }

      if (
        confirmedExternalSeek ||
        (transportSettled && guardAge >= 5_000) ||
        guardAge >= 10_000
      ) {
        // Two consistent samples distinguish an external seek from a single
        // delayed browser packet after Pause/Play. Do not hide a real seek for
        // the full ten-second transport guard.
        this.sessionTransportGuards.delete(session.id);
      } else {
        // A delayed packet can temporarily contradict the Pause/Play command.
        // Preserve both the requested state and its projected position until
        // Firefox has published a stable matching timeline.
        timeline = {
          ...timeline,
          isPlaying: existingTransportGuard.isPlaying,
          positionMs: Math.min(guardedPosition, timeline.durationMs),
        };
      }
    }
    const rawPositionMs = Math.min(timeline.positionMs, timeline.durationMs);

    if (
      !previousAnchor ||
      previousAnchor.trackKey !== trackKey ||
      previousAnchor.isPlaying !== timeline.isPlaying ||
      previousAnchor.rawPositionMs !== rawPositionMs
    ) {
      const naturalProjection =
        previousAnchor &&
        previousAnchor.trackKey === trackKey &&
        previousAnchor.isPlaying
          ? previousAnchor.positionMs + (now - previousAnchor.observedAt)
          : rawPositionMs;
      const isNaturalTick =
        previousAnchor?.trackKey === trackKey &&
        previousAnchor.isPlaying === timeline.isPlaying &&
        Math.abs(rawPositionMs - naturalProjection) < 1_500;
      // On the very first sample (DeskThing started while a video was already
      // playing), the published position can be an hour old. Later samples are
      // observed live. A result past the end means the age cannot be trusted.
      const firstPositionMs = rawPositionMs + (timeline.elapsedMs || 0);
      const startPositionMs =
        !previousAnchor &&
        timeline.isPlaying &&
        firstPositionMs < timeline.durationMs
          ? firstPositionMs
          : rawPositionMs;
      this.sessionProgressAnchors.set(session.id, {
        trackKey,
        rawPositionMs,
        positionMs: isNaturalTick
          ? Math.max(rawPositionMs, naturalProjection)
          : startPositionMs,
        observedAt: now,
        isPlaying: timeline.isPlaying,
      });
    }

    const anchor = this.sessionProgressAnchors.get(session.id);
    const projectedPositionMs = anchor
      ? anchor.positionMs +
        (anchor.isPlaying ? Math.max(0, now - anchor.observedAt) : 0)
      : timeline.positionMs;
    this.sessionTimelineTrackKeys.set(session.id, browserTrackKey);
    this.sessionTimelines.set(session.id, {
      ...timeline,
      positionMs: Math.min(projectedPositionMs, timeline.durationMs),
      updatedAt: now,
    });
  }

  private queryWindowsPlayer(): Promise<{
    process: string;
    title: string;
    windowHandle: number;
  } | null> {
    return this.queryWindowsPlayerInternal();
  }

  private async queryWindowsPlayerInternal(): Promise<{
    process: string;
    title: string;
    windowHandle: number;
  } | null> {
    const audiblePlayer = await this.getActiveAudioPlayer();
    if (audiblePlayer) {
      const title = getLegacyWindowTitle(audiblePlayer.title);
      if (title) {
        this.lastLegacyFallback = { ...audiblePlayer, title };
        return this.lastLegacyFallback;
      }
    }

    // Keep a legacy reader as the command owner after Pause so the following
    // Play is sent to the same window instead of an unrelated active player.
    if (this.lastLegacyFallback && Date.now() < this.ownerControlLockUntil) {
      return this.lastLegacyFallback;
    }

    // Do not start a fresh PowerShell process on every idle poll. Audible
    // legacy applications are already discovered by the persistent bridge;
    // JRiver, MediaMonkey and WMP have their dedicated commands above.
    return null;
  }

  purge = (): void => {
    this.stopped = true;
    this.lifecycleGeneration++;
    this.browserTimelineRecoveries.clear();
    void this.player.unsubscribe();
    this.nowPlayingInfo = undefined;
    this.nowPlayingUsesMilliseconds = false;
    this.sessions.clear();
    this.sessionTimelines.clear();
    this.sessionTimelineTrackKeys.clear();
    this.sessionProgressAnchors.clear();
    this.browserTimelineRefreshes.clear();
    this.sessionSeekTargets.clear();
    this.sessionTransportGuards.clear();
    this.pendingBrowserTrackTransitions.clear();
    this.missingSessions.clear();
    this.retiredSessions.clear();
    this.arbitratedSessionId = undefined;
    this.resetCurrentSessionCandidate();
    this.lastOwnerSwitchAt = 0;
    this.ownerControlLockUntil = 0;
    this.selectedSessionId = undefined;
    this.activeFallback = undefined;
    this.activeFallbackWindowHandle = undefined;
    this.wmpWasOwner = false;
    this.lastLegacyFallback = undefined;
    this.isSubscribed = false;
    this.stopFallbackPolling();
    this.pendingVolume = null;
    this.windowsMedia.stop();
    this.runningLegacyPlayers.clear();
    this.legacyPlaybackStates.clear();
    this.legacyPlayersUpdatedAt = 0;
    this.legacyPlayersRequest = undefined;
    this.activeAudioPlayerCache = undefined;
    this.activeAudioPlayerRequest = undefined;
    this.jriverStatusCache = undefined;
    this.jriverStatusRequest = undefined;
    this.lastJriverSendAt = 0;
    this.jriverSeekTargetMs = undefined;
    this.jriverSeekRequestedAt = 0;
    this.lastMpcSendAt = 0;
    this.mpcSeekTargetMs = undefined;
    this.mpcSeekRequestedAt = 0;
    this.mediaMonkeyStatusCache = undefined;
    this.mediaMonkeyStatusRequest = undefined;
    this.lastMediaMonkeySendAt = 0;
    this.mediaMonkeySeekTargetMs = undefined;
    this.mediaMonkeySeekRequestedAt = 0;
    this.mediaMonkeyProgressAnchor = undefined;
    this.wmpStatusCache = undefined;
    this.wmpStatusRequest = undefined;
    this.lastWmpSendAt = 0;
    this.thumbnailCache.clear();
    this.legacyArtworkCache.clear();
    clearLocalArtworkCache();
  };

  stop = (): void => {
    this.stopped = true;
    this.lifecycleGeneration++;
    this.browserTimelineRecoveries.clear();
    this.browserTimelineRefreshes.clear();
    void this.player.unsubscribe();
    this.isSubscribed = false;
    this.stopFallbackPolling();
    this.pendingVolume = null;
    this.windowsMedia.stop();
    this.runningLegacyPlayers.clear();
    this.legacyPlaybackStates.clear();
    this.legacyPlayersUpdatedAt = 0;
    this.legacyPlayersRequest = undefined;
    this.activeAudioPlayerCache = undefined;
    this.activeAudioPlayerRequest = undefined;
    this.jriverStatusCache = undefined;
    this.jriverStatusRequest = undefined;
    this.lastJriverSendAt = 0;
    this.jriverSeekTargetMs = undefined;
    this.jriverSeekRequestedAt = 0;
    this.lastMpcSendAt = 0;
    this.mpcSeekTargetMs = undefined;
    this.mpcSeekRequestedAt = 0;
    this.mediaMonkeyStatusCache = undefined;
    this.mediaMonkeyStatusRequest = undefined;
    this.lastMediaMonkeySendAt = 0;
    this.mediaMonkeySeekTargetMs = undefined;
    this.mediaMonkeySeekRequestedAt = 0;
    this.mediaMonkeyProgressAnchor = undefined;
    this.wmpStatusCache = undefined;
    this.wmpStatusRequest = undefined;
    this.lastWmpSendAt = 0;
    this.wmpWasOwner = false;
    this.thumbnailCache.clear();
    this.legacyArtworkCache.clear();
    clearLocalArtworkCache();
  };

  private stopFallbackPolling(): void {
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
    if (this.selectionTimer) clearTimeout(this.selectionTimer);
    this.selectionTimer = null;
  }

  start = async (): Promise<void> => this.initializeListeners();

  private getAbilities(data: NowPlayingMessage): SongAbilities[] {
    const abilities: SongAbilities[] = [];
    if (data.canFastForward) abilities.push(SongAbilities.FAST_FORWARD);
    if (data.canLike) abilities.push(SongAbilities.LIKE);
    if (data.canSkip) abilities.push(SongAbilities.NEXT);
    abilities.push(SongAbilities.CHANGE_VOLUME);
    if (data.canSetOutput) abilities.push(SongAbilities.SET_OUTPUT);
    return abilities;
  }

  private getCachedVolume(): number {
    this.refreshVolumeCache();
    return this.cachedVolume;
  }

  private refreshVolumeCache(force = false): void {
    if (
      this.volumeCacheRequest ||
      (!force && Date.now() - this.volumeCacheUpdatedAt < 1000)
    ) {
      return;
    }

    this.volumeCacheRequest = loudness
      .getVolume()
      .then((actualVolume) => {
        this.publishVolume(actualVolume);
      })
      .catch(() => undefined)
      .finally(() => {
        this.volumeCacheRequest = undefined;
      });
  }

  private async parseAndSendData(): Promise<void> {
    if (!this.nowPlayingInfo) return;

    const toMilliseconds = (value: number | undefined): number | null => {
      if (value == null) return null;
      // The Windows session can mix milliseconds for duration with 100 ns
      // ticks for progress, so each value must be normalized independently.
      if (this.nowPlayingUsesMilliseconds) return value;
      return value > 18_000_000 ? value / 10_000 : value;
    };
    const trackDuration = toMilliseconds(this.nowPlayingInfo.trackDuration);
    let trackProgress = toMilliseconds(this.nowPlayingInfo.trackProgress);
    // Progress in 100 ns ticks below 1.8 s escapes the guess above and would
    // read as hours. Twice past the end but within it once converted: ticks.
    if (
      trackProgress != null &&
      trackDuration != null &&
      trackDuration > 0 &&
      trackProgress >= trackDuration * 2 &&
      trackProgress / 10_000 <= trackDuration
    )
      trackProgress /= 10_000;

    const musicPayload: SongData11 = {
      version: 2,
      source: "local",
      track_name: getDisplayableTitle(this.nowPlayingInfo.trackName),
      album: getDisplayableTitle(this.nowPlayingInfo.album) || null,
      artist: getDisplayableTitle(this.nowPlayingInfo.artist?.[0]) || null,
      playlist: getDisplayableTitle(this.nowPlayingInfo.playlist) || null,
      playlist_id: this.nowPlayingInfo.playlistId || null,
      shuffle_state: this.nowPlayingInfo.shuffleState ?? null,
      repeat_state:
        (this.nowPlayingInfo.repeatState as "off" | "all" | "track") || "off",
      is_playing: this.nowPlayingInfo.isPlaying,
      abilities: this.getAbilities(this.nowPlayingInfo),
      track_duration: trackDuration,
      track_progress: trackProgress,
      volume: this.getCachedVolume(),
      thumbnail: this.nowPlayingInfo.thumbnail || null,
      device: this.nowPlayingInfo.device || null,
      device_id: this.nowPlayingInfo.deviceId || null,
      id: this.nowPlayingInfo.id || null,
      can_like: this.nowPlayingInfo.canLike ?? undefined,
      can_change_volume: true,
      can_set_output: this.nowPlayingInfo.canSetOutput ?? undefined,
      can_fast_forward: this.nowPlayingInfo.canFastForward ?? undefined,
      can_skip: this.nowPlayingInfo.canSkip ?? undefined,
    };

    if (this.isAlreadyKnown(musicPayload)) return;
    this.sendSong(musicPayload);
  }

  private sendSong(song: SongData11): void {
    this.lastSong = song;
    this.lastSongSentAt = Date.now();
    this.resendRequested = false;
    DeskThing.sendSong(song);
  }

  private getProjectedProgress(): number | null {
    const progress = this.lastSong?.track_progress;
    if (progress == null || !this.lastSong?.is_playing) return progress ?? null;
    const projected = progress + (Date.now() - this.lastSongSentAt);
    return Math.min(projected, this.lastSong.track_duration || projected);
  }

  /**
   * The server decodes the cover and notifies every client for each song it
   * receives, so the polling loop only sends what the client cannot work out.
   */
  private isAlreadyKnown(song: SongData11): boolean {
    const last = this.lastSong;
    if (process.platform !== "win32" || !last) return false;
    const elapsedMs = Date.now() - this.lastSongSentAt;
    if (elapsedMs >= (this.resendRequested ? 1_000 : 5_000)) return false;
    const describe = (value: SongData11) =>
      JSON.stringify({ ...value, track_progress: null, volume: null });
    if (describe(song) !== describe(last)) return false;
    return (
      Math.abs(
        (song.track_progress ?? 0) - (this.getProjectedProgress() ?? 0),
      ) < 1_000
    );
  }

  private async clearActiveMedia(): Promise<void> {
    this.arbitratedSessionId = undefined;
    this.resetCurrentSessionCandidate();
    this.lastOwnerSwitchAt = 0;
    this.ownerControlLockUntil = 0;
    this.selectedSessionId = undefined;
    this.activeFallback = undefined;
    this.activeFallbackWindowHandle = undefined;
    this.wmpWasOwner = false;
    this.lastLegacyFallback = undefined;
    this.nowPlayingInfo = undefined;
    this.nowPlayingUsesMilliseconds = false;

    if (this.lastSong?.track_name === "") return;

    const emptyPayload: SongData11 = {
      version: 2,
      source: "local",
      track_name: "",
      album: null,
      artist: null,
      playlist: null,
      playlist_id: null,
      shuffle_state: null,
      repeat_state: "off",
      is_playing: false,
      abilities: [],
      track_duration: null,
      track_progress: null,
      volume: this.getCachedVolume(),
      thumbnail: null,
      device: null,
      device_id: null,
      id: null,
      can_like: false,
      can_change_volume: true,
      can_set_output: false,
      can_fast_forward: false,
      can_skip: false,
    };

    this.sendSong(emptyPayload);
  }

  public async handleGetSong(): Promise<void> {
    this.resendRequested = true;
    if (this.nowPlayingInfo) await this.parseAndSendData();
    else await this.clearActiveMedia();
  }

  public async handleRefresh(): Promise<void> {
    this.resendRequested = true;
    await this.activateSelectedSession();
  }

  private async sendMediaCommand(
    command: (target: string) => Promise<void>,
    fallbackAppCommand: number,
    vlcCommand?: string,
    jriverCommand?: "play" | "pause" | "next" | "previous" | "stop",
  ): Promise<void> {
    if (process.platform !== "win32") {
      await command(this.selectedSessionId ?? "");
      return;
    }
    if (this.selectedSessionId) {
      try {
        await command(this.selectedSessionId);
        return;
      } catch (error) {
        console.warn(
          "The Windows media session refused the command, using the fallback.",
          error,
        );
      }
    }
    if (this.activeFallback === "jriver" && jriverCommand) {
      if (await this.windowsMedia.jriverCommand(jriverCommand)) {
        // Keep the last verified JRiver payload while the fresh probe is in
        // flight. Clearing it creates a short ownerless window in which a
        // paused browser session can flash on screen between Pause/Play and
        // JRiver's next status sample.
        setTimeout(() => void this.refreshFallbackPlayer(), 250);
      } else {
        console.warn(`JRiver ignored the command ${jriverCommand}.`);
      }
      return;
    }
    if (this.activeFallback === "mediamonkey" && jriverCommand) {
      if (await this.windowsMedia.mediaMonkeyCommand(jriverCommand)) {
        setTimeout(() => void this.refreshFallbackPlayer(), 100);
      } else {
        console.warn(`MediaMonkey ignored the command ${jriverCommand}.`);
      }
      return;
    }
    if (this.activeFallback === "wmp" && jriverCommand) {
      if (await this.windowsMedia.wmpCommand(jriverCommand)) {
        setTimeout(() => void this.refreshFallbackPlayer(), 100);
      } else {
        console.warn(
          `Windows Media Player ignored the command ${jriverCommand}.`,
        );
      }
      return;
    }
    if (this.activeFallback === "mpc" && this.mpcVariant && jriverCommand) {
      if (
        await this.mpc.command(this.mpcVariant, jriverCommand as MpcCommand)
      ) {
        setTimeout(() => void this.refreshFallbackPlayer(), 150);
      } else {
        console.warn(`MPC ignored the command ${jriverCommand}.`);
      }
      return;
    }
    if (
      this.activeFallback === "vlc" &&
      vlcCommand &&
      (await this.vlc.command(vlcCommand))
    ) {
      return;
    }
    await this.sendWindowsAppCommand(fallbackAppCommand);
  }

  private async sendTargetedMediaCommand(
    command: "play" | "pause" | "next" | "previous",
    target: string,
    nativeFallback: () => Promise<void>,
  ): Promise<void> {
    if (await this.windowsMedia.command(command, target)) return;
    await nativeFallback();
  }

  private async seekTo(positionMs: number): Promise<void> {
    const requestedPosition = Math.max(0, positionMs);
    this.lastSeekRequest = {
      positionMs: requestedPosition,
      at: Date.now(),
      songId: this.lastSong?.id ?? null,
    };
    if (this.selectedSessionId) {
      const sessionId = this.selectedSessionId;
      if (
        await this.windowsMedia.command("seek", sessionId, requestedPosition)
      ) {
        await this.applySessionSeekTarget(sessionId, requestedPosition);
        return;
      }
      // On Windows, node-nowplaying passes this value to WinRT as is, in
      // 100 ns ticks instead of the documented milliseconds.
      await this.player.seekTo(
        process.platform === "win32"
          ? requestedPosition * 10_000
          : requestedPosition,
        nativeTarget(sessionId),
      );
      await this.applySessionSeekTarget(sessionId, requestedPosition);
      return;
    }
    if (this.activeFallback === "vlc") {
      if (await this.vlc.seek(requestedPosition)) {
        const now = Date.now();
        const songId = this.nowPlayingInfo?.id || this.lastSong?.id || "vlc";
        this.vlcSeekTargetMs = requestedPosition;
        this.vlcSeekRequestedAt = now;
        this.vlcProgressAnchor = {
          songId,
          rawPositionMs: requestedPosition,
          positionMs: requestedPosition,
          observedAt: now,
          isPlaying: Boolean(this.nowPlayingInfo?.isPlaying),
        };
        if (this.nowPlayingInfo) {
          this.nowPlayingInfo.trackProgress = requestedPosition;
          this.lastVlcSendAt = now;
          await this.parseAndSendData();
        }
      }
    } else if (this.activeFallback === "mpc" && this.mpcVariant) {
      if (await this.mpc.seek(this.mpcVariant, requestedPosition)) {
        const now = Date.now();
        this.mpcSeekTargetMs = requestedPosition;
        this.mpcSeekRequestedAt = now;
        if (this.nowPlayingInfo) {
          this.nowPlayingInfo.trackProgress = requestedPosition;
          this.lastMpcSendAt = now;
          await this.parseAndSendData();
        }
      } else {
        console.warn("MPC ignored the seek.");
      }
    } else if (this.activeFallback === "jriver") {
      if (await this.windowsMedia.jriverCommand("seek", requestedPosition)) {
        const now = Date.now();
        this.jriverSeekTargetMs = requestedPosition;
        this.jriverSeekRequestedAt = now;
        if (this.nowPlayingInfo) {
          this.nowPlayingInfo.trackProgress = requestedPosition;
          this.lastJriverSendAt = now;
          await this.parseAndSendData();
        }
      } else {
        console.warn("JRiver ignored the seek.");
      }
    } else if (this.activeFallback === "mediamonkey") {
      if (
        await this.windowsMedia.mediaMonkeyCommand("seek", requestedPosition)
      ) {
        const now = Date.now();
        const songId =
          this.nowPlayingInfo?.id || this.lastSong?.id || "mediamonkey";
        this.mediaMonkeySeekTargetMs = requestedPosition;
        this.mediaMonkeySeekRequestedAt = now;
        this.mediaMonkeyProgressAnchor = {
          songId,
          rawPositionMs: requestedPosition,
          positionMs: requestedPosition,
          observedAt: now,
          isPlaying: Boolean(this.nowPlayingInfo?.isPlaying),
        };
        if (this.nowPlayingInfo) {
          this.nowPlayingInfo.trackProgress = requestedPosition;
          this.lastMediaMonkeySendAt = now;
          await this.parseAndSendData();
        }
      }
    } else if (this.activeFallback === "wmp") {
      if (await this.windowsMedia.wmpCommand("seek", requestedPosition)) {
        const now = Date.now();
        this.wmpSeekTargetMs = requestedPosition;
        this.wmpSeekRequestedAt = now;
        if (this.nowPlayingInfo) {
          this.nowPlayingInfo.trackProgress = requestedPosition;
          this.lastWmpSendAt = now;
          await this.parseAndSendData();
        }
      }
    }
  }

  private async applySessionSeekTarget(
    sessionId: string,
    requestedPosition: number,
  ): Promise<void> {
    const now = Date.now();
    const cached = this.sessionTimelines.get(sessionId);
    const session = this.sessions.get(sessionId);
    const durationMs = cached?.durationMs || 0;
    const boundedPosition =
      durationMs > 0
        ? Math.min(requestedPosition, durationMs)
        : requestedPosition;

    this.sessionSeekTargets.set(sessionId, {
      positionMs: boundedPosition,
      requestedAt: now,
    });
    this.sessionTransportGuards.delete(sessionId);

    if (cached && durationMs > 0) {
      const browserTrackKey = session
        ? getSessionTrackKey(session.message)
        : "";
      const trackKey = `${browserTrackKey}:${durationMs}`;
      this.sessionTimelines.set(sessionId, {
        ...cached,
        positionMs: boundedPosition,
        updatedAt: now,
      });
      this.sessionTimelineTrackKeys.set(sessionId, browserTrackKey);
      this.sessionProgressAnchors.set(sessionId, {
        trackKey,
        rawPositionMs: boundedPosition,
        positionMs: boundedPosition,
        observedAt: now,
        isPlaying: cached.isPlaying,
      });
    }

    if (this.selectedSessionId === sessionId && this.nowPlayingInfo) {
      this.nowPlayingInfo.trackProgress = boundedPosition;
      if (durationMs > 0) this.nowPlayingInfo.trackDuration = durationMs;
      this.nowPlayingUsesMilliseconds = durationMs > 0;
      await this.parseAndSendData();
    }
  }

  private applySessionTransportIntent(isPlaying: boolean): void {
    const sessionId = this.selectedSessionId;
    if (!sessionId) return;

    const now = Date.now();
    const anchor = this.sessionProgressAnchors.get(sessionId);
    const timeline = this.sessionTimelines.get(sessionId);
    const projectedPosition = anchor
      ? anchor.positionMs +
        (anchor.isPlaying ? Math.max(0, now - anchor.observedAt) : 0)
      : timeline?.positionMs || 0;
    const durationMs = timeline?.durationMs || 0;
    const positionMs =
      durationMs > 0
        ? Math.min(projectedPosition, durationMs)
        : projectedPosition;

    this.sessionTransportGuards.set(sessionId, {
      positionMs,
      observedAt: now,
      isPlaying,
    });

    if (this.nowPlayingInfo) {
      this.nowPlayingInfo.isPlaying = isPlaying;
      if (durationMs > 0) {
        this.nowPlayingInfo.trackDuration = durationMs;
        this.nowPlayingInfo.trackProgress = positionMs;
      }
      void this.parseAndSendData();
    }
  }

  private sendWindowsAppCommand(
    appCommand: number,
    repetitions = 1,
  ): Promise<void> {
    if (process.platform !== "win32") return Promise.resolve();
    const explicitTarget = this.activeFallbackWindowHandle;
    const repeatCount = Math.min(20, Math.max(1, Math.trunc(repetitions)));
    const script =
      `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DeskThingMedia { [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern IntPtr GetShellWindow(); }';` +
      (explicitTarget
        ? `$target=[IntPtr]${explicitTarget};`
        : `$target=[DeskThingMedia]::GetForegroundWindow();if($target -eq [IntPtr]::Zero){$target=[DeskThingMedia]::GetShellWindow()};`) +
      `for($i=0;$i -lt ${repeatCount};$i++){` +
      `$result=[UIntPtr]::Zero;[DeskThingMedia]::SendMessageTimeout($target,0x0319,$target,[IntPtr](${appCommand} -shl 16),2,250,[ref]$result)|Out-Null;` +
      `if($i -lt ${repeatCount - 1}){Start-Sleep -Milliseconds 4}}`;

    return new Promise((resolve) => {
      const child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "RemoteSigned",
          "-Command",
          script,
        ],
        { windowsHide: true },
      );
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    });
  }

  public handleFastForward(data: { amount: number | undefined }): void {
    this.mediaIntentGeneration++;
    if (
      this.selectedSessionId ||
      this.activeFallback === "jriver" ||
      this.activeFallback === "mpc" ||
      this.activeFallback === "vlc" ||
      this.activeFallback === "mediamonkey" ||
      this.activeFallback === "wmp"
    )
      void this.seekTo(this.skipTarget(data.amount, 1));
    else void this.sendWindowsAppCommand(49);
  }

  public handleLike(): void {
    console.warn("Liking songs is not supported!");
  }

  public handleNext(): void {
    this.mediaIntentGeneration++;
    void this.sendMediaCommand(
      (target) =>
        this.sendTargetedMediaCommand("next", target, () =>
          this.player.nextTrack(nativeTarget(target)),
        ),
      11,
      "pl_next",
      "next",
    );
  }

  public handlePause(): void {
    this.mediaIntentGeneration++;
    this.ownerControlLockUntil = Date.now() + 20_000;
    this.pausedByDeskThingAt = Date.now();
    this.applySessionTransportIntent(false);
    void this.sendMediaCommand(
      (target) =>
        this.sendTargetedMediaCommand("pause", target, () =>
          this.player.pause(nativeTarget(target)),
        ),
      14,
      "pl_forcepause",
      "pause",
    );
  }

  public handlePlay(): void {
    this.mediaIntentGeneration++;
    this.ownerControlLockUntil = Date.now() + 8_000;
    this.pausedByDeskThingAt = 0;
    this.applySessionTransportIntent(true);
    void this.sendMediaCommand(
      (target) =>
        this.sendTargetedMediaCommand("play", target, () =>
          this.player.play(nativeTarget(target)),
        ),
      14,
      "pl_forceresume",
      "play",
    );
  }

  public handlePrevious(): void {
    this.mediaIntentGeneration++;
    void this.sendMediaCommand(
      (target) =>
        this.sendTargetedMediaCommand("previous", target, () =>
          this.player.previousTrack(nativeTarget(target)),
        ),
      12,
      "pl_previous",
      "previous",
    );
  }

  public handleRepeat(): void {
    if (this.activeFallback === "vlc") void this.vlc.command("pl_repeat");
    else console.warn("Repeating songs is not supported!");
  }

  public handleRewind(data: { amount: number | undefined }): void {
    this.mediaIntentGeneration++;
    if (
      this.selectedSessionId ||
      this.activeFallback === "jriver" ||
      this.activeFallback === "mpc" ||
      this.activeFallback === "vlc" ||
      this.activeFallback === "mediamonkey" ||
      this.activeFallback === "wmp"
    )
      void this.seekTo(this.skipTarget(data.amount, -1));
    else void this.sendWindowsAppCommand(50);
  }

  /**
   * Fast-forward and rewind carry a step in seconds (15 when absent), not a
   * position: the DeskThing sends none, and seeking to it went back to 0.
   */
  private skipTarget(seconds: number | undefined, direction: 1 | -1): number {
    const step =
      typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
        ? seconds
        : 15;
    const song = this.lastSong;
    // A seek the player has not reported yet is the better reference: two
    // quick presses then step 30 s, and a press after a seek starts from it.
    const seek = this.lastSeekRequest;
    const pendingSeek =
      seek &&
      seek.at > this.lastSongSentAt &&
      seek.songId === (song?.id ?? null);
    let position = pendingSeek
      ? seek.positionMs
      : Number(song?.track_progress) || 0;
    const since = pendingSeek ? seek.at : this.lastSongSentAt;
    if (song?.is_playing) position += Math.max(0, Date.now() - since);
    let target = position + direction * step * 1000;
    const duration = Number(song?.track_duration) || 0;
    if (duration > 0) target = Math.min(target, duration);
    return Math.max(0, target);
  }

  public handleSeek(data: { positionMs: number }): void {
    this.mediaIntentGeneration++;
    void this.seekTo(data.positionMs);
  }

  public handleShuffle(data: { shuffle: boolean }): void {
    if (this.selectedSessionId)
      void this.player.setShuffle(
        data.shuffle,
        nativeTarget(this.selectedSessionId),
      );
    else if (this.activeFallback === "vlc") void this.vlc.command("pl_random");
  }

  public handleStop(): void {
    this.mediaIntentGeneration++;
    this.ownerControlLockUntil = Date.now() + 20_000;
    this.applySessionTransportIntent(false);
    void this.sendMediaCommand(
      (target) =>
        this.sendTargetedMediaCommand("pause", target, () =>
          this.player.pause(nativeTarget(target)),
        ),
      13,
      "pl_stop",
      "stop",
    );
  }

  private async setVolume(volume: number): Promise<void> {
    try {
      if (volume > 0 && (await loudness.getMuted()))
        await loudness.setMuted(false);
      await loudness.setVolume(volume);
      this.publishVolume(volume);
    } catch (error) {
      console.error(
        `Failed to set volume to ${volume}! It may be due to an unsupported OS: `,
        error,
      );
    }
  }

  private publishVolume(volume: number): void {
    this.cachedVolume = volume;
    this.volumeCacheUpdatedAt = Date.now();
    if (!this.lastSong || this.lastSong.volume === volume) return;
    this.sendSong({
      ...this.lastSong,
      volume,
      track_progress: this.getProjectedProgress(),
    });
  }

  public async handleVolume(data: { volume: number }): Promise<void> {
    if (!Number.isFinite(data.volume)) {
      console.error("Volume is required");
      return;
    }

    // Only the latest value matters while a previous one is being applied.
    this.pendingVolume = Math.min(100, Math.max(0, Math.round(data.volume)));
    if (this.volumeBusy) return;
    this.volumeBusy = true;
    try {
      while (this.pendingVolume != null) {
        const volume = this.pendingVolume;
        this.pendingVolume = null;
        await this.setVolume(volume);
      }
    } finally {
      this.volumeBusy = false;
    }
  }

  public static getInstance(): MediaStore {
    if (!MediaStore.instance) MediaStore.instance = new MediaStore();
    return MediaStore.instance;
  }
}
