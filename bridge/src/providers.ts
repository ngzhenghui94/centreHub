import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  readFileSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk/core";
import {
  listSessions,
  getSessionMessages,
  getSessionInfo,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  Options,
  Query,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { boundedTranscript } from "./transcript.ts";
import { ProviderFailure } from "./types.ts";
import type {
  Provider,
  Session,
  Message,
  ProviderEvent,
  SavedSession,
} from "./types.ts";

function rejected(message: string) {
  if (/sandbox_apply|sandbox helper/.test(message))
    return new ProviderFailure(
      "mac-sandbox-unavailable",
      "The Mac denied the provider sandbox. Check Mac permissions; sandbox policy was preserved.",
    );
  if (
    /authenticate|authentication|oauth|token revoked|not logged in/i.test(
      message,
    )
  )
    return new ProviderFailure(
      "authentication-required",
      "Provider authentication needs attention on the Mac.",
    );
  return new ProviderFailure(
    "provider-error",
    "Provider rejected the request. Check its setup on the Mac.",
  );
}
function timeout<T>(promise: Promise<T>, ms = 15000): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Provider timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
function executable(path: string | undefined) {
  if (!path || !isAbsolute(path))
    throw new Error("Configure an absolute installed provider executable");
  accessSync(path, constants.X_OK);
  return path;
}
function contentText(content: any): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("\n")
      : "";
}

export class JsonRpcProcess {
  private child?: ChildProcessWithoutNullStreams;
  private next = 0;
  private buffer = "";
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private dead = false;
  onEvent: (message: any) => void = () => {};
  onExit: () => void = () => {};
  private path: string;
  private args: string[];
  constructor(path: string, args = ["app-server", "--listen", "stdio://"]) {
    this.path = path;
    this.args = args;
  }
  private start() {
    if (this.dead) throw new Error("Provider process exited");
    if (this.child) return;
    this.child = spawn(this.path, this.args, { stdio: "pipe", shell: false });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 8 * 1024 * 1024) {
        void this.close();
        return;
      }
      let end;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          if (m.id !== undefined && !m.method) {
            const pending = this.pending.get(m.id);
            if (pending) {
              this.pending.delete(m.id);
              clearTimeout(pending.timer);
              if (m.error) pending.reject(rejected(String(m.error.message)));
              else pending.resolve(m.result);
            }
          } else this.onEvent(m);
        } catch {
          void this.close();
          return;
        }
      }
    });
    this.child.stderr.resume();
    this.child.on("error", () => this.fail());
    this.child.once("exit", () => this.fail());
    this.child.stdin.on("error", () => this.fail());
  }
  private fail() {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Provider process exited"));
    }
    this.pending.clear();
    this.onExit();
  }
  request(method: string, params: unknown): Promise<any> {
    try {
      this.start();
    } catch (e) {
      return Promise.reject(e);
    }
    const requestId = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Provider request timed out"));
      }, 15000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.child!.stdin.write(
        JSON.stringify({ id: requestId, method, params }) + "\n",
      );
    });
  }
  notify(method: string, params: unknown) {
    this.start();
    this.child!.stdin.write(JSON.stringify({ method, params }) + "\n");
  }
  respond(requestId: string | number, result: unknown, error?: unknown) {
    if (!this.dead)
      this.child?.stdin.write(
        JSON.stringify({ id: requestId, ...(error ? { error } : { result }) }) +
          "\n",
      );
  }
  async close() {
    const c = this.child;
    this.fail();
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise<void>((r) => {
      const timer = setTimeout(() => {
        c.kill("SIGKILL");
        r();
      }, 1000);
      c.once("exit", () => {
        clearTimeout(timer);
        r();
      });
      c.kill("SIGTERM");
    });
  }
}

export class CodexProvider implements Provider {
  name = "codex";
  private rpc: JsonRpcProcess;
  private ready?: Promise<void>;
  private loaded = new Set<string>();
  private starting = new Set<string>();
  private active = new Map<
    string,
    {
      emit: (e: ProviderEvent) => void;
      resolve: () => void;
      reject: (e: Error) => void;
      turnId?: string;
      done: Promise<void>;
    }
  >();
  constructor(rpc: JsonRpcProcess) {
    this.rpc = rpc;
    rpc.onEvent = (m) => this.event(m);
    rpc.onExit = () => {
      for (const a of this.active.values())
        a.reject(new Error("Codex app-server exited"));
      this.active.clear();
    };
  }
  private init() {
    return (this.ready ??= this.rpc
      .request("initialize", {
        clientInfo: { name: "centrehub", title: "CentreHub", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      })
      .then(() => {
        this.rpc.notify("initialized", {});
      }));
  }
  async models() {
    await this.init();
    const r = await this.rpc.request("model/list", { limit: 100 });
    return r.data.map((m: any) => ({ id: m.id, name: m.displayName ?? m.id }));
  }
  async history(cwd: string): Promise<SavedSession[]> {
    await this.init();
    const r = await this.rpc.request("thread/list", {
      cwd,
      limit: 100,
      useStateDbOnly: true,
      sortKey: "updated_at",
    });
    return r.data
      .filter((s: any) => s.cwd === cwd)
      .map((s: any) => ({
        id: s.id,
        title: s.name ?? s.preview ?? "Codex conversation",
        updatedAt: (s.updatedAt ?? s.createdAt ?? 0) * 1000,
      }));
  }
  async read(sessionId: string, _cwd: string) {
    await this.init();
    const r = await this.rpc.request("thread/read", {
      threadId: sessionId,
      includeTurns: true,
    });
    return boundedTranscript(
      (r.thread.turns ?? []).flatMap((t: any) =>
        (t.items ?? []).flatMap((i: any) =>
          i.type === "agentMessage"
            ? [{ role: "assistant", text: i.text }]
            : i.type === "userMessage"
              ? [{ role: "user", text: contentText(i.content) }]
              : [],
        ),
      ),
    );
  }
  async start(cwd: string, model?: string) {
    await this.init();
    const r = await this.rpc.request("thread/start", { cwd, model });
    this.loaded.add(r.thread.id);
    return r.thread.id as string;
  }
  async resume(sessionId: string, cwd: string, model?: string) {
    await this.init();
    const r = await this.rpc.request("thread/resume", {
      threadId: sessionId,
      cwd,
      model,
      excludeTurns: true,
    });
    if (r.thread.id !== sessionId)
      throw new Error("Codex changed session identity");
    this.loaded.add(sessionId);
    return sessionId;
  }
  async run(
    s: Session,
    m: Message,
    emit: (e: ProviderEvent) => void,
    cwd?: string,
  ) {
    if (
      this.starting.has(s.providerSessionId) ||
      this.active.has(s.providerSessionId)
    )
      throw new Error("Codex session busy");
    this.starting.add(s.providerSessionId);
    try {
      await this.init();
      if (!this.loaded.has(s.providerSessionId)) {
        if (!cwd) throw new Error("Project required");
        await this.resume(s.providerSessionId, cwd, s.model);
      }
      if (this.active.has(s.providerSessionId))
        throw new Error("Codex session busy");
      const input: any[] = [{ type: "text", text: m.text, text_elements: [] }];
      for (const attachmentId of m.attachmentIds) {
        const a = s.attachments.find((a) => a.id === attachmentId)!;
        validateAttachment(a.path);
        if (a.mime.startsWith("image/"))
          input.push({ type: "localImage", path: a.path });
        else input[0].text += `\nAttached ${a.name}: ${a.path}`;
      }
      let finish!: () => void, fail!: (error: Error) => void;
      const done = new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const active = {
        emit,
        resolve: finish,
        reject: fail,
        done,
        turnId: undefined as string | undefined,
      };
      this.active.set(s.providerSessionId, active);
      this.starting.delete(s.providerSessionId);
      void this.rpc
        .request("turn/start", {
          threadId: s.providerSessionId,
          input,
          model: s.model,
          clientUserMessageId: m.id,
        })
        .then(
          (r) => {
            active.turnId = r.turn.id;
          },
          (e) => {
            this.active.delete(s.providerSessionId);
            fail(e);
          },
        );
      await done;
    } finally {
      this.starting.delete(s.providerSessionId);
    }
  }
  private event(m: any) {
    const p = m.params ?? {},
      a = this.active.get(p.threadId);
    if (m.id !== undefined) {
      if (!a) {
        this.rpc.respond(m.id, undefined, {
          code: -32601,
          message: "No active managed request",
        });
        return;
      }
      if (
        m.method === "item/commandExecution/requestApproval" ||
        m.method === "item/fileChange/requestApproval"
      ) {
        const allowed = (
          p.availableDecisions ?? ["accept", "decline", "cancel"]
        ).filter(
          (v: unknown) =>
            typeof v === "string" &&
            ["accept", "decline", "cancel"].includes(v as string),
        );
        a.emit({
          type: "approval",
          title: m.method.includes("commandExecution")
            ? "Run command"
            : "Apply file changes",
          details: p,
          choices: allowed,
          respond: (choice) => this.rpc.respond(m.id, { decision: choice }),
        });
        return;
      }
      if (m.method === "item/tool/requestUserInput") {
        a.emit({
          type: "approval",
          title: "Codex asks a question",
          details: p,
          questions: p.questions,
          choices: ["answer", "decline"],
          respond: (choice, answers) =>
            this.rpc.respond(m.id, {
              answers:
                choice === "answer"
                  ? Object.fromEntries(
                      Object.entries(answers ?? {}).map(([k, v]) => [
                        k,
                        { answers: v },
                      ]),
                    )
                  : {},
            }),
        });
        return;
      }
      a.emit({
        type: "notice",
        details: {
          message: "Provider requested an unsupported action; it was denied.",
          method: m.method,
        },
      });
      this.rpc.respond(m.id, undefined, {
        code: -32601,
        message: "Unsupported request; denied",
      });
      return;
    }
    if (!a) return;
    if (m.method === "item/agentMessage/delta")
      a.emit({ type: "text", text: p.delta });
    else if (m.method === "turn/diff/updated")
      a.emit({ type: "diff", details: p });
    else if (m.method === "item/started" || m.method === "item/completed") {
      if (!["agentMessage", "userMessage", "reasoning"].includes(p.item?.type))
        a.emit({
          type: p.item?.type === "fileChange" ? "diff" : "tool",
          details: p.item,
        });
    } else if (m.method === "turn/completed") {
      this.active.delete(p.threadId);
      if (p.turn.status === "failed")
        a.reject(
          rejected(String(p.turn.error?.message ?? "Codex turn failed")),
        );
      else a.resolve();
    } else if (m.method === "error" && !p.willRetry) {
      this.active.delete(p.threadId);
      a.reject(rejected(String(p.error?.message ?? "Codex provider error")));
    }
  }
  async cancel(s: Session) {
    if (this.starting.has(s.providerSessionId))
      throw new Error("Codex turn is still starting; retry cancellation");
    const a = this.active.get(s.providerSessionId);
    if (a) {
      if (!a.turnId)
        throw new Error("Codex turn is still starting; retry cancellation");
      await this.rpc.request("turn/interrupt", {
        threadId: s.providerSessionId,
        turnId: a.turnId,
      });
      await timeout(a.done);
    }
  }
  async close() {
    await this.rpc.close();
  }
}
function validateAttachment(path: string) {
  const s = lstatSync(path);
  if (!s.isFile() || s.isSymbolicLink() || s.size > 5 * 1024 * 1024)
    throw new Error("Attachment unavailable");
}
interface ClaudeSDK {
  query: typeof query;
  listSessions: typeof listSessions;
  getSessionMessages: typeof getSessionMessages;
  getSessionInfo?: typeof getSessionInfo;
}
const claudeSDK: ClaudeSDK = {
  query,
  listSessions,
  getSessionMessages,
  getSessionInfo,
};
export class ClaudeProvider implements Provider {
  name = "claude";
  private path: string;
  private sdk: ClaudeSDK;
  private cwd = new Map<string, string>();
  private fresh = new Set<string>();
  private starting = new Set<string>();
  private active = new Map<string, { query: Query; done: Promise<void> }>();
  constructor(path: string, sdk: ClaudeSDK = claudeSDK) {
    this.path = path;
    this.sdk = sdk;
  }
  async models() {
    executable(this.path);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "centrehub-models-")));
    let release: () => void = () => {};
    const prompt = (async function* () {
      await new Promise<void>((r) => (release = r));
    })() as AsyncIterable<SDKUserMessage>;
    const q = this.sdk.query({
      prompt,
      options: {
        pathToClaudeCodeExecutable: this.path,
        cwd: dir,
        permissionMode: "default",
        settingSources: ["user"],
        persistSession: false,
      },
    });
    try {
      return (await timeout(q.supportedModels(), 10000)).map((m) => ({
        id: m.value,
        name: m.displayName,
      }));
    } finally {
      release();
      q.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  async history(cwd: string): Promise<SavedSession[]> {
    const list = await this.sdk.listSessions({
      dir: cwd,
      includeWorktrees: false,
      limit: 100,
    });
    return list
      .filter((s) => s.cwd === cwd)
      .map((s) => ({
        id: s.sessionId,
        title: s.customTitle ?? s.summary ?? "Claude conversation",
        updatedAt: s.lastModified,
      }));
  }
  async read(sessionId: string, cwd: string) {
    const messages = await this.sdk.getSessionMessages(sessionId, {
      dir: cwd,
      limit: 100,
    });
    return boundedTranscript(
      messages.map((m) => ({
        role: m.type,
        text: contentText((m.message as any)?.content),
      })),
    );
  }
  async start(cwd: string, _model?: string) {
    const sessionId = randomUUID();
    this.cwd.set(sessionId, cwd);
    this.fresh.add(sessionId);
    return sessionId;
  }
  async resume(sessionId: string, cwd: string, _model?: string) {
    this.cwd.set(sessionId, cwd);
    this.fresh.delete(sessionId);
    return sessionId;
  }
  async run(
    s: Session,
    m: Message,
    emit: (e: ProviderEvent) => void,
    cwd?: string,
  ) {
    const project = this.cwd.get(s.providerSessionId) ?? cwd;
    if (!project) throw new Error("Project required");
    if (this.active.has(s.providerSessionId))
      throw new Error("Claude session busy");
    if (this.starting.has(s.providerSessionId))
      throw new Error("Claude session busy");
    this.starting.add(s.providerSessionId);
    try {
      let fresh = this.fresh.has(s.providerSessionId);
      if (!this.cwd.has(s.providerSessionId) && this.sdk.getSessionInfo)
        fresh = !(await this.sdk.getSessionInfo(s.providerSessionId, {
          dir: project,
        }));
      const blocks: any[] = [
        { type: "text", text: m.text || "See attachment." },
      ];
      for (const attachmentId of m.attachmentIds) {
        const a = s.attachments.find((a) => a.id === attachmentId)!;
        validateAttachment(a.path);
        const data = readFileSync(a.path).toString("base64");
        if (a.mime.startsWith("image/"))
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: a.mime, data },
          });
        else if (a.mime === "application/pdf")
          blocks.push({
            type: "document",
            source: { type: "base64", media_type: a.mime, data },
          });
        else
          blocks.push({
            type: "text",
            text: `Attachment ${a.name}:\n${readFileSync(a.path, "utf8")}`,
          });
      }
      let release: () => void = () => {};
      const keepAlive = new Promise<void>((r) => (release = r));
      const prompt = (async function* () {
        yield {
          type: "user",
          message: { role: "user", content: blocks },
          parent_tool_use_id: null,
          uuid: m.id,
          session_id: s.providerSessionId,
        } as SDKUserMessage;
        await keepAlive;
      })();
      const options: Options = {
        pathToClaudeCodeExecutable: this.path,
        cwd: project,
        model: s.model,
        // No permissionMode: Claude Code starts in the user's settings defaultMode, like the CLI does.
        settingSources: ["user", "project", "local"],
        includePartialMessages: true,
        ...(fresh
          ? { sessionId: s.providerSessionId }
          : { resume: s.providerSessionId }),
        canUseTool: async (tool, input, ctx) => {
          return await new Promise((resolve) => {
            let done = false;
            const finish = (
              choice: string,
              answers?: Record<string, string[]>,
            ) => {
              if (done) return;
              done = true;
              ctx.signal.removeEventListener("abort", abort);
              if (tool === "AskUserQuestion" && choice === "answer") {
                const selected = Object.fromEntries(
                  Object.entries(answers ?? {}).map(([key, v]) => [
                    key,
                    v.join(", "),
                  ]),
                );
                resolve({
                  behavior: "allow",
                  updatedInput: { ...input, answers: selected },
                });
              } else
                resolve(
                  choice === "accept"
                    ? { behavior: "allow", updatedInput: input }
                    : {
                        behavior: "deny",
                        message: "User declined or request expired",
                      },
                );
            };
            const abort = () => finish("decline");
            ctx.signal.addEventListener("abort", abort, { once: true });
            if (ctx.signal.aborted) return abort();
            emit({
              type: "approval",
              title:
                tool === "AskUserQuestion" ? "Claude asks a question" : tool,
              details: { tool, input, blockedPath: ctx.blockedPath },
              questions:
                tool === "AskUserQuestion" ? input.questions : undefined,
              choices:
                tool === "AskUserQuestion"
                  ? ["answer", "decline"]
                  : ["accept", "decline"],
              respond: finish,
            });
          });
        },
      };
      const q = this.sdk.query({ prompt, options });
      let cleanedUp!: () => void;
      const done = new Promise<void>((resolve) => {
        cleanedUp = resolve;
      });
      this.active.set(s.providerSessionId, { query: q, done });
      this.starting.delete(s.providerSessionId);
      this.fresh.delete(s.providerSessionId);
      this.cwd.set(s.providerSessionId, project);
      let result = false;
      let streamed = false;
      try {
        for await (const message of q) {
          if (
            "session_id" in message &&
            message.session_id !== s.providerSessionId
          )
            throw new Error("Claude changed session identity");
          if (message.type === "stream_event") {
            const event = message.event;
            if (
              event.type === "content_block_delta" &&
              event.delta.type === "text_delta"
            ) {
              streamed = true;
              emit({ type: "text", text: event.delta.text });
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "tool_use"
            )
              emit({ type: "tool", details: event.content_block });
          } else if (message.type === "assistant" && !streamed) {
            const text = contentText(message.message.content);
            if (text) emit({ type: "text", text });
          } else if (message.type === "result") {
            result = true;
            if (message.is_error) {
              const auth =
                /authenticate|authentication|oauth|token revoked|not logged in/i.test(
                  JSON.stringify(message),
                );
              emit({
                type: "notice",
                details: {
                  code: auth ? "authentication-required" : "provider-error",
                  message: auth
                    ? "Claude authentication needs attention on the Mac."
                    : "Claude returned an error. Check its setup on the Mac.",
                },
              });
              throw rejected(
                auth ? "authentication required" : "Claude turn failed",
              );
            }
            break;
          } else if (
            message.type === "system" &&
            message.subtype === "session_writes_lost"
          )
            throw new Error("Claude did not persist session");
        }
        if (!result) throw new Error("Claude ended before result");
      } finally {
        release();
        q.close();
        this.active.delete(s.providerSessionId);
        cleanedUp();
      }
    } finally {
      this.starting.delete(s.providerSessionId);
    }
  }
  async cancel(s: Session) {
    if (this.starting.has(s.providerSessionId))
      throw new Error("Claude turn is still starting; retry cancellation");
    const active = this.active.get(s.providerSessionId);
    if (active) {
      await timeout(active.query.interrupt(), 10000);
      active.query.close();
      await timeout(active.done, 10000);
    }
  }
  async close() {
    for (const active of this.active.values()) active.query.close();
    this.active.clear();
  }
}
export function createProviders(paths: {
  codex?: string;
  claude?: string;
}): Provider[] {
  const providers: Provider[] = [];
  if (paths.codex)
    providers.push(
      new CodexProvider(new JsonRpcProcess(executable(paths.codex))),
    );
  if (paths.claude)
    providers.push(new ClaudeProvider(executable(paths.claude)));
  return providers;
}
