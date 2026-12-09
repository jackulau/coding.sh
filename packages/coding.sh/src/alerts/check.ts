// One pass over every alert: read its measure, work out each group's state, and
// notify the target of each change of state. `coding.sh alert check` runs it (cron,
// Task Scheduler) and `coding.sh serve` runs it every minute. Nothing else does:
// not the hook, and not a read command. A change the target did not get is sent
// again by the next check, until a delivery gets through or the target is turned off.
import type { IndexStore } from "../core/types.ts";
import { type AlertPayload, deliver, type DeliverOptions } from "./notify.ts";
import { type Reading, readMeasure } from "./measure.ts";
import { type AlertDef, type AlertState, type GroupState, loadAlerts, MAX_FAILED_DELIVERIES, MAX_NOTIFIED_IDS, saveAlerts, shownDeliveryError, withAlertsLock } from "./store.ts";

/** Maximum violating session ids included in one alert payload. */
export const MAX_PAYLOAD_SESSIONS = 20;

/** A group's state for a value; null is no data, which --no-data maps. Direction "under" fires below the thresholds. */
export function classify(def: Pick<AlertDef, "over" | "warn" | "noData" | "direction">, value: number | null, previous: AlertState): AlertState {
  if (value === null) {
    if (def.noData === "ok") return "OK";
    if (def.noData === "alert") return "ALERT";
    if (def.noData === "keep") return previous;
    return "NO_DATA";
  }
  const past = def.direction === "under" ? (t: number) => value < t : (t: number) => value > t;
  if (past(def.over)) return "ALERT";
  if (def.warn !== undefined && past(def.warn)) return "WARNING";
  return "OK";
}

/** The threshold a state is about: --warn for WARNING, --over otherwise. */
export const thresholdOf = (def: Pick<AlertDef, "over" | "warn">, state: AlertState): number => (state === "WARNING" && def.warn !== undefined ? def.warn : def.over);

const RANK: Record<AlertState, number> = { ALERT: 3, WARNING: 2, OK: 1, NO_DATA: 0 };

export interface GroupResult {
  /** The agent (with --by agent). */
  agent?: string;
  state: AlertState;
  previous: AlertState;
  value: number | null;
  changed: boolean;
  /**
   * Set when an earlier check could not deliver a change and the target still has an older
   * state: this one. The notification this check sends names it as `previous`.
   */
  lastDelivered?: AlertState;
}

export interface AlertResult {
  name: string;
  measure: string;
  window: string;
  over: number;
  warn?: number;
  /** "under": the thresholds are lower bounds (--under). */
  direction?: "under";
  by?: "agent";
  /** The worst group's state; NO_DATA when no group has data. */
  state: AlertState;
  value: number | null;
  groups: GroupResult[];
  /** Notifications sent, failed, and skipped because the target is disabled. */
  notified: number;
  failed: number;
  skipped: number;
  disabled: boolean;
  /** The measure could not be read (bad --where, store error); states are unchanged. */
  error?: string;
  /** The last delivery error. */
  deliveryError?: string;
  truncated?: boolean;
}

export interface CheckOptions extends DeliverOptions {
  file: string;
  index: IndexStore;
  now?: number;
  /** How long to wait for another check or edit to finish (default 30 s). */
  lockWaitMs?: number;
}

export function payloadOf(
  def: AlertDef,
  g: Pick<GroupResult, "agent" | "state" | "previous" | "value"> & { sessions?: string[]; totalSessions?: number; newSessions?: number },
  at: number,
): AlertPayload {
  // Key order is the documented body order: ..., threshold, direction?, window, by?, at, sessions?, totalSessions?, newSessions?.
  const dir = def.direction === "under" ? { direction: "under" as const } : {};
  const head = { alert: def.name, state: g.state, previous: g.previous, value: g.value, threshold: thresholdOf(def, g.state), ...dir, window: def.window };
  const iso = new Date(at).toISOString();
  const payload: AlertPayload = g.agent !== undefined ? { ...head, by: { agent: g.agent }, at: iso } : { ...head, at: iso };
  if (g.sessions?.length) {
    payload.sessions = g.sessions;
    if (g.totalSessions !== undefined) payload.totalSessions = g.totalSessions;
    if (g.newSessions !== undefined) payload.newSessions = g.newSessions;
  }
  return payload;
}

const isAlerting = (state: AlertState): boolean => state === "ALERT" || state === "WARNING";

/** Newest violating ids first, then previously notified ids, deduplicated and capped at MAX_NOTIFIED_IDS. */
function mergeNotifiedIds(violatingIds: readonly string[], previous?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of violatingIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_NOTIFIED_IDS) return out;
  }
  if (previous) {
    for (const id of previous) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_NOTIFIED_IDS) return out;
    }
  }
  return out;
}

/** Records one delivery on the alert: a success resets the count, the 5th failure in a row disables the target. */
export function recordDelivery(def: AlertDef, d: { ok: boolean; error?: string }, now: number): void {
  if (d.ok) {
    def.delivery = { failures: 0, lastOkAt: now };
    return;
  }
  def.delivery.failures++;
  def.delivery.lastError = d.error;
  if (def.delivery.failures >= MAX_FAILED_DELIVERIES && def.delivery.disabledAt === undefined) def.delivery.disabledAt = now;
}

async function checkOne(def: AlertDef, o: CheckOptions, now: number): Promise<AlertResult> {
  const r: AlertResult = { name: def.name, measure: def.measure, window: def.window, over: def.over, state: "NO_DATA", value: null, groups: [], notified: 0, failed: 0, skipped: 0, disabled: def.delivery.disabledAt !== undefined };
  if (def.warn !== undefined) r.warn = def.warn;
  if (def.direction === "under") r.direction = "under";
  if (def.by) r.by = def.by;
  let reading: Reading;
  try {
    reading = await readMeasure(o.index, def, now);
    if (reading.truncated) r.truncated = true;
  } catch (e) {
    r.error = (e as Error).message;
    return r;
  }
  const { values } = reading;
  // Groups seen before and absent now have no data.
  const keys = [...new Set([...values.keys(), ...Object.keys(def.states)])].sort();
  const due: { group: GroupResult; saved: GroupState; from: AlertState; violatingIds: string[]; prevNotified?: string[] }[] = [];
  for (const key of keys) {
    const prev = def.states[key];
    const previous = prev?.state ?? "OK";
    const value = values.get(key) ?? null;
    const state = classify(def, value, previous);
    const changed = state !== previous;
    // The target has the previous state, or an older one when a delivery did not get through.
    // Back at that one, there is nothing to tell it.
    const from = prev?.lastDelivered ?? previous;
    const saved: GroupState = { state, value, since: changed || !prev ? now : prev.since, checkedAt: now };
    if ((state !== "OK" || state !== from) && prev?.notifiedIds?.length) saved.notifiedIds = prev.notifiedIds;
    def.states[key] = saved;
    const group: GroupResult = { state, previous, value, changed };
    if (def.by) group.agent = key;
    if (prev?.lastDelivered !== undefined && state !== from) group.lastDelivered = from;
    if (state !== from) {
      const violatingIds = isAlerting(state) ? (reading.groupSessionIds?.get(key) ?? (def.by ? [] : (reading.sessionIds ?? []))) : [];
      due.push({ group, saved, from, violatingIds, prevNotified: prev?.notifiedIds });
    }
    r.groups.push(group);
  }
  const worst = r.groups.reduce<GroupResult | undefined>((w, g) => (!w || RANK[g.state] > RANK[w.state] ? g : w), undefined);
  if (worst) {
    r.state = worst.state;
    r.value = worst.value;
  }
  for (const { group, saved, from, violatingIds, prevNotified } of due) {
    // Kept until a delivery gets through, so the next check sends this change again.
    saved.lastDelivered = from;
    if (def.delivery.disabledAt !== undefined) {
      r.skipped++;
      continue;
    }
    const opts: DeliverOptions = { ...o };
    if (def.secret) opts.secret = def.secret;
    const extra: { sessions?: string[]; totalSessions?: number; newSessions?: number } = {};
    if (violatingIds.length > 0) {
      const seen = new Set(prevNotified ?? []);
      let newCount = 0;
      for (const id of violatingIds) if (!seen.has(id)) newCount++;
      extra.sessions = violatingIds.slice(0, MAX_PAYLOAD_SESSIONS);
      if (violatingIds.length > MAX_PAYLOAD_SESSIONS) extra.totalSessions = violatingIds.length;
      extra.newSessions = newCount;
    }
    const d = await deliver(def.notify, payloadOf(def, { ...group, previous: from, ...extra }, now), opts);
    recordDelivery(def, d, now);
    if (d.ok) {
      r.notified++;
      delete saved.lastDelivered;
      if (saved.state === "OK") delete saved.notifiedIds;
      else if (violatingIds.length > 0) saved.notifiedIds = mergeNotifiedIds(violatingIds, prevNotified);
    } else r.failed++;
  }
  r.disabled = def.delivery.disabledAt !== undefined;
  if (def.delivery.lastError && def.delivery.failures) r.deliveryError = shownDeliveryError(def);
  return r;
}

/** Checks every alert in the file under its lock, notifies each change of state the target does not have, and saves the states. */
export async function runAlertChecks(o: CheckOptions): Promise<AlertResult[]> {
  return withAlertsLock(
    o.file,
    async () => {
      const doc = loadAlerts(o.file);
      if (!doc.alerts.length) return [];
      const now = o.now ?? Date.now();
      const results: AlertResult[] = [];
      for (const def of doc.alerts) results.push(await checkOne(def, o, now));
      await saveAlerts(o.file, doc);
      return results;
    },
    o.lockWaitMs,
  );
}
