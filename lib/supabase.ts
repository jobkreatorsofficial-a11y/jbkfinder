// Thin server-side Supabase (PostgREST) helper. No SDK dependency: the app only
// needs a few REST calls, and the service-role key must never reach the browser,
// so every function here runs on the server via the Next API routes.
//
// Access model: RLS is on with no anon policies, so the service role (which
// bypasses RLS) is the only way in. Candidate rows carry PII and account rows
// carry live session cookies, so nothing is exposed to the anon key.

const URL = process.env.SUPABASE_URL || "";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

// Workflow candidate rows are string-keyed with mixed string/number values.
export type CandidateRow = Record<string, unknown>;

export interface RecruiterAccount {
  id: string;
  platform: string;
  label: string;
  cookie: string | null;
  csrf: string | null;
  extra: Record<string, string>;
  active: boolean;
  status: string;
  last_used_at: string | null;
  last_result_count: number | null;
  cookie_updated_at: string | null;
}

// Browser-facing account shape: the live cookie/csrf are stripped, replaced by a
// boolean so the UI can show whether a session is attached without leaking it.
export type AccountSummary = Omit<RecruiterAccount, "cookie" | "csrf"> & {
  hasCookie: boolean;
};

// A candidates-table record, as written by upsertCandidates.
export interface CandidateRecord {
  platform: string;
  candidate_id: string | null;
  dedupe_key: string;
  source_account: string | null;
  name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  match: number | null;
  number: string | null;
  contact_status: string | null;
  profile_link: string | null;
  role: string | null;
  client: string | null;
  sourced_at: string;
  data: CandidateRow;
}

export interface RunRecord {
  platform: string;
  job_title: string;
  client_name: string;
  location: string;
  candidate_count: number;
  revealed_count: number;
  top_candidate: string;
  top_score: number;
  page: number;
  accounts_used: string[];
  // Snapshot of the exact candidates this run returned, so a run can be
  // reopened later showing precisely what it found.
  candidates?: CandidateRow[];
  status?: string;
  note?: string;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(URL && SERVICE_KEY);
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: SERVICE_KEY,
    authorization: `Bearer ${SERVICE_KEY}`,
    "content-type": "application/json",
    ...extra,
  };
}

// One REST round-trip. Returns parsed JSON as unknown; callers assert the shape
// they expect at their own boundary (PostgREST responses are ours to trust).
async function req(path: string, init: RequestInit): Promise<unknown> {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
  }
  const res = await fetch(`${URL.replace(/\/$/, "")}/rest/v1/${path}`, init);
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`Supabase ${res.status}: ${text.slice(0, 300)}`);
  }
  return text.trim() ? JSON.parse(text) : null;
}

// ── recruiter_accounts ──────────────────────────────────────────────────────

export async function listAccounts(platform?: string): Promise<RecruiterAccount[]> {
  const q = new URLSearchParams({ select: "*", order: "label.asc" });
  if (platform) q.set("platform", `eq.${platform}`);
  const rows = await req(`recruiter_accounts?${q}`, { method: "GET", headers: headers() });
  return (rows as RecruiterAccount[]) || [];
}

// Active accounts that actually carry a cookie — the ones a run can fan out to.
export async function activeAccountsWithCookie(platform: string): Promise<RecruiterAccount[]> {
  const all = await listAccounts(platform);
  return all.filter((a) => a.active && a.cookie && a.cookie.trim());
}

interface TitleRow {
  title: string | null;
}

// Distinct candidate titles already sourced for a platform that match the query,
// so the Job Title autocomplete reflects real portal vocabulary we've seen.
export async function suggestTitles(platform: string, query: string, limit = 8): Promise<string[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const params = new URLSearchParams({
    select: "title",
    platform: `eq.${platform}`,
    title: `ilike.*${q}*`,
    limit: "120",
  });
  const rows = (await req(`candidates?${params}`, { method: "GET", headers: headers() })) as
    | TitleRow[]
    | null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rows || []) {
    let t = String(r.title || "").replace(/\s+/g, " ").trim();
    if (!t) continue;
    t = t.split(/\s+[-–]\s+/)[0].trim(); // drop "- Company" / "– Company" suffix
    if (t.length > 60) t = t.slice(0, 60).trim();
    if (t.length < 2) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

export async function upsertAccountCookie(
  platform: string,
  label: string,
  cookie: string,
  csrf: string | null
): Promise<void> {
  const row = {
    platform,
    label,
    cookie,
    csrf,
    status: "unknown",
    active: true, // pasting a fresh cookie means this login should be used
    cookie_updated_at: new Date().toISOString(),
  };
  await req(`recruiter_accounts?on_conflict=platform,label`, {
    method: "POST",
    headers: headers({ prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify(row),
  });
}

export async function setAccountActive(id: string, active: boolean): Promise<void> {
  await req(`recruiter_accounts?id=eq.${id}`, {
    method: "PATCH",
    headers: headers({ prefer: "return=minimal" }),
    body: JSON.stringify({ active }),
  });
}

export async function markAccountUsed(
  id: string,
  status: string,
  resultCount: number
): Promise<void> {
  await req(`recruiter_accounts?id=eq.${id}`, {
    method: "PATCH",
    headers: headers({ prefer: "return=minimal" }),
    body: JSON.stringify({
      status,
      last_used_at: new Date().toISOString(),
      last_result_count: resultCount,
    }),
  }).catch(() => undefined);
}

// ── candidates ──────────────────────────────────────────────────────────────

const COL: Record<string, string[]> = {
  candidateId: ["Candidate ID", "CandidateID", "Id"],
  name: ["Name", "Candidate Name", "Full Name"],
  title: ["Title", "Designation", "Current Title"],
  company: ["Company", "Current Company", "Employer"],
  location: ["Location", "City", "Current Location"],
  match: ["Match %", "Match", "Score"],
  number: ["Number", "Phone", "Mobile"],
  contact: ["Contact Status", "Contact?", "Contact"],
  link: ["Profile Link", "Profile URL", "Profile", "Link"],
  role: ["Role"],
  client: ["Client"],
  sourcedAt: ["Sourced At", "SourcedAt", "Date"],
};

function pick(row: CandidateRow, keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return "";
}

// Maps a workflow candidate row to a candidates record. Keeps the full row in
// `data` so nothing is lost and the dashboard can read any column. The dedupe
// key is the Candidate ID, falling back to name|number when a row lacks one.
export function toCandidateRecord(
  platform: string,
  sourceAccount: string,
  row: CandidateRow
): CandidateRecord {
  const cid = pick(row, COL.candidateId);
  const sourcedAtRaw = pick(row, COL.sourcedAt);
  const sourcedAt =
    sourcedAtRaw && !Number.isNaN(Date.parse(sourcedAtRaw))
      ? new Date(sourcedAtRaw).toISOString()
      : new Date().toISOString();
  const matchRaw = Number(pick(row, COL.match));
  return {
    platform,
    candidate_id: cid || null,
    dedupe_key: cid || `${pick(row, COL.name).toLowerCase()}|${pick(row, COL.number)}`,
    source_account: sourceAccount || null,
    name: pick(row, COL.name) || null,
    title: pick(row, COL.title) || null,
    company: pick(row, COL.company) || null,
    location: pick(row, COL.location) || null,
    match: Number.isFinite(matchRaw) ? Math.round(matchRaw) : null,
    number: pick(row, COL.number) || null,
    contact_status: pick(row, COL.contact) || null,
    profile_link: pick(row, COL.link) || null,
    role: pick(row, COL.role) || null,
    client: pick(row, COL.client) || null,
    sourced_at: sourcedAt,
    data: row,
  };
}

// Upsert candidate rows, newest data winning on conflict. Duplicates within the
// batch are collapsed first so PostgREST does not reject the upsert for touching
// one row twice.
export async function upsertCandidates(
  platform: string,
  sourceAccount: string,
  rows: CandidateRow[]
): Promise<number> {
  const byKey = new Map<string, CandidateRecord>();
  for (const r of rows) {
    const rec = toCandidateRecord(platform, sourceAccount, r);
    byKey.set(rec.dedupe_key, rec);
  }
  const unique = Array.from(byKey.values());
  if (!unique.length) return 0;
  await req(`candidates?on_conflict=platform,dedupe_key`, {
    method: "POST",
    headers: headers({ prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify(unique),
  });
  return unique.length;
}

interface CandidateReadRow {
  data: CandidateRow | null;
  source_account: string | null;
}

// ── the workflow's own store ─────────────────────────────────────────────────
//
// Two stores ended up holding the same work. The console writes `candidates`
// and `runs` from the API route, after the sourcing request returns. The n8n
// workflows write `jbk_candidates` and `jbk_runs` themselves, as the last step
// of the run. Only the first was ever read here, and it is the fragile one: it
// is written after the HTTP round trip, so it only survives if the request does.
//
// On 29 Dec a Shine run found 149 candidates in 297 seconds against a 300
// second maxDuration. The function was killed before it could store any of
// them. The workflow had already saved all 149 to its own tables, with richer
// data than the console keeps — eligibility, quality score, and the per
// candidate "confirm on the call" notes — and the console showed nothing, with
// a run history whose newest entry was two hours stale.
//
// So read both and merge. The workflow's copy is the durable one: it is written
// by the process that did the work, before anything has to travel anywhere.

interface WorkflowCandidateRow {
  candidate_id: string | null;
  name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  experience_years: number | null;
  current_salary_lpa: number | null;
  match_percent: number | null;
  mobile: string | null;
  contact_status: string | null;
  profile_link: string | null;
  eligibility: string | null;
  fit_reason: string | null;
  pitch: string | null;
  fail_reasons: string | null;
  verify_on_call: string | null;
  quality_score: number | null;
  updated_at: string | null;
  client_name: string | null;
}

function workflowRowToCandidate(r: WorkflowCandidateRow): CandidateRow {
  const num = (v: number | null) => (v === null || v === undefined ? "" : String(v));
  // "Why" is one line: the pitch when the candidate cleared the gate, the first
  // fail reason when they did not. Fall back to the stored fit reason.
  const why =
    (r.pitch && r.pitch.trim()) ||
    (r.fail_reasons && r.fail_reasons.split("|")[0].trim()) ||
    (r.fit_reason && r.fit_reason.trim()) ||
    "";
  return {
    _account: "",
    "Candidate ID": String(r.candidate_id ?? ""),
    Name: String(r.name ?? ""),
    Title: String(r.title ?? ""),
    Company: String(r.company ?? ""),
    Location: String(r.location ?? ""),
    "Experience (yrs)": num(r.experience_years),
    "Current Salary (LPA)": num(r.current_salary_lpa),
    "Match %": num(r.match_percent),
    Number: String(r.mobile ?? ""),
    "Contact Status": String(r.contact_status ?? ""),
    "Profile Link": String(r.profile_link ?? ""),
    Eligibility: String(r.eligibility ?? ""),
    Why: why,
    // The gate's own words on what a portal profile could not confirm. These
    // are the questions to ask on the call, so they belong on the row.
    Evidence: String(r.verify_on_call ?? ""),
    Quality: num(r.quality_score),
    "Sourced At": String(r.updated_at ?? ""),
    // Carried so the client scoping below can see it.
    Client: String(r.client_name ?? ""),
  };
}

export async function getWorkflowCandidates(
  platform: string,
  sinceIso?: string,
  client?: string
): Promise<CandidateRow[]> {
  // jbk_candidates stores the portal's display name ("Shine"), the console uses
  // the lowercase id. Match case-insensitively rather than assuming either.
  const q = new URLSearchParams({
    select:
      "candidate_id,name,title,company,location,experience_years,current_salary_lpa,match_percent,mobile,contact_status,profile_link,eligibility,fit_reason,pitch,fail_reasons,verify_on_call,quality_score,updated_at,client_name",
    source: `ilike.${platform}`,
    order: "updated_at.desc",
    // PostgREST caps a response at 1000 rows. Newest first, so if this table
    // ever outgrows the cap the rows lost are the oldest, not a random slice.
    limit: "1000",
  });
  if (sinceIso) q.set("updated_at", `gte.${sinceIso}`);
  try {
    const rows = (await req(`jbk_candidates?${q}`, {
      method: "GET",
      headers: headers(),
    })) as WorkflowCandidateRow[];
    return (rows || []).map(workflowRowToCandidate);
  } catch {
    // The console still works off its own store if this table is absent.
    return [];
  }
}

// Read candidates back for the dashboard. Returns the stored `data` blob merged
// with the source account, so the dashboard's column logic works unchanged.
// PostgREST caps a single response at 1000 rows, so this pages through with the
// Range header until every stored candidate is pulled (Foundit alone exceeds 1k).
// Candidate rows carry the client they were sourced for, but the spelling
// drifts across five months of runs: "UNIVO Education", "Univo Education",
// "Unext ", "Unext". Compare on a squashed form so those all meet.
function clientKey(v: unknown): string {
  return String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function matchesClient(row: CandidateRow, want: string): boolean {
  const have = clientKey(row["Client"] ?? row["Client Name"] ?? row["Role"] ?? "");
  if (!have) return false;
  // "Univo" should find "Univo Education", and the reverse, without "Unext"
  // ever matching "Unext Learning"'s neighbours by accident.
  return have === want || have.startsWith(`${want} `) || want.startsWith(`${have} `);
}

export async function getCandidates(
  platform: string,
  sinceIso?: string,
  client?: string
): Promise<CandidateRow[]> {
  const q = new URLSearchParams({
    select: "data,source_account,sourced_at",
    platform: `eq.${platform}`,
    order: "sourced_at.desc",
  });
  if (sinceIso) q.set("sourced_at", `gte.${sinceIso}`);

  const PAGE = 1000;
  // Only the fields the dashboard table renders — dropping bulky blobs (skills,
  // resume summary, etc.) keeps the payload small enough to load thousands of rows.
  const KEEP = new Set([
    "Candidate ID", "CandidateID", "Id", "Name", "Full Name", "Title", "Designation",
    "Current Title", "Company", "Current Company", "Employer", "Location", "City",
    "Current Location", "Experience (yrs)", "Experience", "Total Experience",
    "Experience Years", "Current Salary (LPA)", "Salary (LPA)", "Salary", "CTC", "Age",
    "Match %", "Match", "Score", "Number", "Phone", "Mobile", "Contact Status",
    "Contact?", "Contactable", "Contact", "Profile Link", "Profile URL", "Profile",
    "Link", "Role", "Client", "Sourced At", "SourcedAt", "Date", "Local", "Rank", "Reveal",
  ]);
  const out: CandidateRow[] = [];
  for (let from = 0; from <= 20000; from += PAGE) {
    const to = from + PAGE - 1;
    const res = await fetch(`${URL.replace(/\/$/, "")}/rest/v1/candidates?${q}`, {
      method: "GET",
      headers: headers({ "Range-Unit": "items", Range: `${from}-${to}` }),
    });
    if (!res.ok) {
      throw new Error(`Supabase ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    }
    const text = await res.text();
    const rows = (text.trim() ? JSON.parse(text) : []) as CandidateReadRow[];
    for (const r of rows) {
      const d = r.data || {};
      const slim: CandidateRow = { _account: r.source_account || "" };
      for (const k in d) if (KEEP.has(k)) slim[k] = d[k];
      out.push(slim);
    }
    if (rows.length < PAGE) break;
  }

  // Merge in whatever the workflow stored itself. Anything the console already
  // holds wins on identity, so a candidate seen twice is shown once; the rest
  // are runs the console never managed to record.
  const fromWorkflow = await getWorkflowCandidates(platform, sinceIso, client);
  if (fromWorkflow.length) {
    const seen = new Set(
      out
        .map((c) => String(c["Candidate ID"] ?? c["CandidateID"] ?? c["Id"] ?? "").trim())
        .filter(Boolean)
    );
    for (const c of fromWorkflow) {
      const id = String(c["Candidate ID"] ?? "").trim();
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      out.push(c);
    }
  }

  // Scope to one client when asked. Without this the console filters by
  // platform alone, so every candidate ever pulled on this portal shows against
  // every JD forever: on 29 Dec the Shine view held 798 rows across 13 different
  // jobs going back to 1 August, including a run called PAGE TEST, and a
  // counsellor search came back showing Power Apps developers and accounts
  // assistants left over from other clients.
  if (client && clientKey(client)) {
    const want = clientKey(client);
    return out.filter((c) => matchesClient(c, want));
  }
  return out;
}

// ── runs ────────────────────────────────────────────────────────────────────

export async function insertRun(run: RunRecord): Promise<void> {
  await req(`runs`, {
    method: "POST",
    headers: headers({ prefer: "return=minimal" }),
    body: JSON.stringify(run),
  }).catch(() => undefined);
}

export async function listRuns(platform?: string): Promise<Record<string, unknown>[]> {
  // Exclude the candidates snapshot from the list to keep the payload light;
  // it is fetched per-run on demand by getRunCandidates.
  const q = new URLSearchParams({
    select: "id,platform,job_title,client_name,location,candidate_count,revealed_count,top_candidate,top_score,page,accounts_used,created_at,status,note",
    order: "created_at.desc",
    limit: "100",
  });
  if (platform) q.set("platform", `eq.${platform}`);
  const rows = ((await req(`runs?${q}`, { method: "GET", headers: headers() })) ||
    []) as Record<string, unknown>[];

  // Same story as the candidates: the console's own log only records a run if
  // the request survived, so the longest runs — the ones that found the most —
  // are exactly the ones missing from it. Merge the workflow's log, which is
  // written by the run itself.
  const wq = new URLSearchParams({
    select:
      "id,source,job_title,client_name,location,candidates_found,with_numbers,revealed,status,message,ran_at,pages_fetched,eligible_count,scored_count",
    order: "ran_at.desc",
    limit: "100",
  });
  if (platform) wq.set("source", `ilike.${platform}`);
  let wrows: Record<string, unknown>[] = [];
  try {
    wrows = ((await req(`jbk_runs?${wq}`, { method: "GET", headers: headers() })) ||
      []) as Record<string, unknown>[];
  } catch {
    wrows = [];
  }

  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const mapped = wrows.map((r) => {
    const found = n(r.candidates_found);
    const eligible = n(r.eligible_count);
    const scored = n(r.scored_count);
    // The console shows one line of context per run. Say what the run actually
    // produced rather than naming a "top candidate" this table does not store.
    const summary = found
      ? `${eligible} eligible, ${scored} scored, ${n(r.with_numbers)} with numbers`
      : String(r.message ?? "").slice(0, 200) || "nothing returned";
    return {
      id: `wf-${String(r.id)}`,
      platform: String(r.source ?? "").toLowerCase(),
      job_title: String(r.job_title ?? ""),
      client_name: String(r.client_name ?? ""),
      location: String(r.location ?? ""),
      candidate_count: found,
      revealed_count: n(r.revealed),
      top_candidate: summary,
      top_score: 0,
      page: n(r.pages_fetched) || 1,
      accounts_used: [],
      created_at: String(r.ran_at ?? ""),
      status: String(r.status ?? "") === "ok" ? "ok" : "failed",
      note: String(r.message ?? "").slice(0, 300),
      // No stored snapshot, so the drill-down falls back to candidates sourced
      // around the same time, the same way pre-snapshot console runs do.
      _fromWorkflow: true,
    } as Record<string, unknown>;
  });

  // A run recorded in both logs appears once. Match on platform plus a one
  // minute window, since the two are written seconds apart by different steps,
  // and keep the workflow's numbers: it counted before anything was dropped.
  const consoleKept = rows.filter((c) => {
    const ct = Date.parse(String(c.created_at ?? ""));
    if (!Number.isFinite(ct)) return true;
    return !mapped.some((w) => {
      if (String(w.platform) !== String(c.platform ?? "").toLowerCase()) return false;
      const wt = Date.parse(String(w.created_at ?? ""));
      return Number.isFinite(wt) && Math.abs(wt - ct) < 60_000;
    });
  });

  return [...mapped, ...consoleKept]
    .sort((a, b) => Date.parse(String(b.created_at ?? "")) - Date.parse(String(a.created_at ?? "")))
    .slice(0, 100);
}

interface RunSnapshotRow {
  candidates: CandidateRow[] | null;
  platform: string;
  created_at: string;
}

interface CandidateAtTimeRow {
  data: CandidateRow | null;
  source_account: string | null;
}

// The exact candidates a run produced. New runs carry a stored snapshot; older
// runs (recorded before snapshots) fall back to candidates sourced on the same
// platform within a few minutes of the run.
export async function getRunCandidates(id: string): Promise<CandidateRow[]> {
  const q = new URLSearchParams({
    select: "candidates,platform,created_at",
    id: `eq.${id}`,
    limit: "1",
  });
  const rows = (await req(`runs?${q}`, { method: "GET", headers: headers() })) as
    | RunSnapshotRow[]
    | null;
  const run = rows && rows[0];
  if (!run) return [];
  if (Array.isArray(run.candidates) && run.candidates.length) return run.candidates;

  const t = Date.parse(run.created_at);
  if (Number.isNaN(t)) return [];
  const cq = new URLSearchParams({
    select: "data,source_account",
    platform: `eq.${run.platform}`,
    order: "sourced_at.desc",
    limit: "1000",
  });
  cq.append("sourced_at", `gte.${new Date(t - 3 * 60000).toISOString()}`);
  cq.append("sourced_at", `lte.${new Date(t + 3 * 60000).toISOString()}`);
  const crows = (await req(`candidates?${cq}`, { method: "GET", headers: headers() })) as
    | CandidateAtTimeRow[]
    | null;
  return (crows || []).map((r) => ({ ...(r.data || {}), _account: r.source_account || "" }));
}
