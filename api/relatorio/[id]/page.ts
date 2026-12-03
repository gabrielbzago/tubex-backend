import type { Metadata } from "next";
import type { CSSProperties } from "react";
import { notFound } from "next/navigation";
import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * Relatório do cliente publicado pela Central da Agência da extensão (v4.4.61).
 * Link público, sem login, válido por 90 dias. Os dados já chegam limpos pela
 * rota /api/agency/extension e o React escapa todo o texto.
 */
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Relatório do canal", robots: { index: false, follow: false } };

const fmt = (n: number | null | undefined) => {
  if (n == null) return "—";
  const v = Number(n || 0);
  const s = (x: number, u: string) => x.toFixed(1).replace(".0", "").replace(".", ",") + " " + u;
  if (Math.abs(v) >= 1e9) return s(v / 1e9, "bi");
  if (Math.abs(v) >= 1e6) return s(v / 1e6, "mi");
  if (Math.abs(v) >= 1e3) return s(v / 1e3, "mil");
  return String(Math.round(v));
};
const dateBR = (s: string) => (s ? new Date(s).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "—");
const pct = (a?: number | null, b?: number | null) => (a == null || !b ? null : (a - b) / Math.abs(b));

export default async function Relatorio({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[A-Za-z0-9_-]{10,40}$/.test(id)) notFound();
  const { data } = await supabaseAdmin.from("tubex_client_reports").select("payload,expires_at").eq("id", id).maybeSingle();
  if (!data || new Date(data.expires_at).getTime() < Date.now()) notFound();
  supabaseAdmin.rpc("tubex_client_report_seen", { p_id: id }).then(() => {}, () => {});

  const D: any = data.payload;
  const B = D.brand || {};
  const color = /^#[0-9a-f]{6}$/i.test(B.color || "") ? B.color : "#ffd400";
  const a = D.analytics, p = D.previous, c = D.channel;
  const delta = (x?: number | null, y?: number | null) => {
    const q = pct(x, y);
    return q == null ? null : <em style={{ display: "block", fontStyle: "normal", fontSize: 12, color: q >= 0 ? "#15803d" : "#b91c1c" }}>{q >= 0 ? "+" : ""}{Math.round(q * 100)}% vs período anterior</em>;
  };
  const mins = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const kpis: [string, string, any][] = a
    ? [["Views", fmt(a.views), delta(a.views, p?.views)], ["Horas assistidas", fmt(a.hours), delta(a.hours, p?.hours)], ["Inscritos (saldo)", (a.subsNet >= 0 ? "+" : "") + fmt(a.subsNet), p ? <em style={{ display: "block", fontStyle: "normal", fontSize: 12, color: "#6b7280" }}>{p.subsNet >= 0 ? "+" : ""}{fmt(p.subsNet)} no período anterior</em> : null], ["Duração média", mins(a.avgViewSec), null], ["Curtidas", fmt(a.likes), null], ["Comentários", fmt(a.comments), null]]
    : [["Inscritos", c.hiddenSubs ? "oculto" : fmt(c.subscribers), D.growth ? <em style={{ display: "block", fontStyle: "normal", fontSize: 12, color: D.growth.subscribers >= 0 ? "#15803d" : "#b91c1c" }}>{D.growth.subscribers >= 0 ? "+" : ""}{fmt(D.growth.subscribers)} no período</em> : null], ["Views no período", D.growth ? fmt(D.growth.views) : "—", null], ["Vídeos novos", String(D.uploads?.inPeriod ?? 0) + (D.uploads?.capped ? "+" : ""), null], ["Views totais", fmt(c.views), null], ["Vídeos no canal", fmt(c.videos), null], ["Mediana recente", fmt(D.uploads?.medianRecent) + " views", null]];

  const box: CSSProperties = { border: "1px solid #e5e7eb", borderRadius: 12, padding: "12px 14px" };
  const th: CSSProperties = { textAlign: "left", fontSize: 12, color: "#6b7280", borderBottom: `2px solid ${color}`, padding: 6 };
  const td: CSSProperties = { padding: "7px 6px", borderBottom: "1px solid #eef0f2" };

  return (
    <div style={{ minHeight: "100vh", background: "#f4f5f7", color: "#16191d", font: "14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif", padding: "16px" }}>
      <div style={{ maxWidth: 900, margin: "8px auto", background: "#fff", borderRadius: 16, overflow: "hidden", boxShadow: "0 8px 30px rgba(0,0,0,.08)" }}>
        <header style={{ padding: "24px 24px", borderTop: `8px solid ${color}`, display: "flex", gap: 16, alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 12, alignItems: "center", flex: 1, minWidth: 220 }}>
            {c.thumb ? <img src={c.thumb} alt="" width={52} height={52} style={{ borderRadius: "50%" }} /> : null}
            <div>
              <h1 style={{ margin: 0, fontSize: 22 }}>{c.title}</h1>
              <div style={{ color: "#6b7280" }}>Relatório dos últimos {D.days} dias{a ? ` (${dateBR(a.start + "T12:00:00")} a ${dateBR(a.end + "T12:00:00")})` : ""}{B.name ? ` · ${B.name}` : ""}</div>
            </div>
          </div>
          {B.logo ? <img src={B.logo} alt={B.name || ""} style={{ maxHeight: 48, maxWidth: 160, objectFit: "contain" }} /> : null}
        </header>
        <main style={{ padding: "0 24px 24px" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", gap: 12 }}>
            {kpis.map(([l, v, d]) => (<div key={l} style={box}><span style={{ display: "block", fontSize: 12, color: "#6b7280" }}>{l}</span><b style={{ fontSize: 22 }}>{v}</b>{d}</div>))}
          </div>
          {D.top?.length ? (<>
            <h2 style={{ fontSize: 15, margin: "28px 0 10px" }}>Vídeos mais vistos no período</h2>
            <div style={{ overflowX: "auto" }}><table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}><thead><tr><th style={th}>Vídeo</th><th style={th}>Views</th><th style={th}>Horas</th><th style={th}>% assistido</th></tr></thead>
              <tbody>{D.top.map((v: any) => (<tr key={v.id}><td style={td}>{v.title}</td><td style={td}>{fmt(v.views)}</td><td style={td}>{fmt(v.hours)}</td><td style={td}>{v.avgPct}%</td></tr>))}</tbody></table></div>
          </>) : null}
          <h2 style={{ fontSize: 15, margin: "28px 0 10px" }}>Vídeos publicados no período</h2>
          {D.videos?.length ? (
            <div style={{ overflowX: "auto" }}><table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}><thead><tr><th style={th}>Vídeo</th><th style={th}>Publicado</th><th style={th}>Views até hoje</th></tr></thead>
              <tbody>{D.videos.map((v: any) => (<tr key={v.id}><td style={td}>{v.title}{v.short ? <small> (Short)</small> : null}</td><td style={td}>{dateBR(v.published)}</td><td style={td}>{fmt(v.views)}</td></tr>))}</tbody></table></div>
          ) : <p style={{ color: "#6b7280" }}>Nenhum vídeo novo no período.</p>}
          {B.note ? <div style={{ marginTop: 24, padding: "14px 16px", borderLeft: `4px solid ${color}`, background: "#fafafa", borderRadius: 8, whiteSpace: "pre-wrap" }}>{B.note}</div> : null}
          <p style={{ color: "#6b7280", fontSize: 12, marginTop: 20 }}>{a ? "Fonte: YouTube Analytics do canal." : "Fonte: dados públicos do YouTube. Views do período = diferença entre as leituras diárias."} Gerado em {new Date(D.generatedAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.</p>
        </main>
        <footer style={{ padding: "14px 24px", fontSize: 12, color: "#9ca3af", borderTop: "1px solid #f0f0f0", display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <span>{B.name || ""}</span><span>{B.hideTubex ? "" : <a href="https://www.tubexai.com.br" style={{ color: "#9ca3af" }}>Feito com TubeX</a>}</span>
        </footer>
      </div>
    </div>
  );
}
