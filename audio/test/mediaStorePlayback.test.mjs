// Execute the real MediaStore. Only OS/media adapters, the clock and output are faked.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(new URL("../package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(
  new URL("../server/mediaStore.ts", import.meta.url),
  "utf8",
);
const { code } = transformSync(source, {
  loader: "ts",
  format: "cjs",
  target: "node18",
});
const browserId = "firefox.exe";
const legacyIds = {
  jriver: "Media Center 33.exe",
  mediamonkey: "MediaMonkey.exe",
  wmp: "wmplayer.exe",
};

function mediaMessage(id, overrides = {}) {
  return {
    id: `track:${id}`,
    deviceId: id,
    device: id,
    trackName: `Track from ${id}`,
    trackDuration: 2_400_000,
    trackProgress: 60_000,
    isPlaying: true,
    canFastForward: true,
    canSkip: true,
    ...overrides,
  };
}

function legacyStatus(kind, overrides = {}) {
  return {
    id: `file:${kind}`,
    title: `${kind} song`,
    artist: `${kind} artist`,
    album: "Album",
    durationMs: 240_000,
    positionMs: 40_000,
    startedAtMs: 90_000,
    isPlaying: true,
    hasAudioSession: true,
    ...overrides,
  };
}

function fixture(platform = "win32") {
  let now = 100_000;
  let sentAt = now;
  let receive;
  let timerId = 0;
  const timers = new Map();
  const output = [];
  const commands = [];
  const state = {
    running: [],
    current: null,
    audible: null,
    timelines: new Map(),
    legacy: {},
    artwork: async () => undefined,
  };
  const artworkRequests = [];
  const imageRequests = [];
  const unexpectedOsCall = () => {
    throw new Error("A playback unit test attempted a real OS operation");
  };
  class FakeNowPlaying {
    constructor(listener) {
      receive = listener;
    }
    unsubscribe() {
      return Promise.resolve();
    }
    play(id) {
      commands.push(["native-play", id]);
      return state.nativePlay ? state.nativePlay(id) : Promise.resolve();
    }
    pause(id) {
      commands.push(["native-pause", id]);
      return Promise.resolve();
    }
    seekTo(position, id) {
      commands.push(["native-seek", id, position]);
      return Promise.resolve();
    }
  }
  class FakeMediaBridge {
    async getRunningLegacyPlayers() {
      return [...state.running];
    }
    async getCurrentSession() {
      return state.current;
    }
    async getActiveAudioPlayer() {
      return state.audible && { ...state.audible };
    }
    async getTimeline(id) {
      const value = state.timelines.get(id);
      return typeof value === "function"
        ? value()
        : value
          ? { ...value }
          : null;
    }
    async getJriverStatus() {
      return state.legacy.jriver ? { ...state.legacy.jriver } : null;
    }
    async getMediaMonkeyStatus() {
      return typeof state.legacy.mediamonkey === "function"
        ? state.legacy.mediamonkey()
        : state.legacy.mediamonkey
          ? { ...state.legacy.mediamonkey }
          : null;
    }
    async getMediaFileInfo(path) {
      return state.tags?.[path] || null;
    }
    async getWmpStatus() {
      return state.legacy.wmp ? { ...state.legacy.wmp } : null;
    }
    async command(...args) {
      commands.push(args);
      return state.command ? state.command(...args) : true;
    }
    async jriverCommand(...args) {
      commands.push(["jriver", ...args]);
      return true;
    }
    async mediaMonkeyCommand(...args) {
      commands.push(["mediamonkey", ...args]);
      return true;
    }
    async wmpCommand(...args) {
      commands.push(["wmp", ...args]);
      return true;
    }
    stop() {}
  }
  class FakeVlc {
    async getStatus() {
      return state.vlc ? structuredClone(state.vlc) : null;
    }
    async command() {
      return true;
    }
    async seek() {
      return true;
    }
  }
  class FakeMpc {
    async getStatus() {
      const all = (state.mpc || []).filter((status) => status.file);
      return structuredClone(
        all.find((status) => status.state === 2) ||
          all.find((status) => status.state === 1) ||
          null,
      );
    }
    async command(variant, command) {
      commands.push(["mpc", variant, command]);
      return true;
    }
    async seek(variant, positionMs) {
      commands.push(["mpc", variant, "seek", positionMs]);
      return true;
    }
  }
  const boundaries = {
    "@deskthing/server": {
      DeskThing: {
        sendSong: (song) => {
          sentAt = now;
          output.push(structuredClone(song));
        },
      },
    },
    "@deskthing/types": require("@deskthing/types"),
    "./nowplayingWrapper": { NowPlaying: FakeNowPlaying },
    "./imageUtils": {
      saveImage: async (image) => {
        imageRequests.push(image);
        return image;
      },
      saveLocalArtwork: async (...args) => {
        artworkRequests.push(args);
        return state.artwork(...args);
      },
      clearLocalArtworkCache() {},
    },
    "node:crypto": require("node:crypto"),
    "node:child_process": { spawn: unexpectedOsCall },
    loudness: {
      getVolume: async () => 75,
      setVolume: unexpectedOsCall,
      setMuted: unexpectedOsCall,
    },
    "./vlcHttp": { VlcHttpClient: FakeVlc },
    "./mpcWeb": { MpcWebClient: FakeMpc },
    "./windowsMediaBridge": { WindowsMediaBridge: FakeMediaBridge },
  };
  const module = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    "Date",
    "process",
    "setTimeout",
    "clearTimeout",
    code,
  )(
    (id) => {
      if (!(id in boundaries))
        throw new Error(`Unmocked playback dependency: ${id}`);
      return boundaries[id];
    },
    module,
    module.exports,
    { now: () => now },
    { platform },
    (callback, delay) => {
      timers.set(++timerId, { callback, delay, at: now + delay });
      return timerId;
    },
    (id) => timers.delete(id),
  );
  const store = new module.exports.MediaStore();
  return {
    store,
    state,
    output,
    loudness: boundaries.loudness,
    commands,
    artworkRequests,
    imageRequests,
    last: () => output.at(-1),
    // Progress the client shows: the last one sent, moved forward by the clock.
    shown: () =>
      output.at(-1).track_progress +
      (output.at(-1).is_playing ? now - sentAt : 0),
    advance: (ms) => {
      now += ms;
    },
    receive: (message) => receive(message),
    async fireTimer(delay) {
      const next = [...timers].find(([, timer]) => timer.delay === delay);
      assert.ok(next, `expected pending ${delay}ms recovery timer`);
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].callback();
      for (let step = 0; step < 50; step++) await Promise.resolve();
    },
    async poll(ms = 300) {
      now += ms;
      await store.handleRefresh();
    },
    async settle() {
      for (let i = 0; i < 8; i += 1) {
        now += 300;
        await store.handleRefresh();
      }
    },
    audible(kind) {
      state.audible = {
        process: legacyIds[kind] || kind,
        title: `${kind} song`,
        windowHandle: 1,
        peak: 0.8,
      };
    },
  };
}

async function startYoutube(f) {
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_000,
    isPlaying: true,
  });
  await f.receive(
    mediaMessage(browserId, { trackName: "Long YouTube video - YouTube" }),
  );
  await f.poll();
  assert.equal(f.last().track_name, "Long YouTube video");
}

const activateLegacy = (f, kind, status) =>
  f.store[
    `activate${kind === "jriver" ? "Jriver" : kind === "mediamonkey" ? "MediaMonkey" : "Wmp"}Fallback`
  ](status);

const finishArtwork = async () => {
  for (let step = 0; step < 20; step++) await Promise.resolve();
};

for (const kind of ["mediamonkey", "wmp"]) {
  test(`${kind} publishes exact-file artwork asynchronously without delaying playback`, async () => {
    const f = fixture();
    let complete;
    f.state.artwork = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const status = legacyStatus(kind, { id: "D:\\Music\\Artist\\Track.mp3" });
    await activateLegacy(f, kind, status);
    assert.equal(f.last().track_name, status.title);
    assert.equal(f.last().thumbnail, null);
    assert.equal(f.artworkRequests[0][0], status.id);
    complete("/resource/image/audio/cover.png");
    await finishArtwork();
    assert.equal(f.last().thumbnail, "/resource/image/audio/cover.png");
    for (let step = 0; step < 10; step++) {
      f.advance(200);
      await activateLegacy(f, kind, {
        ...status,
        positionMs: 42_000 + step * 200,
      });
    }
    assert.equal(f.last().thumbnail, "/resource/image/audio/cover.png");
    assert.equal(
      f.artworkRequests.length,
      1,
      "no native artwork extraction on progression ticks",
    );
    assert.deepEqual(f.commands, []);
  });

  test(`${kind} late artwork cannot replace a newer track, browser owner, or stopped store`, async () => {
    for (const change of ["track", "owner", "stop"]) {
      const f = fixture();
      const pending = [];
      f.state.artwork = () => new Promise((resolve) => pending.push(resolve));
      const status = legacyStatus(kind, { id: "D:\\Music\\Old.mp3" });
      await activateLegacy(f, kind, status);
      if (change === "track")
        await activateLegacy(f, kind, {
          ...status,
          id: "D:\\Music\\New.mp3",
          title: "New track",
        });
      if (change === "owner") await startYoutube(f);
      if (change === "stop") f.store.stop();
      const count = f.output.length;
      pending[0]("/resource/image/audio/old.png");
      await finishArtwork();
      assert.equal(f.output.length, count, change);
      assert.notEqual(f.last().thumbnail, "/resource/image/audio/old.png");
    }
  });

  test(`${kind} missing artwork is checked at most every five seconds`, async () => {
    const f = fixture();
    const status = legacyStatus(kind);
    await activateLegacy(f, kind, status);
    await finishArtwork();
    for (let step = 0; step < 10; step++) {
      f.advance(200);
      await activateLegacy(f, kind, status);
    }
    assert.equal(f.artworkRequests.length, 1);
    f.advance(5_000);
    await activateLegacy(f, kind, status);
    await finishArtwork();
    assert.equal(
      f.artworkRequests.length,
      2,
      "inexpensive stat may notice changed embedded art",
    );
  });
}

test("MediaMonkey reuses native artwork only for exact current title, album and artist", async () => {
  for (const matching of [true, false]) {
    const f = fixture();
    const status = legacyStatus("mediamonkey");
    const id = legacyIds.mediamonkey;
    f.store.sessions.set(id, {
      id,
      player: "mediamonkey",
      updatedAt: 100_000,
      playingSince: 100_000,
      message: mediaMessage(id, {
        trackName: matching ? status.title : "Old track",
        artist: [status.artist],
        album: status.album,
        thumbnail: "/resource/image/audio/native.png",
      }),
    });
    await f.store.activateMediaMonkeyFallback(status, id);
    await finishArtwork();
    assert.equal(
      f.last().thumbnail,
      matching ? "/resource/image/audio/native.png" : null,
    );
    assert.equal(f.artworkRequests.length, matching ? 0 : 1);
  }
});

test("unchanged native MediaMonkey artwork is saved once and never triggers local extraction", async () => {
  const f = fixture();
  const status = legacyStatus("mediamonkey");
  const id = legacyIds.mediamonkey;
  f.store.sessions.set(id, {
    id,
    player: "mediamonkey",
    updatedAt: 100_000,
    playingSince: 100_000,
    message: mediaMessage(id, {
      trackName: status.title,
      artist: [status.artist],
      album: status.album,
      thumbnail: "data:image/png;base64,aW1hZ2U=",
    }),
  });
  for (let step = 0; step < 4; step++) {
    f.advance(6_000);
    await f.store.activateMediaMonkeyFallback(status, id);
    await finishArtwork();
  }
  assert.equal(f.imageRequests.length, 1);
  assert.equal(f.artworkRequests.length, 0);
});

test("YouTube progresses on exact timeline polls even without new native metadata events", async () => {
  const f = fixture();
  await startYoutube(f);
  for (const positionMs of [61_000, 62_000, 63_000]) {
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs,
      isPlaying: true,
    });
    await f.poll(1_000);
    assert.equal(f.last().track_progress, positionMs);
  }
  assert.equal(f.last().track_duration, 2_400_000);
  assert.deepEqual(f.commands, []);
});

async function joinRunningVideo(timeline) {
  const f = fixture();
  f.state.timelines.set(browserId, {
    durationMs: 6_000_000,
    positionMs: 96_000,
    isPlaying: true,
    ...timeline,
  });
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Long YouTube video - YouTube",
      trackProgress: 96_000,
      trackDuration: 6_000_000,
    }),
  );
  await f.poll();
  return f;
}

test("a video already playing at startup resumes from its real position, not its last published one", async () => {
  const f = await joinRunningVideo({ elapsedMs: 3_600_000 });
  const first = f.last().track_progress;
  assert.ok(
    Math.abs(first - 3_696_000) < 1_000,
    `unexpected start position ${first}`,
  );

  // The published position stays fixed while its age grows: no double counting.
  f.state.timelines.set(browserId, {
    durationMs: 6_000_000,
    positionMs: 96_000,
    elapsedMs: 3_610_000,
    isPlaying: true,
  });
  await f.poll(10_000);
  assert.ok(Math.abs(f.last().track_progress - first - 10_000) < 1_000);

  // A fresh seek published by the browser is still followed at once.
  f.state.timelines.set(browserId, {
    durationMs: 6_000_000,
    positionMs: 500_000,
    elapsedMs: 100,
    isPlaying: true,
  });
  await f.poll();
  assert.ok(Math.abs(f.last().track_progress - 500_000) < 1_000);
});

test("startup ignores the position age when paused or when it would pass the end", async () => {
  for (const timeline of [
    { elapsedMs: 3_600_000, isPlaying: false },
    { elapsedMs: 9_000_000 },
  ]) {
    const f = await joinRunningVideo(timeline);
    assert.ok(
      Math.abs(f.store.sessionTimelines.get(browserId).positionMs - 96_000) <
        1_000,
    );
  }
});

test("external YouTube seeks forward and backward replace the running timeline immediately", async () => {
  const f = fixture();
  await startYoutube(f);
  for (const positionMs of [1_500_000, 35_000, 2_100_000]) {
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs,
      isPlaying: true,
    });
    await f.poll();
    assert.equal(f.last().track_progress, positionMs);
    assert.equal(f.last().is_playing, true);
  }
  assert.deepEqual(f.commands, []);
});

test("a DeskThing seek stays visible during delayed browser samples and accepts confirmation", async () => {
  const f = fixture();
  await startYoutube(f);
  f.store.handleSeek({ positionMs: 1_500_000 });
  await Promise.resolve();
  assert.deepEqual(f.commands.at(-1), ["seek", browserId, 1_500_000]);
  await f.poll(1_000);
  assert.equal(f.last().track_progress, 1_501_000);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 1_502_000,
    isPlaying: true,
  });
  await f.poll(1_000);
  assert.equal(f.last().track_progress, 1_502_000);
});

test("an external YouTube seek while paused is reflected without waiting ten seconds", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 900_000,
    isPlaying: false,
  });
  await f.poll();
  await f.poll();
  assert.equal(f.last().track_progress, 900_000);
  assert.equal(f.last().is_playing, false);
});

for (const kind of Object.keys(legacyIds)) {
  test(`${kind} keeps advancing when an old browser Playing event arrives`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    f.audible(kind);
    // This browser session was already playing before the local reader became owner.
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 60_000,
      isPlaying: true,
    });
    await f.receive(
      mediaMessage(browserId, { trackName: "Old background YouTube" }),
    );
    await activateLegacy(f, kind, f.state.legacy[kind]);
    assert.equal(f.last().track_name, `${kind} song`);
    await f.receive(
      mediaMessage(browserId, { trackName: "Old background YouTube" }),
    );
    f.state.legacy[kind].positionMs = 45_000;
    const previousCount = f.output.length;
    await f.settle();
    assert.equal(f.last().track_name, `${kind} song`);
    assert.ok(
      f.last().track_progress >= 45_000 && f.last().track_progress <= 47_400,
      `progress must follow the actual reader; received ${f.last().track_progress}`,
    );
    assert.ok(
      f.output.length > previousCount,
      "the actual player must keep publishing progress",
    );
    assert.ok(
      f.output
        .slice(previousCount)
        .every((song) => song.track_name === `${kind} song`),
    );
  });

  test(`a browser timeline request finishing after ${kind} takes over cannot replace its track`, async () => {
    const f = fixture();
    await startYoutube(f);
    let completeTimeline;
    f.state.timelines.set(
      browserId,
      () =>
        new Promise((resolve) => {
          completeTimeline = resolve;
        }),
    );
    const pendingBrowser = f.poll();
    for (let i = 0; i < 20 && !completeTimeline; i += 1)
      await Promise.resolve();
    assert.equal(typeof completeTimeline, "function");
    // The poll and native callbacks can overlap; exercise the real fallback activation.
    await activateLegacy(f, kind, legacyStatus(kind));
    const previousCount = f.output.length;
    completeTimeline({
      durationMs: 2_400_000,
      positionMs: 61_000,
      isPlaying: true,
    });
    await pendingBrowser;
    assert.equal(f.last().track_name, `${kind} song`);
    assert.ok(
      f.output
        .slice(previousCount)
        .every((song) => song.track_name === `${kind} song`),
    );
  });
}

for (const [previous, next] of Object.keys(legacyIds).flatMap((previous) =>
  Object.keys(legacyIds)
    .filter((next) => next !== previous)
    .map((next) => [previous, next]),
)) {
  test(`automatic playback changes from paused ${previous} to newly playing ${next}`, async () => {
    const f = fixture();
    f.state.running = Object.keys(legacyIds);
    f.state.legacy[previous] = legacyStatus(previous);
    f.audible(previous);
    await f.settle();
    assert.equal(f.last().track_name, `${previous} song`);
    f.state.legacy[previous].isPlaying = false;
    f.state.legacy[next] = legacyStatus(next);
    f.audible(next);
    f.state.current = { id: legacyIds[next], isPlaying: true };
    f.state.timelines.set(legacyIds[next], {
      durationMs: 240_000,
      positionMs: 40_000,
      isPlaying: true,
    });
    await f.receive(
      mediaMessage(legacyIds[next], {
        trackName: `${next} song`,
        trackDuration: 240_000,
        trackProgress: 40_000,
      }),
    );
    await f.settle();
    assert.equal(f.last().track_name, `${next} song`);
    assert.equal(f.last().is_playing, true);
    assert.equal(f.last().track_duration, 240_000);
    assert.ok(
      f.last().track_progress >= 40_000 && f.last().track_progress <= 42_400,
    );
  });
}

test("a single stale paused-browser sample does not rewind the playback position", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 5_000,
    isPlaying: false,
  });
  await f.poll();
  assert.equal(f.last().track_progress, 60_300);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  assert.equal(f.last().track_progress, 60_300);
});

test("two fresh Playing timelines release an earlier pause state on the same YouTube owner", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  assert.equal(f.last().is_playing, false);
  const pausedPosition = f.last().track_progress;
  f.state.current = { id: browserId, isPlaying: true };
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: true,
  });
  await f.poll(300);
  await f.poll(300);
  assert.equal(
    f.last().is_playing,
    true,
    "a verified external resume must not wait ten seconds",
  );
  await f.poll(300);
  assert.ok(f.shown() > pausedPosition);
  assert.deepEqual(f.commands, []);
});

test("a same-owner native Play callback and fresh timelines supersede the earlier pause guard", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Long YouTube video - YouTube",
      isPlaying: true,
    }),
  );
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: true,
  });
  await f.poll(300);
  await f.poll(300);
  assert.equal(f.last().is_playing, true);
  assert.deepEqual(f.commands, []);
});

test("duplicate opposite-state reads in the same instant do not count as two fresh observations", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  const session = f.store.sessions.get(browserId);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: true,
  });
  await f.store.refreshSessionTimeline(session, true);
  await f.store.refreshSessionTimeline(session, true);
  assert.equal(f.store.sessionTimelines.get(browserId).isPlaying, false);
  f.advance(250);
  await f.store.refreshSessionTimeline(session, true);
  assert.equal(f.store.sessionTimelines.get(browserId).isPlaying, true);
});

test("two fresh Paused timelines supersede a recent explicit YouTube Play", async () => {
  const f = fixture();
  await startYoutube(f);
  f.store.handlePlay();
  await Promise.resolve();
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_600,
    isPlaying: false,
  });
  await f.poll(300);
  await f.poll(300);
  assert.equal(f.last().is_playing, false);
  const pausedPosition = f.last().track_progress;
  await f.poll(300);
  assert.equal(f.last().track_progress, pausedPosition);
  assert.deepEqual(
    f.commands,
    [["play", browserId]],
    "observation must not countermand the external pause",
  );
});

test("one opposite browser state sample cannot toggle playback or bypass later confirmation", async () => {
  for (const initialPlaying of [true, false]) {
    const f = fixture();
    await startYoutube(f);
    if (initialPlaying) f.store.handlePlay();
    else {
      f.state.timelines.set(browserId, {
        durationMs: 2_400_000,
        positionMs: 60_300,
        isPlaying: false,
      });
      await f.poll();
    }
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 5_000,
      isPlaying: !initialPlaying,
    });
    await f.poll(300);
    assert.equal(f.last().is_playing, initialPlaying);
    assert.ok(f.shown() >= 60_300);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 60_900,
      isPlaying: initialPlaying,
    });
    await f.poll(300);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 61_200,
      isPlaying: !initialPlaying,
    });
    await f.poll(300);
    assert.equal(
      f.last().is_playing,
      initialPlaying,
      "the isolated candidate was reset",
    );
    await f.poll(300);
    assert.equal(f.last().is_playing, !initialPlaying);
  }
});

test("a confirmed external resume retains position protection and still accepts forward and backward seeks", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: false,
  });
  await f.poll();
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_300,
    isPlaying: true,
  });
  await f.poll(300);
  await f.poll(300);
  assert.equal(f.last().is_playing, true);
  for (const positionMs of [900_000, 35_000]) {
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs,
      isPlaying: true,
    });
    await f.poll(300);
    await f.poll(300);
    assert.ok(
      Math.abs(f.last().track_progress - positionMs) < 1500,
      `confirmed seek must remain effective; got ${f.last().track_progress}`,
    );
  }
  assert.deepEqual(f.commands, []);
});

function zeroTimelineSession(f, settle = false) {
  const message = mediaMessage(browserId, {
    trackName: "New YouTube video",
    trackDuration: 0,
    trackProgress: 0,
  });
  const session = {
    id: browserId,
    player: "other",
    message,
    updatedAt: settle ? 100_000 : 99_000,
    playingSince: 99_000,
  };
  f.store.sessions.set(browserId, session);
  f.store.selectedSessionId = browserId;
  f.store.nowPlayingInfo = message;
  f.state.timelines.set(browserId, {
    durationMs: 0,
    positionMs: 0,
    isPlaying: true,
  });
  return session;
}

const flushTasks = async () => {
  for (let step = 0; step < 50; step++) await Promise.resolve();
};

test("zero-timeline recovery remains functional and concurrent pollers share one pause/play attempt", async () => {
  const f = fixture();
  const session = zeroTimelineSession(f);
  f.state.command = async (command) => {
    if (command === "play")
      f.state.timelines.set(browserId, {
        durationMs: 300_000,
        positionMs: 20_000,
        isPlaying: true,
      });
    return true;
  };
  const first = f.store.refreshSessionTimeline(session, true);
  const concurrent = f.store.refreshSessionTimeline(session, true);
  await flushTasks();
  assert.deepEqual(f.commands, [["pause", browserId]]);
  await f.fireTimer(500);
  await f.fireTimer(750);
  await f.fireTimer(1_000);
  await Promise.all([first, concurrent]);
  assert.deepEqual(f.commands, [
    ["pause", browserId],
    ["play", browserId],
  ]);
  assert.equal(f.store.sessionTimelines.get(browserId).durationMs, 300_000);
  assert.equal(f.store.sessionTimelines.get(browserId).isPlaying, true);
});

test("a verified pause after the first Firefox recovery Play never causes a second Play", async () => {
  const f = fixture();
  const session = zeroTimelineSession(f);
  const pending = f.store.refreshSessionTimeline(session, true);
  await flushTasks();
  await f.fireTimer(500);
  f.state.timelines.set(browserId, {
    durationMs: 300_000,
    positionMs: 20_000,
    isPlaying: true,
  });
  await f.fireTimer(750);
  f.state.timelines.set(browserId, {
    durationMs: 300_000,
    positionMs: 20_250,
    isPlaying: false,
  });
  await f.fireTimer(1_000);
  await pending;
  assert.deepEqual(f.commands, [
    ["pause", browserId],
    ["play", browserId],
  ]);
  assert.equal(f.store.sessionTimelines.get(browserId).isPlaying, false);
  assert.equal(f.store.sessionTimelines.get(browserId).durationMs, 300_000);
});

test("a fresh paused timeline during Firefox settling cancels recovery before any transport", async () => {
  const f = fixture();
  const session = zeroTimelineSession(f, true);
  const pending = f.store.refreshSessionTimeline(session, true);
  await flushTasks();
  f.state.timelines.set(browserId, {
    durationMs: 0,
    positionMs: 0,
    isPlaying: false,
  });
  await f.fireTimer(750);
  await pending;
  assert.deepEqual(f.commands, []);
  assert.equal(f.store.sessionTimelines.get(browserId).isPlaying, false);
});

for (const stage of ["settle", "resume", "read", "verify"]) {
  for (const cancellation of [
    "stop",
    "pause",
    "stop-command",
    "seek",
    "owner",
    "track",
  ]) {
    test(`Firefox recovery ${stage} wait is retired by ${cancellation}`, async () => {
      const f = fixture();
      const session = zeroTimelineSession(f, stage === "settle");
      const pending = f.store.refreshSessionTimeline(session, true);
      await flushTasks();
      if (stage === "read" || stage === "verify") await f.fireTimer(500);
      if (stage === "verify") await f.fireTimer(750);
      if (cancellation === "stop") f.store.stop();
      if (cancellation === "pause") f.store.handlePause();
      if (cancellation === "stop-command") f.store.handleStop();
      if (cancellation === "seek") f.store.handleSeek({ positionMs: 45_000 });
      if (cancellation === "owner")
        await activateLegacy(f, "mediamonkey", legacyStatus("mediamonkey"));
      if (cancellation === "track")
        await f.receive(
          mediaMessage(browserId, {
            id: "newer-video",
            trackName: "Another video",
          }),
        );
      await flushTasks();
      const commandsAfterCancellation = structuredClone(f.commands);
      const timer =
        stage === "settle" || stage === "read"
          ? 750
          : stage === "resume"
            ? 500
            : 1_000;
      await f.fireTimer(timer);
      await pending;
      assert.deepEqual(
        f.commands,
        commandsAfterCancellation,
        "no later recovery command may override the new state",
      );
      assert.equal(f.store.browserTimelineRecoveries.size, 0);
    });
  }
}

test("STOP while a Firefox recovery Play is in flight cannot fall back to native Play", async () => {
  const f = fixture();
  const session = zeroTimelineSession(f);
  let finishPlay;
  f.state.command = (command) =>
    command === "play"
      ? new Promise((resolve) => {
          finishPlay = resolve;
        })
      : true;
  const pending = f.store.refreshSessionTimeline(session, true);
  await flushTasks();
  await f.fireTimer(500);
  f.store.stop();
  finishPlay(false);
  await pending;
  assert.deepEqual(f.commands, [
    ["pause", browserId],
    ["play", browserId],
  ]);
  assert.equal(f.store.sessionTimelines.has(browserId), false);
});

for (const boundary of [
  "initial-query",
  "fresh-query",
  "pause-command",
  "refreshed-query",
  "verified-query",
]) {
  test(`STOP retires a Firefox recovery awaiting ${boundary}`, async () => {
    const f = fixture();
    const session = zeroTimelineSession(f);
    let finishResponse;
    let reads = 0;
    const targetRead = {
      "initial-query": 1,
      "fresh-query": 2,
      "refreshed-query": 3,
      "verified-query": 4,
    }[boundary];
    f.state.timelines.set(browserId, () => {
      reads++;
      return reads === targetRead
        ? new Promise((resolve) => {
            finishResponse = resolve;
          })
        : { durationMs: 0, positionMs: 0, isPlaying: true };
    });
    if (boundary === "pause-command") {
      f.state.command = (command) =>
        command === "pause"
          ? new Promise((resolve) => {
              finishResponse = resolve;
            })
          : true;
    }
    const pending = f.store.refreshSessionTimeline(session, true);
    await flushTasks();
    if (boundary === "refreshed-query" || boundary === "verified-query") {
      await f.fireTimer(500);
      await f.fireTimer(750);
    }
    if (boundary === "verified-query") await f.fireTimer(1_000);
    assert.equal(typeof finishResponse, "function");
    f.store.stop();
    const commandsBeforeResponse = structuredClone(f.commands);
    finishResponse(
      boundary === "pause-command"
        ? true
        : { durationMs: 300_000, positionMs: 20_000, isPlaying: true },
    );
    await pending;
    assert.deepEqual(f.commands, commandsBeforeResponse);
    assert.equal(f.store.sessionTimelines.has(browserId), false);
  });
}

test("a failed Firefox recovery Play still uses its native fallback while the intent remains current", async () => {
  const f = fixture();
  const session = zeroTimelineSession(f);
  f.state.command = async (command) => command !== "play";
  f.state.nativePlay = async () => {
    f.state.timelines.set(browserId, {
      durationMs: 300_000,
      positionMs: 20_000,
      isPlaying: true,
    });
  };
  const pending = f.store.refreshSessionTimeline(session, true);
  await flushTasks();
  await f.fireTimer(500);
  await f.fireTimer(750);
  await f.fireTimer(1_000);
  await pending;
  assert.deepEqual(f.commands, [
    ["pause", browserId],
    ["play", browserId],
    ["native-play", browserId],
  ]);
  assert.equal(f.store.sessionTimelines.get(browserId).durationMs, 300_000);
});

test("changing owner during the native recovery fallback cannot publish a stale Firefox timeline", async () => {
  const f = fixture();
  const session = zeroTimelineSession(f);
  let finishNativePlay;
  f.state.command = async (command) => command !== "play";
  f.state.nativePlay = () =>
    new Promise((resolve) => {
      finishNativePlay = resolve;
    });
  const pending = f.store.refreshSessionTimeline(session, true);
  await flushTasks();
  await f.fireTimer(500);
  await activateLegacy(f, "wmp", legacyStatus("wmp"));
  finishNativePlay();
  await pending;
  assert.equal(f.store.sessionTimelines.has(browserId), false);
  assert.equal(f.last().device_id, "fallback:wmp:local");
});

for (const microtaskDepth of [1, 2]) {
  for (const cancellation of ["stop", "pause", "seek", "owner", "track"]) {
    test(`Firefox recovery continuation ignores ${cancellation} after its final check (microtask depth ${microtaskDepth})`, async () => {
      const f = fixture();
      const session = zeroTimelineSession(f);
      let reads = 0;
      let invalidated = false;
      const cacheWrites = [];
      const set = f.store.sessionTimelines.set.bind(f.store.sessionTimelines);
      f.store.sessionTimelines.set = (...args) => {
        cacheWrites.push({ invalidated, stopped: f.store.stopped });
        return set(...args);
      };
      f.state.timelines.set(browserId, () => {
        reads++;
        if (reads === 4) {
          let remaining = microtaskDepth;
          const later = () => {
            if (remaining-- > 0) {
              queueMicrotask(later);
              return;
            }
            invalidated = true;
            if (cancellation === "stop") f.store.stop();
            if (cancellation === "pause") f.store.handlePause();
            if (cancellation === "seek")
              f.store.handleSeek({ positionMs: 45_000 });
            if (cancellation === "owner")
              void activateLegacy(f, "wmp", legacyStatus("wmp"));
            if (cancellation === "track")
              void f.receive(
                mediaMessage(browserId, {
                  id: "newer-video",
                  trackName: "Another video",
                }),
              );
          };
          queueMicrotask(later);
          return { durationMs: 300_000, positionMs: 20_000, isPlaying: true };
        }
        return { durationMs: 0, positionMs: 0, isPlaying: true };
      });
      const pending = f.store.refreshSessionTimeline(session, true);
      await flushTasks();
      await f.fireTimer(500);
      await f.fireTimer(750);
      await f.fireTimer(1_000);
      await pending;
      await flushTasks();
      assert.equal(invalidated, true);
      assert.equal(
        cacheWrites.some((write) => write.invalidated || write.stopped),
        false,
        "the outer await continuation must revalidate before applying the recovered timeline",
      );
      assert.equal(f.store.sessionTimelines.has(browserId), false);
    });
  }
}

test("a different video started in an already-playing browser takes ownership from JRiver", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.running = ["jriver"];
  f.state.legacy.jriver = legacyStatus("jriver");
  f.audible("jriver");
  await f.settle();
  assert.equal(f.last().track_name, "jriver song");
  f.state.timelines.set(browserId, {
    durationMs: 1_800_000,
    positionMs: 5_000,
    isPlaying: true,
  });
  f.state.current = { id: browserId, isPlaying: true };
  f.audible(browserId);
  await f.receive(
    mediaMessage(browserId, {
      id: "new-video",
      trackName: "Newly opened YouTube video",
    }),
  );
  await f.settle();
  assert.equal(f.last().track_name, "Newly opened YouTube video");
  assert.equal(f.last().track_duration, 1_800_000);
});

test("an old Windows current-session hint cannot reclaim a newer playing browser after cooldown", async () => {
  const f = fixture();
  await startYoutube(f);
  f.advance(500);
  f.state.timelines.set("msedge.exe", {
    durationMs: 900_000,
    positionMs: 10_000,
    isPlaying: true,
  });
  await f.receive(
    mediaMessage("msedge.exe", { trackName: "Newer foreground video" }),
  );
  f.state.current = { id: "msedge.exe", isPlaying: true };
  await f.settle();
  assert.equal(f.last().track_name, "Newer foreground video");
  f.state.current = { id: browserId, isPlaying: true };
  for (let i = 0; i < 12; i += 1) {
    await f.poll(1_000);
    assert.equal(f.last().track_name, "Newer foreground video");
  }
});

test("an explicitly preferred reader remains selected when another player starts", async () => {
  const f = fixture();
  f.store.setPreferredPlayer("jriver");
  f.state.running = ["jriver"];
  f.state.legacy.jriver = legacyStatus("jriver");
  await f.settle();
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_000,
    isPlaying: true,
  });
  await f.receive(mediaMessage(browserId));
  f.state.current = { id: browserId, isPlaying: true };
  f.audible(browserId);
  await f.settle();
  assert.equal(f.last().track_name, "jriver song");
});

for (const kind of Object.keys(legacyIds)) {
  test(`a resumed browser takes over ${kind} when Windows confirms Play without another metadata event`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 60_000,
      isPlaying: false,
    });
    await f.receive(
      mediaMessage(browserId, {
        trackName: "Quiet YouTube tab",
        isPlaying: false,
      }),
    );
    f.audible(kind);
    await f.settle();
    assert.equal(f.last().track_name, `${kind} song`);
    f.state.current = { id: browserId, isPlaying: true };
    f.audible(browserId);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 61_000,
      isPlaying: true,
    });
    await f.settle();
    assert.equal(f.last().track_name, "Quiet YouTube tab");
    assert.equal(f.last().is_playing, true);
  });
}

test("a Windows Playing hint contradicted by the exact browser timeline cannot take ownership", async () => {
  const f = fixture();
  f.state.running = ["jriver"];
  f.state.legacy.jriver = legacyStatus("jriver");
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 60_000,
    isPlaying: false,
  });
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Quiet YouTube tab",
      isPlaying: false,
    }),
  );
  f.audible("jriver");
  await f.settle();
  f.state.current = { id: browserId, isPlaying: true };
  f.audible(browserId);
  await f.settle();
  assert.equal(f.last().track_name, "jriver song");
});

test("a louder old browser does not override a newly started browser", async () => {
  const f = fixture();
  await startYoutube(f);
  f.audible(browserId);
  f.advance(500);
  f.state.timelines.set("msedge.exe", {
    durationMs: 900_000,
    positionMs: 10_000,
    isPlaying: true,
  });
  await f.receive(
    mediaMessage("msedge.exe", { trackName: "Newer foreground video" }),
  );
  f.state.current = { id: "msedge.exe", isPlaying: true };
  await f.settle();
  assert.equal(f.last().track_name, "Newer foreground video");
});

for (const kind of Object.keys(legacyIds)) {
  test(`${kind} recovering from an unavailable probe does not steal playback from YouTube`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    f.audible(kind);
    await f.settle();
    f.audible(browserId);
    await startYoutube(f);
    await f.settle();
    f.state.legacy[kind] = null;
    await f.poll();
    await f.poll();
    f.state.legacy[kind] = legacyStatus(kind);
    await f.settle();
    assert.equal(f.last().track_name, "Long YouTube video");
  });

  test(`${kind} progress advances, freezes on pause, resumes and resets for a new track`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    f.audible(kind);
    await f.settle();
    const initial = f.last().track_progress;
    f.state.legacy[kind].positionMs = 50_000;
    await f.settle();
    assert.ok(
      f.last().track_progress >= 50_000 && f.last().track_progress > initial,
    );
    f.store.handlePause();
    await Promise.resolve();
    f.state.legacy[kind] = legacyStatus(kind, {
      positionMs: 52_000,
      isPlaying: false,
    });
    await f.settle();
    assert.equal(f.last().track_progress, 52_000);
    assert.equal(f.last().is_playing, false);
    await f.poll(2_000);
    assert.equal(f.last().track_progress, 52_000);
    f.store.handlePlay();
    await Promise.resolve();
    f.state.legacy[kind] = legacyStatus(kind, {
      positionMs: 55_000,
      isPlaying: true,
    });
    await f.settle();
    assert.ok(f.last().track_progress >= 55_000);
    assert.equal(f.last().is_playing, true);
    f.state.legacy[kind] = legacyStatus(kind, {
      id: `new-file:${kind}`,
      title: `${kind} next song`,
      durationMs: 180_000,
      positionMs: 0,
    });
    await f.settle();
    assert.equal(f.last().track_name, `${kind} next song`);
    assert.equal(f.last().track_duration, 180_000);
    assert.ok(f.last().track_progress >= 0 && f.last().track_progress <= 2_400);
    assert.deepEqual(f.commands.slice(0, 2), [
      [kind, "pause"],
      [kind, "play"],
    ]);
  });
}

for (const kind of ["mediamonkey", "wmp"]) {
  test(`${kind} seeks forward/backward and does not briefly reuse the pre-seek position`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    await f.settle();
    for (const positionMs of [190_000, 15_000]) {
      f.store.handleSeek({ positionMs });
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(f.commands.at(-1), [kind, "seek", positionMs]);
      await f.poll(300);
      assert.ok(
        f.last().track_progress >= positionMs &&
          f.last().track_progress <= positionMs + 300,
      );
      f.state.legacy[kind].positionMs = positionMs + 1_000;
      await f.settle();
      assert.ok(
        f.last().track_progress >= positionMs &&
          f.last().track_progress <= positionMs + 3_400,
      );
    }
  });
}

test("JRiver advertises seeking and holds the requested position until it confirms", async () => {
  const f = fixture();
  f.state.running = ["jriver"];
  f.state.legacy.jriver = legacyStatus("jriver");
  await f.settle();
  assert.ok(
    f
      .last()
      .abilities.includes(
        require("@deskthing/types").SongAbilities.FAST_FORWARD,
      ),
  );
  f.store.handleSeek({ positionMs: 100_000 });
  for (let step = 0; step < 20; step++) await Promise.resolve();
  assert.deepEqual(f.commands, [["jriver", "seek", 100_000]]);
  assert.equal(f.last().track_progress, 100_000);
  await f.poll();
  assert.equal(
    f.last().track_progress,
    100_000,
    "a sample from before the seek does not pull the bar back",
  );
  f.state.legacy.jriver = legacyStatus("jriver", { positionMs: 100_400 });
  await f.poll(2_000);
  assert.equal(f.last().track_progress, 100_400);
});

test("audible MediaMonkey remains owner when its direct probe is unavailable and an old paused browser appears", async () => {
  const f = fixture();
  f.state.running = ["mediamonkey"];
  f.state.legacy.mediamonkey = legacyStatus("mediamonkey", {
    isPlaying: false,
  });
  await f.settle();
  f.state.legacy.mediamonkey = null;
  f.audible("mediamonkey");
  f.state.audible.title = "Hey Jude - MediaMonkey";
  await f.settle();
  assert.equal(f.last().track_name, "Hey Jude");
  assert.equal(f.last().is_playing, true);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 602_457,
    isPlaying: false,
  });
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Old paused YouTube",
      isPlaying: false,
    }),
  );
  await f.settle();
  assert.equal(f.last().track_name, "Hey Jude");
  assert.equal(f.last().is_playing, true);
});

test("a stale browser Playing callback cannot replace native MediaMonkey while its rich direct status is pending", async () => {
  const f = fixture();
  let completeMediaMonkey;
  f.state.running = ["mediamonkey"];
  f.state.legacy.mediamonkey = () =>
    new Promise((resolve) => {
      completeMediaMonkey = resolve;
    });
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 602_457,
    isPlaying: false,
  });
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Old paused YouTube",
      isPlaying: false,
    }),
  );
  f.state.timelines.set(legacyIds.mediamonkey, {
    durationMs: 0,
    positionMs: 0,
    isPlaying: true,
  });
  f.audible("mediamonkey");
  f.state.current = { id: legacyIds.mediamonkey, isPlaying: true };
  f.advance(500);
  await f.receive(
    mediaMessage(legacyIds.mediamonkey, {
      trackName: "Hey Jude",
      trackDuration: 0,
      trackProgress: 0,
    }),
  );
  await f.settle();
  assert.equal(f.last().track_name, "Hey Jude");
  const previousCount = f.output.length;
  f.advance(500);
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Old paused YouTube",
      isPlaying: true,
    }),
  );
  await f.settle();
  assert.equal(f.last().track_name, "Hey Jude");
  assert.ok(
    f.output
      .slice(previousCount)
      .every((song) => song.track_name === "Hey Jude"),
  );
  f.state.legacy.mediamonkey = legacyStatus("mediamonkey", {
    title: "Hey Jude",
    durationMs: 424_488,
    positionMs: 92_114,
  });
  completeMediaMonkey(f.state.legacy.mediamonkey);
  await f.settle();
  assert.equal(f.last().track_name, "Hey Jude");
  assert.equal(f.last().track_duration, 424_488);
  assert.ok(f.last().track_progress >= 92_114);
});

for (const withMetadataEvent of [true, false]) {
  test(`resuming a known YouTube track with a temporary 0/0 timeline reuses its duration without transport repair (${withMetadataEvent ? "callback" : "Windows confirmation"})`, async () => {
    const f = fixture();
    await startYoutube(f);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 60_300,
      isPlaying: false,
    });
    await f.receive(
      mediaMessage(browserId, {
        trackName: "Long YouTube video - YouTube",
        isPlaying: false,
      }),
    );
    await f.poll();
    f.state.running = ["jriver"];
    f.state.legacy.jriver = legacyStatus("jriver");
    f.audible("jriver");
    await f.settle();
    assert.equal(f.last().track_name, "jriver song");
    f.advance(500);
    f.state.timelines.set(browserId, {
      durationMs: 0,
      positionMs: 0,
      isPlaying: true,
    });
    f.state.current = { id: browserId, isPlaying: true };
    f.audible(browserId);
    if (withMetadataEvent) {
      await f.receive(
        mediaMessage(browserId, {
          trackName: "Long YouTube video - YouTube",
          isPlaying: true,
        }),
      );
    }
    // Drive real selection passes, allowing only immediate adapter responses.
    // A repair timer would leave the pass unresolved and therefore fail here.
    for (let i = 0; i < (withMetadataEvent ? 1 : 4); i += 1) {
      let completed = false;
      const pending = f.poll(200).then(() => {
        completed = true;
      });
      for (let step = 0; step < 100 && !completed; step += 1)
        await Promise.resolve();
      assert.deepEqual(
        f.commands,
        [],
        "same-track cache must avoid a pause/play recovery cycle",
      );
      assert.equal(
        completed,
        true,
        "selection must not wait for recovery timers",
      );
      await pending;
    }
    assert.equal(f.last().track_name, "Long YouTube video");
    assert.equal(f.last().track_duration, 2_400_000);
    assert.equal(f.last().is_playing, true);
    assert.ok(f.last().track_progress >= 60_300);
  });
}

for (const kind of Object.keys(legacyIds)) {
  test(`starting YouTube takes ownership while ${kind} is still playing`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    f.audible(kind);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 60_000,
      isPlaying: false,
    });
    await f.receive(
      mediaMessage(browserId, {
        trackName: "YouTube to resume",
        isPlaying: false,
      }),
    );
    await activateLegacy(f, kind, f.state.legacy[kind]);
    await f.poll();
    f.advance(2_000);
    f.state.current = { id: browserId, isPlaying: true };
    f.audible(browserId);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 61_000,
      isPlaying: true,
    });
    await f.receive(
      mediaMessage(browserId, {
        trackName: "YouTube to resume",
        isPlaying: true,
      }),
    );
    await f.settle();
    assert.equal(f.last().track_name, "YouTube to resume");
    assert.equal(f.last().device_id, browserId);
    assert.equal(f.last().is_playing, true);
    f.store.handlePause();
    await Promise.resolve();
    assert.deepEqual(f.commands.at(-1), ["pause", browserId]);
  });

  test(`pausing YouTube then resuming ${kind} transfers playback and commands to ${kind}`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind, { isPlaying: false });
    await startYoutube(f);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 60_300,
      isPlaying: false,
    });
    await f.receive(
      mediaMessage(browserId, {
        trackName: "Long YouTube video - YouTube",
        isPlaying: false,
      }),
    );
    await f.poll();
    f.advance(2_000);
    f.state.legacy[kind].isPlaying = true;
    f.state.current = { id: legacyIds[kind], isPlaying: true };
    f.audible(kind);
    f.state.timelines.set(legacyIds[kind], {
      durationMs: 240_000,
      positionMs: 40_000,
      isPlaying: true,
    });
    await f.receive(
      mediaMessage(legacyIds[kind], {
        trackName: `${kind} song`,
        trackDuration: 240_000,
      }),
    );
    await f.settle();
    assert.equal(f.last().track_name, `${kind} song`);
    assert.equal(f.last().is_playing, true);
    f.store.handlePause();
    await Promise.resolve();
    const lastCommand = f.commands.at(-1);
    assert.ok(
      lastCommand?.[0] === kind ||
        (lastCommand?.[0] === "pause" && lastCommand?.[1] === legacyIds[kind]),
      `pause must target the resumed reader; received ${JSON.stringify(lastCommand)}`,
    );
  });
}

test("closing the browser removes its video instead of leaving a Pause button for a vanished session", async () => {
  const f = fixture();
  await startYoutube(f);
  assert.equal(f.last().is_playing, true);

  // Firefox closed: Windows no longer lists its media session, and node-nowplaying
  // sends no final event. One missing answer may be a transient enumeration gap.
  f.state.timelines.set(browserId, { missing: true });
  await f.poll(300);
  assert.equal(f.last().track_name, "Long YouTube video");

  await f.settle();
  assert.equal(f.last().track_name, "");
  assert.equal(f.last().is_playing, false);
  assert.equal(f.store.sessions.has(browserId), false);
  assert.deepEqual(f.commands, []);
});

test("a single missing-session answer does not drop a browser video that is still playing", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, { missing: true });
  await f.poll(300);
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 62_000,
    isPlaying: true,
  });
  await f.settle();
  assert.equal(f.last().track_name, "Long YouTube video");
  assert.equal(f.store.sessions.has(browserId), true);
});

test("a browser that reopens the same video after closing becomes visible again", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, { missing: true });
  await f.settle();
  assert.equal(f.last().track_name, "");
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 10_000,
    isPlaying: true,
  });
  await f.receive(
    mediaMessage(browserId, { trackName: "Long YouTube video - YouTube" }),
  );
  await f.poll();
  assert.equal(f.last().track_name, "Long YouTube video");
});

test("events that keep arriving for a closed browser session do not bring its Pause button back", async () => {
  const f = fixture();
  await startYoutube(f);
  f.state.timelines.set(browserId, { missing: true });
  await f.settle();
  assert.equal(f.last().track_name, "");
  for (let i = 0; i < 3; i++) {
    await f.receive(
      mediaMessage(browserId, {
        trackName: "Win-Raid Forum - Mozilla Firefox",
      }),
    );
    await f.poll();
    assert.equal(f.last().track_name, "");
    assert.equal(f.last().is_playing, false);
  }
});

test("a browser tab that only keeps a silent audio stream open is not shown as playing", async () => {
  const f = fixture();
  f.state.audible = {
    process: "chrome",
    title: "Win-Raid Forum - Google Chrome",
    windowHandle: 7,
    peak: 0,
  };
  await f.settle();
  assert.ok(!f.output.some((song) => /Win-Raid/.test(song.track_name || "")));
});

test("a browser without a media session stays shown through a short quiet passage", async () => {
  const f = fixture();
  f.state.audible = {
    process: "chrome",
    title: "Radio page - Google Chrome",
    windowHandle: 7,
    peak: 0.4,
  };
  await f.settle();
  assert.equal(f.last().track_name, "Radio page");
  f.state.audible = { ...f.state.audible, peak: 0 };
  await f.poll();
  assert.equal(f.last().track_name, "Radio page");
});

for (const kind of ["jriver", "mediamonkey", "wmp"]) {
  test(`pausing YouTube from the DeskThing keeps it shown while ${kind} plays in the background`, async () => {
    const f = fixture();
    f.state.running = [kind];
    f.state.legacy[kind] = legacyStatus(kind);
    f.audible(kind);
    await f.settle();
    assert.equal(f.last().track_name, `${kind} song`);
    f.advance(1_000);
    f.audible(browserId);
    f.state.current = { id: browserId, isPlaying: true };
    await startYoutube(f);
    await f.settle();
    assert.equal(f.last().track_name, "Long YouTube video");
    f.store.handlePause();
    f.state.current = null;
    f.audible(kind);
    f.state.timelines.set(browserId, {
      durationMs: 2_400_000,
      positionMs: 62_000,
      isPlaying: false,
    });
    await f.settle();
    assert.equal(f.last().track_name, "Long YouTube video");
    assert.equal(f.last().is_playing, false);
    // The next Play must reach the paused video, not the background reader.
    const before = f.commands.length;
    f.store.handlePlay();
    await f.settle();
    assert.ok(
      !f.commands.slice(before).some(([player]) => player === kind),
      `Play must not be sent to ${kind}: ${JSON.stringify(f.commands.slice(before))}`,
    );
  });
}

test("a local reader started after the DeskThing paused YouTube takes the screen at once", async () => {
  const f = fixture();
  await startYoutube(f);
  f.audible(browserId);
  await f.settle();
  f.store.handlePause();
  f.state.timelines.set(browserId, {
    durationMs: 2_400_000,
    positionMs: 62_000,
    isPlaying: false,
  });
  await f.settle();
  f.advance(1_000);
  f.state.running = ["jriver"];
  f.state.legacy.jriver = legacyStatus("jriver");
  f.audible("jriver");
  await f.settle();
  assert.equal(f.last().track_name, "jriver song");
});

test("the periodic pass and a selection pass never decide the owner at the same time", async () => {
  const f = fixture();
  await startYoutube(f);
  let release;
  let calls = 0;
  const bridge = f.store.windowsMedia;
  bridge.getCurrentSession = () => {
    calls++;
    return calls === 1
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve(null);
  };
  const periodic = f.store.refreshFallbackPlayer();
  for (let step = 0; step < 20; step++) await Promise.resolve();
  assert.equal(calls, 1);
  await f.store.activateSelectedSession();
  for (let step = 0; step < 20; step++) await Promise.resolve();
  assert.equal(
    calls,
    1,
    "the selection pass waited instead of running beside the periodic one",
  );
  release(null);
  await periodic;
  await f.store.activateSelectedSession();
  assert.equal(calls, 2);
});

test("a native position in 100 ns ticks under 1.8 s is converted, a small overshoot is not", async () => {
  const f = fixture();
  await f.receive(
    mediaMessage(browserId, {
      trackName: "Clip",
      trackDuration: 240_000,
      trackProgress: 5_000_000,
    }),
  );
  await f.poll();
  assert.equal(f.last().track_progress, 500);
  const g = fixture();
  await g.receive(
    mediaMessage(browserId, {
      trackName: "Clip",
      trackDuration: 240_000,
      trackProgress: 240_400,
    }),
  );
  await g.poll();
  assert.ok(g.last().track_progress >= 240_000);
});

test("a VLC track shows the cover VLC publishes in its metadata", async () => {
  const f = fixture();
  f.state.running = ["vlc"];
  const cover = "file:///C:/covers/art.jpg";
  f.state.vlc = {
    state: "playing",
    time: 10,
    length: 200,
    currentplid: 3,
    information: {
      category: {
        meta: {
          title: "VLC song",
          artist: "Artist",
          album: "Album",
          artwork_url: cover,
        },
      },
    },
  };
  await f.settle();
  for (let step = 0; step < 20; step++) await Promise.resolve();
  assert.equal(f.last().track_name, "VLC song");
  assert.ok(f.imageRequests.includes(cover));
  assert.equal(f.last().thumbnail, cover);
});

const mpcStatus = (variant, file, extra = {}) => ({
  variant,
  file,
  filePath: `C:\\Music\\${file}`,
  state: 2,
  positionMs: 30_000,
  durationMs: 200_000,
  volume: 100,
  ...extra,
});

test("MPC-HC is shown with its file tags, cover and progress, and takes commands and seeks", async () => {
  const f = fixture();
  f.state.mpc = [mpcStatus("mpc-hc", "Song.mp3")];
  f.state.tags = {
    "C:\\Music\\Song.mp3": {
      title: "Tagged title",
      artist: "Artist",
      album: "Album",
    },
  };
  await f.settle();
  for (let step = 0; step < 20; step++) await Promise.resolve();
  await f.poll(600);
  const song = f.last();
  assert.equal(song.track_name, "Tagged title");
  assert.equal(song.artist, "Artist");
  assert.equal(song.device, "MPC-HC");
  assert.equal(song.track_progress, 30_000);
  assert.ok(f.artworkRequests.some(([path]) => path === "C:\\Music\\Song.mp3"));
  await f.store.handlePause();
  f.store.handleSeek({ positionMs: 90_000 });
  for (let step = 0; step < 20; step++) await Promise.resolve();
  assert.deepEqual(
    f.commands.filter((command) => command[0] === "mpc"),
    [
      ["mpc", "mpc-hc", "pause"],
      ["mpc", "mpc-hc", "seek", 90_000],
    ],
  );
  assert.equal(f.last().track_progress, 90_000);
});

test("with MPC-HC paused and MPC-BE playing, MPC-BE is the one shown", async () => {
  const f = fixture();
  f.state.mpc = [
    mpcStatus("mpc-hc", "Paused.mp3", { state: 1 }),
    mpcStatus("mpc-be", "Playing.mp3"),
  ];
  await f.settle();
  assert.equal(f.last().track_name, "Playing");
  assert.equal(f.last().device, "MPC-BE");
});

test("fast-forward and rewind move 15 s from the current position, never back to the start", async () => {
  const f = fixture();
  await startYoutube(f);
  const at = f.last().track_progress;
  f.store.handleFastForward({ amount: undefined });
  await Promise.resolve();
  assert.deepEqual(f.commands.at(-1), ["seek", browserId, at + 15_000]);

  const g = fixture();
  await startYoutube(g);
  const from = g.last().track_progress;
  g.advance(2_000);
  g.store.handleRewind({ amount: undefined });
  await Promise.resolve();
  assert.deepEqual(g.commands.at(-1), [
    "seek",
    browserId,
    from + 2_000 - 15_000,
  ]);

  const h = fixture();
  await startYoutube(h);
  h.store.handleRewind({ amount: 600 });
  await Promise.resolve();
  assert.deepEqual(h.commands.at(-1), ["seek", browserId, 0]);
});

test("a second quick fast-forward starts from the first one, not from the last report", async () => {
  const f = fixture();
  await startYoutube(f);
  const at = f.last().track_progress;
  f.store.handleFastForward({ amount: undefined });
  await Promise.resolve();
  f.advance(500);
  f.store.handleFastForward({ amount: undefined });
  await Promise.resolve();
  assert.deepEqual(f.commands.at(-1), ["seek", browserId, at + 30_500]);
});

test("ordinary playback is not resent on every poll, but a jump, a pause or a refresh is", async () => {
  const f = fixture();
  f.state.running = ["wmp"];
  const status = legacyStatus("wmp");
  const play = async (positionMs, overrides = {}) => {
    f.advance(200);
    await activateLegacy(f, "wmp", { ...status, positionMs, ...overrides });
  };
  await play(40_000);
  await finishArtwork();
  const sent = f.output.length;
  for (let step = 1; step <= 20; step++) await play(40_000 + step * 200);
  assert.equal(f.output.length, sent);
  await play(100_000);
  assert.equal(f.output.length, sent + 1);
  await play(100_200, { isPlaying: false });
  assert.equal(f.last().is_playing, false);
  const paused = f.output.length;
  f.advance(1_500);
  await f.store.handleGetSong();
  assert.equal(f.output.length, paused + 1);
});

test("turning the volume quickly applies the first and the latest value", async () => {
  const f = fixture();
  const applied = [];
  const pending = [];
  f.loudness.getMuted = async () => false;
  f.loudness.setVolume = (volume) => {
    applied.push(volume);
    return new Promise((resolve) => pending.push(resolve));
  };
  const done = f.store.handleVolume({ volume: 40 });
  await finishArtwork();
  f.store.handleVolume({ volume: 45 });
  f.store.handleVolume({ volume: 150 });
  pending[0]();
  await finishArtwork();
  pending[1]();
  await done;
  assert.deepEqual(applied, [40, 100]);
});

test("macOS and Linux keep the plain node-nowplaying commands, in milliseconds", async () => {
  const f = fixture("darwin");
  f.store.windowsMedia.command = async () => false;
  await f.receive(
    mediaMessage("com.example.player", { trackProgress: 60_000 }),
  );
  await f.poll();
  assert.equal(f.last().track_progress, 60_000);
  f.store.handlePause();
  f.store.handleSeek({ positionMs: 30_000 });
  await finishArtwork();
  assert.deepEqual(f.commands, [
    ["native-pause", undefined],
    ["native-seek", undefined, 30_000],
  ]);
});
