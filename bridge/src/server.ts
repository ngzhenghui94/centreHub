import { createServer, type IncomingMessage } from "node:http";
import {
  randomBytes,
  randomUUID,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import {
  mkdirSync,
  lstatSync,
  realpathSync,
  writeFileSync,
  openSync,
  closeSync,
  constants,
} from "node:fs";
import { homedir } from "node:os";
import { resolve, join, parse, basename, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Store } from "./store.ts";
import { boundedTranscript } from "./transcript.ts";
import { ProviderFailure } from "./types.ts";
import type {
  Provider,
  Project,
  Session,
  ProviderEvent,
  Approval,
  Message,
} from "./types.ts";
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function check(ok: unknown, status: number, message: string): asserts ok {
  if (!ok) throw new HttpError(status, message);
}
function str(value: unknown, max = 200): string {
  check(
    typeof value === "string" && value.length > 0 && value.length <= max,
    400,
    "Invalid string",
  );
  return value;
}
function id(value: unknown): string {
  const s = str(value, 128);
  check(/^[A-Za-z0-9_-]+$/.test(s), 400, "Invalid identifier");
  return s;
}
function hash(s: string) {
  return createHash("sha256").update(s).digest("hex");
}
function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function safeProject(path: string) {
  check(isAbsolute(path), 400, "Project path must be absolute");
  const normalized = resolve(path);
  check(
    normalized !== parse(normalized).root,
    400,
    "Choose a project directory",
  );
  let current = parse(normalized).root;
  for (const part of normalized.slice(current.length).split("/")) {
    current = join(current, part);
    check(
      !lstatSync(current).isSymbolicLink(),
      400,
      "Symlink project paths are not allowed",
    );
  }
  const info = lstatSync(normalized);
  check(info.isDirectory(), 400, "Project must be a directory");
  return { path: realpathSync(normalized), device: info.dev, inode: info.ino };
}
function verifyProject(p: Project) {
  try {
    const a = safeProject(p.path);
    check(
      a.device === p.device && a.inode === p.inode,
      409,
      "Project changed; enroll it again",
    );
  } catch {
    throw new HttpError(409, "Project changed; enroll it again");
  }
}
async function body(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 7 * 1024 * 1024, 413, "Request too large");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    check(
      data && typeof data === "object" && !Array.isArray(data),
      400,
      "Expected JSON object",
    );
    return data;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Invalid JSON");
  }
}
function visible(s: Session) {
  return {
    ...s,
    events: undefined,
    messages: s.messages.map(({ digest, ...m }) => m),
    attachments: s.attachments.map(({ path, ...a }) => a),
  };
}
function summary(s: Session) {
  const { messages, events, approvals, attachments, transcript, ...rest } = s;
  return rest;
}
export interface BridgeOptions {
  stateDir: string;
  providers: Provider[];
  publicOrigin?: string;
  now?: () => number;
  eventLimit?: number;
}
export async function createBridge(options: BridgeOptions) {
  const origin = options.publicOrigin
    ? new URL(options.publicOrigin)
    : undefined;
  if (
    origin &&
    (origin.protocol !== "https:" ||
      origin.pathname !== "/" ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash)
  ) {
    throw new Error("public-origin must be an HTTPS origin");
  }
  const store = new Store(options.stateDir),
    state = store.state,
    now = options.now ?? Date.now,
    providers = new Map(options.providers.map((p) => [p.name, p]));
  const approvals = new Map<
    string,
    {
      respond: (choice: string, answers?: Record<string, string[]>) => void;
      sessionId: string;
    }
  >();
  const creationLocks = new Set<string>();
  const sessionLocks = new Set<string>();
  let closing = false,
    shutdownRequested = false;
  let pairing: { code: string; expiresAt: number } | undefined;
  const requests = new Map<
    string,
    {
      id: string;
      name: string;
      secretHash: string;
      expiresAt: number;
      status: "pending" | "confirmed" | "consumed";
    }
  >();
  const rate = new Map<string, { count: number; until: number }>();
  function limited(key: string, max = 30) {
    let r = rate.get(key);
    if (!r || r.until < now()) {
      r = { count: 0, until: now() + 60000 };
      rate.set(key, r);
    }
    check(++r.count <= max, 429, "Too many requests; try later");
  }
  function emit(s: Session, event: Record<string, unknown>) {
    s.transcript = boundedTranscript(s.transcript);
    s.updatedAt = now();
    s.events.push({ ...event, id: ++s.cursor, at: now() } as any);
    s.events = s.events.slice(-(options.eventLimit ?? 256));
    store.save();
  }
  function expire() {
    for (const s of state.sessions)
      for (const a of s.approvals)
        if (a.status === "pending" && a.expiresAt <= now()) {
          a.status = "expired";
          const cb = approvals.get(a.id);
          approvals.delete(a.id);
          store.save();
          cb?.respond("decline");
          emit(s, { type: "approval-resolved", approvalId: a.id });
        }
    for (const [key, r] of requests)
      if (r.expiresAt < now() - 60000) requests.delete(key);
    for (const [key, r] of rate) if (r.until < now()) rate.delete(key);
  }
  const timer = setInterval(expire, 1000);
  timer.unref();
  function provider(name: unknown) {
    const p = providers.get(str(name, 20));
    check(p, 400, "Unknown provider");
    return p;
  }
  function project(projectId: unknown) {
    const p = state.projects.find((p) => p.id === id(projectId));
    check(p, 404, "Project not found");
    verifyProject(p);
    return p;
  }
  function session(sessionId: string) {
    const s = state.sessions.find((s) => s.id === id(sessionId));
    check(s, 404, "Session not found");
    return s;
  }
  function phoneBoundary(req: IncomingMessage) {
    check(
      req.headers["tailscale-funnel-request"] === undefined,
      403,
      "Public Funnel access is not allowed",
    );
    check(
      origin &&
        req.headers.host === origin.host &&
        req.headers["x-forwarded-proto"] === "https",
      403,
      "Use the configured private HTTPS endpoint",
    );
  }
  function authenticate(req: IncomingMessage) {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    check(token, 401, "Authentication required");
    // Admin credentials stay local even when the HTTPS proxy shares loopback.
    if (equal(token, store.adminToken)) {
      check(
        !req.headers["x-forwarded-proto"] &&
          /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? ""),
        403,
        "Admin credential is local only",
      );
      return { admin: true, deviceId: undefined };
    }
    const device = state.devices.find(
      (d) => !d.revoked && equal(d.hash, hash(token)),
    );
    check(device, 401, "Invalid or revoked credential");
    phoneBoundary(req);
    return { admin: false, deviceId: device.id };
  }
  function handleEvent(s: Session, generation: number, event: ProviderEvent) {
    if (
      closing ||
      s.generation !== generation ||
      !["working", "waiting"].includes(s.status)
    )
      return;
    if (event.type === "approval") {
      check(
        s.approvals.filter((a) => a.status === "pending").length < 32,
        502,
        "Too many pending approvals",
      );
      const a: Approval = {
        id: randomUUID(),
        generation,
        title: event.title.slice(0, 500),
        details: event.details,
        choices: event.choices,
        questions: event.questions,
        expiresAt: now() + 300000,
        status: "pending",
      };
      s.approvals.push(a);
      s.approvals = s.approvals.slice(-64);
      approvals.set(a.id, { respond: event.respond, sessionId: s.id });
      s.status = "waiting";
      emit(s, { type: "approval", approval: a });
    } else if (event.type === "text") {
      const text = event.text.slice(0, 32768);
      let last = s.transcript.at(-1);
      if (!last || last.role !== "assistant") {
        last = { role: "assistant", text: "" };
        s.transcript.push(last);
      }
      last.text = (last.text + text).slice(-262144);
      emit(s, { type: "text", text });
    } else {
      const raw = JSON.stringify(event.details);
      emit(s, {
        type: event.type,
        details:
          raw.length <= 65536
            ? event.details
            : { message: "Provider event exceeds display limit" },
      });
    }
  }
  function invalidate(s: Session) {
    for (const a of s.approvals)
      if (a.status === "pending") {
        a.status = "expired";
        const cb = approvals.get(a.id);
        approvals.delete(a.id);
        cb?.respond("decline");
      }
  }
  function launch(s: Session, m: Message) {
    const generation = s.generation;
    queueMicrotask(async () => {
      try {
        await providers
          .get(s.provider)!
          .run(
            s,
            m,
            (e) => handleEvent(s, generation, e),
            project(s.projectId).path,
          );
        if (!closing && s.generation === generation) {
          m.status = "delivered";
          s.status = "finished";
          invalidate(s);
          emit(s, { type: "state", status: s.status });
        }
      } catch (error) {
        if (!closing && s.generation === generation) {
          m.status = error instanceof ProviderFailure ? "failed" : "uncertain";
          s.status = m.status;
          s.lastError =
            error instanceof ProviderFailure
              ? { code: error.code, message: error.message }
              : {
                  code: "delivery-uncertain",
                  message:
                    "Delivery is uncertain. Reconcile saved history before sending again.",
                };
          invalidate(s);
          emit(s, { type: "state", status: s.status });
        }
      }
    });
  }
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    function reply(value: unknown, status = 200) {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    }
    try {
      check(!closing, 503, "Coordinator shutting down");
      check(
        req.socket.remoteAddress === "127.0.0.1" ||
          req.socket.remoteAddress === "::1",
        403,
        "Loopback only",
      );
      check(!req.headers.origin, 403, "Browser origins are not supported");
      const url = new URL(req.url ?? "/", "http://localhost"),
        path = url.pathname,
        method = req.method;
      const b = ["POST", "PATCH"].includes(method ?? "") ? await body(req) : {};
      check(!closing && !shutdownRequested, 503, "Coordinator shutting down");
      expire();
      if (method === "POST" && path === "/v1/pairing/request") {
        phoneBoundary(req);
        limited("pair", 10);
        check(pairing, 409, "Start pairing on the Mac");
        check(pairing.expiresAt > now(), 410, "Pairing code expired");
        check(
          equal(str(b.code, 64), pairing.code),
          401,
          "Invalid pairing code",
        );
        check(requests.size < 16, 429, "Too many pairing requests");
        const requestToken = randomBytes(32).toString("base64url"),
          entry = {
            id: randomUUID(),
            name: str(b.name, 80),
            secretHash: hash(requestToken),
            expiresAt: pairing.expiresAt,
            status: "pending" as const,
          };
        requests.set(entry.id, entry);
        return reply(
          { id: entry.id, requestToken, expiresAt: entry.expiresAt },
          201,
        );
      }
      const claim = path.match(/^\/v1\/pairing\/([^/]+)\/claim$/);
      if (method === "POST" && claim) {
        phoneBoundary(req);
        limited("claim", 120);
        const entry = requests.get(id(claim[1]));
        check(entry, 404, "Pairing request not found");
        check(
          equal(entry.secretHash, hash(str(b.requestToken, 128))),
          401,
          "Invalid request secret",
        );
        check(
          entry.expiresAt > now() && entry.status !== "consumed",
          410,
          "Pairing expired or consumed",
        );
        check(
          entry.status === "confirmed",
          409,
          "Waiting for Mac confirmation",
        );
        check(state.devices.length < 100, 409, "Device limit reached");
        const token = randomBytes(32).toString("base64url"),
          deviceId = randomUUID();
        state.devices.push({
          id: deviceId,
          name: entry.name,
          hash: hash(token),
          createdAt: now(),
          revoked: false,
        });
        store.save();
        entry.status = "consumed";
        return reply({ deviceId, token });
      }
      const auth = authenticate(req);
      const admin = () => check(auth.admin, 403, "Mac administrator required");
      if (method === "POST" && path === "/v1/shutdown") {
        admin();
        check(
          creationLocks.size === 0 &&
            sessionLocks.size === 0 &&
            !state.sessions.some((s) =>
              ["working", "waiting", "uncertain"].includes(s.status),
            ),
          409,
          "Work is active or uncertain; cancel or reconcile it first",
        );
        shutdownRequested = true;
        reply({ ok: true });
        setImmediate(() => {
          void closeBridge();
        });
        return;
      }
      if (method === "GET" && path === "/v1/status") {
        const available = await Promise.all(
          options.providers.map(async (p) => {
            try {
              return {
                id: p.name,
                available: true,
                liveAttachment: false,
                models: await p.models(),
              };
            } catch {
              return {
                id: p.name,
                available: false,
                liveAttachment: false,
                models: [],
                error:
                  "Provider unavailable; check installed CLI and Mac authentication",
              };
            }
          }),
        );
        return reply({
          version: 1,
          providers: available,
          publicOrigin: origin?.origin ?? null,
        });
      }
      if (method === "POST" && path === "/v1/pairing/start") {
        admin();
        limited("start", 10);
        pairing = {
          code: randomBytes(6).toString("hex").toUpperCase(),
          expiresAt: now() + 300000,
        };
        requests.clear();
        return reply(pairing);
      }
      if (method === "GET" && path === "/v1/pairing") {
        admin();
        return reply({
          requests: [...requests.values()]
            .filter((r) => r.status !== "consumed")
            .map(({ secretHash, ...r }) => r),
        });
      }
      const confirm = path.match(/^\/v1\/pairing\/([^/]+)\/confirm$/);
      if (method === "POST" && confirm) {
        admin();
        const r = requests.get(id(confirm[1]));
        check(r, 404, "Request not found");
        check(
          r.expiresAt > now() && r.status === "pending",
          410,
          "Request expired or already confirmed",
        );
        r.status = "confirmed";
        return reply({ ok: true });
      }
      if (method === "GET" && path === "/v1/devices") {
        admin();
        return reply({ devices: state.devices.map(({ hash, ...d }) => d) });
      }
      const revoke = path.match(/^\/v1\/devices\/([^/]+)\/revoke$/);
      if (method === "POST" && revoke) {
        const deviceId = id(revoke[1]);
        check(
          auth.admin || auth.deviceId === deviceId,
          403,
          "Cannot revoke another device",
        );
        const d = state.devices.find((d) => d.id === deviceId);
        check(d, 404, "Device not found");
        d.revoked = true;
        store.save();
        return reply({ ok: true });
      }
      if (method === "GET" && path === "/v1/projects")
        return reply({
          projects: state.projects.map((p) =>
            auth.admin
              ? { id: p.id, name: p.name, path: p.path }
              : { id: p.id, name: p.name },
          ),
        });
      if (method === "POST" && path === "/v1/projects") {
        admin();
        check(state.projects.length < 100, 409, "Project limit reached");
        let actual;
        try {
          actual = safeProject(str(b.path, 4096));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, "Project directory unavailable");
        }
        const p = { id: randomUUID(), name: str(b.name, 120), ...actual };
        check(
          !state.projects.some((p) => p.path === actual.path),
          409,
          "Project already enrolled",
        );
        state.projects.push(p);
        store.save();
        return reply({ id: p.id, name: p.name, path: p.path }, 201);
      }
      if (method === "GET" && path.startsWith("/v1/history")) {
        const p = project(url.searchParams.get("projectId")),
          pr = provider(url.searchParams.get("provider"));
        const list = await pr.history(p.path);
        const savedId = path.slice("/v1/history/".length);
        if (path === "/v1/history")
          return reply({
            sessions: list.map((s) => ({
              ...s,
              ownership: "handoff-required",
            })),
            liveAttachment: false,
          });
        check(
          list.some((s) => s.id === savedId),
          404,
          "Saved session not in enrolled project",
        );
        return reply({
          transcript: await pr.read(id(savedId), p.path),
          ownership: "handoff-required",
        });
      }
      if (method === "GET" && path === "/v1/sessions") {
        const q = (url.searchParams.get("q") ?? "").slice(0, 200).toLowerCase();
        return reply({
          sessions: state.sessions
            .filter(
              (s) =>
                (!s.hidden || url.searchParams.get("hidden") === "true") &&
                s.title.toLowerCase().includes(q),
            )
            .map(summary),
        });
      }
      if (method === "POST" && path === "/v1/sessions") {
        const p = project(b.projectId),
          pr = provider(b.provider),
          model = b.model === undefined ? undefined : str(b.model, 120);
        check(state.sessions.length < 200, 409, "Session limit reached");
        const existingId =
            b.existingId === undefined ? undefined : id(b.existingId),
          key = existingId ? `${pr.name}:${existingId}` : randomUUID();
        check(
          !creationLocks.has(key) &&
            !state.sessions.some(
              (s) =>
                s.provider === pr.name && s.providerSessionId === existingId,
            ),
          409,
          "Session already managed",
        );
        creationLocks.add(key);
        try {
          if (existingId) {
            check(
              b.handoffConfirmed === true,
              409,
              "Confirm original session is stopped before handoff",
            );
            const list = await pr.history(p.path);
            check(
              list.some((s) => s.id === existingId),
              404,
              "Saved session not in enrolled project",
            );
          }
          const providerSessionId = existingId
            ? await pr.resume(existingId, p.path, model)
            : await pr.start(p.path, model);
          check(
            !existingId || providerSessionId === existingId,
            502,
            "Provider changed session identity",
          );
          const s: Session = {
            id: randomUUID(),
            projectId: p.id,
            provider: pr.name as any,
            providerSessionId,
            title:
              b.title === undefined ? "New conversation" : str(b.title, 200),
            hidden: false,
            model,
            status: "idle",
            ownership: "managed",
            updatedAt: now(),
            generation: 0,
            messages: [],
            events: [],
            cursor: 0,
            approvals: [],
            attachments: [],
            transcript: existingId ? await pr.read(existingId, p.path) : [],
          };
          state.sessions.push(s);
          store.save();
          return reply(visible(s), 201);
        } finally {
          creationLocks.delete(key);
        }
      }
      const match = path.match(/^\/v1\/sessions\/([^/]+)(.*)$/);
      check(match, 404, "Endpoint not found");
      const s = session(match[1]),
        suffix = match[2];
      if (method === "POST" || method === "PATCH")
        check(
          !sessionLocks.has(s.id),
          409,
          "Session operation already in progress",
        );
      if (method === "GET" && suffix === "") return reply(visible(s));
      if (method === "PATCH" && suffix === "") {
        if (b.title !== undefined) s.title = str(b.title, 200);
        if (b.hidden !== undefined) {
          check(typeof b.hidden === "boolean", 400, "Invalid hidden flag");
          s.hidden = b.hidden;
        }
        s.updatedAt = now();
        store.save();
        return reply(visible(s));
      }
      if (method === "GET" && suffix === "/events") {
        const after = Number(url.searchParams.get("after") ?? 0);
        check(
          Number.isSafeInteger(after) && after >= 0 && after <= s.cursor,
          400,
          "Invalid event cursor",
        );
        const reset = after < (s.events[0]?.id ?? 1) - 1;
        return reply({
          events: s.events.filter((e) => e.id > after),
          cursor: s.cursor,
          reset,
          ...(reset ? { snapshot: visible(s) } : {}),
        });
      }
      if (method === "POST" && suffix === "/reconcile") {
        check(
          s.status === "uncertain" && b.handoffConfirmed === true,
          409,
          "Confirm stopped session before reconciliation",
        );
        const p = project(s.projectId),
          pr = provider(s.provider);
        const generation = s.generation;
        sessionLocks.add(s.id);
        try {
          const transcript = await pr.read(s.providerSessionId, p.path);
          check(
            (await pr.resume(s.providerSessionId, p.path, s.model)) ===
              s.providerSessionId,
            502,
            "Provider changed session identity",
          );
          check(
            !closing && s.generation === generation,
            409,
            "Session changed during reconciliation",
          );
          s.transcript = transcript;
          for (const m of s.messages)
            if (m.status === "uncertain") m.status = "failed";
          s.status = "idle";
          s.generation++;
          emit(s, { type: "state", status: s.status });
          return reply(visible(s));
        } finally {
          sessionLocks.delete(s.id);
        }
      }
      if (method === "POST" && suffix === "/messages") {
        project(s.projectId);
        const messageId = id(b.id),
          text =
            b.text === undefined || b.text === "" ? "" : str(b.text, 65536),
          attachmentIds = b.attachmentIds ?? [];
        check(
          Array.isArray(attachmentIds) &&
            attachmentIds.length <= 4 &&
            attachmentIds.every(
              (a: unknown) =>
                typeof a === "string" && s.attachments.some((x) => x.id === a),
            ),
          400,
          "Invalid attachments",
        );
        check(text.trim() || attachmentIds.length, 400, "Message is empty");
        const digest = hash(JSON.stringify({ text, attachmentIds })),
          existing = s.messages.find((m) => m.id === messageId);
        if (existing) {
          check(
            existing.digest === digest,
            409,
            "Message ID has different content",
          );
          return reply({
            message: visible(s).messages.find((m) => m.id === messageId),
          });
        }
        check(
          !["working", "waiting", "uncertain"].includes(s.status),
          409,
          s.status === "uncertain"
            ? "Reconcile uncertain delivery before sending"
            : "Session busy; message was not queued",
        );
        check(
          s.messages.length < 500,
          409,
          "Conversation message limit reached",
        );
        const m: Message = {
          id: messageId,
          text,
          attachmentIds,
          digest,
          status: "sending",
          createdAt: now(),
        };
        s.messages.push(m);
        s.generation++;
        s.status = "working";
        s.transcript.push({ role: "user", text });
        s.transcript = s.transcript.slice(-100);
        emit(s, { type: "message", message: visible(s).messages.at(-1) });
        launch(s, m);
        return reply({ message: visible(s).messages.at(-1) }, 202);
      }
      if (method === "POST" && suffix === "/cancel") {
        if (["working", "waiting"].includes(s.status)) {
          const generation = s.generation;
          sessionLocks.add(s.id);
          try {
            await provider(s.provider).cancel(s);
            check(
              !closing && s.generation === generation,
              409,
              "Session changed during cancellation",
            );
            s.generation++;
            s.status = "cancelled";
            for (const m of s.messages)
              if (m.status === "sending") m.status = "cancelled";
            invalidate(s);
            emit(s, { type: "state", status: s.status });
          } finally {
            sessionLocks.delete(s.id);
          }
        }
        return reply({ ok: true });
      }
      const decision = suffix.match(/^\/approvals\/([^/]+)$/);
      if (method === "POST" && decision) {
        const a = s.approvals.find((a) => a.id === id(decision[1]));
        check(a, 404, "Approval not found");
        check(
          a.expiresAt > now() && a.status !== "expired",
          410,
          "Approval expired",
        );
        check(
          a.status === "pending" &&
            a.generation === b.generation &&
            a.generation === s.generation,
          409,
          "Approval is stale or resolved",
        );
        check(a.choices.includes(b.choice), 400, "Invalid approval choice");
        if (b.answers !== undefined) {
          check(
            b.choice === "answer" &&
              b.answers &&
              typeof b.answers === "object" &&
              !Array.isArray(b.answers) &&
              JSON.stringify(b.answers).length < 16384 &&
              Object.values(b.answers).every(
                (v) =>
                  Array.isArray(v) &&
                  v.length <= 20 &&
                  v.every((x) => typeof x === "string" && x.length <= 2000),
              ),
            400,
            "Invalid answers",
          );
        }
        const callback = approvals.get(a.id);
        check(callback, 409, "Approval no longer active");
        a.status = "resolved";
        approvals.delete(a.id);
        s.status = s.approvals.some((a) => a.status === "pending")
          ? "waiting"
          : "working";
        emit(s, { type: "approval-resolved", approvalId: a.id });
        callback.respond(b.choice, b.answers);
        return reply({ ok: true });
      }
      if (method === "POST" && suffix === "/attachments") {
        const name = str(b.name, 100),
          mime = str(b.mime, 100),
          base64 = str(b.base64, 7 * 1024 * 1024);
        check(
          basename(name) === name &&
            /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name) &&
            !name.includes(".."),
          400,
          "Unsafe attachment filename",
        );
        check(
          [
            "image/png",
            "image/jpeg",
            "image/webp",
            "text/plain",
            "text/markdown",
            "application/pdf",
          ].includes(mime),
          400,
          "Unsupported MIME type",
        );
        check(
          base64.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(base64),
          400,
          "Invalid base64",
        );
        const data = Buffer.from(base64, "base64");
        check(data.toString("base64") === base64, 400, "Noncanonical base64");
        check(
          data.length <= 5 * 1024 * 1024 &&
            s.attachments.reduce((n, a) => n + a.size, 0) + data.length <=
              20 * 1024 * 1024 &&
            s.attachments.length < 32,
          413,
          "Attachment limit reached",
        );
        const signature =
          mime === "image/png"
            ? data
                .subarray(0, 8)
                .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
            : mime === "image/jpeg"
              ? data[0] === 255 && data[1] === 216 && data[2] === 255
              : mime === "image/webp"
                ? data.toString("ascii", 0, 4) === "RIFF" &&
                  data.toString("ascii", 8, 12) === "WEBP"
                : mime === "application/pdf"
                  ? data.toString("ascii", 0, 5) === "%PDF-"
                  : true;
        check(signature, 400, "File content does not match MIME");
        if (mime.startsWith("text/")) {
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(data);
          } catch {
            throw new HttpError(400, "Invalid UTF-8 text");
          }
        }
        const attachmentId = randomUUID(),
          dir = join(store.dir, "attachments");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        check(
          !lstatSync(dir).isSymbolicLink(),
          409,
          "Unsafe staging directory",
        );
        const path = join(dir, attachmentId + "-" + name);
        const fd = openSync(
          path,
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_WRONLY |
            constants.O_NOFOLLOW,
          0o600,
        );
        try {
          writeFileSync(fd, data);
        } finally {
          closeSync(fd);
        }
        const a = { id: attachmentId, name, mime, size: data.length, path };
        s.attachments.push(a);
        store.save();
        const { path: _, ...publicAttachment } = a;
        return reply(publicAttachment, 201);
      }
      throw new HttpError(404, "Endpoint not found");
    } catch (error) {
      if (error instanceof HttpError)
        reply({ error: error.message }, error.status);
      else if (error instanceof ProviderFailure)
        reply({ error: error.message, code: error.code }, 502);
      else
        reply(
          { error: "Provider or storage unavailable; inspect Mac setup" },
          502,
        );
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 64;
  async function closeBridge() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    for (const s of state.sessions)
      if (["working", "waiting"].includes(s.status)) {
        s.generation++;
        s.status = "uncertain";
        for (const m of s.messages)
          if (m.status === "sending") m.status = "uncertain";
        invalidate(s);
        emit(s, { type: "state", status: s.status });
      }
    store.save();
    await Promise.allSettled(options.providers.map((p) => p.close()));
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
    store.close();
  }
  return {
    get port() {
      const a = server.address();
      return a && typeof a !== "string" ? a.port : 0;
    },
    async listen(port = 19783) {
      await new Promise<void>((ok, fail) => {
        server.once("error", fail);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", fail);
          ok();
        });
      });
    },
    close: closeBridge,
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2),
    allowed = [
      "--state-dir",
      "--codex",
      "--claude",
      "--public-origin",
      "--port",
    ];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!allowed.includes(args[i]) || !args[i + 1])
      throw new Error("Invalid bridge arguments");
    flags.set(args[i], args[i + 1]);
  }
  const { createProviders } = await import("./providers.ts");
  const stateDir =
    flags.get("--state-dir") ??
    join(homedir(), "Library", "Application Support", "CentreHub", "bridge");
  const port = Number(flags.get("--port") ?? 19783);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid port");
  const bridge = await createBridge({
    stateDir,
    providers: createProviders({
      codex: flags.get("--codex"),
      claude: flags.get("--claude"),
    }),
    publicOrigin: flags.get("--public-origin"),
  });
  await bridge.listen(port);
  console.log(`CentreHub bridge listening on loopback port ${port}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      void bridge.close().then(() => process.exit(0));
    });
}
