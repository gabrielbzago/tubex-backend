import Stripe from "stripe";
import { buffer } from "micro";
import { createClient } from "@supabase/supabase-js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export const config = {
  api: { bodyParser: false }
};

// ======================================================
// TUBEX — PLANOS REAIS POR PRICE ID
// O Price ID é a fonte de verdade para plano + ciclo.
// ======================================================
const PRICE_MAP = {
  "price_1U3L12AQLcT2SPxrktmUhqiM": {
    plan: "pro",
    billing_cycle: "monthly"
  },
  "price_1U3L4VAQLcT2SPxrDyxAAvPS": {
    plan: "pro",
    billing_cycle: "annual"
  },
  "price_1U3L5uAQLcT2SPxrA9nL5LUp": {
    plan: "expert",
    billing_cycle: "monthly"
  },
  "price_1U3LBJAQLcT2SPxrve5oa0XP": {
    plan: "expert",
    billing_cycle: "annual"
  }
};

// Novos preços (Start, Pro/Expert R$29,90/R$49,90, Legend) entram pelas
// variáveis da Vercel STRIPE_PRICE_<PLANO>_<MONTHLY|ANNUAL> (aceita vários
// IDs separados por vírgula). Assim nenhum preço novo exige mudar código.
const ENV_PLANS = ["start", "pro", "expert", "legend"];
for (const plan of ENV_PLANS) {
  for (const [suffix, billing_cycle] of [["MONTHLY", "monthly"], ["ANNUAL", "annual"]]) {
    const raw = process.env[`STRIPE_PRICE_${plan.toUpperCase()}_${suffix}`] || "";
    for (const id of raw.split(",").map(v => v.trim()).filter(Boolean)) {
      PRICE_MAP[id] = { plan, billing_cycle };
    }
  }
}

// [fix plano-pro 2026-12-03] Os Price IDs do checkout (STRIPE_LINK_*, usados
// pelo planoSB.js) também entram no mapa. Antes eles só eram reconhecidos
// pelo metadata da assinatura, que fica velho quando o cliente troca de plano.
for (const plan of ["start", "pro", "expert"]) {
  for (const [suffix, billing_cycle] of [["MONTHLY", "monthly"], ["ANNUAL", "annual"]]) {
    const id = String(process.env[`STRIPE_LINK_${plan.toUpperCase()}_${suffix}`] || "").trim();
    if (/^price_[A-Za-z0-9]+$/.test(id) && !PRICE_MAP[id]) PRICE_MAP[id] = { plan, billing_cycle };
  }
}

// Ordem dos planos para escolher a melhor assinatura ativa do cliente.
const PLAN_RANK = { free: 0, start: 1, pro: 2, expert: 3, legend: 4 };

// Última rede de segurança: valor do preço em BRL (centavos) quando o Price ID
// ainda não foi cadastrado na Vercel e o produto não tem metadata tubex_plan.
const AMOUNT_MAP = {
  1990: "start", 19900: "start",
  2990: "pro", 2999: "pro", 29900: "pro", 29990: "pro",
  4990: "expert", 4999: "expert", 49900: "expert", 49990: "expert",
  9990: "legend", 99900: "legend"
};
const KNOWN_PLANS = new Set(["start", "pro", "expert", "legend"]);

// Product IDs antigos continuam reconhecidos como fallback,
// mas nunca têm prioridade sobre o Price ID.
const PRODUCT_MAP = {
  "prod_SlRU1DGWgG5nzq": "start",
  "prod_SlRVtiheQa9IZG": "pro",
  "prod_SlRWvDMlS5e9dR": "expert"
};

const ACTIVE_STATUSES = new Set(["active", "trialing"]);
const GRACE_STATUSES = new Set(["past_due", "unpaid"]);
const CRON_BATCH_SIZE = 1000;
const CRON_CONCURRENCY = 4;

// Regra de segurança: nunca considerar "canceled" como plano pago.
// O acesso pago somente é mantido para active/trialing/past_due/unpaid. 
const PAID_PLANS = new Set(["pro", "expert", "start", "legend"]);

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizeName(name) {
  const value = String(name || "").trim();
  return value || null;
}

function getCustomerId(value) {
  return typeof value === "string" ? value : value?.id || null;
}

function getPriceIdFromSubscription(subscription) {
  return subscription?.items?.data?.[0]?.price?.id || null;
}

function getProductFromSubscription(subscription) {
  const product = subscription?.items?.data?.[0]?.price?.product;
  return typeof product === "string" ? product : product?.id || null;
}

function getPriceConfig(subscription) {
  // [fix plano-pro 2026-12-03] O PREÇO ATUAL da assinatura manda.
  // Antes o metadata tubex_plan da assinatura vinha primeiro. Ele é gravado
  // uma vez no checkout e não muda quando o cliente troca de plano (ex.:
  // Start -> Pro pelo portal da Stripe), então quem subia para Pro continuava
  // gravado como "start" no Supabase. Agora o metadata da assinatura só é
  // usado quando o preço não diz nada.
  const price = subscription?.items?.data?.[0]?.price || {};
  const interval = price?.recurring?.interval;
  const intervalCycle = interval === "year" ? "annual" : "monthly";

  const priceId = getPriceIdFromSubscription(subscription);
  if (priceId && PRICE_MAP[priceId]) return PRICE_MAP[priceId];

  const productId = getProductFromSubscription(subscription);
  const product = typeof price.product === "object" ? price.product : null;
  const metaPlan = String(
    price?.metadata?.tubex_plan || product?.metadata?.tubex_plan || ""
  ).toLowerCase().trim();
  const currency = String(price?.currency || "").toLowerCase();
  const amountPlan = currency === "brl" ? AMOUNT_MAP[Number(price?.unit_amount)] || null : null;

  const pricePlan =
    (KNOWN_PLANS.has(metaPlan) ? metaPlan : null) ||
    (productId ? PRODUCT_MAP[productId] || null : null) ||
    amountPlan;
  if (pricePlan) {
    if (amountPlan && pricePlan === amountPlan && pricePlan !== metaPlan) {
      console.warn(`[TubeX] Preço ${priceId || "?"} reconhecido pelo valor (${price?.unit_amount}). Cadastre-o em STRIPE_PRICE_${amountPlan.toUpperCase()}_*.`);
    }
    return { plan: pricePlan, billing_cycle: intervalCycle };
  }

  // Último recurso: metadata gravado pelo planoSB.js no checkout.
  const subscriptionMetaPlan = String(
    subscription?.metadata?.tubex_plan || ""
  ).toLowerCase().trim();
  const subscriptionMetaCycle = String(
    subscription?.metadata?.tubex_billing_cycle || ""
  ).toLowerCase().trim();
  if (KNOWN_PLANS.has(subscriptionMetaPlan)) {
    const billing_cycle = ["annual", "anual", "year", "yearly"].includes(subscriptionMetaCycle)
      ? "annual"
      : ["monthly", "mensal", "month"].includes(subscriptionMetaCycle)
        ? "monthly"
        : intervalCycle;
    console.warn(`[TubeX] Preço ${priceId || "?"} sem mapa; usando metadata da assinatura (${subscriptionMetaPlan}).`);
    return { plan: subscriptionMetaPlan, billing_cycle };
  }

  return null;
}

function getPlanFromSubscription(subscription) {
  return getPriceConfig(subscription)?.plan || null;
}

function getBillingCycleFromSubscription(subscription) {
  return getPriceConfig(subscription)?.billing_cycle || null;
}

function getStatusRank(status) {
  if (status === "active") return 6;
  if (status === "trialing") return 5;
  if (status === "past_due") return 4;
  if (status === "unpaid") return 3;
  if (status === "incomplete") return 2;
  return 0;
}

function getSubscriptionTimestamp(sub) {
  return Math.max(
    Number(sub?.current_period_start || 0),
    Number(sub?.start_date || 0),
    Number(sub?.created || 0)
  );
}

function getSubscriptionStatusForUser(subscription) {
  if (!subscription) return "canceled";
  if (ACTIVE_STATUSES.has(subscription.status)) return "active";
  if (GRACE_STATUSES.has(subscription.status)) return subscription.status;
  return "canceled";
}

// [pastdue 2026-12-08] Regra do Gabriel: enquanto a Stripe ainda está tentando
// cobrar a renovação (past_due com próxima tentativa marcada), mantém o plano.
// Quando as tentativas ACABARAM com falha, volta para Free:
//   - unpaid (a Stripe marcou como não paga no fim das tentativas), ou
//   - past_due cuja última fatura não foi paga e NÃO tem próxima tentativa
//     (next_payment_attempt null). Dependendo da configuração da Stripe a
//     assinatura fica past_due para sempre; por isso olhamos a fatura.
// Cliente primeiro: sem a fatura (não veio expandida) ou sem certeza → mantém.
function retriesExhausted(subscription) {
  if (!subscription) return false;
  if (subscription.status === "unpaid") return true;
  if (subscription.status !== "past_due") return false;
  const inv = subscription.latest_invoice;
  if (!inv || typeof inv !== "object") return false;           // sem dado: não rebaixa
  if (inv.paid === true || inv.status === "paid" || inv.status === "void") return false;
  if (!["open", "uncollectible"].includes(String(inv.status || ""))) return false;
  return inv.next_payment_attempt === null || inv.status === "uncollectible";
}

function subscriptionIsUsable(subscription) {
  if (retriesExhausted(subscription)) return false;
  return Boolean(subscription && getPriceConfig(subscription));
}

function compareSubscriptions(a, b) {
  const statusRank = getStatusRank(b.status) - getStatusRank(a.status);
  if (statusRank) return statusRank;

  // [fix plano-pro 2026-12-03] Com duas assinaturas ativas (ex.: Start antiga
  // + Pro nova), vale o plano maior. Antes valia a mais recente, e a renovação
  // mensal da Start a tornava "mais recente" e rebaixava o cliente.
  const planRank =
    (PLAN_RANK[getPriceConfig(b)?.plan] ?? 0) - (PLAN_RANK[getPriceConfig(a)?.plan] ?? 0);
  if (planRank) return planRank;

  const timestamp = getSubscriptionTimestamp(b) - getSubscriptionTimestamp(a);
  if (timestamp) return timestamp;

  return String(b.id || "").localeCompare(String(a.id || ""));
}

function chooseCanonicalSubscription(subscriptions) {
  const usable = (subscriptions || []).filter(subscriptionIsUsable);

  const active = usable
    .filter(sub => ACTIVE_STATUSES.has(sub.status))
    .sort(compareSubscriptions);

  if (active.length) return active[0];

  const grace = usable
    .filter(sub => GRACE_STATUSES.has(sub.status))
    .sort(compareSubscriptions);

  if (grace.length) return grace[0];

  return null;
}

async function getStripeCustomer(customerId) {
  if (!customerId) return null;
  return stripe.customers.retrieve(customerId);
}

async function getCustomerEmailAndName(
  customerId,
  fallbackEmail = null,
  fallbackName = null
) {
  let customer = null;

  if (customerId) {
    try {
      customer = await getStripeCustomer(customerId);
    } catch (err) {
      if (err?.code !== "resource_missing") throw err;
    }
  }

  return {
    customer,
    email: normalizeEmail(customer?.email || fallbackEmail),
    name: normalizeName(customer?.name || fallbackName)
  };
}

// ======================================================
// ASSINATURAS DE UM CUSTOMER
// ======================================================
async function listRelevantSubscriptions(customerId) {
  if (!customerId) return [];

  const all = [];
  let startingAfter;

  while (true) {
    const page = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      // [pastdue 2026-12-08] Fatura mais recente: diz se a Stripe ainda vai tentar cobrar.
      expand: ["data.latest_invoice"],
      ...(startingAfter ? { starting_after: startingAfter } : {})
    });

    all.push(...(page.data || []));

    if (!page.has_more || !page.data?.length) break;
    startingAfter = page.data[page.data.length - 1].id;
  }

  return all;
}

// ======================================================
// LOCALIZAÇÃO DO USUÁRIO
// REGRA: e-mail é a identidade TubeX.
// Customer ID é identificador de cobrança e pode mudar.
// ======================================================
async function findUsersByCustomerId(customerId) {
  if (!customerId) return [];

  const { data, error } = await supabase
    .from("users")
    .select(
      "id,email,name,plan,status,subscription_status,stripe_customer_id,stripe_subscription_id,updated_at"
    )
    .eq("stripe_customer_id", customerId)
    .limit(20);

  if (error) throw error;
  return data || [];
}

async function findUsersByEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return [];

  const { data, error } = await supabase
    .from("users")
    .select(
      "id,email,name,plan,status,subscription_status,stripe_customer_id,stripe_subscription_id,updated_at"
    )
    // _ e % são curingas no ILIKE (e "_" é comum em e-mail): escapa para casar exato.
    .ilike("email", normalized.replace(/[\\%_]/g, ch => `\\${ch}`))
    .limit(20);

  if (error) throw error;
  return data || [];
}

function chooseUser(candidates) {
  if (!candidates?.length) return null;

  // Se houver duplicatas internas, prefere registro ativo e mais recentemente atualizado.
  return [...candidates].sort((a, b) => {
    const activeA = a.status === "active" ? 1 : 0;
    const activeB = b.status === "active" ? 1 : 0;
    if (activeB !== activeA) return activeB - activeA;

    return (
      new Date(b.updated_at || 0).getTime() -
      new Date(a.updated_at || 0).getTime()
    );
  })[0];
}

async function findCanonicalUser({ customerId, email }) {
  const byCustomer = await findUsersByCustomerId(customerId);
  if (byCustomer.length) {
    return {
      user: chooseUser(byCustomer),
      candidates: byCustomer,
      source: "customer_id"
    };
  }

  const byEmail = await findUsersByEmail(email);
  if (byEmail.length) {
    return {
      user: chooseUser(byEmail),
      candidates: byEmail,
      source: "email"
    };
  }

  return { user: null, candidates: [], source: null };
}

// ======================================================
// SAVE
// Só grava campos já existentes no schema atual do arquivo.
// O ciclo e Price ID são usados na decisão, mas não exigem
// novas colunas no Supabase.
// ======================================================
async function saveUserState({
  customerId,
  email,
  name,
  canonicalSubscription,
  forceFreeIfNone = true
}) {
  const normalizedEmail = normalizeEmail(email);
  const normalizedName = normalizeName(name);

  if (!customerId && !normalizedEmail) {
    throw new Error("saveUserState: customer e email ausentes");
  }

  const found = await findCanonicalUser({
    customerId,
    email: normalizedEmail
  });

  const existingUser = found.user;
  const now = new Date().toISOString();

  let plan = "free";
  let status = "canceled";
  let subscriptionId = null;
  let canonicalCustomerId = customerId || null;

  if (canonicalSubscription) {
    const config = getPriceConfig(canonicalSubscription);

    if (!config) {
      throw new Error(
        `Preço Stripe não mapeado: ${getPriceIdFromSubscription(canonicalSubscription) || "ausente"}`
      );
    }

    plan = config.plan;
    status = getSubscriptionStatusForUser(canonicalSubscription);
    subscriptionId = canonicalSubscription.id;

    // INVARIANTE: assinatura realmente cancelada nunca mantém plano pago.
    // O acesso pago só permanece enquanto a assinatura estiver active/trialing
    // (ou em grace period past_due/unpaid, conforme a política do produto).
    if (status === "canceled") {
      plan = "free";
      subscriptionId = canonicalSubscription.id;
    }
    canonicalCustomerId =
      getCustomerId(canonicalSubscription.customer) || customerId || null;
  } else if (!forceFreeIfNone && existingUser) {
    plan = existingUser.plan || "free";
    status = existingUser.status || "active";
    subscriptionId = existingUser.stripe_subscription_id || null;
    canonicalCustomerId =
      existingUser.stripe_customer_id || canonicalCustomerId;
  }

  // [pastdue 2026-12-08] Owner nunca é alterado pela Stripe.
  if (existingUser && String(existingUser.plan || "").toLowerCase().trim() === "owner") {
    console.log("👑 owner: plano não alterado pelo webhook", { userId: existingUser.id });
    return existingUser.id;
  }

  if (existingUser) {
    const updateData = {
      updated_at: now,
      plan,
      status,
      subscription_status: plan,
      stripe_customer_id:
        canonicalCustomerId || existingUser.stripe_customer_id || null,
      stripe_subscription_id: subscriptionId
    };

    // Linha que vai receber o plano. Normalmente a mesma; muda quando o cliente
    // trocou o e-mail na Stripe para um e-mail que já tem conta TubeX.
    let targetUser = existingUser;

    if (normalizedEmail) {
      const emailOwners = await findUsersByEmail(normalizedEmail);
      const conflict = emailOwners.find(row => row.id !== existingUser.id);

      if (!conflict) {
        updateData.email = normalizedEmail;
      } else {
        // [fix troca de e-mail 2026-12-04] O e-mail novo já tem uma linha (ex.: conta
        // Free criada no login do site). Se essa linha não pertence a outro cliente
        // da Stripe (e não é owner), a assinatura passa para ela e a linha antiga
        // (e-mail velho) volta a Free. Antes só registrava um aviso e o plano
        // ficava preso no e-mail antigo.
        const conflictCustomer = String(conflict.stripe_customer_id || "").trim();
        const conflictPlan = String(conflict.plan || "").toLowerCase().trim();
        const canTransfer =
          conflictPlan !== "owner" &&
          (!conflictCustomer || conflictCustomer === String(canonicalCustomerId || ""));

        if (canTransfer) {
          // 1) solta a assinatura da linha antiga (evita duas linhas com o mesmo cliente)
          const { error: releaseError } = await supabase
            .from("users")
            .update({
              updated_at: now,
              plan: "free",
              status: "canceled",
              subscription_status: "free",
              stripe_customer_id: null,
              stripe_subscription_id: null
            })
            .eq("id", existingUser.id);
          if (releaseError) throw releaseError;

          console.log("🔁 ASSINATURA MOVIDA PARA O E-MAIL NOVO", {
            fromUserId: existingUser.id,
            fromEmail: existingUser.email,
            toUserId: conflict.id,
            toEmail: normalizedEmail,
            customerId: canonicalCustomerId
          });
          targetUser = conflict;
        } else {
          console.warn("⚠ E-mail já pertence a outro usuário TubeX.", {
            existingUserId: existingUser.id,
            conflictingUserId: conflict.id,
            email: normalizedEmail
          });
        }
      }
    }

    if (normalizedName) updateData.name = normalizedName;

    const { error } = await supabase
      .from("users")
      .update(updateData)
      .eq("id", targetUser.id);

    if (error) throw error;

    console.log("✅ SUPABASE UPDATE", {
      userId: targetUser.id,
      email: updateData.email || targetUser.email,
      plan,
      status,
      subscriptionStatus: plan,
      subscriptionId,
      customerId: canonicalCustomerId
    });

    return targetUser.id;
  }

  const insertData = {
    email: normalizedEmail,
    name: normalizedName,
    plan,
    status,
    subscription_status: plan,
    stripe_customer_id: canonicalCustomerId,
    stripe_subscription_id: subscriptionId,
    created_at: now,
    updated_at: now
  };

  const { data, error } = await supabase
    .from("users")
    .insert(insertData)
    .select("id")
    .single();

  if (error) throw error;

  console.log("✅ SUPABASE INSERT", insertData);
  return data?.id || null;
}

// ======================================================
// RECONCILIAÇÃO DE UM CUSTOMER
//
// IMPORTANTE:
// Se o mesmo e-mail tiver mudado de Customer no Stripe,
// também consultamos o Customer atualmente salvo no Supabase.
// Isso impede que o cancelamento do Customer ANTIGO derrube
// o plano da NOVA assinatura.
// ======================================================
async function reconcileCustomer(
  customerId,
  fallbackEmail = null,
  fallbackName = null
) {
  if (!customerId) {
    throw new Error("reconcileCustomer: customerId ausente");
  }

  const identity = await getCustomerEmailAndName(
    customerId,
    fallbackEmail,
    fallbackName
  );

  if (!identity.email) {
    throw new Error(`Customer ${customerId} sem email no Stripe`);
  }

  const found = await findCanonicalUser({
    customerId,
    email: identity.email
  });

  const currentUser = found.user;

  const customerIds = new Set([customerId]);

  // Se o usuário já aponta para outro Customer, compare os dois.
  // Isso resolve exatamente o caso de recompra que criou novo Customer.
  if (
    currentUser?.stripe_customer_id &&
    currentUser.stripe_customer_id !== customerId
  ) {
    customerIds.add(currentUser.stripe_customer_id);
  }

  const subscriptionGroups = await Promise.all(
    [...customerIds].map(async id => ({
      customerId: id,
      subscriptions: await listRelevantSubscriptions(id)
    }))
  );

  const allSubscriptions = subscriptionGroups.flatMap(group =>
    group.subscriptions.map(subscription => ({
      subscription,
      sourceCustomerId: group.customerId
    }))
  );

  const canonical = chooseCanonicalSubscription(
    allSubscriptions.map(({ subscription }) => subscription)
  );
  const canonicalEntry = canonical
    ? allSubscriptions.find(({ subscription }) => subscription.id === canonical.id)
    : null;
  const canonicalCustomerId =
    canonicalEntry?.sourceCustomerId || customerId;

  console.log("🧭 RECONCILE CUSTOMER", {
    eventCustomerId: customerId,
    currentUserCustomerId: currentUser?.stripe_customer_id || null,
    email: identity.email,
    subscriptions: allSubscriptions.map(
      ({ subscription, sourceCustomerId }) => ({
        id: subscription.id,
        sourceCustomerId,
        status: subscription.status,
        price: getPriceIdFromSubscription(subscription),
        plan: getPlanFromSubscription(subscription),
        billing_cycle: getBillingCycleFromSubscription(subscription),
        created: subscription.created,
        current_period_start: subscription.current_period_start,
        current_period_end: subscription.current_period_end
      })
    ),
    canonical: canonical
      ? {
          id: canonical.id,
          customerId: canonicalCustomerId,
          status: canonical.status,
          plan: getPlanFromSubscription(canonical),
          billing_cycle: getBillingCycleFromSubscription(canonical),
          price: getPriceIdFromSubscription(canonical)
        }
      : null
  });

  await saveUserState({
    customerId: canonicalCustomerId,
    email: identity.email,
    name: identity.name,
    canonicalSubscription: canonical,
    forceFreeIfNone: true
  });

  return {
    customerId: canonicalCustomerId,
    email: identity.email,
    subscriptionId: canonical?.id || null,
    plan: canonical ? getPlanFromSubscription(canonical) : "free",
    billing_cycle: canonical
      ? getBillingCycleFromSubscription(canonical)
      : null,
    price_id: canonical ? getPriceIdFromSubscription(canonical) : null,
    status: canonical
      ? getSubscriptionStatusForUser(canonical)
      : "canceled"
  };
}

// ======================================================
// EVENTOS
// ======================================================
async function handleCheckoutCompleted(session) {
  const customerId = getCustomerId(session.customer);

  if (!customerId) {
    throw new Error(`checkout.session.completed sem customer: ${session.id}`);
  }

  const identity = await getCustomerEmailAndName(
    customerId,
    session.customer_details?.email || session.customer_email,
    session.customer_details?.name
  );

  if (!identity.email) {
    throw new Error(`Checkout ${session.id} sem email`);
  }

  const result = await reconcileCustomer(
    customerId,
    identity.email,
    identity.name
  );

  console.log("🛒 CHECKOUT RECONCILIADO", {
    sessionId: session.id,
    ...result
  });
}

function escapeEmailHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

async function sendCancellationCompletionEmail(request) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const from = String(process.env.RESEND_FROM_EMAIL || "").trim();
  const to = normalizeEmail(request?.account_email);

  if (!apiKey || !from || !to) {
    console.warn("[TubeX cancellation] E-mail final não enviado: RESEND_API_KEY, RESEND_FROM_EMAIL ou account_email ausente.");
    return false;
  }

  const accessEndedAt = request.period_end
    ? new Date(request.period_end).toLocaleString("pt-BR", {
        dateStyle: "long", timeStyle: "short", timeZone: "America/Sao_Paulo"
      })
    : "a data de encerramento da assinatura";
  const name = request.account_name
    ? `, ${escapeEmailHtml(request.account_name)}`
    : "";

  const html = `
    <h2>Sua assinatura TubeX foi encerrada</h2>
    <p>Olá${name}!</p>
    <p>Confirmamos que sua assinatura TubeX foi encerrada e a renovação automática permanece desativada.</p>
    <p>O período de acesso pago terminou em <strong>${escapeEmailHtml(accessEndedAt)}</strong>.</p>
    <p>Sua conta poderá continuar utilizando os recursos disponíveis no plano gratuito.</p>
    <p>Obrigado por ter utilizado o TubeX. Será um prazer receber você novamente.</p>
    <p>Equipe TubeX</p>
  `;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject: "TubeX — sua assinatura foi encerrada",
      html
    })
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("[TubeX cancellation] Resend falhou ao enviar confirmação:", response.status, detail.slice(0, 500));
    return false;
  }
  return true;
}

async function completeCancellationRequest(subscription) {
  const subscriptionId = String(subscription?.id || "").trim();
  if (!subscriptionId) return;

  // A atualização condicional torna o processamento idempotente: reenvios do
  // mesmo evento pelo Stripe não devem disparar novamente o e-mail de conclusão.
  const { data: completedRequest, error } = await supabase
    .from("cancellation_requests")
    .update({
      status: "completed",
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq("stripe_subscription_id", subscriptionId)
    .in("status", ["processing", "scheduled"])
    .select("id,account_email,account_name,period_end")
    .maybeSingle();

  if (error) throw error;
  if (!completedRequest) {
    console.log("ℹ️ Nenhuma solicitação de cancelamento pendente para a assinatura", subscriptionId);
    return;
  }

  try {
    const sent = await sendCancellationCompletionEmail(completedRequest);
    console.log("✉️ CONFIRMAÇÃO DE CANCELAMENTO", {
      requestId: completedRequest.id,
      emailSent: sent
    });
  } catch (emailError) {
    // Não falhar a entrega do webhook por uma indisponibilidade do provedor de e-mail.
    console.error("[TubeX cancellation] Erro inesperado ao enviar e-mail final:", emailError?.message || emailError);
  }
}

async function handleSubscriptionEvent(subscription, eventType = "") {
  const customerId = getCustomerId(subscription.customer);

  if (!customerId) {
    throw new Error(`Subscription ${subscription.id} sem customer`);
  }

  const result = await reconcileCustomer(customerId);

  console.log("🔄 SUBSCRIPTION RECONCILIADA", {
    eventSubscriptionId: subscription.id,
    ...result
  });

  // [upgrade 2026-12-05] Rede de segurança: assinatura nova de quem já tinha outra.
  // [upgrade2 2026-12-08] Também no "updated": a assinatura nova pode nascer
  // "incomplete" (3D Secure) e só ficar ativa depois.
  if (eventType === "customer.subscription.created" ||
      (eventType === "customer.subscription.updated" && ACTIVE_STATUSES.has(subscription.status) &&
        Number(subscription.created || 0) > Date.now() / 1000 - 3 * 86400)) {
    await alertDuplicateSubscriptions(subscription).catch((err) =>
      console.warn("[stripe] checagem de duplicada falhou:", err?.message || err));
  }

  // A confirmação só é enviada no evento de encerramento efetivo, nunca no
  // cancel_at_period_end (que mantém a assinatura ativa até o fim do período).
  if (eventType === "customer.subscription.deleted") {
    await completeCancellationRequest(subscription);
  }
}

// ======================================================
// [upgrade 2026-12-05] ASSINATURA DUPLICADA
// Quando nasce uma assinatura e o mesmo cliente (ou o mesmo e-mail, em outro
// cliente Stripe) já tem OUTRA assinatura TubeX viva, só avisa: log
// "[stripe] assinatura duplicada" + e-mail ao owner (Resend). NÃO cancela nada
// sozinho; o Gabriel decide (cancelar a antiga com reembolso proporcional).
// ======================================================
const DUPLICATE_LIVE = new Set(["active", "trialing", "past_due", "unpaid"]);
const __duplicateAlerted = new Set();

async function alertDuplicateSubscriptions(subscription) {
  const customerId = getCustomerId(subscription.customer);
  if (!customerId) return;
  const identity = await getCustomerEmailAndName(customerId);
  const customerIds = new Set([customerId]);
  if (identity.email) {
    try {
      const list = await stripe.customers.list({ email: identity.email, limit: 10 });
      for (const c of list.data || []) if (!c.deleted) customerIds.add(c.id);
    } catch {}
    try {
      const { data: rows } = await supabase.from("users").select("stripe_customer_id").ilike("email", identity.email).limit(5);
      for (const r of rows || []) if (r?.stripe_customer_id) customerIds.add(String(r.stripe_customer_id));
    } catch {}
  }
  const live = [];
  for (const id of customerIds) {
    for (const s of await listRelevantSubscriptions(id)) {
      if (DUPLICATE_LIVE.has(s.status) && getPlanFromSubscription(s)) live.push({ s, customer: id });
    }
  }
  const others = live.filter(({ s }) => s.id !== subscription.id);
  if (!others.length) return;

  const key = [subscription.id, ...others.map(({ s }) => s.id)].sort().join("|");
  const alreadyAlerted = __duplicateAlerted.has(key);

  // [upgrade2 2026-12-08] AUTO-CORREÇÃO (só com TUBEX_AUTO_CANCEL_DUPLICATE=1).
  // Regra: a assinatura NOVA precisa estar paga (active/trialing). Cancela só as
  // ANTIGAS de plano MENOR (upgrade) ou do MESMO plano e ciclo (compra repetida).
  // Nunca cancela a de plano maior, nunca a nova, nunca com ciclo diferente no
  // mesmo plano (ex.: anual + mensal) e nunca quando a nova é um plano menor
  // (pode ser downgrade de propósito): nesses casos só avisa.
  // cancel(prorate + invoice_now): o tempo não usado vira CRÉDITO no cliente Stripe
  // da assinatura antiga (abate nas próximas faturas), não reembolso em dinheiro.
  const autoCanceled = [];
  const autoSkipped = [];
  if (String(process.env.TUBEX_AUTO_CANCEL_DUPLICATE || "").trim() === "1") {
    const newPlan = getPlanFromSubscription(subscription);
    const newCycle = getBillingCycleFromSubscription(subscription);
    const newRank = PLAN_RANK[newPlan] ?? -1;
    const newPaid = ACTIVE_STATUSES.has(subscription.status);
    for (const { s, customer } of others) {
      const oldPlan = getPlanFromSubscription(s);
      const oldRank = PLAN_RANK[oldPlan] ?? 99;
      const older = Number(s.created || 0) < Number(subscription.created || 0);
      const lower = oldRank < newRank;
      const sameExact = oldRank === newRank && getBillingCycleFromSubscription(s) === newCycle;
      if (!newPaid || !older || !(lower || sameExact) || (!ACTIVE_STATUSES.has(s.status) && s.status !== "past_due")) {
        autoSkipped.push(s.id);
        continue;
      }
      try {
        await stripe.subscriptions.cancel(s.id, { prorate: true, invoice_now: true },
          { idempotencyKey: `tubex-dup-cancel-${s.id}` });
        autoCanceled.push({ id: s.id, customer, plan: oldPlan, mesmo_cliente: customer === customerId });
        console.warn("[stripe] duplicada cancelada automaticamente", { email: identity.email, cancelada: s.id, plano: oldPlan, mantida: subscription.id, plano_mantido: newPlan });
      } catch (err) {
        autoSkipped.push(s.id);
        console.error("[stripe] falha ao cancelar duplicada", s.id, err?.message || err);
      }
    }
  }

  if (alreadyAlerted && !autoCanceled.length) return;
  __duplicateAlerted.add(key);

  const rows = live.map(({ s, customer }) => ({
    id: s.id, customer, status: s.status,
    plan: getPlanFromSubscription(s), billing_cycle: getBillingCycleFromSubscription(s),
    price: getPriceIdFromSubscription(s),
    created: s.created ? new Date(s.created * 1000).toISOString() : null,
    nova: s.id === subscription.id,
  }));
  console.error("[stripe] assinatura duplicada", { email: identity.email, nova: subscription.id, assinaturas: rows });

  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const from = String(process.env.RESEND_FROM_EMAIL || "").trim();
  const to = normalizeEmail(process.env.TUBEX_ALERT_EMAIL || process.env.TUBEX_OWNER_EMAIL || "gabrielbzago@gmail.com");
  if (!apiKey || !from || !to) return;
  const lines = rows.map((r) =>
    `<li>${escapeEmailHtml(r.id)} — ${escapeEmailHtml(r.plan)} ${escapeEmailHtml(r.billing_cycle || "")} — ${escapeEmailHtml(r.status)} — cliente ${escapeEmailHtml(r.customer)} — criada ${escapeEmailHtml(r.created || "?")}${r.nova ? " <b>(NOVA)</b>" : ""}</li>`).join("");
  const autoHtml = autoCanceled.length
    ? `<p><b>Cancelada(s) automaticamente</b> (crédito proporcional fica como saldo no cliente Stripe dela, não é reembolso em dinheiro):</p><ul>${autoCanceled.map((a) =>
        `<li>${escapeEmailHtml(a.id)} — ${escapeEmailHtml(a.plan)} — cliente ${escapeEmailHtml(a.customer)}${a.mesmo_cliente ? "" : " <b>(outro cliente Stripe: o crédito ficou lá; se quiser, reembolse a última fatura dela)</b>"}</li>`).join("")}</ul>`
      + (autoSkipped.length ? `<p>Não cancelei: ${autoSkipped.map(escapeEmailHtml).join(", ")} (confira na Stripe).</p>` : "")
    : `<p>Nada foi cancelado automaticamente. No painel da Stripe, cancele a antiga (com reembolso proporcional, se for o caso).</p>`;
  const html = `<h2>Assinatura duplicada no TubeX</h2>
    <p>O cliente <b>${escapeEmailHtml(identity.email || customerId)}</b> ficou com mais de uma assinatura ativa:</p>
    <ul>${lines}</ul>
    ${autoHtml}`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject: `TubeX — assinatura duplicada (${identity.email || customerId})`, html }),
  });
  if (!r.ok) console.warn("[stripe] alerta de duplicada não enviado:", r.status);
}

async function handleInvoiceEvent(invoice) {
  const customerId = getCustomerId(invoice.customer);

  if (!customerId) {
    throw new Error(`Invoice ${invoice.id} sem customer`);
  }

  const result = await reconcileCustomer(customerId);

  console.log("💳 INVOICE RECONCILIADA", {
    invoiceId: invoice.id,
    ...result
  });
}

async function handleCustomerUpdated(customer) {
  const customerId = getCustomerId(customer);

  if (!customerId) throw new Error("customer.updated sem id");

  const result = await reconcileCustomer(
    customerId,
    customer.email,
    customer.name
  );

  console.log("👤 CUSTOMER RECONCILIADO", result);
}

// ======================================================
// CHECK DE SEGURANÇA A CADA 24 HORAS
//
// Vercel Cron chama GET diariamente.
// O check só processa registros com updated_at anterior a
// 24h, evitando consultar repetidamente clientes recém
// sincronizados por webhook.
//
// Configure CRON_SECRET na Vercel.
// ======================================================
function isCronAuthorized(req) {
  const configuredSecret = process.env.CRON_SECRET;
  if (!configuredSecret) {
    console.warn("⚠ CRON_SECRET não configurado.");
    return false;
  }

  const auth = String(req.headers.authorization || "");
  if (auth === `Bearer ${configuredSecret}`) return true;

  const querySecret =
    typeof req.query?.secret === "string" ? req.query.secret : null;

  return querySecret === configuredSecret;
}

async function listUsersForHealthCheck() {
  const users = [];
  let from = 0;

  while (true) {
    const to = from + CRON_BATCH_SIZE - 1;

    const { data, error } = await supabase
      .from("users")
      .select("id,email,name,plan,status,subscription_status,stripe_customer_id,stripe_subscription_id,updated_at")
      .not("stripe_customer_id", "is", null)
      .range(from, to);

    if (error) throw error;

    users.push(...(data || []));

    if (!data || data.length < CRON_BATCH_SIZE) break;
    from += CRON_BATCH_SIZE;
  }

  return users;
}

async function runSubscriptionHealthCheck() {
  const startedAt = Date.now();
  const users = await listUsersForHealthCheck();

  const cutoff = Date.now() - 24 * 60 * 60 * 1000;

  const candidates = users.filter(user => {
    const updated = new Date(user.updated_at || 0).getTime();
    const inconsistentCanceledPaid =
      String(user.status || "").toLowerCase() === "canceled" &&
      String(user.plan || "free").toLowerCase() !== "free";

    const paidWithoutSubscription =
      String(user.plan || "free").toLowerCase() !== "free" &&
      !user.stripe_subscription_id;

    const inconsistentSubscriptionTier =
      String(user.subscription_status || "free").toLowerCase() !==
      String(user.plan || "free").toLowerCase();

    return (
      !updated ||
      updated <= cutoff ||
      inconsistentCanceledPaid ||
      paidWithoutSubscription ||
      inconsistentSubscriptionTier
    );
  });

  let checked = 0;
  let changed = 0;
  let errors = 0;

  for (let i = 0; i < candidates.length; i += CRON_CONCURRENCY) {
    const batch = candidates.slice(i, i + CRON_CONCURRENCY);

    const results = await Promise.all(
      batch.map(async user => {
        try {
          const before = {
            plan: user.plan || "free",
            status: user.status || "canceled",
            subscriptionStatus: user.subscription_status || "free",
            subscriptionId: user.stripe_subscription_id || null,
            customerId: user.stripe_customer_id || null
          };

          const result = await reconcileCustomer(
            user.stripe_customer_id,
            user.email,
            user.name
          );

          checked += 1;

          const didChange =
            result.subscriptionId !== before.subscriptionId ||
            result.customerId !== before.customerId ||
            result.plan !== before.plan ||
            result.status !== before.status ||
            result.plan !== before.subscriptionStatus;

          if (didChange) changed += 1;

          return { ok: true, userId: user.id, result };
        } catch (err) {
          errors += 1;
          console.error("❌ HEALTH CHECK FALHOU", {
            userId: user.id,
            email: user.email,
            customerId: user.stripe_customer_id,
            message: err?.message
          });
          return { ok: false, userId: user.id };
        }
      })
    );

    // Evita variável não utilizada e mantém logs compactos.
    void results;
  }

  return {
    users_found: users.length,
    candidates_older_than_24h: candidates.length,
    checked,
    changed,
    errors,
    duration_ms: Date.now() - startedAt
  };
}

// ======================================================
// HANDLER
// POST = Stripe Webhook
// GET  = Vercel Cron de verificação 24h
// ======================================================
export default async function handler(req, res) {
  if (req.method === "GET") {
    if (!isCronAuthorized(req)) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized cron request"
      });
    }

    try {
      const result = await runSubscriptionHealthCheck();

      console.log("🩺 SUBSCRIPTION HEALTH CHECK", result);

      return res.status(200).json({
        success: true,
        mode: "subscription_health_check",
        ...result
      });
    } catch (err) {
      console.error("💥 FALHA NO HEALTH CHECK", {
        message: err?.message,
        stack: err?.stack
      });

      return res.status(500).json({
        success: false,
        error: "Subscription health check failed"
      });
    }
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  const signature = req.headers["stripe-signature"];

  if (!signature) {
    return res.status(400).json({
      success: false,
      error: "Missing Stripe signature"
    });
  }

  let rawBody;

  try {
    rawBody = await buffer(req);
  } catch (err) {
    console.error("❌ Erro lendo webhook:", err);

    return res.status(400).json({
      success: false,
      error: "Invalid request body"
    });
  }

  let event;

  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("❌ Webhook Stripe inválido:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log("🔥 STRIPE EVENT", {
    id: event.id,
    type: event.type,
    created: event.created,
    livemode: event.livemode
  });

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        await handleCheckoutCompleted(event.data.object);
        break;

      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await handleSubscriptionEvent(event.data.object, event.type);
        break;

      case "invoice.paid":
      case "invoice.payment_failed":
      case "invoice.payment_succeeded":
      case "invoice.marked_uncollectible":
        await handleInvoiceEvent(event.data.object);
        break;

      case "customer.updated":
        await handleCustomerUpdated(event.data.object);
        break;

      default:
        console.log("ℹ️ Evento recebido sem ação:", event.type);
    }

    return res.status(200).json({
      received: true,
      success: true,
      event_id: event.id,
      event_type: event.type
    });
  } catch (err) {
    console.error("💥 FALHA PROCESSANDO WEBHOOK", {
      eventId: event.id,
      eventType: event.type,
      message: err?.message,
      stack: err?.stack
    });

    // 500 é proposital: o Stripe poderá reenviar o evento.
    return res.status(500).json({
      received: false,
      success: false,
      error: "Webhook processing failed",
      event_id: event.id
    });
  }
}
