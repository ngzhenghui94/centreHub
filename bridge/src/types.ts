export type ProviderName = "codex" | "claude";
export type Status =
  | "idle"
  | "working"
  | "waiting"
  | "finished"
  | "failed"
  | "cancelled"
  | "uncertain";
export interface Project {
  id: string;
  name: string;
  path: string;
  device: number;
  inode: number;
}
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
}
export interface Message {
  id: string;
  text: string;
  attachmentIds: string[];
  digest: string;
  status: "sending" | "delivered" | "failed" | "cancelled" | "uncertain";
  createdAt: number;
}
export interface Approval {
  id: string;
  generation: number;
  title: string;
  details: unknown;
  choices: string[];
  expiresAt: number;
  status: "pending" | "resolved" | "expired";
  questions?: unknown;
}
export interface HubEvent {
  id: number;
  type: string;
  at: number;
  [key: string]: unknown;
}
export interface Session {
  id: string;
  projectId: string;
  provider: ProviderName;
  providerSessionId: string;
  title: string;
  hidden: boolean;
  model?: string;
  status: Status;
  lastError?: { code: string; message: string };
  ownership: "managed";
  updatedAt: number;
  generation: number;
  messages: Message[];
  events: HubEvent[];
  cursor: number;
  approvals: Approval[];
  attachments: Attachment[];
  transcript: { role: string; text: string }[];
}
export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "tool" | "diff" | "notice"; details: unknown }
  | {
      type: "approval";
      title: string;
      details: unknown;
      choices: string[];
      questions?: unknown;
      respond: (choice: string, answers?: Record<string, string[]>) => void;
    };
export interface SavedSession {
  id: string;
  title: string;
  updatedAt: number;
}
export interface Provider {
  name: string;
  models(): Promise<{ id: string; name: string }[]>;
  history(cwd: string): Promise<SavedSession[]>;
  read(id: string, cwd: string): Promise<{ role: string; text: string }[]>;
  start(cwd: string, model?: string): Promise<string>;
  resume(id: string, cwd: string, model?: string): Promise<string>;
  run(
    session: Session,
    message: Message,
    emit: (event: ProviderEvent) => void,
    cwd?: string,
  ): Promise<void>;
  cancel(session: Session): Promise<void>;
  close(): Promise<void>;
}
export interface State {
  version: 1;
  projects: Project[];
  sessions: Session[];
  devices: {
    id: string;
    name: string;
    hash: string;
    createdAt: number;
    revoked: boolean;
  }[];
}

export class ProviderFailure extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
