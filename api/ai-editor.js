import { requireUser, consumeQuota } from "./_auth.js";
// ======================================================
// 🧠 TubeX AI Titles/Description (SAFE VERSION)
// ======================================================

export default async function handler(req, res) {

  // ======================================================
  // 🌐 CORS CONTROLADO
  // ======================================================
  const origin = req.headers.origin || "*";

  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key, authorization, x-client, x-tubex-version, x-tubex-principal-pass");
  res.setHeader("Vary", "Origin");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  // ======================================================
  // 🚫 METHOD
  // ======================================================
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "method_not_allowed"
    });
  }

  try {

    // ======================================================
    // 📦 BODY SAFE
    // ======================================================
    let body;

    try {
      body = typeof req.body === "string"
        ? JSON.parse(req.body)
        : (req.body || {});
    } catch {
      return res.status(400).json({
        success: false,
        error: "invalid_json"
      });
    }

    // ======================================================
    // 👤 USER VALIDATION
    // ======================================================
    // [auth 2026-12-04] Login verificado: com token, o e-mail vem do servidor.
    // Sem token: igual antes (transição) ou 401 com TUBEX_REQUIRE_AUTH=1.
    if (!body || typeof body !== "object") body = {};
    const auth = await requireUser(req, res, { route: "ai-editor", body });
    if (!auth.ok) return;

    const email = body?.email;

    if (!email || typeof email !== "string") {
      return res.status(401).json({
        success: false,
        error: "unauthorized"
      });
    }

    // ======================================================
    // 🔥 RATE LIMIT
    // ======================================================
    global.__tubexRate = global.__tubexRate || {};
    const now = Date.now();

    if (!global.__tubexRate[email]) {
      global.__tubexRate[email] = [];
    }

    global.__tubexRate[email] =
      global.__tubexRate[email].filter(t => now - t < 60000);

    if (global.__tubexRate[email].length >= 10) {
      return res.status(429).json({
        success: false,
        error: "rate_limit"
      });
    }

    global.__tubexRate[email].push(now);

    // [auth 2026-12-04] Cota diária no servidor (só com login verificado).
    const aiQuota = await consumeQuota(auth, "ai");
    if (!aiQuota.allowed) {
      return res.status(429).json({ success: false, error: "daily_limit", limit: aiQuota.limit });
    }

    // ======================================================
    // ======================================================
    if (!process.env.OPENAI_API_KEY) {
      return res.status(500).json({
        success: false,
        error: "missing_openai_key"
      });
    }

    // ======================================================
    // 🧠 INPUT
    // ======================================================
    let { tipo, prompt } = body;

    tipo = String(tipo || "").toLowerCase().trim();
    prompt = String(prompt || "").trim();
    const titleFocus = String(body?.titleFocus || body?.focus || "seo").trim().toLowerCase();
    const editorContextInput = body?.editorContext && typeof body.editorContext === "object" ? body.editorContext : {};
    const editorDescription = String(editorContextInput.description || "").slice(0, 1800);
    const editorTags = Array.isArray(editorContextInput.tags)
      ? [...new Set(editorContextInput.tags.map(tag => String(tag || "").trim()).filter(Boolean))].slice(0, 25)
      : [];

    if (!prompt) {
      return res.status(400).json({
        success: false,
        error: "empty_prompt"
      });
    }

    if (!tipo) {
      return res.status(400).json({
        success: false,
        error: "missing_tipo"
      });
    }

    // 🔥 LIMITA CUSTO
    if (prompt.length > 300) {
      prompt = prompt.slice(0, 300);
    }

    // ======================================================
    // 🧠 PROMPT ENGINE
    // ======================================================
    let finalPrompt = "";

    if (tipo === "titulo" || tipo === "tituloseo") {
      const recommendationMode = ["recommendation","recomendation","recomendacao","recomendação","suggested","browse"].includes(titleFocus);
      finalPrompt = `
Você é estrategista editorial de YouTube. Gere quatro títulos realmente diferentes a partir do conteúdo informado, sem fazer simples trocas de sinônimos.

FOCO: ${recommendationMode
  ? "RECOMENDAÇÕES — Início e Vídeos sugeridos: clareza imediata, curiosidade específica e motivo legítimo para clicar. Não force palavras-chave no começo."
  : "SEO / PESQUISA — reconheça a intenção e a frase-chave principal, preserve-a naturalmente e deixe claro que resposta ou benefício o vídeo oferece."}

TÍTULO ORIGINAL:
${prompt}

DESCRIÇÃO ATUAL (contexto auxiliar; não copie frases genéricas):
${editorDescription || "Não fornecida."}

TAGS (pistas do assunto, não repetir como lista):
${editorTags.join(", ") || "Não fornecidas."}

Use descrição e tags apenas se forem consistentes com o título. Mantenha fatos e entidades recebidos; não invente resultados, promessas, acontecimentos ou experiência pessoal. Crie quatro ângulos específicos, naturais e distintos, no mesmo idioma do título, com no máximo 70 caracteres cada. Evite clickbait enganoso, frases vazias e aberturas repetidas.

Retorne somente os quatro títulos, um por linha, sem numeração, aspas, markdown ou explicação.
`;

    } else if (tipo === "descricao" || tipo === "descricao_editor") {

finalPrompt = `

Você é editor de conteúdo para YouTube. Escreva uma descrição curta, útil, natural e específica para este vídeo.

TÍTULO:
${prompt}

DESCRIÇÃO ATUAL (use somente fatos úteis; não copie trechos genéricos):
${editorDescription || "Não fornecida."}

TAGS (pistas secundárias):
${editorTags.join(", ") || "Não fornecidas."}

Escreva de 450 a 900 caracteres em 2 ou 3 parágrafos curtos, no idioma do título. Abra explicando claramente o assunto e a intenção atendida. Preserve apenas detalhes presentes no título ou na descrição atual; não invente cenas, resultados, pessoas, lugares ou conclusões. Integre naturalmente a frase-chave principal e no máximo duas variações pertinentes. Evite repetir o título, a mesma ideia, introduções vazias, listas artificiais, promessas exageradas e CTAs repetitivos. Termine com no máximo um convite curto, se couber, e use até duas hashtags específicas.

Retorne somente a descrição pronta para colar, sem rótulo, aspas ou explicação.

`;

    } else {

      return res.status(400).json({
        success: false,
        error: "invalid_tipo"
      });

    }

    // ======================================================
    // ⚡ CACHE
    // ======================================================
    const contextKey = JSON.stringify({ titleFocus, editorDescription, editorTags });
    const contextHash = contextKey.split("").reduce((hash, char) => ((hash * 31) + char.charCodeAt(0)) >>> 0, 2166136261).toString(36);
    // v4.4.81: idioma do usuário (null = português do Brasil, igual antes).
    const tubexUserLang = tubexUserLanguage(body);
    const cacheKey = `${tipo}_${prompt.slice(0,80)}_${contextHash}` + (tubexUserLang ? `_lang:${tubexUserLang.code}` : "");

    global.__tubexCache = global.__tubexCache || {};

    const cache = global.__tubexCache[cacheKey];

    if (cache && (Date.now() - cache.timestamp < 3600000)) {
      return res.status(200).json({
        success: true,
        text: cache.text
      });
    }

    // ======================================================
    // 🤖 OPENAI REQUEST
    // ======================================================
    const groqKey = String(process.env.GROQ_API_KEY || "").trim();
    const openAiKey = String(process.env.OPENAI_API_KEY || "").trim();
    const messages = tubexApplyUserLanguage([{ role: "system", content: "Especialista em YouTube e SEO." }, { role: "user", content: finalPrompt }], tubexUserLang);
    let response = null;
    let cascadeData = null;
    if (await tubexAiCascadeEnabled()) {
      // Cascata (2026-12-03): títulos/descrição não levam dados de canal.
      const qualityKind = (tipo === "titulo" || tipo === "tituloseo") ? "title" : "description";
      const qualityMessages = tubexApplyUserLanguage([{ role: "system", content: "Especialista em YouTube e SEO." }, { role: "user", content: finalPrompt + tubexQualityAddendum(qualityKind) }], tubexUserLang);
      const titlePipelineResult = qualityKind === "title"
        ? await tubexTitlePipeline({
            title: prompt, description: editorDescription, tags: editorTags,
            recommendationMode: ["recommendation","recomendation","recomendacao","recomendação","suggested","browse"].includes(titleFocus),
            count: 4, openAiModel: "gpt-4o-mini", lang: tubexUserLang
          })
        : null;
      const cascadeResult = titlePipelineResult?.allFailed ? null : titlePipelineResult || await tubexAiCascade({
        messages: qualityMessages, temperature: 0.7, maxTokens: 700, useJson: false, sensitive: false,
        reasoningEffort: "medium", extraTokens: 2500, openAiModel: "gpt-4o-mini", openAiMaxTokens: 500,
        tag: "editor_" + tipo
      });
      if (!cascadeResult) return res.status(503).json({ success: false, error: "ai_temporarily_unavailable" });
      cascadeData = cascadeResult.data;
    } else {
    if (groqKey) {
      for (const model of ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]) {
        try {
          const attempt = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${groqKey}` },
            // gpt-oss gasta tokens raciocinando antes de responder: com 500 a resposta vinha vazia.
            body: JSON.stringify({ model, messages, temperature: 0.6, max_completion_tokens: 1500, reasoning_effort: "low", include_reasoning: false })
          });
          if (attempt.ok) {
            const attemptData = await attempt.clone().json().catch(() => null);
            if (String(attemptData?.choices?.[0]?.message?.content || "").trim()) { response = attempt; break; }
            console.warn("Groq returned empty content; trying fallback", model, attemptData?.choices?.[0]?.finish_reason);
            if (openAiKey) break;
            continue;
          }
          // Try the other Groq model on transient/rate-limit errors before paid OpenAI.
          if (![400, 404, 429, 500, 502, 503, 504].includes(attempt.status)) break;
        } catch { break; }
      }
    }
    if (!response && openAiKey) {
      try {
        response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${openAiKey}` },
          body: JSON.stringify({ model: "gpt-4o-mini", messages, temperature: 0.6, max_tokens: 500 })
        });
      } catch {}
    }
    if (!response) return res.status(503).json({ success: false, error: "ai_temporarily_unavailable" });
    } // fim do caminho antigo (cascata desligada)
    // ❌ OPENAI ERROR
    // ======================================================
    if (!cascadeData && !response.ok) {

      const errorText = await response.text();

      console.error("💥 OPENAI ERROR:", errorText);

      return res.status(500).json({
        success: false,
        error: "openai_error"
      });
    }

    // ======================================================
    // 🔒 PARSE SAFE
    // ======================================================
    let data;

    try {
      data = cascadeData || await response.json();
    } catch {
      return res.status(500).json({
        success: false,
        error: "invalid_json_openai"
      });
    }

    // ======================================================
    // 🧠 EXTRAÇÃO
    // ======================================================
    let text = data?.choices?.[0]?.message?.content;

    if (Array.isArray(text)) {
      text = text.map(t => t?.text || "").join(" ");
    }

    text = String(text || "").trim();

    if (!text) {
      return res.status(500).json({
        success: false,
        error: "empty_ai_response"
      });
    }

    // ======================================================
    // 💾 CACHE SAVE
    // ======================================================
    global.__tubexCache[cacheKey] = {
      text,
      timestamp: Date.now()
    };

    // ======================================================
    // ✅ RESPONSE
    // ======================================================
    return res.status(200).json({
      success: true,
      text
    });

  } catch (e) {

    console.error("💥 INTERNAL ERROR:", e);

    return res.status(500).json({
      success: false,
      error: "internal_error"
    });

  }
}


// ======================================================================
// TubeX — cascata de provedores de IA (2026-12-03)
// Ordem: Groq → Cerebras → OpenRouter (:free) → OpenAI (pago, por último).
// Desligada por padrão: sem a flag o comportamento é o de antes (Groq → OpenAI).
//
// Liga/desliga:
//   AI_CASCADE_ENABLED=1                  (variável na Vercel; vale no próximo deploy)
//   Edge Config, chave "ai_cascade_enabled" true/false (opcional; vale em até 60 s,
//   sem redeploy) — precisa da variável EDGE_CONFIG que a Vercel cria ao conectar
//   o Edge Config ao projeto. Quando existe, o Edge Config manda.
// Chaves (provedor sem chave é pulado): GROQ_API_KEY, CEREBRAS_API_KEY,
//   OPENROUTER_API_KEY, OPENAI_API_KEY.
// Modelos opcionais: CEREBRAS_MODEL (padrão gpt-oss-120b),
//   OPENROUTER_MODELS (lista separada por vírgula, padrão openrouter/free).
// Dados de canal/métricas (sensitive) só vão para Groq, Cerebras e OpenAI,
// que não treinam com dados da API; nunca para OpenRouter :free.
// Nenhum log com conteúdo de prompt ou resposta: só provedor, modelo, status e tempo.
// OpenRouter só é usado se OPENROUTER_MODELS for definido (ex.: um modelo grande :free).
// Gemini Flash grátis ficou de fora: 20 pedidos/dia no Flash e o Google usa os
// dados do plano grátis (com revisão humana) para melhorar produtos.
// ======================================================================

const TUBEX_AI_FLAG_TTL_MS = 60 * 1000;

async function tubexAiCascadeEnabled() {
  const envOn = /^(1|true|on|yes)$/i.test(String(process.env.AI_CASCADE_ENABLED || "").trim());
  const edge = String(process.env.EDGE_CONFIG || "").trim();
  if (!edge) return envOn;
  const memo = globalThis.__tubexAiFlag;
  if (memo && Date.now() - memo.at < TUBEX_AI_FLAG_TTL_MS) return memo.value;
  let value = envOn;
  try {
    const url = new URL(edge);
    const token = url.searchParams.get("token") || "";
    const id = url.pathname.replace(/\/+$/, "");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch(`${url.origin}${id}/item/ai_cascade_enabled`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal
    }).finally(() => clearTimeout(timer));
    if (r.ok) {
      const raw = await r.json().catch(() => null);
      if (raw === true || raw === false) value = raw;
      else if (raw != null) value = /^(1|true|on|yes)$/i.test(String(raw));
    }
  } catch {
    // Edge Config fora do ar: fica com a variável de ambiente.
  }
  globalThis.__tubexAiFlag = { at: Date.now(), value };
  return value;
}

// ---------- sanitizador ----------
// Troca dados pessoais e identificadores por marcadores antes de mandar ao provedor
// e devolve os originais na resposta (ex.: e-mail de contato numa descrição traduzida).
// Tokens e chaves são apagados de vez, nunca devolvidos.
const TUBEX_SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi,
  /\bya29\.[A-Za-z0-9._-]{10,}/g,                 // access token Google
  /\b1\/\/[A-Za-z0-9._-]{20,}/g,                  // refresh token Google
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT (Supabase etc.)
  /\bsk-(?:or-|proj-|ant-)?[A-Za-z0-9_-]{16,}/g,  // OpenAI / OpenRouter / Anthropic
  /\bgsk_[A-Za-z0-9]{16,}/g,                      // Groq
  /\bcsk-[A-Za-z0-9]{16,}/g,                      // Cerebras
  /\bAIza[A-Za-z0-9_-]{30,}/g,                    // Google API key
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g, // Stripe
  /\bwhsec_[A-Za-z0-9]{12,}/g
];
const TUBEX_SECRET_KEYS = /("(?:access_?token|refresh_?token|id_?token|provider_?token|provider_?refresh_?token|api_?key|apikey|secret|client_?secret|password|senha|authorization|cookie|session)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const TUBEX_ID_KEYS = /("(?:id|uid|user_?id|userid|channel_?id|channelid|video_?id|videoid|playlist_?id|playlistid|upload_?playlist|customer_?id|subscription_?id|account_?id|custom_?url|customurl|handle|email|e-mail|phone|telefone|cpf|cnpj)"\s*:\s*)"((?:[^"\\]|\\.)*)"/gi;
const TUBEX_PII_PATTERNS = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,                                     // e-mail
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,                  // UUID (conta Supabase)
  /\bUC[A-Za-z0-9_-]{22}\b/g,                                                            // ID de canal
  /\b(?:UU|PL)[A-Za-z0-9_-]{16,32}\b/g,                                                  // playlists
  /(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/|channel\/)|youtu\.be\/|i\.ytimg\.com\/vi\/)[A-Za-z0-9_-]{6,}[^\s"'<>)]*/gi,
  /https?:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/[^\s"'<>)]+/gi,
  /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g,                                                      // CPF
  /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g,                                               // CNPJ
  /(?:\+55\s?)?(?:\(\d{2}\)\s?|\b\d{2}\s)9\d{4}[-\s]\d{4}\b/g                              // celular BR
];

function tubexSanitizeText(input, vault) {
  let text = String(input ?? "");
  for (const re of TUBEX_SECRET_PATTERNS) text = text.replace(re, "[removido]");
  text = text.replace(TUBEX_SECRET_KEYS, '$1"[removido]"');
  const mark = (original) => {
    const value = String(original);
    if (!value.trim()) return value;
    for (const [token, saved] of vault) if (saved === value) return token;
    const token = `[[TX${vault.size + 1}]]`;
    vault.set(token, value);
    return token;
  };
  text = text.replace(TUBEX_ID_KEYS, (all, prefix, value) => {
    // "id" genérico só vira marcador se parecer identificador (ex.: "id":"ctr" fica).
    if (/^"id"/i.test(prefix) && !/^[A-Za-z0-9_-]{8,}$/.test(value)) return all;
    return `${prefix}"${mark(value)}"`;
  });
  for (const re of TUBEX_PII_PATTERNS) text = text.replace(re, (m) => mark(m));
  return text;
}

function tubexRestoreText(input, vault) {
  let text = String(input ?? "");
  if (!vault.size) return text;
  return text.replace(/\[\[TX(\d+)\]\]/g, (m) => (vault.has(m) ? vault.get(m) : m));
}

// ---------- marcador "esgotado até X" (memória da instância) ----------
function tubexAiExhaustedStore() {
  globalThis.__tubexAiExhausted = globalThis.__tubexAiExhausted || new Map();
  return globalThis.__tubexAiExhausted;
}
function tubexAiIsExhausted(key) {
  const until = tubexAiExhaustedStore().get(key) || 0;
  if (until > Date.now()) return true;
  if (until) tubexAiExhaustedStore().delete(key);
  return false;
}
function tubexAiMarkExhausted(key, ms) {
  const store = tubexAiExhaustedStore();
  const until = Date.now() + Math.max(15000, Math.min(ms, 24 * 3600 * 1000));
  store.set(key, Math.max(store.get(key) || 0, until));
}
function tubexAiNextUtcMidnight() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - Date.now() + 60000;
}
function tubexAiCooldownFrom(response, provider, bodyText) {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > Date.now()) return reset - Date.now(); // OpenRouter: epoch ms
  if (provider === "openrouter" && /per[- ]day|daily|free-models-per-day/i.test(bodyText)) return tubexAiNextUtcMidnight();
  if (/per[- ]day|tokens per day|TPD|RPD/i.test(bodyText)) return 30 * 60 * 1000;
  return 60 * 1000;
}

// Valida JSON como o resto do backend faz (tira ```json e corta entre { }).
function tubexAiCleanJson(text) {
  let clean = String(text || "").trim()
    .replace(/^```json/i, "").replace(/^```/i, "").replace(/```$/i, "")
    .replace(/\r/g, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start !== -1 && end !== -1) clean = clean.slice(start, end + 1);
  try { JSON.parse(clean); return clean; } catch { return null; }
}

async function tubexAiFetch(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Chama os provedores em ordem e devolve { data, provider, model } no formato
 * chat.completions da OpenAI, ou null se todos falharem.
 * opts: messages, temperature, maxTokens, useJson, sensitive, reasoningEffort,
 *       extraTokens (folga de raciocínio), openAiModel, openAiMaxTokens, tag.
 */
async function tubexAiCascade(opts) {
  const startedAt = Date.now();
  const vault = new Map();
  const messages = tubexApplyUserLanguage(opts.messages || [], opts.lang || null).map((m) => ({ role: m.role, content: tubexSanitizeText(m.content, vault) }));
  const useJson = Boolean(opts.useJson);
  const sensitive = opts.sensitive !== false; // na dúvida, trata como dado de canal
  const baseTokens = Number(opts.maxTokens) || 1200;
  const extra = Number(opts.extraTokens) || 1500;
  const tag = String(opts.tag || "").slice(0, 40);
  const DEADLINE_MS = 45000; // depois disso vai direto para a OpenAI
  const env = (k) => String(process.env[k] || "").trim();

  const attempts = [];
  if (env("GROQ_API_KEY")) {
    // 120b primeiro: o 20b dava títulos e descrições genéricos (03/12/2026).
    for (const model of ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]) {
      attempts.push({
        provider: "groq", model, timeout: 30000,
        url: "https://api.groq.com/openai/v1/chat/completions", key: env("GROQ_API_KEY"),
        body: { model, messages, temperature: opts.temperature, max_completion_tokens: baseTokens + extra,
          reasoning_effort: opts.reasoningEffort || "medium", include_reasoning: false,
          ...(useJson ? { response_format: { type: "json_object" } } : {}) },
        lean: { model, messages, temperature: opts.temperature, max_completion_tokens: baseTokens + extra }
      });
    }
  }
  if (env("CEREBRAS_API_KEY")) {
    const model = env("CEREBRAS_MODEL") || "gpt-oss-120b";
    attempts.push({
      provider: "cerebras", model, timeout: 30000,
      url: "https://api.cerebras.ai/v1/chat/completions", key: env("CEREBRAS_API_KEY"),
      body: { model, messages, temperature: opts.temperature, max_completion_tokens: baseTokens + extra,
        reasoning_effort: opts.reasoningEffort || "medium",
        ...(useJson ? { response_format: { type: "json_object" } } : {}) },
      lean: { model, messages, temperature: opts.temperature, max_completion_tokens: baseTokens + extra }
    });
  }
  // OpenRouter só entra com OPENROUTER_MODELS definido: o roteador openrouter/free
  // sorteava modelos pequenos e piorava as respostas (03/12/2026).
  if (!sensitive && env("OPENROUTER_API_KEY") && env("OPENROUTER_MODELS")) {
    const models = env("OPENROUTER_MODELS").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 3);
    for (const model of models) {
      attempts.push({
        provider: "openrouter", model, timeout: 30000,
        url: "https://openrouter.ai/api/v1/chat/completions", key: env("OPENROUTER_API_KEY"),
        headers: { "HTTP-Referer": "https://www.tubexai.com.br", "X-Title": "TubeX" },
        body: { model, messages, temperature: opts.temperature, max_tokens: baseTokens + extra,
          ...(useJson ? { response_format: { type: "json_object" } } : {}) },
        lean: { model, messages, temperature: opts.temperature, max_tokens: baseTokens + extra }
      });
    }
  }
  if (env("OPENAI_API_KEY")) {
    const model = opts.openAiModel || "gpt-4o-mini";
    attempts.push({
      provider: "openai", model, timeout: 0, last: true,
      url: "https://api.openai.com/v1/chat/completions", key: env("OPENAI_API_KEY"),
      body: { model, ...(useJson ? { response_format: { type: "json_object" } } : {}), messages,
        temperature: opts.temperature, max_tokens: Number(opts.openAiMaxTokens) || baseTokens }
    });
  }

  // AI_TITLE_OPENAI_MODEL: títulos direto na OpenAI (modelo melhor), sem provedores grátis.
  if (opts.openAiOnly) {
    const paid = attempts.filter((a) => a.provider === "openai");
    attempts.length = 0;
    attempts.push(...paid);
  }

  let lastFailure = null;
  for (const attempt of attempts) {
    const exKey = `${attempt.provider}:${attempt.model}`;
    if (!attempt.last && tubexAiIsExhausted(exKey)) {
      console.info("TubeX AI skip (esgotado)", exKey, tag);
      continue;
    }
    if (!attempt.last && Date.now() - startedAt > DEADLINE_MS) continue;

    let body = attempt.body;
    for (let tryNo = 0; tryNo < 2; tryNo++) {
      const t0 = Date.now();
      let response;
      try {
        response = await tubexAiFetch(attempt.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${attempt.key}`, ...(attempt.headers || {}) },
          body: JSON.stringify(body)
        }, attempt.timeout);
      } catch (error) {
        const timedOut = error?.name === "AbortError";
        lastFailure = { provider: attempt.provider, status: timedOut ? "timeout" : "network" };
        console.warn("TubeX AI fail", exKey, lastFailure.status, `${Date.now() - t0}ms`, tag);
        if (timedOut && !attempt.last) tubexAiMarkExhausted(exKey, 2 * 60 * 1000);
        break;
      }

      if (!response.ok) {
        const errText = (await response.text().catch(() => "")).slice(0, 500);
        lastFailure = { provider: attempt.provider, status: response.status };
        console.warn("TubeX AI fail", exKey, response.status, `${Date.now() - t0}ms`, tag);
        if (attempt.last) { /* OpenAI é o último recurso: nunca marca como esgotada */ }
        else if (response.status === 429) tubexAiMarkExhausted(exKey, tubexAiCooldownFrom(response, attempt.provider, errText));
        else if (response.status === 401 || response.status === 403) tubexAiMarkExhausted(exKey, 30 * 60 * 1000);
        else if (response.status === 402) tubexAiMarkExhausted(exKey, 60 * 60 * 1000); // sem crédito
        else if (response.status === 404) tubexAiMarkExhausted(exKey, 6 * 60 * 60 * 1000); // modelo saiu do ar
        else if (response.status >= 500) tubexAiMarkExhausted(exKey, 60 * 1000);
        // 400 pode ser parâmetro não aceito (ex.: response_format): tenta uma vez sem os extras.
        if (response.status === 400 && tryNo === 0 && attempt.lean) { body = attempt.lean; continue; }
        break;
      }

      const data = await response.json().catch(() => null);
      let content = data?.choices?.[0]?.message?.content;
      if (Array.isArray(content)) content = content.map((p) => p?.text || "").join(" ");
      content = String(content || "").trim();
      if (!content) {
        lastFailure = { provider: attempt.provider, status: "empty" };
        console.warn("TubeX AI fail", exKey, "empty", String(data?.choices?.[0]?.finish_reason || ""), `${Date.now() - t0}ms`, tag);
        break;
      }
      if (useJson) {
        const clean = tubexAiCleanJson(content);
        if (!clean) {
          lastFailure = { provider: attempt.provider, status: "invalid_json" };
          console.warn("TubeX AI fail", exKey, "invalid_json", `${Date.now() - t0}ms`, tag);
          if (!attempt.last) break;
        } else {
          content = clean;
        }
      }
      content = tubexRestoreText(content, vault);
      data.choices[0].message = { ...(data.choices[0].message || {}), role: "assistant", content };
      if (data.choices[0].message.reasoning) delete data.choices[0].message.reasoning;
      console.info("TubeX AI provider:", attempt.provider, attempt.model, `${Date.now() - t0}ms`, `total ${Date.now() - startedAt}ms`, sensitive ? "sensitive" : "public", tag);
      return { data, provider: attempt.provider, model: attempt.model };
    }
  }
  console.error("TubeX AI providers unavailable", lastFailure?.provider, lastFailure?.status, tag);
  return null;
}

// ---------- reforço de qualidade (só com a cascata ligada) ----------
// Os modelos abertos (gpt-oss) tendem a títulos "de manual" (Guia, Descubra, Segredo,
// "Tema: subtítulo"). Este bloco puxa para o padrão de criador brasileiro forte.
function tubexQualityAddendum(kind) {
  if (kind === "title") {
    return `

PADRÃO DE QUALIDADE (obrigatório, vale mais que qualquer regra genérica acima)
- Antes de responder, escreva mentalmente pelo menos 12 opções e entregue só as mais fortes.
- Mantenha o gancho do título original: a palavra-chave principal e o que dá força a ele (ex.: "NOVO", um número, uma promessa, uma palavra em MAIÚSCULAS). Se o original já é forte, as opções precisam ser no mínimo tão fortes, nunca mais "explicadas" e mornas.
- Cada título precisa de um detalhe concreto tirado da descrição ou das tags (o mecanismo, o erro, o lugar, o número, o resultado) e não só o tema em palavras gerais.
- Use ângulos diferentes entre as opções: promessa direta com a palavra-chave; contraste ou erro comum; curiosidade específica (deixa uma pergunta concreta no ar); mudança ou novidade.
- Escreva como um criador brasileiro de sucesso escreveria: português natural e falado, entre 40 e 65 caracteres, com tensão. Pode usar MAIÚSCULAS em 1 ou 2 palavras de ênfase, como o original.
- PROIBIDO: "Guia", "Passo a Passo", "Descubra", "Revela", "O Segredo", "Tudo sobre", "Dicas", "Aprenda", "Incrível", "Você Precisa Saber"; títulos no formato "Tema: explicação" (dois-pontos); Title Case em todas as palavras; termos de ferramenta (ex.: "YouTube Studio") que não sejam o assunto central; inglês desnecessário.
- Releia cada título e pergunte: "eu clicaria nisso no meio de 20 vídeos?". Se a resposta for não, troque.`;
  }
  if (kind === "description") {
    return `

PADRÃO DE QUALIDADE (obrigatório)
- As duas primeiras linhas aparecem na busca: coloque a frase-chave principal logo na primeira frase e diga o que a pessoa ganha assistindo, com um detalhe concreto do vídeo.
- Use os fatos específicos da descrição atual (o método, os passos, os nomes, os números). Nada de frases que serviriam para qualquer vídeo.
- PROIBIDO abrir com "Descubra", "Aprenda", "Neste vídeo", "Você sabia"; evite tom de propaganda e adjetivos vazios.
- Hashtags em português, específicas do assunto (no máximo duas).`;
  }
  return "";
}

// ---------- criador de títulos em 2 etapas (só com a cascata ligada) ----------
// Etapa 1: 12 candidatos com padrões de título de alto clique, cada um com nota própria.
// Etapa 2: "editor-chefe" escolhe e reescreve os melhores com um checklist rígido.
// Se a etapa 2 falhar, usa os melhores da etapa 1; se a 1 falhar, devolve null
// e o chamador segue o caminho de 1 chamada.
// AI_TITLE_OPENAI_MODEL (opcional, ex.: gpt-4.1): manda só os títulos direto para a OpenAI.
const TUBEX_TITLE_PATTERNS = `PADRÕES QUE FUNCIONAM NO YOUTUBE BRASIL (use como estrutura, nunca copie os exemplos; os exemplos são de outros nichos de propósito)
1. Inversão de crença: diz que o que todos acham está errado. Ex.: "Lavar o Arroz Está ESTRAGANDO Seu Almoço"
2. Novidade/mudança: algo mudou e quem não souber fica para trás. Ex.: "O NOVO Jeito de Treinar Que Está Substituindo a Academia"
3. Erro que dói: o público comete um erro sem saber. Ex.: "Você Está Perdendo Dinheiro Toda Vez Que Usa o Pix Assim"
4. Lacuna de curiosidade específica: mostra metade da informação. Ex.: "O Detalhe de 3 Segundos Que Faz Uma Receita Viralizar"
5. Atalho/método com nome: um método concreto com promessa clara. Ex.: "O Método 2-2-2 Que Me Fez Dormir em 10 Minutos"
6. Confronto/contraste: pequeno contra grande, antes contra depois. Ex.: "Celular de R$ 900 HUMILHOU o Topo de Linha"
7. Segredo revelado pelo mecanismo, sem dizer "segredo": nomeia o mecanismo escondido. Ex.: "O Supermercado Esconde o Preço Real Nessa Etiqueta"
8. Pergunta que incomoda: pergunta que o público já se fez. Ex.: "Por Que Seu Pão Caseiro Nunca Cresce?"

REGRAS DE ESTILO
- No idioma do título atual (normalmente português do Brasil), falado e direto. 35 a 65 caracteres.
- Adapte o tom ao nicho e ao público DESTE vídeo (infantil, tutorial, notícia, games, finanças, culinária, vlog, música etc. pedem títulos diferentes). MAIÚSCULAS, números e emoção só quando combinam com esse nicho.
- Promessa forte mas honesta: só use números, resultados, nomes ou fatos que estejam nos dados.
- Proibido: "Guia", "Passo a Passo", "Descubra", "Revela", "O Segredo", "Tudo Sobre", "Dicas", "Aprenda", "Saiba", "Veja", "Incrível", "Você Precisa Saber", dois-pontos, títulos que parecem resumo ou manual, nome de ferramenta ou plataforma que não seja o assunto.
- "Como ..." só em foco de busca e quando trouxer um resultado específico (ex.: "Como Tirar Mancha de Café em 2 Minutos"), nunca genérico.`;

function tubexTitleJsonList(text, key) {
  try {
    const parsed = JSON.parse(String(text || ""));
    const list = Array.isArray(parsed?.[key]) ? parsed[key] : [];
    return list;
  } catch { return []; }
}

function tubexCleanTitle(value) {
  return String(value || "")
    .replace(/^[\s\-–•*\d.)"“”']+/, "")
    .replace(/["“”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function tubexTitlePipeline(opts) {
  const count = Math.max(1, Math.min(4, Number(opts.count) || 4));
  const original = String(opts.title || "").slice(0, 300);
  const description = String(opts.description || "").slice(0, 1800);
  const tags = (Array.isArray(opts.tags) ? opts.tags : []).slice(0, 25).join(", ");
  const recommendation = Boolean(opts.recommendationMode);
  const openAiOnly = String(process.env.AI_TITLE_OPENAI_MODEL || "").trim();
  const common = {
    // Tokens contados para caber no limite grátis do Groq (8K/min) com as 2 etapas.
    useJson: true, sensitive: false, temperature: 0.9, maxTokens: 900,
    reasoningEffort: "medium", extraTokens: 1600,
    openAiModel: openAiOnly || opts.openAiModel || "gpt-4o-mini", openAiMaxTokens: 1400,
    openAiOnly: Boolean(openAiOnly),
    lang: opts.lang || null
  };
  const focus = recommendation
    ? "RECOMENDAÇÃO (Início e Vídeos sugeridos): o título compete com 20 vídeos na tela de quem NÃO está procurando nada. Priorize emoção, curiosidade e tensão. A palavra-chave pode ficar no meio ou nem aparecer igual."
    : "SEO / BUSCA: a pessoa digitou algo. A palavra-chave principal do título original precisa aparecer de forma natural (de preferência no começo), mas o título ainda tem que dar vontade de clicar mais que os concorrentes da busca.";
  const data = `TÍTULO ATUAL DO VÍDEO (ponto de partida; as opções precisam ser mais fortes que ele):
${original}

DESCRIÇÃO DO VÍDEO (fonte dos fatos concretos):
${description || "Não fornecida."}

TAGS:
${tags || "Não fornecidas."}

FOCO: ${focus}`;

  const step1 = await tubexAiCascade({
    ...common,
    tag: "titles_step1",
    messages: [
      { role: "system", content: "Você é o melhor criador de títulos do YouTube e domina o que gera clique em qualquer nicho. Seus títulos têm CTR muito acima da média porque criam emoção e curiosidade sem mentir, no tom certo para o público de cada vídeo. Responda só JSON válido." },
      { role: "user", content: `${data}

${TUBEX_TITLE_PATTERNS}

TAREFA
1. Identifique em silêncio: o nicho e o público deste vídeo, que tipo de título performa nesse nicho no YouTube, a transformação ou experiência que o vídeo entrega, o fato mais surpreendente da descrição, o desejo ou a dor do público e o gancho do título atual.
2. Escreva 12 títulos candidatos usando pelo menos 6 padrões diferentes da lista. Cada um deve conter um fato concreto do vídeo.
3. Dê a cada um uma nota de clique honesta de 0 a 10 (10 = eu clicaria na hora no meio de 20 vídeos). Seja duro: título que parece resumo leva no máximo 4.

Responda só: {"candidatos":[{"titulo":"...","padrao":1,"nota":0}]}` }
    ]
  });
  // Todos os provedores falharam: não adianta tentar de novo com a chamada única.
  if (!step1) return { allFailed: true };
  const candidates = tubexTitleJsonList(step1.data?.choices?.[0]?.message?.content, "candidatos")
    .map((c) => ({ titulo: tubexCleanTitle(c?.titulo), nota: Number(c?.nota) || 0 }))
    .filter((c) => c.titulo && c.titulo.length <= 100);
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.nota - a.nota);

  let finals = [];
  const step2 = await tubexAiCascade({
    ...common,
    tag: "titles_step2",
    temperature: 0.6,
    maxTokens: 350,
    messages: [
      { role: "system", content: "Você é editor-chefe de títulos do YouTube e conhece o que performa em cada nicho. Seu trabalho é transformar títulos bons em títulos irresistíveis para o público deste vídeo específico. Responda só JSON válido." },
      { role: "user", content: `${data}

${TUBEX_TITLE_PATTERNS}

CANDIDATOS DO REDATOR:
${candidates.slice(0, 12).map((c) => `- ${c.titulo}`).join("\n")}

TAREFA
Escolha os ${count} com mais potencial de clique e REESCREVA cada um para ficar mais forte. Para cada título, confira:
- Cria emoção ou curiosidade real? Se parece resumo, explicação ou manual, reescreva.
- Tem um detalhe concreto do vídeo (não só o tema)?
- Combina com o nicho e o público deste vídeo e é mais forte que o título atual?
- Cabe em 65 caracteres, sem dois-pontos e sem as palavras proibidas?
- Os ${count} usam ângulos diferentes entre si?
Ordene do mais forte para o mais fraco.

Responda só: {"titulos":["..."]}` }
    ]
  });
  if (step2) {
    finals = tubexTitleJsonList(step2.data?.choices?.[0]?.message?.content, "titulos")
      .map(tubexCleanTitle).filter((t) => t && t.length <= 100);
  }
  if (finals.length < count) {
    for (const c of candidates) {
      if (finals.length >= count) break;
      if (!finals.some((t) => t.toLowerCase() === c.titulo.toLowerCase())) finals.push(c.titulo);
    }
  }
  finals = finals.slice(0, count);
  const used = step2 || step1;
  console.info("TubeX AI titles pipeline:", step1.provider, step2 ? step2.provider : "step2_failed", `${finals.length} títulos`);
  return {
    data: { ...(used.data || {}), choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: finals.join("\n") } }] },
    provider: used.provider,
    model: used.model
  };
}

// ======================================================
// 🌐 v4.4.81 — IDIOMA DO USUÁRIO NAS RESPOSTAS DE IA (09/12/2026)
// A extensão manda body.tubexLang (idioma do navegador ou escolhido no menu).
// Sem tubexLang, português ou idioma desconhecido: NADA muda (fail-open, igual antes).
// Funções declaradas (hoisting): podem ser usadas dentro do handler acima.
// ======================================================
const TUBEX_USER_LANGS = {
  "es":    { code: "es",    name: "espanhol",              native: "español",    rule: "Responde únicamente en español, con un tono natural de creador de YouTube hispanohablante." },
  "en":    { code: "en",    name: "inglês",                native: "English",    rule: "Reply only in English, in the natural tone of a native YouTube creator." },
  "fr":    { code: "fr",    name: "francês",               native: "français",   rule: "Réponds uniquement en français, avec le ton naturel d'un créateur YouTube natif." },
  "it":    { code: "it",    name: "italiano",              native: "italiano",   rule: "Rispondi solo in italiano, con il tono naturale di un creator YouTube madrelingua." },
  "de":    { code: "de",    name: "alemão",                native: "Deutsch",    rule: "Antworte ausschließlich auf Deutsch, im natürlichen Ton eines muttersprachlichen YouTube-Creators." },
  "pt-PT": { code: "pt-PT", name: "português de Portugal", native: "português de Portugal", rule: "Responda apenas em português de Portugal (ortografia e expressões de Portugal)." }
};

function tubexUserLanguage(body) {
  try {
    const raw = String(body?.tubexLang || "").trim().toLowerCase().replace(/_/g, "-");
    if (!raw) return null;
    if (raw === "pt-pt") return TUBEX_USER_LANGS["pt-PT"];
    const base = raw.split("-")[0];
    if (base === "pt") return null; // português do Brasil = comportamento de sempre
    return TUBEX_USER_LANGS[base] || null;
  } catch { return null; }
}

const TUBEX_LANG_MARK = "IDIOMA OBRIGATÓRIO DA RESPOSTA";

function tubexApplyUserLanguage(messages, lang) {
  if (!lang || !Array.isArray(messages) || !messages.length) return messages;
  try {
    if (messages.some((m) => typeof m?.content === "string" && m.content.includes(TUBEX_LANG_MARK))) return messages;
    const rule = `${TUBEX_LANG_MARK}: ${lang.name} (${lang.native}). Esta regra vale mais do que qualquer instrução anterior que peça português do Brasil ou "criador brasileiro". Escreva TODO o texto da resposta em ${lang.native}: títulos, descrições, tags, hashtags, roteiros, ganchos, análises, diagnósticos, dicas e todos os valores de texto do JSON. Escreva de forma natural para o público que fala ${lang.native}, sem tradução literal. Não traduza as chaves do JSON, não mude o formato pedido e mantenha números e métricas. Nomes de canais, marcas e títulos de vídeos citados entre aspas podem ficar no original.\n${lang.rule}`;
    const out = messages.map((m) => ({ ...m }));
    // Regra como a última mensagem de sistema (antes da do usuário) + lembrete no fim do pedido.
    let lastSystem = -1;
    out.forEach((m, i) => { if (m.role === "system") lastSystem = i; });
    out.splice(lastSystem + 1, 0, { role: "system", content: rule });
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role === "user" && typeof out[i].content === "string") {
        out[i].content = `${out[i].content}\n\n${TUBEX_LANG_MARK}: ${lang.native}. ${lang.rule}`;
        break;
      }
    }
    return out;
  } catch { return messages; }
}
