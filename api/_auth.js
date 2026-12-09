// ======================================================
// 🔐 TubeX — login verificado no backend (2026-12-04)
// ------------------------------------------------------
// Arquivo com "_" no começo: a Vercel NÃO cria rota para ele. Suba junto com
// as outras funções, na mesma pasta (api/).
//
// Antes, as rotas confiavam no e-mail/plano mandados no corpo, com uma chave
// (x-api-key) que fica dentro da extensão e qualquer um lê. Agora:
//   1. A extensão manda "Authorization: Bearer <token Google do login>".
//      (O site manda o token do Supabase ou, servidor→servidor, a chave secreta
//      TUBEX_SERVER_KEY no header x-tubex-server-key.)
//   2. O backend confere o token no Google/Supabase e descobre o e-mail real.
//   3. O plano sai do e-mail verificado (mesma busca do planoSB), nunca do corpo.
//
// Transição (sem quebrar versões antigas da extensão):
//   - TUBEX_REQUIRE_AUTH vazio: quem chega sem token passa como antes, só fica
//     no log "[auth] sem token". Quem chega COM token já usa plano/cota do servidor.
//   - TUBEX_REQUIRE_AUTH=1: sem token válido = 401 login_required.
//
// Variáveis (Vercel):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY  (já existem)
//   GOOGLE_OAUTH_CLIENT_ID                   (já existe: cliente Google do Supabase)
//   GOOGLE_OAUTH_CLIENT_IDS                  (opcional: outros client IDs aceitos, separados por vírgula)
//   TUBEX_LINK_SECRET                        (opcional: segredo do passe do canal de marca; sem ele usa a service role)
//   TUBEX_SERVER_KEY                         (segredo compartilhado com o site, servidor→servidor)
//   TUBEX_REQUIRE_AUTH                       ("1" na etapa 3)
//   TUBEX_QUOTA_JSON                         (opcional: troca os limites diários, ex. {"ai":{"free":40}})
// ======================================================

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

let __supabase = null;
function sb() {
  if (!__supabase) __supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return __supabase;
}

const norm = (v) => String(v || "").trim().toLowerCase();
export const isBrandEmail = (email) => /@pages\.plusgoogle\.com$/i.test(norm(email));
export const authRequired = () => String(process.env.TUBEX_REQUIRE_AUTH || "").trim() === "1";

// Cliente OAuth da extensão (manifest.json → oauth2.client_id). O do Supabase vem da env.
const EXTENSION_CLIENT_ID = "396485544021-balb6aebgafbh75e3rbvvkl07t087fla.apps.googleusercontent.com";
function allowedGoogleClients() {
  return new Set([
    EXTENSION_CLIENT_ID,
    ...String(process.env.GOOGLE_OAUTH_CLIENT_IDS || "").split(","),
    process.env.GOOGLE_OAUTH_CLIENT_ID || "",
  ].map((v) => String(v).trim()).filter(Boolean));
}

const OWNER_EMAILS = new Set(
  ["gabrielbzago@gmail.com", process.env.TUBEX_OWNER_EMAIL || ""].map(norm).filter(Boolean)
);
const PLAN_RANK = { free: 0, start: 1, member: 2, pro: 3, expert: 4, owner: 5 };
const rank = (p) => PLAN_RANK[norm(p)] ?? 0;

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
}
function bearer(req) {
  const m = String(req.headers.authorization || req.headers.Authorization || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// ======================================================
// 🎫 PASSE DO CANAL DE MARCA
// Quem entra com um canal de marca recebe do Google um e-mail técnico
// (...@pages.plusgoogle.com), sem assinatura. Quando a conta principal (e-mail
// normal) consulta o planoSB com token verificado, o backend devolve um passe
// assinado (HMAC). A extensão guarda e manda em x-tubex-principal-pass; com ele
// o canal de marca usa o plano da conta principal. Sem passe, fica o plano do
// próprio e-mail verificado.
// ======================================================
const PASS_PREFIX = "tubex-ext-principal:";
const PASS_TTL_MS = 90 * 24 * 60 * 60_000;
function passSecret() {
  return String(process.env.TUBEX_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "");
}
export function issuePrincipalPass(email) {
  const e = norm(email);
  if (!passSecret() || !e || isBrandEmail(e)) return null;
  const payload = Buffer.from(JSON.stringify({ e, x: Date.now() + PASS_TTL_MS })).toString("base64url");
  const sig = createHmac("sha256", passSecret()).update(PASS_PREFIX + payload).digest("base64url");
  return `${payload}.${sig}`;
}
function readPrincipalPass(req) {
  const raw = String(req.headers["x-tubex-principal-pass"] || "").trim();
  if (!raw || !passSecret()) return "";
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return "";
  const expected = createHmac("sha256", passSecret()).update(PASS_PREFIX + payload).digest("base64url");
  if (!safeEqual(expected, sig)) return "";
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const e = norm(data?.e);
    if (!e || isBrandEmail(e) || !(Number(data?.x) > Date.now())) return "";
    return e;
  } catch { return ""; }
}

// ======================================================
// 👤 verifiedUser(req)
// Retorna { email, emails, planEmail, source } ou null.
//   email     = e-mail que o Google/Supabase confirmou
//   emails    = e-mails que comprovadamente são desta pessoa
//   planEmail = e-mail usado para plano e cota (principal, no canal de marca)
// Cache por token (sha256) por 5 minutos.
// ======================================================
const TOKEN_TTL = 5 * 60_000;
const tokenCache = new Map();

async function verifySupabase(token) {
  try {
    const { data, error } = await sb().auth.getUser(token);
    const u = data?.user;
    if (error || !u?.id) return null;
    const emails = new Set();
    if (u.email) emails.add(norm(u.email));
    for (const id of u.identities || []) {
      const e = id?.identity_data?.email || id?.email;
      if (e) emails.add(norm(e));
    }
    // Só o servidor grava app_metadata (e-mail de compra confirmado por código,
    // e-mail principal do canal de marca via passe assinado no site).
    const linked = u.app_metadata?.tubex_plan_emails;
    if (Array.isArray(linked)) for (const e of linked) if (e) emails.add(norm(e));
    const list = [...emails].filter(Boolean);
    if (!list.length) return null;
    return { email: norm(u.email) || list[0], emails: list, source: "supabase", userId: u.id };
  } catch { return null; }
}

async function verifyGoogle(token) {
  try {
    const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const info = await r.json().catch(() => null);
    if (!info || !(Number(info.expires_in) > 0)) return null;
    const clients = allowedGoogleClients();
    const azp = String(info.azp || ""), aud = String(info.aud || "");
    if (clients.size && !clients.has(azp) && !clients.has(aud)) {
      console.warn("[auth] token Google de outro app recusado", { azp, aud });
      return null;
    }
    const email = norm(info.email);
    const verified = info.email_verified === true || info.email_verified === "true";
    // Canal de marca pode vir sem e-mail: ainda é um token válido do nosso app,
    // mas a identidade só vale com o passe da conta principal (abaixo).
    if (email && !verified) return null;
    return { email, emails: email ? [email] : [], source: "google", sub: String(info.sub || "") };
  } catch { return null; }
}

export async function verifiedUser(req) {
  const token = bearer(req);
  if (!token) return null;
  const key = createHash("sha256").update(token).digest("hex");
  const hit = tokenCache.get(key);
  let base;
  if (hit && Date.now() - hit.at < TOKEN_TTL) base = hit.value;
  else {
    // JWT do Supabase (site) começa com "eyJ" e tem 3 partes; senão é token Google.
    base = /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(token) ? await verifySupabase(token) : null;
    if (!base) base = await verifyGoogle(token);
    tokenCache.set(key, { at: Date.now(), value: base });
    if (tokenCache.size > 2000) tokenCache.delete(tokenCache.keys().next().value);
  }
  if (!base) return null;

  const user = { ...base, emails: [...base.emails] };
  user.planEmail = user.email;
  if (!user.email || isBrandEmail(user.email)) {
    const principal = readPrincipalPass(req);
    if (principal) {
      user.emails.push(principal);
      user.planEmail = principal;
      user.principal = principal;
    }
  }
  if (!user.planEmail) return null; // token válido, mas sem e-mail e sem passe: não dá para identificar
  return user;
}

// ======================================================
// 💳 PLANO — mesma busca do planoSB (extraída daqui para os dois usarem)
// planPayloadFor(email) devolve EXATAMENTE a resposta que o planoSB dava.
// ======================================================
const EXPERT_EQUIVALENT_PLANS = new Set(["legend", "corporate"]);
const AGENCY_PLANS = new Set(["owner", "agency"]);

async function teamPlanFor(email){
  try{
    const supabase = sb();
    const { data: m, error } = await supabase
      .from("tubex_agency_members")
      .select("owner_email, role")
      .eq("member_email", email)
      .eq("status", "active")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error || !m?.owner_email) return null;
    const owner = String(m.owner_email).toLowerCase().trim();
    let ok = OWNER_EMAILS.has(owner);
    if (!ok) {
      const { data: o } = await supabase.from("users").select("plan,status").ilike("email", owner).maybeSingle();
      const op = String(o?.plan || "").toLowerCase().trim();
      const os = String(o?.status || "").toLowerCase().trim();
      ok = op === "owner" || (AGENCY_PLANS.has(op) && ["active","approved","trialing","past_due"].includes(os));
    }
    if (!ok) return null;
    supabase.from("tubex_agency_members").update({ last_seen_at: new Date().toISOString() })
      .eq("member_email", email).eq("owner_email", owner).then(() => {}, () => {});
    return {
      success: true, fallback: false, source: "agency_team", email,
      plan: "expert", plano: "expert", tier_name: "agency_team", status: "active",
      team: { owner_email: owner, role: m.role === "viewer" ? "viewer" : "editor" }
    };
  }catch(e){
    console.warn("⚠ team lookup:", e?.message || e);
    return null;
  }
}

async function manualSheetPlanFor(email) {
  if (String(process.env.TUBEX_SHEETS_FALLBACK || '').trim() !== '1' || !process.env.SHEETS_URL) return null;
  try {
    const response = await fetch(process.env.SHEETS_URL + '?email=' + encodeURIComponent(email), { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const data = await response.json();
    let plan = String(data?.plano || data?.plan || '').toLowerCase().trim();
    if (plan === 'basic' || plan === 'starter') plan = 'start';
    if (EXPERT_EQUIVALENT_PLANS.has(plan)) plan = 'expert';
    if (!['start', 'pro', 'expert'].includes(plan)) return null;
    console.info('[plan] plano manual de contingência validado no Sheets:', plan);
    return { success: true, fallback: true, source: 'sheets', email, plan, status: 'approved' };
  } catch (err) {
    console.warn('[plan] fallback manual de Sheets indisponível:', String(err?.message || err));
    return null;
  }
}

export async function planPayloadFor(email) {
  try {
    const { data: rowsRaw, error } = await sb()
      .from("users")
      .select("email, plan, status, affiliate_code, stripe_customer_id")
      .ilike("email", email)
      .limit(10);
    let data = null;
    if (error) {
      console.error("💥 supabase error:", error);
      // Fallback manual só quando TUBEX_SHEETS_FALLBACK=1, inclusive em emergência.
      const manualPlan = await manualSheetPlanFor(email);
      if (manualPlan) return manualPlan;
      return { success: false, error: "plan_lookup_failed", fallback: true };
    }
    // [hotfix 2026-12-05] Antes era maybeSingle(): com 2+ linhas do mesmo e-mail
    // (ex.: upgrade que deixou a linha antiga) dava erro e o cliente caía em free.
    // Agora fica a MELHOR linha válida (owner > plano pago ativo > resto).
    const rows = Array.isArray(rowsRaw) ? rowsRaw : [];
    const okStatus = (r) => ["active","approved","trialing","past_due"].includes(String(r?.status || "").toLowerCase().trim());
    const rowPlan = (r) => {
      let pl = String(r?.plan || "free").toLowerCase().trim();
      if (pl === "basic" || pl === "starter") pl = "start";
      if (EXPERT_EQUIVALENT_PLANS.has(pl)) pl = "expert";
      return pl;
    };
    const score = (r) => rowPlan(r) === "owner" ? 100 : (okStatus(r) ? 10 + rank(rowPlan(r)) : 0);
    for (const r of rows) if (!data || score(r) > score(data)) data = r;
    if (rows.length > 1) console.warn("[plan] e-mail com linhas duplicadas em users:", email, rows.length);

    if (!data) {
      const manualPlan = await manualSheetPlanFor(email);
      if (manualPlan) return manualPlan;
      const teamNotFound = await teamPlanFor(email);
      if (teamNotFound) return teamNotFound;
      return { success: true, plan: "free", plano: "free", fallback: false };
    }

    let plan = String(data.plan || "free").toLowerCase().trim();
    if (plan === "basic" || plan === "starter") plan = "start";
    const tierName = plan;
    if (EXPERT_EQUIVALENT_PLANS.has(plan)) plan = "expert";
    const status = String(data.status || "inactive").toLowerCase().trim();

    if (plan === "owner") {
      return { success: true, fallback: false, email: data.email, plan: "owner", plano: "owner", status: "active",
        affiliate_code: data.affiliate_code || null, stripe_customer_id: data.stripe_customer_id || null };
    }
    if (!["active","approved","trialing","past_due"].includes(status)) {
      const teamInactive = await teamPlanFor(email);
      if (teamInactive) return teamInactive;
      const manualPlan = await manualSheetPlanFor(email);
      if (manualPlan) return manualPlan;
      return { success: true, plan: "free", status, fallback: false };
    }
    if (plan === "free") {
      const teamFree = await teamPlanFor(email);
      if (teamFree) return teamFree;
      const manualPlan = await manualSheetPlanFor(email);
      if (manualPlan) return manualPlan;
    }
    return { success: true, fallback: false, email: data.email, plan, plano: plan, tier_name: tierName, status,
      affiliate_code: data.affiliate_code || null, stripe_customer_id: data.stripe_customer_id || null };
  } catch (e) {
    console.error("💥 erro geral plano:", e);
    return { success: false, error: "plan_lookup_failed", fallback: true };
  }
}

// Plano "certo" de um e-mail: null quando não deu para saber (erro técnico).
const planCache = new Map();
async function planOf(email) {
  const e = norm(email);
  if (!e) return "free";
  if (OWNER_EMAILS.has(e)) return "owner";
  const hit = planCache.get(e);
  if (hit && Date.now() - hit.at < TOKEN_TTL) return hit.plan;
  const p = await planPayloadFor(e);
  let plan = p && p.success !== false ? norm(p.plan || p.plano || "free") || "free" : null;
  // [hotfix 2026-12-05] planPayloadFor usa maybeSingle: com linhas duplicadas do mesmo
  // e-mail em users ele dá erro. Aqui lemos até 5 linhas e ficamos com a melhor.
  if (plan === null || plan === "free") {
    const best = await bestRowPlan(e);
    if (best && (plan === null || rank(best) > rank(plan))) plan = best;
  }
  if (plan === null) return null;
  planCache.set(e, { at: Date.now(), plan });
  if (planCache.size > 5000) planCache.delete(planCache.keys().next().value);
  return plan;
}

const VALID_STATUS = new Set(["active", "approved", "trialing", "past_due"]);
async function bestRowPlan(email) {
  try {
    const { data, error } = await sb().from("users").select("plan,status")
      .ilike("email", email).limit(5);
    if (error) return null;
    let best = "free";
    for (const r of data || []) {
      let pl = norm(r?.plan || "free");
      if (pl === "basic" || pl === "starter") pl = "start";
      if (pl === "legend" || pl === "corporate") pl = "expert";
      if (pl !== "owner" && !VALID_STATUS.has(norm(r?.status))) continue;
      if (rank(pl) > rank(best)) best = pl;
    }
    return best;
  } catch { return null; }
}

// [hotfix 2026-12-05] E-mails que o SITE vinculou a esta conta (app_metadata.tubex_plan_emails:
// "assinei com outro e-mail" com código, ou o e-mail principal do canal de marca). Antes, o token
// Google só olhava o e-mail do login e a pessoa com assinatura em outro e-mail virava FREE.
const linkedCache = new Map();
async function linkedEmailsOf(email) {
  const e = norm(email);
  if (!e) return [];
  const hit = linkedCache.get(e);
  if (hit && Date.now() - hit.at < TOKEN_TTL) return hit.list;
  let list = [];
  try {
    const { data: id, error } = await sb().rpc("tubex_auth_user_id_by_email", { p_email: e });
    if (!error && id) {
      const { data } = await sb().auth.admin.getUserById(String(id));
      const u = data?.user;
      const raw = u?.app_metadata?.tubex_plan_emails;
      if (Array.isArray(raw)) list = raw.map(norm).filter(Boolean).slice(0, 5);
    }
  } catch {}
  linkedCache.set(e, { at: Date.now(), list });
  return list;
}

// Melhor plano entre os e-mails comprovados da pessoa. null = não deu para saber.
export async function resolvePlanFor(user) {
  if (!user) return null;
  // Google: só o e-mail do login (ou o principal do canal de marca), decisão de 2026-12-03.
  // Supabase: login + identidades + e-mails vinculados pelo servidor.
  const emails = user.source === "supabase" ? [...user.emails] : [user.planEmail, ...(await linkedEmailsOf(user.planEmail))];
  const plans = await Promise.all([...new Set(emails.filter(Boolean))].map(planOf));
  const known = plans.filter((p) => p !== null);
  if (!known.length) return null;
  return known.reduce((best, p) => (rank(p) > rank(best) ? p : best), "free");
}

// ======================================================
// 🚦 requireUser(req, res, { route, body })
// Devolve:
//   { ok:false }                       → resposta 401 já enviada (pare a rota)
//   { ok:true, trusted:true }          → chamada servidor→servidor do site (confia no corpo)
//   { ok:true, user, plan }            → token válido: body.email/plan/userId SOBRESCRITOS
//   { ok:true, user:null }             → sem token, fase de transição (comportamento antigo)
// ======================================================
export async function requireUser(req, res, { route = "?", body = null } = {}) {
  const serverKey = String(process.env.TUBEX_SERVER_KEY || "").trim();
  const sentKey = String(req.headers["x-tubex-server-key"] || "").trim();
  if (serverKey && sentKey && safeEqual(serverKey, sentKey)) return { ok: true, trusted: true, user: null };

  const hasToken = Boolean(bearer(req));
  const user = hasToken ? await verifiedUser(req) : null;
  if (!user) {
    const info = {
      route, ip: clientIp(req), client: String(req.headers["x-client"] || ""),
      version: String(req.headers["x-tubex-version"] || ""),
    };
    if (authRequired()) {
      console.warn(hasToken ? "[auth] token inválido (bloqueado)" : "[auth] sem token (bloqueado)", info);
      res.status(401).json({ success: false, error: hasToken ? "invalid_token" : "login_required", text: "" });
      return { ok: false };
    }
    console.warn(hasToken ? "[auth] token inválido" : "[auth] sem token", info);
    return { ok: true, user: null };
  }

  const known = await resolvePlanFor(user);

  // [hotfix 2026-12-05] NUNCA REBAIXAR durante a transição (TUBEX_REQUIRE_AUTH != "1").
  // O e-mail do token Google pode não ser o da assinatura (canal de marca sem passe,
  // perfil do Chrome, compra em outro e-mail). Enquanto a trava não estiver ligada,
  // vale o MAIOR entre o plano do servidor e o plano do e-mail mandado no corpo
  // (que era o comportamento antigo).
  let plan = known || "free";
  let planEmail = user.planEmail;
  let claimedWon = false;
  if (!authRequired() && body && typeof body === "object") {
    const claimed = norm(body.email || body.userEmail || "");
    if (claimed && claimed !== "guest" && claimed !== user.planEmail) {
      const claimedPlan = await planOf(claimed);
      if (claimedPlan && rank(claimedPlan) > rank(plan)) {
        console.warn("[auth] plano do corpo maior que o do token (transição, mantido)", { route, token: user.planEmail, corpo: claimed, server: known, claimedPlan });
        plan = claimedPlan;
        planEmail = claimed;
        claimedWon = true;
      }
    }
  }

  if (body && typeof body === "object") {
    if (known === null && !claimedWon && !authRequired()) {
      // Não deu para saber o plano: mantém o que veio (comportamento antigo), sem rebaixar.
    } else {
      body.email = planEmail;
      body.userEmail = planEmail;
      body.userId = `u:${planEmail}`;
      body.plan = plan;
      body.plano = plan;
    }
  }
  // Cota: só com plano confirmado pelo servidor e conta pelo e-mail do plano.
  return { ok: true, user: { ...user, quotaEmail: planEmail }, plan, planKnown: known !== null || claimedWon };
}

// ======================================================
// 📊 COTA DIÁRIA NO SERVIDOR (tabela tubex_usage_daily, rpc consume_tubex_usage)
// Só conta quando há usuário verificado. Se a tabela/rpc não existir ainda, não
// bloqueia (só loga). Limites: os mesmos da extensão para imagem (thumbnail);
// para IA de texto é um TETO diário somado (a extensão tem limites por recurso).
// ======================================================
const UNLIMITED = 100000;
const DEFAULT_QUOTAS = {
  // background.js getThumbnailLimitByPlan: free 2, start 3, member 10, pro 20, expert/owner ilimitado
  // (no servidor estes limites por plano só LOGAM; o que trava é o teto anti-abuso abaixo)
  image: { free: 2, start: 3, member: 10, pro: 20, expert: UNLIMITED, owner: UNLIMITED },
  // Teto de todas as IAs de texto juntas (títulos, descrições, roteiros, análises, cw_*...).
  // Soma folgada dos limites por recurso da extensão; serve para barrar abuso.
  ai: { free: 40, start: 80, member: 120, pro: 250, expert: 2000, owner: UNLIMITED },
};
function quotaLimit(feature, plan) {
  let table = DEFAULT_QUOTAS[feature];
  try {
    const custom = JSON.parse(process.env.TUBEX_QUOTA_JSON || "{}")?.[feature];
    if (custom && typeof custom === "object") table = { ...table, ...custom };
  } catch {}
  if (!table) return UNLIMITED;
  const v = Number(table[norm(plan)] ?? table.free);
  return Number.isFinite(v) ? v : UNLIMITED;
}

// Retorna { allowed, used, limit } — allowed:true se não deu para contar.
// [custo 2026-12-09] Teto anti-abuso de thumbnails: 50 por dia por e-mail, em
// qualquer plano (Owner fora). Gabriel aprovou. Os limites por plano (Free 2,
// Start 3...) continuam só na extensão e no log, para nunca travar pagante por
// plano lido errado (incidente 05/12). Se a contagem falhar, libera.
// TUBEX_IMAGE_DAILY_CAP muda o teto.
function imageDailyCap() {
  const v = Number(String(process.env.TUBEX_IMAGE_DAILY_CAP || "").trim());
  return Number.isFinite(v) && v >= 10 ? Math.floor(v) : 50;
}

async function consumeImageQuota(auth) {
  const plan = norm(auth.plan);
  if (plan === "owner") return { allowed: true, skipped: true };
  const email = auth.user.quotaEmail || auth.user.planEmail || auth.user.email;
  if (!email) return { allowed: true, skipped: true };
  const cap = imageDailyCap();
  const planLimit = auth.planKnown ? quotaLimit("image", auth.plan) : UNLIMITED;
  const enforcePlan = auth.planKnown && (authRequired() || String(process.env.TUBEX_QUOTA_ENFORCE || "").trim() === "1");
  const limit = enforcePlan ? Math.max(1, Math.min(planLimit, cap)) : cap;
  try {
    const { data, error } = await sb().rpc("consume_tubex_usage", { p_email: email, p_feature: "image", p_limit: limit });
    if (error) {
      console.warn("[quota] rpc falhou (tabela criada?):", error.message);
      return { allowed: true, skipped: true };
    }
    const row = Array.isArray(data) ? data[0] : data;
    const used = Number(row?.used) || 0;
    if (row?.allowed === false) {
      console.warn("[quota] teto de thumbnails atingido", { email, plan, limit, used });
      return { allowed: false, used, limit };
    }
    if (used > planLimit) console.info("[quota] thumbnails acima do limite do plano (só log)", { email, plan, planLimit, used });
    return { allowed: true, used, limit };
  } catch (e) {
    console.warn("[quota] erro:", e?.message || e);
    return { allowed: true, skipped: true };
  }
}

export async function consumeQuota(auth, feature) {
  if (!auth?.user) return { allowed: true, skipped: true };
  if (feature === "image") return consumeImageQuota(auth);
  if (!auth.planKnown) return { allowed: true, skipped: true };
  const limit = quotaLimit(feature, auth.plan);
  // [hotfix 2026-12-05] Na transição a cota só CONTA e LOGA; bloqueia só com
  // TUBEX_REQUIRE_AUTH=1 ou TUBEX_QUOTA_ENFORCE=1. (Imagem: ver consumeImageQuota.)
  const enforce = authRequired() || String(process.env.TUBEX_QUOTA_ENFORCE || "").trim() === "1";
  if (limit <= 0) return enforce ? { allowed: false, used: 0, limit } : { allowed: true, skipped: true };
  try {
    const { data, error } = await sb().rpc("consume_tubex_usage", {
      p_email: auth.user.quotaEmail || auth.user.planEmail, p_feature: feature, p_limit: limit,
    });
    if (error) {
      console.warn("[quota] rpc falhou (tabela criada?):", error.message);
      return { allowed: true, skipped: true };
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (row?.allowed === false && !enforce) {
      console.warn("[quota] limite atingido (só log, cota não está travando)", { email: auth.user.quotaEmail || auth.user.planEmail, feature, plan: auth.plan, limit, used: row?.used });
      return { allowed: true, used: Number(row?.used) || 0, limit, soft: true };
    }
    return { allowed: row?.allowed !== false, used: Number(row?.used) || 0, limit };
  } catch (e) {
    console.warn("[quota] erro:", e?.message || e);
    return { allowed: true, skipped: true };
  }
}
