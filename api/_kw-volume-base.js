// =====================================================================================
// TubeX — Base própria de volume de busca (2026-12-10)
//
// Arquivo com "_" na frente: a Vercel NÃO cria função para ele (igual ao _auth.js).
// Usado pelo youtube.js em três pontos:
//   1) kwBaseObserve  → modo "seo": grava a busca (termo + sinais do YouTube) e devolve
//                        o volume da base. 1 chamada ao Supabase, no máximo 1,2 s.
//   2) kwBaseLookup   → modo "volume_base": até 60 termos de uma vez (Keyword Explorer).
//   3) kwBaseCron     → 1x por dia (vercel.json): busca o volume real do Google para os
//                        termos novos/antigos e recalibra o modelo.
//
// REGRAS (cliente primeiro):
//   - Desligado por padrão. Só funciona com TUBEX_KW_BASE=1 na Vercel.
//   - Qualquer erro/lentidão → devolve null e a busca segue igual. Nunca bloqueia ninguém.
//   - NÃO entra na nota, no volume 0-100 nem na competição. É um campo novo (volumeBase).
//   - Privacidade: grava só o termo. Nada de e-mail, id, IP ou token. Termos com cara
//     de dado pessoal (e-mail, link, número longo) não são gravados.
//
// Fontes do volume real (o cron usa a primeira configurada; Gabriel escolheu Google Ads):
//   GOOGLE_ADS_CLIENT_ID/SECRET/REFRESH_TOKEN/CUSTOMER_ID → conta Google Ads do TubeX
//   DATAFORSEO_LOGIN + DATAFORSEO_PASSWORD  → opcional, não usado por enquanto
//   nenhuma → a base guarda só os sinais do YouTube (sem número de buscas/mês)
// =====================================================================================

const OBSERVE_TIMEOUT_MS = 1200;
const CRON_BUDGET_MS = 45000;
const MODEL_MIN_ANCHORS = 40;
const MODEL_MIN_R2 = 0.2;

// Regiões suportadas pela calibração (código de local e idioma do Google Ads).
const REGIONS = {
  BR: { location: 2076, language: "pt", adsGeo: "geoTargetConstants/2076", adsLang: "languageConstants/1014" },
  PT: { location: 2620, language: "pt", adsGeo: "geoTargetConstants/2620", adsLang: "languageConstants/1014" },
  US: { location: 2840, language: "en", adsGeo: "geoTargetConstants/2840", adsLang: "languageConstants/1000" },
  MX: { location: 2484, language: "es", adsGeo: "geoTargetConstants/2484", adsLang: "languageConstants/1003" },
  ES: { location: 2724, language: "es", adsGeo: "geoTargetConstants/2724", adsLang: "languageConstants/1003" }
};

export function kwBaseEnabled() {
  return String(process.env.TUBEX_KW_BASE || "").trim() === "1";
}

// ------------------------------------------------------------------ util
function env(name) { return String(process.env[name] || "").trim(); }
function dbReady() { return !!(env("SUPABASE_URL") && env("SUPABASE_SERVICE_ROLE_KEY")); }
function dbHeaders() {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  return { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}
function restUrl(path) { return `${env("SUPABASE_URL").replace(/\/$/, "")}/rest/v1/${path}`; }

async function withTimeout(ms, fn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await fn(controller.signal); } finally { clearTimeout(timer); }
}
async function rpc(name, args, ms = OBSERVE_TIMEOUT_MS) {
  return withTimeout(ms, async signal => {
    const r = await fetch(restUrl(`rpc/${name}`), {
      method: "POST", headers: dbHeaders(), body: JSON.stringify(args), signal
    });
    if (!r.ok) throw new Error(`kw_rpc_${name}_${r.status}`);
    return r.json();
  });
}
async function rest(path, { method = "GET", body, prefer, ms = 8000 } = {}) {
  return withTimeout(ms, async signal => {
    const headers = dbHeaders();
    if (prefer) headers.Prefer = prefer;
    const r = await fetch(restUrl(path), { method, headers, signal, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`kw_rest_${r.status}:${(await r.text().catch(() => "")).slice(0, 160)}`);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  });
}

export function kwNormalizeRegion(value) {
  const r = String(value || "").trim().toUpperCase().slice(0, 2);
  return REGIONS[r] ? r : "BR";
}

export function kwTermKey(value) {
  return String(value || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'&+#.-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

// Termos que parecem dado pessoal ou lixo não entram na base.
function termAllowed(raw, key) {
  const text = String(raw || "");
  if (!key || key.length < 2 || key.length > 80) return false;
  if (/@|https?:|www\.|\.com\b|\d{7,}/i.test(text)) return false;
  const words = key.split(" ").length;
  return words >= 1 && words <= 10;
}

function median(values) {
  const list = values.filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!list.length) return 0;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

// Sinais da busca do YouTube (top 20 da própria resposta, sem chamada extra).
export function kwFeaturesFromItems(keyword, items, totalResults, now = Date.now()) {
  const list = (Array.isArray(items) ? items : []).slice(0, 20);
  if (!list.length) return null;
  const key = kwTermKey(keyword);
  const parsed = list.map(v => {
    const pub = new Date(v?.snippet?.publishedAt || 0).getTime();
    const ageH = Number.isFinite(pub) && pub > 0 ? Math.max(1, (now - pub) / 3600000) : null;
    const views = Math.max(0, Number(v?.statistics?.viewCount || 0) || 0);
    const title = kwTermKey(v?.snippet?.title || "");
    return { views, ageH, exact: key && ` ${title} `.includes(` ${key} `) };
  });
  const withAge = parsed.filter(p => p.ageH);
  const recent = withAge.filter(p => p.ageH <= 24 * 365);
  const tr = Number(totalResults);
  return {
    n: parsed.length,
    mv: Math.round(median(parsed.map(p => p.views))),
    mpd: Math.round(median(withAge.map(p => p.views / Math.max(7, p.ageH / 24))) * 10) / 10,
    vph: Math.round(median((recent.length ? recent : withAge).map(p => p.views / p.ageH)) * 100) / 100,
    fresh: +(withAge.filter(p => p.ageH <= 24 * 60).length / parsed.length).toFixed(3),
    exact: +(parsed.filter(p => p.exact).length / parsed.length).toFixed(3),
    tr: Number.isFinite(tr) && tr > 0 ? Math.round(tr) : null
  };
}

// ------------------------------------------------------------------ modelo
const FEATURE_NAMES = ["lmv", "lmpd", "lvph", "fresh", "exact", "ltr", "words"];
function featureVector(features, words) {
  if (!features || typeof features !== "object") return null;
  const f = features;
  const l = v => Math.log10(Math.max(0, Number(v) || 0) + 1);
  return [l(f.mv), l(f.mpd), l(f.vph), Number(f.fresh) || 0, Number(f.exact) || 0,
    f.tr ? l(f.tr) : 6, Math.min(8, Math.max(1, Number(words) || 1))];
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// Regressão ridge (λ=1) em variáveis padronizadas: log10(google+10) ~ sinais do YouTube.
export function kwFitModel(rows) {
  const data = rows.map(r => ({ x: featureVector(r.features, r.words), y: Math.log10(Math.max(0, Number(r.google_monthly) || 0) + 10) }))
    .filter(r => r.x && r.x.every(Number.isFinite) && Number.isFinite(r.y));
  const n = data.length;
  if (n < MODEL_MIN_ANCHORS) return null;
  const k = FEATURE_NAMES.length;
  const mean = Array(k).fill(0), sd = Array(k).fill(0);
  data.forEach(r => r.x.forEach((v, j) => { mean[j] += v / n; }));
  data.forEach(r => r.x.forEach((v, j) => { sd[j] += (v - mean[j]) ** 2 / n; }));
  for (let j = 0; j < k; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const yMean = data.reduce((s, r) => s + r.y, 0) / n;
  const Z = data.map(r => r.x.map((v, j) => (v - mean[j]) / sd[j]));
  const A = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) =>
    Z.reduce((s, z) => s + z[i] * z[j], 0) + (i === j ? 1 : 0)));
  const b = Array.from({ length: k }, (_, i) => Z.reduce((s, z, idx) => s + z[i] * (data[idx].y - yMean), 0));
  const beta = solve(A, b);
  if (!beta) return null;
  let ssRes = 0, ssTot = 0;
  data.forEach((r, idx) => {
    const pred = yMean + Z[idx].reduce((s, z, j) => s + z * beta[j], 0);
    ssRes += (r.y - pred) ** 2;
    ssTot += (r.y - yMean) ** 2;
  });
  return {
    n,
    r2: ssTot > 0 ? +(1 - ssRes / ssTot).toFixed(4) : 0,
    resid_sd: +Math.sqrt(ssRes / Math.max(1, n - k - 1)).toFixed(4),
    coefs: { names: FEATURE_NAMES, intercept: yMean, beta, mean, sd }
  };
}

function predict(model, features, words) {
  const c = model?.coefs;
  if (!c || !Array.isArray(c.beta) || Number(model.n) < MODEL_MIN_ANCHORS || Number(model.r2) < MODEL_MIN_R2) return null;
  const x = featureVector(features, words);
  if (!x) return null;
  const y = Number(c.intercept) + x.reduce((s, v, j) => s + ((v - c.mean[j]) / (c.sd[j] || 1)) * c.beta[j], 0);
  if (!Number.isFinite(y)) return null;
  const sdv = Math.min(1, Math.max(0.1, Number(model.resid_sd) || 0.5));
  const toVol = v => Math.max(0, 10 ** v - 10);
  return { monthly: toVol(y), low: toVol(y - sdv), high: toVol(y + sdv), sd: sdv };
}

function round2(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 10) return Math.round(n);
  const p = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / p) * p;
}

function trendFromHistory(history) {
  const h = (Array.isArray(history) ? history : []).filter(p => Number.isFinite(Number(p?.v)))
    .sort((a, b) => (a.y - b.y) || (a.m - b.m));
  if (h.length < 6) return null;
  const last3 = h.slice(-3).reduce((s, p) => s + Number(p.v), 0) / 3;
  const prev3 = h.slice(-6, -3).reduce((s, p) => s + Number(p.v), 0) / 3;
  if (prev3 <= 0) return null;
  return Math.round((last3 / prev3 - 1) * 100);
}

// Monta o objeto que vai para a extensão/site.
function buildVolumeBase(row, model, features, words, region) {
  const history = Array.isArray(row?.google_history) ? row.google_history.slice(-12) : [];
  const base = {
    available: false,
    engine: "tubex_kw_base_v1",
    region,
    monthly: null, low: null, high: null,
    source: "collecting",
    confidence: null,
    history,
    trendPct: trendFromHistory(history),
    lookups30d: Number(row?.lookups_30d) || null,
    updatedAt: row?.google_checked_at || null
  };
  const g = row?.google_monthly;
  const hasGoogle = g !== null && g !== undefined && Number.isFinite(Number(g));
  base.googleMonthly = hasGoogle ? Number(g) : null;
  if (hasGoogle && Number(g) > 0) {
    const v = Number(g);
    return { ...base, available: true, monthly: v, low: v, high: v,
      // Conta Google Ads sem gasto devolve número arredondado por faixa → confiança média.
      source: row.google_source === "dataforseo" ? "google_ads_dataforseo" : "google_ads",
      confidence: row.google_source === "dataforseo" ? "alta" : "media" };
  }
  const p = predict(model, features, words);
  if (p) {
    return { ...base, available: true, monthly: round2(p.monthly), low: round2(p.low), high: round2(p.high),
      source: "tubex_model", confidence: p.sd <= 0.35 ? "media" : "baixa",
      updatedAt: model?.created_at || null };
  }
  // Google respondeu 0 e ainda não há modelo: menos de 10 buscas/mês no Google.
  if (hasGoogle) return { ...base, available: true, monthly: 0, low: 0, high: 10, source: "google_ads", confidence: "media" };
  return base;
}

// ------------------------------------------------------------------ 1) busca (modo seo)
export async function kwBaseObserve({ keyword, items, totalResults, region }) {
  if (!kwBaseEnabled() || !dbReady()) return null;
  try {
    const key = kwTermKey(keyword);
    if (!termAllowed(keyword, key)) return null;
    const reg = kwNormalizeRegion(region);
    const features = kwFeaturesFromItems(keyword, items, totalResults);
    const words = key.split(" ").length;
    const row = await rpc("tubex_kw_observe", {
      p_term_key: key, p_region: reg, p_term: String(keyword).trim().replace(/\s+/g, " ").slice(0, 80),
      p_words: words, p_features: features
    });
    if (!row) return null;
    return buildVolumeBase(row, row.model, features, words, reg);
  } catch (error) {
    console.warn("[kw-base] observe falhou (busca segue normal):", String(error?.message || error).slice(0, 160));
    return null;
  }
}

// ------------------------------------------------------------------ 2) leitura em lote
export async function kwBaseLookup({ terms, region }) {
  if (!kwBaseEnabled() || !dbReady()) return { success: true, enabled: false, results: {} };
  const reg = kwNormalizeRegion(region);
  const wanted = new Map();
  (Array.isArray(terms) ? terms : []).slice(0, 60).forEach(t => {
    const key = kwTermKey(t);
    if (termAllowed(t, key) && !wanted.has(key)) wanted.set(key, String(t));
  });
  if (!wanted.size) return { success: true, enabled: true, results: {} };
  try {
    const data = await rpc("tubex_kw_lookup", { p_region: reg, p_keys: [...wanted.keys()] }, 2500);
    const results = {};
    (data?.terms || []).forEach(row => {
      results[wanted.get(row.term_key) || row.term] = buildVolumeBase(row, data?.model, row.features, row.words, reg);
    });
    return { success: true, enabled: true, region: reg, results };
  } catch (error) {
    console.warn("[kw-base] lookup falhou:", String(error?.message || error).slice(0, 160));
    return { success: true, enabled: true, region: reg, results: {}, error: "lookup_failed" };
  }
}

// ------------------------------------------------------------------ 3) cron diário
function providerName() {
  if (env("GOOGLE_ADS_CLIENT_ID") && env("GOOGLE_ADS_CLIENT_SECRET") && env("GOOGLE_ADS_REFRESH_TOKEN") && env("GOOGLE_ADS_CUSTOMER_ID")) return "google_ads";
  if (env("DATAFORSEO_LOGIN") && env("DATAFORSEO_PASSWORD")) return "dataforseo";
  return null;
}

// DataForSEO recusa a tarefa inteira se algum termo tiver estes símbolos.
function providerSafe(term) {
  const t = String(term || "").toLowerCase().replace(/[,!@%^()={};~`<>?\\|*"]/g, " ").replace(/\s+/g, " ").trim();
  return t && t.length <= 80 && t.split(" ").length <= 10 ? t : null;
}

const MONTHS = { JANUARY: 1, FEBRUARY: 2, MARCH: 3, APRIL: 4, MAY: 5, JUNE: 6, JULY: 7, AUGUST: 8, SEPTEMBER: 9, OCTOBER: 10, NOVEMBER: 11, DECEMBER: 12 };

async function fetchDataForSeo(terms, region) {
  const cfg = REGIONS[region];
  const auth = Buffer.from(`${env("DATAFORSEO_LOGIN")}:${env("DATAFORSEO_PASSWORD")}`).toString("base64");
  const payload = await withTimeout(30000, async signal => {
    const r = await fetch("https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live", {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify([{ keywords: terms, location_code: cfg.location, language_code: cfg.language }]),
      signal
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`dataforseo_http_${r.status}`);
    return json;
  });
  const task = payload?.tasks?.[0];
  if (!task || Number(task.status_code) !== 20000) throw new Error(`dataforseo_task_${task?.status_code || "?"}:${String(task?.status_message || "").slice(0, 120)}`);
  const out = new Map();
  (task.result || []).forEach(item => {
    const history = (item?.monthly_searches || []).map(m => ({ y: Number(m.year), m: Number(m.month), v: Number(m.search_volume) || 0 }))
      .filter(p => p.y && p.m).sort((a, b) => (a.y - b.y) || (a.m - b.m)).slice(-12);
    out.set(kwTermKey(item?.keyword), { monthly: Number(item?.search_volume) || 0, history });
  });
  return { results: out, cost: Number(payload?.cost) || null };
}

async function fetchGoogleAds(terms, region) {
  const cfg = REGIONS[region];
  const tokenJson = await withTimeout(10000, async signal => {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env("GOOGLE_ADS_CLIENT_ID"), client_secret: env("GOOGLE_ADS_CLIENT_SECRET"),
        refresh_token: env("GOOGLE_ADS_REFRESH_TOKEN"), grant_type: "refresh_token"
      }).toString()
    });
    return r.json().catch(() => ({}));
  });
  if (!tokenJson?.access_token) throw new Error("google_ads_token_failed");
  const customer = env("GOOGLE_ADS_CUSTOMER_ID").replace(/\D/g, "");
  const login = env("GOOGLE_ADS_LOGIN_CUSTOMER_ID").replace(/\D/g, "");
  const headers = { Authorization: `Bearer ${tokenJson.access_token}`, "Content-Type": "application/json" };
  if (login) headers["login-customer-id"] = login;
  const payload = await withTimeout(30000, async signal => {
    const r = await fetch(`https://googleads.googleapis.com/v26/customers/${customer}:generateKeywordHistoricalMetrics`, {
      method: "POST", headers, signal,
      body: JSON.stringify({ keywords: terms, geoTargetConstants: [cfg.adsGeo], language: cfg.adsLang,
        keywordPlanNetwork: "GOOGLE_SEARCH", includeAdultKeywords: false })
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`google_ads_http_${r.status}:${String(json?.error?.message || "").slice(0, 120)}`);
    return json;
  });
  const out = new Map();
  (payload?.results || []).forEach(item => {
    const m = item?.keywordMetrics || {};
    const history = (m.monthlySearchVolumes || []).map(p => ({ y: Number(p.year), m: MONTHS[p.month] || Number(p.month) || 0, v: Number(p.monthlySearches) || 0 }))
      .filter(p => p.y && p.m).sort((a, b) => (a.y - b.y) || (a.m - b.m)).slice(-12);
    const keys = [item?.text, ...(item?.closeVariants || [])].map(kwTermKey).filter(Boolean);
    keys.forEach(k => out.set(k, { monthly: Number(m.avgMonthlySearches) || 0, history }));
  });
  return { results: out, cost: 0 };
}

async function anchorRegion(region, provider, deadline) {
  const limit = provider === "dataforseo" ? 1000 : 2000;
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  const seenSince = new Date(Date.now() - 60 * 86400000).toISOString();
  const rows = await rest(
    `tubex_kw_terms?select=term_key,term&region=eq.${region}` +
    `&or=(google_checked_at.is.null,google_checked_at.lt.${cutoff})` +
    `&last_seen=gte.${seenSince}&order=google_checked_at.asc.nullsfirst,lookups_total.desc&limit=${limit}`
  );
  if (!Array.isArray(rows) || !rows.length) return { region, asked: 0, saved: 0 };
  if (Date.now() > deadline) return { region, asked: 0, saved: 0, skipped: "time" };

  const byProviderTerm = new Map();
  rows.forEach(r => { const t = providerSafe(r.term) || providerSafe(r.term_key); if (t && !byProviderTerm.has(t)) byProviderTerm.set(t, r.term_key); });
  const terms = [...byProviderTerm.keys()];
  if (!terms.length) return { region, asked: 0, saved: 0 };

  const { results, cost } = provider === "dataforseo" ? await fetchDataForSeo(terms, region) : await fetchGoogleAds(terms, region);
  const now = new Date().toISOString();
  const updates = [];
  byProviderTerm.forEach((termKey, providerTerm) => {
    const hit = results.get(kwTermKey(providerTerm)) || results.get(termKey);
    updates.push({
      term_key: termKey, region,
      // Sem resposta do Google para o termo = desconhecido (null), não zero.
      google_monthly: hit ? Math.round(hit.monthly) : null,
      google_history: hit ? hit.history : [],
      google_source: provider,
      google_checked_at: now
    });
  });
  // Grava só as colunas do Google, em lotes de 500 (função no Supabase).
  for (let i = 0; i < updates.length; i += 500) {
    await rpc("tubex_kw_set_google", { p_region: region, p_rows: updates.slice(i, i + 500) }, 15000);
  }
  return { region, asked: terms.length, saved: updates.length, cost };
}

async function refitRegion(region) {
  const rows = await rest(
    `tubex_kw_terms?select=features,words,google_monthly&region=eq.${region}` +
    `&google_monthly=not.is.null&features=not.is.null&order=last_seen.desc&limit=5000`, { ms: 15000 }
  );
  const model = kwFitModel(Array.isArray(rows) ? rows : []);
  if (!model) return { region, anchors: Array.isArray(rows) ? rows.length : 0, model: null };
  await rest("tubex_kw_model", { method: "POST", body: { region, ...model }, prefer: "return=minimal" });
  return { region, anchors: model.n, r2: model.r2, resid_sd: model.resid_sd };
}

export async function kwBaseCron(req, res) {
  const secret = env("CRON_SECRET");
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  if (!secret || supplied !== secret) return res.status(401).json({ success: false, error: "unauthorized_cron" });
  if (!kwBaseEnabled() || !dbReady()) return res.status(200).json({ success: true, enabled: false });

  const deadline = Date.now() + CRON_BUDGET_MS;
  const provider = providerName();
  const report = { success: true, provider, anchors: [], models: [] };
  try {
    const list = [];
    for (const region of Object.keys(REGIONS)) {
      const hit = await rest(`tubex_kw_terms?select=region&region=eq.${region}&limit=1`).catch(() => null);
      if (Array.isArray(hit) && hit.length) list.push(region);
    }
    for (const region of list) {
      if (provider && Date.now() < deadline) {
        try { report.anchors.push(await anchorRegion(region, provider, deadline)); }
        catch (e) { report.anchors.push({ region, error: String(e?.message || e).slice(0, 200) }); }
      }
      try { report.models.push(await refitRegion(region)); }
      catch (e) { report.models.push({ region, error: String(e?.message || e).slice(0, 200) }); }
    }
    // Série diária: guarda 400 dias.
    const old = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
    await rest(`tubex_kw_daily?day=lt.${old}`, { method: "DELETE", prefer: "return=minimal" }).catch(() => {});
  } catch (error) {
    report.success = false;
    report.error = String(error?.message || error).slice(0, 200);
  }
  console.log("[kw-base] cron", JSON.stringify(report).slice(0, 1500));
  return res.status(200).json(report);
}
