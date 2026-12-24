import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const require = createRequire(new URL("../package.json", import.meta.url));
const { transformSync } = require("esbuild");
const sourceUrl = new URL("../server/imageUtils.ts", import.meta.url);
const serverUrl = new URL("../server/", import.meta.url).href;
const { code } = transformSync(readFileSync(sourceUrl, "utf8"), {
  loader: "ts",
  format: "cjs",
  target: "node18",
  define: { "import.meta.url": JSON.stringify(sourceUrl.href) },
});

function fixture() {
  const calls = [],
    writes = [],
    paths = [];
  const state = {
    now: 100_000,
    mtimeMs: 1,
    size: 1000,
    data: "data:image/png;base64,aW1hZ2U=",
    directory: false,
  };
  const execute = () => {
    throw new Error("Native execution must stay mocked");
  };
  execute[require("node:util").promisify.custom] = async (...args) => {
    calls.push(args);
    return {
      stdout: JSON.stringify(
        typeof state.data === "function" ? await state.data() : state.data,
      ),
    };
  };
  const fsMock = {
    existsSync: () => true,
    mkdirSync() {},
    writeFile(path, data, encoding, callback) {
      writes.push({ path, data, encoding });
      callback(null);
    },
    readdirSync: () => [],
    unlinkSync() {},
    createWriteStream() {
      throw new Error("Unexpected download");
    },
  };
  const boundaries = {
    "node:fs": fsMock,
    "node:fs/promises": {
      stat: async (path) => {
        paths.push(path);
        if (state.beforeStat) await state.beforeStat();
        return {
          mtimeMs: state.mtimeMs,
          size: state.size,
          isFile: () => !state.directory,
        };
      },
    },
    "node:child_process": { execFile: execute },
    "node:url": {
      fileURLToPath: (url) =>
        fileURLToPath(url, { windows: !String(url).startsWith(serverUrl) }),
    },
    "./settings": { fileExtension: "png", imagesDir: "C:\\fixture\\images" },
  };
  const module = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    "__dirname",
    "process",
    "Date",
    code,
  )(
    (name) => (name in boundaries ? boundaries[name] : require(name)),
    module,
    module.exports,
    "C:\\fixture\\server",
    { platform: "win32" },
    { now: () => state.now },
  );
  return { ...module.exports, calls, writes, paths, state };
}

test("exact local artwork reads are coalesced and cached, including missing art", async () => {
  const f = fixture();
  const path = "D:\\Music\\Artist\\Song.mp3";
  const results = await Promise.all([
    f.saveLocalArtwork(path, "cover"),
    f.saveLocalArtwork(path, "cover"),
  ]);
  assert.equal(results[0], results[1]);
  assert.match(
    results[0],
    /^\/resource\/image\/audio\/cover-[a-f0-9]{12}\.png$/,
  );
  await f.saveLocalArtwork(path, "cover");
  assert.equal(f.calls.length, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.calls[0][0], "powershell.exe");
  assert.equal(f.calls[0][1].at(-1), path);
  assert.equal(f.calls[0][2].windowsHide, true);
  assert.equal(f.calls[0][2].timeout, 8000);
  f.state.data = null;
  f.state.mtimeMs++;
  assert.equal(await f.saveLocalArtwork(path, "cover"), undefined);
  assert.equal(await f.saveLocalArtwork(path, "cover"), undefined);
  assert.equal(
    f.calls.length,
    2,
    "failed extraction is not immediately repeated",
  );
});

test("missing or failed artwork retries after sixty seconds without repeated extraction in between", async () => {
  for (const failure of ["missing", "timeout"]) {
    const f = fixture();
    f.state.data =
      failure === "missing"
        ? null
        : () => {
            throw new Error("Timed out");
          };
    const path = "D:\\Track.mp3";
    assert.equal(await f.saveLocalArtwork(path, "cover"), undefined);
    f.state.data = "data:image/png;base64,aW1hZ2U=";
    for (const elapsed of [5_000, 20_000, 59_999]) {
      f.state.now = 100_000 + elapsed;
      assert.equal(await f.saveLocalArtwork(path, "cover"), undefined);
    }
    assert.equal(f.calls.length, 1, failure);
    f.state.now = 160_000;
    const recovered = await f.saveLocalArtwork(path, "cover");
    assert.match(
      recovered,
      /^\/resource\/image\/audio\/cover-[a-f0-9]{12}\.png$/,
    );
    assert.equal(
      f.calls.length,
      2,
      "same unchanged file recovers after the negative TTL",
    );
    f.state.now += 120_000;
    assert.equal(await f.saveLocalArtwork(path, "cover"), recovered);
    assert.equal(
      f.calls.length,
      2,
      "successful artwork remains cached by file metadata",
    );
  }
});

test("changed embedded artwork gets a new resource URL instead of a stale client cache", async () => {
  const f = fixture();
  const before = await f.saveLocalArtwork("D:\\Track.mp3", "cover");
  f.state.mtimeMs++;
  f.state.data = "data:image/png;base64,bmV3LWltYWdl";
  const after = await f.saveLocalArtwork("D:\\Track.mp3", "cover");
  assert.notEqual(before, after);
  assert.equal(f.calls.length, 2);
});

test("file URLs decode spaces and accented filenames; remote paths and library labels never spawn", async () => {
  const f = fixture();
  const url = "file:///D:/Music/Beyonc%C3%A9/Track%20name.mp3";
  await f.saveLocalArtwork(url, "cover");
  assert.equal(f.calls[0][1].at(-1), "D:\\Music\\Beyoncé\\Track name.mp3");
  for (const path of [
    "https://example.com/media.mp3",
    "library:123",
    "\\\\server\\Music\\track.mp3",
    "file://server/share/track.mp3",
    "file:///bad%00name",
  ]) {
    assert.equal(await f.saveLocalArtwork(path, "cover"), undefined);
  }
  assert.equal(f.calls.length, 1);
});

test("clearing the artwork cache prevents late extraction from writing or returning stale art", async () => {
  const f = fixture();
  let complete;
  f.state.data = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  const pending = f.saveLocalArtwork("D:\\Track.mp3", "cover");
  for (let step = 0; step < 10 && !complete; step++) await Promise.resolve();
  f.clearLocalArtworkCache();
  complete("data:image/png;base64,aW1hZ2U=");
  assert.equal(await pending, undefined);
  assert.equal(f.writes.length, 0);
});

test("native extractor requests music artwork, rejects icons and outputs PNG without controlling playback", () => {
  const script = readFileSync(
    new URL("../server/localArtwork.ps1", import.meta.url),
    "utf8",
  );
  assert.match(script, /ThumbnailMode\]::MusicView/);
  assert.match(script, /Type\.ToString\(\) -ne 'Image'/);
  assert.match(script, /ImageFormat\]::Png/);
  assert.doesNotMatch(
    script,
    /Start-Process|Invoke-WebRequest|Get-ChildItem|TryPlay|\.play\(/i,
  );
});

test("stop during a file stat cannot launch a late native artwork helper", async () => {
  const f = fixture();
  let complete;
  f.state.beforeStat = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  const pending = f.saveLocalArtwork("D:\\Track.mp3", "cover");
  f.clearLocalArtworkCache();
  complete();
  assert.equal(await pending, undefined);
  assert.equal(f.calls.length, 0);
});
