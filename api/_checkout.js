// ======================================================
// 💳 TubeX — checkout sem assinatura duplicada (2026-12-05)
// ------------------------------------------------------
// Arquivo com "_": não vira rota. Usado pelo planoSB.js (rota /api/checkout).
//
// PROBLEMA: o link "Assinar Expert" sempre criava uma Checkout Session nova.
// Quem já tinha Pro e clicava em Expert ficava com DUAS assinaturas ativas.
//
// AGORA:
//   POST /api/checkout?action=start  (extensão/site, com Authorization: Bearer)
//     body { plan, cycle, ref }
//     - pessoa verificada SEM assinatura ativa → Checkout normal, reaproveitando
//       o cliente Stripe que já existe (customer), sem criar cliente novo.
//     - JÁ assina o mesmo plano/ciclo → portal da Stripe (gerenciar assinatura).
//     - JÁ assina outro plano → página de confirmação do TubeX
//       (/api/checkout?upgrade=<passe assinado>) que mostra a cobrança
//       proporcional e, ao confirmar, TROCA o preço da assinatura existente.
//   GET  /api/checkout?plan=...&email=...  (links antigos)
//     - se o e-mail informado já tem assinatura ativa, mostra uma página
//       "você já assina" em vez de criar outra assinatura.
//
// Por que página própria e não o portal da Stripe para o upgrade: o fluxo de
// troca de plano do portal depende de configurar produtos/preços no painel da
// Stripe; a página própria funciona sem configuração. A troca usa
// payment_behavior "pending_if_incomplete": se o cartão pedir 3DS, a troca só
// vale depois do pagamento, e a pessoa é levada à fatura da Stripe para
// autenticar (hosted_invoice_url). Se não pagar, continua no plano antigo.
// ======================================================

import Stripe from "stripe";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { requireUser } from "./_auth.js";

let __stripe = null;
function stripeClient() {
  if (__stripe) return __stripe;
  const secret = String(process.env.STRIPE_SECRET_KEY || "").trim();
  if (!secret) return null;
  __stripe = new Stripe(secret);
  return __stripe;
}
let __sb = null;
const sb = () => (__sb ||= createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY));

const norm = (v) => String(v || "").trim().toLowerCase();
const PLANS = new Set(["start", "pro", "expert", "legend"]);
const CYCLES = { monthly: "monthly", month: "monthly", mensal: "monthly", annual: "annual", anual: "annual", year: "annual", yearly: "annual" };
const RANK = { free: 0, start: 1, member: 1, pro: 2, expert: 3, legend: 4 };
const LIVE_STATUSES = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);

export function appUrl() {
  return String(process.env.TUBEX_APP_URL || process.env.APP_URL || "https://tubexai.com.br").trim().replace(/\/+$/, "");
}
export function checkoutPriceId(plan, cycle) {
  const value = String(process.env[`STRIPE_LINK_${plan.toUpperCase()}_${cycle.toUpperCase()}`] || "").trim();
  return /^price_[A-Za-z0-9]+$/.test(value) ? value : null;
}

// ------------------------------------------------------
// Plano de um preço (mesma ideia do stripe-webhook.js getPriceConfig)
// ------------------------------------------------------
const LEGACY_PRICES = {
  price_1U3L12AQLcT2SPxrktmUhqiM: ["pro", "monthly"], price_1U3L4VAQLcT2SPxrDyxAAvPS: ["pro", "annual"],
  price_1U3L5uAQLcT2SPxrA9nL5LUp: ["expert", "monthly"], price_1U3LBJAQLcT2SPxrve5oa0XP: ["expert", "annual"],
};
const AMOUNT_MAP = { 1990: "start", 19900: "start", 2990: "pro", 2999: "pro", 29900: "pro", 29990: "pro",
  4990: "expert", 4999: "expert", 49900: "expert", 49990: "expert", 9990: "legend", 99900: "legend" };
const PRODUCT_MAP = { prod_SlRU1DGWgG5nzq: "start", prod_SlRVtiheQa9IZG: "pro", prod_SlRWvDMlS5e9dR: "expert" };

function priceMap() {
  const map = {};
  for (const [id, v] of Object.entries(LEGACY_PRICES)) map[id] = { plan: v[0], cycle: v[1] };
  for (const plan of ["start", "pro", "expert", "legend"]) {
    for (const [suffix, cycle] of [["MONTHLY", "monthly"], ["ANNUAL", "annual"]]) {
      for (const env of [`STRIPE_PRICE_${plan.toUpperCase()}_${suffix}`, `STRIPE_LINK_${plan.toUpperCase()}_${suffix}`]) {
        for (const id of String(process.env[env] || "").split(",").map((v) => v.trim()).filter(Boolean)) map[id] = { plan, cycle };
      }
    }
  }
  return map;
}
export function subscriptionPlan(sub) {
  const item = sub?.items?.data?.[0];
  const price = item?.price || {};
  const cycle = price?.recurring?.interval === "year" ? "annual" : "monthly";
  const hit = priceMap()[price.id];
  if (hit) return { ...hit, item, price };
  const product = typeof price.product === "object" ? price.product : null;
  const productId = typeof price.product === "string" ? price.product : product?.id;
  const meta = norm(price?.metadata?.tubex_plan || product?.metadata?.tubex_plan || "");
  const amount = norm(price.currency) === "brl" ? AMOUNT_MAP[Number(price.unit_amount)] : null;
  const plan = (RANK[meta] ? meta : null) || PRODUCT_MAP[productId] || amount || (RANK[norm(sub?.metadata?.tubex_plan)] ? norm(sub.metadata.tubex_plan) : null);
  return { plan: plan || null, cycle, item, price };
}

// ------------------------------------------------------
// Clientes e assinaturas vivas de uma pessoa (por e-mails VERIFICADOS)
// ------------------------------------------------------
export async function findCustomers(emails) {
  const stripe = stripeClient();
  const ids = [];
  const normalizedEmails = [...new Set((Array.isArray(emails) ? emails : []).map(norm).filter(Boolean))].slice(0, 5);
  if (!normalizedEmails.length) throw new Error("checkout_verified_email_missing");
  for (const email of normalizedEmails) {
    // A false negative here can bill an existing subscriber twice: fail closed.
    const { data, error } = await sb().from("users").select("stripe_customer_id")
      .ilike("email", email.replace(/[\\%_]/g, (c) => `\\${c}`)).limit(5);
    if (error) throw new Error(`checkout_customer_lookup_failed: ${error.message || error.code || "supabase"}`);
    for (const row of data || []) if (row?.stripe_customer_id) ids.push(String(row.stripe_customer_id));
    const list = await stripe.customers.list({ email, limit: 100 });
    for (const customer of list.data || []) if (!customer.deleted) ids.push(customer.id);
  }
  return [...new Set(ids)];
}

export async function liveSubscriptions(customerIds) {
  const stripe = stripeClient();
  const out = [];
  for (const customer of customerIds) {
    let starting_after;
    do {
      const page = await stripe.subscriptions.list({
        customer, status: "all", limit: 100,
        // [upgrade2 2026-12-08] Era "data.items.data.price.product" (5 níveis): a Stripe
        // recusa mais de 4 ("You cannot expand more than 4 levels") e esta busca SEMPRE
        // falhava. Por isso a troca de plano nunca era detectada e nascia outra assinatura.
        expand: ["data.items.data.price"],
        ...(starting_after ? { starting_after } : {})
      });
      for (const subscription of page.data || []) {
        if (LIVE_STATUSES.has(subscription.status)) out.push(subscription);
      }
      if (!page.has_more || !page.data?.length) break;
      starting_after = page.data[page.data.length - 1].id;
    } while (starting_after);
  }
  return out;
}

// ------------------------------------------------------
// Passe assinado da troca de plano (30 min)
// ------------------------------------------------------
const PASS_PREFIX = "tubex-upgrade:";
const secret = () => String(process.env.TUBEX_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "");
function signPayload(obj) {
  const payload = Buffer.from(JSON.stringify(obj)).toString("base64url");
  const sig = createHmac("sha256", secret()).update(PASS_PREFIX + payload).digest("base64url");
  return `${payload}.${sig}`;
}
function readPass(token) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig || !secret()) return null;
  const expected = createHmac("sha256", secret()).update(PASS_PREFIX + payload).digest("base64url");
  const a = Buffer.from(expected), b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Number(data?.x) > Date.now() ? data : null;
  } catch { return null; }
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (cents, currency = "brl") => {
  try { return new Intl.NumberFormat("pt-BR", { style: "currency", currency: String(currency || "brl").toUpperCase() }).format(Number(cents || 0) / 100); }
  catch { return `${(Number(cents || 0) / 100).toFixed(2)} ${currency}`; }
};
const PLAN_LABEL = { start: "Start", pro: "Pro", expert: "Expert", legend: "Legend", member: "Member" };
const CYCLE_LABEL = { monthly: "mensal", annual: "anual" };

function page(res, status, title, bodyHtml) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0f17;color:#e8ecf3;display:grid;place-items:center;min-height:100vh}
.card{max-width:460px;margin:24px;padding:28px;border-radius:18px;background:#141a26;border:1px solid #273044}
h1{font-size:22px;margin:0 0 12px}p{line-height:1.5;color:#b9c2d3}b{color:#fff}.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #273044}
button,.btn{display:inline-block;margin-top:18px;padding:12px 18px;border-radius:12px;border:0;background:#FFD700;color:#000;font-weight:800;font-size:15px;cursor:pointer;text-decoration:none}
.sec{background:#273044;color:#e8ecf3;margin-left:8px}small{color:#8a94a8}</style></head><body><div class="card">${bodyHtml}</div></body></html>`);
}

// ------------------------------------------------------
// Portal da Stripe (gerenciar a assinatura atual)
// ------------------------------------------------------
async function portalUrl(customer) {
  try {
    const s = await stripeClient().billingPortal.sessions.create({ customer, return_url: appUrl() });
    return s?.url || null;
  } catch (e) {
    console.warn("[checkout] portal indisponível:", e?.message || e);
    return null;
  }
}

function publicBase(req) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "tubex-backend.vercel.app").split(",")[0].trim();
  return `https://${host}`;
}

// ======================================================
// POST /api/checkout?action=start
// ======================================================
export async function handleCheckoutStart(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const stripe = stripeClient();
  if (!stripe) return res.status(503).json({ success: false, error: "stripe_secret_not_configured" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body && typeof body === "object" ? body : {};

  const auth = await requireUser(req, res, { route: "checkout" });
  if (!auth.ok) return;

  let plan = norm(body.plan);
  if (plan === "starter" || plan === "basic") plan = "start";
  const cycle = CYCLES[norm(body.cycle || "monthly")];
  if (!PLANS.has(plan)) return res.status(400).json({ success: false, error: "invalid_plan" });
  if (!cycle) return res.status(400).json({ success: false, error: "invalid_billing_cycle" });
  const priceId = checkoutPriceId(plan, cycle);
  if (!priceId) return res.status(503).json({ success: false, error: "checkout_price_not_configured" });
  const ref = String(body.ref || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 200);

  const user = auth.user;
  const emails = user ? (user.source === "supabase" ? user.emails : [user.planEmail]) : [];
  let customers = [];
  let subs = [];
  if (user) {
    try {
      customers = await findCustomers(emails);
      subs = await liveSubscriptions(customers);
    } catch (error) {
      // [upgrade2 2026-12-08] Cliente primeiro: se a consulta falhar, segue o checkout
      // normal (como antes) e o webhook confere duplicada depois.
      console.error("[checkout] não deu para consultar a assinatura atual; seguindo com checkout normal", error?.message || error);
      subs = [];
    }
  }
  if (user) {
    // "incomplete" = pagamento inicial que não foi concluído (expira em 23 h): não conta.
    const tubexSubs = subs.filter((s) => s.status !== "incomplete").map((s) => ({ s, info: subscriptionPlan(s) }));
    if (tubexSubs.length) {
      if (tubexSubs.length > 1) {
        console.error("[stripe] assinatura duplicada (detectada no checkout)", {
          email: user.planEmail, subs: tubexSubs.map(({ s, info }) => ({ id: s.id, customer: s.customer, status: s.status, plan: info.plan, cycle: info.cycle })),
        });
      }
      // Usa a assinatura de maior plano (a "principal").
      tubexSubs.sort((a, b) => (RANK[b.info.plan] || 0) - (RANK[a.info.plan] || 0));
      const { s: sub, info } = tubexSubs[0];
      const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;

      if (!info.plan || !info.item) {
        // Assinatura que não reconhecemos: não cria outra; manda para o portal.
        const url = (await portalUrl(customerId)) || `${appUrl()}/?tab=account`;
        return res.status(200).json({ success: true, already_subscribed: true, url });
      }
      // Mesmo plano e ciclo (mesmo que num preço antigo): não troca nada.
      if (info.plan === plan && info.cycle === cycle) {
        const url = (await portalUrl(customerId)) || `${appUrl()}/?tab=account`;
        return res.status(200).json({ success: true, already_subscribed: true, plan, cycle, url });
      }
      const token = signPayload({
        s: sub.id, i: info.item.id, p: priceId, pl: plan, c: cycle, fp: info.plan, fc: info.cycle,
        e: user.planEmail, x: Date.now() + 30 * 60_000,
      });
      return res.status(200).json({
        success: true, upgrade: true, from: { plan: info.plan, cycle: info.cycle }, to: { plan, cycle },
        url: `${publicBase(req)}/api/checkout?upgrade=${encodeURIComponent(token)}`,
      });
    }
  }

  // Sem assinatura viva (ou sem login, fase de transição): Checkout normal.
  const metadata = { tubex_plan: plan, tubex_billing_cycle: cycle, tubex_source: "tubex_checkout" };
  if (ref) metadata.affiliate_ref = ref;
  if (user?.planEmail) metadata.tubex_email = user.planEmail;
  const params = {
    mode: "subscription",
    custom_text: { submit: { message: "Use no Stripe o mesmo e-mail da sua conta TubeX vinculada ao canal do YouTube. Se usar outro e-mail, sua assinatura poderá não ser reconhecida na conta." } },
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${appUrl()}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${appUrl()}/?checkout=cancelled`,
    allow_promotion_codes: true,
    metadata,
    subscription_data: { metadata: { ...metadata } },
  };
  // Cliente que já existe na Stripe: reaproveita (não cria cliente duplicado).
  if (customers[0]) params.customer = customers[0];
  else if (user?.planEmail) params.customer_email = user.planEmail;
  if (ref) params.client_reference_id = ref;
  try {
    const session = await stripe.checkout.sessions.create(params);
    return res.status(200).json({ success: true, url: session.url });
  } catch (e) {
    console.error("[checkout] falha ao criar sessão:", e?.message || e);
    return res.status(502).json({ success: false, error: "stripe_checkout_session_failed" });
  }
}

// ======================================================
// GET/POST /api/checkout?upgrade=<passe>
// GET  = página de confirmação com o valor proporcional
// POST = troca o preço da assinatura existente
// ======================================================
export async function handleUpgrade(req, res) {
  const stripe = stripeClient();
  if (!stripe) return page(res, 503, "TubeX", "<h1>Pagamento indisponível</h1><p>Tente novamente em alguns minutos.</p>");
  const q = req.query || {};
  const token = String(q.upgrade || "");
  const pass = readPass(token);
  if (!pass) {
    return page(res, 400, "TubeX", `<h1>Link expirado</h1><p>Volte ao TubeX e clique de novo no plano que você quer.</p><a class="btn" href="${esc(appUrl())}">Abrir o TubeX</a>`);
  }

  let sub;
  try { sub = await stripe.subscriptions.retrieve(pass.s, { expand: ["items.data.price"] }); } catch { sub = null; }
  const item = sub?.items?.data?.find((it) => it.id === pass.i);
  if (!sub || !LIVE_STATUSES.has(sub.status) || !item) {
    return page(res, 409, "TubeX", `<h1>Assinatura mudou</h1><p>Sua assinatura não está mais como antes. Volte ao TubeX e tente de novo.</p><a class="btn" href="${esc(appUrl())}">Abrir o TubeX</a>`);
  }
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  const fromLabel = `${PLAN_LABEL[pass.fp] || pass.fp} ${CYCLE_LABEL[pass.fc] || ""}`.trim();
  const toLabel = `${PLAN_LABEL[pass.pl] || pass.pl} ${CYCLE_LABEL[pass.c] || ""}`.trim();

  if (item.price?.id === pass.p) {
    return page(res, 200, "TubeX", `<h1>Pronto</h1><p>Sua assinatura já está no plano <b>${esc(toLabel)}</b>.</p><a class="btn" href="${esc(appUrl())}/?checkout=success&upgrade=1">Voltar ao TubeX</a>`);
  }

  if (req.method !== "POST") {
    // Prévia da cobrança proporcional (se a Stripe não responder, mostra sem valor).
    let previewHtml = "<p><small>A Stripe cobra agora só a diferença proporcional aos dias que faltam no período atual.</small></p>";
    try {
      const params = {
        customer: customerId, subscription: sub.id,
        subscription_items: [{ id: item.id, price: pass.p }],
        subscription_proration_behavior: "always_invoice",
      };
      const inv = typeof stripe.invoices.retrieveUpcoming === "function"
        ? await stripe.invoices.retrieveUpcoming(params)
        : await stripe.invoices.createPreview({ customer: customerId, subscription: sub.id,
            subscription_details: { items: [{ id: item.id, price: pass.p }], proration_behavior: "always_invoice" } });
      const prorations = (inv?.lines?.data || []).filter((l) => l.proration);
      const now = prorations.reduce((t, l) => t + Number(l.amount || 0), 0);
      previewHtml = `<div class="row"><span>Cobrança agora (diferença proporcional)</span><b>${esc(money(Math.max(0, now), inv.currency))}</b></div>`
        + (now < 0 ? `<p><small>O valor a mais que você já pagou vira crédito nas próximas faturas.</small></p>` : "");
    } catch (e) {
      console.warn("[checkout] prévia indisponível:", e?.message || e);
    }
    return page(res, 200, "Trocar plano — TubeX", `<h1>Trocar de plano</h1>
      <p>Você já tem uma assinatura TubeX. Em vez de criar outra, vamos <b>trocar o plano da assinatura atual</b>.</p>
      <div class="row"><span>Plano atual</span><b>${esc(fromLabel)}</b></div>
      <div class="row"><span>Novo plano</span><b>${esc(toLabel)}</b></div>
      ${previewHtml}
      <form method="POST" action="/api/checkout?upgrade=${esc(encodeURIComponent(token))}&confirm=1">
        <button type="submit">Confirmar troca</button><a class="btn sec" href="${esc(appUrl())}">Cancelar</a>
      </form>
      <p><small>Se o banco pedir confirmação (3D Secure), você vai para a página de pagamento da Stripe. O plano novo só vale depois do pagamento.</small></p>`);
  }

  // POST: executa a troca.
  try {
    const idem = "tubex-upgrade-" + createHash("sha256").update(token).digest("hex").slice(0, 40);
    const updated = await stripe.subscriptions.update(sub.id, {
      items: [{ id: item.id, price: pass.p }],
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
      expand: ["latest_invoice"],
    }, { idempotencyKey: idem });

    const invoice = updated?.latest_invoice && typeof updated.latest_invoice === "object" ? updated.latest_invoice : null;
    if (updated?.pending_update) {
      console.log("[checkout] troca pendente de pagamento", { sub: sub.id, to: pass.pl, invoice: invoice?.id });
      if (invoice?.hosted_invoice_url) {
        res.statusCode = 303; res.setHeader("Location", invoice.hosted_invoice_url); return res.end();
      }
      return page(res, 402, "TubeX", `<h1>Falta confirmar o pagamento</h1><p>O banco pediu confirmação. Abra a fatura no e-mail da Stripe ou tente de novo.</p><a class="btn" href="${esc(appUrl())}">Voltar ao TubeX</a>`);
    }
    // Metadata não é aceito junto com pending_if_incomplete: grava depois.
    stripe.subscriptions.update(sub.id, { metadata: { ...(sub.metadata || {}), tubex_plan: pass.pl, tubex_billing_cycle: pass.c } })
      .catch((e) => console.warn("[checkout] metadata:", e?.message || e));
    console.log("[checkout] plano trocado", { sub: sub.id, email: pass.e, from: pass.fp, to: pass.pl, cycle: pass.c });
    res.statusCode = 303;
    res.setHeader("Location", `${appUrl()}/?checkout=success&upgrade=1`);
    return res.end();
  } catch (e) {
    console.error("[checkout] falha na troca de plano:", e?.message || e);
    return page(res, 502, "TubeX", `<h1>Não foi possível trocar o plano</h1><p>${esc(e?.message || "Erro na Stripe.")}</p><p>Nada foi cobrado a mais. Tente de novo ou fale com o suporte.</p><a class="btn" href="${esc(appUrl())}">Voltar ao TubeX</a>`);
  }
}

// ======================================================
// Links antigos (GET ?plan=...&email=...): se o e-mail já tem assinatura viva,
// não cria outra. O e-mail aqui NÃO é verificado, então só mostramos uma página
// genérica (sem dados da assinatura) mandando trocar pelo TubeX logado.
// Retorna true se respondeu.
// ======================================================
export async function blockLegacyIfSubscribed(req, res, email) {
  const e = norm(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || !stripeClient()) return false;
  try {
    const subs = (await liveSubscriptions(await findCustomers([e]))).filter((s) => s.status !== "incomplete");
    if (!subs.length) return false;
    console.warn("[checkout] link antigo de quem já assina: nova assinatura bloqueada", { email: e, subs: subs.map((s) => s.id) });
    page(res, 200, "Você já assina o TubeX", `<h1>Você já tem uma assinatura TubeX</h1>
      <p>Para não cobrar duas vezes, a troca de plano é feita na assinatura que você já tem.</p>
      <p>Abra o TubeX logado e escolha o plano desejado; a assinatura atual será atualizada.</p>
      <a class="btn" href="${esc(appUrl())}/?tab=account">Abrir minha conta</a>`);
    return true;
  } catch (err) {
    // Compatibilidade: no link legado, se a consulta falhar, segue para a Stripe.
    // O fluxo autenticado novo continua bloqueando novas cobranças em caso de falha.
    console.error("[checkout] verificação indisponível no link legado; seguindo para a Stripe:", err?.message || err);
    return false;
  }
}