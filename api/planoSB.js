import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

// ======================================================
// 🔥 SUPABASE
// ======================================================
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ======================================================
// CHECKOUT — STRIPE PRICE IDs nas variáveis STRIPE_LINK_*
// Mantemos os nomes já cadastrados na Vercel para evitar recadastro.
// O valor de cada variável deve ser um Price ID (price_...), não uma URL.
// GET /api/checkout?plan=start&cycle=monthly
// ======================================================
const CHECKOUT_PLANS = new Set(["start", "pro", "expert"]);
const CHECKOUT_CYCLES = new Set(["monthly", "annual"]);
let stripeCheckoutClient = null;

function getStripeCheckoutClient(){
  if (stripeCheckoutClient) return stripeCheckoutClient;
  const secret = String(process.env.STRIPE_SECRET_KEY || "").trim();
  if (!secret) return null;
  stripeCheckoutClient = new Stripe(secret);
  return stripeCheckoutClient;
}

function checkoutPriceId(plan, cycle){
  const key = `STRIPE_LINK_${plan.toUpperCase()}_${cycle.toUpperCase()}`;
  const value = String(process.env[key] || "").trim();
  return /^price_[A-Za-z0-9]+$/.test(value) ? value : null;
}

async function handleCheckout(req, res){
  const q = req.query || {};
  let plan = String(q.plan || q.checkout || "").toLowerCase().trim();
  if (plan === "starter" || plan === "basic") plan = "start";

  const rawCycle = String(q.cycle || "monthly").toLowerCase().trim();
  const cycleAliases = {
    monthly: "monthly", month: "monthly", mensal: "monthly",
    annual: "annual", anual: "annual", year: "annual", yearly: "annual"
  };
  const cycle = cycleAliases[rawCycle];

  // Diagnóstico seguro: informa se há Price IDs válidos, sem revelar valores.
  if (q.config) {
    const configured = {};
    for (const p of CHECKOUT_PLANS) {
      for (const c of CHECKOUT_CYCLES) {
        configured[`${p}_${c}`] = Boolean(checkoutPriceId(p, c));
      }
    }
    return res.status(200).json({
      success: true,
      configured,
      checkout_mode: "stripe_checkout_session",
      variable_values: "price_id"
    });
  }

  res.setHeader("Cache-Control", "no-store");

  if (!CHECKOUT_PLANS.has(plan)) {
    return res.status(400).json({
      success: false, error: "invalid_plan", allowed_plans: [...CHECKOUT_PLANS]
    });
  }
  if (!cycle) {
    return res.status(400).json({
      success: false, error: "invalid_billing_cycle", allowed_cycles: [...CHECKOUT_CYCLES]
    });
  }

  const priceId = checkoutPriceId(plan, cycle);
  if (!priceId) {
    const env_key = `STRIPE_LINK_${plan.toUpperCase()}_${cycle.toUpperCase()}`;
    console.error(`[TubeX Checkout] Price ID ausente ou inválido: ${env_key}`);
    return res.status(503).json({
      success: false,
      error: "checkout_price_not_configured",
      plan,
      cycle,
      missing_or_invalid_variable: env_key,
      expected_value: "price_..."
    });
  }

  const stripe = getStripeCheckoutClient();
  if (!stripe) {
    console.error("[TubeX Checkout] STRIPE_SECRET_KEY não configurada.");
    return res.status(503).json({
      success: false, error: "stripe_secret_not_configured"
    });
  }

  try {
    const email = String(q.email || q.prefilled_email || "").trim();
    const validEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
    const ref = String(q.ref || q.client_reference_id || "")
      .replace(/[^A-Za-z0-9_-]/g, "").slice(0, 200);

    const appUrl = String(
      process.env.TUBEX_APP_URL || process.env.APP_URL || "https://tubexai.com.br"
    ).trim().replace(/\/+$/, "");

    const metadata = {
      tubex_plan: plan,
      tubex_billing_cycle: cycle,
      tubex_source: "tubex_checkout"
    };
    if (ref) metadata.affiliate_ref = ref;

    const sessionParams = {
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${appUrl}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/?checkout=cancelled`,
      allow_promotion_codes: true,
      metadata,
      subscription_data: { metadata: { ...metadata } }
    };

    if (validEmail) sessionParams.customer_email = email;
    if (ref) sessionParams.client_reference_id = ref;

    const session = await stripe.checkout.sessions.create(sessionParams);
    if (!session?.url) throw new Error("Stripe não retornou a URL da Checkout Session.");

    res.statusCode = 303;
    res.setHeader("Location", session.url);
    return res.end();
  } catch (err) {
    console.error("[TubeX Checkout] Falha ao criar sessão:", err?.message || err);
    return res.status(502).json({
      success: false, error: "stripe_checkout_session_failed"
    });
  }
}
// Legend/Corporate (futuros): para versões da extensão que ainda não conhecem
// o nome, o plano efetivo é "expert" e o nome real vai em tier_name.
const EXPERT_EQUIVALENT_PLANS = new Set(["legend", "corporate"]);

// ======================================================
// 🤝 EQUIPE DE AGÊNCIA (TubeX 4.4.61)
// Tabela tubex_agency_members (migração 20261203_tubex_agency.sql).
// Quem não tem plano pago próprio e está na equipe ativa de um dono com
// plano de agência recebe o plano "expert" + team {owner_email, role}.
// Por enquanto só o owner do TubeX pode ter equipe ("agency" fica pronto
// para o plano futuro). Erro aqui nunca derruba a consulta: cai no free.
// ======================================================
const TEAM_OWNER_EMAILS = new Set(
  ["gabrielbzago@gmail.com", process.env.TUBEX_OWNER_EMAIL || ""]
    .map(v => String(v).trim().toLowerCase()).filter(Boolean)
);
const AGENCY_PLANS = new Set(["owner", "agency"]);

async function teamPlanFor(email){
  try{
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
    let ok = TEAM_OWNER_EMAILS.has(owner);
    if (!ok) {
      const { data: o } = await supabase.from("users").select("plan,status").ilike("email", owner).maybeSingle();
      const op = String(o?.plan || "").toLowerCase().trim();
      const os = String(o?.status || "").toLowerCase().trim();
      ok = op === "owner" || (AGENCY_PLANS.has(op) && ["active","approved","trialing","past_due"].includes(os));
    }
    if (!ok) return null;
    // Último acesso (best effort, não espera).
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

// ======================================================
// 🚀 HANDLER
// ======================================================
export default async function handler(req, res){

  // ====================================================
  // 🌐 CORS
  // ====================================================
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key");

  // ====================================================
  // 🔁 PRE-FLIGHT
  // ====================================================
  if(req.method === "OPTIONS"){
    return res.status(200).end();
  }

  // ====================================================
  // 🚫 METHOD
  // ====================================================
  if(req.method === "GET" && (req.query?.plan || req.query?.checkout || req.query?.config)){
    return handleCheckout(req, res);
  }

  if(req.method !== "POST"){

    return res.status(405).json({
      success:false,
      error:"method_not_allowed"
    });

  }

  try{

    // ==================================================
    // 🔐 API KEY
    // ==================================================
    const apiKey = req.headers["x-api-key"];

    if(
      !apiKey ||
      apiKey !== process.env.INTERNAL_API_KEY
    ){

      return res.status(403).json({
        success:false,
        error:"unauthorized"
      });

    }

    // ==================================================
    // 🧠 BODY SAFE
    // ==================================================
    let body;

    try{

      body =
        typeof req.body === "string"
          ? JSON.parse(req.body)
          : req.body;

    }catch(e){

      return res.status(400).json({
        success:false,
        error:"invalid_json"
      });

    }

    // ==================================================
    // 📧 EMAIL
    // ==================================================
    let email = body?.email;

    if(!email){

      return res.status(200).json({
        success:false,
        error:"missing_email"
      });

    }

    email = String(email)
      .toLowerCase()
      .trim();

    console.log(
      "📧 consultando plano:",
      email
    );

console.log(
  "🔥 ENV:",
  {
    hasUrl:
      !!process.env.SUPABASE_URL,

    hasKey:
      !!process.env.SUPABASE_SERVICE_ROLE_KEY,

    hasInternal:
      !!process.env.INTERNAL_API_KEY
  }
);

    // ==================================================
    // 🔥 SUPABASE QUERY
    // ==================================================
    const {
      data,
      error
    } = await supabase
      .from("users")
      .select(`
        email,
        plan,
        status,
        affiliate_code,
        stripe_customer_id
      `)
     .ilike("email", email)
.maybeSingle();

    // ==================================================
    // ⚠️ ERROR
    // ==================================================
    if(error){

      console.error(
        "💥 supabase error:",
        error
      );

      // Erro técnico: não sabemos o plano. success:false faz a extensão manter
      // o plano em cache em vez de rebaixar o assinante para FREE.
      return res.status(200).json({
        success:false,
        error:"plan_lookup_failed",
        fallback:true
      });

    }

   // ==================================================
// 🚫 USER NOT FOUND
// ==================================================
if(!data){

  // ==============================================
  // 📄 FALLBACK SHEETS (só teste/homologação)
  // [fix planilha 2026-12-03] O Supabase é a fonte oficial. A planilha é
  // só para testes manuais do Gabriel e fica DESLIGADA em produção.
  // Liga com a variável da Vercel TUBEX_SHEETS_FALLBACK=1. Antes, todo
  // e-mail fora do Supabase consultava a planilha, e o Apps Script dela
  // gravava linhas sozinho (ex.: baurutec = start).
  // ==============================================
  if (String(process.env.TUBEX_SHEETS_FALLBACK || "").trim() === "1" && process.env.SHEETS_URL) try{

    const sheetRes = await fetch(

      process.env.SHEETS_URL +

      `?email=${encodeURIComponent(email)}`

    );

    const sheetData =
      await sheetRes.json();

    console.log(
      "📄 SHEETS FALLBACK:",
      sheetData
    );

    // ============================================
    // ✅ ACHOU NO SHEETS
    // ============================================
    if(
      sheetData &&
      sheetData.plano &&
      sheetData.plano !== "free"
    ){

      return res.status(200).json({

        success:true,

        fallback:true,

        source:"sheets",

        email,

        plan: String(
          sheetData.plano
        )
        .toLowerCase()
        .trim(),

        status:"approved"

      });

    }

  }catch(err){

    console.warn(
      "⚠ fallback sheets error:",
      err
    );

  }

  // ==============================================
  // 🤝 EQUIPE DE AGÊNCIA
  // ==============================================
  const teamNotFound = await teamPlanFor(email);
  if (teamNotFound) return res.status(200).json(teamNotFound);

  // ==============================================
  // 🚫 FREE FINAL
  // ==============================================
  return res.status(200).json({

    success:true,

    plan:"free",
    plano:"free",

    fallback:false

  });

}

    // ==================================================
    // 📦 DATA
    // ==================================================
    let plan = String(
      data.plan || "free"
    )
    .toLowerCase()
    .trim();

    if(plan === "basic" || plan === "starter"){
      plan = "start";
    }

    let tierName = plan;
    if(EXPERT_EQUIVALENT_PLANS.has(plan)){
      plan = "expert";
    }

    const status = String(
      data.status || "inactive"
    )
    .toLowerCase()
    .trim();

    // O plano owner é permanente e não depende do status de cobrança.
    if (plan === "owner") {
      return res.status(200).json({
        success: true,
        fallback: false,
        email: data.email,
        plan: "owner",
        plano: "owner",
        status: "active",
        affiliate_code: data.affiliate_code || null,
        stripe_customer_id: data.stripe_customer_id || null
      });
    }

    // ==================================================
    // 🚫 INACTIVE
    // ==================================================
// trialing/past_due: assinatura ainda válida (teste ou Stripe tentando cobrar
// de novo). O webhook já trata esses status como período de carência.
if(
  !["active","approved","trialing","past_due"].includes(status)
){

  const teamInactive = await teamPlanFor(email);
  if (teamInactive) return res.status(200).json(teamInactive);

  return res.status(200).json({
    success:true,
    plan:"free",
    status,
    fallback:false
  });

}

    if (plan === "free") {
      const teamFree = await teamPlanFor(email);
      if (teamFree) return res.status(200).json(teamFree);
    }

    // ==================================================
    // ✅ SUCCESS
    // ==================================================
    return res.status(200).json({

      success:true,

      fallback:false,

      email:data.email,

      plan,
      plano:plan,
      tier_name:tierName,

      status,

      affiliate_code:
        data.affiliate_code || null,

      stripe_customer_id:
        data.stripe_customer_id || null

    });

  }catch(e){

    console.error(
      "💥 erro geral plano:",
      e
    );

    // ================================================
    // 🔥 FAILSAFE
    // ================================================
    return res.status(200).json({
      success:false,
      error:"plan_lookup_failed",
      fallback:true
    });

  }

}
