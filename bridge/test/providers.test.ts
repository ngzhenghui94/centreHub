import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonRpcProcess,
  CodexProvider,
  ClaudeProvider,
} from "../src/providers.ts";

test("Codex JSON-RPC handles fragmented replies, approval, stream, followup, cancellation and process exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "centrehub-rpc-"));
  const script = join(dir, "provider.mjs");
  await writeFile(
    script,
    `import{createInterface}from'node:readline';let turn=0;const out=x=>process.stdout.write(JSON.stringify(x)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.method)return;if(m.method==='initialize')return out({id:m.id,result:{}});if(m.method==='model/list')return out({id:m.id,result:{data:[{id:'test',displayName:'Test'}]}});if(m.method==='thread/start'){if(m.params.approvalPolicy||m.params.sandbox)throw Error('Policy override');}if(m.method==='thread/start')return out({id:m.id,result:{thread:{id:'thread-1'}}});if(m.method==='thread/resume'){if(m.params.approvalPolicy||m.params.sandbox)throw Error('Policy override');}if(m.method==='thread/resume')return out({id:m.id,result:{thread:{id:m.params.threadId}}});if(m.method==='thread/list')return out({id:m.id,result:{data:[{id:'thread-1',cwd:'/project',name:'Saved',updatedAt:1}]}});if(m.method==='thread/read')return out({id:m.id,result:{thread:{turns:[{items:[{type:'agentMessage',text:'history'}]}]}}});if(m.method==='turn/start'){turn++;const json=JSON.stringify({id:m.id,result:{turn:{id:'turn-'+turn}}})+'\\n';process.stdout.write(json.slice(0,7));setTimeout(()=>{process.stdout.write(json.slice(7));out({method:'item/agentMessage/delta',params:{threadId:'thread-1',delta:'hello'}});out({id:800+turn,method:'unsupported/request',params:{threadId:'thread-1'}});out({id:900+turn,method:'item/commandExecution/requestApproval',params:{threadId:'thread-1',command:'echo hello',availableDecisions:['accept','decline']}});if(turn===1)out({method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-'+turn,status:'completed'}}});},5);return;}if(m.method==='turn/interrupt'){out({id:m.id,result:{}});out({method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-'+turn,status:'interrupted'}}});return;}if(m.method==='die')process.exit(1);});`,
  );
  const rpc = new JsonRpcProcess(process.execPath, [script]),
    provider = new CodexProvider(rpc);
  try {
    assert.equal((await provider.models())[0].id, "test");
    assert.equal(await provider.start("/project"), "thread-1");
    assert.equal(await provider.resume("thread-1", "/project"), "thread-1");
    assert.equal(
      (await provider.read("thread-1", "/project"))[0].text,
      "history",
    );
    const session: any = {
        id: "s",
        providerSessionId: "thread-1",
        attachments: [],
        model: "test",
      },
      message: any = { id: "m1", text: "hi", attachmentIds: [] };
    const events: any[] = [];
    await provider.run(session, message, (e) => {
      events.push(e);
      if (e.type === "approval") e.respond("decline");
    });
    assert.ok(events.some((e) => e.type === "text" && e.text === "hello"));
    assert.ok(events.some((e) => e.type === "approval"));
    assert.ok(events.some((e) => e.type === "notice"));
    const second = provider.run(session, { ...message, id: "m2" }, (e) => {
      if (e.type === "approval") e.respond("decline");
    });
    await new Promise((r) => setTimeout(r, 20));
    await provider.cancel(session);
    await second;
    await assert.rejects(rpc.request("die", {}));
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("Claude uses installed executable, default permissions and same saved session identity", async () => {
  const sdkCalls: any[] = [];
  let permission: any;
  let closed = 0;
  const query = (params: any) => {
    sdkCalls.push(params);
    permission = params.options.canUseTool;
    return Object.assign(
      (async function* () {
        yield {
          type: "system",
          subtype: "init",
          session_id: params.options.sessionId ?? params.options.resume,
        };
        yield {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "hello" },
          },
        };
        yield { type: "result", subtype: "success", is_error: false };
      })(),
      {
        close: () => closed++,
        interrupt: async () => {},
        supportedModels: async () => [{ value: "test", displayName: "Test" }],
      },
    );
  };
  const sdk: any = {
    query,
    listSessions: async () => [
      {
        sessionId: "saved",
        summary: "Saved",
        lastModified: 1,
        cwd: "/project",
      },
    ],
    getSessionMessages: async () => [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "context" }] },
      },
    ],
  };
  const provider = new ClaudeProvider("/installed/claude", sdk);
  const sessionId = await provider.start("/project");
  const session: any = {
    id: "s",
    providerSessionId: sessionId,
    attachments: [],
  };
  await provider.run(
    session,
    { id: "m1", text: "hi", attachmentIds: [] } as any,
    () => {},
  );
  assert.equal(
    sdkCalls[0].options.pathToClaudeCodeExecutable,
    "/installed/claude",
  );
  assert.equal(sdkCalls[0].options.permissionMode, "default");
  assert.equal(sdkCalls[0].options.sessionId, sessionId);
  await provider.run(
    session,
    { id: "m2", text: "again", attachmentIds: [] } as any,
    () => {},
  );
  assert.equal(sdkCalls[1].options.resume, sessionId);
  assert.equal(sdkCalls[1].options.permissionMode, undefined);
  assert.equal(sdkCalls[1].options.forkSession, undefined);
  assert.ok(closed >= 2);
  const events: any[] = [];
  let finish: any;
  const blocking: any = {
    ...sdk,
    query: (params: any) => {
      permission = params.options.canUseTool;
      return Object.assign(
        (async function* () {
          await new Promise((r) => (finish = r));
          yield { type: "result", subtype: "success", is_error: false };
        })(),
        {
          close() {
            finish?.();
          },
          interrupt: async () => finish?.(),
        },
      );
    },
  };
  const other = new ClaudeProvider("/installed/claude", blocking);
  const sid = await other.start("/project");
  const running = other.run(
    { ...session, providerSessionId: sid },
    { id: "m", text: "hi", attachmentIds: [] } as any,
    (e) => events.push(e),
  );
  await new Promise((r) => setTimeout(r, 0));
  const decision = permission(
    "Bash",
    { command: "echo hi" },
    { signal: new AbortController().signal },
  );
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(events[0].type, "approval");
  events[0].respond("decline");
  assert.equal((await decision).behavior, "deny");
  await other.cancel({ ...session, providerSessionId: sid });
  await running;
  await other.close();
  await provider.close();
});
test("saved Claude transcript stays bounded even after the text budget is exhausted", async () => {
  const sdk: any = {
    query: () => {
      throw Error("must not execute");
    },
    listSessions: async () => [],
    getSessionMessages: async () =>
      Array.from({ length: 100 }, () => ({
        type: "assistant",
        message: { content: "x".repeat(100000) },
      })),
  };
  const provider = new ClaudeProvider("/installed/claude", sdk);
  const transcript = await provider.read("saved", "/project");
  assert.ok(transcript.reduce((n, m) => n + m.text.length, 0) <= 524288);
  await provider.close();
});

test("Codex cancellation waits for turn completion before allowing a followup", async () => {
  let interruptAck = () => {};
  const acknowledged = new Promise<void>((r) => (interruptAck = r));
  let turn = 0;
  const rpc: any = {
    onEvent: () => {},
    onExit: () => {},
    notify: () => {},
    respond: () => {},
    close: async () => {},
    request: async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-1" } };
      if (method === "turn/start") return { turn: { id: "turn-" + ++turn } };
      if (method === "turn/interrupt") interruptAck();
      return {};
    },
  };
  const provider = new CodexProvider(rpc),
    session: any = {
      id: "s",
      providerSessionId: await provider.start("/project"),
      attachments: [],
    },
    message: any = { id: "m1", text: "first", attachmentIds: [] };
  const running = provider.run(session, message, () => {});
  let cancelled = false;
  let cancellation: Promise<void> | undefined;
  try {
    await new Promise<void>((r) => setImmediate(r));
    cancellation = provider.cancel(session).then(() => {
      cancelled = true;
    });
    await acknowledged;
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      cancelled,
      false,
      "interrupt acknowledgement alone is not turn completion",
    );
    rpc.onEvent({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "interrupted" },
      },
    });
    await cancellation;
    await running;
    const followup = provider.run(session, { ...message, id: "m2" }, () => {});
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(turn, 2);
    rpc.onEvent({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-2", status: "completed" },
      },
    });
    await followup;
  } finally {
    rpc.onEvent({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-" + turn, status: "interrupted" },
      },
    });
    await Promise.allSettled([
      running,
      ...(cancellation ? [cancellation] : []),
    ]);
    await provider.close();
  }
});

test("Claude cancellation waits for SDK iterator cleanup before allowing a followup", async () => {
  let finish = () => {},
    closed = () => {};
  const closeCalled = new Promise<void>((r) => (closed = r));
  let queries = 0;
  const sdk: any = {
    listSessions: async () => [],
    getSessionMessages: async () => [],
    query: () => {
      queries++;
      const completion = new Promise<void>((r) => (finish = r));
      return Object.assign(
        (async function* () {
          await completion;
          yield { type: "result", subtype: "success", is_error: false };
        })(),
        { interrupt: async () => {}, close: () => closed() },
      );
    },
  };
  const provider = new ClaudeProvider("/installed/claude", sdk),
    sid = await provider.start("/project"),
    session: any = { id: "s", providerSessionId: sid, attachments: [] },
    message: any = { id: "m1", text: "first", attachmentIds: [] };
  const running = provider.run(session, message, () => {});
  let cancelled = false;
  let cancellation: Promise<void> | undefined;
  try {
    await new Promise<void>((r) => setImmediate(r));
    cancellation = provider.cancel(session).then(() => {
      cancelled = true;
    });
    await closeCalled;
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      cancelled,
      false,
      "closing the SDK process is not iterator cleanup",
    );
    finish();
    await cancellation;
    await running;
    const followup = provider.run(session, { ...message, id: "m2" }, () => {});
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(queries, 2);
    finish();
    await followup;
  } finally {
    finish();
    await Promise.allSettled([
      running,
      ...(cancellation ? [cancellation] : []),
    ]);
    await provider.close();
  }
});

test("Codex cancellation cannot report success while the owned run is still initializing", async () => {
  let release = () => {};
  const initializing = new Promise<void>((r) => (release = r));
  const rpc: any = {
    onEvent: () => {},
    onExit: () => {},
    notify: () => {},
    respond: () => {},
    close: async () => {},
    request: async (method: string) => {
      if (method === "initialize") {
        await initializing;
        return {};
      }
      if (method === "thread/resume") return { thread: { id: "thread-1" } };
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    },
  };
  const provider = new CodexProvider(rpc),
    session: any = { id: "s", providerSessionId: "thread-1", attachments: [] },
    message: any = { id: "m1", text: "first", attachmentIds: [] };
  const running = provider.run(session, message, () => {}, "/project");
  try {
    await assert.rejects(provider.cancel(session), /starting/);
    release();
    await new Promise<void>((r) => setImmediate(r));
    rpc.onEvent({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    });
    await running;
  } finally {
    release();
    await new Promise<void>((r) => setImmediate(r));
    rpc.onEvent({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    });
    await Promise.allSettled([running]);
    await provider.close();
  }
});

test("Claude cancellation cannot report success while saved-session lookup is pending", async () => {
  let release = () => {};
  const lookup = new Promise<void>((r) => (release = r));
  const sdk: any = {
    listSessions: async () => [],
    getSessionMessages: async () => [],
    getSessionInfo: async () => {
      await lookup;
      return {};
    },
    query: () =>
      Object.assign(
        (async function* () {
          yield { type: "result", subtype: "success", is_error: false };
        })(),
        { interrupt: async () => {}, close: () => {} },
      ),
  };
  const provider = new ClaudeProvider("/installed/claude", sdk),
    session: any = { id: "s", providerSessionId: "saved-1", attachments: [] },
    message: any = { id: "m1", text: "first", attachmentIds: [] };
  const running = provider.run(session, message, () => {}, "/project");
  try {
    await assert.rejects(provider.cancel(session), /starting/);
    release();
    await running;
  } finally {
    release();
    await Promise.allSettled([running]);
    await provider.close();
  }
});
