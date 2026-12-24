import { execFile } from "node:child_process";
import { request } from "node:http";
import { createServer } from "node:net";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const MPC_HOST = "127.0.0.1";

export type MpcVariant = "mpc-hc" | "mpc-be";

/**
 * MPC-HC and MPC-BE both default to port 13579. Each gets its own port so
 * both can run at the same time, and the page answers this PC only.
 */
const MPC_PLAYERS: Record<
  MpcVariant,
  {
    process: string;
    key: string;
    enable: string;
    port: string;
    localhostOnly: string;
    defaultPort: number;
    /** Tried in turn when Windows reserves the port (Hyper-V, WinNAT). */
    fallbackPorts: number[];
  }
> = {
  "mpc-hc": {
    process: "mpc-hc64.exe",
    key: "HKCU\\Software\\MPC-HC\\MPC-HC\\Settings",
    enable: "EnableWebServer",
    port: "WebServerPort",
    localhostOnly: "WebServerLocalhostOnly",
    defaultPort: 13579,
    fallbackPorts: [42131, 42133, 51231, 61231],
  },
  "mpc-be": {
    process: "mpc-be64.exe",
    key: "HKCU\\Software\\MPC-BE\\WebServer",
    enable: "EnableWebServer",
    port: "Port",
    localhostOnly: "LocalhostOnly",
    defaultPort: 13580,
    fallbackPorts: [42132, 42134, 51232, 61232],
  },
};

export type MpcStatus = {
  variant: MpcVariant;
  file: string;
  filePath: string;
  /** 0 stopped, 1 paused, 2 playing. */
  state: number;
  positionMs: number;
  durationMs: number;
  volume: number;
};

type RegistryValues = Record<string, number>;

async function readRegistryDwords(
  key: string,
): Promise<RegistryValues | undefined> {
  try {
    const { stdout } = await executeFile("reg.exe", ["query", key], {
      windowsHide: true,
    });
    const values: RegistryValues = {};
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s+(\S+)\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(line);
      if (match) values[match[1]] = parseInt(match[2], 16);
    }
    return values;
  } catch {
    return undefined;
  }
}

async function writeRegistryDword(
  key: string,
  name: string,
  value: number,
): Promise<void> {
  await executeFile(
    "reg.exe",
    ["add", key, "/v", name, "/t", "REG_DWORD", "/d", String(value), "/f"],
    { windowsHide: true },
  );
}

async function isProcessRunning(imageName: string): Promise<boolean> {
  try {
    const { stdout } = await executeFile(
      "tasklist.exe",
      ["/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"],
      { windowsHide: true },
    );
    return stdout.toLowerCase().includes(`"${imageName.toLowerCase()}"`);
  } catch {
    return false;
  }
}

/** True when the port is free and not reserved by Windows. */
function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, MPC_HOST, () => server.close(() => resolve(true)));
  });
}

/**
 * Turn the web page on once, on this PC only. A page the user already turned
 * on keeps its port. MPC rewrites its settings when it closes, so nothing is
 * written while it runs; the page then appears from its next start.
 */
export async function ensureMpcWebServer(
  variant: MpcVariant,
): Promise<number | undefined> {
  if (process.platform !== "win32") return undefined;
  const player = MPC_PLAYERS[variant];
  const values = await readRegistryDwords(player.key);
  if (!values) return undefined; // not installed, or never started
  const current = values[player.port] || player.defaultPort;
  const running = await isProcessRunning(player.process);
  // While it runs, its page holds the port: nothing to check or write.
  if (running) return values[player.enable] === 1 ? current : undefined;
  // A port Windows reserves cannot open (13579 is often inside a Hyper-V
  // range): move the page to a free one, the user's own port included.
  if (values[player.enable] === 1 && (await canListen(current))) return current;
  let port: number | undefined;
  for (const candidate of [player.defaultPort, ...player.fallbackPorts]) {
    if (await canListen(candidate)) {
      port = candidate;
      break;
    }
  }
  if (!port) return undefined;
  await writeRegistryDword(player.key, player.port, port);
  if (values[player.enable] !== 1)
    await writeRegistryDword(player.key, player.localhostOnly, 1);
  await writeRegistryDword(player.key, player.enable, 1);
  return port;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(parseInt(code, 16)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseMpcVariables(
  html: string,
  variant: MpcVariant,
): MpcStatus | null {
  const values = new Map<string, string>();
  for (const match of html.matchAll(/<p id="([a-z]+)">([\s\S]*?)<\/p>/gi)) {
    values.set(match[1].toLowerCase(), decodeHtml(match[2]).trim());
  }
  if (!values.has("state")) return null;
  const number = (name: string) => {
    const value = Number(values.get(name));
    return Number.isFinite(value) ? value : 0;
  };
  return {
    variant,
    file: values.get("file") || "",
    filePath: values.get("filepath") || "",
    state: number("state"),
    positionMs: Math.max(0, number("position")),
    durationMs: Math.max(0, number("duration")),
    volume: Math.max(0, Math.min(100, number("volumelevel"))),
  };
}

/** MPC's wm_command numbers, shared by MPC-HC and MPC-BE. */
export const MPC_COMMANDS = {
  play: 887,
  pause: 888,
  stop: 890,
  previous: 920,
  next: 921,
} as const;

export type MpcCommand = keyof typeof MPC_COMMANDS;

function formatPosition(positionMs: number): string {
  const total = Math.max(0, Math.round(positionMs / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

export class MpcWebClient {
  private ports: Partial<Record<MpcVariant, number>> = {};
  private statusRequest: Promise<MpcStatus[]> | undefined;
  private lastConfiguredAt = 0;

  /** Both players, in a stable order; an MPC that is not running is left out. */
  public getStatuses(): Promise<MpcStatus[]> {
    if (!this.statusRequest) {
      this.statusRequest = this.requestStatuses().finally(() => {
        this.statusRequest = undefined;
      });
    }
    return this.statusRequest;
  }

  /** The one that plays, else the most advanced paused one. */
  public async getStatus(): Promise<MpcStatus | null> {
    const statuses = (await this.getStatuses()).filter((status) => status.file);
    return (
      statuses.find((status) => status.state === 2) ||
      statuses.find((status) => status.state === 1) ||
      null
    );
  }

  public async command(
    variant: MpcVariant,
    command: MpcCommand,
  ): Promise<boolean> {
    return this.post(variant, `wm_command=${MPC_COMMANDS[command]}`);
  }

  public seek(variant: MpcVariant, positionMs: number): Promise<boolean> {
    return this.post(
      variant,
      `wm_command=-1&position=${encodeURIComponent(formatPosition(positionMs))}`,
    );
  }

  private async configure(): Promise<void> {
    // The registry is read again now and then: the page is turned on only
    // once the player has run once and is closed.
    if (Date.now() - this.lastConfiguredAt < 60_000) return;
    this.lastConfiguredAt = Date.now();
    for (const variant of Object.keys(MPC_PLAYERS) as MpcVariant[]) {
      const port = await ensureMpcWebServer(variant).catch(() => undefined);
      if (port) this.ports[variant] = port;
    }
  }

  private async requestStatuses(): Promise<MpcStatus[]> {
    await this.configure();
    const statuses = await Promise.all(
      (Object.keys(this.ports) as MpcVariant[]).map(async (variant) => {
        const body = await this.send(variant, "GET", "/variables.html");
        return body == null ? null : parseMpcVariables(body, variant);
      }),
    );
    return statuses.filter((status): status is MpcStatus => Boolean(status));
  }

  private async post(variant: MpcVariant, body: string): Promise<boolean> {
    return (await this.send(variant, "POST", "/command.html", body)) != null;
  }

  private send(
    variant: MpcVariant,
    method: "GET" | "POST",
    path: string,
    body?: string,
  ): Promise<string | null> {
    const port = this.ports[variant];
    if (!port) return Promise.resolve(null);
    return new Promise((resolve) => {
      const requestHandle = request(
        {
          host: MPC_HOST,
          port,
          path,
          method,
          headers: body
            ? {
                "Content-Type": "application/x-www-form-urlencoded",
                "Content-Length": Buffer.byteLength(body),
              }
            : undefined,
          timeout: 900,
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve(response.statusCode === 200 ? text : null),
          );
        },
      );
      requestHandle.once("timeout", () => requestHandle.destroy());
      requestHandle.once("error", () => resolve(null));
      requestHandle.end(body);
    });
  }
}
