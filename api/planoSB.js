import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";
import { requireUser, planPayloadFor, issuePrincipalPass, isBrandEmail, authRequired } from "./_auth.js";
import { handleCheckoutStart, handleUpgrade, blockLegacyIfSubscribed } from "./_checkout.js";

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
const CHECKOUT_PLANS = new Set(["start", "pro", "expert", "legend"]);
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

    // Links públicos antigos precisam do e-mail para detectar assinatura existente.
    // Sem e-mail, pedir identificação em vez de criar checkout sem vínculo com a conta.
    if (!validEmail) {
      const action = `/api/checkout?plan=${encodeURIComponent(plan)}&cycle=${encodeURIComponent(cycle)}`;
      const safeRef = String(q.ref || q.client_reference_id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 200);
      const hiddenRef = safeRef ? `<input type="hidden" name="ref" value="${safeRef}">` : "";
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Assinatura TubeX</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#e8ecf3;font:16px system-ui}.card{max-width:460px;margin:24px;padding:28px;border:1px solid #273044;border-radius:18px;background:#141a26}h1{font-size:23px}p{line-height:1.55;color:#b9c2d3}input{box-sizing:border-box;width:100%;padding:13px;border:1px solid #46536a;border-radius:10px;background:#0b0f17;color:#fff}button{margin-top:14px;padding:12px 18px;border:0;border-radius:10px;background:#ffd84d;color:#171717;font-weight:800}</style><main class="card"><h1>Confirme seu e-mail TubeX</h1><p>Informe o mesmo e-mail que você usa para entrar no TubeX e que está vinculado ao seu canal do YouTube. Assim, o plano será associado à conta correta e evitamos uma segunda assinatura.</p><form method="GET" action="/api/checkout"><input type="hidden" name="plan" value="${plan}"><input type="hidden" name="cycle" value="${cycle}">${hiddenRef}<label for="email">E-mail da conta TubeX</label><input id="email" name="email" type="email" autocomplete="email" required placeholder="voce@exemplo.com"><button type="submit">Continuar para o Stripe</button></form></main></html>`);
    }

    // [upgrade 2026-12-05] Link antigo de quem JÁ assina: não cria outra assinatura.
    if (validEmail && await blockLegacyIfSubscribed(req, res, email)) return;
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
    if (validEmail) metadata.tubex_email = email;

    const sessionParams = {
      mode: "subscription",
      custom_text: { submit: { message: "Use no Stripe o mesmo e-mail da sua conta TubeX vinculada ao canal do YouTube. Se usar outro e-mail, sua assinatura poderá não ser reconhecida na conta." } },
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
// [auth 2026-12-04] A busca do plano (users + planilha de teste + equipe de agência)
// foi para _auth.js (planPayloadFor), sem mudar o resultado, para as outras rotas
// usarem a mesma regra com o e-mail verificado.

// ======================================================
// 🚀 HANDLER
// ======================================================
export default async function handler(req, res){

  // ====================================================
  // 🌐 CORS
  // ====================================================
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key, authorization, x-client, x-tubex-version, x-tubex-principal-pass");

  // ====================================================
  // 🔁 PRE-FLIGHT
  // ====================================================
  if(req.method === "OPTIONS"){
    return res.status(200).end();
  }

  // ====================================================
  // 🚫 METHOD
  // ====================================================
  // [upgrade 2026-12-05] Troca de plano sem assinatura duplicada (ver _checkout.js).
  if(req.query?.upgrade){
    return handleUpgrade(req, res);
  }
  if(req.method === "POST" && req.query?.action === "start"){
    return handleCheckoutStart(req, res);
  }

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
    // 🔐 LOGIN VERIFICADO [auth 2026-12-04]
    // Com token (Authorization: Bearer), o e-mail do corpo só vale se for da
    // própria pessoa (login, identidades, e-mails vinculados pelo servidor ou o
    // principal do canal de marca com passe). Senão vale o e-mail verificado.
    // Sem token: igual antes (transição), ou 401 com TUBEX_REQUIRE_AUTH=1.
    // ==================================================
    const auth = await requireUser(req, res, { route: "planoSB" });
    if (!auth.ok) return;

    let email = body?.email;

    // [hotfix 2026-12-05] Durante a transição (TUBEX_REQUIRE_AUTH != "1") NUNCA rebaixar:
    // se o token é de outro e-mail (canal de marca, outro perfil do Chrome), devolve o
    // MAIOR plano entre o e-mail pedido (comportamento antigo) e o e-mail do token.
    let altEmail = null;
    if (auth.user) {
      const asked = String(email || "").toLowerCase().trim();
      if (authRequired()) {
        email = asked && auth.user.emails.includes(asked) ? asked : auth.user.planEmail;
      } else if (asked && asked !== "guest") {
        email = asked;
        if (auth.user.planEmail && auth.user.planEmail !== asked) altEmail = auth.user.planEmail;
      } else {
        email = auth.user.planEmail;
      }
    }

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
      email,
      auth.user ? `(verificado: ${auth.user.source})` : auth.trusted ? "(servidor)" : "(sem token)"
    );

    let payload = await planPayloadFor(email);
    if (altEmail) {
      try {
        const alt = await planPayloadFor(altEmail);
        const R = { free: 0, start: 1, member: 2, pro: 3, expert: 4, owner: 5 };
        const r = (p) => (p && p.success !== false ? (R[String(p.plan || p.plano || "free").toLowerCase()] ?? 0) : -1);
        if (r(alt) > r(payload)) {
          console.warn("[planoSB] plano do token maior que o do e-mail pedido (transição)", { pedido: email, token: altEmail });
          payload = alt;
        }
      } catch {}
    }

    // Conta principal (e-mail normal) verificada: devolve o passe que o canal de
    // marca do mesmo navegador usa para herdar este plano.
    if (auth.user && auth.user.email && !isBrandEmail(auth.user.email) && !auth.user.principal) {
      const pass = issuePrincipalPass(auth.user.email);
      if (pass) {
        payload.principal_pass = pass;
        payload.principal_email = auth.user.email;
      }
    }

    return res.status(200).json(payload);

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
