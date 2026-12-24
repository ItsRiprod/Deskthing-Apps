import { copyFile, readFile, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { randomBytes } from "node:crypto";

const VLC_HTTP_HOST = "127.0.0.1";
const VLC_HTTP_PORT = 42125;

export type VlcHttpStatus = {
  state?: "playing" | "paused" | "stopped" | string;
  time?: number;
  length?: number;
  position?: number;
  random?: boolean;
  loop?: boolean;
  repeat?: boolean;
  currentplid?: number;
  information?: {
    category?: {
      meta?: Record<string, string | undefined>;
    };
  };
};

function mergeHttpInterface(line: string): string {
  const isCommented = line.startsWith("#");
  const value = isCommented ? "" : line.slice(line.indexOf("=") + 1).trim();
  const interfaces = value.split(":").filter(Boolean);
  if (!interfaces.some((entry) => entry.toLowerCase() === "http")) {
    interfaces.push("http");
  }
  return `extraintf=${interfaces.join(":")}`;
}

function replaceVlcOption(
  content: string,
  name: string,
  value: string,
  transform?: (line: string) => string,
): string {
  const expression = new RegExp(`^#?${name}=.*$`, "m");
  const match = content.match(expression)?.[0];
  const replacement =
    transform && match ? transform(match) : `${name}=${value}`;
  if (match) return content.replace(expression, replacement);
  const separator = content.includes("\r\n") ? "\r\n" : "\n";
  return `${content}${content.endsWith(separator) ? "" : separator}${replacement}${separator}`;
}

function readVlcOption(content: string, name: string): string | undefined {
  const match = content.match(new RegExp(`^${name}=(.*)$`, "m"));
  const value = match?.[1].trim();
  return value || undefined;
}

/** Keeps a password the user already set. */
export function vlcPasswordFor(content: string, generated?: string): string {
  return (
    readVlcOption(content, "http-password") ||
    generated ||
    randomBytes(18).toString("base64url")
  );
}

export function patchVlcConfig(
  content: string,
  password = vlcPasswordFor(content),
): string {
  let updated = replaceVlcOption(
    content,
    "extraintf",
    "http",
    mergeHttpInterface,
  );
  updated = replaceVlcOption(updated, "http-host", VLC_HTTP_HOST);
  updated = replaceVlcOption(updated, "http-port", String(VLC_HTTP_PORT));
  updated = replaceVlcOption(updated, "http-password", password);
  return updated;
}

/** Returns the password VLC will use, or undefined when VLC is not configured. */
export async function ensureVlcHttpConfiguration(): Promise<
  string | undefined
> {
  if (process.platform !== "win32") return undefined;

  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  const configPath = join(appData, "vlc", "vlcrc");
  const backupPath = `${configPath}.deskthing.bak`;

  try {
    const current = await readFile(configPath, "utf8");
    const password = vlcPasswordFor(current);
    const updated = patchVlcConfig(current, password);
    if (updated === current) return password;

    try {
      await copyFile(configPath, backupPath, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    await writeFile(configPath, updated, "utf8");
    console.log(
      "VLC local control configured. Restart VLC once if it was already open.",
    );
    return password;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Unable to configure VLC local control.", error);
    }
    return undefined;
  }
}

const basicAuthorization = (password: string): string =>
  `Basic ${Buffer.from(`:${password}`).toString("base64")}`;

export class VlcHttpClient {
  private authorization: string | undefined;
  private statusRequest: Promise<VlcHttpStatus | null> | undefined;

  public async initialize(): Promise<void> {
    const password = await ensureVlcHttpConfiguration();
    if (password) this.authorization = basicAuthorization(password);
  }

  /** Concurrent callers share one request: both selection passes poll VLC. */
  public getStatus(): Promise<VlcHttpStatus | null> {
    if (!this.statusRequest) {
      this.statusRequest = this.requestStatus(new URLSearchParams()).finally(
        () => {
          this.statusRequest = undefined;
        },
      );
    }
    return this.statusRequest;
  }

  public async command(
    command: string,
    values: Record<string, string | number> = {},
  ): Promise<boolean> {
    const parameters = new URLSearchParams({ command });
    for (const [name, value] of Object.entries(values)) {
      parameters.set(name, String(value));
    }
    return Boolean(await this.requestStatus(parameters));
  }

  public seek(positionMs: number): Promise<boolean> {
    const seconds = Math.max(0, Math.round(positionMs / 1000));
    return this.command("seek", { val: seconds });
  }

  private requestStatus(
    parameters: URLSearchParams,
  ): Promise<VlcHttpStatus | null> {
    const authorization = this.authorization;
    if (!authorization) return Promise.resolve(null);
    const query = parameters.size ? `?${parameters.toString()}` : "";

    return new Promise((resolve) => {
      const requestHandle = request(
        {
          host: VLC_HTTP_HOST,
          port: VLC_HTTP_PORT,
          path: `/requests/status.json${query}`,
          method: "GET",
          headers: { Authorization: authorization },
          timeout: 900,
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => {
            if (response.statusCode !== 200) {
              resolve(null);
              return;
            }
            try {
              resolve(JSON.parse(body) as VlcHttpStatus);
            } catch {
              resolve(null);
            }
          });
        },
      );

      requestHandle.once("timeout", () => requestHandle.destroy());
      requestHandle.once("error", () => resolve(null));
      requestHandle.end();
    });
  }
}
