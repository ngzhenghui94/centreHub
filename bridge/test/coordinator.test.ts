import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  symlink,
  readFile,
  stat,
  rm,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { join } from "node:path";
import { createBridge } from "../src/server.ts";

class FixtureProvider {
  name = "codex";
  calls = 0;
  cancelled = 0;
  emit: any;
  resolve: any;
  async models() {
    return [{ id: "fixture", name: "Fixture" }];
  }
  async history(_cwd: string) {
    return [{ id: "saved-1", title: "Saved", updatedAt: 1 }];
  }
  async read() {
    return [{ role: "assistant", text: "saved context" }];
  }
  async start() {
    return "provider-1";
  }
  async resume(id: string) {
    return id;
  }
  async run(_session: any, _message: any, emit: any) {
    this.calls++;
    this.emit = emit;
    await new Promise((r) => (this.resolve = r));
  }
  async cancel() {
    this.cancelled++;
    this.resolve?.();
  }
  async close() {
    this.resolve?.();
  }
}
async function setup() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "centrehub-test-")));
  const project = join(dir, "project");
  await mkdir(project);
  const provider = new FixtureProvider();
  let now = 1_000_000;
  const bridge = await createBridge({
    stateDir: join(dir, "state"),
    providers: [provider],
    now: () => now,
    publicOrigin: "https://phone.example",
    eventLimit: 4,
  });
  await bridge.listen(0);
  const base = `http://127.0.0.1:${bridge.port}`;
  const admin = (
    await readFile(join(dir, "state", "admin-token"), "utf8")
  ).trim();
  async function req(
    path: string,
    body?: any,
    token = admin,
    phone = false,
    method?: string,
    extraHeaders: Record<string, string> = {},
  ) {
    return await new Promise<{ status: number; body: any }>(
      (resolve, reject) => {
        const r = request(
          base + path,
          {
            method: method ?? (body === undefined ? "GET" : "POST"),
            headers: {
              ...extraHeaders,
              authorization: `Bearer ${token}`,
              ...(body === undefined
                ? {}
                : { "content-type": "application/json" }),
              ...(phone
                ? { host: "phone.example", "x-forwarded-proto": "https" }
                : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode!,
                body: JSON.parse(Buffer.concat(chunks).toString()),
              }),
            );
          },
        );
        r.on("error", reject);
        r.end(body === undefined ? undefined : JSON.stringify(body));
      },
    );
  }
  async function enroll() {
    return (await req("/v1/projects", { path: project, name: "Test" })).body;
  }
  async function session() {
    const p = await enroll();
    return (
      await req("/v1/sessions", {
        projectId: p.id,
        provider: "codex",
        title: "Test",
      })
    ).body;
  }
  async function pair() {
    const code = (await req("/v1/pairing/start", {})).body.code;
    const pending = (
      await req("/v1/pairing/request", { code, name: "Phone" }, "", true)
    ).body;
    await req(`/v1/pairing/${pending.id}/confirm`, {});
    return (
      await req(
        `/v1/pairing/${pending.id}/claim`,
        { requestToken: pending.requestToken },
        "",
        true,
      )
    ).body;
  }
  return {
    dir,
    project,
    provider,
    bridge,
    admin,
    req,
    enroll,
    session,
    pair,
    advance: (n: number) => (now += n),
    close: async () => {
      await bridge.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
test("authentication, HTTPS proxy boundary, explicit pairing, expiry and revocation", async () => {
  const x = await setup();
  try {
    assert.equal((await x.req("/v1/projects", undefined, "bad")).status, 401);
    const code = (await x.req("/v1/pairing/start", {})).body.code;
    const pending = (
      await x.req("/v1/pairing/request", { code, name: "Phone" }, "", true)
    ).body;
    assert.equal(
      (
        await x.req(
          `/v1/pairing/${pending.id}/claim`,
          { requestToken: pending.requestToken },
          "",
          true,
        )
      ).status,
      409,
    );
    await x.req(`/v1/pairing/${pending.id}/confirm`, {});
    const device = (
      await x.req(
        `/v1/pairing/${pending.id}/claim`,
        { requestToken: pending.requestToken },
        "",
        true,
      )
    ).body;
    assert.equal(
      (await x.req("/v1/projects", undefined, device.token)).status,
      403,
    );
    assert.equal(
      (await x.req("/v1/projects", undefined, device.token, true)).status,
      200,
    );
    assert.equal(
      (
        await x.req(
          "/v1/projects",
          { path: x.project, name: "X" },
          device.token,
          true,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await x.req("/v1/projects", undefined, device.token, true, "GET", {
          "tailscale-funnel-request": "?1",
        })
      ).status,
      403,
    );
    await x.req(`/v1/devices/${device.deviceId}/revoke`, {});
    assert.equal(
      (await x.req("/v1/projects", undefined, device.token, true)).status,
      401,
    );
    const expired = (await x.req("/v1/pairing/start", {})).body.code;
    x.advance(301000);
    assert.equal(
      (
        await x.req(
          "/v1/pairing/request",
          { code: expired, name: "Late" },
          "",
          true,
        )
      ).status,
      410,
    );
    assert.equal(
      (await stat(join(x.dir, "state", "state.json"))).mode & 0o777,
      0o600,
    );
  } finally {
    await x.close();
  }
});
test("enrollment rejects symlinks and project replacement; saved sessions require explicit handoff", async () => {
  const x = await setup();
  try {
    const link = join(x.dir, "link");
    await symlink(x.project, link);
    assert.equal(
      (await x.req("/v1/projects", { path: link, name: "Link" })).status,
      400,
    );
    const p = await x.enroll();
    const history = await x.req(`/v1/history?projectId=${p.id}&provider=codex`);
    assert.equal(history.body.sessions[0].ownership, "handoff-required");
    assert.equal(
      (
        await x.req("/v1/sessions", {
          projectId: p.id,
          provider: "codex",
          existingId: "saved-1",
        })
      ).status,
      409,
    );
    const handoff = await x.req("/v1/sessions", {
      projectId: p.id,
      provider: "codex",
      existingId: "saved-1",
      handoffConfirmed: true,
    });
    assert.equal(handoff.body.providerSessionId, "saved-1");
    await rm(x.project, { recursive: true });
    await symlink(x.dir, x.project);
    assert.equal(
      (
        await x.req(`/v1/sessions/${handoff.body.id}/messages`, {
          id: "m1",
          text: "hello",
          attachmentIds: [],
        })
      ).status,
      409,
    );
  } finally {
    await x.close();
  }
});
test("serial submission, durable dedupe, conflicting retry, cancel and bounded recovery", async () => {
  const x = await setup();
  try {
    const s = await x.session();
    const path = `/v1/sessions/${s.id}`;
    const message = { id: "m1", text: "hello", attachmentIds: [] };
    assert.equal((await x.req(path + "/messages", message)).status, 202);
    assert.equal((await x.req(path + "/messages", message)).status, 200);
    assert.equal(
      (await x.req(path + "/messages", { ...message, text: "changed" })).status,
      409,
    );
    assert.equal(
      (await x.req(path + "/messages", { ...message, id: "m2" })).status,
      409,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(x.provider.calls, 1);
    for (let i = 0; i < 7; i++)
      x.provider.emit({ type: "text", text: "chunk" });
    const recovery = (await x.req(path + "/events?after=0")).body;
    assert.equal(recovery.reset, true);
    assert.ok(recovery.snapshot);
    assert.ok(recovery.events.length <= 4);
    assert.equal((await x.req(path + "/events?after=999999")).status, 400);
    await x.req(path + "/cancel", {});
    assert.equal(x.provider.cancelled, 1);
  } finally {
    await x.close();
  }
});
test("approval generations, duplicate decisions, expired decisions and attachments", async () => {
  const x = await setup();
  try {
    const s = await x.session(),
      path = `/v1/sessions/${s.id}`;
    await x.req(path + "/messages", { id: "m1", text: "hi" });
    await new Promise((r) => setTimeout(r, 10));
    let choices: any[] = [];
    const pending = x.provider.emit({
      type: "approval",
      title: "Run",
      details: { command: "echo hello" },
      choices: ["accept", "decline"],
      respond: (v: any) => choices.push(v),
    });
    const a = (await x.req(path)).body.approvals[0];
    assert.ok(a);
    assert.equal(
      (
        await x.req(path + `/approvals/${a.id}`, {
          generation: a.generation + 1,
          choice: "accept",
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await x.req(path + `/approvals/${a.id}`, {
          generation: a.generation,
          choice: "accept",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await x.req(path + `/approvals/${a.id}`, {
          generation: a.generation,
          choice: "accept",
        })
      ).status,
      409,
    );
    assert.deepEqual(choices, ["accept"]);
    x.provider.emit({
      type: "approval",
      title: "Later",
      details: {},
      choices: ["accept", "decline"],
      respond: (v: any) => choices.push(v),
    });
    const later = (await x.req(path)).body.approvals.find(
      (a: any) => a.status === "pending",
    );
    x.advance(301000);
    assert.equal(
      (
        await x.req(path + `/approvals/${later.id}`, {
          generation: later.generation,
          choice: "accept",
        })
      ).status,
      410,
    );
    const upload = await x.req(path + "/attachments", {
      name: "note.txt",
      mime: "text/plain",
      base64: Buffer.from("hi").toString("base64"),
    });
    assert.equal(upload.status, 201);
    assert.ok(upload.body.id);
    assert.equal(upload.body.path, undefined);
    assert.equal(
      (
        await x.req(path + "/attachments", {
          name: "../x.txt",
          mime: "text/plain",
          base64: "aGk=",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await x.req(path + "/attachments", {
          name: "x.txt",
          mime: "text/plain",
          base64: "@@@",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await x.req(path + "/attachments", {
          name: "x.exe",
          mime: "application/x-executable",
          base64: "aGk=",
        })
      ).status,
      400,
    );
  } finally {
    await x.close();
  }
});
test("restart marks an in-flight submission uncertain and never resends it", async () => {
  const x = await setup();
  try {
    const s = await x.session();
    await x.req(`/v1/sessions/${s.id}/messages`, { id: "m1", text: "hello" });
    const disk = JSON.parse(
      await readFile(join(x.dir, "state", "state.json"), "utf8"),
    );
    assert.equal(disk.sessions[0].messages[0].status, "sending");
    await x.bridge.close();
    await writeFile(join(x.dir, "state", "state.json"), JSON.stringify(disk));
    const restarted = await createBridge({
      stateDir: join(x.dir, "state"),
      providers: [new FixtureProvider()],
    });
    await restarted.listen(0);
    try {
      const r = await fetch(
        `http://127.0.0.1:${restarted.port}/v1/sessions/${s.id}`,
        { headers: { authorization: `Bearer ${x.admin}` } },
      );
      const body = (await r.json()) as any;
      assert.equal(body.status, "uncertain");
      assert.equal(body.messages[0].status, "uncertain");
    } finally {
      await restarted.close();
    }
  } finally {
    await x.close();
  }
});
test("admin shutdown rejects active and uncertain work, then closes an idle coordinator", async () => {
  const x = await setup();
  try {
    const device = await x.pair();
    assert.equal(
      (await x.req("/v1/shutdown", {}, device.token, true)).status,
      403,
    );
    const s = await x.session();
    await x.req(`/v1/sessions/${s.id}/messages`, { id: "m1", text: "hi" });
    assert.equal((await x.req("/v1/shutdown", {})).status, 409);
    await x.req(`/v1/sessions/${s.id}/cancel`, {});
    assert.equal((await x.req("/v1/shutdown", {})).status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(x.bridge.port, 0);
  } finally {
    await x.close();
  }
});
test("attachment signatures, cross-session use, exhausted size, pairing rate and one-time claim", async () => {
  const x = await setup();
  try {
    const s = await x.session(),
      path = `/v1/sessions/${s.id}`;
    const p = (await x.req("/v1/projects")).body.projects[0];
    const second = (
      await x.req("/v1/sessions", { projectId: p.id, provider: "codex" })
    ).body;
    const a = (
      await x.req(path + "/attachments", {
        name: "file.txt",
        mime: "text/plain",
        base64: "aGk=",
      })
    ).body;
    assert.equal(
      (
        await x.req(`/v1/sessions/${second.id}/messages`, {
          id: "m1",
          text: "x",
          attachmentIds: [a.id],
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await x.req(path + "/attachments", {
          name: "file.png",
          mime: "image/png",
          base64: "aGk=",
        })
      ).status,
      400,
    );
    const tooBig = Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64");
    assert.equal(
      (
        await x.req(path + "/attachments", {
          name: "big.txt",
          mime: "text/plain",
          base64: tooBig,
        })
      ).status,
      413,
    );
    for (let i = 0; i < 10; i++)
      await x.req(
        "/v1/pairing/request",
        { code: "wrong", name: "x" },
        "",
        true,
      );
    assert.equal(
      (
        await x.req(
          "/v1/pairing/request",
          { code: "wrong", name: "x" },
          "",
          true,
        )
      ).status,
      429,
    );
  } finally {
    await x.close();
  }
});
test("restart emits a recoverable state event, preserves dedupe and refuses uncertain shutdown", async () => {
  const x = await setup();
  try {
    const s = await x.session();
    const msg = { id: "restart-id", text: "private fixture" };
    await x.req(`/v1/sessions/${s.id}/messages`, msg);
    const before = (await x.req(`/v1/sessions/${s.id}`)).body.cursor;
    await x.bridge.close();
    const restarted = await createBridge({
      stateDir: join(x.dir, "state"),
      providers: [new FixtureProvider()],
    });
    await restarted.listen(0);
    try {
      const base = `http://127.0.0.1:${restarted.port}`;
      const headers = {
        authorization: `Bearer ${x.admin}`,
        "content-type": "application/json",
      };
      const events = (await (
        await fetch(base + `/v1/sessions/${s.id}/events?after=${before}`, {
          headers,
        })
      ).json()) as any;
      assert.ok(events.cursor > before);
      assert.ok(
        events.events.some(
          (e: any) => e.type === "state" && e.status === "uncertain",
        ),
      );
      const duplicate = await fetch(base + `/v1/sessions/${s.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(msg),
      });
      assert.equal(duplicate.status, 200);
      assert.equal(
        ((await duplicate.json()) as any).message.status,
        "uncertain",
      );
      assert.equal(
        (
          await fetch(base + "/v1/shutdown", {
            method: "POST",
            headers,
            body: "{}",
          })
        ).status,
        409,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await x.close();
  }
});
test("a definitive provider rejection is failed rather than ambiguous and is still deduplicated", async () => {
  const x = await setup();
  try {
    const { ProviderFailure } = await import("../src/types.ts");
    const s = await x.session();
    x.provider.run = async () => {
      throw new ProviderFailure(
        "authentication-required",
        "Sign in again on the Mac.",
      );
    };
    const msg = { id: "known-failure", text: "hello" };
    await x.req(`/v1/sessions/${s.id}/messages`, msg);
    await new Promise((r) => setTimeout(r, 10));
    const result = (await x.req(`/v1/sessions/${s.id}`)).body;
    assert.equal(result.status, "failed");
    assert.equal(result.messages[0].status, "failed");
    assert.equal(result.lastError.code, "authentication-required");
    assert.equal(
      (await x.req(`/v1/sessions/${s.id}/messages`, msg)).status,
      200,
    );
  } finally {
    await x.close();
  }
});
test("snapshot transcript text remains bounded across several long turns", async () => {
  const x = await setup();
  try {
    const s = await x.session();
    for (let turn = 0; turn < 3; turn++) {
      await x.req(`/v1/sessions/${s.id}/messages`, {
        id: "long-" + turn,
        text: "long",
      });
      await new Promise((r) => setTimeout(r, 1));
      for (let i = 0; i < 10; i++)
        x.provider.emit({ type: "text", text: "x".repeat(32768) });
      x.provider.resolve();
      await new Promise((r) => setTimeout(r, 1));
    }
    const snapshot = (await x.req(`/v1/sessions/${s.id}`)).body;
    assert.ok(
      snapshot.transcript.reduce((n: number, m: any) => n + m.text.length, 0) <=
        524288,
    );
  } finally {
    await x.close();
  }
});

test("attachment-only sends accept empty text and still reject empty or invalid messages", async () => {
  const x = await setup();
  try {
    const s = await x.session(),
      path = `/v1/sessions/${s.id}`;
    const a = (
      await x.req(path + "/attachments", {
        name: "note.txt",
        mime: "text/plain",
        base64: "aGk=",
      })
    ).body;
    assert.equal(
      (await x.req(path + "/messages", { id: "empty", text: "" })).status,
      400,
    );
    assert.equal(
      (await x.req(path + "/messages", { id: "space", text: " \n\t" })).status,
      400,
    );
    assert.equal(
      (
        await x.req(path + "/messages", {
          id: "invalid",
          text: "",
          attachmentIds: ["unknown"],
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await x.req(path + "/messages", {
          id: "wrong-type",
          text: 7,
          attachmentIds: [a.id],
        })
      ).status,
      400,
    );
    const accepted = await x.req(path + "/messages", {
      id: "attached",
      text: "",
      attachmentIds: [a.id],
    });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.message.text, "");
    assert.deepEqual(accepted.body.message.attachmentIds, [a.id]);
  } finally {
    await x.close();
  }
});

test("an in-flight cancel rejects overlapping mutations and cannot cancel the next run", async () => {
  const x = await setup();
  let release = () => {};
  let first: Promise<any> | undefined;
  try {
    const s = await x.session(),
      path = `/v1/sessions/${s.id}`;
    await x.req(path + "/messages", { id: "before-cancel", text: "first" });
    let entered = () => {};
    const started = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    x.provider.cancel = async () => {
      if (++calls === 1) {
        entered();
        await gate;
        x.provider.resolve?.();
      }
    };
    first = x.req(path + "/cancel", {});
    await started;
    assert.equal((await x.req(path + "/cancel", {})).status, 409);
    assert.equal(
      (
        await x.req(path + "/messages", {
          id: "during-cancel",
          text: "must remain unsent",
        })
      ).status,
      409,
    );
    assert.equal(
      (await x.req(path + "/reconcile", { handoffConfirmed: true })).status,
      409,
    );
    release();
    assert.equal((await first).status, 200);
    assert.equal(
      (await x.req(path + "/messages", { id: "after-cancel", text: "second" }))
        .status,
      202,
    );
    const current = (await x.req(path)).body;
    assert.equal(current.status, "working");
    assert.equal(current.messages.at(-1).status, "sending");
    assert.equal(calls, 1);
  } finally {
    release();
    await first;
    await x.close();
  }
});

test("reconciliation is exclusive and a failed attempt releases its session lock", async () => {
  const x = await setup();
  let release = () => {};
  let first: Promise<any> | undefined;
  try {
    const s = await x.session(),
      path = `/v1/sessions/${s.id}`;
    x.provider.run = async () => {
      throw Error("uncertain transport failure");
    };
    await x.req(path + "/messages", {
      id: "uncertain-before-reconcile",
      text: "first",
    });
    await new Promise((r) => setTimeout(r, 1));
    assert.equal((await x.req(path)).body.status, "uncertain");
    let entered = () => {};
    const started = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    x.provider.read = async () => {
      if (++reads === 1) {
        entered();
        await gate;
        throw Error("read failed");
      }
      return [{ role: "assistant", text: "recovered" }];
    };
    first = x.req(path + "/reconcile", { handoffConfirmed: true });
    await started;
    assert.equal(
      (await x.req(path + "/reconcile", { handoffConfirmed: true })).status,
      409,
    );
    assert.equal((await x.req(path + "/cancel", {})).status, 409);
    release();
    assert.equal((await first).status, 502);
    assert.equal(
      (await x.req(path + "/reconcile", { handoffConfirmed: true })).status,
      200,
    );
    assert.equal(reads, 2);
    assert.equal((await x.req(path)).body.status, "idle");
  } finally {
    release();
    await first;
    await x.close();
  }
});
