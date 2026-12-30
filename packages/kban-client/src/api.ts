import type { ActivityEntry } from "@kban/shared/activity";
import { KEY_HEADER, type KeyInfo, type PublicAccess } from "@kban/shared/keys";
import type { Op } from "@kban/shared/types";
import type { ExportedProject } from "@kban/shared/validate";

export interface ProjectRef {
  /** The server, e.g. "https://kban.dev". */
  origin: string;
  id: string;
  key?: string;
}

export interface OpsResult {
  ok: true;
  url: string;
  results: { type: string; id?: string; number?: number; changed: boolean }[];
}

export interface ApiOptions {
  userAgent?: string;
  /** "user" marks changes as made by a person in the activity feed; agents leave it unset. */
  actor?: "user";
}

/** A request the server turned down. `code` is the API's error code, such as "key_required". */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** The server couldn't be reached at all. */
export class NetworkError extends Error {}

/** The project HTTP API described in /llms.txt. */
export class ProjectApi {
  constructor(
    readonly ref: ProjectRef,
    private readonly options: ApiOptions = {},
  ) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.ref.origin}/api/p/${this.ref.id}${path}`, {
        ...init,
        headers: {
          ...(this.options.userAgent ? { "User-Agent": this.options.userAgent } : {}),
          ...(this.options.actor ? { "X-Kban-Actor": this.options.actor } : {}),
          ...(this.ref.key ? { [KEY_HEADER]: this.ref.key } : {}),
          ...init?.headers,
        },
      });
    } catch (err) {
      throw new NetworkError(`Couldn't reach ${this.ref.origin}: ${err instanceof Error ? err.message : err}`);
    }
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    if (!res.ok) {
      const { code, error } = (body ?? {}) as { code?: string; error?: string };
      throw new ApiError(error ?? `HTTP ${res.status}`, res.status, code);
    }
    return body as T;
  }

  board = () => this.request<ExportedProject>("");

  activity = (limit: number) => this.request<{ entries: ActivityEntry[]; more: boolean }>(`/activity?limit=${limit}`);

  keys = () => this.request<{ keys: KeyInfo[] }>("/keys").then((b) => b.keys);

  addKey = () => this.request<Omit<KeyInfo, "current"> & { key: string }>("/keys", { method: "POST" });

  access = () => this.request<{ protected: boolean; publicAccess: PublicAccess }>("/access");

  setAccess = (publicAccess: PublicAccess) =>
    this.request<{ publicAccess: PublicAccess }>("/access", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicAccess }),
    });

  revokeKey = (id: string) => this.request<{ ok: true }>(`/keys/${id}`, { method: "DELETE" });

  /** Applies ops in order. Ops may leave out ids, which the server fills in. */
  ops = (ops: (Op | Record<string, unknown>)[], agentName?: string) =>
    this.request<OpsResult>("/ops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ops, agentName }),
    });
}
