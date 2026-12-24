import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(new URL("../package.json", import.meta.url));
const source = readFileSync(
  new URL("../server/vlcHttp.ts", import.meta.url),
  "utf8",
);
const { code } = require("esbuild").transformSync(source, {
  loader: "ts",
  format: "cjs",
});
const module = { exports: {} };
new Function("require", "module", "exports", code)(
  require,
  module,
  module.exports,
);
const { patchVlcConfig, vlcPasswordFor } = module.exports;

test("the VLC web interface is enabled on this PC only, other options are kept", () => {
  const config =
    "#extraintf=\nvolume-step=12\n#http-host=\n#http-port=8080\n#http-password=\n";
  const updated = patchVlcConfig(config, "secret");
  assert.match(updated, /^extraintf=http$/m);
  assert.match(updated, /^http-host=127\.0\.0\.1$/m);
  assert.match(updated, /^http-password=secret$/m);
  assert.match(updated, /^volume-step=12$/m);
  assert.equal(patchVlcConfig(updated), updated);
});

test("an existing VLC password is kept, otherwise a random one is created", () => {
  assert.equal(vlcPasswordFor("http-password=mine\n"), "mine");
  assert.notEqual(vlcPasswordFor(""), vlcPasswordFor(""));
});
