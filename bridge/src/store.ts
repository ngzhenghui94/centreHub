import {
  mkdirSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  fsyncSync,
  renameSync,
  unlinkSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { State } from "./types.ts";

export class Store {
  state: State;
  adminToken: string;
  private lock: string;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lstatSync(dir).isSymbolicLink())
      throw new Error("State directory must not be a symlink");
    chmodSync(dir, 0o700);
    this.lock = join(dir, "coordinator.lock");
    try {
      const fd = openSync(this.lock, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(this.read("coordinator.lock"));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (error: any) {
        if (error.code === "ESRCH") alive = false;
      }
      if (alive || !Number.isSafeInteger(pid) || pid < 1)
        throw new Error("Another coordinator owns this state directory");
      unlinkSync(this.lock);
      const fd = openSync(this.lock, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
    }
    try {
      this.adminToken = this.exists("admin-token")
        ? this.read("admin-token").trim()
        : randomBytes(32).toString("base64url");
      if (this.adminToken.length < 40)
        throw new Error("Invalid admin credential");
      this.write("admin-token", this.adminToken + "\n");
      this.state = this.exists("state.json")
        ? JSON.parse(this.read("state.json"))
        : { version: 1, projects: [], sessions: [], devices: [] };
      if (this.state.version !== 1 || !Array.isArray(this.state.sessions))
        throw new Error("Unsupported state format");
      for (const s of this.state.sessions) {
        if (["working", "waiting"].includes(s.status)) {
          s.status = "uncertain";
          s.generation++;
          s.events.push({
            id: ++s.cursor,
            type: "state",
            at: Date.now(),
            status: "uncertain",
          });
          s.events = s.events.slice(-256);
          for (const m of s.messages)
            if (m.status === "sending") m.status = "uncertain";
        }
        for (const a of s.approvals)
          if (a.status === "pending") a.status = "expired";
      }
      this.save();
    } catch (e) {
      this.close();
      throw e;
    }
  }
  private exists(name: string) {
    try {
      const s = lstatSync(join(this.dir, name));
      if (!s.isFile() || s.isSymbolicLink())
        throw new Error("Unsafe state file");
      return true;
    } catch (e: any) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
  }
  private read(name: string) {
    this.exists(name);
    chmodSync(join(this.dir, name), 0o600);
    return readFileSync(join(this.dir, name), "utf8");
  }
  private write(name: string, data: string) {
    this.exists(name);
    const temp = join(this.dir, `.${name}.${randomBytes(8).toString("hex")}`);
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(this.dir, name));
    const parent = openSync(this.dir, "r");
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  }
  save() {
    this.write("state.json", JSON.stringify(this.state));
  }
  close() {
    try {
      unlinkSync(this.lock);
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
  }
}
