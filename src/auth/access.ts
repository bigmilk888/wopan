/**
 * Folder rules are stored by folder id. A cap proves the user could see an item when it was
 * issued, but not where that item sits now. This module:
 *  - re-checks the parent chain on use, so a folder moved under a restriction stops being readable
 *  - refuses copy/move that would leave a restricted subtree (the copy gets a new id and would
 *    otherwise drop the rule)
 *  - asks the control plane to bump the ACL version when a move enters a stricter rule, which
 *    invalidates caps still bound to the item's previous parent
 *
 * The parent index is filled in as directories are listed. Copy/move fails closed when a
 * restricted folder's path back to the root has never been observed.
 */
import { parseItemRef, verifyCap, verifyRefs, type ItemRef } from "./caps";
import type { AclEntry, UserRecord } from "../control/types";
import { bumpAclVersion, resolveChains, setFolderParents } from "../control/client";
import type { AuthedCtx } from "../context";
import type { Env } from "../env";
import { HttpError } from "../http";

export function canEnterFolder(user: UserRecord, rule: AclEntry | undefined): boolean {
  return !rule || user.role === "admin" || rule.allowed.includes(user.id);
}

interface Chain {
  chain: string[];
  complete: boolean;
}

interface Location {
  ids: string[];
  navigable: boolean;
}

function ruleMap(a: AuthedCtx): Map<string, AclEntry> {
  return new Map(a.acl.entries.map((e) => [e.folderId, e]));
}

function startOf(item: ItemRef): string {
  return item.type === 0 ? item.id : item.parentId;
}

async function loadChains(env: Env, ids: Iterable<string>): Promise<Map<string, Chain>> {
  const unique = [...new Set([...ids].filter((id) => id && id !== "0" && id !== "-"))];
  const map = new Map<string, Chain>();
  if (!unique.length) return map;
  for (const row of await resolveChains(env, unique)) map.set(row.id, { chain: row.chain, complete: row.complete });
  return map;
}

/** Chain from `startId` up toward the cloud root, cut off above the user's assigned root. */
function locationOf(startId: string, chains: Map<string, Chain>, user: UserRecord): Location {
  if (startId === "0" || startId === "-" || startId === "") return { ids: [], navigable: true };
  if (startId === user.rootId) return { ids: [startId], navigable: true };
  const found = chains.get(startId);
  if (!found) return { ids: [startId], navigable: false };
  let ids = found.chain.includes(startId) ? found.chain : [startId, ...found.chain];
  const cut = user.rootId !== "0" ? ids.indexOf(user.rootId) : -1;
  if (cut >= 0) return { ids: ids.slice(0, cut + 1), navigable: true };
  return { ids, navigable: found.complete };
}

function coversOf(ids: string[], user: UserRecord, rules: Map<string, AclEntry>, dropId?: string): string[] {
  return ids.filter((id) => id !== user.rootId && id !== dropId && rules.has(id));
}

function assertCanEnterChain(ids: string[], user: UserRecord, rules: Map<string, AclEntry>): void {
  for (const id of ids) {
    if (id === user.rootId) continue;
    const rule = rules.get(id);
    if (rule && !canEnterFolder(user, rule)) {
      throw new HttpError(403, "该内容已处于受限目录，请刷新列表", "bad_cap");
    }
  }
}

/** Rejects caps whose current parent chain crosses a restricted folder the user cannot enter. */
export async function authorizeItems(a: AuthedCtx, items: ItemRef[]): Promise<void> {
  const rules = ruleMap(a);
  const chains = await loadChains(a.env, items.map(startOf));
  for (const item of items) {
    assertCanEnterChain(locationOf(startOf(item), chains, a.user).ids, a.user, rules);
  }
}

export async function openCap(a: AuthedCtx, raw: unknown, expectType?: 0 | 1): Promise<ItemRef> {
  const item = await verifyCap(a.caps, parseItemRef(raw, expectType));
  await authorizeItems(a, [item]);
  return item;
}

export async function openCaps(a: AuthedCtx, raw: unknown, max?: number): Promise<ItemRef[]> {
  const items = await verifyRefs(a.caps, raw, max);
  await authorizeItems(a, items);
  return items;
}

export interface RelocationPlan {
  /** Move placed something under a restriction it was not already under; outstanding caps must die. */
  bump: boolean;
  movedDirs: { id: string; parentId: string }[];
}

function subset(source: string[], target: string[]): boolean {
  const have = new Set(target);
  return source.every((id) => have.has(id));
}

/**
 * Copying a directory duplicates every descendant under a new id, including restricted
 * folders whose rules would not follow. Deny unless we can prove no restricted folder
 * sits inside the directory.
 */
function copyDuplicatesRestricted(
  folderId: string,
  restrictedIds: string[],
  chains: Map<string, Chain>,
  user: UserRecord,
): boolean {
  for (const rid of restrictedIds) {
    if (rid === user.rootId) continue;
    const loc = locationOf(rid, chains, user);
    if (!loc.navigable) return true;
    if (loc.ids.includes(folderId)) return true;
  }
  return false;
}

/**
 * Refuses copy/move that would take restricted content somewhere the same rules do not cover.
 * A move that only enters additional restrictions is allowed and reported via `bump`.
 */
export async function assertRelocation(a: AuthedCtx, items: ItemRef[], target: ItemRef, op: "move" | "copy"): Promise<RelocationPlan> {
  const rules = ruleMap(a);
  const restrictedIds = a.acl.entries.map((e) => e.folderId);
  const starts: string[] = [];
  for (const item of items) starts.push(startOf(item));
  starts.push(target.id);
  if (op === "copy" && a.user.role !== "admin") starts.push(...restrictedIds);
  const chains = await loadChains(a.env, starts);

  const targetLoc = locationOf(target.id, chains, a.user);
  assertCanEnterChain(targetLoc.ids, a.user, rules);
  const targetCovers = coversOf(targetLoc.ids, a.user, rules);
  let bump = false;

  for (const item of items) {
    const loc = locationOf(startOf(item), chains, a.user);
    assertCanEnterChain(loc.ids, a.user, rules);
    // A moved folder keeps its id, so its own rule travels with it. A copy does not.
    const dropSelf = op === "move" && item.type === 0 ? item.id : undefined;
    const sourceCovers = coversOf(loc.ids, a.user, rules, dropSelf);
    if (!loc.navigable || !targetLoc.navigable) {
      throw new HttpError(403, "无法确认目录层级，请从根目录重新打开后再试", "acl_path_unknown");
    }
    if (!subset(sourceCovers, targetCovers)) {
      throw new HttpError(403, "受限内容不能复制或移动到限制范围之外", "restricted");
    }
    if (op === "copy" && item.type === 0 && copyDuplicatesRestricted(item.id, restrictedIds, chains, a.user)) {
      throw new HttpError(403, "受限内容不能复制或移动到限制范围之外", "restricted");
    }
    if (op === "move" && targetCovers.some((id) => !sourceCovers.includes(id))) bump = true;
  }

  return {
    bump,
    movedDirs: op === "move" ? items.filter((i) => i.type === 0).map((i) => ({ id: i.id, parentId: target.id })) : [],
  };
}

export async function commitRelocation(env: Env, plan: RelocationPlan): Promise<void> {
  if (plan.movedDirs.length) await setFolderParents(env, plan.movedDirs);
  if (plan.bump) await bumpAclVersion(env);
}
