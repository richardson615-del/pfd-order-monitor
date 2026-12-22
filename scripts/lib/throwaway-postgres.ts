/**
 * An empty Postgres for a test that needs a real one, deleted afterwards.
 *
 * Uses the Postgres programs already on the machine (GitHub's Ubuntu runners
 * have them), else docker, else returns the reason neither worked. It never
 * reads an env var for a connection: a test that writes grants must not be
 * able to reach a database somebody cares about.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

export interface ThrowawayPostgres {
  client: pg.Client;
  via: string;
  stop: () => Promise<void>;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

async function connect(port: number, seconds: number): Promise<pg.Client> {
  for (let left = seconds * 4; ; left--) {
    const client = new pg.Client({ host: "127.0.0.1", port, user: "postgres", password: "throwaway", database: "postgres" });
    // Docker's image restarts once while starting; that must not end the process.
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("select 1");
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (left <= 0) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

function localBin(): string | null {
  const root = "/usr/lib/postgresql";
  if (!existsSync(root)) return null;
  const versions = readdirSync(root).filter((v) => existsSync(join(root, v, "bin", "initdb"))).sort((a, b) => Number(b) - Number(a));
  return versions[0] ? join(root, versions[0], "bin") : null;
}

/** Postgres refuses to run as root, so as root it runs as the package's own user. */
function unprivileged(): { uid?: number; gid?: number } | null {
  if (process.getuid?.() !== 0) return {};
  const id = (flag: string) => Number(spawnSync("id", [flag, "postgres"], { encoding: "utf8" }).stdout?.trim() || NaN);
  const [uid, gid] = [id("-u"), id("-g")];
  return Number.isFinite(uid) && Number.isFinite(gid) ? { uid, gid } : null;
}

async function startLocal(): Promise<ThrowawayPostgres> {
  const bin = localBin();
  if (!bin) throw new Error("no Postgres programs in /usr/lib/postgresql");
  const as = unprivileged();
  if (!as) throw new Error("running as root with no postgres user");
  const dir = mkdtempSync(join(tmpdir(), "pfd-pg-"));
  const opts = { ...as, stdio: "ignore" as const, cwd: dir, env: { PATH: process.env.PATH, LC_ALL: "C" } as unknown as NodeJS.ProcessEnv };
  const data = join(dir, "data");
  let started = false;
  const cleanUp = () => {
    if (started) spawnSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], opts);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    if (as.uid !== undefined) chownSync(dir, as.uid, as.gid!);
    const port = await freePort();
    execFileSync(join(bin, "initdb"), ["-D", data, "-U", "postgres", "-A", "trust", "--no-sync"], opts);
    started = true;
    execFileSync(join(bin, "pg_ctl"), ["-D", data, "-l", join(dir, "log"), "-w", "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off`, "start"], opts);
    const client = await connect(port, 10);
    return { client, via: bin, stop: async () => { await client.end().catch(() => {}); cleanUp(); } };
  } catch (err) {
    cleanUp();
    throw err;
  }
}

async function startDocker(): Promise<ThrowawayPostgres> {
  if (spawnSync("docker", ["info"], { stdio: "ignore", timeout: 15_000 }).status !== 0) throw new Error("docker is not running");
  const port = await freePort();
  const id = execFileSync("docker", ["run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=throwaway", "-p", `127.0.0.1:${port}:5432`, "postgres:16-alpine"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 180_000 }).trim();
  const remove = () => void spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
  try {
    const client = await connect(port, 60);
    return { client, via: "docker postgres:16-alpine", stop: async () => { await client.end().catch(() => {}); remove(); } };
  } catch (err) {
    remove();
    throw err;
  }
}

export async function throwawayPostgres(): Promise<ThrowawayPostgres | { unavailable: string }> {
  const why: string[] = [];
  for (const start of [startLocal, startDocker]) {
    try {
      return await start();
    } catch (err) {
      why.push(err instanceof Error ? err.message.split("\n")[0]! : String(err));
    }
  }
  return { unavailable: why.join("; ") };
}
