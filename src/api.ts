import type { Env, ReviewRow, User } from "./types";
import { autoPost, mode, nowIso } from "./types";
import { canAct, canSee, wasRecipient } from "./auth";
import { ROOFTOPS, DEFAULT_ROOFTOP } from "./rooftops";
import { GBPClient, GBPError } from "./gbp";
import { cleanReply } from "./drafter";
import { draftAndRoute, HAND_REMOVED, isHandRemoved, logEvent, markRemoved, postReply, recordEdit, rememberOriginal, runAgent } from "./agent";
import { clearSamples, loadSamples } from "./samples";
import { backupConfigured, lastBackup, runBackup } from "./backup";
import { getLessons, lessonFromNote, saveLessons } from "./feedback";
import { CarsError, EXTERNAL_STORES, externalConfigured, findDealers, getIds, isApiSource, portalLink, postingOn, saveIds, testConnection, type StoreIds } from "./cars";
import { availableReplies, editStats, learnGuidelines, MIN_REPLIES, suggestFromEdits } from "./learn";
import { clearGuidelinesCache, currentGuidelines } from "./guidelines";
import { CONCERN_LABEL, FIELDS_FOR, OUTCOMES, TEAMS_FOR, buildEmail, lastEscalation, getTeams, parseEscalation, resolveEscalation, saveTeams, sendEscalation, type Team } from "./escalate";
import { Budget } from "./budget";
import { canTag, etDayStart, monthRange, norm, parseRosterLines, rematch, scanReviews, type Staff } from "./staff";
import { draftReply } from "./drafter";
import { matchRooftop, replyRooftop, rooftopFor } from "./rooftops";
import { allowedDomains, canSendAs, decryptText, encryptText, checkAddresses, mailConfigured, MailError, sendAs } from "./mail";
import { defaultRecipients, reportCsvs, reportEmail, storeReport, type ReportRole } from "./staffreport";
import { statsEmail } from "./statsreport";

const ANSWERED_SQL = "('auto_posted','approved_posted','replied_external','external_done')";
const OPEN_SQL = "('new','pending','ready','approved','error','old_unanswered','external')";
// For response rate: a review counts as answered if a reply of ours is showing on the site, even when the
// reviewer has since updated it and it's back in the Inbox for a fresh reply.
const HAS_REPLY = `(status IN ${ANSWERED_SQL} OR (status IN ${OPEN_SQL} AND reply_text IS NOT NULL))`;
const NO_REPLY = `(status IN ${OPEN_SQL} AND reply_text IS NULL)`;

/** "Still unanswered" on Statistics: Google reviews posted in the range with no reply, plus every open
 *  escalation with no reply on any site, whenever it was posted. Each review counts once. */
function needsReplySql(from: string | null, to: string | null, hasSrc: boolean, hasEsc: boolean): { sql: string; args: unknown[]; google: string } {
  const g: string[] = [hasSrc ? "source IS NULL" : "1"]; const args: unknown[] = [];
  if (from) { g.push("create_time >= ?"); args.push(from); }
  if (to) { g.push("create_time < ?"); args.push(to); }
  const google = `(${g.join(" AND ")})`;
  const sql = `(status != 'removed' AND ${NO_REPLY} AND (${google}${hasEsc ? " OR escalation_open > 0" : ""}))`;
  return { sql, args, google };
}

export const OUTSIDE_SOURCES = ["DealerRater", "Yelp", "Facebook", "Cars.com", "CarGurus", "BBB", "Edmunds", "Autotrader"];

let sourceColReady = false;
/** True once migration 0008 has added the source column (reviews from other sites). */
async function hasSourceCol(env: Env): Promise<boolean> {
  if (sourceColReady) return true;
  try { await env.DB.prepare("SELECT source FROM reviews LIMIT 1").first(); sourceColReady = true; } catch { /* not yet */ }
  return sourceColReady;
}

/** Calendar-day range in Eastern time, end date included. */
function dayRange(startDay: string, endDay: string): { start: string | null; end: string | null } {
  const start = etDayStart(startDay || "");
  let end: string | null = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(endDay || "")) {
    end = etDayStart(new Date(Date.parse(endDay + "T12:00:00Z") + 86400_000).toISOString().slice(0, 10));
  }
  return { start, end };
}
/** The Inbox: every review without a reply (dismissed excluded), except that reviews too old
 *  for an automatic draft only show if they're from the current calendar year (Eastern).
 *  Open escalations always show. */
async function inboxWhere(env: Env): Promise<{ sql: string; args: unknown[] }> {
  const year = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 4);
  const yearStart = etDayStart(`${year}-01-01`)!;
  const escalated = (await hasEscalationCols(env)) ? " OR escalation_open > 0" : "";
  return {
    sql: `(status IN ('new','pending','ready','approved','error') OR (status = 'old_unanswered' AND (create_time >= ?${escalated}))${(await hasSourceCol(env)) ? " OR status = 'external'" : ""})`,
    args: [yearStart],
  };
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
const fail = (message: string, status = 400) => json({ error: message }, status);

/** SQL clause limiting rows to what this user can see. */
function scope(user: User, env: Env, rooftop?: string | null): { sql: string; args: unknown[] } {
  const parts: string[] = [];
  const args: unknown[] = [];
  if (mode(env) !== "dry_run") parts.push("is_sample = 0");
  if (user.rooftops !== "*") {
    parts.push(`rooftop_key IN (${user.rooftops.map(() => "?").join(",") || "''"})`);
    args.push(...user.rooftops);
  }
  if (rooftop) { parts.push("rooftop_key = ?"); args.push(rooftop); }
  return { sql: parts.length ? parts.join(" AND ") : "1=1", args };
}

function visibleRooftops(user: User) {
  const all = [...ROOFTOPS, DEFAULT_ROOFTOP].map((r) => ({ key: r.key, name: r.name, town: r.town }));
  return user.rooftops === "*" ? all : all.filter((r) => (user.rooftops as string[]).includes(r.key));
}

/** Next top-of-hour that falls on one of RUN_HOURS_ET in New York. */
function nextScheduledRun(hours = "8,12,16,20"): string | null {
  const wanted = hours.split(",").map((h) => Number(h.trim()));
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
  const t = new Date();
  t.setUTCMinutes(0, 0, 0);
  for (let i = 1; i <= 48; i++) {
    const c = new Date(t.getTime() + i * 3600_000);
    if (wanted.includes(Number(fmt.format(c)))) return c.toISOString();
  }
  return null;
}

async function me(env: Env, user: User) {
  const s = scope(user, env);
  const inbox = await inboxWhere(env);
  const counts = (await env.DB.prepare(
    `SELECT rooftop_key, COUNT(*) n FROM reviews WHERE ${s.sql} AND ${inbox.sql} GROUP BY rooftop_key`
  ).bind(...s.args, ...inbox.args).all<{ rooftop_key: string; n: number }>()).results;
  const map = Object.fromEntries(counts.map((c) => [c.rooftop_key, c.n]));
  let escalations: number | null = null;
  try {
    escalations = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM reviews WHERE ${s.sql} AND escalation_open > 0`)
      .bind(...s.args).first<{ n: number }>())?.n ?? 0;
  } catch { /* escalation columns not added yet */ }
  const lastRun = await env.DB.prepare("SELECT finished_at, trigger, errors FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1")
    .first<{ finished_at: string; trigger: string; errors: number }>();
  return json({
    email: user.email, name: user.name, role: user.role, canReply: user.canReply, mode: mode(env), autoPost: autoPost(env), escalations,
    lastRun: lastRun ? { at: lastRun.finished_at, manual: lastRun.trigger.startsWith("manual"), errors: lastRun.errors } : null,
    nextRun: mode(env) === "dry_run" ? null : nextScheduledRun(env.RUN_HOURS_ET),
    approvers: (env.REPLY_APPROVERS || "").split(",").map((e) => e.trim()).filter(Boolean),
    sources: OUTSIDE_SOURCES,
    carsPosting: postingOn(env),
    carsConfigured: externalConfigured(env),
    storeNames: Object.fromEntries([...ROOFTOPS, DEFAULT_ROOFTOP].map((r) => [r.key, r.name])),
    rooftops: visibleRooftops(user).map((r) => ({ ...r, open: map[r.key] || 0 })),
  });
}

async function listReviews(env: Env, user: User, url: URL) {
  const view = url.searchParams.get("view") || "inbox";
  const s = scope(user, env, url.searchParams.get("rooftop"));
  const where = [s.sql];
  const args = [...s.args];
  const status = url.searchParams.get("status");
  if (view === "inbox") { const inbox = await inboxWhere(env); where.push(inbox.sql); args.push(...inbox.args); }
  else if (view === "escalations") {
    where.push("escalation_open > 0");
    if (url.searchParams.get("stale")) { where.push("escalation_last_at <= ?"); args.push(staleCutoff(env)); }
  }
  else if (status === "open") where.push(`status IN ${OPEN_SQL}`);
  else if (status === "answered") where.push(`status IN ${ANSWERED_SQL}`);
  else if (status === "noreply") where.push(NO_REPLY);
  else if (status && status !== "needsreply") { where.push("status = ?"); args.push(status); }
  const days = parseInt(url.searchParams.get("days") || "", 10);
  // Custom range: whole days in Eastern time, end date included
  const days2 = dayRange(url.searchParams.get("start") || "", url.searchParams.get("end") || "");
  if (status === "needsreply" && view !== "inbox" && view !== "escalations") {
    // Matches Statistics' "Still unanswered": the date range applies to Google reviews only; open escalations always count
    const from = days2.start || (days > 0 ? new Date(Date.now() - days * 86400_000).toISOString() : null);
    const nr = needsReplySql(from, days2.end || null, await hasSourceCol(env), await hasEscalationCols(env));
    where.push(nr.sql); args.push(...nr.args);
  } else {
    if (days > 0) { where.push("create_time >= ?"); args.push(new Date(Date.now() - days * 86400_000).toISOString()); }
    if (days2.start) { where.push("create_time >= ?"); args.push(days2.start); }
    if (days2.end) { where.push("create_time < ?"); args.push(days2.end); }
  }
  const sites = (url.searchParams.get("sites") || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (sites.length && (await hasSourceCol(env))) {
    const known = ["DealerRater", "Cars.com", ...OUTSIDE_SOURCES];
    const named = sites.filter((x) => x !== "Google" && x !== "Other");
    const ors: string[] = [];
    if (sites.includes("Google")) ors.push("source IS NULL");
    if (named.length) { ors.push(`source IN (${named.map(() => "?").join(",")})`); args.push(...named); }
    if (sites.includes("Other")) { ors.push(`(source IS NOT NULL AND source NOT IN (${[...new Set(known)].map(() => "?").join(",")}))`); args.push(...new Set(known)); }
    if (ors.length) where.push(`(${ors.join(" OR ")})`);
  }
  const src = url.searchParams.get("source");
  if (src && (await hasSourceCol(env))) where.push(src === "google" ? "source IS NULL" : "source IS NOT NULL");
  const stars = url.searchParams.get("stars");
  if (stars === "low") where.push("stars <= 3");
  else if (stars === "high") where.push("stars >= 4");
  const topic = url.searchParams.get("topic"), topicKind = url.searchParams.get("topickind");
  if (topic && (topicKind === "theme" || topicKind === "phrase")) {
    where.push("id IN (SELECT review_id FROM review_topics WHERE kind = ? AND label = ?)"); args.push(topicKind, topic);
  }
  const staffId = parseInt(url.searchParams.get("staff") || "", 10);
  if (staffId) { where.push("id IN (SELECT review_id FROM mentions WHERE staff_id = ? AND match IN ('auto','manual'))"); args.push(staffId); }
  const range = monthRange(url.searchParams.get("from") || "", url.searchParams.get("to") || "");
  if (range) { where.push("create_time >= ? AND create_time < ?"); args.push(range[0], range[1]); }
  const q = (url.searchParams.get("q") || "").trim();
  if (q) {
    const byName = await hasReviewerNames(env);
    where.push(`(text LIKE ? OR draft LIKE ? OR reply_text LIKE ?${byName ? " OR reviewer_name LIKE ?" : ""})`);
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, ...(byName ? [`%${q}%`] : []));
  }
  // Staff filter: someone matched to the roster / nobody named or tagged / a name needing a person picked
  const staffF = url.searchParams.get("staff_filter");
  if (staffF === "tagged") where.push("EXISTS (SELECT 1 FROM mentions m WHERE m.review_id = reviews.id AND m.match IN ('auto','manual'))");
  else if (staffF === "none") where.push("NOT EXISTS (SELECT 1 FROM mentions m WHERE m.review_id = reviews.id AND m.match IN ('auto','manual','ambiguous','unmatched'))");
  else if (staffF === "conflict") where.push("EXISTS (SELECT 1 FROM mentions m WHERE m.review_id = reviews.id AND m.match IN ('ambiguous','unmatched'))");
  const page = Math.max(0, parseInt(url.searchParams.get("page") || "0", 10) || 0);
  // Export: bigger pages, plus the staff names on each review
  const exporting = url.searchParams.get("export") === "1";
  const size = exporting ? 500 : 50;
  // Inbox order: open escalations, flagged, failed posts, waiting for a draft, drafts ready, approved, older unanswered
  const order = view === "inbox" ? `CASE WHEN ${await hasEscalationCols(env) ? "escalation_open > 0" : "0"} THEN 0 WHEN ${await hasUpdateCols(env) ? "reviewer_updated_at IS NOT NULL" : "0"} THEN 1 ELSE 2 END,
      CASE status WHEN 'pending' THEN 0 WHEN 'error' THEN 1 WHEN 'new' THEN 2 WHEN 'ready' THEN 3 WHEN 'approved' THEN 4 ELSE 5 END, create_time DESC`
    : view === "escalations" ? "escalation_first_at ASC" // longest-waiting first
    : "create_time DESC";
  const extra = exporting ? `, (SELECT GROUP_CONCAT(COALESCE(st.full_name, m.name_raw), ', ') FROM mentions m LEFT JOIN staff st ON st.id = m.staff_id
      WHERE m.review_id = reviews.id AND m.match IN ('auto','manual')) AS staff_names,
    (SELECT GROUP_CONCAT(m.name_raw, ', ') FROM mentions m WHERE m.review_id = reviews.id AND m.match IN ('ambiguous','unmatched')) AS staff_unresolved` : "";
  let rows: any[];
  try {
    rows = (await env.DB.prepare(`SELECT *${extra} FROM reviews WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(...args, size + 1, page * size).all<ReviewRow>()).results;
  } catch (e) {
    if (!staffF && !exporting) throw e;
    return fail("The staff filter needs the Staff tab set up first (migration 0006).");
  }
  for (const row of rows) delete (row as any).escalation_details;
  return json({ reviews: rows.slice(0, size), more: rows.length > size, page });
}

let escalationColsReady = false;
async function hasEscalationCols(env: Env): Promise<boolean> {
  if (escalationColsReady) return true;
  try { await env.DB.prepare("SELECT escalation_open FROM reviews LIMIT 1").first(); escalationColsReady = true; } catch { /* not yet */ }
  return escalationColsReady;
}

let updateColsReady = false;
async function hasUpdateCols(env: Env): Promise<boolean> {
  if (updateColsReady) return true;
  try { await env.DB.prepare("SELECT reviewer_updated_at FROM reviews LIMIT 1").first(); updateColsReady = true; } catch { /* not yet */ }
  return updateColsReady;
}

let reviewerNamesReady = false;
/** True once migration 0007 has added the reviewer_name column. */
async function hasReviewerNames(env: Env): Promise<boolean> {
  if (reviewerNamesReady) return true;
  try { await env.DB.prepare("SELECT reviewer_name FROM reviews LIMIT 1").first(); reviewerNamesReady = true; } catch { /* not yet */ }
  return reviewerNamesReady;
}

/** Writes a reply using the review plus any management notes. Returns an error message, or null. */
async function draftWithNotes(env: Env, r: ReviewRow, user: User, requireNotes: boolean, feedback?: { previous: string; note: string }): Promise<string | null> {
  let notes: string[] = [];
  try {
    const rows = (await env.DB.prepare("SELECT * FROM review_notes WHERE review_id = ? ORDER BY id").bind(r.id).all<any>()).results;
    notes = (await Promise.all(rows.map(async (n) => {
      const t = await decryptText(env, n.body);
      return t ? (n.provided_by ? `From ${n.provided_by} (store team): ${t}` : t) : null;
    }))).filter(Boolean) as string[];
  } catch { /* notes table not set up */ }
  if (requireNotes && !notes.length) return "Add the management notes first, then draft.";
  const source = (r as any).source as string | null;
  const d = await draftReply(env, r.stars, r.text, replyRooftop(r as any), undefined, (r as any).reviewer_name, { notes, source: source || undefined, feedback,
    update: (r as any).reviewer_updated_at ? { prevText: (r as any).prev_text || "", prevStars: (r as any).prev_stars || 0, prevReply: r.reply_text || "" } : undefined });
  if (!d.ok) return `The draft didn't work: ${d.risk_flags[0] || "unknown problem"}. Try again.`;
  const reason = feedback ? "Redrafted after a thumbs down" : notes.length ? `Drafted with ${notes.length} management note${notes.length === 1 ? "" : "s"}` : "Redrafted";
  // Replies drafted with notes always wait for an approver; outside reviews stay outside
  // DealerRater / Cars.com reviews stay in the Inbox like Google ones; pasted-in reviews stay as outside reviews
  const status = source && !isApiSource(r.id) ? "external" : "pending";
  await env.DB.prepare("UPDATE reviews SET draft=?, department=?, sentiment=?, risk_level=?, risk_flags=?, route_reason=?, status=? WHERE id=?")
    .bind(d.reply, d.department, d.sentiment, d.risk_level, JSON.stringify(d.risk_flags), reason, status, r.id).run();
  await rememberOriginal(env, r.id, d.reply);
  await logEvent(env, r.id, user.email, "drafted", reason);
  return null;
}

/** Checks one review on Google right now: marks it removed if it's gone, or restores it if it's back. */
async function verifyReview(env: Env, user: User, r: ReviewRow): Promise<Response> {
  if (!r.id.startsWith("accounts/")) return fail("Only Google reviews can be checked on Google.");
  let exists: boolean;
  try { exists = await new GBPClient(env).reviewExists(r.id); }
  catch (e) { return fail(`Couldn't check with Google: ${(e as Error).message}`, 502); }
  if (!exists) {
    if (r.status !== "removed") await markRemoved(env, r.id, user.email);
  } else {
    try { await env.DB.prepare("UPDATE reviews SET checked_at=? WHERE id=?").bind(nowIso(), r.id).run(); } catch { /* migration 0009 */ }
    if (r.status === "removed" && !isHandRemoved(r.route_reason)) {
      await env.DB.prepare("UPDATE reviews SET status=?, route_reason=NULL WHERE id=?").bind(r.reply_text ? "replied_external" : "new", r.id).run();
      await logEvent(env, r.id, user.email, "restored", "Back on Google");
    }
  }
  const d = await reviewDetail(env, user, r.id);
  const data: any = await d.json();
  const msg = !exists ? "Not on Google anymore. Marked as removed."
    : isHandRemoved(r.route_reason) ? "Google's system still lists this review, but it was marked removed by hand, so it stays removed."
    : "Google's system still lists this review. If you know it's gone from the profile, use Mark as removed.";
  return json({ ...data, checked: msg });
}

/** Moves a review on the Auto Group listing to the store it's really about (for stats, escalations and staff tags).
 *  The reply still comes from the Auto Group listing, since that's where it's posted. */
async function reassignReview(env: Env, user: User, r: ReviewRow, rooftop: string): Promise<Response> {
  const listingKey = matchRooftop(r.location_title || "").key;
  if (!["group", "other"].includes(listingKey)) return fail("Only reviews on the Lester Glenn Auto Group listing can be moved to a store.");
  const back = !rooftop || rooftop === listingKey;
  if (!back && !ROOFTOPS.some((x) => x.key === rooftop && !["group"].includes(x.key))) return fail("Pick a store.");
  const target = back ? listingKey : rooftop;
  try {
    await env.DB.prepare("UPDATE reviews SET rooftop_key=?, rooftop_override=? WHERE id=?").bind(target, back ? null : target, r.id).run();
  } catch { return fail("One-time setup needed: run migrations/0009_removed_and_reassigned.sql in the D1 console.", 503); }
  // Staff names get matched against the new store's roster
  try {
    await env.DB.prepare("DELETE FROM mentions WHERE review_id = ?").bind(r.id).run();
    try { await env.DB.prepare("UPDATE review_topics SET rooftop_key = ? WHERE review_id = ?").bind(target, r.id).run(); } catch { /* 0010 */ }
    await env.DB.prepare("UPDATE reviews SET mentions_scanned_at = NULL WHERE id = ?").bind(r.id).run();
  } catch { /* staff tables not set up */ }
  await logEvent(env, r.id, user.email, "reassigned", back ? "Moved back to the Auto Group listing" : `Moved to ${rooftopFor(target).name}`);
  return reviewDetail(env, user, r.id);
}

/** Adds a review from another site by hand, ready to escalate. */
async function createManualReview(env: Env, user: User, body: any): Promise<Response> {
  if (!(await hasSourceCol(env))) return fail("One-time setup needed: run migrations/0008_manual_reviews_and_notes.sql in the D1 console.", 503);
  const rooftop = String(body?.rooftop || "");
  if (![...ROOFTOPS].some((r) => r.key === rooftop)) return fail("Pick a store.");
  if (!canAct(user, rooftop)) return fail("You can't add reviews for that store.", 403);
  let source = String(body?.source || "").trim();
  if (source === "Other") source = String(body?.source_other || "").trim();
  if (!source) return fail("Pick where the review was posted.");
  source = source.slice(0, 40);
  const text = String(body?.text || "").trim().slice(0, 10000);
  if (!text) return fail("Paste the review text.");
  const stars = Math.max(0, Math.min(5, parseInt(body?.stars, 10) || 0));
  const url = String(body?.url || "").trim();
  if (url && !/^https?:\/\/\S+$/i.test(url)) return fail("The link should start with http:// or https://");
  const day = String(body?.date || "");
  const dayStart = etDayStart(day);
  if (dayStart && dayStart > nowIso()) return fail("The review date can't be in the future.");
  // Midday Eastern on the date given, or right now if that's still ahead (today's reviews)
  const noon = dayStart ? new Date(Date.parse(dayStart) + 12 * 3600_000).toISOString() : nowIso();
  const when = noon > nowIso() ? nowIso() : noon;
  const id = `manual/${crypto.randomUUID()}`;
  const name = rooftopFor(rooftop).name;
  await env.DB.prepare(`INSERT INTO reviews (id, location_name, rooftop_key, location_title, stars, text, create_time, update_time, status, is_sample, synced_at, source, source_url)
    VALUES (?,?,?,?,?,?,?,?, 'external', 0, ?, ?, ?)`).bind(id, null, rooftop, name, stars, text, when, when, nowIso(), source, url || null).run();
  const reviewer = String(body?.reviewer_name || "").trim().slice(0, 120);
  if (reviewer) { try { await env.DB.prepare("UPDATE reviews SET reviewer_name = ? WHERE id = ?").bind(reviewer, id).run(); } catch { /* column not added */ } }
  await logEvent(env, id, user.email, "added", `Added by hand from ${source}`);

  // Staff the person picked: tagged right away, like a manual tag on any review
  const staffIds: number[] = Array.isArray(body?.staff_ids) ? body.staff_ids.map(Number).filter((n: number) => n > 0).slice(0, 20) : [];
  for (const sid of staffIds) {
    try {
      const s = await env.DB.prepare("SELECT * FROM staff WHERE id = ? AND rooftop_key = ?").bind(sid, rooftop).first<Staff>();
      if (!s) continue;
      await env.DB.prepare(`INSERT INTO mentions (review_id, rooftop_key, review_time, stars, name_raw, role_hint, sentiment, staff_id, match, tagged_by, tagged_at)
        VALUES (?,?,?,?,?,?,?,?, 'manual', ?, ?)`).bind(id, rooftop, when, stars, s.full_name, s.role, stars >= 4 ? "positive" : stars && stars <= 2 ? "negative" : "neutral",
        s.id, user.email, nowIso()).run();
      await logEvent(env, id, user.email, "staff_tagged", `Added ${s.full_name}`);
    } catch { /* staff tables not set up */ }
  }

  if (body?.log === "responded") {
    await env.DB.prepare("UPDATE reviews SET status='external_done', reply_time=?, reply_source='manager', decided_by=?, decided_at=? WHERE id=?")
      .bind(nowIso(), user.email, nowIso(), id).run();
    await logEvent(env, id, user.email, "responded", `Logged as already responded on ${source}`);
  } else if (body?.log === "draft") {
    const r = await getReview(env, id);
    if (r) {
      const err = await draftWithNotes(env, r, user, false);
      if (err) return json({ id, draftError: err });
    }
  }
  return json({ id });
}

async function getReview(env: Env, id: string): Promise<ReviewRow | null> {
  return env.DB.prepare("SELECT * FROM reviews WHERE id = ?").bind(id).first<ReviewRow>();
}

async function reviewDetail(env: Env, user: User, id: string) {
  const r = await getReview(env, id);
  const linkOk = user.role === "link" && r ? await wasRecipient(env, user.email, id) : false;
  if (!r || !(canSee(user, r.rooftop_key) || linkOk)) {
    return fail(user.role === "link"
      ? "This review wasn't sent to you, so it can't be opened here. Ask the person who sent it, or an admin, for access."
      : "Review not found.", 404);
  }
  if (user.role === "link") { r.draft = null; r.route_reason = null; r.risk_flags = null; (r as any).reviewer_name = null; }
  const events = (await env.DB.prepare("SELECT actor, action, detail, at FROM events WHERE review_id = ? ORDER BY id DESC LIMIT 50").bind(id).all()).results;
  let escalation: any = { ready: false };
  try {
    const sent = (await env.DB.prepare("SELECT concern, recipients, followup_number, sent_by, sent_at FROM escalations WHERE review_id = ? ORDER BY id DESC LIMIT 25").bind(id).all()).results;
    escalation = {
      ready: true, mailReady: mailConfigured(env), canSend: await canSendAs(env, user.email), domains: allowedDomains(env),
      teams: canAct(user, r.rooftop_key) ? await getTeams(env, r.rooftop_key) : null,
      teamsFor: TEAMS_FOR, fieldsFor: FIELDS_FOR, labels: CONCERN_LABEL, sent,
      last: canAct(user, r.rooftop_key) || linkOk ? await lastEscalation(env, r) : null,
    };
  } catch { /* migration 0003 not run yet */ }
  delete (r as any).escalation_details;
  let staff: any = null;
  if (user.role !== "link") {
    try {
      const mentions = (await env.DB.prepare(`SELECT m.id, m.name_raw, m.role_hint, m.sentiment, m.match, m.staff_id, s.full_name, s.role
        FROM mentions m LEFT JOIN staff s ON s.id = m.staff_id WHERE m.review_id = ? ORDER BY m.id`).bind(id).all()).results;
      staff = {
        mentions, scanned: !!(r as any).mentions_scanned_at, canTag: canTag(user) && canSee(user, r.rooftop_key),
        roster: canTag(user) ? (await env.DB.prepare("SELECT id, full_name, role, aliases, active FROM staff WHERE rooftop_key = ? ORDER BY full_name").bind(r.rooftop_key).all()).results : [],
      };
    } catch { /* migration 0006 not run yet */ }
  }
  let notes: any[] | null = null;
  try {
    const rows = (await env.DB.prepare("SELECT * FROM review_notes WHERE review_id = ? ORDER BY id")
      .bind(id).all<any>()).results;
    notes = await Promise.all(rows.map(async (n) => ({ ...n, body: (await decryptText(env, n.body)) ?? "(This note can't be read; it was saved before the app's key changed.)" })));
  } catch { /* migration 0008 not run yet */ }
  const listingKey = matchRooftop(r.location_title || "").key;
  const reassign = r.id.startsWith("accounts/") && ["group", "other"].includes(listingKey) && (user.role === "admin" || user.canReply)
    ? { listing: r.location_title, moved: !!(r as any).rooftop_override } : null;
  let feedback: any[] = [];
  try { feedback = (await env.DB.prepare("SELECT rating, note, lesson, created_by, created_at FROM draft_feedback WHERE review_id = ? ORDER BY id DESC LIMIT 5").bind(id).all()).results; } catch { /* 0011 */ }
  let portal: string | null = null;
  if (isApiSource(r.id)) {
    const ids = await getIds(env);
    portal = portalLink(ids[r.rooftop_key]?.portal, r.id.startsWith("dr/") ? "dr" : "cars");
  }
  return json({ review: r, portal, reassign, feedback, events, escalation, staff, notes, canNote: user.role !== "link" && (canAct(user, r.rooftop_key) || user.canReply) });
}

async function reviewAction(env: Env, user: User, id: string, action: string, body: any, origin: string) {
  const r = await getReview(env, id);
  if (!r || !canSee(user, r.rooftop_key)) return fail("Review not found.", 404);
  const replyActions = ["save", "approve", "dismiss", "reopen", "redraft", "draftnotes", "responded", "feedback"];
  if (action === "markremoved" || action === "unremove") {
    if (!(user.role === "admin" || user.canReply)) return fail("Only admins and reply approvers can do that.", 403);
    if (action === "markremoved") {
      if (r.status === "removed") return fail("This review is already marked as removed.");
      await env.DB.prepare("UPDATE reviews SET status='removed', route_reason=?, decided_by=?, decided_at=? WHERE id=?")
        .bind(`${HAND_REMOVED} (${user.name || user.email}, ${new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" })})`, user.email, nowIso(), id).run();
      await logEvent(env, id, user.email, "removed", "Marked removed by hand");
    } else {
      if (r.status !== "removed") return fail("This review isn't marked as removed.");
      const fresh = Date.parse(r.create_time) >= Date.now() - (parseInt(env.MAX_AGE_DAYS || "14", 10) || 14) * 86400_000;
      const back = r.reply_text ? "replied_external" : r.draft ? "pending" : fresh ? "new" : "old_unanswered";
      await env.DB.prepare("UPDATE reviews SET status=?, route_reason=NULL WHERE id=?").bind(back, id).run();
      await logEvent(env, id, user.email, "restored", "Removed mark undone by hand");
    }
    return reviewDetail(env, user, id);
  }
  if (action === "verify" || action === "reassign") {
    if (!(user.role === "admin" || user.canReply)) return fail("Only admins and reply approvers can do that.", 403);
    return action === "verify" ? verifyReview(env, user, r) : reassignReview(env, user, r, String(body?.rooftop || ""));
  }
  if (replyActions.includes(action) && !user.canReply) {
    return fail(`Only ${(env.REPLY_APPROVERS || "the reply approvers").split(",").join(" and ")} can change replies.`, 403);
  }
  if (action === "note" || action === "delnote") {
    if (user.role === "link" || !(canAct(user, r.rooftop_key) || user.canReply)) return fail("You can't add notes to this review.", 403);
  } else if (!replyActions.includes(action) && !canAct(user, r.rooftop_key)) return fail("You have view-only access to this store.", 403);
  // Reviews from other sites we can't post to (pasted in by hand). DealerRater and Cars.com post through their API.
  // Reviews we can't post to: pasted in by hand, and DealerRater / Cars.com until write access is turned on
  const outside = !!(r as any).source && (!isApiSource(r.id) || !postingOn(env));
  const reply = typeof body?.reply === "string" ? cleanReply(body.reply) : "";

  if (action === "save") {
    if (!reply) return fail("Write a reply before saving.");
    await env.DB.prepare("UPDATE reviews SET draft = ? WHERE id = ?").bind(reply, id).run();
    await logEvent(env, id, user.email, "edited");
  } else if (action === "approve" && outside) {
    return fail(`This review is on ${(r as any).source}, so it can't be posted from here. Copy the reply, post it there, then click Mark as responded.`);
  } else if (action === "responded") {
    if (!outside) return fail("Only reviews from other sites are marked as responded by hand.");
    if (reply) await recordEdit(env, r, reply, user.email);
    await env.DB.prepare("UPDATE reviews SET status='external_done', draft=COALESCE(?, draft), reply_text=COALESCE(?, draft), reply_time=?, reply_source='manager', decided_by=?, decided_at=? WHERE id=?")
      .bind(reply || null, reply || null, nowIso(), user.email, nowIso(), id).run();
    await logEvent(env, id, user.email, "responded", `Responded on ${(r as any).source}`);
  } else if (action === "approve") {
    if (!reply) return fail("Write a reply before approving.");
    if (["auto_posted", "approved_posted", "replied_external"].includes(r.status)) return fail("This review already has a reply.");
    await env.DB.prepare("UPDATE reviews SET draft=?, decided_by=?, decided_at=? WHERE id=?").bind(reply, user.email, nowIso(), id).run();
    await recordEdit(env, r, reply, user.email);
    if (mode(env) === "live" && !r.is_sample) {
      try { await postReply(env, new GBPClient(env), r, reply, user.email, "manager"); }
      catch (e) {
        if (e instanceof CarsError) return fail(`${(r as any).source} didn't accept the reply: ${e.message}`, 502);
        if (e instanceof GBPError && e.status === 404) {
          await markRemoved(env, id, user.email);
          return fail("This review is no longer on Google (the reviewer deleted it or Google took it down), so there's nothing to reply to. It's been marked as removed.", 410);
        }
        return fail(`Google didn't accept the reply: ${(e as Error).message}`, 502);
      }
    } else {
      await env.DB.prepare("UPDATE reviews SET status='approved' WHERE id=?").bind(id).run();
      await logEvent(env, id, user.email, "approved", "Will post when the agent is live");
    }
  } else if (action === "dismiss") {
    await env.DB.prepare("UPDATE reviews SET status='dismissed', decided_by=?, decided_at=? WHERE id=?").bind(user.email, nowIso(), id).run();
    await logEvent(env, id, user.email, "dismissed", String(body?.note || "").slice(0, 500));
  } else if (action === "reopen") {
    await env.DB.prepare("UPDATE reviews SET status=? WHERE id=?").bind(outside && !isApiSource(id) ? "external" : "pending", id).run();
    await logEvent(env, id, user.email, "reopened");
  } else if (action === "escalate") {
    const parsed = parseEscalation(env, body);
    if (!parsed.input) return fail(parsed.error!);
    if (body?.preview) {
      const email = buildEmail(r, parsed.input, user, origin, nowIso());
      return json({ subject: email.subject, html: email.html, recipients: parsed.input.recipients, from: user.email });
    }
    try { await sendEscalation(env, r, parsed.input, user, origin); }
    catch (e) {
      if (e instanceof MailError && e.needsSignIn) return json({ error: e.message, signIn: true }, 409);
      return fail((e as Error).message, e instanceof MailError ? 502 : 500);
    }
  } else if (action === "resolve") {
    if (!OUTCOMES[String(body?.outcome || "")]) return fail("Pick what happened with this escalation.");
    await resolveEscalation(env, r, user, String(body.outcome), String(body?.note || ""));
  } else if (action === "redraft" && outside) {
    const err = await draftWithNotes(env, r, user, false);
    if (err) return fail(err, 502);
  } else if (action === "feedback") {
    const rating = body?.rating === "down" ? "down" : body?.rating === "up" ? "up" : "";
    if (!rating) return fail("Pick thumbs up or thumbs down.");
    if (!r.draft) return fail("There's no draft to rate yet.");
    const note = String(body?.note || "").replace(/\s*\u2014\s*/g, ", ").trim().slice(0, 1000);
    if (rating === "down" && !note) return fail("Say what should change, so the redraft and future drafts can fix it.");
    let lesson: string | null = null;
    if (rating === "down") {
      lesson = await lessonFromNote(env, r.stars, r.text, r.draft, note);
      if (lesson) {
        const lessons = await getLessons(env, true);
        if (!lessons.some((l) => l.text.toLowerCase() === lesson!.toLowerCase())) {
          lessons.push({ text: lesson, by: user.email, at: nowIso(), review_id: id });
          await saveLessons(env, lessons, user.email);
        }
      }
    }
    try {
      await env.DB.prepare("INSERT INTO draft_feedback (review_id, rooftop_key, stars, rating, draft, note, lesson, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(id, r.rooftop_key, r.stars, rating, r.draft, note || null, lesson, user.email, nowIso()).run();
    } catch { return fail("One-time setup needed: run migrations/0011_feedback.sql in the D1 console.", 503); }
    await logEvent(env, id, user.email, rating === "up" ? "thumbs_up" : "thumbs_down", rating === "down" ? note : "");
    if (rating === "down") {
      const err = await draftWithNotes(env, r, user, false, { previous: r.draft, note });
      if (err) return fail(err, 502);
    }
    const d = await reviewDetail(env, user, id);
    return json({ ...(await d.json() as any), lesson });
  } else if (action === "draftnotes") {
    const err = await draftWithNotes(env, r, user, true);
    if (err) return fail(err, 502);
  } else if (action === "note") {
    const text = String(body?.body || "").replace(/\s*\u2014\s*/g, ", ").trim().slice(0, 8000);
    if (!text) return fail("Paste or type the note first.");
    const providedBy = String(body?.provided_by || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!/\S+\s+\S+/.test(providedBy)) return fail("Enter the first and last name of the person who provided this note.");
    const enc = await encryptText(env, text);
    try {
      await env.DB.prepare("INSERT INTO review_notes (review_id, author, author_name, body, created_at, provided_by) VALUES (?,?,?,?,?,?)")
        .bind(id, user.email, user.name || null, enc, nowIso(), providedBy).run();
    } catch {
      await env.DB.prepare("INSERT INTO review_notes (review_id, author, author_name, body, created_at) VALUES (?,?,?,?,?)")
        .bind(id, user.email, user.name || null, enc, nowIso()).run();
    }
    await logEvent(env, id, user.email, "note_added", `From ${providedBy}`);
  } else if (action === "delnote") {
    const n = await env.DB.prepare("SELECT author FROM review_notes WHERE id = ? AND review_id = ?").bind(Number(body?.note_id), id).first<{ author: string }>();
    if (!n) return fail("Note not found.", 404);
    if (n.author !== user.email && user.role !== "admin") return fail("Only the person who added a note, or an admin, can remove it.", 403);
    await env.DB.prepare("DELETE FROM review_notes WHERE id = ?").bind(Number(body?.note_id)).run();
    await logEvent(env, id, user.email, "note_removed");
  } else if (action === "deletemanual") {
    if (!outside) return fail("Only reviews added by hand can be deleted.");
    for (const sql of ["DELETE FROM review_notes WHERE review_id = ?", "DELETE FROM mentions WHERE review_id = ?", "DELETE FROM escalations WHERE review_id = ?", "DELETE FROM events WHERE review_id = ?", "DELETE FROM reviews WHERE id = ?"]) {
      try { await env.DB.prepare(sql).bind(id).run(); } catch { /* table not set up */ }
    }
    return json({ deleted: true });
  } else if (action === "redraft") {
    await draftAndRoute(env, r, user.email, true);
  } else {
    return fail("Unknown action.", 404);
  }
  return reviewDetail(env, user, id);
}

async function stats(env: Env, user: User, url: URL) {
  const days = parseInt(url.searchParams.get("days") || "90", 10) || 0;
  const s = scope(user, env, url.searchParams.get("rooftop"));
  const parts = [s.sql];
  const args: unknown[] = [...s.args];
  const range = dayRange(url.searchParams.get("start") || "", url.searchParams.get("end") || "");
  // The same window applies to escalations (by when they were first sent and resolved)
  let from: string | null = null, to: string | null = null;
  if (range.start || range.end) { from = range.start; to = range.end; }
  else if (days > 0) from = new Date(Date.now() - days * 86400_000).toISOString();
  if (from) { parts.push("create_time >= ?"); args.push(from); }
  if (to) { parts.push("create_time < ?"); args.push(to); }
  // Statistics are about Google reviews; reviews added by hand from other sites are left out
  if (await hasSourceCol(env)) parts.push("source IS NULL");
  parts.push("status != 'removed'");
  const where = parts.join(" AND ");
  const hours = "(julianday(reply_time) - julianday(create_time)) * 24";
  const metrics = `
    COUNT(*) AS total,
    ROUND(AVG(NULLIF(stars,0)), 2) AS avg_stars,
    SUM(${HAS_REPLY}) AS answered,
    ROUND(AVG(CASE WHEN ${HAS_REPLY} AND reply_time IS NOT NULL THEN ${hours} END), 1) AS avg_hours,
    SUM(${HAS_REPLY} AND reply_time IS NOT NULL AND ${hours} <= 24) AS within_24,
    SUM(${NO_REPLY}) AS open,
    SUM(reply_source = 'agent') AS by_agent,
    SUM(reply_source = 'manager') AS by_manager,
    SUM(reply_source = 'google') AS by_google,
    SUM(stars <= 3) AS low_star`;
  const q = (sql: string) => env.DB.prepare(sql).bind(...args);
  const [overall, byRooftop, monthly, starsDist] = await env.DB.batch([
    q(`SELECT ${metrics} FROM reviews WHERE ${where}`),
    q(`SELECT rooftop_key, ${metrics}, MIN(CASE WHEN ${NO_REPLY} THEN create_time END) AS oldest_open
       FROM reviews WHERE ${where} GROUP BY rooftop_key`),
    q(`SELECT strftime('%Y-%m', create_time) AS month, ${metrics} FROM reviews WHERE ${where} GROUP BY month ORDER BY month`),
    q(`SELECT stars, COUNT(*) AS n FROM reviews WHERE ${where} GROUP BY stars`),
  ]);
  const names = Object.fromEntries([...ROOFTOPS, DEFAULT_ROOFTOP].map((r) => [r.key, r.name]));
  // Open escalations count now, on every site, whenever the review was posted
  const openEsc = new Map<string, number>();
  const oldestEsc = new Map<string, string>();
  if (await hasEscalationCols(env)) {
    const sc = scope(user, env, url.searchParams.get("rooftop"));
    for (const r of (await env.DB.prepare(`SELECT rooftop_key, COUNT(*) AS n, MIN(COALESCE(escalation_first_at, create_time)) AS oldest
        FROM reviews WHERE ${sc.sql} AND escalation_open > 0 AND status != 'removed' GROUP BY rooftop_key`)
      .bind(...sc.args).all<{ rooftop_key: string; n: number; oldest: string }>()).results) {
      openEsc.set(r.rooftop_key, r.n);
      if (r.oldest) oldestEsc.set(r.rooftop_key, r.oldest);
    }
  }
  const earliest = (a?: string | null, b?: string | null) => (!a ? b || null : !b ? a : a < b ? a : b);

  // Every site's reviews per store in this range (the Reviews column), and sold / RO counts for the range
  const etDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const rangeDays = url.searchParams.get("start") || url.searchParams.get("end")
    ? { start: url.searchParams.get("start") || "", end: url.searchParams.get("end") || etDay(new Date()) }
    : days > 0 ? { start: etDay(new Date(Date.now() - days * 86400_000)), end: etDay(new Date()) } : null;
  const allSites = new Map<string, Record<string, number>>();
  {
    const sc = scope(user, env, url.searchParams.get("rooftop"));
    const w = [sc.sql, "status != 'removed'"]; const a: unknown[] = [...sc.args];
    if (from) { w.push("create_time >= ?"); a.push(from); }
    if (to) { w.push("create_time < ?"); a.push(to); }
    const srcCol = (await hasSourceCol(env)) ? "COALESCE(source, 'Google')" : "'Google'";
    for (const r of (await env.DB.prepare(`SELECT rooftop_key, ${srcCol} AS site, COUNT(*) AS n FROM reviews WHERE ${w.join(" AND ")} GROUP BY rooftop_key, site`)
      .bind(...a).all<{ rooftop_key: string; site: string; n: number }>()).results) {
      const m = allSites.get(r.rooftop_key) || {}; m[r.site] = r.n; allSites.set(r.rooftop_key, m);
    }
  }
  const vols = rangeDays ? await storeVolumes(env, rangeDays.start, rangeDays.end) : new Map<string, { sold: number | null; ros: number | null; from: string }>();
  const storeRows: any[] = (byRooftop.results as any[]).map((r) => ({ ...r, name: names[r.rooftop_key] || r.rooftop_key, open_escalations: openEsc.get(r.rooftop_key) || 0,
    oldest_open: earliest(r.oldest_open, oldestEsc.get(r.rooftop_key)) }));
  const ensure = (k: string) => {
    let row = storeRows.find((r) => r.rooftop_key === k);
    if (!row) { row = { rooftop_key: k, name: names[k] || k, total: 0, answered: 0, open: 0, avg_stars: null, avg_hours: null, open_escalations: 0, oldest_open: null }; storeRows.push(row); }
    return row;
  };
  for (const [k, n] of openEsc) { const row = ensure(k); row.open_escalations = n; row.oldest_open = earliest(row.oldest_open, oldestEsc.get(k)); }
  // Still unanswered: Google reviews in the range with no reply plus open escalations with no reply (any site, any date)
  const needs = new Map<string, number>();
  {
    const sc = scope(user, env, url.searchParams.get("rooftop"));
    const nr = needsReplySql(from, to, await hasSourceCol(env), await hasEscalationCols(env));
    for (const r of (await env.DB.prepare(`SELECT rooftop_key, COUNT(*) AS n FROM reviews WHERE ${sc.sql} AND ${nr.sql} GROUP BY rooftop_key`)
      .bind(...sc.args, ...nr.args).all<{ rooftop_key: string; n: number }>()).results) needs.set(r.rooftop_key, r.n);
  }
  for (const row of storeRows) { row.open_google = row.open || 0; row.open = needs.get(row.rooftop_key) || 0; }
  for (const [k, n] of needs) { const row = ensure(k); row.open = n; row.open_google = row.open_google || 0; }
  for (const k of allSites.keys()) ensure(k);
  const one = url.searchParams.get("rooftop");
  if (one && canSee(user, one)) ensure(one);
  for (const k of vols.keys()) if ((!one || k === one) && canSee(user, k)) ensure(k);
  for (const row of storeRows) {
    const sites = allSites.get(row.rooftop_key) || {};
    row.sites = sites;
    row.all_total = Object.values(sites).reduce((a, n) => a + n, 0);
    const v = vols.get(row.rooftop_key);
    row.sold = v?.sold ?? null; row.ros = v?.ros ?? null; row.volumes_from = v?.from || null;
  }
  return json({
    days,
    overall: { ...(overall.results[0] as any), open_google: (overall.results[0] as any).open || 0,
      open: [...needs.values()].reduce((a, n) => a + n, 0), open_escalations: [...openEsc.values()].reduce((a, n) => a + n, 0) },
    rooftops: storeRows,
    range: rangeDays,
    monthly: monthly.results,
    stars: starsDist.results,
    escalations: await escalationStats(env, user, url.searchParams.get("rooftop"), from, to, names),
    bySite: await (async () => {
      const siteWhere = where.replace("source IS NULL AND ", "");
      if (siteWhere === where) return null; // source column missing
      return (await env.DB.prepare(`SELECT COALESCE(source, 'Google') AS site, COUNT(*) AS total, ROUND(AVG(NULLIF(stars, 0)), 2) AS avg_stars,
          SUM(stars >= 4) AS positive, SUM(stars = 3) AS neutral, SUM(stars BETWEEN 1 AND 2) AS negative,
          SUM(${NO_REPLY}) AS unanswered
        FROM reviews WHERE ${siteWhere} GROUP BY site ORDER BY total DESC`).bind(...args).all()).results;
    })(),
  });
}

const staleDays = (env: Env) => Math.max(1, parseInt(env.STALE_ESCALATION_DAYS || "7", 10) || 7);
const staleCutoff = (env: Env) => new Date(Date.now() - staleDays(env) * 86400_000).toISOString();

/** Open escalations with no email (first or follow-up) in STALE_ESCALATION_DAYS, for the daily reminder. */
async function staleEscalations(env: Env, user: User): Promise<Response> {
  const days = staleDays(env);
  if (user.role !== "admin" && user.role !== "manager") return json({ days, reviews: [] });
  if (!(await hasEscalationCols(env))) return json({ days, reviews: [] });
  const s = scope(user, env, null);
  const rows = (await env.DB.prepare(`SELECT id, rooftop_key, stars, reviewer_name, substr(text, 1, 160) AS text, source,
      escalation_last_at, escalation_count FROM reviews
    WHERE ${s.sql} AND escalation_open > 0 AND status != 'removed' AND escalation_last_at <= ?
    ORDER BY escalation_last_at ASC LIMIT 50`).bind(...s.args, staleCutoff(env)).all()).results;
  return json({ days, reviews: rows });
}

/** Sold and RO counts for a date range: an entry for exactly that range, or, when the range is whole
 *  calendar months, the sum of each month's entries (only if every month has one). */
async function storeVolumes(env: Env, start: string, end: string): Promise<Map<string, { sold: number | null; ros: number | null; from: string }>> {
  const out = new Map<string, { sold: number | null; ros: number | null; from: string }>();
  try {
    for (const r of (await env.DB.prepare("SELECT rooftop_key, sold, ros FROM store_volumes WHERE start_day = ? AND end_day = ?").bind(start, end).all<any>()).results) {
      out.set(r.rooftop_key, { sold: r.sold, ros: r.ros, from: "range" });
    }
    const months: [string, string][] = [];
    const s = new Date(start + "T12:00:00Z"), e = new Date(end + "T12:00:00Z");
    const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
    if (s.getUTCDate() === 1 && end === lastDay(e.getUTCFullYear(), e.getUTCMonth()) && s <= e) {
      for (let y = s.getUTCFullYear(), m = s.getUTCMonth(); y < e.getUTCFullYear() || (y === e.getUTCFullYear() && m <= e.getUTCMonth()); m === 11 ? (y++, m = 0) : m++) {
        months.push([`${y}-${String(m + 1).padStart(2, "0")}-01`, lastDay(y, m)]);
      }
    }
    if (months.length > 1) {
      const rows = (await env.DB.prepare(`SELECT rooftop_key, start_day, sold, ros FROM store_volumes WHERE (${months.map(() => "(start_day = ? AND end_day = ?)").join(" OR ")})`)
        .bind(...months.flat()).all<any>()).results;
      const by = new Map<string, any[]>();
      for (const r of rows) by.set(r.rooftop_key, [...(by.get(r.rooftop_key) || []), r]);
      for (const [k, list] of by) {
        if (out.has(k) || list.length !== months.length) continue;
        const sum = (f: string) => list.every((x) => x[f] == null) ? null : list.reduce((a, x) => a + (x[f] || 0), 0);
        out.set(k, { sold: sum("sold"), ros: sum("ros"), from: "months" });
      }
    }
  } catch { /* migration 0015 not run yet */ }
  return out;
}

async function saveVolumes(env: Env, user: User, body: any): Promise<Response> {
  if (user.role !== "admin" && user.role !== "manager") return fail("Only admins and managers can enter sold and RO counts.", 403);
  const k = String(body?.rooftop || ""), start = String(body?.start || ""), end = String(body?.end || "");
  if (!ROOFTOPS.some((r) => r.key === k) || !canAct(user, k)) return fail("You can't enter counts for that store.", 403);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) return fail("Pick a date range first.");
  const n = (v: unknown) => (v === "" || v === null || v === undefined ? null : Math.max(0, Math.min(1_000_000, Math.round(Number(v)) || 0)));
  try {
    await env.DB.prepare(`INSERT INTO store_volumes (rooftop_key, start_day, end_day, sold, ros, updated_by, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(rooftop_key, start_day, end_day) DO UPDATE SET sold=excluded.sold, ros=excluded.ros, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(k, start, end, n(body?.sold), n(body?.ros), user.email, nowIso()).run();
  } catch { return fail("One-time setup needed: run migrations/0015_store_volumes.sql in the D1 console.", 503); }
  return json({ saved: true });
}

/** Everyone on the escalation team lists for one store, or for every store the person can see. */
async function statsRecipients(env: Env, user: User, url: URL): Promise<Response> {
  if (user.role !== "admin" && user.role !== "manager") return json({ recipients: [] });
  const one = url.searchParams.get("rooftop");
  const keys = (one && one !== "" ? [one] : ROOFTOPS.map((r) => r.key)).filter((k) => canAct(user, k));
  const all = new Set<string>();
  for (const k of keys) {
    const t = await getTeams(env, k);
    for (const list of Object.values(t)) for (const a of list || []) all.add(String(a).toLowerCase());
  }
  return json({ recipients: [...all].sort(), canSend: await canSendAs(env, user.email) });
}

/** Emails the Statistics page: tables in the body, the page itself as an attached PDF. */
async function statsEmailSend(env: Env, user: User, req: Request, body: any): Promise<Response> {
  if (user.role !== "admin" && user.role !== "manager") return fail("Only admins and managers can email reports.", 403);
  const rooftop = body?.rooftop ? String(body.rooftop) : "";
  if (rooftop && !canAct(user, rooftop)) return fail("You can't send reports for that store.", 403);
  const q = new URL(req.url);
  q.search = "";
  for (const k of ["days", "start", "end"]) if (body?.[k] !== undefined && body[k] !== "") q.searchParams.set(k, String(body[k]));
  if (rooftop) q.searchParams.set("rooftop", rooftop);
  const s: any = await (await stats(env, user, q)).json();
  const scopeName = rooftop ? rooftopFor(rooftop).name : "All Lester Glenn stores";
  const label = String(body?.label || "").slice(0, 80) || "Review statistics";
  const note = String(body?.note || "").replace(/\s*\u2014\s*/g, ", ").trim().slice(0, 2000);
  const m = statsEmail(s, scopeName, label, note, user.name || user.email, new URL(req.url).origin);
  if (body?.preview) return json({ subject: m.subject, html: m.html });
  if (!(await canSendAs(env, user.email))) return fail("Before you can send, sign out and sign back in once so Microsoft lets this app send from your mailbox.", 403);
  const { ok, bad } = checkAddresses(env, body?.recipients);
  if (bad.length) return fail(`These addresses aren't allowed: ${bad.join(", ")}`);
  if (!ok.length) return fail("Add at least one recipient.");
  const pdf = String(body?.pdf || "");
  if (pdf && !/^[A-Za-z0-9+/=]+$/.test(pdf)) return fail("The PDF didn't come through correctly. Try again.");
  if (pdf.length > 3_300_000) return fail("The PDF is too large to email (over about 2.5 MB). Pick a shorter date range or a single store and try again.");
  const slug = `${scopeName}-${label}`.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  try {
    await sendAs(env, user.email, { to: ok, subject: m.subject, html: m.html,
      attachments: pdf ? [{ name: `review-report-${slug}.pdf`, contentType: "application/pdf", base64: pdf }] : [] });
  } catch (e) { return fail((e as Error).message, 502); }
  return json({ sent: ok.length, to: ok });
}

/** Themes and key phrases across reviews for a range of calendar months (Topics tab). */
async function topicsApi(env: Env, user: User, path: string, url: URL): Promise<Response> {
  const range = monthRange(url.searchParams.get("from") || "", url.searchParams.get("to") || "");
  if (!range) return fail("Pick a valid month range.");
  const s = scope(user, env, url.searchParams.get("rooftop"));
  const rs = s.sql.replace(/\brooftop_key\b/g, "r.rooftop_key").replace(/\bis_sample\b/g, "r.is_sample");
  const base = `FROM review_topics t JOIN reviews r ON r.id = t.review_id WHERE ${rs} AND r.status != 'removed' AND t.review_time >= ? AND t.review_time < ?`;
  const args = [...s.args, range[0], range[1]];
  const counts = `COUNT(DISTINCT t.review_id) AS total, SUM(t.sentiment = 'positive') AS positive, SUM(t.sentiment = 'negative') AS negative, SUM(t.sentiment = 'neutral') AS neutral`;
  try {
    if (path === "/api/topics/detail") {
      const kind = url.searchParams.get("kind"), label = url.searchParams.get("label") || "";
      if (kind !== "theme" && kind !== "phrase") return fail("Unknown topic.");
      const monthly = (await env.DB.prepare(`SELECT strftime('%Y-%m', t.review_time) AS month, ${counts} ${base} AND t.kind = ? AND t.label = ?
        GROUP BY month ORDER BY month`).bind(...args, kind, label).all()).results;
      return json({ kind, label, monthly });
    }
    const [themes, phrases, cov] = await env.DB.batch([
      env.DB.prepare(`SELECT t.label, ${counts} ${base} AND t.kind = 'theme' GROUP BY t.label ORDER BY total DESC`).bind(...args),
      env.DB.prepare(`SELECT t.label, ${counts} ${base} AND t.kind = 'phrase' GROUP BY t.label ORDER BY total DESC LIMIT 80`).bind(...args),
      env.DB.prepare(`SELECT COUNT(*) AS total, SUM(topics_scanned_at IS NOT NULL) AS scanned FROM reviews
        WHERE ${s.sql} AND status != 'removed' AND length(trim(text)) > 0 AND create_time >= ? AND create_time < ?`).bind(...args),
    ]);
    return json({ ready: true, themes: themes.results, phrases: phrases.results, coverage: cov.results[0] });
  } catch { return json({ ready: false }); } // migration 0010 not run yet
}

/** Outcomes of resolved escalations, and how many escalated reviews were recovered
 *  (rating went up afterward, or the review was removed). */
async function escalationStats(env: Env, user: User, rooftop: string | null, from: string | null, to: string | null, names: Record<string, string>) {
  try {
    const s = scope(user, env, rooftop);
    const win = (col: string) => `${from ? ` AND ${col} >= ?` : ""}${to ? ` AND ${col} < ?` : ""}`;
    const wargs = [...(from ? [from] : []), ...(to ? [to] : [])];
    const recovered = `(r.status = 'removed' OR EXISTS (SELECT 1 FROM rating_changes rc WHERE rc.review_id = r.id AND rc.after_escalation = 1 AND rc.new_stars > rc.old_stars))`;
    const rs = s.sql.replace(/\brooftop_key\b/g, "r.rooftop_key").replace(/\bis_sample\b/g, "r.is_sample");
    const os = s.sql.replace(/\bis_sample = 0( AND )?/, "").replace(/\brooftop_key\b/g, "o.rooftop_key") || "1=1";
    const osArgs = s.sql.includes("is_sample") ? s.args : s.args;
    const [outcomes, byStore, list] = await env.DB.batch([
      env.DB.prepare(`SELECT o.outcome, COUNT(*) AS n, ROUND(AVG(julianday(o.decided_at) - julianday(o.escalated_at)), 1) AS avg_days
        FROM escalation_outcomes o WHERE ${os}${win("o.decided_at")} GROUP BY o.outcome ORDER BY n DESC`).bind(...osArgs, ...wargs),
      env.DB.prepare(`SELECT r.rooftop_key, COUNT(*) AS escalated, SUM(${recovered}) AS recovered
        FROM reviews r WHERE ${rs} AND r.escalation_count > 0${win("r.escalation_first_at")} GROUP BY r.rooftop_key`).bind(...s.args, ...wargs),
      env.DB.prepare(`SELECT r.id, r.rooftop_key, r.stars, r.status, r.escalation_first_at,
          (SELECT rc.old_stars FROM rating_changes rc WHERE rc.review_id = r.id AND rc.after_escalation = 1 ORDER BY rc.id LIMIT 1) AS from_stars
        FROM reviews r WHERE ${rs} AND r.escalation_count > 0 AND ${recovered}${win("r.escalation_first_at")}
        ORDER BY r.escalation_first_at DESC LIMIT 20`).bind(...s.args, ...wargs),
    ]);
    const stores = (byStore.results as any[]).map((x) => ({ ...x, name: names[x.rooftop_key] || x.rooftop_key }));
    const escalated = stores.reduce((a, x) => a + x.escalated, 0), rec = stores.reduce((a, x) => a + (x.recovered || 0), 0);
    return {
      ready: true, escalated, recovered: rec,
      outcomes: (outcomes.results as any[]).map((o) => ({ ...o, label: OUTCOMES[o.outcome] || o.outcome })),
      stores, recent: list.results,
    };
  } catch { return { ready: false }; } // migration 0010 not run yet
}

async function admin(env: Env, user: User, req: Request, path: string, url: URL, body: any) {
  if (user.role !== "admin") return fail("Only admins can do that.", 403);
  if (path === "/api/admin/run" && req.method === "POST") {
    const job = body?.job === "external" ? "external" : body?.job === "all" ? "all" : "google";
    const store = body?.rooftop ? String(body.rooftop) : undefined;
    if (store && store !== "group" && !ROOFTOPS.some((r) => r.key === store)) return fail("Unknown store.");
    return json(await runAgent(env, `manual:${user.email}`, job, store));
  }
  if (path === "/api/admin/samples" && req.method === "POST") {
    if (body?.action === "clear") { await clearSamples(env); return json({ ok: true }); }
    if (mode(env) !== "dry_run") return fail("Sample data can only be loaded in dry run mode.");
    return json({ ok: true, loaded: await loadSamples(env) });
  }
  if (path === "/api/admin/users") {
    if (req.method === "GET") {
      const users = (await env.DB.prepare("SELECT * FROM users ORDER BY email").all()).results;
      const admins = (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim()).filter(Boolean);
      return json({ users, builtInAdmins: admins, rooftops: visibleRooftops(user) });
    }
    if (req.method === "POST") {
      const email = String(body?.email || "").trim().toLowerCase();
      const role = String(body?.role || "");
      const rooftops = Array.isArray(body?.rooftops) && body.rooftops.length ? body.rooftops.join(",") : "*";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Enter a valid email address.");
      if (!["admin", "manager", "viewer"].includes(role)) return fail("Pick a role.");
      await env.DB.prepare(`INSERT INTO users (email, role, rooftops, added_by, added_at) VALUES (?,?,?,?,?)
        ON CONFLICT(email) DO UPDATE SET role=excluded.role, rooftops=excluded.rooftops`).bind(email, role, rooftops, user.email, nowIso()).run();
      return json({ ok: true });
    }
    if (req.method === "DELETE") {
      await env.DB.prepare("DELETE FROM users WHERE email = ?").bind((url.searchParams.get("email") || "").toLowerCase()).run();
      return json({ ok: true });
    }
  }
  if (path === "/api/admin/guidelines" && req.method === "GET") {
    const g = await currentGuidelines(env, true);
    let meta: any = null;
    try { meta = await env.DB.prepare("SELECT updated_by, updated_at FROM settings WHERE key = 'guidelines'").first(); }
    catch { return json({ text: g.text, custom: false, needsSetup: true, available: 0, minReplies: MIN_REPLIES }); }
    return json({ text: g.text, custom: g.custom, updatedBy: meta?.updated_by, updatedAt: meta?.updated_at,
      available: await availableReplies(env), minReplies: MIN_REPLIES, edits: await editStats(env, meta?.updated_at) });
  }
  if (path === "/api/admin/backup") {
    if (req.method === "POST") return json(await runBackup(env, `manual:${user.email}`));
    return json({ configured: backupConfigured(env), site: env.BACKUP_SITE || "", folder: env.BACKUP_FOLDER || "Review Dashboard Backups",
      user: env.BACKUP_USER || (env.ADMIN_EMAILS || "").split(",")[0], last: await lastBackup(env) });
  }
  if (path === "/api/admin/external") {
    if (req.method === "POST") {
      try {
        if (body?.op === "save") {
          const ids: Record<string, StoreIds> = {};
          for (const s of EXTERNAL_STORES()) {
            const v = body.ids?.[s.key] || {};
            const dr = String(v.dr || "").trim(), cars = String(v.cars || "").trim(), portal = String(v.portal || "").trim();
            if ((dr && !/^\d+$/.test(dr)) || (portal && !/^\d+$/.test(portal)) || (cars && !/^[\w-]+$/.test(cars))) {
              return fail(`Check the IDs for ${s.name}: DealerRater and portal IDs are numbers.`);
            }
            if (dr || cars || portal) ids[s.key] = { ...(dr ? { dr } : {}), ...(cars ? { cars } : {}), ...(portal ? { portal } : {}) };
          }
          await saveIds(env, ids, user.email);
          return json({ saved: true });
        }
        if (body?.op === "find") return json({ dealers: await findDealers(env, String(body.name || "Lester Glenn")) });
        if (body?.op === "test") return json(await testConnection(env));
      } catch (e) { return fail((e as Error).message, 502); }
      return fail("Unknown request.");
    }
    return json({
      configured: { key: externalConfigured(env), client: !!(env.CARS_CLIENT_ID && env.CARS_CLIENT_SECRET) },
      server: env.CARS_API_BASE || "https://services.dealerrater.com",
      posting: postingOn(env),
      stores: EXTERNAL_STORES().map((s) => ({ key: s.key, name: s.name })),
      ids: await getIds(env),
    });
  }
  if (path === "/api/admin/lessons") {
    if (req.method === "POST") {
      const lessons = await getLessons(env, true);
      const i = Number(body?.index);
      if (body?.op === "remove" && i >= 0 && i < lessons.length) { lessons.splice(i, 1); await saveLessons(env, lessons, user.email); }
      return json({ lessons });
    }
    return json({ lessons: await getLessons(env, true) });
  }
  if (path === "/api/admin/guidelines/fromedits" && req.method === "POST") {
    const r = await suggestFromEdits(env, (await currentGuidelines(env, true)).text);
    return r.error ? fail(r.error, 400) : json(r);
  }
  if (path === "/api/admin/guidelines/learn" && req.method === "POST") {
    const r = await learnGuidelines(env, body?.source === "pasted" ? "pasted" : "google", String(body?.text || ""));
    return r.error ? fail(r.error, 400) : json(r);
  }
  if (path === "/api/admin/guidelines" && req.method === "POST") {
    const save = env.DB.prepare(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`);
    const current = await env.DB.prepare("SELECT value FROM settings WHERE key = 'guidelines'").first<{ value: string }>().catch(() => null);
    if (body?.action === "reset") {
      if (current) await env.DB.batch([save.bind("guidelines_previous", current.value, user.email, nowIso()),
        env.DB.prepare("DELETE FROM settings WHERE key = 'guidelines'")]);
    } else {
      const text = String(body?.text || "").replace(/\s*\u2014\s*/g, ", ").trim();
      if (text.length < 200) return fail("The guidelines look too short to save.");
      if (text.length > 30_000) return fail("The guidelines are too long. Keep them under 30,000 characters.");
      const writes = [save.bind("guidelines", text, user.email, nowIso())];
      if (current) writes.unshift(save.bind("guidelines_previous", current.value, user.email, nowIso()));
      await env.DB.batch(writes);
    }
    clearGuidelinesCache();
    await logEvent(env, null, user.email, body?.action === "reset" ? "guidelines_reset" : "guidelines_saved");
    return json({ ok: true });
  }
  if (path === "/api/admin/teams" && req.method === "GET") {
    try {
      const rows = (await env.DB.prepare("SELECT rooftop_key, team, emails, updated_by, updated_at FROM team_lists").all<any>()).results;
      return json({ ready: true, rows, domains: allowedDomains(env), mailReady: mailConfigured(env) });
    } catch { return json({ ready: false }); }
  }
  if (path === "/api/admin/teams" && req.method === "POST") {
    const rooftop = String(body?.rooftop || "");
    if (![...ROOFTOPS, DEFAULT_ROOFTOP].some((r) => r.key === rooftop)) return fail("Pick a store.");
    const lists = {} as Record<Team, string[]>;
    for (const t of ["sales", "service", "store"] as Team[]) {
      const { ok, bad } = checkAddresses(env, body?.[t]);
      if (bad.length) return fail(`Can't use: ${bad.join(", ")}. Only ${allowedDomains(env).join(", ")} addresses are allowed.`);
      lists[t] = ok;
    }
    await saveTeams(env, rooftop, lists, user.email);
    return json({ ok: true });
  }
  if (path === "/api/admin/runs") {
    const [runs, locs] = await env.DB.batch([
      env.DB.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 20"),
      env.DB.prepare("SELECT title, rooftop_key, newest_seen, backfill_done, updated_at FROM locations ORDER BY title"),
    ]);
    return json({ runs: runs.results, locations: locs.results, mode: mode(env) });
  }
  return fail("Not found.", 404);
}

export async function handleApi(req: Request, env: Env, user: User): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  let body: any = null;
  if (req.method !== "GET") {
    // Custom header blocks cross-site form posts
    if (req.headers.get("x-requested-with") !== "reviews-app") return fail("Missing request header.", 400);
    body = await req.json().catch(() => ({}));
  }
  if (path === "/api/me") return me(env, user);
  if (user.role === "link" && !(req.method === "GET" && /^\/api\/reviews\/[^/]+$/.test(path))) {
    return fail("You can open reviews from escalation emails. Ask an admin if you need dashboard access.", 403);
  }
  if (path === "/api/reviews" && req.method === "GET") return listReviews(env, user, url);
  if (path === "/api/reviews" && req.method === "POST") return createManualReview(env, user, body);
  if (path === "/api/stats/recipients") return statsRecipients(env, user, url);
  if (path === "/api/stats/volumes" && req.method === "POST") return saveVolumes(env, user, body);
  if (path === "/api/stats/email" && req.method === "POST") return statsEmailSend(env, user, req, body);
  if (path === "/api/stats") return stats(env, user, url);
  if (path.startsWith("/api/admin/")) return admin(env, user, req, path, url, body);
  if (path.startsWith("/api/staff")) return staffApi(env, user, req, path, url, body);
  if (path.startsWith("/api/topics")) return topicsApi(env, user, path, url);
  if (path === "/api/escalations/stale") return staleEscalations(env, user);
  const m = path.match(/^\/api\/reviews\/([^/]+)(?:\/([a-z]+))?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (!m[2] && req.method === "GET") return reviewDetail(env, user, id);
    if (m[2] && req.method === "POST") return reviewAction(env, user, id, m[2], body, url.origin);
  }
  return fail("Not found.", 404);
}

/* ---------- Staff tallies ---------- */

async function staffApi(env: Env, user: User, req: Request, path: string, url: URL, body: any): Promise<Response> {
  const sc = scope(user, env, url.searchParams.get("rooftop") || body?.rooftop || null);
  try { await env.DB.prepare("SELECT 1 FROM staff LIMIT 1").first(); }
  catch { return json({ ready: false }); }

  // Email the staff report to each store's escalation team(s)
  if (path === "/api/staff/report" && req.method === "POST") {
    if (user.role !== "admin" && user.role !== "manager") return fail("Only admins and managers can email staff reports.", 403);
    const range = monthRange(String(body?.from || ""), String(body?.to || ""));
    if (!range) return fail("Pick a valid month range.");
    const role = (["sales", "service", "other"].includes(body?.role) ? body.role : "") as ReportRole;
    const label = String(body?.label || "").slice(0, 60);
    const note = String(body?.note || "").replace(/\s*\u2014\s*/g, ", ").trim().slice(0, 2000);
    const dashboard = new URL(req.url).origin;
    const keys = body?.rooftop ? [String(body.rooftop)] : ROOFTOPS.map((r) => r.key);
    const stores = keys.filter((k) => canAct(user, k));
    if (body?.preview) {
      const out = [];
      for (const k of stores) {
        const people = await storeReport(env, k, role, range);
        if (!people.length) continue;
        const name = rooftopFor(k).name;
        const m = reportEmail(name, role, label, people, note, user.name || user.email, dashboard);
        out.push({ rooftop: k, name, people: people.length, reviews: people.reduce((a, p) => a + p.reviews, 0),
          recipients: await defaultRecipients(env, k, role), subject: m.subject, html: m.html });
      }
      return json({ stores: out, canSend: await canSendAs(env, user.email) });
    }
    if (!(await canSendAs(env, user.email))) return fail("Before you can send, sign out and sign back in once so Microsoft lets this app send from your mailbox.", 403);
    const picks: { rooftop: string; recipients: unknown }[] = Array.isArray(body?.send) ? body.send : [];
    const results: string[] = [];
    let sent = 0;
    for (const pick of picks) {
      const k = String(pick.rooftop || "");
      if (!stores.includes(k)) continue;
      const { ok, bad } = checkAddresses(env, pick.recipients);
      const name = rooftopFor(k).name;
      if (bad.length) { results.push(`${name}: not sent, these addresses aren't allowed: ${bad.join(", ")}`); continue; }
      if (!ok.length) { results.push(`${name}: not sent, no recipients.`); continue; }
      const people = await storeReport(env, k, role, range);
      if (!people.length) { results.push(`${name}: nothing to report.`); continue; }
      const m = reportEmail(name, role, label, people, note, user.name || user.email, dashboard);
      const csv = reportCsvs(name, people);
      const slug = `${name}-${label}`.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
      try {
        await sendAs(env, user.email, { to: ok, subject: m.subject, html: m.html, attachments: [
          { name: `staff-totals-${slug}.csv`, contentType: "text/csv", text: csv.totals },
          { name: `staff-reviews-${slug}.csv`, contentType: "text/csv", text: csv.details },
        ] });
        sent++;
        results.push(`${name}: sent to ${ok.join(", ")}.`);
      } catch (e) {
        results.push(`${name}: ${(e as Error).message}`);
      }
    }
    return json({ sent, results });
  }

  // Tally for a range of calendar months
  if (path === "/api/staff/tally" && req.method === "GET") {
    const range = monthRange(url.searchParams.get("from") || "", url.searchParams.get("to") || "");
    if (!range) return fail("Pick a valid month range.");
    const role = url.searchParams.get("role");
    const mScope = sc.sql.replace(/\brooftop_key\b/g, "m.rooftop_key").replace(/\bis_sample\b/g, "r.is_sample");
    const roleSql = role && ["sales", "service", "other"].includes(role) ? " AND s.role = ?" : "";
    const base = `FROM mentions m JOIN reviews r ON r.id = m.review_id WHERE ${mScope} AND r.status != 'removed' AND m.review_time >= ? AND m.review_time < ?`;
    const args = [...sc.args, range[0], range[1]];
    const [people, unassigned, coverage] = await env.DB.batch([
      env.DB.prepare(`SELECT s.id, s.full_name, s.rooftop_key, s.role, s.active,
          COUNT(DISTINCT m.review_id) AS reviews,
          COUNT(DISTINCT CASE WHEN m.stars >= 4 THEN m.review_id END) AS positive,
          COUNT(DISTINCT CASE WHEN m.stars = 3 THEN m.review_id END) AS neutral,
          COUNT(DISTINCT CASE WHEN m.stars BETWEEN 1 AND 2 THEN m.review_id END) AS negative,
          ROUND(AVG(NULLIF(m.stars, 0)), 2) AS avg_stars,
          COUNT(DISTINCT CASE WHEN r.source IS NULL THEN m.review_id END) AS on_google,
          COUNT(DISTINCT CASE WHEN r.source = 'DealerRater' THEN m.review_id END) AS on_dealerrater,
          COUNT(DISTINCT CASE WHEN r.source = 'Cars.com' THEN m.review_id END) AS on_cars,
          COUNT(DISTINCT CASE WHEN r.source = 'Facebook' THEN m.review_id END) AS on_facebook,
          COUNT(DISTINCT CASE WHEN r.source IS NOT NULL AND r.source NOT IN ('DealerRater', 'Cars.com', 'Facebook') THEN m.review_id END) AS on_other,
          COUNT(DISTINCT CASE WHEN m.tagged_by = 'site' THEN m.review_id END) AS site_tagged
        ${base.replace("FROM mentions m", "FROM mentions m JOIN staff s ON s.id = m.staff_id")} AND m.match IN ('auto','manual')${roleSql}
        GROUP BY s.id ORDER BY reviews DESC, s.full_name`).bind(...args, ...(roleSql ? [role] : [])),
      env.DB.prepare(`SELECT m.rooftop_key, MIN(m.name_raw) AS name, m.match, COUNT(DISTINCT m.review_id) AS reviews
        ${base} AND m.match IN ('ambiguous','unmatched') GROUP BY m.rooftop_key, lower(m.name_raw), m.match ORDER BY reviews DESC`).bind(...args),
      env.DB.prepare(`SELECT COUNT(*) AS total, SUM(mentions_scanned_at IS NOT NULL) AS scanned FROM reviews
        WHERE ${sc.sql} AND create_time >= ? AND create_time < ?`).bind(...args),
    ]);
    return json({ ready: true, people: people.results, unassigned: unassigned.results, coverage: coverage.results[0], canTag: canTag(user) });
  }

  // Mentions waiting for someone to pick the right person
  if (path === "/api/staff/untagged" && req.method === "GET") {
    const range = monthRange(url.searchParams.get("from") || "", url.searchParams.get("to") || "");
    if (!range) return fail("Pick a valid month range.");
    const mScope = sc.sql.replace(/\brooftop_key\b/g, "m.rooftop_key").replace(/\bis_sample\b/g, "r.is_sample");
    const rows = (await env.DB.prepare(`SELECT m.id, m.review_id, m.rooftop_key, m.name_raw, m.role_hint, m.match, m.stars, m.review_time, substr(r.text, 1, 400) AS text
      FROM mentions m JOIN reviews r ON r.id = m.review_id
      WHERE ${mScope} AND m.review_time >= ? AND m.review_time < ? AND m.match IN ('ambiguous','unmatched')
      ORDER BY m.rooftop_key, lower(m.name_raw), m.review_time LIMIT 200`).bind(...sc.args, range[0], range[1]).all()).results;
    return json({ mentions: rows });
  }

  if (path === "/api/staff/roster" && req.method === "GET") {
    const staff = (await env.DB.prepare(`SELECT * FROM staff WHERE ${sc.sql.replace(/\bis_sample = 0( AND )?/, "") || "1=1"} ORDER BY rooftop_key, full_name`)
      .bind(...sc.args).all<Staff>()).results;
    return json({ staff, canTag: canTag(user) });
  }

  // Everything below changes data: admins and reply approvers only
  if (!canTag(user)) return fail("Only admins and reply approvers can change staff tags.", 403);

  if (path === "/api/staff/scan" && req.method === "POST") {
    const range = monthRange(String(body?.from || ""), String(body?.to || ""));
    if (!range) return fail("Pick a valid month range.");
    try {
      const r = await scanReviews(env, new Budget(10), { from: range[0], to: range[1], rooftops: user.rooftops, maxBatches: 4 });
      return json(r);
    } catch (e) { return fail((e as Error).message, 502); }
  }

  if (path === "/api/staff/roster" && req.method === "POST") {
    const op = String(body?.op || "");
    const findStaff = async (id: number) => {
      const s = await env.DB.prepare("SELECT * FROM staff WHERE id = ?").bind(id).first<Staff>();
      return s && canSee(user, s.rooftop_key) ? s : null;
    };
    const clean = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
    const role = (v: unknown) => (["sales", "service", "other"].includes(String(v)) ? String(v) : "sales");
    if (op === "add" || op === "bulk") {
      const rooftop = String(body?.rooftop || "");
      if (!canSee(user, rooftop) || ![...ROOFTOPS, DEFAULT_ROOFTOP].some((r) => r.key === rooftop)) return fail("Pick a store.");
      const people = op === "bulk" ? parseRosterLines(String(body?.text || ""), role(body?.role) as any)
        : [{ full_name: clean(body?.full_name, 80), role: role(body?.role), aliases: clean(body?.aliases, 200) }];
      const existing = new Set((await env.DB.prepare("SELECT full_name FROM staff WHERE rooftop_key = ?").bind(rooftop).all<{ full_name: string }>()).results.map((s) => norm(s.full_name)));
      const fresh = people.filter((p) => p.full_name && !existing.has(norm(p.full_name)));
      if (!fresh.length) return fail(people.length ? "Everyone listed is already on this store's roster." : "Enter a name.");
      await env.DB.batch(fresh.map((p) => env.DB.prepare("INSERT INTO staff (rooftop_key, full_name, role, aliases, created_at) VALUES (?,?,?,?,?)")
        .bind(rooftop, p.full_name, p.role, p.aliases, nowIso())));
      const changed = await rematch(env, rooftop);
      await logEvent(env, null, user.email, "staff_added", `${fresh.length} at ${rooftop}`);
      return json({ ok: true, added: fresh.length, skipped: people.length - fresh.length, rematched: changed });
    }
    if (op === "update" || op === "delete") {
      const s = await findStaff(Number(body?.id));
      if (!s) return fail("Staff member not found.", 404);
      if (op === "update") {
        await env.DB.prepare("UPDATE staff SET full_name = ?, role = ?, aliases = ?, active = ? WHERE id = ?")
          .bind(clean(body?.full_name, 80) || s.full_name, role(body?.role ?? s.role), clean(body?.aliases ?? s.aliases, 200), body?.active === false ? 0 : 1, s.id).run();
      } else {
        const used = await env.DB.prepare("SELECT 1 AS x FROM mentions WHERE staff_id = ? LIMIT 1").bind(s.id).first();
        if (used) await env.DB.prepare("UPDATE staff SET active = 0 WHERE id = ?").bind(s.id).run(); // keep their history
        else await env.DB.prepare("DELETE FROM staff WHERE id = ?").bind(s.id).run();
      }
      return json({ ok: true, rematched: await rematch(env, s.rooftop_key) });
    }
    return fail("Unknown roster action.");
  }

  // Tag a mention: pick the person, mark "not an employee", add a missed name, or remove a manual tag
  if (path === "/api/staff/tag" && req.method === "POST") {
    const op = String(body?.op || "");
    if (op === "add") {
      const r = await getReview(env, String(body?.review_id || ""));
      if (!r || !canSee(user, r.rooftop_key)) return fail("Review not found.", 404);
      let s: Staff | null = null;
      const newName = String(body?.full_name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
      if (newName) {
        // Tag someone who isn't on the roster yet: add them to this store, then tag
        const existing = (await env.DB.prepare("SELECT * FROM staff WHERE rooftop_key = ?").bind(r.rooftop_key).all<Staff>()).results
          .find((x) => norm(x.full_name) === norm(newName));
        if (existing) s = existing;
        else {
          const role = ["sales", "service", "other"].includes(String(body?.role)) ? String(body?.role) : "sales";
          await env.DB.prepare("INSERT INTO staff (rooftop_key, full_name, role, aliases, created_at) VALUES (?,?,?,?,?)")
            .bind(r.rooftop_key, newName, role, "", nowIso()).run();
          s = await env.DB.prepare("SELECT * FROM staff WHERE rooftop_key = ? AND full_name = ? ORDER BY id DESC LIMIT 1").bind(r.rooftop_key, newName).first<Staff>();
          await rematch(env, r.rooftop_key);
        }
      } else {
        s = await env.DB.prepare("SELECT * FROM staff WHERE id = ?").bind(Number(body?.staff_id)).first<Staff>();
      }
      if (!s || s.rooftop_key !== r.rooftop_key) return fail("Pick someone from this store's roster.");
      const already = await env.DB.prepare("SELECT 1 AS x FROM mentions WHERE review_id = ? AND staff_id = ? AND match IN ('auto','manual')").bind(r.id, s.id).first();
      if (already) return fail(`${s.full_name} is already tagged on this review.`);
      await env.DB.prepare(`INSERT INTO mentions (review_id, rooftop_key, review_time, stars, name_raw, role_hint, sentiment, staff_id, match, tagged_by, tagged_at)
        VALUES (?,?,?,?,?,?,?,?, 'manual', ?, ?)`).bind(r.id, r.rooftop_key, r.create_time, r.stars, s.full_name, s.role, "neutral", s.id, user.email, nowIso()).run();
      await logEvent(env, r.id, user.email, "staff_tagged", `Added ${s.full_name}`);
      return json({ ok: true });
    }
    const m = await env.DB.prepare("SELECT * FROM mentions WHERE id = ?").bind(Number(body?.mention_id)).first<any>();
    if (!m || !canSee(user, m.rooftop_key)) return fail("Tag not found.", 404);
    if (op === "assign") {
      const s = await env.DB.prepare("SELECT * FROM staff WHERE id = ?").bind(Number(body?.staff_id)).first<Staff>();
      if (!s || s.rooftop_key !== m.rooftop_key) return fail("Pick someone from this store's roster.");
      await env.DB.prepare("UPDATE mentions SET staff_id = ?, match = 'manual', tagged_by = ?, tagged_at = ? WHERE id = ?").bind(s.id, user.email, nowIso(), m.id).run();
      await logEvent(env, m.review_id, user.email, "staff_tagged", `"${m.name_raw}" is ${s.full_name}`);
    } else if (op === "ignore") {
      await env.DB.prepare("UPDATE mentions SET staff_id = NULL, match = 'ignored', tagged_by = ?, tagged_at = ? WHERE id = ?").bind(user.email, nowIso(), m.id).run();
      await logEvent(env, m.review_id, user.email, "staff_tagged", `"${m.name_raw}" is not an employee`);
    } else if (op === "remove") {
      await env.DB.prepare("DELETE FROM mentions WHERE id = ?").bind(m.id).run();
      await logEvent(env, m.review_id, user.email, "staff_tagged", `Removed ${m.name_raw}`);
    } else return fail("Unknown tag action.");
    return json({ ok: true });
  }

  return fail("Not found.", 404);
}
