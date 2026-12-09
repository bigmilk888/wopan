export const ROLES = ["admin", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export type Permission =
  | "read" // list, preview, download, pack download
  | "write" // upload, mkdir, rename, move, copy, delete
  | "share" // wopan share links, file-bed links, direct links
  | "admin"; // users, folder rules, wopan login, audit

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin: ["read", "write", "share", "admin"],
  editor: ["read", "write", "share"],
  viewer: ["read"],
};

export interface UserRecord {
  id: string;
  username: string;
  role: Role;
  rootId: string;
  rootName: string;
  tokenVer: number;
  disabled: boolean;
  /** Set after 5 consecutive bad passwords. Does not expire on its own. */
  frozen: boolean;
  /** Initial or reset password must be replaced before other APIs work. */
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

export interface NewUser {
  username: string;
  role: Role;
  rootId?: string;
  rootName?: string;
}

export interface UserPatch {
  role?: Role;
  disabled?: boolean;
  password?: string;
  rootId?: string;
  rootName?: string;
}

export interface AclEntry {
  folderId: string;
  name: string;
  /** User ids allowed in addition to admins. */
  allowed: string[];
}

export interface AclSnapshot {
  version: number;
  entries: AclEntry[];
}

export interface AuditEntry {
  uid: string | null;
  username: string | null;
  action: string;
  target?: string;
  ip?: string;
  ok: boolean;
  detail?: string;
}

export interface AuditRow extends Required<Omit<AuditEntry, "uid" | "username">> {
  id: number;
  ts: number;
  uid: string | null;
  username: string | null;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; error: string; code: string; retryAfter?: number };
