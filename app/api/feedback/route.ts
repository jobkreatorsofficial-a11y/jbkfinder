import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 30;

// Records a recruiter's verdict on one candidate, and reads the precision
// number back.
//
// This is the only input the system has for telling whether its shortlists are
// actually good. Nothing else here can answer "are the people we surface worth
// calling", because the quality score is the system marking its own homework
// until a human disagrees with it. Both actions go to the shared candidate
// database workflow in n8n, which owns the single Postgres credential.

const DB_WEBHOOK = ["N8N_WEBHOOK_URL_DB", "N8N_WEBHOOK_URL"];

function resolveDbWebhook(): string {
  for (const n of DB_WEBHOOK) {
    const v = String(process.env[n] || "").trim();
    if (v) return v;
  }
  return "";
}

async function callDb(payload: Record<string, unknown>) {
  const url = resolveDbWebhook();
  if (!url) {
    return {
      ok: false as const,
      error: `The candidate database endpoint is not configured. Set ${DB_WEBHOOK[0]}.`,
      status: 500,
    };
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    return { ok: false as const, error: `${res.status} ${text.slice(0, 160)}`, status: 502 };
  }
  try {
    const parsed = JSON.parse(text);
    // The workflow responds with all entries, so a single row arrives wrapped.
    return { ok: true as const, data: Array.isArray(parsed) ? parsed[0] ?? {} : parsed };
  } catch {
    return { ok: false as const, error: "The database workflow returned no usable JSON.", status: 502 };
  }
}

// POST: record one verdict.
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request body." }, { status: 400 });
  }

  const source = String(body.source ?? "").trim();
  const candidateId = String(body.candidateId ?? "").trim();
  const verdict = String(body.verdict ?? "").trim().toLowerCase();

  if (!source || !candidateId) {
    return NextResponse.json(
      { ok: false, error: "A verdict needs both the source and the candidate id." },
      { status: 400 }
    );
  }
  if (verdict !== "good" && verdict !== "bad") {
    return NextResponse.json(
      { ok: false, error: "Verdict must be good or bad." },
      { status: 400 }
    );
  }

  const out = await callDb({
    action: "feedback",
    source,
    candidateId,
    jobTitle: String(body.jobTitle ?? ""),
    clientName: String(body.clientName ?? ""),
    recruiter: String(body.recruiter ?? ""),
    verdict,
    reason: String(body.reason ?? ""),
  });

  if (!out.ok) return NextResponse.json({ ok: false, error: out.error }, { status: out.status });
  return NextResponse.json({ ok: true, result: out.data });
}

// GET: read precision at N for a job title, or across all of them.
export async function GET(req: NextRequest) {
  const jobTitle = req.nextUrl.searchParams.get("jobTitle") || "";
  const topN = Number(req.nextUrl.searchParams.get("topN") || 10) || 10;

  const out = await callDb({ action: "precision", jobTitle, topN });
  if (!out.ok) return NextResponse.json({ ok: false, error: out.error }, { status: out.status });
  return NextResponse.json({ ok: true, precision: out.data });
}
