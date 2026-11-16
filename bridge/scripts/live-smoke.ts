import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.ts";
import { createProviders } from "../src/providers.ts";

if (process.env.CENTREHUB_LIVE !== "1")
  throw new Error(
    "Opt in with CENTREHUB_LIVE=1. Uses only a disposable project and installed provider authentication.",
  );
const paths = {
  codex: process.env.CENTREHUB_CODEX,
  claude: process.env.CENTREHUB_CLAUDE,
};
const providers = createProviders(paths);
assert.ok(
  providers.length,
  "Set CENTREHUB_CODEX and/or CENTREHUB_CLAUDE to installed absolute executable paths.",
);
const dir = realpathSync(mkdtempSync(join(tmpdir(), "centrehub-live-"))),
  project = join(dir, "project"),
  stateDir = join(dir, "state");
mkdirSync(project);
let bridge = await createBridge({ stateDir, providers });
await bridge.listen(0);
let admin = readFileSync(join(stateDir, "admin-token"), "utf8").trim();
let base = `http://127.0.0.1:${bridge.port}`;
async function req(path: string, b?: unknown) {
  const r = await fetch(base + path, {
    method: b === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${admin}`,
      "content-type": "application/json",
    },
    ...(b === undefined ? {} : { body: JSON.stringify(b) }),
  });
  const data = (await r.json()) as any;
  assert.ok(
    r.ok,
    `HTTP ${r.status} from ${path.split("/").slice(0, 3).join("/")}: ${data.error}`,
  );
  return data;
}
async function wait(sessionId: string) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const s = await req(`/v1/sessions/${sessionId}`);
    for (const a of s.approvals.filter((a: any) => a.status === "pending"))
      await req(`/v1/sessions/${sessionId}/approvals/${a.id}`, {
        generation: a.generation,
        choice: "decline",
      });
    if (!["working", "waiting"].includes(s.status)) {
      assert.equal(
        s.status,
        "finished",
        "Provider run did not finish successfully",
      );
      return s;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Disposable smoke timed out");
}
const results: Record<string, unknown>[] = [];
const saved: { provider: string; id: string }[] = [];
try {
  const p = await req("/v1/projects", {
    name: "Disposable verification",
    path: project,
  });
  for (const provider of providers) {
    const s = await req("/v1/sessions", {
      projectId: p.id,
      provider: provider.name,
      title: "Disposable smoke",
    });
    const marker = "Cedar482";
    await req(`/v1/sessions/${s.id}/messages`, {
      id: randomUUID(),
      text: `Remember the word ${marker}. Reply with that word only. Do not run tools.`,
    });
    const first = await wait(s.id);
    assert.ok(
      first.transcript.some(
        (m: any) => m.role === "assistant" && m.text.includes(marker),
      ),
      "First reply missing",
    );
    await req(`/v1/sessions/${s.id}/messages`, {
      id: randomUUID(),
      text: "What word did I ask you to remember? Reply with only that word.",
    });
    const followup = await wait(s.id);
    assert.ok(
      followup.transcript
        .filter((m: any) => m.role === "assistant")
        .at(-1)
        .text.includes(marker),
      "Followup lost context",
    );
    const history = await req(
      `/v1/history?projectId=${p.id}&provider=${provider.name}`,
    );
    assert.ok(
      history.sessions.some((h: any) => h.id === s.providerSessionId),
      "Saved session not listed",
    );
    const transcript = await req(
      `/v1/history/${s.providerSessionId}?projectId=${p.id}&provider=${provider.name}`,
    );
    assert.ok(transcript.transcript.length >= 2, "Saved transcript missing");
    await req(`/v1/sessions/${s.id}/messages`, {
      id: randomUUID(),
      text: "Count slowly from 1 to 1000, with one sentence per number. Do not run tools.",
    });
    await new Promise((r) => setTimeout(r, 500));
    await req(`/v1/sessions/${s.id}/cancel`, {});
    const cancelled = await req(`/v1/sessions/${s.id}`);
    assert.ok(["cancelled", "finished"].includes(cancelled.status));
    saved.push({ provider: provider.name, id: s.providerSessionId });
    results.push({
      provider: provider.name,
      create: true,
      stream: first.cursor > 0,
      followup: true,
      savedHistory: true,
      cancel: cancelled.status,
      liveAttachment: false,
    });
  }
  await bridge.close();
  const handoffDir = join(dir, "handoff-state");
  bridge = await createBridge({
    stateDir: handoffDir,
    providers: createProviders(paths),
  });
  await bridge.listen(0);
  admin = readFileSync(join(handoffDir, "admin-token"), "utf8").trim();
  base = `http://127.0.0.1:${bridge.port}`;
  const enrolled = await req("/v1/projects", {
    name: "Disposable handoff",
    path: project,
  });
  for (const old of saved) {
    const resumed = await req("/v1/sessions", {
      projectId: enrolled.id,
      provider: old.provider,
      existingId: old.id,
      handoffConfirmed: true,
      title: "Disposable handoff",
    });
    assert.equal(resumed.providerSessionId, old.id, "Handoff changed identity");
    await req(`/v1/sessions/${resumed.id}/messages`, {
      id: randomUUID(),
      text: "What word did I ask you to remember? Reply with only that word.",
    });
    const continued = await wait(resumed.id);
    assert.ok(
      continued.transcript
        .filter((m: any) => m.role === "assistant")
        .at(-1)
        .text.includes("Cedar482"),
      "Handoff lost context",
    );
    Object.assign(
      results.find((r) => r.provider === old.provider)!,
      { handoff: true, sameIdentity: true, retainedContext: true },
    );
  }
  console.log(JSON.stringify({ results }, null, 2));
} finally {
  await bridge.close();
  rmSync(dir, { recursive: true, force: true });
}
