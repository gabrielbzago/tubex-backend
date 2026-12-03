import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { OWNER_EMAILS, lookupPlanByEmail } from "@/lib/tubex-plan";

/**
 * Pacote agência da extensão TubeX (v4.4.61, em teste só para o Owner).
 *
 * A extensão não tem sessão do Supabase: identifica a pessoa pelo token Google
 * (mesmo padrão de /api/achievements/extension). Ações:
 *  - team_list / team_add / team_remove: equipe (tubex_agency_members).
 *    O backend planoSB dá ao membro o plano do dono.
 *  - report_publish / report_list / report_delete: relatório do cliente por
 *    link público (tubex_client_reports), página /relatorio/<id>.
 * Precisa da migração supabase/migrations/20261203_tubex_agency.sql.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Cache-Control": "no-store" };
const json = (body: any, status = 200) => NextResponse.json(body, { status, headers: cors });
export async function OPTIONS() { return new NextResponse(null, { status: 204, headers: cors }); }

const AGENCY_PLANS = new Set(["owner", "agency"]);
const MAX_SEATS = 10; // provisório, enquanto não há preço/limites do plano de agência
const SITE = (process.env.TUBEX_APP_URL || "https://www.tubexai.com.br").replace(/\/+$/, "");
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

async function googleEmail(token: string) {
  const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok) return { error: "google_auth_required" as const };
  const email = String(d?.email || "").trim().toLowerCase();
  if (!email || d?.email_verified !== true) return { error: "google_email_unverified" as const };
  return { email };
}

async function isAgencyOwner(email: string) {
  if (OWNER_EMAILS.has(email)) return true;
  try { const p = await lookupPlanByEmail(email); return AGENCY_PLANS.has(String(p.plan || "").toLowerCase()); } catch { return false; }
}

async function listMembers(owner: string) {
  const { data, error } = await supabaseAdmin.from("tubex_agency_members")
    .select("member_email,role,created_at,last_seen_at").eq("owner_email", owner).eq("status", "active").order("created_at");
  if (error) throw new Error("db_error: " + error.message);
  return data || [];
}

// Limpa o relatório antes de guardar: só os campos que a página usa, com tamanhos limitados.
function cleanReport(r: any) {
  const s = (v: any, n: number) => String(v ?? "").slice(0, n);
  const n = (v: any) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
  const logo = typeof r?.brand?.logo === "string" && /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(r.brand.logo) && r.brand.logo.length < 300000 ? r.brand.logo : "";
  const a = r?.analytics;
  const p = r?.previous;
  return {
    v: 1, generatedAt: s(r?.generatedAt, 40), days: [7, 28, 90].includes(n(r?.days)) ? n(r.days) : 28,
    channel: { id: s(r?.channel?.id, 40), title: s(r?.channel?.title, 120), handle: s(r?.channel?.handle, 120), thumb: /^https:\/\/yt\d?\.ggpht\.com\/|^https:\/\/yt3\.googleusercontent\.com\//.test(String(r?.channel?.thumb || "")) ? s(r.channel.thumb, 400) : "", subscribers: n(r?.channel?.subscribers), hiddenSubs: !!r?.channel?.hiddenSubs, views: n(r?.channel?.views), videos: n(r?.channel?.videos) },
    growth: r?.growth ? { since: s(r.growth.since, 12), subscribers: n(r.growth.subscribers), views: n(r.growth.views), videos: n(r.growth.videos) } : null,
    analytics: a ? { start: s(a.start, 12), end: s(a.end, 12), views: n(a.views), hours: n(a.hours), avgViewSec: n(a.avgViewSec), subsNet: n(a.subsNet), likes: n(a.likes), comments: n(a.comments), shares: n(a.shares) } : null,
    previous: p ? { views: n(p.views), hours: n(p.hours), subsNet: n(p.subsNet) } : null,
    uploads: { inPeriod: n(r?.uploads?.inPeriod), capped: !!r?.uploads?.capped, medianRecent: n(r?.uploads?.medianRecent) },
    videos: (Array.isArray(r?.videos) ? r.videos : []).slice(0, 30).map((v: any) => ({ id: s(v.id, 11), title: s(v.title, 160), views: n(v.views), published: s(v.published, 40), short: !!v.short })),
    top: Array.isArray(r?.top) ? r.top.slice(0, 10).map((v: any) => ({ id: s(v.id, 11), title: s(v.title, 160), views: n(v.views), hours: n(v.hours), avgPct: n(v.avgPct) })) : null,
    source: r?.analytics ? "analytics" : "public",
    brand: { name: s(r?.brand?.name, 80), color: /^#[0-9a-f]{6}$/i.test(String(r?.brand?.color || "")) ? r.brand.color : "#ffd400", logo, note: s(r?.brand?.note, 600), hideTubex: !!r?.brand?.hideTubex },
  };
}

export async function POST(request: Request) {
  try {
    const body: any = await request.json().catch(() => ({}));
    const token = String(body?.googleAccessToken || "").trim();
    if (!token) return json({ success: false, error: "google_auth_required" }, 401);
    const who = await googleEmail(token);
    if ("error" in who) return json({ success: false, error: who.error }, 401);
    const email = who.email;
    if (!(await isAgencyOwner(email))) return json({ success: false, error: "agency_plan_required" }, 403);

    const action = String(body?.action || "");

    if (action === "team_list") return json({ success: true, members: await listMembers(email), max_seats: MAX_SEATS });

    if (action === "team_add") {
      const member = String(body?.email || "").trim().toLowerCase();
      const role = body?.role === "viewer" ? "viewer" : "editor";
      if (!EMAIL_RE.test(member) || member.length > 200) return json({ success: false, error: "invalid_email" }, 400);
      if (member === email) return json({ success: false, error: "cannot_add_self" }, 400);
      const cur = await listMembers(email);
      if (!cur.some((m: any) => m.member_email === member) && cur.length >= MAX_SEATS) return json({ success: false, error: "seat_limit" }, 409);
      const { error } = await supabaseAdmin.from("tubex_agency_members").upsert(
        { owner_email: email, member_email: member, role, status: "active", updated_at: new Date().toISOString() },
        { onConflict: "owner_email,member_email" });
      if (error) return json({ success: false, error: "db_error: " + error.message }, 500);
      return json({ success: true, members: await listMembers(email), max_seats: MAX_SEATS });
    }

    if (action === "team_remove") {
      const member = String(body?.email || "").trim().toLowerCase();
      const { error } = await supabaseAdmin.from("tubex_agency_members").update({ status: "removed", updated_at: new Date().toISOString() }).eq("owner_email", email).eq("member_email", member);
      if (error) return json({ success: false, error: "db_error: " + error.message }, 500);
      return json({ success: true, members: await listMembers(email), max_seats: MAX_SEATS });
    }

    if (action === "report_publish") {
      const report = cleanReport(body?.report || {});
      if (!report.channel.id) return json({ success: false, error: "invalid_report" }, 400);
      const id = randomBytes(12).toString("base64url");
      const { data, error } = await supabaseAdmin.from("tubex_client_reports").insert({
        id, owner_email: email, channel_id: report.channel.id, channel_title: report.channel.title, days: report.days, payload: report,
      }).select("id,expires_at").single();
      if (error) return json({ success: false, error: "db_error: " + error.message }, 500);
      return json({ success: true, id: data.id, url: `${SITE}/relatorio/${data.id}`, expires_at: data.expires_at });
    }

    if (action === "report_list") {
      const { data, error } = await supabaseAdmin.from("tubex_client_reports").select("id,channel_title,days,views,created_at,expires_at")
        .eq("owner_email", email).gt("expires_at", new Date().toISOString()).order("created_at", { ascending: false }).limit(50);
      if (error) return json({ success: false, error: "db_error: " + error.message }, 500);
      return json({ success: true, reports: (data || []).map((r: any) => ({ ...r, url: `${SITE}/relatorio/${r.id}` })) });
    }

    if (action === "report_delete") {
      const id = String(body?.id || "");
      const { error } = await supabaseAdmin.from("tubex_client_reports").delete().eq("owner_email", email).eq("id", id);
      if (error) return json({ success: false, error: "db_error: " + error.message }, 500);
      return json({ success: true });
    }

    return json({ success: false, error: "unknown_action" }, 400);
  } catch (e: any) {
    console.error("[TubeX agency ext]", e?.message || e);
    return json({ success: false, error: "server_error" }, 500);
  }
}
