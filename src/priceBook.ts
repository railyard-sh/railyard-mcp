// An organisation's price book: what it pays for each part, in each currency it pays in.
//
// GET and PUT /api/orgs/{id}/price-book carry the whole list under one revision. A change here names
// only the entries it concerns, so it is applied to the list just read and saved on that revision:
// everything else stays as it is, and an entry goes only when the change says to remove it.

import { olderServerError, RailyardApiError, type PriceBookEntry, type RailyardClient, type Revisioned } from "./client.js";
import { isUnknownRoute } from "./deliverables.js";

/** What tells two entries apart. */
export type PriceBookKey = Pick<PriceBookEntry, "part" | "currency">;

export interface PriceBookChange {
  /** Entries to add, or to update where the part is already listed in that currency. */
  entries?: PriceBookEntry[];
  /** Entries to take out. */
  remove?: PriceBookKey[];
}

export interface PriceBookOutcome {
  added: PriceBookKey[];
  updated: PriceBookKey[];
  unchanged: PriceBookKey[];
  removed: PriceBookKey[];
  /** Asked to be removed, but not in the price book. */
  notFound: PriceBookKey[];
}

/** The server's identity for an entry: the part without outer spaces, ignoring case, and the currency. */
const keyOf = ({ part, currency }: PriceBookKey): string =>
  `${Array.from(part.trim(), (c) => c.toLowerCase()).join("")}\u0000${currency}`;

const named = ({ part, currency }: PriceBookKey): PriceBookKey => ({ part, currency });

/** Apply a change to a price book, without touching any entry it does not name. */
export function applyPriceBookChange(
  current: readonly PriceBookEntry[],
  { entries = [], remove = [] }: PriceBookChange,
): { entries: PriceBookEntry[]; outcome: PriceBookOutcome } {
  const asked = new Set<string>();
  for (const item of [...entries, ...remove]) {
    const key = keyOf(item);
    if (asked.has(key)) {
      throw new RailyardApiError(400, `Nothing was changed: "${item.part}" is named more than once in ${item.currency}.`);
    }
    asked.add(key);
  }
  const outcome: PriceBookOutcome = { added: [], updated: [], unchanged: [], removed: [], notFound: [] };
  const next = new Map(current.map((entry) => [keyOf(entry), entry]));
  for (const entry of entries) {
    const key = keyOf(entry);
    const before = next.get(key);
    if (!before) {
      next.set(key, { ...entry, part: entry.part.trim() });
      outcome.added.push(named(entry));
      continue;
    }
    // The listed spelling of the part stays, and so does a description the change does not give.
    const after = { ...before, unitCost: entry.unitCost, description: entry.description ?? before.description };
    const same = after.unitCost === before.unitCost && (after.description ?? "") === (before.description ?? "");
    next.set(key, same ? before : after);
    outcome[same ? "unchanged" : "updated"].push(named(before));
  }
  for (const item of remove) {
    const before = next.get(keyOf(item));
    next.delete(keyOf(item));
    if (before) outcome.removed.push(named(before));
    else outcome.notFound.push(named(item));
  }
  return { entries: [...next.values()], outcome };
}

const explain = (error: unknown): unknown =>
  isUnknownRoute(error) ? olderServerError("the organisation price book", "there is none to read or change") : error;

/** The organisation's price book and its revision. */
export async function readPriceBook(client: RailyardClient, org?: string): Promise<Revisioned<PriceBookEntry[]>> {
  try {
    return await client.getOrgPriceBookWithRevision(org);
  } catch (e) {
    throw explain(e);
  }
}

/**
 * Read the price book, apply the change and save it on the revision read. Someone else saving in
 * between makes that revision stale: the change is then applied once more, to the list as it is now.
 */
export async function updatePriceBook(
  client: RailyardClient,
  change: PriceBookChange,
  org?: string,
): Promise<PriceBookOutcome & { total: number; revision: string }> {
  for (let retried = false; ; retried = true) {
    const current = await readPriceBook(client, org);
    const { entries, outcome } = applyPriceBookChange(current.value, change);
    if (!outcome.added.length && !outcome.updated.length && !outcome.removed.length) {
      return { ...outcome, total: entries.length, revision: current.etag };
    }
    try {
      const saved = await client.setOrgPriceBook(entries, current.etag, org);
      return { ...outcome, total: entries.length, revision: saved.etag };
    } catch (e) {
      if (retried || !(e instanceof RailyardApiError) || e.status !== 412) throw explain(e);
    }
  }
}
