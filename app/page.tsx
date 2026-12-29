"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  PHONE_NOTICE,
  PLATFORMS,
  PLATFORM_IDS,
  type CredentialField,
  type Platform,
  type PlatformId,
} from "@/lib/platforms";
import {
  appendRun,
  clearRunHistory,
  newRunId,
  readRunHistory,
  type RunEntry,
} from "@/lib/runHistory";
import type { AccountSummary } from "@/lib/supabase";
import type { RoleSuggestion } from "@/lib/roleSuggest";
import dynamic from "next/dynamic";
import type { LottieProps } from "lottie-react";
import livePulse from "@/lib/anim/live-pulse.json";

// lottie-react touches the DOM, so load it client-side only.
const Lottie = dynamic<LottieProps>(
  () => import("lottie-react").then((m) => m.Lottie),
  { ssr: false }
);

type Candidate = Record<string, string>;

const PAGE_SIZE = 25;

// Windowed page numbers for the candidate pager (e.g. 1 … 4 5 6 … 45).
function pageWindow(cur: number, count: number): (number | "ellipsis")[] {
  if (count <= 7) return Array.from({ length: count }, (_, i) => i + 1);
  const out: (number | "ellipsis")[] = [1];
  const lo = Math.max(2, cur - 1);
  const hi = Math.min(count - 1, cur + 1);
  if (lo > 2) out.push("ellipsis");
  for (let p = lo; p <= hi; p++) out.push(p);
  if (hi < count - 1) out.push("ellipsis");
  out.push(count);
  return out;
}

const COUNTS = ["25", "40", "80", "100", "120", "150"];
const FETCH_PAGE = 42; // Foundit/Apna return ~42 per search page; larger counts walk deeper.
const POLL_INTERVAL_MS = 3000;
const MAX_TICKS = 45; // roughly 135 seconds
const REFRESH_MS = 15000;

// Eases a displayed number toward its target so the stat cards "count up"
// whenever the underlying data changes on a live refresh.
function useCountUp(target: number, ms = 650): number {
  const [val, setVal] = useState(target);
  const ref = useRef(target);
  useEffect(() => {
    const from = ref.current;
    const to = target;
    if (from === to) return;
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      const eased = 1 - Math.pow(1 - t, 3);
      const cur = Math.round(from + (to - from) * eased);
      ref.current = cur;
      setVal(cur);
      if (t < 1) raf = requestAnimationFrame(step);
      else {
        ref.current = to;
        setVal(to);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return val;
}

function RefreshIcon() {
  return (
    <svg
      className="refresh-ico"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

// Green "live" pill with a Lottie radar-ping — signals the data auto-refreshes.
function LiveBadge() {
  return (
    <span className="live-badge" title="Live — data refreshes automatically">
      <span className="live-lottie">
        <Lottie src={livePulse} loop autoplay />
      </span>
      Live
    </span>
  );
}

interface FormState {
  jobTitle: string;
  jobDescription: string;
  requiredSkills: string;
  location: string;
  strictLocation: boolean;
  minExperience: string;
  maxExperience: string;
  minSalary: string;
  maxSalary: string;
  minAge: string;
  maxAge: string;
  page: string;
  revealCount: string;
  revealAll: boolean;
  candidateCount: string;
  clientName: string;
  recipientEmail: string;
  sheetUrl: string;
  keywordOverride: string;
  credentials: Record<string, string>;
  jdMode: "paste" | "upload";
  pdfName: string;
  pdfBusy: boolean;
  // Match rules. These drive the eligibility gate and the quality engine in
  // n8n. Blank means "use the workflow's own default", so leaving the whole
  // block alone behaves exactly as before.
  roleFamily: string;
  roleExclude: string;
  qualification: string;
  maxNoticeDays: string;
  qualityThreshold: string;
  maxKeywords: string;
  searchScope: string;
  resultsPerPage: string;
  scoreCap: string;
  allowNear: boolean;
}

// The role subtypes the match engine knows. Picking one is what stops a field
// sales CV passing an inside sales JD: the engine holds the include and
// exclude title lists for each, so only the key travels.
// Vocabulary presets sent with the request as roleInclude / roleExclude.
//
// The shared match engine knows inside sales, field sales, support and so on,
// but has no counsellor vocabulary at all. On a live Univo Education run on
// 29 Dec 2026 that meant an Academic Counsellor at Unacademy could never reach
// a pass verdict: the title matched nothing, the gate returned "near", and the
// whole shortlist rested on "Include near misses" being left switched on.
//
// The engine already prefers a per-request include/exclude list over its own
// family defaults, so shipping the vocabulary from here fixes Shine, Apna and
// Foundit at once without touching the engine.
//
// Note the family sent for counselling is deliberately inside_sales, not a new
// key. The engine downgrades a title to "near" only when the title's family
// matches the requested one; an unknown key makes every plain Inside Sales
// Executive fail outright, and those people are worth reading. Counselling is
// inside sales by mode, so inside_sales is the honest parent here.
const ROLE_PRESETS: Record<string, { family: string; include: string[]; exclude: string[] }> = {
  edtech_counsellor: {
    family: "inside_sales",
    include: [
      "admission counsellor", "admission counselor", "admissions counsellor",
      "academic counsellor", "academic counselor", "education counsellor",
      "education counselor", "educational counsellor", "career counsellor",
      "career counselor", "enrollment counsellor", "enrolment counsellor",
      "admission advisor", "admission adviser", "academic advisor", "education advisor",
      "learning consultant", "program advisor", "programme advisor", "course advisor",
      "admission executive", "admission officer", "admission associate",
      "student counsellor", "student counselor", "counsellor", "counselor",
      "edtech sales", "education sales", "academic consultant", "admission consultant",
      "business development associate", "bda",
    ],
    exclude: [
      // In India "counsellor" means a school or clinical psychologist far more
      // often than an admissions salesperson. Without these, an unfiltered
      // search returns School Counselor PGT Psychology and Counselor cum Warden.
      "school counsellor", "school counselor", "clinical", "clinical psychologist",
      "psychologist", "psychology", "psychotherapist", "therapist", "mental health",
      "guidance counsellor", "guidance counselor", "wellness", "rehabilitation",
      "special educator", "child counsellor", "marriage counsellor",
      // Teaching is not selling.
      "faculty", "teacher", "lecturer", "professor", "tutor", "trainer", "instructor",
      "warden", "pgt", "tgt", "prt", "principal",
      // Not desk based.
      "field sales", "feet on street", "counter sales", "channel sales", "territory sales",
    ],
  },
};

const ROLE_FAMILIES: { key: string; label: string }[] = [
  { key: "", label: "Let the AI decide from the JD" },
  { key: "inside_sales", label: "Inside sales / telecalling" },
  { key: "edtech_counsellor", label: "Admission / academic counselling (edtech)" },
  { key: "field_sales", label: "Field sales / feet on street" },
  { key: "counter_sales", label: "Counter / showroom sales" },
  { key: "channel_sales", label: "Channel / distributor sales" },
  { key: "hr_recruiter", label: "Recruitment / talent acquisition" },
  { key: "hr_generalist", label: "HR generalist / payroll" },
  { key: "customer_support", label: "Customer support / BPO" },
  { key: "accounts_finance", label: "Accounts / finance" },
  { key: "operations", label: "Operations / supply chain" },
  { key: "marketing", label: "Marketing" },
  { key: "tech", label: "Technology" },
];

interface RunState {
  running: boolean;
  formErr: string;
  // The webhook now holds the connection open while the workflow runs, so a
  // request can be in flight for up to 30 seconds before candidates land.
  submitting: boolean;
  justAccepted: boolean;
  loadingResults: boolean;
  pollLeft: number;
  runStartedAt: number;
  latestOnly: boolean;
  timedOut: boolean;
}

type ByPlatform<T> = Record<PlatformId, T>;

function blankForm(platform: Platform): FormState {
  const credentials: Record<string, string> = {};
  for (const c of platform.credentials) credentials[c.name] = c.defaultValue || "";
  return {
    jobTitle: "",
    jobDescription: "",
    requiredSkills: "",
    location: "",
    strictLocation: true,
    minExperience: "",
    maxExperience: "",
    minSalary: "",
    maxSalary: "",
    minAge: "",
    maxAge: "",
    page: "1",
    revealCount: platform.id === "apna" ? "0" : "20",
    revealAll: true,
    candidateCount: "40",
    clientName: "",
    recipientEmail: "",
    sheetUrl: "",
    keywordOverride: "",
    credentials,
    jdMode: "paste",
    pdfName: "",
    pdfBusy: false,
    roleFamily: "",
    roleExclude: "",
    qualification: "",
    maxNoticeDays: "",
    qualityThreshold: "",
    maxKeywords: "",
    // Profile Title by default. Full Profile matches the words anywhere in a
    // CV, which is how a recruiter who has HIRED counsellors comes back on a
    // search for counsellors.
    searchScope: "4",
    resultsPerPage: "160",
    scoreCap: "",
    allowNear: true,
  };
}

function blankRunState(): RunState {
  return {
    running: false,
    formErr: "",
    submitting: false,
    justAccepted: false,
    loadingResults: false,
    pollLeft: 0,
    runStartedAt: 0,
    latestOnly: false,
    timedOut: false,
  };
}

function initialBy<T>(make: (id: PlatformId) => T): ByPlatform<T> {
  return {
    shine: make("shine"),
    foundit: make("foundit"),
    apna: make("apna"),
  };
}

function matchColor(pct: number) {
  if (pct >= 70) return "#2E9E6B";
  if (pct >= 50) return "#F0A24B";
  return "#9AA3C0";
}

// Column names drift a little between the three workflow sheets, so read the
// first header that actually carries a value.
function pick(row: Candidate, keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return "";
}

const COL = {
  priority: ["Priority"],
  name: ["Name", "Candidate Name", "Full Name"],
  title: ["Title", "Designation", "Current Title", "Current Designation"],
  company: ["Company", "Current Company", "Employer"],
  location: ["Location", "City", "Current Location"],
  experience: ["Experience (yrs)", "Experience", "Total Experience", "Experience Years"],
  salary: ["Current Salary (LPA)", "Current Salary", "Salary (LPA)", "Salary", "CTC"],
  match: ["Match %", "Match", "Score"],
  number: ["Number", "Phone", "Mobile"],
  contact: ["Contact Status", "Contact?", "Contact", "Contactable"],
  link: ["Profile Link", "Profile URL", "Profile", "Link"],
  sourcedAt: ["Sourced At", "SourcedAt", "Date"],
  candidateId: ["Candidate ID", "CandidateID", "Id"],
  // The match engine's verdict. "Why" is the one-line reason a candidate is
  // ranked where they are: the pitch when they cleared the gate, the first
  // fail reason when they did not. "Evidence" holds the per-dimension quotes
  // behind the score, shown on hover rather than taking a column.
  why: ["Why", "Fit Reason", "Reason"],
  evidence: ["Evidence"],
  eligibility: ["Eligibility"],
  // The engine's own 0-100 read on the candidate, with cited evidence behind
  // it. Far better at separating a real counsellor from a generic inside sales
  // CV than keyword match, which only knows whether words appeared.
  quality: ["Quality", "Quality Score"],
};

const CLUSTERS: Record<string, string[]> = {
  "Delhi NCR": [
    "greater noida",
    "noida",
    "new delhi",
    "delhi",
    "gurugram",
    "gurgaon",
    "ghaziabad",
    "faridabad",
  ],
  "Mumbai MMR": ["navi mumbai", "mumbai", "thane", "andheri"],
  Bengaluru: ["bengaluru", "bangalore"],
  Pune: ["pune"],
  Hyderabad: ["hyderabad", "secunderabad"],
  Chennai: ["chennai"],
  Kolkata: ["kolkata"],
  Ahmedabad: ["ahmedabad"],
};

function targetCluster(loc: string) {
  const hay = String(loc || "").toLowerCase();
  let best = "";
  let bestLen = 0;
  for (const name of Object.keys(CLUSTERS)) {
    for (const city of CLUSTERS[name]) {
      if (hay.includes(city) && city.length > bestLen) {
        best = name;
        bestLen = city.length;
      }
    }
  }
  return best;
}

// "Contact Status" is the key the workflows send now; older sheet rows carried
// a plain yes/no column. Both mean the number is in hand.
const CONTACT_READY = ["yes", "revealed", "unlocked"];
function contactReady(value: string) {
  return CONTACT_READY.includes(String(value || "").trim().toLowerCase());
}

// A run entry for the local history. The response array is already rank
// ordered, so the first row is the top candidate.
function buildRunEntry(
  id: PlatformId,
  f: FormState,
  rows: Candidate[],
  page: number
): RunEntry {
  const top = rows[0];
  return {
    id: newRunId(),
    platform: id,
    timestamp: new Date().toISOString(),
    jobTitle: f.jobTitle.trim(),
    clientName: f.clientName.trim(),
    location: f.location.trim(),
    candidateCount: rows.length,
    revealedCount: rows.filter(
      (c) => String(c["Contact Status"] || "").trim().toLowerCase() === "revealed"
    ).length,
    topCandidate: top ? pick(top, COL.name) : "",
    topScore: top ? Number(pick(top, COL.match) || 0) : 0,
    page,
  };
}

function tsOf(c: Candidate) {
  const t = Date.parse(pick(c, COL.sourcedAt));
  return Number.isNaN(t) ? 0 : t;
}

// The page field is free text; fall back to the first page on anything odd.
function pageOf(f: FormState) {
  const p = parseInt(f.page, 10);
  return Number.isFinite(p) && p > 0 ? p : 1;
}

function csrfFromCookie(cookie: string) {
  const m = String(cookie || "").match(/csrftoken=([^;\s]+)/);
  return m ? m[1] : "";
}

export default function Page() {
  const [active, setActive] = useState<PlatformId>("shine");
  const [forms, setForms] = useState<ByPlatform<FormState>>(() =>
    initialBy((id) => blankForm(PLATFORMS[id]))
  );
  const [runState, setRunState] = useState<ByPlatform<RunState>>(() => initialBy(blankRunState));
  const [results, setResults] = useState<ByPlatform<Candidate[]>>(() => initialBy(() => []));
  const [runs, setRuns] = useState<RunEntry[]>([]);
  const [runFilter, setRunFilter] = useState<"all" | PlatformId>("all");
  const [view, setView] = useState<"results" | "runs">("results");
  const [copiedKey, setCopiedKey] = useState("");
  // Recruiter verdicts, keyed source|candidateId. Held locally so a judged row
  // shows its verdict straight away; the database is the real record.
  const [verdicts, setVerdicts] = useState<Record<string, "good" | "bad" | "saving" | "error">>({});
  const [refreshing, setRefreshing] = useState(false);
  const [resultsPage, setResultsPage] = useState(1);
  const [titleSuggests, setTitleSuggests] = useState<RoleSuggestion[]>([]);
  const [titleOpen, setTitleOpen] = useState(false);
  const suggestTimer = useRef<number | null>(null);

  // A run opened from history: shows the exact candidates that run returned.
  const [selectedRun, setSelectedRun] = useState<{
    entry: RunEntry;
    candidates: Candidate[];
    loading: boolean;
  } | null>(null);

  const openRun = useCallback(async (entry: RunEntry) => {
    setSelectedRun({ entry, candidates: [], loading: true });
    try {
      const r = await fetch(`/api/runs?id=${encodeURIComponent(entry.id)}`);
      const d = await r.json();
      setSelectedRun({ entry, candidates: (d.candidates || []) as Candidate[], loading: false });
    } catch {
      setSelectedRun({ entry, candidates: [], loading: false });
    }
  }, []);

  // Recruiter logins for the active platform, loaded from the account registry.
  const [accounts, setAccounts] = useState<ByPlatform<AccountSummary[]>>(() =>
    initialBy<AccountSummary[]>(() => [])
  );
  const [cookieDraft, setCookieDraft] = useState<Record<string, string>>({});
  const [acctBusy, setAcctBusy] = useState(false);
  const [acctMsg, setAcctMsg] = useState("");

  const fileRef = useRef<HTMLInputElement>(null);
  // One poll timer per platform, so a Shine run keeps polling while the
  // recruiter works on the Apna tab.
  const pollTimers = useRef<Partial<Record<PlatformId, ReturnType<typeof setInterval>>>>({});
  // Every Candidate ID seen on this platform this session. The results table
  // only holds the latest run, so excludeIds is built from here instead.
  const seenIds = useRef<ByPlatform<Set<string>>>(initialBy(() => new Set<string>()));

  const platform = PLATFORMS[active];
  const form = forms[active];
  const run = runState[active];
  const candidates = results[active];

  const rememberIds = useCallback((id: PlatformId, rows: Candidate[]) => {
    const set = seenIds.current[id];
    for (const c of rows) {
      const cid = pick(c, COL.candidateId);
      if (cid) set.add(cid);
    }
  }, []);

  const patchForm = useCallback((id: PlatformId, patch: Partial<FormState>) => {
    setForms((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }, []);

  const patchRun = useCallback((id: PlatformId, patch: Partial<RunState>) => {
    setRunState((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }, []);

  const setCredential = useCallback(
    (id: PlatformId, name: string, value: string) => {
      setForms((prev) => {
        const next = { ...prev[id].credentials, [name]: value };
        // Shine only: the CSRF field fills itself out of the pasted cookie.
        if (id === "shine" && name === "shineCookie" && !String(next.shineCsrf || "").trim()) {
          const derived = csrfFromCookie(value);
          if (derived) next.shineCsrf = derived;
        }
        return { ...prev, [id]: { ...prev[id], credentials: next } };
      });
    },
    []
  );

  const loadResults = useCallback(
    async (id: PlatformId, url: string, client?: string): Promise<Candidate[]> => {
    try {
      const r = await fetch(`/api/results?platform=${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Scoping to the client is what keeps five months of other people's
        // candidates out of this JD's results.
        body: JSON.stringify({ sheetUrl: url, platform: id, client: client || "" }),
      });
      const d = await r.json();
      if (d.ok) {
        const rows = (d.candidates || []) as Candidate[];
        // Without a service account the sheet always reads as empty; do not let
        // that wipe candidates the webhook already returned.
        if (d.configured !== false) setResults((prev) => ({ ...prev, [id]: rows }));
        rememberIds(id, rows);
        return rows;
      }
    } catch {
      // A failed poll tick is not fatal; the next tick tries again.
    }
    return [];
  },
  [rememberIds]
);

  // Run history is shared across recruiters via Supabase now, not localStorage.
  const loadRuns = useCallback(async () => {
    try {
      const r = await fetch("/api/runs", { cache: "no-store" });
      const d = await r.json();
      if (d.ok && Array.isArray(d.runs)) {
        setRuns(
          d.runs.map((x: Record<string, unknown>): RunEntry => ({
            id: String(x.id ?? ""),
            platform: (x.platform as PlatformId) ?? "shine",
            timestamp: String(x.created_at ?? new Date().toISOString()),
            jobTitle: String(x.job_title ?? ""),
            clientName: String(x.client_name ?? ""),
            location: String(x.location ?? ""),
            candidateCount: Number(x.candidate_count ?? 0),
            revealedCount: Number(x.revealed_count ?? 0),
            topCandidate: String(x.top_candidate ?? ""),
            topScore: Number(x.top_score ?? 0),
            page: Number(x.page ?? 1),
            status: typeof x.status === "string" ? x.status : "ok",
            note: typeof x.note === "string" ? x.note : "",
          }))
        );
      }
    } catch {
      // History is a convenience; a failed load is not fatal.
    }
  }, []);

  const fetchAccounts = useCallback(async (id: PlatformId) => {
    try {
      const r = await fetch(`/api/accounts?platform=${id}`);
      const d = await r.json();
      if (d.ok && Array.isArray(d.accounts)) {
        setAccounts((prev) => ({ ...prev, [id]: d.accounts as AccountSummary[] }));
      }
    } catch {
      // Leave the current list in place on a failed refresh.
    }
  }, []);

  const saveCookie = useCallback(
    async (id: PlatformId, label: string) => {
      const key = `${id}:${label}`;
      const cookie = (cookieDraft[key] || "").trim();
      if (!cookie) return;
      setAcctBusy(true);
      setAcctMsg("");
      try {
        const r = await fetch("/api/accounts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ platform: id, label, cookie }),
        });
        const d = await r.json();
        if (d.ok) {
          setCookieDraft((p) => ({ ...p, [key]: "" }));
          setAcctMsg(`Saved cookie for ${label}.`);
          fetchAccounts(id);
        } else {
          setAcctMsg(d.error || "Could not save the cookie.");
        }
      } catch {
        setAcctMsg("Could not save the cookie.");
      } finally {
        setAcctBusy(false);
      }
    },
    [cookieDraft, fetchAccounts]
  );

  const toggleActive = useCallback(
    async (id: PlatformId, acctId: string, active: boolean) => {
      try {
        await fetch("/api/accounts", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: acctId, active }),
        });
        fetchAccounts(id);
      } catch {
        // ignore; the next refresh reconciles.
      }
    },
    [fetchAccounts]
  );

  // Shared run history and the account registry both load on mount / tab switch.
  useEffect(() => {
    loadRuns();
  }, [loadRuns]);

  const activeSheetUrl = form.sheetUrl;
  const activeClient = form.clientName;

  // Results are scoped to the Client name field, and the form starts blank on
  // every fresh load. Left alone that meant the first thing anyone saw was the
  // unscoped pile: every candidate ever pulled on this portal, for every job.
  // Seed the field from the most recent run on this platform so the console
  // opens on the work in hand. It is a prefill, not a lock: clearing the field
  // still shows everything.
  useEffect(() => {
    if (form.clientName.trim()) return;
    const last = runs.find((r) => r.platform === active && r.clientName.trim());
    if (last) patchForm(active, { clientName: last.clientName.trim() });
  }, [runs, active, form.clientName, patchForm]);
  useEffect(() => {
    loadResults(active, activeSheetUrl, activeClient);
    fetchAccounts(active);
  }, [active, activeSheetUrl, activeClient, loadResults, fetchAccounts]);

  // Manual refresh: pull the latest stored candidates + run history, with a
  // brief spinner and card flash for feedback.
  const doRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadResults(active, activeSheetUrl, activeClient), loadRuns()]);
    } finally {
      window.setTimeout(() => setRefreshing(false), 550);
    }
  }, [active, activeSheetUrl, activeClient, loadResults, loadRuns]);

  // Real-time feel: silently refresh on a timer and whenever the tab regains
  // focus/visibility, so the numbers update every time a page is opened.
  useEffect(() => {
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      loadResults(active, activeSheetUrl, activeClient);
      if (view === "runs") loadRuns();
    };
    const iv = window.setInterval(tick, REFRESH_MS);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(iv);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [active, activeSheetUrl, activeClient, view, loadResults, loadRuns]);

  useEffect(() => {
    const timers = pollTimers.current;
    return () => {
      for (const id of PLATFORM_IDS) {
        const t = timers[id];
        if (t) clearInterval(t);
      }
    };
  }, []);

  async function onPdf(id: PlatformId, file: File) {
    patchForm(id, { pdfBusy: true });
    patchRun(id, { formErr: "" });
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await fetch("/api/parse-pdf", { method: "POST", body: fd });
      const d = await r.json();
      if (d.ok) {
        patchForm(id, { jobDescription: d.text, pdfName: file.name });
      } else {
        patchRun(id, { formErr: d.error || "Could not read that PDF." });
      }
    } catch {
      patchRun(id, { formErr: "Could not read that PDF." });
    } finally {
      patchForm(id, { pdfBusy: false });
    }
  }

  // Fallback for workflows that still answer with an acknowledgement instead of
  // the candidate list: poll the sheet until rows stamped after this run show up.
  const startPolling = useCallback(
    (id: PlatformId, url: string, startedAt: number, meta: { form: FormState; page: number }) => {
      const existing = pollTimers.current[id];
      if (existing) clearInterval(existing);
      patchRun(id, { loadingResults: true, timedOut: false, pollLeft: MAX_TICKS });

      let ticks = 0;
      const cutoff = startedAt - 60000; // small grace window for clock skew
      const timer = setInterval(async () => {
        ticks++;
        patchRun(id, { pollLeft: Math.max(0, MAX_TICKS - ticks) });
        const rows = await loadResults(id, url, meta.form.clientName);
        const freshRows = rows.filter((c) => tsOf(c) >= cutoff);
        const fresh = freshRows.length > 0;
        if (fresh || ticks >= MAX_TICKS) {
          clearInterval(timer);
          pollTimers.current[id] = undefined;
          patchRun(id, {
            loadingResults: false,
            running: false,
            pollLeft: 0,
            timedOut: !fresh,
          });
          if (fresh) setRuns(appendRun(buildRunEntry(id, meta.form, freshRows, meta.page)));
        }
      }, POLL_INTERVAL_MS);
      pollTimers.current[id] = timer;
    },
    [loadResults, patchRun]
  );

  function buildPayload(id: PlatformId, opts: { page?: number; reveal?: number } = {}): Record<string, string> {
    const p = PLATFORMS[id];
    const f = forms[id];
    const payload: Record<string, string> = {
      platform: p.id,
      jobTitle: f.jobTitle,
      jobDescription: f.jobDescription,
      requiredSkills: f.requiredSkills,
      location: f.location,
      candidateCount: f.candidateCount,
      clientName: f.clientName,
      sheetUrl: f.sheetUrl,
      recipientEmail: f.recipientEmail,
    };
    if (p.supports.strictLocation) payload.strictLocation = f.strictLocation ? "true" : "false";
    if (p.supports.experienceRange) {
      payload.minExperience = f.minExperience;
      payload.maxExperience = f.maxExperience;
    }
    if (p.supports.salaryRange) {
      payload.minSalary = f.minSalary;
      payload.maxSalary = f.maxSalary;
    }
    if (p.supports.ageRange) {
      payload.minAge = f.minAge;
      payload.maxAge = f.maxAge;
    }
    if (p.supports.pagination) {
      payload.page = String(opts.page ?? pageOf(f));
    }
    // Match rules. Each key is sent only when it has a value, so a blank field
    // leaves the workflow's own default in place rather than overriding it
    // with an empty string.
    // A family with a preset ships its own vocabulary, because the shared match
    // engine has no words for it. Anything the recruiter typed into Role
    // exclude is added to the preset rather than replacing it, so a hand
    // written exclusion can only ever tighten the search, never silently
    // discard the psychology and teaching filters that make it usable.
    const preset = ROLE_PRESETS[f.roleFamily.trim()];
    if (preset) {
      payload.roleFamily = preset.family;
      payload.roleInclude = preset.include.join(", ");
      const typed = f.roleExclude
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      payload.roleExclude = Array.from(new Set([...preset.exclude, ...typed])).join(", ");
    } else {
      if (f.roleFamily.trim()) payload.roleFamily = f.roleFamily.trim();
      if (f.roleExclude.trim()) payload.roleExclude = f.roleExclude.trim();
    }
    if (f.qualification.trim()) payload.qualification = f.qualification.trim();
    if (f.maxNoticeDays.trim() && Number.isFinite(Number(f.maxNoticeDays)))
      payload.maxNoticeDays = String(Number(f.maxNoticeDays));
    if (f.qualityThreshold.trim() && Number.isFinite(Number(f.qualityThreshold)))
      payload.qualityThreshold = String(Number(f.qualityThreshold));
    if (f.maxKeywords.trim() && Number.isFinite(Number(f.maxKeywords)))
      payload.maxKeywords = String(Number(f.maxKeywords));
    // Shine reads these three. They existed in the workflow all along and were
    // simply unreachable from this form, which capped every dashboard run at
    // 40 rows a page and 20 scored candidates.
    if (f.searchScope.trim()) payload.searchin = f.searchScope.trim();
    if (f.resultsPerPage.trim() && Number.isFinite(Number(f.resultsPerPage)))
      payload.search_pages = String(Number(f.resultsPerPage));
    if (f.scoreCap.trim() && Number.isFinite(Number(f.scoreCap)))
      payload.topN = String(Number(f.scoreCap));
    // Only worth sending when it differs from the workflow default of true.
    if (!f.allowNear) payload.allowNear = "false";
    if (p.supports.revealCount) {
      // opts.reveal overrides for the multi-page reveal-all walk; otherwise the
      // form value (blank omits the key so the workflow uses its own default).
      if (opts.reveal != null) {
        payload.revealCount = String(Math.max(0, opts.reveal));
      } else {
        const reveal = f.revealCount.trim();
        if (reveal && Number.isFinite(Number(reveal))) payload.revealCount = String(Number(reveal));
      }
    }
    if (p.supports.excludeIds && opts.page == null) {
      // Every Candidate ID already on screen for this platform, so a repeat run
      // walks past them instead of returning the same people.
      payload.excludeIds = Array.from(seenIds.current[id]).join(",");
    }
    if (p.supports.keywordOverride && p.keywordKey) {
      payload[p.keywordKey] = f.keywordOverride.trim().toLowerCase();
    }
    return payload;
  }

  async function runSourcing() {
    const id = active;
    const p = PLATFORMS[id];
    const f = forms[id];
    patchRun(id, { formErr: "" });

  const required: [string, string][] = [
    ["Job title", f.jobTitle],
    ["Job description", f.jobDescription],
    ["Client name", f.clientName],
    ["Sheet URL", f.sheetUrl],
    ["Notify email", f.recipientEmail],
  ];
  const missing = required.filter(([, v]) => !String(v).trim()).map(([k]) => k);
  if (missing.length) {
    patchRun(id, { formErr: `Fill in: ${missing.join(", ")}.` });
    return;
  }

    const startPage = pageOf(f);
    const wantCount = Math.max(1, Number(f.candidateCount) || 40);
    const pages = p.supports.pagination ? Math.max(1, Math.ceil(wantCount / FETCH_PAGE)) : 1;
    const revealAll = p.supports.revealCount ? f.revealAll : false;
    const startedAt = Date.now();
    patchRun(id, {
      running: true,
      submitting: true,
      justAccepted: false,
      timedOut: false,
      runStartedAt: startedAt,
      latestOnly: true,
    });

    try {
      const merged: Candidate[] = [];
      const seen = new Set<string>();
      const accountsUsed = new Set<string>();
      let anyOk = false;
      let lastErr = "";
      let serverNote = "";
      // Foundit/Apna cap a search at ~42 rows, so a 150-count run walks several
      // pages and merges them. Each page reveals its own numbers (reveal-all),
      // and the whole run is recorded once at the end.
      for (let i = 0; i < pages; i++) {
        const pg = startPage + i;
        const reveal = p.supports.revealCount
          ? revealAll
            ? FETCH_PAGE
            : i === 0
              ? Number(f.revealCount) || 0
              : 0
          : undefined;
        const payload = buildPayload(id, { page: pg, reveal });
        const r = await fetch("/api/source?norecord=1", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        // A failing run does not always answer in JSON. A gateway timeout or an
        // unhandled error in the route comes back as an HTML page, and parsing
        // that throws, which used to land in the catch below and report "Could
        // not reach the sourcing service" — the one explanation that was not
        // true, since the service had answered. Keep the status and a slice of
        // the body instead, so the next person sees what actually came back.
        let d: {
          ok?: boolean;
          error?: string;
          accounts?: unknown;
          candidates?: unknown;
          message?: string;
        };
        const bodyText = await r.text();
        try {
          d = JSON.parse(bodyText);
        } catch {
          lastErr = `Sourcing service answered ${r.status} with a non-JSON body: ${bodyText
            .replace(/<[^>]*>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160)}`;
          continue;
        }
        if (!d.ok) {
          lastErr = d.error || `Could not start sourcing (HTTP ${r.status}).`;
          continue;
        }
        anyOk = true;
        // The placeholder row that used to carry this is no longer counted as a
        // candidate, so the reason now travels beside the list.
        if (typeof d.message === "string" && d.message.trim()) serverNote = d.message.trim();
        for (const a of Array.isArray(d.accounts) ? d.accounts : []) {
          if (a && a.ok) accountsUsed.add(String(a.label));
        }
        const rows = (Array.isArray(d.candidates) ? d.candidates : []) as Candidate[];
        let added = 0;
        for (const c of rows) {
          const key =
            String(c["Candidate ID"] || c["CandidateID"] || c["Id"] || "") ||
            `${c.Name || ""}|${c.Number || ""}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(c);
          added++;
          if (merged.length >= wantCount) break;
        }
        setView("results");
        setResults((prev) => ({ ...prev, [id]: merged.slice() }));
        rememberIds(id, rows);
        if (merged.length >= wantCount || rows.length === 0 || added === 0) break;
      }

      if (p.supports.pagination) patchForm(id, { page: String(startPage + pages) });

      if (!anyOk) {
        patchRun(id, {
          formErr: lastErr || "Could not start sourcing.",
          running: false,
          submitting: false,
        });
        void fetch("/api/runs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            platform: id,
            jobTitle: f.jobTitle,
            clientName: f.clientName,
            location: f.location,
            page: startPage,
            accountsUsed: [],
            candidates: [],
            status: "failed",
            note: lastErr,
          }),
        }).then(() => loadRuns());
        return;
      }

      patchRun(id, {
        running: false,
        submitting: false,
        justAccepted: true,
        loadingResults: false,
        timedOut: false,
      });
      // The workflow sends back a precise diagnosis in _message: an expired
      // cookie, a missing CSRF token, a page layout that has moved. The console
      // used to drop it on the floor and show "No candidates returned", so at
      // the exact moment the answer was already in hand, everyone was left
      // guessing. Surface it verbatim.
      const note =
        serverNote ||
        merged.map((c) => String((c as Record<string, unknown>)._message ?? "")).find((m) => m.trim());
      if (note) {
        patchRun(id, { formErr: note });
      } else if (!merged.length) {
        patchRun(id, { formErr: "No candidates — try a fresh cookie or a broader keyword." });
      }

      // Record ONE merged run and prepend it so it shows in history instantly.
      const revealedNow = merged.filter(
        (c) => String(c["Contact Status"] || "").trim().toLowerCase() === "revealed"
      ).length;
      const topC = merged.reduce<Candidate | null>((best, c) => {
        const m = Number(c["Match %"] ?? c["Match"] ?? 0);
        const bm = best ? Number(best["Match %"] ?? best["Match"] ?? 0) : -1;
        return m > bm ? c : best;
      }, null);
      const optimistic: RunEntry = {
        id: newRunId(),
        platform: id,
        timestamp: new Date().toISOString(),
        jobTitle: f.jobTitle,
        clientName: f.clientName,
        location: f.location,
        candidateCount: merged.length,
        revealedCount: revealedNow,
        topCandidate: topC ? String(topC.Name || "") : "",
        topScore: topC ? Number(topC["Match %"] ?? topC["Match"] ?? 0) : 0,
        page: startPage,
        status: note ? "warning" : "ok",
        note: note || "",
      };
      setRuns((prev) => [optimistic, ...prev].slice(0, 100));
      await fetch("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: id,
          jobTitle: f.jobTitle,
          clientName: f.clientName,
          location: f.location,
          page: startPage,
          accountsUsed: Array.from(accountsUsed),
          candidates: merged,
        }),
      });
      loadRuns();
    } catch (e: unknown) {
      // Say which failure this was. "Could not reach" on its own sent people
      // hunting for a network fault when the real cause was in the response.
      const detail = e instanceof Error && e.message ? ` (${e.message})` : "";
      patchRun(id, {
        formErr: `Could not reach the sourcing service${detail}.`,
        running: false,
        submitting: false,
      });
    }
  }

  // Job Title autocomplete: debounced lookup against /api/suggest (curated roles
  // + real sourced titles). Selecting one fills the field with a portal-friendly
  // term so the search keyword lands on the right cohort.
  function onTitleChange(id: PlatformId, value: string) {
    patchForm(id, { jobTitle: value });
    if (suggestTimer.current) window.clearTimeout(suggestTimer.current);
    const q = value.trim();
    if (q.length < 2) {
      setTitleSuggests([]);
      setTitleOpen(false);
      return;
    }
    suggestTimer.current = window.setTimeout(async () => {
      try {
        const r = await fetch(`/api/suggest?platform=${id}&q=${encodeURIComponent(q)}`);
        const d = await r.json();
        const items = (Array.isArray(d.suggestions) ? d.suggestions : []) as RoleSuggestion[];
        setTitleSuggests(items);
        setTitleOpen(items.length > 0);
      } catch {
        // suggestions are a convenience; ignore failures
      }
    }, 180);
  }

  function pickTitle(id: PlatformId, label: string) {
    patchForm(id, { jobTitle: label });
    setTitleOpen(false);
    setTitleSuggests([]);
  }

  function copyText(txt: string, key: string) {
    if (!txt) return;
    navigator.clipboard?.writeText(txt).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(""), 1400);
    });
  }

  // Records whether a candidate was worth calling. Without these verdicts the
  // quality score cannot be checked against reality, so this is the one
  // control on the row that feeds back into how the system ranks.
  async function judge(c: Candidate, verdict: "good" | "bad") {
    const candidateId = pick(c, COL.candidateId);
    const source = String(c["Source"] ?? c["source"] ?? "").trim();
    if (!candidateId || !source) return;
    const key = `${source}|${candidateId}`;
    setVerdicts((prev) => ({ ...prev, [key]: "saving" }));
    try {
      const r = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source,
          candidateId,
          verdict,
          jobTitle: form.jobTitle,
          clientName: form.clientName,
        }),
      });
      const d = await r.json();
      setVerdicts((prev) => ({ ...prev, [key]: d.ok ? verdict : "error" }));
    } catch {
      setVerdicts((prev) => ({ ...prev, [key]: "error" }));
    }
  }

  function verdictOf(c: Candidate) {
    const candidateId = pick(c, COL.candidateId);
    const source = String(c["Source"] ?? c["source"] ?? "").trim();
    return verdicts[`${source}|${candidateId}`];
  }

  // The sheet is cumulative and upserts on Candidate ID, so the same profile can
  // appear once per run keyword. Collapse to one row per candidate (newest wins)
  // and show the freshest sourcing first.
  const cluster = targetCluster(form.location);
  const clusterCities = cluster ? CLUSTERS[cluster] : [];

  const visible = (() => {
    const byId = new Map<string, Candidate>();
    for (const c of candidates) {
      const id =
        pick(c, COL.candidateId) ||
        `${pick(c, COL.name).toLowerCase()}|${pick(c, COL.number)}`;
      const prev = byId.get(id);
      if (!prev || tsOf(c) >= tsOf(prev)) byId.set(id, c);
    }
    let list = Array.from(byId.values());
    if (run.latestOnly && run.runStartedAt) {
      const cutoff = run.runStartedAt - 60000;
      const fresh = list.filter((c) => tsOf(c) >= cutoff);
      if (fresh.length) list = fresh;
    }
    // This tested for a leading "+", but Shine and the import path both store
    // bare ten digit numbers, so it never once matched and the tier did nothing.
    const hasNum = (c: Candidate) =>
      String(pick(c, COL.number) || "").replace(/\D+/g, "").length >= 10 ? 1 : 0;

    // The gate's verdict outranks everything else. Sorting on keyword match
    // alone put a Logistics Coordinator the gate had REJECTED above an Academic
    // Counsellor at Unacademy, because keyword overlap measures word overlap,
    // not whether someone can do the job. A rejected candidate must never sit
    // above one who cleared the gate.
    const ELIG_RANK: Record<string, number> = { pass: 0, near: 1, unknown: 2, fail: 3 };
    const eligOf = (c: Candidate) => {
      const v = pick(c, COL.eligibility).toLowerCase();
      return v in ELIG_RANK ? ELIG_RANK[v] : 2;
    };

    const qualOf = (c: Candidate) => Number(pick(c, COL.quality) || 0);

    return list.sort((a, b) => {
      const e = eligOf(a) - eligOf(b);
      if (e !== 0) return e;
      // Quality before keyword match. Inside the same band a scored Academic
      // Counsellor at College Dekho was landing below an inside sales CV from a
      // water purifier company, because both say "sales" and only one was read.
      const q = qualOf(b) - qualOf(a);
      if (q !== 0) return q;
      const nd = hasNum(b) - hasNum(a);
      if (nd !== 0) return nd;
      const m = Number(pick(b, COL.match) || 0) - Number(pick(a, COL.match) || 0);
      if (m !== 0) return m;
      // Recency last: within one band you want the best match first, not the
      // most recently fetched.
      return tsOf(b) - tsOf(a);
    });
  })();

  const total = visible.length;
  const uniqueTotal = new Set(
    candidates.map((c) => pick(c, COL.candidateId)).filter(Boolean)
  ).size;
  const directPhone = platform.phoneAvailability === "direct";
  const withPhone = visible.filter((c) => pick(c, COL.number)).length;
  const unlockable = visible.filter((c) => !contactReady(pick(c, COL.contact))).length;
  const localCount = clusterCities.length
    ? visible.filter((c) => {
        const hay = pick(c, COL.location).toLowerCase();
        return clusterCities.some((city) => hay.includes(city));
      }).length
    : 0;
  const topScore = visible.reduce((m, c) => Math.max(m, Number(pick(c, COL.match) || 0)), 0);
  const aTotal = useCountUp(total);
  const aWithPhone = useCountUp(withPhone);
  const aUnlockable = useCountUp(unlockable);
  const aLocal = useCountUp(localCount);
  const aTop = useCountUp(topScore);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const curPage = Math.min(Math.max(1, resultsPage), pageCount);
  const pageStart = (curPage - 1) * PAGE_SIZE;
  const pagedVisible = visible.slice(pageStart, pageStart + PAGE_SIZE);
  const pageList = pageWindow(curPage, pageCount);

  // Reset to page 1 when the platform, scope, or run changes.
  useEffect(() => {
    setResultsPage(1);
  }, [active, run.latestOnly, run.runStartedAt]);

  const phoneNotice = PHONE_NOTICE[platform.phoneAvailability];

  const filteredRuns = runFilter === "all" ? runs : runs.filter((r) => r.platform === runFilter);

  function renderCredential(c: CredentialField) {
    const value = form.credentials[c.name] ?? "";
    const common = {
      value,
      placeholder: c.placeholder,
      onChange: (e: { target: { value: string } }) => setCredential(active, c.name, e.target.value),
    };
    return (
      <div className="field" key={c.name}>
        <label>
          {c.label}
          {!c.required && <span className="hint"> optional</span>}
        </label>
        {c.type === "textarea" ? (
          <textarea className="cred-area" {...common} />
        ) : (
          <input type={c.type === "password" ? "password" : "text"} {...common} />
        )}
        {c.helpText && <div className="field-note">{c.helpText}</div>}
      </div>
    );
  }

  return (
    <div className="shell">
      {/* ---------------- CONTROL PANEL ---------------- */}
      <aside className="control">
        <div className="brand">
          <div className="brand-mark">JK</div>
          <div>
            <div className="brand-name">JobKreators</div>
            <div className="brand-sub">Sourcing Console</div>
          </div>
        </div>

        <div className="platform-tabs" role="tablist" aria-label="Sourcing platform">
          {PLATFORM_IDS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active === id}
              className={`platform-tab ${active === id ? "on" : ""}`}
              onClick={() => setActive(id)}
            >
              {PLATFORMS[id].label}
              {runState[id].running && <span className="tab-dot" aria-label="running" />}
            </button>
          ))}
        </div>
        <div className="platform-note">{platform.notes}</div>

        <h1>Source candidates from a JD</h1>
        <p className="lede">
          Drop in a job description and your {platform.label} session. We pull ranked,
          India-based candidates into your sheet.
        </p>

        <div className="field title-field">
          <label>Job title</label>
          <input
            type="text"
            value={form.jobTitle}
            onChange={(e) => onTitleChange(active, e.target.value)}
            onFocus={() => {
              if (titleSuggests.length) setTitleOpen(true);
            }}
            onBlur={() => window.setTimeout(() => setTitleOpen(false), 150)}
            placeholder="e.g. Academic Counsellor"
            autoComplete="off"
          />
          {titleOpen && titleSuggests.length > 0 && (
            <div className="suggest-drop">
              {titleSuggests.map((s) => (
                <button
                  type="button"
                  key={s.label}
                  className="suggest-item"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickTitle(active, s.label);
                  }}
                >
                  <span className="suggest-label">{s.label}</span>
                  <span className={`suggest-tag ${s.source}`}>
                    {s.source === "role" ? "suggested" : "sourced"}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="field">
          <label>Job description</label>
          <div className="jd-tabs">
            <button
              className={`jd-tab ${form.jdMode === "paste" ? "on" : ""}`}
              onClick={() => patchForm(active, { jdMode: "paste" })}
              type="button"
            >
              Paste text
            </button>
            <button
              className={`jd-tab ${form.jdMode === "upload" ? "on" : ""}`}
              onClick={() => patchForm(active, { jdMode: "upload" })}
              type="button"
            >
              Upload PDF
            </button>
          </div>
          {form.jdMode === "paste" ? (
            <textarea
              value={form.jobDescription}
              onChange={(e) => patchForm(active, { jobDescription: e.target.value })}
              placeholder="Paste the full JD here..."
            />
          ) : (
            <>
              <div
                className={`dropzone ${form.pdfName ? "parsed" : ""}`}
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files?.[0];
                  if (f) onPdf(active, f);
                }}
              >
                {form.pdfBusy ? (
                  "Reading PDF..."
                ) : form.pdfName ? (
                  <>
                    <strong>{form.pdfName}</strong> loaded. Text is ready.
                  </>
                ) : (
                  <>
                    Drop a JD PDF here or <strong>browse</strong>
                  </>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="application/pdf"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onPdf(active, f);
                }}
              />
              {form.jobDescription && (
                <textarea
                  style={{ marginTop: 8 }}
                  value={form.jobDescription}
                  onChange={(e) => patchForm(active, { jobDescription: e.target.value })}
                />
              )}
            </>
          )}
        </div>

        <div className="field">
          <label>
            Required skills <span className="hint">comma separated</span>
          </label>
          <input
            type="text"
            value={form.requiredSkills}
            onChange={(e) => patchForm(active, { requiredSkills: e.target.value })}
            placeholder="e.g. Inside Sales, Counseling, CRM"
          />
        </div>

        <div className="field">
          <label>Location priority</label>
          <input
            type="text"
            value={form.location}
            onChange={(e) => patchForm(active, { location: e.target.value })}
            placeholder="e.g. Andheri, Mumbai"
          />
        </div>

        {platform.supports.strictLocation && (
          <label className="check-field">
            <input
              type="checkbox"
              checked={form.strictLocation}
              onChange={(e) => patchForm(active, { strictLocation: e.target.checked })}
            />
            <span>
              <b>Strict location</b>
              <em>Only keep candidates in these cities. Off ranks them higher instead.</em>
            </span>
          </label>
        )}

        {platform.supports.experienceRange && (
          <div className="row2">
            <div className="field">
              <label>
                Min experience <span className="hint">years</span>
              </label>
              <input
                type="number"
                min="0"
                value={form.minExperience}
                onChange={(e) => patchForm(active, { minExperience: e.target.value })}
                placeholder="Optional"
              />
            </div>
            <div className="field">
              <label>
                Max experience <span className="hint">years</span>
              </label>
              <input
                type="number"
                min="0"
                value={form.maxExperience}
                onChange={(e) => patchForm(active, { maxExperience: e.target.value })}
                placeholder="Optional"
              />
            </div>
          </div>
        )}

        {platform.supports.salaryRange && (
          <div className="row2">
            <div className="field">
              <label>
                Min package <span className="hint">LPA</span>
              </label>
              <input
                type="number"
                min="0"
                value={form.minSalary}
                onChange={(e) => patchForm(active, { minSalary: e.target.value })}
                placeholder="Optional"
              />
            </div>
            <div className="field">
              <label>
                Max package <span className="hint">LPA</span>
              </label>
              <input
                type="number"
                min="0"
                value={form.maxSalary}
                onChange={(e) => patchForm(active, { maxSalary: e.target.value })}
                placeholder="Optional"
              />
            </div>
          </div>
        )}

        {platform.supports.ageRange && (
          <div className="row2">
            <div className="field">
              <label>
                Min age <span className="hint">years, optional</span>
              </label>
              <input
                type="number"
                min="0"
                value={form.minAge}
                onChange={(e) => patchForm(active, { minAge: e.target.value })}
                placeholder="Optional"
              />
            </div>
            <div className="field">
              <label>
                Max age <span className="hint">years, optional</span>
              </label>
              <input
                type="number"
                min="0"
                value={form.maxAge}
                onChange={(e) => patchForm(active, { maxAge: e.target.value })}
                placeholder="Optional"
              />
            </div>
          </div>
        )}

        {(platform.supports.pagination || platform.supports.revealCount) && (
          <div
            className={
              platform.supports.pagination && platform.supports.revealCount ? "row2" : undefined
            }
          >
            {platform.supports.pagination && (
              <div className="field">
                <label>Page</label>
                <input
                  type="number"
                  min="1"
                  value={form.page}
                  onChange={(e) => patchForm(active, { page: e.target.value })}
                />
                <div className="field-note">
                  Steps up on its own after each run, so the next run pulls a fresh block.
                </div>
              </div>
            )}
            {platform.supports.revealCount && (
              <div className="field">
                <label>Phone numbers</label>
                <label className="reveal-all">
                  <input
                    type="checkbox"
                    checked={form.revealAll}
                    onChange={(e) => patchForm(active, { revealAll: e.target.checked })}
                  />
                  Reveal every fetched number
                </label>
                {form.revealAll ? (
                  <div className="field-note">
                    All {form.candidateCount} numbers get revealed — 1 credit each.
                  </div>
                ) : (
                  <>
                    <input
                      type="number"
                      min="0"
                      placeholder="20"
                      value={form.revealCount}
                      onChange={(e) => patchForm(active, { revealCount: e.target.value })}
                    />
                    <div className="field-note">
                      Reveal only the top N by match. Set 0 to search free.
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="field">
          <label>How many candidates</label>
          <div className="count-pick">
            {COUNTS.map((c) => (
              <button
                key={c}
                type="button"
                className={`count-opt ${form.candidateCount === c ? "on" : ""}`}
                onClick={() => patchForm(active, { candidateCount: c })}
              >
                {c}
              </button>
            ))}
          </div>
        </div>

        {platform.supports.keywordOverride && (
          <div className="field">
            <label>
              {platform.label} keyword <span className="hint">optional, overrides auto</span>
            </label>
            <input
              type="text"
              value={form.keywordOverride}
              onChange={(e) => patchForm(active, { keywordOverride: e.target.value })}
              placeholder="e.g. counsellor, counselor, admission, telecaller"
            />
            <div className="field-note">
              {platform.label} returns one page per search. Rerun the same JD with a different
              keyword to pull a fresh cohort. Duplicates are merged on Candidate ID.
            </div>
          </div>
        )}

        {/* Match rules. These are what decide who is allowed through and who
            gets a phone number, so they sit together rather than being mixed
            in with the search filters above. Every field is optional. */}
        <details className="field">
          <summary>
            Match rules <span className="hint">role subtype, quality bar, exclusions</span>
          </summary>

          <div className="field">
            <label>
              Role subtype <span className="hint">the single biggest filter</span>
            </label>
            <select
              value={form.roleFamily}
              onChange={(e) => patchForm(active, { roleFamily: e.target.value })}
            >
              {ROLE_FAMILIES.map((r) => (
                <option key={r.key || "auto"} value={r.key}>
                  {r.label}
                </option>
              ))}
            </select>
            <div className="field-note">
              Set this and a field sales CV can never pass an inside sales JD, however well its
              keywords match. Leave it on auto and the AI reads the subtype off the JD.
            </div>
          </div>

          <div className="field">
            <label>
              Also exclude these titles <span className="hint">optional, comma separated</span>
            </label>
            <input
              type="text"
              value={form.roleExclude}
              onChange={(e) => patchForm(active, { roleExclude: e.target.value })}
              placeholder="e.g. collection executive, recovery agent"
            />
            <div className="field-note">
              Near misses this client keeps rejecting. A title hit here fails the candidate
              outright, ahead of every other check.
            </div>
          </div>

          <div className="row2">
            <div className="field">
              <label>
                Quality bar <span className="hint">blank = 80</span>
              </label>
              <input
                type="number"
                min={0}
                max={100}
                value={form.qualityThreshold}
                onChange={(e) => patchForm(active, { qualityThreshold: e.target.value })}
                placeholder="80"
              />
              <div className="field-note">
                A phone number is only unlocked above this score. Lower it to see more people,
                raise it to spend fewer credits.
              </div>
            </div>
            <div className="field">
              <label>
                Keyword variants <span className="hint">blank = 3</span>
              </label>
              <input
                type="number"
                min={1}
                max={5}
                value={form.maxKeywords}
                onChange={(e) => patchForm(active, { maxKeywords: e.target.value })}
                placeholder="3"
              />
              <div className="field-note">
                How many different search phrases to try per run. More variants means a wider
                pool and more portal requests.
              </div>
            </div>
          </div>

          <div className="row2">
            <div className="field">
              <label>
                Search scope <span className="hint">where the keyword must appear</span>
              </label>
              <select
                value={form.searchScope}
                onChange={(e) => patchForm(active, { searchScope: e.target.value })}
              >
                <option value="4">Profile title only</option>
                <option value="2">Title or key skills</option>
                <option value="3">Key skills only</option>
                <option value="1">Anywhere in the profile</option>
              </select>
              <div className="field-note">
                Title only returns people who hold the job. Anywhere in the profile also
                returns people who merely mention it, including recruiters who have hired
                for it.
              </div>
            </div>
            <div className="field">
              <label>
                Rows per page <span className="hint">blank = 40</span>
              </label>
              <select
                value={form.resultsPerPage}
                onChange={(e) => patchForm(active, { resultsPerPage: e.target.value })}
              >
                <option value="40">40</option>
                <option value="80">80</option>
                <option value="160">160</option>
              </select>
              <div className="field-note">
                How many profiles each portal request returns. 160 fetches the same pool in a
                quarter of the requests.
              </div>
            </div>
          </div>

          <div className="row2">
            <div className="field">
              <label>
                AI scoring cap <span className="hint">blank = 20</span>
              </label>
              <input
                type="number"
                min={1}
                max={300}
                value={form.scoreCap}
                onChange={(e) => patchForm(active, { scoreCap: e.target.value })}
                placeholder="20"
              />
              <div className="field-note">
                How many candidates get a real quality score with cited evidence. Anyone past
                this cap comes back ranked but unscored. Set it to your candidate count to
                score the whole list.
              </div>
            </div>
            <div className="field" />
          </div>

          <div className="row2">
            <div className="field">
              <label>
                Qualification <span className="hint">optional, any one of</span>
              </label>
              <input
                type="text"
                value={form.qualification}
                onChange={(e) => patchForm(active, { qualification: e.target.value })}
                placeholder="e.g. B.Com, BBA, Graduate"
              />
            </div>
            <div className="field">
              <label>
                Max notice period <span className="hint">days, optional</span>
              </label>
              <input
                type="number"
                min={0}
                value={form.maxNoticeDays}
                onChange={(e) => patchForm(active, { maxNoticeDays: e.target.value })}
                placeholder="e.g. 30"
              />
            </div>
          </div>

          <label className="check">
            <input
              type="checkbox"
              checked={form.allowNear}
              onChange={(e) => patchForm(active, { allowNear: e.target.checked })}
            />
            <span>
              Include near misses <span className="hint">borderline on one band, flagged to verify on the call</span>
            </span>
          </label>
        </details>

        <div className="row2">
          <div className="field">
            <label>Client name</label>
            <input
              type="text"
              value={form.clientName}
              onChange={(e) => patchForm(active, { clientName: e.target.value })}
              placeholder="e.g. Boston Institute"
            />
          </div>
          <div className="field">
            <label>Notify email</label>
            <input
              type="email"
              value={form.recipientEmail}
              onChange={(e) => patchForm(active, { recipientEmail: e.target.value })}
              placeholder="you@company.com"
            />
          </div>
        </div>

        <div className="field">
          <label>Destination Google Sheet URL</label>
          <input
            type="text"
            value={form.sheetUrl}
            onChange={(e) => patchForm(active, { sheetUrl: e.target.value })}
            placeholder="Paste the sheet link"
          />
          <div className="field-note">
            Results for this tab are read from the <b>{platform.sheetTab}</b> tab.
          </div>
        </div>

        <div className="session-box">
          <div className="box-title">{platform.label} logins</div>
          <p className="box-note">
            Paste a fresh session cookie for each recruiter login. A run fans out across
            every active login that has a cookie and merges the results. Cookies are stored
            server-side and never shown back.
          </p>
          {(accounts[active] || []).map((a) => {
            const key = `${active}:${a.label}`;
            return (
              <div className="acct-row" key={a.id}>
                <div className="acct-head">
                  <label className="acct-toggle">
                    <input
                      type="checkbox"
                      checked={a.active}
                      onChange={(e) => toggleActive(active, a.id, e.target.checked)}
                    />
                    <span className="acct-label">{a.label}</span>
                  </label>
                  <span className={`acct-status ${a.hasCookie ? "ok" : "off"}`}>
                    {a.hasCookie ? "session attached" : "no cookie"}
                  </span>
                </div>
                <textarea
                  className="cred-area"
                  placeholder={a.hasCookie ? "Paste a fresh cookie to replace" : "Paste this login's cookie"}
                  value={cookieDraft[key] ?? ""}
                  onChange={(e) => setCookieDraft((p) => ({ ...p, [key]: e.target.value }))}
                />
                <button
                  type="button"
                  className="acct-save"
                  disabled={acctBusy || !(cookieDraft[key] || "").trim()}
                  onClick={() => saveCookie(active, a.label)}
                >
                  Save cookie
                </button>
              </div>
            );
          })}
          {(accounts[active] || []).length === 0 && (
            <div className="field-note">No logins configured for {platform.label} yet.</div>
          )}
          {acctMsg && <div className="field-note">{acctMsg}</div>}
        </div>

        <button className="run-btn" onClick={runSourcing} disabled={run.running}>
          {run.running && <span className="spinner sm" />}
          {run.running ? `Sourcing ${platform.label}...` : `Run ${platform.label} sourcing`}
        </button>

        {run.formErr && <div className="form-err">{run.formErr}</div>}
      </aside>

      {/* ---------------- RESULTS CANVAS ---------------- */}
      <main className="canvas">
        <div className="canvas-head">
          <div>
            <h2>
              {view === "results" ? `${platform.label} candidates` : "Past runs"}
            </h2>
            <p>
              {view === "results"
                ? "Merged across every active login, newest first. Duplicates collapse by Candidate ID."
                : "Sourcing runs, newest first."}
            </p>
          </div>
          <div className="head-actions">
            <LiveBadge />
            {view === "results" && run.runStartedAt > 0 && (
              <button
                type="button"
                className={`scope-toggle ${run.latestOnly ? "on" : ""}`}
                onClick={() => patchRun(active, { latestOnly: !run.latestOnly })}
              >
                {run.latestOnly ? "This run only" : "All candidates"}
              </button>
            )}
            <button
              type="button"
              className={`refresh-btn ${refreshing ? "spinning" : ""}`}
              onClick={doRefresh}
              title="Refresh data now"
            >
              <RefreshIcon /> Refresh
            </button>
            <div className="view-toggle">
              <button className={view === "results" ? "on" : ""} onClick={() => setView("results")}>
                Candidates
              </button>
              <button className={view === "runs" ? "on" : ""} onClick={() => setView("runs")}>
                Run history
              </button>
            </div>
          </div>
        </div>

        {run.submitting && (
          <div className="banner">
            <span className="spinner sm" />
            <span>
              Sourcing on {platform.label}. Pulling and scoring now — this usually takes 8 to
              30 seconds. Results appear below as soon as the run finishes.
            </span>
          </div>
        )}

        {!run.submitting && run.justAccepted && run.loadingResults && (
          <div className="banner">
            <span>●</span>
            <span>
              Sourcing kicked off on {platform.label}. Pulling and scoring now. Results will
              appear below in a few seconds{" "}
              {run.pollLeft > 0 ? `(checking... ${run.pollLeft})` : ""}.
            </span>
          </div>
        )}

        {run.timedOut && (
          <div className="banner warn">
            <span>●</span>
            <span>
              No new rows landed in the {platform.sheetTab} tab within the polling window. The{" "}
              {platform.label} session or token may have expired, or the workflow may still be
              running. Grab fresh credentials and try again, or reload once the run finishes.
            </span>
          </div>
        )}

        {view === "results" && (
          <>
            {phoneNotice && <div className="notice">{phoneNotice}</div>}

            <div className={`stats ${refreshing ? "flash" : ""}`}>
              <div className="stat">
                <div className="k">Showing</div>
                <div className="v mono">{aTotal}</div>
                <div className="foot">{uniqueTotal ? `${uniqueTotal} unique in sheet` : "in this sheet"}</div>
              </div>
              {directPhone ? (
                <div className="stat signal">
                  <div className="k">With phone</div>
                  <div className="v mono">{aWithPhone}</div>
                  <div className="foot">{total ? Math.round((withPhone / total) * 100) : 0}% reachable</div>
                </div>
              ) : (
                <div className="stat signal">
                  <div className="k">Unlockable</div>
                  <div className="v mono">{aUnlockable}</div>
                  <div className="foot">
                    {platform.phoneAvailability === "masked" ? "reveal costs credits" : "needs a paid unlock"}
                  </div>
                </div>
              )}
              <div className="stat">
                <div className="k">{cluster || "Local"}</div>
                <div className="v mono">{aLocal}</div>
                <div className="foot">{cluster ? "location priority" : "set a location"}</div>
              </div>
              <div className="stat">
                <div className="k">Top match</div>
                <div className="v mono">{aTop}%</div>
                <div className="foot">best fit</div>
              </div>
            </div>

            {(run.submitting || run.loadingResults) && total === 0 ? (
              <div className="loading-block">
                <div className="spinner" />
                <div className="working-note">
                  <b>Working through {platform.label}.</b> This takes a few seconds while we source
                  and score.
                </div>
              </div>
            ) : total === 0 ? (
              <div className="empty">
                <div className="empty-radar" aria-hidden="true"><span /><span /><span /></div>
                <div className="big">No candidates yet</div>
                <div className="small">
                  Run a sourcing job from the left. Results appear here live as they land.
                </div>
              </div>
            ) : (
              <div className="table-wrap">
                {/* What the gate and the scorer actually did on this run. The
                    counts ride on the first row, so a run that returned people
                    but passed none of them says so instead of looking empty for
                    no stated reason. */}
                {(() => {
                  const first = (visible[0] ?? {}) as Candidate;
                  const counts = first["_counts"] as unknown as Record<string, number> | undefined;
                  const caveat = String(first["_qualityCaveat"] ?? "");
                  if (!counts && !caveat) return null;
                  return (
                    <div className="run-summary">
                      {counts && (
                        <div className="run-counts">
                          <span>{counts.sourced ?? 0} sourced</span>
                          <span>{counts.pass ?? 0} passed the gate</span>
                          <span>{counts.near ?? 0} near</span>
                          <span>{counts.fail ?? 0} failed</span>
                          <span>{counts.scored ?? 0} scored</span>
                          <span>{counts.unlocked ?? 0} unlocked</span>
                          {typeof counts.dedupedAtGate === "number" && counts.dedupedAtGate > 0 && (
                            <span>{counts.dedupedAtGate} duplicates merged</span>
                          )}
                        </div>
                      )}
                      {caveat && <div className="run-caveat">{caveat}</div>}
                    </div>
                  );
                })()}
                <table className="cand">
                  <thead>
                    <tr>
                      <th>Priority</th>
                      <th>Name</th>
                      <th>Title</th>
                      <th>Company</th>
                      <th>Location</th>
                      <th>Exp (yrs)</th>
                      <th>Salary (LPA)</th>
                      <th>Match %</th>
                      <th>Why</th>
                      <th>Number</th>
                      <th>Contact?</th>
                      <th>Profile</th>
                      <th>Worth calling?</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedVisible.map((c, i) => {
                      const phone = pick(c, COL.number);
                      const pct = Number(pick(c, COL.match) || 0);
                      const pri = pick(c, COL.priority) || "Low";
                      const link = pick(c, COL.link);
                      const contact = pick(c, COL.contact);
                      const contactYes = contactReady(contact);
                      return (
                        <tr
                          key={pick(c, COL.candidateId) || `row-${i}`}
                          className="cand-row"
                          style={{ animationDelay: `${Math.min(i, 24) * 18}ms` }}
                        >
                          <td>
                            <span className={`pill pri-${pri}`}>{pri}</span>
                          </td>
                          <td>
                            <span className="cand-name">{pick(c, COL.name) || <Dash />}</span>
                          </td>
                          <td className="cell-soft">{pick(c, COL.title) || <Dash />}</td>
                          <td className="cell-soft">{pick(c, COL.company) || <Dash />}</td>
                          <td className="cell-soft">{pick(c, COL.location) || <Dash />}</td>
                          <td className="mono cell-num">{pick(c, COL.experience) || <Dash />}</td>
                          <td className="mono cell-num">{pick(c, COL.salary) || <Dash />}</td>
                          <td>
                            <div className="match-bar-wrap">
                              <span className="match-num mono">{pct}%</span>
                              <span className="match-bar">
                                <span
                                  className="match-fill"
                                  style={{ width: `${Math.min(100, pct)}%`, background: matchColor(pct) }}
                                />
                              </span>
                            </div>
                          </td>
                          <td className="cell-soft" title={pick(c, COL.evidence) || undefined}>
                            {pick(c, COL.why) || <Dash />}
                          </td>
                          <td>
                            {phone ? (
                              <div className="phone-wrap">
                                <span className="phone-cell mono">{phone}</span>
                                <button className="copy-btn" onClick={() => copyText(phone, `p${i}`)}>
                                  {copiedKey === `p${i}` ? "Copied" : "Copy"}
                                </button>
                              </div>
                            ) : (
                              <Dash />
                            )}
                          </td>
                          <td>
                            {contact ? (
                              <span className={`contact-pill ${contactYes ? "yes" : "no"}`}>{contact}</span>
                            ) : (
                              <Dash />
                            )}
                          </td>
                          <td>
                            {link ? (
                              <a href={link} target="_blank" rel="noreferrer">
                                Open
                              </a>
                            ) : (
                              <Dash />
                            )}
                          </td>
                          <td>
                            {(() => {
                              const v = verdictOf(c);
                              if (v === "saving") return <span className="hint">saving</span>;
                              if (v === "good") return <span className="contact-pill yes">Good</span>;
                              if (v === "bad") return <span className="contact-pill no">Not a fit</span>;
                              return (
                                <div className="verdict-wrap">
                                  <button
                                    className="copy-btn"
                                    title="Worth calling. Teaches the ranking what a good match looks like for this role."
                                    onClick={() => judge(c, "good")}
                                  >
                                    Good
                                  </button>
                                  <button
                                    className="copy-btn"
                                    title="Not worth calling. This is what lifts precision on the next run."
                                    onClick={() => judge(c, "bad")}
                                  >
                                    No
                                  </button>
                                  {v === "error" && <span className="hint">not saved</span>}
                                </div>
                              );
                            })()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {pageCount > 1 && (
                  <div className="pager">
                    <span className="pager-info">
                      {pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, total)} of {total}
                    </span>
                    <div className="pager-controls">
                      <button
                        type="button"
                        className="pager-btn"
                        disabled={curPage <= 1}
                        onClick={() => setResultsPage(curPage - 1)}
                        aria-label="Previous page"
                      >
                        ‹
                      </button>
                      {pageList.map((p, idx) =>
                        p === "ellipsis" ? (
                          <span key={`e${idx}`} className="pager-gap">…</span>
                        ) : (
                          <button
                            key={p}
                            type="button"
                            className={`pager-btn ${p === curPage ? "on" : ""}`}
                            onClick={() => setResultsPage(p)}
                          >
                            {p}
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        className="pager-btn"
                        disabled={curPage >= pageCount}
                        onClick={() => setResultsPage(curPage + 1)}
                        aria-label="Next page"
                      >
                        ›
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {view === "runs" && (
          <>
            <div className="run-filter">
              <button className={runFilter === "all" ? "on" : ""} onClick={() => setRunFilter("all")}>
                All platforms
              </button>
              {PLATFORM_IDS.map((id) => (
                <button
                  key={id}
                  className={runFilter === id ? "on" : ""}
                  onClick={() => setRunFilter(id)}
                >
                  {PLATFORMS[id].label}
                </button>
              ))}
            </div>

            {filteredRuns.length === 0 ? (
              <div className="empty">
                <div className="big">No runs yet.</div>
                <div className="small">Run a sourcing job and it will appear here.</div>
              </div>
            ) : (
              <div className="runs">
                {filteredRuns.map((r) => (
                  <div
                    className="run-card clickable"
                    key={r.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => openRun(r)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openRun(r);
                      }
                    }}
                  >
                    <div>
                      <div className="run-role">
                        {r.jobTitle || "Untitled role"}
                        <span className="run-src">{PLATFORMS[r.platform]?.label || r.platform}</span>
                        {r.status === "failed" && <span className="run-failed">failed</span>}
                      </div>
                      <div className="run-sub">
                        {r.clientName || "-"} · {new Date(r.timestamp).toLocaleString()}
                        {r.location ? ` · ${r.location}` : ""}
                        {r.topCandidate ? ` · top: ${r.topCandidate} (${r.topScore}%)` : ""}
                        {r.status === "failed" && r.note ? ` · ${r.note}` : ""}
                      </div>
                    </div>
                    <div className="run-nums">
                      <div className="rn">
                        <div className="n mono">{r.candidateCount}</div>
                        <div className="l">found</div>
                      </div>
                      <div className="rn sig">
                        <div className="n mono">{r.revealedCount}</div>
                        <div className="l">revealed</div>
                      </div>
                      <div className="rn">
                        <div className="n mono">{r.page}</div>
                        <div className="l">page</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </main>

      {selectedRun && (
        <div className="run-modal-overlay" onClick={() => setSelectedRun(null)}>
          <div className="run-modal" onClick={(e) => e.stopPropagation()}>
            <div className="run-modal-head">
              <div>
                <div className="run-modal-title">
                  {selectedRun.entry.jobTitle || "Untitled role"}
                  <span className="run-src">
                    {PLATFORMS[selectedRun.entry.platform]?.label || selectedRun.entry.platform}
                  </span>
                </div>
                <div className="run-modal-sub">
                  {selectedRun.entry.clientName || "-"} ·{" "}
                  {new Date(selectedRun.entry.timestamp).toLocaleString()}
                  {selectedRun.entry.location ? ` · ${selectedRun.entry.location}` : ""} ·{" "}
                  {selectedRun.entry.candidateCount} found · {selectedRun.entry.revealedCount} revealed
                </div>
              </div>
              <button
                className="run-modal-close"
                onClick={() => setSelectedRun(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="run-modal-body">
              {selectedRun.loading ? (
                <div className="loading-block">
                  <div className="spinner" />
                  <div className="working-note">Loading this run…</div>
                </div>
              ) : selectedRun.candidates.length === 0 ? (
                <div className="empty">
                  <div className="big">No candidates saved for this run</div>
                  <div className="small">
                    Runs recorded before snapshots were added may not have their candidates stored.
                  </div>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="cand">
                    <thead>
                      <tr>
                        <th>Priority</th>
                        <th>Name</th>
                        <th>Title</th>
                        <th>Company</th>
                        <th>Location</th>
                        <th>Match %</th>
                        <th>Number</th>
                        <th>Contact?</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedRun.candidates.map((c, i) => {
                        const phone = pick(c, COL.number);
                        const pct = Number(pick(c, COL.match) || 0);
                        const pri = pick(c, COL.priority) || "Low";
                        const contact = pick(c, COL.contact);
                        const contactYes = contactReady(contact);
                        return (
                          <tr
                            key={pick(c, COL.candidateId) || `mrow-${i}`}
                            className="cand-row"
                            style={{ animationDelay: `${Math.min(i, 24) * 14}ms` }}
                          >
                            <td>
                              <span className={`pill pri-${pri}`}>{pri}</span>
                            </td>
                            <td>
                              <span className="cand-name">{pick(c, COL.name) || <Dash />}</span>
                            </td>
                            <td className="cell-soft">{pick(c, COL.title) || <Dash />}</td>
                            <td className="cell-soft">{pick(c, COL.company) || <Dash />}</td>
                            <td className="cell-soft">{pick(c, COL.location) || <Dash />}</td>
                            <td>
                              <div className="match-bar-wrap">
                                <span className="match-num mono">{pct}%</span>
                                <span className="match-bar">
                                  <span
                                    className="match-fill"
                                    style={{ width: `${Math.min(100, pct)}%`, background: matchColor(pct) }}
                                  />
                                </span>
                              </div>
                            </td>
                            <td>
                              {phone ? (
                                <div className="phone-wrap">
                                  <span className="phone-cell mono">{phone}</span>
                                  <button className="copy-btn" onClick={() => copyText(phone, `m${i}`)}>
                                    {copiedKey === `m${i}` ? "Copied" : "Copy"}
                                  </button>
                                </div>
                              ) : (
                                <Dash />
                              )}
                            </td>
                            <td>
                              {contact ? (
                                <span className={`contact-pill ${contactYes ? "yes" : "no"}`}>{contact}</span>
                              ) : (
                                <Dash />
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Dash() {
  return <span className="muted-dash">-</span>;
}
