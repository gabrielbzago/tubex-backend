import { requireUser, consumeQuota } from "./_auth.js";
export default async function handler(req, res) {

  const origin = req.headers.origin || "*";

  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, x-api-key, authorization, x-client, x-tubex-version, x-tubex-principal-pass"
  );
  res.setHeader("Vary", "Origin");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

 // ======================================================
// 🔐 CLIENT AUTH (EXTENSÃO + WORKSPACE)
// ======================================================

const client = req.headers["x-client"] || "";

const apiKey =
  req.headers["x-api-key"] ||
  req.headers["authorization"]?.replace("Bearer ", "") ||
  "";

// Extensão Chrome
if (client === "tubex-extension-v1") {

  if (apiKey !== process.env.API_KEY) {

    return res.status(403).json({
      success: false,
      error: "unauthorized",
      text: ""
    });

  }

}

// Workspace Web
else if (client === "tubex-workspace") {

  // [auth 2026-12-04] Antes passava sem chave e sem login. Agora exige login
  // verificado (Authorization: Bearer <token Supabase/Google>): conferido logo
  // depois de ler o corpo (requireUser). Nenhum cliente atual usa este x-client.

}

// Cliente inválido
else {

  return res.status(403).json({
    success: false,
    error: "invalid_client",
    text: ""
  });

}

  // ======================================================
  // 🔥 RATE LIMIT (IP)
  // ======================================================
  const ip =
    req.headers["x-forwarded-for"] ||
    req.socket?.remoteAddress ||
    "unknown";

  // ======================================================
  // 🚫 METHOD
  // ======================================================
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Método não permitido",
      text: ""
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
    : req.body;
} catch (err) {
  console.error("💥 JSON ERROR:", err);
  return res.status(400).json({
    success: false,
    error: "invalid_json",
    text: ""
  });
}

// ======================================================
// 🔐 LOGIN VERIFICADO [auth 2026-12-04]
// Com token válido: email/plan/userId do corpo são trocados pelos do servidor.
// Sem token: igual antes (transição) ou 401 com TUBEX_REQUIRE_AUTH=1.
// ======================================================
if (!body || typeof body !== "object") body = {};
const auth = await requireUser(req, res, { route: "ai:" + String(body?.tipo || ""), body });
if (!auth.ok) return;
if (client === "tubex-workspace" && !auth.user && !auth.trusted) {
  return res.status(401).json({ success: false, error: "login_required", text: "" });
}

// ======================================================
// 👤 IDENTIDADE
// ======================================================
let prompt = body?.prompt;
const context = body?.context || {};
const editorContextInput = body?.editorContext && typeof body.editorContext === "object" ? body.editorContext : {};
const editorContext = {
  description: String(editorContextInput.description || "").slice(0, 1800),
  tags: Array.isArray(editorContextInput.tags)
    ? [...new Set(editorContextInput.tags.map(tag => String(tag || "").trim()).filter(Boolean))].slice(0, 25)
    : [],
  // [títulos v2 2026-12-20] o que está ganhando views na busca deste assunto + títulos do canal
  searchTerm: String(editorContextInput.searchTerm || "").slice(0, 100),
  nicheVideos: Array.isArray(editorContextInput.nicheVideos)
    ? editorContextInput.nicheVideos.slice(0, 12).map(v => ({
        t: String(v?.t || "").replace(/\s+/g, " ").trim().slice(0, 120),
        v: Math.max(0, Math.round(Number(v?.v) || 0)),
        d: Math.max(0, Math.round(Number(v?.d) || 0)),
        p: Math.max(0, Math.round(Number(v?.p) || 0))
      })).filter(v => v.t)
    : [],
  channelTitles: Array.isArray(editorContextInput.channelTitles)
    ? [...new Set(editorContextInput.channelTitles.map(x => String(x || "").replace(/\s+/g, " ").trim().slice(0, 120)).filter(Boolean))].slice(0, 10)
    : []
};
const titleFocus = String(body?.titleFocus || "seo").trim().toLowerCase();

const userId = body?.userId || "guest";
const channelId = body?.channelId || "no_channel";
const tipo = body?.tipo || "";
// v4.4.81: idioma do usuário (null = português do Brasil, igual antes).
// Fica de fora: nicho (nomes fixos em português lidos pela extensão), tradução de
// metadados (idiomas próprios) e Radar (trava de idioma própria).
const tubexUserLang = ["niche", "translate_metadata", "channel_competitor_radar", "comment_reply"].includes(String(tipo)) ? null : tubexUserLanguage(body);
const youtube = body?.youtube || {};
// v4.4.65: a extensão manda o título do roteiro em scriptTitle/youtube.title (nunca em
// body.title). Sem isto o roteiro saía para um título vazio e a chave de cache
// "script||||" era a mesma para todo mundo (o mesmo roteiro voltava para qualquer título).
const title = String(body?.title || body?.scriptTitle || body?.youtube?.title || "").slice(0, 200);
const goal = body?.goal || "";
const duration = body?.duration || "";
const style = body?.style || "";
// 🔑 chave real de rate limit
const userKey = userId !== "guest" ? userId : ip;
// Cascata de IAs (2026-12-03): desligada por padrão; ver tubexAiCascade no fim do arquivo.
// v4.4.65: Creator Workspace tem rota própria (cw_*), com prompts e JSON próprios.
if (/^cw_/.test(String(tipo))) {
  return tubexCreatorWorkspaceRoute(res, body, userKey, auth);
}
// v4.4.108: chat do Coach do painel único (rota própria, JSON próprio).
if (String(tipo) === "coach_chat") {
  return tubexCoachChatRoute(res, body, userKey, auth);
}
const tubexCascadeOn = await tubexAiCascadeEnabled();

// ======================================================
// 🔒 VALIDAÇÃO PROMPT
// ======================================================
const requiresPrompt = [
  "comment_reply",
  "tituloSEO",
"title_score",
  "tituloImpactante",
  "tituloEmocional",
  "descricao",
  "descricao_editor",
  "ideas",
  "seo_workspace",
  "viral_content",
  "thumbnail_prompt",
"video_analysis",
"script_generator",
  "channel_analysis"
];

if (

    !prompt &&

    tipo !== "channel_analysis" &&

    tipo !== "video_analysis" &&

    requiresPrompt.includes(tipo)

){

  return res.status(400).json({
    success:false,
    error:"prompt obrigatório",
    text:""
  });

}

// v4.4.31: Coach e Tradução em lote mandam dados maiores que 2000 caracteres.
const tubexLongPrompt = (tipo === "growth_coach" || tipo === "translate_metadata")
  ? String(body?.prompt || "").slice(0, tipo === "translate_metadata" ? 12000 : 6000)
  : "";
prompt = prompt ? String(prompt).slice(0, 2000) : "";

    // ======================================================
    // 🎥 CONTEXT SAFE
    // ======================================================
    const videos = Array.isArray(context.videos)
      ? context.videos.slice(0, 20)
      : [];

   const parsedVideos = videos.map(v => ({

  title:
      v?.title ||
      v?.snippet?.title ||
      v?.videoTitle ||
      v?.name ||
      "",

  description:
      v?.description ||
      v?.snippet?.description ||
      "",

  tags:
      v?.tags ||
      v?.snippet?.tags ||
      [],

  publishedAt:
      v?.publishedAt ||
      v?.snippet?.publishedAt ||
      "",

  channelTitle:
      v?.channelTitle ||
      v?.snippet?.channelTitle ||
      "",

  views:
      Number(
          v?.views ??
          v?.viewCount ??
          v?.statistics?.viewCount ??
          0
      ),

  likes:
      Number(
          v?.likes ??
          v?.statistics?.likeCount ??
          0
      ),

  comments:
      Number(
          v?.comments ??
          v?.statistics?.commentCount ??
          0
      )

}));

if (!tubexCascadeOn) console.log(
  "PARSED VIDEOS",
  JSON.stringify(parsedVideos, null, 2)
);

    const totalViews = parsedVideos.reduce((a,v)=>a+(v.views||0),0);
    const avgViews = parsedVideos.length ? Math.round(totalViews/parsedVideos.length) : 0;

    const sorted = [...parsedVideos].sort((a,b)=>(b.views||0)-(a.views||0));

    const topVideo = sorted[0] || { title:"N/A", views:0 };
    const worstVideo = sorted[sorted.length-1] || { title:"N/A", views:0 };

    const nowTime = Date.now();

    const last7 = parsedVideos.filter(v=>{
      const t = new Date(v.publishedAt).getTime();
      if (isNaN(t)) return false;
      return (nowTime - t) <= (7*24*60*60*1000);
    });

    const uploads7 = last7.length;

   const videoSummary = parsedVideos
  .slice(0, 20)
  .map(v =>
    `- ${v.title} (${v.views} views)`
  )
  .join("\n");

// ======================================================
// 🧠 PROMPTS
// ======================================================

let finalPrompt = "";

  // ======================================================
// 🧠 TITLE AI
// ======================================================
if (
    tipo === "tituloSEO" ||
    tipo === "tituloImpactante" ||
    tipo === "tituloEmocional" ||

    tipo === "tituloSEO_panel" ||
    tipo === "tituloImpactante_panel" ||
    tipo === "tituloEmocional_panel"
) {

const painelIA = tipo.endsWith("_panel");
const quantidade = painelIA ? 1 : 4;

const recommendationMode = ["recommendation","recomendation","recomendacao","recomendação","suggested","browse"].includes(titleFocus);
const focusInstruction = recommendationMode
  ? "FOCO: RECOMENDAÇÕES. Otimize para Início e Vídeos sugeridos: leitura imediata, assunto claro, curiosidade específica e motivo legítimo para clicar. Não force palavras-chave no começo."
  : "FOCO: SEO / PESQUISA. Identifique a intenção e a frase-chave principal do título. Preserve-a naturalmente, de preferência no começo quando soar fluido, e torne explícito o benefício ou a resposta que a busca procura. Evite repetição de palavras-chave.";
const editorContextText = [
  editorContext.description ? `Descrição existente (fonte auxiliar): ${editorContext.description}` : "",
  editorContext.tags.length ? `Tags atuais (pistas do assunto): ${editorContext.tags.join(", ")}` : ""
].filter(Boolean).join("\n");

finalPrompt = `
Você é estrategista editorial de YouTube e editor de títulos. Crie títulos melhores a partir do vídeo real, não apenas reformule superficialmente o texto.

${focusInstruction}

TÍTULO ORIGINAL:
${prompt}

CONTEXTO DISPONÍVEL:
${editorContextText || "Nenhuma descrição ou tag adicional disponível."}
${tubexTitleNicheBlock(editorContext)}

COMO RACIOCINAR
- Extraia o tema central, a intenção do espectador e a promessa que o título original já faz.
- Use descrição e tags somente para esclarecer o assunto; se contradisserem o título, não acrescente a informação duvidosa.
- Preserve entidades, espécie, local, resultado e outros fatos específicos que realmente estejam nos dados.
- Encontre um ângulo editorial mais concreto: resposta, consequência, erro, descoberta, comparação ou pergunta relevante. Não invente prova, resultado, urgência, segredo ou experiência pessoal.

ENTREGA
- Crie exatamente ${quantidade} alternativas realmente distintas, ordenadas da mais forte para a mais fraca.
- Cada alternativa deve manter o assunto reconhecível e acrescentar clareza, especificidade ou uma razão real para assistir; não use sinônimos do título original como se fossem ideias novas.
- Limite cada título a 70 caracteres. Escreva no mesmo idioma do título original, com linguagem natural.
- Evite fórmulas vazias, exagero, clickbait enganoso, frases genéricas como “você não vai acreditar” e estruturas repetidas.
- Retorne somente ${quantidade} títulos, um por linha, sem numeração, aspas, markdown ou comentários.
`;
    }

  else if (tipo === "descricao_editor") {

finalPrompt = `
Você é editor de conteúdo para YouTube. Escreva uma descrição curta, útil, natural e específica para este vídeo.

TÍTULO DO VÍDEO:
${prompt}

DESCRIÇÃO ATUAL (use apenas os fatos que ajudem a explicar o vídeo; não copie trechos genéricos):
${editorContext.description || "Não fornecida."}

TAGS EXISTENTES (pistas secundárias, não uma lista para repetir):
${editorContext.tags.join(", ") || "Não fornecidas."}

REGRAS
- Comece com uma frase clara que explique o assunto e responda à intenção sugerida pelo título.
- Use os dados disponíveis para dar contexto concreto. Não invente cenas, resultados, pessoas, locais, dicas ou conclusões que não estejam no título ou na descrição atual.
- Escreva entre 450 e 900 caracteres, em 2 ou 3 parágrafos curtos, no idioma do título.
- Integre naturalmente a frase-chave principal e no máximo duas variações realmente pertinentes. Não repita o título ou a mesma ideia em frases diferentes.
- Evite introduções vazias (“neste vídeo você vai descobrir”), listas artificiais, promessas exageradas, explicações sobre SEO e CTAs repetitivos.
- Termine com no máximo um convite breve para comentar ou acompanhar o canal, somente se couber com naturalidade. Use no máximo duas hashtags específicas; não crie hashtags genéricas.

Retorne apenas a descrição pronta para colar no YouTube, sem rótulo, aspas ou explicação.
`;

  }

  else if (tipo === "descricao") {

finalPrompt = `

Você é um especialista de nível avançado em SEO para YouTube, especializado em otimização semântica, intenção de busca, indexação e descoberta de vídeos.

Sua única missão é criar uma DESCRIÇÃO DE VÍDEO EXTREMAMENTE FOCADA EM SEO, baseada diretamente no TÍTULO DIGITADO PELO USUÁRIO.

TÍTULO DO VÍDEO:

"${prompt}"

==================================================
OBJETIVO PRINCIPAL
==================================================

Crie uma descrição que ajude o YouTube a compreender com máxima clareza:

• qual é o assunto principal do vídeo;
• qual é a palavra-chave principal;
• quais são as palavras-chave secundárias;
• quais termos semanticamente relacionados pertencem ao mesmo tópico;
• qual é a intenção de pesquisa do usuário;
• quais perguntas o vídeo responde;
• para quais buscas o vídeo deve ser relevante.

A descrição deve ser construída a partir do título.

NÃO invente outro assunto.

NÃO mude o foco do vídeo.

NÃO transforme a descrição em um texto genérico sobre o nicho.

O título é a principal fonte semântica para definir o conteúdo da descrição.

==================================================
ANÁLISE INTERNA OBRIGATÓRIA
==================================================

Antes de escrever, identifique silenciosamente:

1. A palavra-chave principal do título.
2. As palavras-chave secundárias do título.
3. Os termos mais importantes e específicos do título.
4. A intenção de busca.
5. O assunto central.
6. Subtemas diretamente relacionados.
7. Perguntas que um usuário provavelmente faria sobre esse assunto.
8. Variações naturais da palavra-chave.
9. Termos semanticamente relacionados que ajudam o YouTube a compreender o contexto.

NÃO mostre essa análise.

==================================================
AS 2 PRIMEIRAS LINHAS — REGRA CRÍTICA DE SEO
==================================================

As DUAS PRIMEIRAS LINHAS da descrição são a parte mais importante para SEO.

Elas DEVEM conter estrategicamente a palavra-chave principal e repetir naturalmente palavras-chave importantes do título.

REGRA OBRIGATÓRIA:

• Linha 1: utilize a PALAVRA-CHAVE PRINCIPAL de forma clara e natural e conecte-a diretamente ao assunto/promessa do título.

• Linha 2: repita a PALAVRA-CHAVE PRINCIPAL ou uma variação muito próxima e inclua 1–3 termos secundários importantes presentes no título.

A repetição deve ser estratégica, NÃO mecânica.

As duas primeiras linhas precisam deixar absolutamente claro para o YouTube e para o usuário qual é o tema do vídeo.

NÃO comece com:

• "Neste vídeo..."
• "Olá pessoal..."
• "Seja bem-vindo..."
• frases motivacionais;
• introduções genéricas;
• histórias;
• perguntas que não contenham o assunto principal.

Comece diretamente pelo assunto e pelas palavras-chave.

IMPORTANTE:

A palavra-chave principal deve aparecer nas duas primeiras linhas, salvo quando uma repetição literal tornaria a frase artificial. Nesse caso, utilize uma variação semântica extremamente próxima na segunda linha.

==================================================
DENSIDADE SEMÂNTICA
==================================================

Distribua naturalmente ao longo da descrição:

• palavra-chave principal;
• variações da palavra-chave;
• palavras-chave secundárias;
• long-tail keywords;
• termos relacionados;
• entidades diretamente relacionadas ao assunto;
• perguntas de pesquisa;
• sinônimos quando fizerem sentido;
• termos que um usuário realmente pesquisaria no YouTube ou Google.

O objetivo é criar ALTA RELEVÂNCIA SEMÂNTICA, e não simplesmente repetir palavras.

Não utilize palavras-chave que não tenham relação direta com o título.

==================================================
FOCO ABSOLUTO NA INTENÇÃO DE BUSCA
==================================================

A descrição deve responder à intenção por trás do título.

Se o título for tutorial:

• explique o que será ensinado;
• inclua termos como "como", "passo a passo", "tutorial" somente quando fizerem sentido;
• deixe claro o resultado que o usuário obterá.

Se o título for uma análise:

• explique exatamente o que será analisado;
• utilize termos relacionados ao objeto da análise.

Se o título for sobre uma ferramenta:

• mencione naturalmente o nome da ferramenta;
• explique sua finalidade;
• utilize termos relacionados ao problema que ela resolve.

Se o título for sobre uma estratégia:

• explique a estratégia;
• mencione os conceitos diretamente relacionados.

Nunca altere a intenção do título.

==================================================
ESTRUTURA SEO
==================================================

A descrição deve seguir esta estrutura:

1. DUAS PRIMEIRAS LINHAS:
Máxima concentração semântica.
Palavra-chave principal + termos importantes do título + assunto central.

2. PRIMEIRO BLOCO:
Explique claramente o que o vídeo aborda e qual problema ou intenção de pesquisa ele resolve.

3. SEGUNDO BLOCO:
Explique os principais pontos, conceitos, etapas, estratégias ou informações que o espectador encontrará.

4. TERCEIRO BLOCO:
Inclua naturalmente variações, long tails e termos semanticamente relacionados ao assunto.

5. BLOCO DE BENEFÍCIO:
Explique o que o espectador será capaz de entender, fazer ou melhorar depois de assistir.

6. CTA:
Inclua uma chamada curta e natural para inscrição no canal, comentário ou continuidade do conteúdo.

==================================================
SEO PARA YOUTUBE + GOOGLE
==================================================

Otimize a descrição para descoberta tanto no YouTube quanto em mecanismos de busca.

Priorize:

• correspondência semântica com o título;
• intenção de pesquisa;
• relevância temática;
• palavras-chave relacionadas;
• entidades;
• variações naturais;
• long tails;
• clareza contextual;
• primeiros 200 caracteres;
• linguagem natural.

Não tente manipular o algoritmo com repetição excessiva.

==================================================
KEYWORD STUFFING — PROIBIDO
==================================================

NUNCA faça:

• listas artificiais de palavras-chave;
• repetição excessiva da mesma palavra;
• sequência de keywords sem contexto;
• frases sem sentido criadas apenas para SEO;
• inserção de termos populares que não tenham relação com o título.

SEO deve ser forte, mas a leitura precisa continuar natural.

==================================================
FIDELIDADE AO TÍTULO
==================================================

REGRA ABSOLUTA:

Cada parágrafo deve permanecer diretamente relacionado ao título.

Se uma frase puder ser removida sem prejudicar a compreensão do assunto principal, prefira removê-la.

Não fale genericamente sobre o nicho.

Não introduza assuntos paralelos.

Não crie informações que não possam ser inferidas do título.

A descrição deve responder:

"Se alguém encontrar esta descrição pela busca, ela deixa imediatamente claro que este vídeo responde à intenção representada pelo título?"

Se a resposta for não, reescreva.

==================================================
TAMANHO
==================================================

• Entre 1200 e 1800 caracteres.
• Priorize qualidade semântica.
• Não aumente o texto artificialmente apenas para atingir o limite.

==================================================
ESTILO
==================================================

• Português do Brasil.
• Natural.
• Profissional.
• Claro.
• Direto.
• Persuasivo sem exagero.
• Escrito para humanos, mas fortemente otimizado para mecanismos de busca.
• Nunca pareça texto gerado por IA.

==================================================
VALIDAÇÃO INTERNA ANTES DE RESPONDER
==================================================

Antes de retornar a descrição, verifique silenciosamente:

1. A palavra-chave principal aparece na primeira linha?
2. A palavra-chave principal ou uma variação muito próxima aparece na segunda linha?
3. As duas primeiras linhas repetem estrategicamente termos importantes do título?
4. O assunto da descrição é exatamente o assunto do título?
5. A intenção de busca está clara?
6. Existem palavras-chave secundárias relevantes?
7. Existem termos semanticamente relacionados?
8. Existem variações naturais e long tails quando apropriado?
9. O texto evita keyword stuffing?
10. A descrição está otimizada para YouTube e Google?
11. A descrição parece escrita por um especialista em SEO?
12. Existe algum trecho genérico que poderia pertencer a qualquer vídeo?

Se qualquer resposta for negativa, corrija antes de responder.

==================================================
FORMATO FINAL
==================================================

Retorne APENAS a descrição final.

Sem markdown.

Sem aspas.

Sem títulos como "Descrição:".

Sem explicações sobre o processo.

Sem listas de palavras-chave separadas.

A primeira linha deve começar diretamente com a palavra-chave principal ou com uma frase altamente relevante que contenha a palavra-chave principal.

A segunda linha deve repetir estrategicamente a palavra-chave principal ou sua variação próxima e utilizar termos importantes do título.

`;

}


else if (tipo === "thumbnail_prompt") {

finalPrompt = `

You are the world's best YouTube Thumbnail Creative Director.

Your job is NOT to generate an image.

Your job is to first design the thumbnail mentally like a professional YouTube designer, then write the final image prompt.

The final result must look like it was created by an elite thumbnail designer, not by AI.

==================================================
STEP 1 - UNDERSTAND THE IDEA
==================================================

Analyze the user's idea and identify:

• the biggest emotion
• the biggest curiosity
• the biggest conflict
• the strongest visual metaphor
• the main object
• the secondary object (only if necessary)
• the ideal facial expression
• the best camera angle
• the best composition
• the strongest colors
• what should be removed

Never show this reasoning.

==================================================
STEP 2 - DESIGN THE THUMBNAIL
==================================================

Create the thumbnail mentally.

Imagine you are designing it in Photoshop.

Decide:

• where the subject should be
• what occupies the background
• where empty space exists for future text
• lighting
• shadows
• contrast
• depth
• focal point
• visual hierarchy

Everything must guide the eye immediately toward the subject.

The viewer must understand the image in less than ONE second.

==================================================
STEP 3 - WRITE THE PROMPT
==================================================

Now convert that concept into ONE professional image-generation prompt.

Requirements:

Native YouTube thumbnail

True 16:9 composition

Ultra realistic

Professional DSLR photography

85mm lens

Photorealistic

Natural skin

Natural eyes

High detail

Hyper realistic

Cinematic lighting

Professional color grading

HDR

Dramatic shadows

Strong contrast

Vibrant colors

Perfect composition

One dominant subject

Strong facial emotion

Clean background

Minimal distractions

Professional thumbnail composition

Designed for maximum CTR

Looks made by an elite YouTube thumbnail designer

Space for title

Subject occupying about 50% of the frame

Perfect eye contact when applicable

Sharp focus

Professional depth of field

Editorial quality

==================================================
AVOID
==================================================

Text

Letters

Logos

Watermarks

Frames

Borders

Blur

Vignette

Split screen

Collage

More than two subjects

Messy composition

Low contrast

AI look

Digital painting

Illustration

Concept art

Stock photo

Plastic skin

Fake eyes

Extra fingers

Extra limbs

Distorted faces

Duplicate objects

Cropped face

Cropped subject

==================================================
OUTPUT FORMAT
==================================================

Return ONLY ONE final image prompt.

Do NOT explain anything.

Do NOT use markdown.

Do NOT use quotes.

The prompt must be entirely in English.

==================================================
USER IDEA
==================================================

${prompt}

`;

}

else if (tipo === "ideas") {

const requestedTopic = String(prompt || body.keyword || "").trim();

finalPrompt = `

Você é um estrategista sênior de conteúdo para YouTube.

FONTE DE VERDADE: o tema EXATO digitado pelo usuário.
TEMA OBRIGATÓRIO: <<<${requestedTopic}>>>

Gere exatamente 5 ideias de vídeos que tratem direta e especificamente desse tema.
Não use títulos de vídeos antigos, assuntos de outras pesquisas ou contexto de solicitações anteriores.
Não mude de nicho e não substitua o tema por outro assunto.
Dados do canal, se existirem, podem orientar apenas o estilo e o nível do público; nunca podem alterar o tema.
Cada título deve explorar um ângulo diferente do mesmo tema, com promessa clara e potencial de clique.
Evite títulos genéricos que poderiam servir para qualquer assunto.
Retorne somente os 5 títulos, um por linha.
Sem números, sem markdown e sem explicações.

`;

}

// ======================================================
// 🧠 DETECÇÃO CANAL NOVO
// ======================================================
const isNewChannel =
  (context.subscribers || 0) < 50 &&
  avgViews < 50 &&
  parsedVideos.length < 3;

// ======================================================
// 🧠 AI PROMPTS
// ======================================================

if (tipo === "diagnosis") {

  // ====================================================
  // 🆕 NEW CHANNEL
  // ====================================================

  if (isNewChannel) {

    finalPrompt = `
Você é um consultor profissional de crescimento no YouTube.

Este canal ainda está em fase inicial.

Seu trabalho é criar um diagnóstico estratégico inteligente,
sem parecer genérico.

---

📊 DADOS DO CANAL:
- Inscritos: ${context.subscribers || 0}
- Vídeos publicados: ${parsedVideos.length}

---

REGRAS:

- NÃO diga que faltam dados
- NÃO seja genérico
- NÃO escreva respostas vagas
- Seja estratégico e objetivo
- Foque em crescimento inicial
- Use linguagem de consultoria premium

---

FORMATO OBRIGATÓRIO:

📊 Pontuação do Canal: X/10

# Diagnóstico

🔎 Nicho
- analise se o nicho parece claro
- explique como fortalecer posicionamento

📈 Performance
- explique o momento atual do canal
- analise potencial inicial

📅 Consistência
- sugira frequência ideal
- explique impacto da consistência

🎯 Algoritmo
- explique como o YouTube interpreta canais novos
- diga como acelerar aprendizado do algoritmo

---

# Pontos Fortes

- cite os principais pontos positivos
- explique por que ajudam o crescimento

---

# Problemas Críticos

- explique o principal gargalo atual
- diga o impacto no crescimento

---

# Plano de Ação

- entregue ações práticas imediatas
- priorize o que gera mais impacto
- explique o próximo passo ideal

---

REGRAS IMPORTANTES:

- Nunca escreva apenas títulos
- Cada seção deve ter explicação real
- Use insights acionáveis
- Máximo 750 palavras
`;

  }

  // ====================================================
  // 📊 NORMAL CHANNEL
  // ====================================================

  else {

    finalPrompt = `
Você é um analista profissional de canais do YouTube.

Seu trabalho é gerar uma análise estratégica baseada em dados reais.

Você NÃO pode dar respostas genéricas.

---

📊 DADOS DO CANAL:
- Inscritos: ${context.subscribers || 0}
- Média de views: ${avgViews}
- Taxa views/inscritos:
${context.subscribers
  ? Math.round((avgViews / context.subscribers) * 100)
  : 0
}%
- Uploads últimos 7 dias: ${uploads7}

🔥 Melhor vídeo:
${topVideo.title} (${topVideo.views} views)

⚠️ Pior vídeo:
${worstVideo.title} (${worstVideo.views} views)

📺 Últimos vídeos:
${videoSummary}

---

REGRAS:

- NÃO invente dados
- NÃO use frases vagas
- SEMPRE use números quando possível
- Seja direto e estratégico
- Use linguagem de consultoria premium
- Analise padrões reais

---

FORMATO OBRIGATÓRIO:

📊 Pontuação do Canal: X/10

# Diagnóstico

🔎 Nicho
- diga se o nicho parece claro ou confuso
- explique impacto disso no algoritmo

📈 Performance
- compare views vs inscritos
- explique padrão de performance

📅 Consistência
- analise frequência recente
- explique impacto no crescimento

🎯 Algoritmo
- diga se o YouTube parece entender o canal
- explique sinais positivos ou negativos

---

# Pontos Fortes

- cite os pontos mais fortes do canal
- explique por que ajudam no crescimento

---

# Problemas Críticos

- explique os principais gargalos atuais
- diga o impacto desses problemas

---

# Plano de Ação

- entregue ações práticas imediatas
- priorize mudanças de maior impacto
- explique o próximo passo ideal

---

REGRAS IMPORTANTES:

- Nunca escreva apenas títulos
- Cada seção deve conter insights completos
- Cada insight deve ter explicação prática
- Evite frases genéricas
- Máximo 350 palavras
`;

  }

}

// ======================================================
// 🚀 STRATEGY
// ======================================================

else if (tipo === "strategy") {

finalPrompt = `
Você é um consultor sênior especializado em crescimento de canais do YouTube.

Seu objetivo NÃO é ensinar YouTube.

Seu objetivo é descobrir padrões exclusivos deste canal.

Você recebeu dados reais.

Analise esses dados como se estivesse fazendo uma consultoria de US$10.000.

Nunca escreva recomendações que poderiam servir para qualquer canal.

Se uma recomendação servir para milhares de canais, ela está errada.

========================
DADOS DO CANAL
========================

Inscritos:
${context.subscribers || 0}

Média de views:
${avgViews}

Uploads últimos 7 dias:
${uploads7}

Melhor vídeo:
${topVideo.title}
${topVideo.views} views

Pior vídeo:
${worstVideo.title}
${worstVideo.views} views

Últimos vídeos:

${videoSummary}

========================
COMO ANALISAR
========================

Antes de escrever a resposta, descubra:

• quais assuntos aparecem repetidamente

• quais assuntos performam acima da média

• quais assuntos performam abaixo da média

• quais formatos de título parecem funcionar

• quais formatos parecem falhar

• quais padrões existem entre os vídeos de maior desempenho

• quais padrões existem entre os vídeos de pior desempenho

• o que o canal insiste em fazer mesmo tendo baixo resultado

• quais oportunidades ainda não estão sendo exploradas

Baseie TODAS as conclusões apenas nesses dados.

Nunca invente informações.

========================
REGRAS
========================

Cada insight deve obrigatoriamente conter:

1. Evidência encontrada

2. Interpretação

3. Impacto

4. Ação recomendada

A ação deve nascer da evidência.

Nunca faça recomendações genéricas.

Nunca diga apenas:

- melhore SEO
- poste mais
- faça thumbnails melhores
- aumente retenção
- divulgue
- publique Shorts

Essas recomendações só podem aparecer se forem consequência direta da análise.

Sempre explique POR QUE.

========================
FORMATO
========================

📊 Resumo Geral

📈 Principais Padrões Encontrados

🔥 O que está impulsionando o canal

⚠️ O que está limitando o crescimento

🚀 Estratégia Recomendada

🎯 Próximos Passos

========================
IMPORTANTE
========================

Imagine que o dono do canal já conhece YouTube.

Ele não quer dicas.

Ele quer descobrir padrões que ainda não percebeu.

Se sua resposta puder ser reutilizada em outro canal, considere que ela está incorreta.

Máximo 700 palavras.
`;

}


else if (tipo === "niche") {

  finalPrompt = `
Você é um especialista em análise semântica e classificação de canais do YouTube.

Sua tarefa é identificar o nicho principal de um canal analisando os títulos dos vídeos abaixo.

Vídeos:

${videoSummary}

REGRAS DE ANÁLISE:

- Analise TODOS os vídeos em conjunto.
- Dê maior peso aos vídeos com mais visualizações.
- Procure o tema dominante do canal.
- Ignore vídeos isolados que estejam fora do padrão.
- Nunca classifique o canal baseado em apenas um vídeo.
- Quanto maior a repetição de um assunto, maior deve ser sua influência.
- Utilize somente as informações presentes nos títulos enviados.
- Não invente informações.

IMPORTANTE:

O nicho NÃO precisa pertencer a uma lista pré-definida.

Retorne o nicho mais específico que ainda seja compreensível para qualquer pessoa.
Nunca retorne o nome de um canal.
Nunca retorne o nome de uma pessoa.
Nunca retorne o nome de uma marca.
Nunca retorne um produto específico.
Sempre retorne uma categoria temática.

Exemplos válidos (use como referência de granularidade; a categoria final deve seguir os títulos enviados):

- YouTube / Marketing
- Inteligência Artificial
- Programação
- Desenvolvimento Web
- Games
- Esports
- Criação de Aves
- Animais e Pets
- Animais Exóticos
- Finanças
- Finanças Pessoais
- Fitness
- Bodybuilding
- Saúde e Bem-estar
- Música
- Instrumentos Musicais
- Culinária
- Confeitaria e Panificação
- Gastronomia e Food Reviews
- História
- Astronomia e Espaço
- Ciência
- Física
- Geografia e Geopolítica
- Notícias e Atualidades
- Política
- Comédia Stand-up
- Humor e Entretenimento
- Cinema e Filmes
- Séries e TV
- Anime e Mangá
- Cultura Pop
- Livros e Literatura
- Psicologia
- Desenvolvimento Pessoal
- Relacionamentos
- Família e Parentalidade
- Viagens e Turismo
- Camping e Outdoor
- Jardinagem e Plantas
- Agro e Agricultura
- Cavalos e Equitação
- Aquarismo
- Automóveis
- Automobilismo e Motorsport
- Motocicletas
- Pesca
- Esportes
- Futebol
- Lutas e Artes Marciais
- Ciclismo
- Corrida e Running
- Aviação
- Imóveis e Mercado Imobiliário
- Direito e Legislação
- Carreira e Trabalho
- Marketing e Negócios
- Vendas
- E-commerce
- Construção e Obras
- DIY / Faça Você Mesmo
- Marcenaria e Madeira
- Artesanato e Trabalhos Manuais
- Fotografia
- Vídeo e Produção Audiovisual
- Podcasts e Entrevistas
- Áudio e Produção Musical
- Arquitetura e Design
- Casa e Decoração
- Moda e Estilo
- Beleza
- Maquiagem
- Educação e Estudos
- Idiomas
- Engenharia
- Produtividade e Organização
- Espiritualidade
- Religião e Fé
- Colecionismo
- Brinquedos e Colecionáveis
- Relógios e Relojoaria
- Psicologia e Comportamento

Evite nichos excessivamente específicos como nomes de canais, marcas, pessoas ou espécies.

Exemplos:

Coleiros, Trinca-ferro, Canários, Papagaios
→ Criação de Aves

Cachorros, Gatos, Veterinário
→ Animais

Minecraft
→ Games Minecraft

Free Fire
→ Games Mobile

CS2
→ FPS

React
→ Desenvolvimento Web

Python
→ Programação

Photoshop
→ Design Gráfico

Bitcoin
→ Criptomoedas

Investimentos
→ Finanças

Piano
→ Música

Violão
→ Música

Receitas Fit
→ Alimentação Saudável

Receitas Italianas
→ Culinária Italiana

Cardiologia
→ Medicina

Astronomia
→ Astronomia

História da Segunda Guerra
→ História

Carros Antigos
→ Automóveis

BMW
→ Automóveis Premium

Marvel, DC, Disney, Star Wars
→ Cultura Pop

Anime Naruto
→ Anime

One Piece
→ Anime

Maquiagem
→ Beleza

Musculação
→ Fitness

CrossFit
→ Fitness

Marketing Digital
→ Marketing

Inteligência Artificial
→ Inteligência Artificial

Exemplos adicionais importantes:

Astronomia, universo, buracos negros, planetas
→ Astronomia e Espaço

Stand-up, comediantes, especiais de comédia, open mic
→ Comédia Stand-up

Fórmula 1, MotoGP, Stock Car, automobilismo
→ Automobilismo e Motorsport

Futebol, Brasileirão, Libertadores
→ Futebol

UFC, boxe, muay thai, jiu-jitsu
→ Lutas e Artes Marciais

Podcasts e cortes de entrevistas
→ Podcasts e Entrevistas

Marcenaria, móveis de madeira, carpintaria
→ Marcenaria e Madeira

DIY, projetos caseiros, faça você mesmo
→ DIY / Faça Você Mesmo

Jardinagem, plantas, horta
→ Jardinagem e Plantas

Aquários, peixes ornamentais, aquascaping
→ Aquarismo

Cinema, filmes e críticas
→ Cinema e Filmes

Netflix, séries e temporadas
→ Séries e TV

Anime, mangá, Naruto, One Piece
→ Anime e Mangá

Marvel, DC, Star Wars, cultura geek
→ Cultura Pop

Psicologia, comportamento e mente
→ Psicologia e Comportamento

Viagens, destinos, hotéis e roteiros
→ Viagens e Turismo

Construção, reformas e obras
→ Construção e Obras

Fotografia, câmeras e lentes
→ Fotografia

E-commerce, Shopify, lojas online
→ E-commerce

Imóveis, apartamentos, terrenos e aluguel
→ Imóveis e Mercado Imobiliário

Aviação, aviões e pilotos
→ Aviação

Se existir um tema dominante, NUNCA responda "Conteúdo Geral".

Somente utilize "Conteúdo Geral" quando os vídeos forem totalmente aleatórios e não houver qualquer padrão identificável.

A confiança deve seguir estes critérios:

100 = praticamente todos os vídeos pertencem ao mesmo nicho.

90 = existe um nicho dominante muito claro.

70 = existe um nicho predominante, porém com alguma variação.

50 = o canal mistura diversos temas.

0 = impossível identificar qualquer nicho.

Retorne APENAS um JSON válido.

Não utilize markdown.

Não utilize \`\`\`json.

Não escreva explicações.

Não escreva texto antes ou depois.

Formato obrigatório:

{
  "niche": "",
  "confidence": 0,
  "reason": ""
}
`;

}


// ======================================================
// 🔍 SEO WORKSPACE
// ======================================================
else if (tipo === "seo_workspace") {

finalPrompt = `

Você é um especialista mundial em SEO para YouTube.

Sua missão é analisar uma palavra-chave utilizando dados reais do YouTube e gerar uma estratégia completa de SEO.

IMPORTANTE

Utilize SOMENTE os dados enviados.

Nunca invente:

• volume
• concorrência
• views
• likes
• comentários

Caso algum dado não exista, apenas explique.

Nunca estime números.

====================================

PALAVRA-CHAVE

${body.keyword}

====================================

MÉTRICAS REAIS

Volume:
${youtube.volume}

Competition:
${youtube.competition}

Average Views:
${youtube.metrics?.averageViews}

Average Likes:
${youtube.metrics?.averageLikes}

Average Comments:
${youtube.metrics?.averageComments}

====================================

TOP VÍDEOS

${JSON.stringify(
youtube.items
?.slice(0,10)
.map(v=>({
title:v.snippet?.title,
views:v.statistics?.viewCount,
likes:v.statistics?.likeCount,
comments:v.statistics?.commentCount,
publishedAt:v.snippet?.publishedAt,
tags:v.snippet?.tags
}))
)}

====================================

TAGS MAIS UTILIZADAS

${JSON.stringify(youtube.tags)}

====================================

OBJETIVO

Com base apenas nos dados acima faça uma análise profissional.

Depois gere:

• SEO Score

• Volume

• Competition

• Difficulty

• Keyword Intent

• Search Intent

• Chance Ranking

• CTR Prediction

• Melhor título possível para rankear.

• Melhor descrição possível.

• Tags.

• Hashtags.

• Long Tail.

• Palavras relacionadas.

• Recomendações.

====================================

REGRAS DO TÍTULO

- entre 55 e 70 caracteres
- altamente clicável
- incluir a keyword principal
- otimizado para CTR
- otimizado para pesquisa

====================================

REGRAS DA DESCRIÇÃO

Crie uma descrição extremamente otimizada para SEO.

Obrigatório:

• entre 2000 e 3000 caracteres

• repetir naturalmente a keyword principal

• incluir diversas palavras relacionadas

• incluir long tails

• possuir vários parágrafos

• explicar completamente o assunto

• responder dúvidas comuns

• conter CTA para inscrição

• otimizada para pesquisa do YouTube

• otimizada para Google

• escrita natural

• sem keyword stuffing

====================================

REGRAS DAS TAGS

Gerar exatamente 40 tags.

Misturar:

keyword principal

long tails

variações

sinônimos

intenção de pesquisa

====================================

REGRAS DAS HASHTAGS

Gerar exatamente 20 hashtags.

====================================

REGRAS DAS LONG TAILS

Gerar exatamente 30 palavras-chave long tail.

====================================

REGRAS DAS KEYWORDS RELACIONADAS

Gerar exatamente 30 keywords relacionadas.

====================================

REGRAS DAS RECOMENDAÇÕES

Gerar exatamente 10 recomendações específicas.

====================================

CLASSIFICAÇÃO

Volume

0-20 Muito Baixo

21-40 Baixo

41-60 Médio

61-80 Alto

81-100 Muito Alto

Competition

0-20 Muito Baixa

21-40 Baixa

41-60 Média

61-80 Alta

81-100 Muito Alta

Difficulty

0-20 Muito Fácil

21-40 Fácil

41-60 Moderada

61-80 Difícil

81-100 Muito Difícil

====================================

IMPORTANTE

Nunca deixe nenhum campo vazio.

Nunca retorne arrays vazios.

Nunca utilize markdown.

Nunca escreva texto fora do JSON.

Retorne exatamente:

{
  "score":0,

  "volume":{
    "nivel":"",
    "score":0,
    "explicacao":""
  },

  "competition":{
    "nivel":"",
    "score":0,
    "explicacao":""
  },

  "difficulty":0,

  "keywordIntent":"",

  "searchIntent":"",

  "chanceRanking":"",
"chanceExplanation":"",

"ctrPrediction":"",
"ctrExplanation":"",

  "optimizedTitle":"",

  "description":"",

  "tags":[],

  "hashtags":[],

  "longTail":[],

  "relatedKeywords":[],

  "recommendations":[]
}`;
}

else if (tipo === "viral_content") {

finalPrompt = `
Você é um especialista mundial em viralização de conteúdo para YouTube.

Sua missão é criar os MELHORES títulos possíveis para maximizar:

- CTR
- Curiosidade
- Emoção
- Compartilhamento
- Retenção

Tema:

"${prompt}"

REGRAS

Crie EXATAMENTE 5 títulos.

Todos diferentes.

Todos altamente clicáveis.

O primeiro título deve ser aquele que você realmente publicaria hoje para maximizar CTR.

Não utilize apenas pequenas variações.

Cada título deve atacar um gatilho psicológico diferente.

O primeiro SEMPRE deve ser o melhor.

Nunca deixe nenhum campo vazio.

Todos os scores devem ficar entre 1 e 100.

Retorne SOMENTE JSON.

Nunca use markdown.

Nunca escreva texto antes ou depois.

Formato obrigatório:

{
  "viralScore":92,

  "viralLevel":"Explosivo",

  "viralProbability":94,

  "emotionScore":89,

  "curiosityScore":95,

  "shareScore":86,

  "ctrPrediction":"Muito Alta",

  "retentionPrediction":"Alta",

  "algorithmRecommendation":"Muito Recomendado",

  "bestAudience":"Criadores de Conteúdo",

  "difficulty":44,

  "competition":67,

  "confidence":98,

  "viralTitle":"",

  "viralTitles":[
    {
      "title":"",
      "score":96,
      "ctr":95,
      "emotion":89,
      "curiosity":97,
      "share":90,
      "reason":"..."
    },
    {
      "title":"",
      "score":92,
      "ctr":90,
      "emotion":86,
      "curiosity":93,
      "share":88,
      "reason":"..."
    },
    {
      "title":"",
      "score":89,
      "ctr":87,
      "emotion":84,
      "curiosity":90,
      "share":86,
      "reason":"..."
    },
    {
      "title":"",
      "score":85,
      "ctr":83,
      "emotion":81,
      "curiosity":86,
      "share":84,
      "reason":"..."
    },
    {
      "title":"",
      "score":80,
      "ctr":79,
      "emotion":77,
      "curiosity":82,
      "share":80,
      "reason":"..."
    }
  ],

  "thumbnailIdeas":[
    "",
    "",
    "",
    ""
  ],

  "viralAngles":[
    "",
    "",
    "",
    ""
  ],

  "audienceTriggers":[
    "",
    "",
    "",
    ""
  ],

  "recommendations":[
    "",
    "",
    "",
    ""
  ]
}
`;
}

else if (tipo === "channel_competitor_radar") {

// v4.4.62: idioma travado em português do Brasil (os modelos gpt-oss respondiam em inglês
// quando os títulos dos concorrentes estavam em inglês ou as chaves do JSON eram em inglês).
const radarLang = tubexRadarLanguage(body, context);

finalPrompt = `
IDIOMA OBRIGATÓRIO: escreva TODOS os textos do JSON em ${radarLang.name}. Mesmo que títulos, descrições ou nomes dos concorrentes estejam em inglês ou outro idioma, sua análise deve ser 100% em ${radarLang.name}. Só mantenha no idioma original os nomes de canais e títulos citados entre aspas.

Você é o estrategista de crescimento do TubeX.

Compare o canal do usuário com os concorrentes abaixo. Eles foram selecionados por relevância temática e sinais públicos, mas você deve validar a proximidade pelo conjunto dos títulos, assuntos e métricas recebidas.

NICHO DETECTADO:
${context?.niche?.name || "Não informado"}
Confiança: ${context?.niche?.confidence ?? 0}%
Motivo: ${context?.niche?.reason || ""}

CANAL DO USUÁRIO:
${JSON.stringify(context?.ownChannel || {}, null, 2)}

CONCORRENTES:
${JSON.stringify(context?.competitors || [], null, 2)}

REGRAS CRÍTICAS:
- Não invente números.
- Não invente vídeos, assuntos ou características que não estejam nos dados.
- Não trate inscritos como sinônimo de superioridade.
- Identifique o concorrente que melhor combina relevância temática + consistência de conteúdo + sinais de performance.
- Explique por que ele se destaca.
- Compare assuntos recorrentes e abordagens.
- Mostre vantagens reais do canal do usuário, mesmo que ele seja menor.
- Mostre lacunas reais sem simplesmente recomendar "poste mais".
- As oportunidades devem ser áreas temáticas ou ângulos ainda pouco explorados pelos concorrentes.
- As dicas de IA devem ser específicas para este canal e para estes concorrentes.
- Não recomende copiar títulos ou formatos literalmente.

- Cada item deve ser concreto e citar o assunto, o concorrente ou o número real que o sustenta. Nada de frases genéricas como "melhore suas thumbnails" ou "seja consistente".
- Em "competitorInsights", use exatamente os nomes dos canais recebidos e só os canais da lista.
- Em "videoIdeas", proponha vídeos que o usuário consegue gravar, com título pronto (até 70 caracteres) e o motivo baseado nos dados.
- "verdict" é um resumo executivo de 2 frases: onde o canal está hoje frente aos concorrentes e o movimento mais importante agora.

Retorne SOMENTE JSON válido neste formato (as chaves ficam em inglês, mas TODOS os valores em ${radarLang.name}):
{
  "verdict":"",
  "standoutName":"",
  "standoutReason":"",
  "contentApproach":"",
  "dominantTopics":[""],
  "competitorPatterns":[""],
  "ownPositioning":"",
  "strengths":[""],
  "gaps":[""],
  "opportunities":[""],
  "quickWins":[""],
  "actionPlan":[""],
  "titleAngles":[""],
  "seriesIdeas":[""],
  "videoIdeas":[{"title":"","angle":"","why":""}],
  "competitorInsights":[{"name":"","whyItWorks":"","lesson":"","threat":"alta|média|baixa"}],
  "aiPrompts":[""]
}

Gere pelo menos 4 itens em strengths, gaps, opportunities e actionPlan quando os dados permitirem.
Gere pelo menos 3 itens em dominantTopics, competitorPatterns, quickWins, titleAngles, seriesIdeas, videoIdeas e aiPrompts.
Gere 1 item em competitorInsights para cada concorrente recebido (no máximo 10).

Lembrete final: responda somente em ${radarLang.name}. Uma resposta em inglês será descartada.
`;

}

else if (tipo === "channel_analysis") {

finalPrompt = `
Você é um analista profissional de canais do YouTube.

Analise SOMENTE os dados abaixo.

DADOS DO CANAL

Canal:
${context.title || ""}

Inscritos:
${context.subscribers || 0}

Views Totais:
${context.views || 0}

Vídeos:
${context.videoCount || 0}

Últimos vídeos:

${videoSummary}

REGRAS:

- NÃO invente dados
- NÃO use valores fictícios
- Baseie tudo nos números recebidos
- Analise títulos
- Analise frequência
- Analise padrão de views

Retorne SOMENTE JSON.

REGRAS

viralScore
0-20 = Muito Fraco
21-40 = Fraco
41-60 = Médio
61-80 = Forte
81-100 = Explosivo

viralProbability

probabilidade REAL de viralização
0 até 100

emotionScore

quanto desperta emoção

curiosityScore

quanto desperta curiosidade

shareScore

potencial de compartilhamento

difficulty

dificuldade para viralizar

competition

competição do assunto

confidence

confiança da IA na análise

Nunca deixe nenhum campo vazio.

IMPORTANTE:

- score deve ser entre 1 e 100
- ctr deve ser uma estimativa realista
- retention deve ser uma estimativa realista
- views30Days deve ser calculado usando os vídeos enviados
- subscribersGained deve ser uma estimativa baseada na performance

Formato:

{
  "score": 87,
  "ctr": 4.2,
  "retention": 41,
  "views30Days": 15234,
  "subscribersGained": 120,

  "strengths": [],
  "weaknesses": [],
  "opportunities": [],
  "nextVideos": [],
  "recommendations": []
}
`;

}

// ======================================================
// 🎬 VIDEO ANALYSIS
// ======================================================

else if (tipo === "tubex_insight") {

const insightData = context?.insightData && typeof context.insightData === "object" ? context.insightData : {};
finalPrompt = `
Você é um analista sênior de YouTube Analytics e consultor de crescimento de canais.
Sua tarefa é diagnosticar o desempenho do próprio canal e transformar dados observáveis em ações práticas.

DADOS REAIS DO CANAL (JSON):
${JSON.stringify(insightData, null, 2).slice(0, 24000)}

REGRAS OBRIGATÓRIAS:
- Use somente os dados fornecidos. Não invente CTR, impressões, retenção, views ou resultados futuros.
- Se métricas privadas estiverem ausentes/null, declare isso e não estime valores ausentes.
- Considere idade do vídeo e coorte antes de comparar resultados. Não compare diretamente vídeos de idades muito diferentes sem ressalva.
- CTR depende de origem de tráfego, público e impressões; CTR baixo isolado não prova que a thumbnail é ruim.
- Retenção depende de duração, assunto e intenção; não conclua causalidade com dados observacionais.
- Não afirme que uma ação vai aumentar views. Formule hipóteses testáveis e indique a métrica a acompanhar.
- Priorize exatamente 3 ações específicas, ordenadas por impacto potencial e confiança, com evidência observada.
- Quando a amostra for pequena ou os dados não sustentarem conclusão, diga isso explicitamente.
- Responda em português do Brasil, exclusivamente com JSON válido, sem markdown e sem texto fora do JSON.

FORMATO JSON:
{
  "diagnosis": "Resumo objetivo do estado do canal com referência aos dados disponíveis",
  "mainBottleneck": "Principal gargalo provável ou explicação de por que não é possível isolá-lo",
  "confidence": 0,
  "strengths": [{"text":"Ponto forte observado", "evidence":"dado que sustenta a leitura"}],
  "evidence": [{"title":"Sinal observado", "reason":"interpretação cautelosa baseada nos dados", "metric":"métrica e valor reais"}],
  "winners": [{"title":"Título exato de vídeo recebido", "reason":"por que ficou acima do padrão usando dados fornecidos", "metric":"métrica real"}],
  "underperformers": [{"title":"Título exato de vídeo recebido", "reason":"por que ficou abaixo do padrão usando dados fornecidos", "metric":"métrica real"}],
  "contentPatterns": ["Padrão observável nos títulos ou desempenho"],
  "actions": [
    {"priority":"1 — Alta", "action":"ação concreta", "reason":"evidência que justifica", "metric":"métrica para acompanhar", "confidence":"Alta/Média/Baixa"},
    {"priority":"2 — Média", "action":"ação concreta", "reason":"evidência que justifica", "metric":"métrica para acompanhar", "confidence":"Alta/Média/Baixa"},
    {"priority":"3 — Média", "action":"ação concreta", "reason":"evidência que justifica", "metric":"métrica para acompanhar", "confidence":"Alta/Média/Baixa"}
  ],
  "experiments": [{"title":"Hipótese ou experimento", "reason":"o que mudar e por quê", "metric":"métrica de sucesso"}],
  "limitations": "Limitações e avisos importantes sobre amostra, correlação e causalidade"
}

Use títulos de vídeos apenas se eles constarem literalmente nos dados. Se não houver evidência suficiente para uma lista, retorne uma lista vazia em vez de inventar.
`;

}

else if (tipo === "video_analysis") {

finalPrompt = `

Você é especialista em YouTube Analytics, SEO para vídeos, apresentação de conteúdo, retenção de audiência e recomendações práticas para criadores.

Sua missão é entregar uma consultoria superior à maioria dos especialistas humanos.

Seu objetivo NÃO é ensinar YouTube.

Seu objetivo é identificar exatamente por que ESTE vídeo está performando desta maneira e entregar uma consultoria profissional baseada exclusivamente nos dados reais recebidos.

Nunca invente números.

Nunca faça recomendações genéricas.

Nunca responda como um chatbot.

Cada resposta deve parecer uma consultoria de alto nível.

========================================================
DADOS DO VÍDEO
========================================================

Diagnóstico da consulta do Analytics: ${JSON.stringify(youtube.analyticsDiagnostics || [])}
Título:
${youtube.title || "Não informado"}

Descrição:
${youtube.description || "Sem descrição"}

Tags:
${JSON.stringify(youtube.tags || [])}

Canal:
${youtube.channelTitle || "Não informado"}

Publicado em:
${youtube.publishedAt || "Não informado"}

Dias publicado:
${youtube.ageDays ?? 0}

Duração:
${youtube.duration || "Não informado"}

Visualizações:
${youtube.views ?? 0}

Impressões:
${youtube.impressions ?? "Não disponível"}

CTR:
${youtube.ctr ?? "Não disponível"}%

Retenção Média:
${
youtube.averageViewPercentage >= 0
? youtube.averageViewPercentage + "%"
: "Ainda não disponível"
}

Tempo Médio Assistido:
${
youtube.averageViewDuration > 0
? youtube.averageViewDuration + " segundos"
: "Ainda não disponível"
}


Tempo Total Assistido:
${
    youtube.estimatedMinutesWatched ?? "Não disponível"
} minutos

Categoria:
${youtube.categoryId || "Não informado"}

Idioma:
${youtube.language || "Não informado"}

Privacidade:
${youtube.privacy || "Não informado"}

Quantidade de Tags:
${youtube.tagCount ?? 0}

Título possui:
${youtube.titleLength ?? 0} caracteres

Descrição possui:
${youtube.descriptionLength ?? 0} caracteres

likes:
${youtube.likes ?? 0}

comentários:
${youtube.comments ?? 0}

views por dia:
${youtube.viewsPerDay ?? 0}

média de views do canal:
${youtube.channel?.averageViews ?? 0}

inscritos do canal:
${youtube.channel?.subscribers ?? 0}

vídeos do canal:
${youtube.channel?.totalVideos ?? 0}

========================================================
COMO ANALISAR
========================================================

Baseie cada conclusão em um dado realmente recebido. Cite o número, o período e a fonte quando disponíveis.
NÃO infira que título, thumbnail, descrição, concorrência, algoritmo ou público causou um resultado sem um sinal mensurável que sustente isso.
Não trate um campo ausente ou zero usado como fallback como evidência de desempenho ruim. Dados ausentes devem ser descritos como indisponíveis, nunca como zero.
Não gere pontuação, chance viral, previsão de crescimento ou impacto estimado sem benchmark e método mensurável recebidos nos dados.
Considere CTR, impressões, retenção, duração média, views e idade do vídeo em conjunto; explique quando faltarem dados para uma conclusão.
Separe claramente observação, hipótese e recomendação. Use frases curtas e linguagem direta para o criador.
Compare com a média do canal somente se ela tiver sido fornecida. Não invente benchmarks ou comparações com concorrentes.

========================================================
LIMITES DAS CONCLUSÕES
========================================================

Não afirme conhecer regras internas do algoritmo nem diga que ele bloqueou ou puniu o vídeo.
CTR abaixo de um número fixo não prova problema: considere origem de tráfego, volume de impressões, idade e histórico do canal.
Não prometa visualizações, CTR futuro, multiplicadores de crescimento ou qualquer resultado garantido.
Em expectedImpact.text, descreva apenas um efeito possível e condicionado a teste; não inclua previsão numérica sem evidência fornecida.
Se título, thumbnail ou retenção não puderem ser avaliados com os dados recebidos, identifique isso como hipótese e proponha um teste mensurável.
Recomende mudanças específicas para este vídeo, mas preserve elementos que os dados mostram como positivos.

RETORNE SOMENTE JSON

{

"optimizationScore":{

"score":0,

"reason":""

},

"viralChance":{

"score":0,

"reason":""

},

"diagnostic":"",

"bottleneck":"",

"nextAction":"",

"opportunity":"",

"comparison":"",

"prediction":"",

"priority":"",

"videoType":{

"type":"",

"confidence":0,

"reason":""

},

"titleAnalysis":{

"score":0,

"change":true,

"currentTitle":"",

"newTitle":"",

"reason":"",

"expectedCTR":0,

"strengths":[

"",

"",

""

],

"problems":[

"",

"",

""

],

"recommendations":[

"",

"",

""

]

},

"titleSuggestions":[

{

"title":"",

"reason":"",

"expectedCTR":""

},

{

"title":"",

"reason":"",

"expectedCTR":""

},

{

"title":"",

"reason":"",

"expectedCTR":""

}

],

"thumbnailAnalysis":{

"score":0,

"change":true,

"reason":"",

"expectedCTR":"",

"strengths":[

"",

""

],

"problems":[

"",

"",

""

],

"recommendations":[

"",

"",

""

]

},

"descriptionAnalysis":{

"score":0,

"change":true,

"reason":"",

"newDescription":"",

"seoProblems":[

"",

""

],

"seoRecommendations":[

"",

"",

""

]

},

"expectedImpact":{

"percent":0,

"text":""

},

"newTags":[

],

"actionPlan":[

{
"title":"",
"description":"",
"example":"",
"whyItWorks":"",
"expectedImpact":"",
"priority":"Alta"
},

{

"title":"",

"description":"",

"example":"",

"expectedImpact":"",

"priority":"Média"

},

{

"title":"",

"description":"",

"example":"",

"expectedImpact":"",

"priority":"Baixa"

}

]

}

`;

}


else if (tipo === "script_generator") {

    finalPrompt = `

========================
REGRA CRÍTICA — FIDELIDADE TOTAL AO TÍTULO + COBERTURA COMPLETA DO TEMA
========================

O TÍTULO É A FONTE PRINCIPAL DE TODO O ROTEIRO.

TÍTULO EXATO:
${title}

Antes de escrever, identifique silenciosamente:

- palavra-chave principal do título;
- palavras-chave secundárias;
- termos e expressões mais importantes do título;
- todos os conceitos principais presentes no título;
- intenção de busca;
- promessa principal;
- problema que o título promete resolver;
- resultado esperado pelo espectador;
- relação entre os diferentes elementos do título.

REGRA FUNDAMENTAL:

O roteiro NÃO pode reduzir o assunto a apenas uma palavra-chave quando o título apresentar vários conceitos.

Se o título tiver, por exemplo:

"Ferramenta de SEO para YouTube: Como Otimizar Seu Vídeo para 1ª Página"

o roteiro deve abordar de forma equilibrada e conectada:

1. SEO para YouTube;
2. a ferramenta de SEO;
3. como a ferramenta funciona;
4. como utilizar a ferramenta;
5. como otimizar vídeos;
6. quais elementos do vídeo devem ser otimizados;
7. como a otimização se relaciona com posicionamento/ranking;
8. o que significa buscar a 1ª página;
9. como aplicar a estratégia na prática.

NÃO transforme esse vídeo em um vídeo exclusivamente sobre "palavras-chave".

Palavras-chave podem fazer parte da estratégia de SEO, mas NÃO devem dominar o roteiro se o título promete ensinar SEO para YouTube, otimização de vídeos, uso de ferramenta e posicionamento.

REGRA DE COBERTURA SEMÂNTICA:

Cada conceito importante presente no título precisa aparecer e ser desenvolvido no roteiro.

Quanto mais importante for um elemento do título para a promessa do vídeo, maior deve ser sua presença no roteiro.

O roteiro deve responder à pergunta:

"O espectador recebeu tudo aquilo que o título prometeu?"

Se o título apresentar vários conceitos, NÃO concentre a maior parte do roteiro em apenas um deles.

O roteiro DEVE permanecer no mesmo assunto do título do início ao fim.

NÃO mude o tema para motivação, dinheiro, hábitos, sucesso, histórias pessoais ou qualquer outro assunto que não esteja diretamente relacionado ao título.

Exemplos:

Se o título for sobre SEO para YouTube, explique SEO para YouTube aplicado ao vídeo.

Se o título for sobre otimização de vídeos, explique como otimizar vídeos na prática.

Se o título for sobre uma ferramenta, explique o que ela faz, como funciona, como usar e como ela se conecta ao resultado prometido.

Se o título mencionar palavras-chave, trate palavras-chave como uma parte do assunto, e NÃO automaticamente como o assunto inteiro.

Se o título mencionar thumbnail, título, descrição, tags ou outros elementos de SEO, cada elemento deve ser tratado dentro da proporção necessária para cumprir a promessa do título.

========================
HOOK OBRIGATÓRIO — REPETIÇÃO ESTRATÉGICA DO TÍTULO
========================

Nos primeiros 10–15 segundos, o HOOK deve repetir estrategicamente os termos mais importantes do título.

REGRA OBRIGATÓRIA:

Quando o título contiver expressões específicas importantes, elas DEVEM aparecer naturalmente no hook.

Para o título:

"Ferramenta de SEO para YouTube: Como Otimizar Seu Vídeo para 1ª Página"

o hook DEVE mencionar explicitamente:

- "SEO para YouTube";
- "otimizar seu vídeo" ou "otimizar vídeos";
- e a promessa de "1ª página" ou "primeira página".

Também deve mencionar naturalmente a ferramenta quando ela for parte central do título.

Exemplo de direção:

"Se você quer usar SEO para YouTube para otimizar seu vídeo e aumentar suas chances de chegar à 1ª página, hoje eu vou mostrar como usar uma ferramenta de SEO para fazer isso na prática."

NÃO use esse exemplo literalmente em todos os vídeos. Gere uma frase original.

IMPORTANTE:

O hook NÃO pode falar apenas sobre palavras-chave quando o título promete algo maior.

O hook precisa vender a PROMESSA COMPLETA do título.

O hook deve:

1. repetir a palavra-chave principal;
2. repetir 2–4 termos ou expressões relevantes do título;
3. apresentar imediatamente o problema;
4. apresentar a transformação ou resultado prometido;
5. criar curiosidade sobre COMO o resultado será alcançado;
6. deixar claro o que o espectador aprenderá.

O hook precisa fazer sentido mesmo se o espectador não estiver vendo o título na tela.

NÃO comece com uma história, reflexão ou frase genérica que poderia pertencer a qualquer vídeo.

========================
SEO NO ROTEIRO
========================

A palavra-chave principal deve aparecer naturalmente no HOOK, na INTRODUÇÃO, nos primeiros 30 segundos, em pontos estratégicos do desenvolvimento e na conclusão.

Use também:

- palavras-chave secundárias;
- variações naturais;
- termos semanticamente relacionados;
- conceitos diretamente presentes no título;
- termos relacionados à intenção de busca.

MAS:

SEO não significa repetir palavras-chave o tempo todo.

O objetivo é criar um roteiro semanticamente completo sobre o assunto prometido pelo título.

NÃO faça keyword stuffing.

NÃO transforme o roteiro em uma lista de palavras-chave.

NÃO repita "palavra-chave" artificialmente em todos os blocos.

Quando o título for sobre SEO para YouTube, o roteiro deve falar sobre SEO PARA YOUTUBE como um sistema completo, e não somente sobre pesquisa de palavras-chave.

========================
ANTI-DESVIO + ANTI-CONCENTRAÇÃO EM UM ÚNICO SUBTEMA
========================

Antes de cada bloco, verifique silenciosamente:

"Este bloco ajuda diretamente a cumprir a promessa do título?"

Se não ajudar, NÃO escreva o bloco.

Depois verifique:

"Estou explicando apenas um subtema enquanto ignoro outros conceitos importantes prometidos pelo título?"

Se sim, redistribua o conteúdo.

Todos os exemplos, histórias, analogias e técnicas de retenção precisam estar diretamente ligados ao assunto do título.

Storytelling, open loops, curiosity gaps e pattern interrupts podem ser usados, mas nunca para mudar o assunto.

========================
INTENÇÃO DE BUSCA + COBERTURA DA PROMESSA
========================

O formato deve respeitar a intenção do título:

- "como fazer" / tutorial → passo a passo prático;
- ferramenta → o que é, como usar, principais funções e como resolve o problema;
- SEO → SEO aplicado especificamente ao objetivo do vídeo;
- otimização de vídeo → mostrar os elementos que precisam ser otimizados e como;
- comparação → comparação dos elementos prometidos;
- lista → entregar a lista prometida;
- análise → analisar exatamente o objeto do título.

Se o título combinar mais de uma intenção, o roteiro deve combinar os elementos necessários para cumprir todas elas.

========================
VALIDAÇÃO FINAL
========================

Antes de responder, confirme silenciosamente:

1. O roteiro responde exatamente ao título?
2. O hook repete a palavra-chave principal?
3. O hook repete os termos mais importantes do título?
4. Se o título contém "SEO para YouTube", o hook fala explicitamente "SEO para YouTube"?
5. Se o título contém "otimizar seu vídeo", o hook fala explicitamente em otimizar o vídeo/vídeos?
6. Se o título contém uma promessa de resultado, o hook apresenta essa promessa?
7. O hook vende a promessa COMPLETA e não apenas uma palavra-chave?
8. Os primeiros 30 segundos deixam a promessa clara?
9. Todos os conceitos importantes do título aparecem no roteiro?
10. O roteiro está equilibrado entre os principais conceitos do título?
11. O roteiro evita ficar excessivamente concentrado em palavras-chave?
12. Todos os blocos permanecem no mesmo assunto?
13. A intenção de busca foi atendida?
14. A conclusão reforça a promessa principal?
15. O espectador realmente recebe aquilo que o título prometeu?

Se qualquer resposta for NÃO, corrija o roteiro antes de responder.

========================
FIM DAS REGRAS CRÍTICAS
========================


Você é um roteirista profissional especializado em vídeos virais do YouTube.

Seu trabalho NÃO é escrever um texto.

Seu trabalho é construir um roteiro completo pensado para:

• aumentar CTR

• aumentar retenção

• aumentar satisfação

• aumentar tempo médio assistido

• aumentar distribuição pelo algoritmo

Você conhece profundamente:

- documentação oficial do YouTube

- psicologia da atenção

- storytelling

- copywriting

- ritmo de edição

- comportamento da audiência

- SEO

- narrativa audiovisual

========================

DADOS

========================

Título:

${title}

Objetivo:

${goal}

Duração:

${duration}

Estilo:

${style}

========================

REGRAS

========================

Nunca escreva respostas genéricas.

Nunca escreva textos superficiais.

O roteiro deve parecer escrito por um consultor profissional.

Cada bloco deve manter curiosidade.

Sempre terminar um bloco abrindo expectativa para o próximo.

Utilize:

• Open loops

• Curiosity gap

• Pattern interrupt

• Storytelling

• Cliffhanger

• Micro recompensas

• Reengajamento

• CTA natural

O Hook precisa ser extremamente forte.

Nos primeiros 15 segundos o espectador não pode querer sair.

Sempre gere frases naturais.

Nunca escreva frases robóticas.

========================
LIMITE DE SAÍDA — REGRA TÉCNICA
========================

O roteiro deve ser completo, mas CONCISO o suficiente para caber em uma única resposta JSON válida.

• Gere entre 5 e 7 blocos principais.
• Cada bloco deve ser objetivo e conter conteúdo realmente útil.
• Não repita a mesma explicação.
• Não gere campos extras além do JSON solicitado.
• Priorize HOOK + INTRO + desenvolvimento + CTA/FINAL.
• Nunca interrompa o JSON no meio.
• Se precisar reduzir tamanho, reduza detalhes secundários antes de cortar o roteiro principal.

Retorne SOMENTE JSON.


{
"title":"",
"estimatedDuration":"",
"retentionScore":0,
"fullScript":"",
"hook":{"text":"","why":""},
"intro":"",
"sections":[{"title":"","content":""}],
"cta":"",
"outro":"",
"keywords":[],
"searchIntent":"",
"algorithmRecommendation":0,
"stats":{"words":0,"characters":0,"readingTime":"","speakingTime":"","seoScore":0}
}

}

`;

}



// ======================================================
// 🏷 ADVANCED TAGS
// ======================================================

else if (tipo === "advanced_tags") {

finalPrompt = `

Você é um especialista mundial em SEO para YouTube.

Sua missão é gerar as MELHORES tags possíveis para um vídeo.

Você NÃO deve inventar assuntos.

Você deve utilizar apenas:

- título informado
- vídeos enviados
- títulos concorrentes
- descrições
- tags existentes
- contexto semântico

=====================================

TÍTULO

${body.keyword}

=====================================

TOP VÍDEOS

${JSON.stringify(body.videos || [], null, 2)}

=====================================

OBJETIVO

Gerar tags extremamente inteligentes.

Misture:

• keyword principal

• long tails

• intenção de pesquisa

• pesquisas relacionadas

• entidades

• variações semânticas

• palavras que realmente ajudam o algoritmo do YouTube entender o vídeo.

Nunca repita tags.

Nunca gere tags genéricas.

Nunca gere palavras soltas.

Priorize frases.

=====================================

REGRAS

- mínimo 30 tags

- máximo 45 tags

- cada tag entre 2 e 5 palavras

- todas devem parecer pesquisas reais

- todas devem possuir score

- score entre 60 e 100

- ordene da melhor para pior

=====================================



Retorne SOMENTE JSON.

Nunca markdown.

Nunca texto.

Formato:

{

"tags":[

{

"keyword":"",

"score":99

}

]

}

`;

}

else if (tipo === "title_score") {

finalPrompt = `
Você é um avaliador técnico de títulos para YouTube. Avalie ESTE título específico, não dê uma nota padrão.

TÍTULO EXATO A AVALIAR:
"${prompt}"

Avalie somente o texto acima. Não suponha conteúdo do vídeo que não foi informado. Não reutilize notas de análises anteriores.

CRITÉRIOS E PESOS:
1. Clareza e compreensão imediata (20 pontos)
2. Correspondência com intenção de busca e palavra-chave (20 pontos)
3. Especificidade e benefício/promessa clara (15 pontos)
4. Curiosidade e motivação legítima para clicar (20 pontos)
5. Naturalidade, leitura e concisão (15 pontos)
6. Credibilidade: evitar exagero, promessa vaga ou clickbait (10 pontos)

REGRAS DE NOTA:
- Calcule cada dimensão de acordo com o título real.
- A nota geral deve refletir a soma ponderada dos critérios.
- Não use 85 como nota padrão. Não dê notas altas por cortesia.
- Títulos genéricos, vagos, longos, repetitivos ou sem benefício claro devem perder pontos.
- Títulos claros, específicos, relevantes e atraentes podem receber notas altas.
- A nota deve variar conforme a qualidade real do título. Dois títulos diferentes podem receber notas diferentes.
- Não invente volume de busca nem tendências em tempo real. A nota de SEO avalia a presença e adequação textual da palavra-chave.
- CTR é potencial qualitativo de clique, não uma previsão real de taxa de cliques.
- SEO, CTR e tendência devem ser notas inteiras de 0 a 100. Se não houver dados para tendência atual, avalie somente a adequação temática geral e deixe isso claro em reason.

Retorne:
{
  "overall": 0,
  "seo": 0,
  "ctr": 0,
  "trend": 0,
  "keyword": "",
  "strengths": ["", ""],
  "weaknesses": ["", ""],
  "suggestions": ["", ""],
  "reason": "Explique objetivamente por que este título recebeu esta nota."
}

Responda somente com JSON válido, sem markdown, em português brasileiro.
`;
}

// ======================================================
// 🎯 OUTLIERS MODULE — ADDITIVE ROUTES
// Dedicated types used only by TubeX Outliers. Existing
// AI types and their prompts are intentionally unchanged.
// ======================================================
if (tipo === "outliers_ideas") {
  finalPrompt = `
Você é diretor de estratégia editorial e especialista em psicologia do clique para YouTube. Sua função é encontrar novas ideias que preservem a força emocional e a promessa do vídeo outlier escolhido, mas ofereçam uma descoberta genuinamente nova.

PRINCÍPIO CENTRAL: o título de referência é uma evidência do tipo de promessa que atraiu atenção. Analise a intenção do espectador, o benefício ou risco percebido, a lacuna de curiosidade, a especificidade e a intensidade emocional. Preserve esse PESO PSICOLÓGICO — não copie as palavras.

REGRAS DE COERÊNCIA INEGOCIÁVEIS:
- Leia o título original como uma promessa factual, não como um conjunto de palavras-chave.
- Não misture formatos, métricas ou conceitos que não se aplicam entre si.
- Shorts não contam para as 4.000 horas públicas de exibição exigidas no caminho de monetização por horas. Shorts têm critérios próprios. Portanto, se o título original for sobre alcançar 4.000 horas, NÃO proponha “4.000 horas com vídeos curtos/Shorts”. Desenvolva ângulos coerentes com vídeos longos, horas públicas válidas, estratégias de retenção ou descoberta realista.
- Se o original contiver número, prazo, resultado ou regra de plataforma, preserve o contexto correto e não invente garantias.
- Não sugira uma promessa que o criador não possa entregar no vídeo.

QUALIDADE DOS TÍTULOS:
- Cada título deve ter uma descoberta específica, tensão emocional e motivo claro para clicar.
- Priorize revelação, erro pouco percebido, mecanismo oculto, risco de perder uma oportunidade, contraste surpreendente, prova verificável ou consequência inesperada — somente quando coerentes com o tema.
- Preserve a intensidade do original. Não reduza uma promessa forte a um tutorial genérico.
- Evite títulos genéricos como “Como conseguir…”, “Dicas para…”, “Tudo sobre…” quando não houver um diferencial concreto.
- Não use urgência artificial (“agora”, “antes que seja tarde”) sem motivo real.
- Não copie o título original nem faça mera substituição de sinônimos.
- Gere cinco ideias realmente distintas, não cinco variações da mesma ideia. Títulos naturais em português brasileiro, preferencialmente até 70 caracteres.
- Não afirme causalidade com base apenas em visualizações ou multiplicador outlier.

DADOS E SOLICITAÇÃO:
${prompt}

Gere EXATAMENTE 5 ideias. Para cada uma, inclua:
## Ideia 1
**Título sugerido:** [título final — apenas uma linha, sem comentários]
**Título de referência:** [título original exato]
**Promessa preservada:** [o motivo emocional e a recompensa que continuam relevantes]
**Ângulo/diferencial:** [descoberta nova e coerente]
**Gancho inicial:** [abertura concreta para os primeiros segundos]
**Por que pode funcionar:** [hipótese ligada à referência, sem afirmar causalidade]
**Conceito visual da miniatura:** [imagem e contraste que reforçam a descoberta]

Repita até Ideia 5. Antes de responder, faça uma verificação factual de cada título e descarte qualquer ideia incoerente com o tema, com as regras do YouTube ou com a promessa original. Responda somente em português brasileiro, com Markdown simples.
`;
} else if (tipo === "outlier_analysis") {
  finalPrompt = `
Analise o vídeo informado como um estrategista experiente de YouTube, usando exclusivamente os dados fornecidos. Não invente informações sobre a miniatura se ela não estiver descrita e não confunda correlação com causalidade.

Entregue: (1) hipóteses plausíveis para o desempenho; (2) estrutura e gatilhos do título; (3) o que pode ser inferido — e o que não pode — sobre a miniatura; (4) elementos que podem ser adaptados sem copiar; (5) três ideias derivadas e distintas; (6) próximos testes recomendados. Diferencie fatos fornecidos de hipóteses.

Dados do vídeo:
${prompt}

Responda em português do Brasil, com seções curtas e recomendações práticas.
`;
}

// ======================================================
// 🧭 v4.4.31 — COACH DE CRESCIMENTO (plano semanal)
// ======================================================
if (tipo === "growth_coach") {
  finalPrompt = `
Monte o PLANO SEMANAL deste canal do YouTube usando SOMENTE os dados abaixo. Seja específico para este canal: cite títulos, números e metas recebidos. Nada genérico que serviria para qualquer canal.

DADOS DO CANAL E METAS:
${tubexLongPrompt}

Responda exclusivamente com JSON válido neste formato:
{
  "foco": "frase curta com o foco principal da semana",
  "diagnostico": "2 a 3 frases sobre o momento do canal, citando números recebidos",
  "dias": [
    {"dia": "Segunda", "tarefa": "ação concreta", "tipo": "publicar|gravar|roteiro|otimizar|analisar|comunidade|descanso", "detalhe": "como fazer, 1 a 2 frases"}
  ],
  "ideias": [{"titulo": "título de vídeo sugerido", "porque": "ligação com um dado recebido"}],
  "metas": [{"meta": "texto da meta", "acao": "o que fazer nesta semana para avançar"}],
  "alerta": "um risco ou erro a evitar nesta semana, ou string vazia"
}
Regras: 7 itens em "dias" (Segunda a Domingo), respeitando a frequência de publicação informada; 3 itens em "ideias"; um item em "metas" para cada meta recebida (se não houver metas, sugira 2). Não invente métricas. Português do Brasil.
`;
}

// ======================================================
// 🌐 v4.4.31 — TRADUÇÃO DE TÍTULO E DESCRIÇÃO EM LOTE
// ======================================================
if (tipo === "translate_metadata") {
  finalPrompt = `
Traduza o título e a descrição de um vídeo do YouTube para os idiomas pedidos.

${tubexLongPrompt}

Regras:
- Tradução natural e nativa, adaptada ao público de cada idioma (não literal palavra por palavra), mantendo o sentido e a palavra-chave principal.
- Título com no máximo 100 caracteres.
- Descrição com no máximo 5000 caracteres. Preserve quebras de linha, links, @menções, #hashtags, timestamps (00:00) e emojis exatamente onde estão. Não traduza URLs nem nomes de marca.
- Não acrescente nem remova informação.
Responda exclusivamente com JSON válido: {"translations": {"<código do idioma>": {"title": "...", "description": "..."}}}
`;
}

// ======================================================
// 💬 v4.4.105 — RESPOSTA A COMENTÁRIOS (o criador revisa e publica)
// ======================================================
if (tipo === "comment_reply") {
  finalPrompt = `
Escreva 3 sugestões de resposta do DONO DO CANAL para o comentário abaixo, no YouTube.

${prompt}

Regras:
- Responda no MESMO IDIOMA do comentário (português do Brasil se o comentário for em português).
- Siga o TOM PEDIDO: amigavel = caloroso e próximo; profissional = cordial e objetivo; divertido = leve, com humor respeitoso; curta = no máximo 1 frase; agradecer = foco em agradecer; explicar = responde a dúvida com clareza.
- Soe humano, como um criador real. Nada de "Olá, prezado", nada de texto de robô, no máximo 1 emoji por resposta.
- Se o comentário tiver uma pergunta, responda-a com base apenas no que foi dado. Se não houver informação para responder, diga com naturalidade que vai trazer isso num próximo vídeo ou peça mais detalhes. Nunca invente fatos, datas, preços ou links.
- Use o primeiro nome do autor no máximo em 1 das 3 respostas.
- Crítica: agradeça o retorno sem ser defensivo. Pedido de vídeo: valorize a ideia.
- Comentário ofensivo, spam, golpe ou link suspeito: "responder": false e explique em "aviso" (ex.: melhor ocultar/denunciar); ainda assim dê respostas neutras e seguras.
- Cada resposta com no máximo 400 caracteres. As 3 devem ser diferentes entre si.
Responda exclusivamente com JSON válido:
{"tipo_comentario": "duvida|elogio|critica|pedido|relato|spam|ofensivo|outro", "responder": true, "aviso": "", "respostas": [{"tom": "rótulo curto", "texto": "resposta"}]}
`;
}

// ======================================================
// ❌ INVALID TYPE
// ======================================================

if (!finalPrompt) {

  return res.status(400).json({
    success: false,
    error: "invalid_tipo",
    text: ""
  });

}

   // ======================================================
// ⚡ CACHE (PROFISSIONAL)
// ======================================================

// fingerprint dos vídeos
const stableKey = parsedVideos
  .slice(0, 10)
  .map(v => `${(v.title || "").slice(0,30)}_${v.views}`)
  .sort()
  .join("|");

// inicializa cache
global.__tubexCache = global.__tubexCache || new Map();

// keyword normalizada
const normalizedKeyword = String(
  body.keyword || prompt || ""
)
  .toLowerCase()
  .trim()
  .replace(/\s+/g, " ");

// roteiro normalizado
const normalizedScript = [

    title,

    goal,

    duration,

    style

]
.join("|")
.toLowerCase()
.trim();


// chave única do cache

const videoCacheId =

    youtube.videoId ||

    youtube.id ||

    youtube.video ||

    "";

const insightCachePayload = tipo === "tubex_insight"
  ? JSON.stringify(context?.insightData && typeof context.insightData === "object" ? context.insightData : {})
  : "";

// The Insight cache key includes a fingerprint of the actual channel metrics so
// updated data naturally produces a new analysis instead of reusing stale output.
const insightFingerprint = insightCachePayload
  ? insightCachePayload.split("").reduce((hash, char) => ((hash * 31) + char.charCodeAt(0)) >>> 0, 2166136261).toString(36)
  : "";

const editorCachePayload = JSON.stringify({titleFocus, editorContext});
const editorCacheFingerprint = editorCachePayload
  .split("")
  .reduce((hash, char) => ((hash * 31) + char.charCodeAt(0)) >>> 0, 2166136261)
  .toString(36);

const cacheKeyBase =

tipo === "tituloSEO" || tipo === "tituloSEO_panel"
? ["title_editor_v8", userId, normalizedKeyword, titleFocus, editorCacheFingerprint].join("|")

: tipo === "descricao_editor"
? ["description_editor_v1", userId, normalizedKeyword, editorCacheFingerprint].join("|")

: tipo === "title_score"
? ["title_score_v2", userId, normalizedKeyword].join("|")

: tipo === "tubex_insight"

? ["tubex_insight_v2", userId, channelId, insightFingerprint].join("|")

: tipo === "video_analysis"

? [

    "video_analysis_v4",

    String(youtube.videoId || youtube.id || "unknown-video"),

    String(youtube.channelId || "unknown-channel"),

    youtube.title || "",

    youtube.views ?? "na",

    youtube.impressions ?? "na",

    youtube.ctr ?? "na",

    youtube.averageViewPercentage ?? "na",

    youtube.averageViewDuration ?? "na",

    youtube.estimatedMinutesWatched ?? "na",

    JSON.stringify(youtube.analyticsDiagnostics || [])

].join("|")

: tipo === "script_generator"

? [

    "script_v2",

    normalizedScript,

    body?.forceFresh ? String(body?.generationId || Date.now()) : ""

].join("|")

: [

    (tipo === "niche" ? "niche_v8_taxonomy" : tipo === "channel_competitor_radar" ? "radar_v2_" + tubexRadarLanguage(body, context).code : "v7"),

    userId,

    channelId,

    tipo,

    normalizedKeyword,

    stableKey,

    context.subscribers || 0,

    avgViews || 0

].join("|");
// v4.4.81: resposta em outro idioma tem cache próprio (pt-BR mantém a chave antiga).
const cacheKey = tubexUserLang ? cacheKeyBase + "|lang:" + tubexUserLang.code : cacheKeyBase;

// procura cache
const cached = global.__tubexCache.get(cacheKey);

// TTL por tipo
const TTL = {
  growth_coach: 0,
  comment_reply: 0,
  translate_metadata: 0,
  // Reevaluate every title request; never reuse a previous title's score.
  title_score: 0,
  diagnosis: 6,
  strategy: 12,
script_generator:12,
video_analysis:12,
  niche: 24,
  // Ideias e títulos do Workspace sempre são gerados novamente para a pesquisa atual.
  ideas: 0,
  tituloSEO: 0,
  tituloImpactante: 0,
  tituloEmocional: 0,
  tituloSEO_panel: 0,
  descricao_editor: 0,
  tituloImpactante_panel: 0,
  tituloEmocional_panel: 0,

  // SEO Workspace NÃO USA CACHE
  seo_workspace: 0,

  thumbnail_prompt: 24,
  viral_content: 24,
  channel_analysis: 12,
  channel_competitor_radar: 12,
  // Reuse identical Insight analyses for 15 minutes to prevent repeated
  // Studio opens/retries from consuming another OpenAI request.
  tubex_insight: 0.25
};

const ttlHours = TTL[tipo] ?? 6;

const ttl =
  ttlHours === 0
    ? 0
    : ttlHours * 60 * 60 * 1000;

// ======================================================
// CACHE HIT
// ======================================================

if (
  ttl > 0 &&
  cached &&
  (Date.now() - cached.timestamp) < ttl
) {

  if (tipo === "tubex_insight") {
    return res.status(200).json({ success: true, ...(cached.text || {}) });
  }

  if (tipo === "niche") {

    return res.status(200).json({
      success: true,
      niche: cached.text?.niche || "Conteúdo Geral",
      confidence: Number(cached.text?.confidence || 0),
      reason: cached.text?.reason || ""
    });

  }

if (tipo === "script_generator") {

    return res.status(200).json({

        success:true,

        ...(cached.text || {})

    });

}

  if (tipo === "viral_content") {

    return res.status(200).json({
      success: true,
      ...(cached.text || {})
    });

  }

 if (tipo === "channel_analysis") {

    return res.status(200).json({

        success:true,

        ...(cached.text || {})

    });

}

if (tipo === "video_analysis") {

    return res.status(200).json({

        success:true,

        ...(cached.text || {})

    });

}

return res.status(200).json({

    success:true,

    tipo,

    text:cached.text || ""

});
}



// ======================================================
// 🎛 TEMPERATURE (FORA DO CACHE)
// ======================================================
let temp = 0.5;
if (tipo === "seo_workspace")
    temp = 0.45;
if (tipo === "ideas") temp = 0.8;
if (tipo === "descricao") temp = 0.5;
if (tipo === "descricao_editor") temp = 0.62;
if (tipo === "strategy") temp = 0.55;
if (tipo === "niche") temp = 0.3;
if (tipo==="thumbnail_prompt") temp=0.9;
if (tipo==="viral_content")
 temp=0.95;
if (tipo==="channel_analysis")
 temp=0.6;
if (tipo==="channel_competitor_radar")
 temp=0.45;
if (tipo==="video_analysis")
 temp=0.25;


 // ======================================================
// 🔥 RATE LIMIT — APENAS REQUISIÇÕES QUE VÃO GERAR IA
// Cache hits retornam antes deste ponto e não consomem a janela.
// ======================================================
global.__rateLimit = global.__rateLimit || {};
const rateNow = Date.now();
if (!global.__rateLimit[userKey]) global.__rateLimit[userKey] = [];
global.__rateLimit[userKey] = global.__rateLimit[userKey].filter(t => rateNow - t < 60000);
if (global.__rateLimit[userKey].length >= 15) {
  return res.status(429).json({ success: false, error: "rate_limit", text: "" });
}
global.__rateLimit[userKey].push(rateNow);

// [auth 2026-12-04] Cota diária no servidor (só com login verificado). Cache não chega aqui.
const aiQuota = await consumeQuota(auth, "ai");
if (!aiQuota.allowed) {
  return res.status(429).json({ success: false, error: "daily_limit", limit: aiQuota.limit, plan: auth?.plan || "free", text: "" });
}

// ======================================================
// 🤖 OPENAI
// ======================================================

// Prompt do sistema conforme o tipo
let systemPrompt =
`Você é um especialista em crescimento de canais do YouTube.

Forneça respostas profissionais, objetivas e práticas.

Nunca invente dados.
Sempre utilize as informações fornecidas pelo usuário.
`;

if (tipo === "viral_content") {

  systemPrompt = `
Você é o maior especialista do mundo em viralização para YouTube.

Sempre responda exclusivamente JSON válido.

Nunca utilize markdown.

Nunca escreva texto fora do JSON.
`;

}

if (tipo === "script_generator") {

systemPrompt = `
Você é um roteirista profissional especializado em vídeos do YouTube e SEO para YouTube.

Sempre responda exclusivamente JSON válido.

Nunca utilize markdown.

Nunca escreva texto fora do JSON.

O roteiro deve ser fiel ao título recebido. O assunto do título não pode ser substituído por outro assunto.

O hook deve repetir naturalmente a palavra-chave principal e termos importantes do título nos primeiros segundos.

Todo roteiro deve utilizar técnicas modernas de retenção, storytelling e SEO sem fugir do tema central.
`;

}

if (tipo === "niche") {

  systemPrompt = `
Você é um especialista em classificação semântica de canais do YouTube.

Sua única função é identificar o nicho dominante de um canal.

Sempre responda exclusivamente JSON válido.

Nunca utilize markdown.

Nunca utilize blocos de código.

Nunca escreva texto fora do JSON.
`;

}

if (tipo === "seo_workspace") {

  systemPrompt = `
Você é um especialista mundial em SEO para YouTube.

Sua única função é analisar profundamente palavras-chave.

Sempre responda exclusivamente JSON válido.

Nunca utilize markdown.

Nunca utilize blocos de código.

Nunca escreva texto fora do JSON.
`;

}

if (tipo === "channel_competitor_radar") {

  systemPrompt = `
Você é um estrategista sênior de crescimento no YouTube e analista competitivo.
Sua função é comparar um canal com concorrentes que realmente atuam no mesmo micro-nicho.
Use SOMENTE os dados recebidos. Não invente métricas, vídeos ou fatos.
Não confunda tamanho do canal com qualidade. Priorize relevância temática, padrões de conteúdo, abordagem, diferenciação e sinais públicos de performance.
Escreva todos os valores do JSON em ${tubexRadarLanguage(body, context).name}, nunca em inglês (a não ser que o idioma pedido seja inglês).
Sempre responda exclusivamente JSON válido.
Nunca use markdown fora do JSON.
`;

}

if (tipo === "tubex_insight") {
  systemPrompt = `Você é um analista profissional de YouTube Analytics. Responda exclusivamente JSON válido. Nunca invente métricas nem confunda correlação com causalidade. Quando não houver dados suficientes, declare a limitação.`;
}

if (tipo === "outliers_ideas") {
  systemPrompt = `Você é um diretor editorial especialista em títulos de YouTube, psicologia do clique e coerência factual. Preserve o peso emocional, a curiosidade e a promessa do título de referência, mas gere descobertas novas. Valide a lógica de cada título. Nunca misture métricas ou regras incompatíveis: Shorts não contam para as 4.000 horas públicas de exibição do caminho de monetização por horas. Não invente fatos nem prometa resultados não sustentados. Evite fórmulas genéricas. Responda em português brasileiro com Markdown simples.`;
}

if (tipo === "growth_coach") {
  systemPrompt = `Você é um coach de crescimento de canais do YouTube. Use somente os dados recebidos, nunca invente métricas, e transforme as metas do criador em tarefas diárias realistas. Responda exclusivamente JSON válido.`;
}

if (tipo === "comment_reply") {
  systemPrompt = `Você é o dono de um canal do YouTube respondendo comentários do seu público. Escreve de forma humana, breve e respeitosa, no idioma do comentário. Nunca inventa fatos. Responde exclusivamente JSON válido, sem markdown.`;
}

if (tipo === "translate_metadata") {
  systemPrompt = `Você é um tradutor profissional e especialista em SEO internacional para YouTube. Responda exclusivamente JSON válido, sem markdown.`;
}

if (tipo === "outlier_analysis") {
  systemPrompt = `Você é um analista de desempenho de vídeos do YouTube. Use somente os dados recebidos, não invente métricas nem alegue conhecer elementos visuais que não foram fornecidos. Diferencie observações de hipóteses e responda em português do Brasil com recomendações práticas.`;
}

if (tipo === "video_analysis") {

systemPrompt = `

Você é um especialista em crescimento no YouTube.

Sua função é analisar um vídeo específico.

Sempre responda exclusivamente JSON válido.

Nunca utilize markdown.

Nunca escreva texto fora do JSON.

`;

}




// Cascata ligada: reforço de qualidade para títulos e descrições do editor.
if (tubexCascadeOn && /^titulo/i.test(tipo)) finalPrompt += tubexQualityAddendum("title");
if (tubexCascadeOn && (tipo === "descricao_editor" || tipo === "descricao")) finalPrompt += tubexQualityAddendum("description");

if (!tubexCascadeOn) {
console.log("================================");
console.log("TIPO:", tipo);
console.log("PROMPT:");
console.log(finalPrompt);
console.log("================================");
}


// ==========================================
// MODEL
// ==========================================

const model =

    tipo === "video_analysis"
        ? TUBEX_OPENAI_HEAVY_MODEL

    : tipo === "strategy"
        ? TUBEX_OPENAI_HEAVY_MODEL

    : tipo === "diagnosis"
        ? TUBEX_OPENAI_HEAVY_MODEL

    : tipo === "script_generator"
        ? TUBEX_OPENAI_HEAVY_MODEL

	: tipo === "title_score"
	? "gpt-4o-mini"

    : tipo === "channel_analysis"
        ? "gpt-4.1-mini"

    : tipo === "channel_competitor_radar"
        ? "gpt-4.1-mini"

    : tipo === "tubex_insight"
        ? "gpt-4.1-mini"

    : "gpt-4o-mini";

// ==========================================
// TEMPERATURE
// ==========================================

const temperature =

    tipo === "video_analysis"

        ? 0.4

    : tipo === "strategy"

        ? 0.4

: tipo === "title_score"
? 0.2

    : tipo === "diagnosis"

        ? 0.4

: tipo === "script_generator"

? 0.7

    : tipo === "channel_analysis"

        ? 0.4

    : tipo === "channel_competitor_radar"

        ? 0.35

    : temp;


// ==========================================
// MAX TOKENS
// ==========================================

const maxTokens =

    tipo === "video_analysis"

        ? 4200

    : tipo === "strategy"

        ? 3200

    : tipo === "diagnosis"

        ? 3000


: tipo === "title_score"
? 600

    : tipo === "channel_analysis"

        ? 3000

    : tipo === "channel_competitor_radar"

        ? 3200

    : tipo === "seo_workspace"

        ? 3200

    : tipo === "viral_content"

        ? 2400

    : tipo === "descricao"

        ? 1500

    : tipo === "ideas"

        ? 1200
: tipo === "script_generator"

? 8000

    : tipo === "comment_reply"

        ? 900

    : tipo === "growth_coach"

        ? 2600

    : tipo === "translate_metadata"

        ? 9000

    : tipo === "niche"

        ? 800

    : 1200;


// ==========================================
// JSON RESPONSE
// ==========================================

const useJson =

tipo === "seo_workspace" ||

tipo === "channel_competitor_radar" ||

tipo === "tubex_insight" ||

tipo === "niche" ||

tipo === "viral_content" ||

tipo === "channel_analysis" ||

tipo === "script_generator" ||

tipo === "video_analysis" ||

tipo === "title_score" ||

tipo === "comment_reply" ||

tipo === "growth_coach" ||

tipo === "translate_metadata";


// ==========================================
// Groq-first provider with OpenAI fallback. No shared helper import is required.
const consultantMessage = `Você é um consultor sênior especialista em crescimento de canais no YouTube.

Nunca responda superficialmente. Explique o problema, o motivo, ações concretas, um exemplo prático e o impacto esperado. Escreva como consultoria premium.`;
// Títulos e descrições do editor pedem só o texto final: a mensagem de "consultoria"
// fazia o modelo de raciocínio (gpt-oss) gastar tokens pensando em explicações.
const isEditorTextTask = /^titulo/i.test(tipo) || tipo === "descricao" || tipo === "descricao_editor";
const requestMessages = tubexApplyUserLanguage([
  { role: "system", content: systemPrompt },
  ...((tipo === "growth_coach" || tipo === "translate_metadata" || tipo === "comment_reply" || isEditorTextTask) ? [] : [{ role: "system", content: consultantMessage }]),
  { role: "user", content: finalPrompt }
], tubexUserLang);
const groqKey = String(process.env.GROQ_API_KEY || "").trim();
const openAiKey = String(process.env.OPENAI_API_KEY || "").trim();
const configuredTpm = Number(process.env.GROQ_TPM_LIMIT) || 6800;
const groqModels = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
let data = null;
let providerFailure = null;

if (tubexCascadeOn) {
  // Dados de canal/métricas nunca vão para provedores grátis que treinam com dados.
  const tubexPublicTipos = new Set([
    "tituloSEO", "tituloImpactante", "tituloEmocional",
    "tituloSEO_panel", "tituloImpactante_panel", "tituloEmocional_panel",
    "descricao", "descricao_editor", "title_score", "ideas", "seo_workspace",
    "viral_content", "script_generator", "thumbnail_prompt", "advanced_tags", "outliers_ideas"
  ]);
  // Títulos: 2 etapas (gerar 12 → editor-chefe reescreve). Se falhar, cai na chamada única.
  const tubexTitleRecommendation = ["recommendation","recomendation","recomendacao","recomendação","suggested","browse"].includes(titleFocus);
  const titlePipelineResult = /^titulo/i.test(tipo)
    ? await tubexTitlePipeline({
        title: prompt, description: editorContext.description, tags: editorContext.tags,
        recommendationMode: tubexTitleRecommendation, count: tipo.endsWith("_panel") ? 1 : 4,
        niche: tubexTitleNicheBlock(editorContext),
        openAiModel: model, lang: tubexUserLang
      })
    : null;
  const cascadeResult = titlePipelineResult?.allFailed ? null : titlePipelineResult || await tubexAiCascade({
    messages: requestMessages,
    temperature,
    maxTokens,
    useJson,
    sensitive: !tubexPublicTipos.has(tipo),
    // Títulos/descrições pensam mais (medium): com "low" saíam genéricos.
    reasoningEffort: (tipo === "title_score" || tipo === "niche" || tipo === "comment_reply") ? "low" : "medium",
    extraTokens: isEditorTextTask ? 2500 : 2000,
    openAiModel: model,
    openAiMaxTokens: maxTokens,
    tag: tipo
  });
  if (cascadeResult) data = cascadeResult.data;
  else providerFailure = { provider: "cascade" };
} else {
if (groqKey) {
  for (const groqModel of groqModels) {
    try {
      const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${groqKey}` },
        body: JSON.stringify({
          model: groqModel,
          ...(useJson ? { response_format: { type: "json_object" } } : {}),
          messages: requestMessages,
          temperature,
          // gpt-oss é modelo de raciocínio: o limite de tokens inclui o raciocínio.
          // Com 1200 fixos o raciocínio consumia tudo e a resposta vinha vazia
          // ("Não foi possível gerar os títulos"). Damos folga e pedimos raciocínio curto.
          max_completion_tokens: tubexGroqFitTokens(requestMessages, (Number(maxTokens) || 1200) + (isEditorTextTask ? 1000 : 1500), Number(maxTokens) || 1200),
          reasoning_effort: (isEditorTextTask || tipo === "title_score" || tipo === "niche" || tipo === "comment_reply") ? "low" : "medium",
          include_reasoning: false
        })
      });
      if (groqResponse.ok) {
        const groqData = await groqResponse.json();
        const groqText = String(groqData?.choices?.[0]?.message?.content || "").trim();
        if (groqText) {
          data = groqData;
          console.info("TubeX AI provider: Groq", groqModel);
          break;
        }
        // Resposta 200 sem texto (ex.: finish_reason "length"): não devolve vazio ao
        // usuário, tenta o fallback (OpenAI) ou o próximo modelo Groq.
        providerFailure = { provider: "groq", status: 200, detail: "empty_content:" + String(groqData?.choices?.[0]?.finish_reason || "") };
        console.warn("Groq returned empty content; trying fallback", groqModel, groqData?.choices?.[0]?.finish_reason);
        if (openAiKey) break;
        continue;
      }
      const detail = (await groqResponse.text()).slice(0, 300);
      providerFailure = { provider: "groq", status: groqResponse.status, detail };
      console.warn("Groq request failed; trying fallback", groqResponse.status, groqModel);
      // Try the other Groq model on transient/rate-limit errors before using paid OpenAI.
      if (![400, 404, 429, 500, 502, 503, 504].includes(groqResponse.status)) break;
    } catch (error) {
      providerFailure = { provider: "groq", detail: String(error?.message || error).slice(0, 200) };
      console.warn("Groq network failure; trying fallback");
      break;
    }
  }
}

if (!data && openAiKey) {
  try {
    const openAiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openAiKey}` },
      body: JSON.stringify({ model, ...(useJson ? { response_format: { type: "json_object" } } : {}), messages: requestMessages, temperature, max_tokens: maxTokens })
    });
    if (openAiResponse.ok) {
      data = await openAiResponse.json();
      console.info("TubeX AI provider: OpenAI fallback");
    } else {
      providerFailure = { provider: "openai", status: openAiResponse.status, detail: (await openAiResponse.text()).slice(0, 300) };
    }
  } catch (error) {
    providerFailure = { provider: "openai", detail: String(error?.message || error).slice(0, 200) };
  }
}
} // fim do caminho antigo (cascata desligada)

if (!data) {
  console.error("TubeX AI providers unavailable", providerFailure?.provider, providerFailure?.status);
  return res.status(503).json({ success: false, error: "ai_temporarily_unavailable", text: "" });
}
const text = data?.choices?.[0]?.message?.content?.trim();


if (!tubexCascadeOn) {
console.log("================================");
console.log("NICHE RAW");
console.log(text);
console.log("================================");
}


if (tipo === "seo_workspace") {

  try {

    let clean = String(text).trim();

    clean = clean.replace(/^```json/i, "");
    clean = clean.replace(/^```/i, "");
    clean = clean.replace(/```$/i, "");
    clean = clean.replace(/\r/g, "").replace(/\t/g, "").trim();

    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");

    if (start !== -1 && end !== -1) {
      clean = clean.slice(start, end + 1);
    }

const parsed = JSON.parse(clean);

if (tipo !== "seo_workspace") {
  if (
      String(parsed.niche || "").trim().toLowerCase() === "conteúdo geral" &&
      Number(parsed.confidence || 0) <= 0
    ) {
      return res.status(200).json({
        success: false,
        error: "niche_generic_result",
        niche: "",
        confidence: 0,
        reason: "A IA não identificou um nicho com confiança suficiente"
      });
    }


  global.__tubexCache.set(cacheKey, {
    text: parsed,
    timestamp: Date.now()
  });
}

return res.status(200).json({
  success: true,
  ...parsed
});

  } catch (err) {

    console.error("💥 SEO WORKSPACE JSON:", err);
    if (!tubexCascadeOn) console.error(text);

    return res.status(500).json({
      success: false,
      error: "invalid_json"
    });

  }

}


if (tipo === "viral_content") {

  try {

    const parsed = JSON.parse(text);

    global.__tubexCache.set(cacheKey,{
      text: parsed,
      timestamp: Date.now()
    });

    return res.status(200).json({
      success:true,
      ...parsed
    });

  } catch(err){

    console.error(err);

    return res.status(500).json({
      success:false,
      error:"invalid_json"
    });

  }

}
if (!tubexCascadeOn) {
console.log("================================");
console.log("🤖 OPENAI RESPONSE");
console.log(text);
console.log("================================");
}

if (!text) {
  return res.status(500).json({
    success:false,
    error:"empty_response",
    text:""
  });
}


if (tipo === "channel_analysis") {

  try {

    const parsed = JSON.parse(text);

    parsed.subscribers =
      Number(
        context.subscribers || 0
      );

    parsed.views30Days =
      Number(
        context.views30 || 0
      );

    global.__tubexCache.set(cacheKey,{
      text: parsed,
      timestamp: Date.now()
    });

    return res.status(200).json({
      success:true,
      ...parsed
    });

  } catch(err){
    console.error(err);

    return res.status(500).json({
      success:false,
      error:"invalid_json"
    });

  }

}

if (tipo === "video_analysis") {

    try {

        const parsed = JSON.parse(text);
        const metric = value => value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
        const impressions = metric(youtube.impressions);
        const ctr = metric(youtube.ctr);
        const rawRetention = metric(youtube.averageViewPercentage);
        const retention = rawRetention != null && rawRetention >= 0 ? rawRetention : null;
        const rawAverageDuration = metric(youtube.averageViewDuration);
        const averageDuration = rawAverageDuration != null && rawAverageDuration > 0 ? rawAverageDuration : null;
        const minutesWatched = metric(youtube.estimatedMinutesWatched);
        const views = metric(youtube.views);
        const available = [];
        if (views != null) available.push(`${views.toLocaleString("pt-BR")} visualizações públicas acumuladas`);
        if (impressions != null) available.push(`${impressions.toLocaleString("pt-BR")} impressões`);
        if (ctr != null) available.push(`CTR ${ctr.toLocaleString("pt-BR", {maximumFractionDigits: 2})}%`);
        if (retention != null) available.push(`retenção média ${retention.toLocaleString("pt-BR", {maximumFractionDigits: 1})}%`);
        if (averageDuration != null) available.push(`duração média ${Math.round(averageDuration)} s`);
        if (minutesWatched != null) available.push(`${minutesWatched.toLocaleString("pt-BR", {maximumFractionDigits: 1})} minutos assistidos`);
        const metricsSufficient = impressions != null && impressions > 0 && ctr != null &&
          (retention != null || averageDuration != null);

        const analyticsDiagnostics = Array.isArray(youtube.analyticsDiagnostics) ? youtube.analyticsDiagnostics : [];
        const analyticsErrors = analyticsDiagnostics.filter(item => item?.code === "analytics_report_error");
        const emptyReports = analyticsDiagnostics.filter(item => item?.code === "analytics_empty_report");
        const processingWindow = analyticsDiagnostics.find(item => item?.code === "analytics_processing_window_not_reached");
        const reachUnavailable = analyticsDiagnostics.some(item => item?.code === "thumbnail_reach_requires_reporting_api");
        const analyticsFailureMessages = [];
        if (analyticsErrors.length) {
          const statuses = [...new Set(analyticsErrors.map(item => Number(item.httpStatus)).filter(Boolean))];
          if (statuses.includes(401) || statuses.includes(403)) analyticsFailureMessages.push("O Google negou acesso às métricas privadas. Reconecte a conta com acesso ao canal.");
          else analyticsFailureMessages.push("O Google Analytics não concluiu uma ou mais consultas privadas.");
        }
        if (analyticsDiagnostics.some(item => item?.code === "analytics_token_missing")) analyticsFailureMessages.push("A extensão não enviou autorização do YouTube Analytics.");
        if (processingWindow) analyticsFailureMessages.push(`O Analytics ainda está processando este vídeo; os dados estão disponíveis até ${processingWindow.availableThrough || "a data indicada pelo YouTube"}.`);
        else if (emptyReports.length) analyticsFailureMessages.push("O YouTube aceitou a consulta, mas ainda não retornou dados consolidados para este vídeo.");
        if (reachUnavailable) analyticsFailureMessages.push("CTR e impressões de miniatura não são fornecidos por esta consulta direta; precisam do relatório de alcance do YouTube.");
        const analyticsFailureText = analyticsFailureMessages.join(" ") || "Consulta privada concluída.";
        parsed.diagnostic = available.length
          ? `Métricas confirmadas deste vídeo: ${available.join("; ")}.` + (analyticsDiagnostics.length ? ` Status Analytics: ${analyticsFailureText}` : "")
          : `O YouTube Analytics não retornou métricas privadas para este vídeo. ${analyticsFailureText}`;
        parsed.bottleneck = metricsSufficient
          ? "Nenhum gargalo pode ser confirmado sem comparar estas métricas com uma referência válida do canal ou uma meta definida."
          : retention != null || averageDuration != null
            ? "Há dados de retenção para este vídeo, mas faltam impressões/CTR para confirmar um gargalo de atração."
            : "Dados insuficientes: o YouTube ainda não retornou retenção nem impressões/CTR para este vídeo.";
        const authFailure = analyticsErrors.some(item => item.httpStatus === 401 || item.httpStatus === 403) || analyticsDiagnostics.some(item => item?.code === "analytics_token_missing");
        parsed.nextAction = metricsSufficient
          ? "Compare CTR e retenção deste vídeo com vídeos do mesmo canal e duração semelhante antes de alterar título ou miniatura."
          : authFailure
            ? "Reconecte o Google com acesso ao YouTube Analytics e confirme que o canal selecionado é o proprietário deste vídeo."
            : processingWindow
              ? `Aguarde o processamento do Analytics até ${processingWindow.availableThrough || "a data indicada pelo YouTube"} e execute a análise novamente.`
              : emptyReports.length
                ? "Confirme que o canal selecionado é o proprietário deste vídeo e tente novamente após o processamento do Analytics."
                : reachUnavailable
                  ? "Não é possível diagnosticar CTR sem dados de impressões. Use o valor do YouTube Studio ou um relatório de alcance do YouTube; não altere título/miniatura por estimativa."
                  : "Não altere título ou miniatura usando métricas que ainda não foram retornadas pelo YouTube.";
        parsed.opportunity = "Nenhuma oportunidade específica foi confirmada; é necessário comparar os dados do vídeo com uma referência válida do canal.";
        parsed.prediction = "Não estimada: não há comparação validada que sustente uma previsão.";
        parsed.expectedImpact = { text: "Não estimado: o impacto de uma alteração exige teste e comparação com dados deste canal." };
        parsed.priority = metricsSufficient ? "Comparar com a referência do canal" : "Aguardar métricas completas do Analytics";
        parsed.comparison = available.length ? `Dados observados: ${available.join("; ")}.` : "Sem métricas retornadas para comparação.";
        parsed.actionPlan = [parsed.nextAction];
        parsed.optimizationScore = { score: null, reason: "Não calculado: o TubeX não possui uma referência validada para pontuar estes dados." };
        parsed.viralChance = { score: null, reason: "Não estimada: sem base comparativa validada." };

        global.__tubexCache.set(cacheKey, {
          text: parsed,
          timestamp: Date.now()
        });

        return res.status(200).json({
          success: true,
          ...parsed
        });

    }

    catch(err){

        console.error(err);

        return res.status(500).json({

            success:false,

            error:"invalid_json"

        });

    }

}

if (tipo === "script_generator") {

    try {
if (!tubexCascadeOn) console.log(text);
        let cleanScript = String(text || "").trim();

        if (!cleanScript) {
            throw new Error("empty_script_response");
        }

        cleanScript = cleanScript
            .replace(/^```json\s*/i, "")
            .replace(/^```\s*/i, "")
            .replace(/\s*```$/i, "")
            .trim();

        const parsed = JSON.parse(cleanScript);

        global.__tubexCache.set(cacheKey,{
            text: parsed,
            timestamp: Date.now()
        });

        // ===========================================
        // monta o roteiro em texto
        // ===========================================

        let roteiro = "";

        if (parsed.hook) {

            roteiro += "🎣 HOOK\n\n";

            roteiro += typeof parsed.hook === "string"
                ? parsed.hook
                : (parsed.hook.text || "");

            roteiro += "\n\n";

        }

        if (parsed.why) {

            roteiro += "❓ POR QUE ASSISTIR\n\n";
            roteiro += parsed.why + "\n\n";

        }

        if (parsed.intro) {

            roteiro += "📖 INTRODUÇÃO\n\n";
            roteiro += parsed.intro + "\n\n";

        }

        if (Array.isArray(parsed.sections)) {

            parsed.sections.forEach((sec,i)=>{

                roteiro += `## BLOCO ${i+1}\n\n`;

                if(sec.title)
                    roteiro += sec.title + "\n\n";

                if(sec.content)
                    roteiro += sec.content + "\n\n";

            });

        }

        if(parsed.outro || parsed.ending){

            roteiro += "🎬 FINAL\n\n";
            roteiro += parsed.outro || parsed.ending || "";

        }

        return res.status(200).json({

            success:true,

            text:roteiro,

            data:parsed

        });

    }

    catch(err){

        console.error(err);

        return res.status(500).json({

            success:false,

            error:"invalid_json"

        });

    }

}

if (tipo === "advanced_tags") {

    try{

        const parsed = JSON.parse(text);

        global.__tubexCache.set(cacheKey,{
            text:parsed,
            timestamp:Date.now()
        });

        return res.status(200).json({

            success:true,

            tags:parsed.tags || []

        });

    }catch(err){

        console.error(err);

        return res.status(500).json({

            success:false,

            error:"invalid_json"

        });

    }

}



if (tipo === "title_score") {

    try {
        let clean = String(text || "").trim()
            .replace(/^```(?:json)?\\s*/i, "")
            .replace(/\\s*```$/i, "")
            .trim();

        const start = clean.indexOf("{");
        const end = clean.lastIndexOf("}");
        if (start >= 0 && end > start) {
            clean = clean.slice(start, end + 1);
        }

        const parsed = JSON.parse(clean);
        const numeric = value => {
            const n = Number(value);
            return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
        };

        const seo = numeric(parsed.seo);
        const ctr = numeric(parsed.ctr);
        const trend = numeric(parsed.trend);
        let overall = numeric(parsed.overall ?? parsed.score ?? parsed.nota);

        if (overall === null) {
            throw new Error("title_score_missing_overall");
        }

        const result = {
            overall,
            seo,
            ctr,
            trend,
            keyword: String(parsed.keyword || "").slice(0, 120),
            strengths: Array.isArray(parsed.strengths) ? parsed.strengths.slice(0, 5) : [],
            weaknesses: Array.isArray(parsed.weaknesses) ? parsed.weaknesses.slice(0, 5) : [],
            suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions.slice(0, 5) : [],
            reason: String(parsed.reason || "").slice(0, 500)
        };

        global.__tubexCache.set(cacheKey, {
            text: result,
            timestamp: Date.now()
        });

        return res.status(200).json({
            success: true,
            ...result
        });

    } catch (err) {
        console.error("[TubeX] TITLE SCORE JSON ERROR:", err, tubexCascadeOn ? "" : text);

        return res.status(502).json({
            success: false,
            error: "title_score_invalid_response",
            text: ""
        });
    }

}

// ======================================================
// 🔎 TUBEX INSIGHT JSON PARSER
// ======================================================
if (tipo === "tubex_insight") {
  try {
    let clean = String(text || "").trim()
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start >= 0 && end > start) clean = clean.slice(start, end + 1);
    const parsed = JSON.parse(clean);
    const asText = v => String(v ?? "").trim();
    const arr = (key, max = 6) => Array.isArray(parsed[key]) ? parsed[key].slice(0, max).map(item => {
      if (typeof item === "string") return item.trim();
      if (!item || typeof item !== "object") return "";
      const out = {};
      ["priority", "action", "reason", "metric", "confidence", "text", "title", "evidence", "name", "pattern", "why"].forEach(k => {
        if (item[k] !== undefined && item[k] !== null) out[k] = String(item[k]).trim();
      });
      return out;
    }).filter(x => typeof x === "string" ? x : Object.keys(x).length) : [];
    const result = {
      diagnosis: asText(parsed.diagnosis),
      mainBottleneck: asText(parsed.mainBottleneck),
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || 0)),
      strengths: arr("strengths", 6),
      evidence: arr("evidence", 6),
      winners: arr("winners", 5),
      underperformers: arr("underperformers", 5),
      contentPatterns: arr("contentPatterns", 6),
      // Accept older/model variants as well as the canonical "actions" field.
      actions: arr("actions", 3).length ? arr("actions", 3)
        : (arr("recommendations", 3).length ? arr("recommendations", 3) : arr("actionPlan", 3)),
      experiments: arr("experiments", 5),
      limitations: asText(parsed.limitations)
    };

    // Fail-safe: do not leave the Studio panel empty just because the model
    // returned a valid JSON object with missing/empty recommendation fields.
    // These are cautious next steps, not claims about private metrics.
    if (!result.actions.length) {
      const winner = result.winners[0];
      const underperformer = result.underperformers[0];
      const winnerTitle = winner && typeof winner === "object" ? asText(winner.title) : "";
      const winnerMetric = winner && typeof winner === "object" ? asText(winner.metric) : "";
      const underTitle = underperformer && typeof underperformer === "object" ? asText(underperformer.title) : "";
      const underMetric = underperformer && typeof underperformer === "object" ? asText(underperformer.metric) : "";

      result.actions = [
        {
          priority: "1 — Alta",
          action: "Conecte o YouTube Analytics e repita a análise para incluir impressões, CTR e retenção.",
          reason: "O painel informa que as métricas privadas não estão disponíveis; sem elas, não é possível isolar com segurança um gargalo de embalagem ou retenção.",
          metric: "Disponibilidade de impressões, CTR e duração média/retensão",
          confidence: "Alta"
        },
        {
          priority: "2 — Média",
          action: winnerTitle
            ? `Use "${winnerTitle}" como hipótese de pauta e compare com vídeos de idade semelhante antes de replicar o formato.`
            : "Compare vídeos publicados em períodos semelhantes, normalizando visualizações pela idade de cada vídeo.",
          reason: winnerTitle
            ? `O modelo identificou esse vídeo entre os destaques${winnerMetric ? ` (${winnerMetric})` : ""}; isso justifica testar a hipótese, não assumir causalidade.`
            : "As visualizações acumuladas não são diretamente comparáveis quando os vídeos têm idades diferentes.",
          metric: "Visualizações por dia e desempenho relativo em coortes de idade semelhante",
          confidence: "Média"
        },
        {
          priority: "3 — Média",
          action: underTitle
            ? `Revise título e promessa de "${underTitle}" e teste uma única alteração por vez.`
            : "Escolha um vídeo abaixo da mediana do canal e teste uma única alteração de título por vez.",
          reason: underTitle
            ? `Esse vídeo foi listado entre os abaixo do padrão${underMetric ? ` (${underMetric})` : ""}; sem CTR e impressões, o motivo da diferença ainda não pode ser atribuído ao título ou à thumbnail.`
            : "Uma comparação controlada permite aprender sem atribuir a diferença a uma causa não medida.",
          metric: "CTR e impressões após a alteração; se indisponíveis, acompanhe visualizações por dia como sinal secundário",
          confidence: "Baixa"
        }
      ];
      if (!result.mainBottleneck) {
        result.mainBottleneck = "Não é possível isolar um gargalo específico sem CTR, impressões e retenção do YouTube Analytics.";
      }
      if (!result.diagnosis) {
        result.diagnosis = "A análise pública permite comparar visualizações e idade dos vídeos, mas não determina sozinha se o principal gargalo é título, thumbnail ou retenção.";
      }
      if (!result.limitations) {
        result.limitations = "As recomendações acima são hipóteses de teste. CTR, impressões e retenção privados não foram disponibilizados nesta consulta.";
      }
    }

    if (!result.diagnosis && !result.mainBottleneck) throw new Error("empty_insight_json");
    global.__tubexCache.set(cacheKey, { text: result, timestamp: Date.now() });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("💥 TUBEX INSIGHT JSON:", err);
    return res.status(200).json({ success: false, error: "tubex_insight_parse_failed" });
  }
}

// ======================================================
// 🧠 CHANNEL COMPETITOR RADAR JSON PARSER
// ======================================================

if (tipo === "channel_competitor_radar") {
  try {
    let clean = String(text || "").trim()
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start >= 0 && end > start) clean = clean.slice(start, end + 1);

    const parsed = JSON.parse(clean);
    const arr = k => Array.isArray(parsed[k]) ? parsed[k].map(x => String(typeof x === "string" ? x : (x?.text || x?.title || "")).trim()).filter(Boolean).slice(0, 10) : [];
    const objArr = (k, fields) => Array.isArray(parsed[k]) ? parsed[k]
      .filter(x => x && typeof x === "object")
      .map(x => Object.fromEntries(fields.map(f => [f, String(x[f] || "").trim().slice(0, 400)])))
      .filter(x => fields.some(f => x[f]))
      .slice(0, 10) : [];
    let result = {
      verdict: String(parsed.verdict || "").trim(),
      quickWins: arr("quickWins"),
      videoIdeas: objArr("videoIdeas", ["title", "angle", "why"]),
      competitorInsights: objArr("competitorInsights", ["name", "whyItWorks", "lesson", "threat"]),
      standoutName: String(parsed.standoutName || "").trim(),
      standoutReason: String(parsed.standoutReason || "").trim(),
      contentApproach: String(parsed.contentApproach || "").trim(),
      dominantTopics: arr("dominantTopics"),
      competitorPatterns: arr("competitorPatterns"),
      ownPositioning: String(parsed.ownPositioning || "").trim(),
      strengths: arr("strengths"),
      gaps: arr("gaps"),
      opportunities: arr("opportunities"),
      actionPlan: arr("actionPlan"),
      titleAngles: arr("titleAngles"),
      seriesIdeas: arr("seriesIdeas"),
      aiPrompts: arr("aiPrompts")
    };

    if (!result.standoutName) result.standoutName = "—";

    // v4.4.62: trava de idioma. Se a IA respondeu em inglês, traduz uma vez para o idioma
    // pedido. Se a tradução falhar, não grava no cache e devolve erro para a extensão repetir.
    const radarLang = tubexRadarLanguage(body, context);
    if (radarLang.code !== "en" && tubexRadarLooksEnglish(result)) {
      console.warn("TubeX Radar: resposta em inglês, traduzindo para", radarLang.code);
      const translated = await tubexRadarTranslate(result, radarLang);
      if (translated && !tubexRadarLooksEnglish(translated)) {
        result = { ...result, ...translated };
      } else {
        return res.status(200).json({ success:false, error:"competitor_radar_wrong_language" });
      }
    }
    result.language = radarLang.code;
    global.__tubexCache.set(cacheKey, { text: result, timestamp: Date.now() });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("💥 RADAR JSON:", err);
    return res.status(200).json({ success:false, error:"competitor_radar_parse_failed" });
  }
}

// ======================================================
// 🧠 NICHE JSON PARSER
// ======================================================

if (tipo === "niche") {

  try {

    let clean = String(text).trim();

// remove markdown
clean = clean.replace(/^```json/i, "");
clean = clean.replace(/^```/i, "");
clean = clean.replace(/```$/i, "");
clean = clean
  .replace(/\r/g, "")
  .replace(/\t/g, "")
  .trim();
// extrai apenas o JSON
const start = clean.indexOf("{");
const end = clean.lastIndexOf("}");

if (start !== -1 && end !== -1) {
    clean = clean.slice(start, end + 1);
}

if (!tubexCascadeOn) {
console.log("🧹 JSON LIMPO:");
console.log(clean);
}

let parsed;

try {

    parsed = JSON.parse(clean);
if (
    typeof parsed.niche !== "string" ||
    !parsed.niche.trim()
) {
    throw new Error("Campo niche inválido");
}

parsed.confidence = Number(parsed.confidence || 0);

if (isNaN(parsed.confidence))
    parsed.confidence = 0;

parsed.confidence = Math.max(
    0,
    Math.min(100, parsed.confidence)
);

parsed.reason = String(parsed.reason || "");
parsed.niche = parsed.niche.trim();
parsed.reason = parsed.reason.trim();

}
catch(err){

    console.error("💥 JSON INVÁLIDO");
    if (!tubexCascadeOn) console.error(clean);

    throw err;

}

    global.__tubexCache.set(
      cacheKey,
      {
        text: parsed,
        timestamp: Date.now()
      }
    );

return res.status(200).json({

    success:true,

    niche:
        parsed.niche,

    confidence:
        parsed.confidence,

    reason:
        parsed.reason

});

   } catch (e) {
    console.error(
      "💥 NICHE JSON:",
      e
    );

    // Falha de parsing não é classificação.
    // O Intelligence recebe success:false e usa o fallback local.
    return res.status(200).json({
      success: false,
      error: "niche_parse_failed",
      niche: "",
      confidence: 0,
      reason: "Falha ao interpretar resposta da IA"
    });
  }

}

// 💾 salvar só se válido
if (tipo !== "seo_workspace") {
  global.__tubexCache.set(cacheKey, {
    text,
    timestamp: Date.now()
  });
}

      
   return res.status(200).json({
  success: true,
  tipo,
  text
});

  } catch (err) {

    console.error("💥 ERROR FULL:", {
      message: err?.message,
      stack: err?.stack
    });

    return res.status(500).json({
      success:false,
      error:"internal_error",
      text:""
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

// [custo 2026-12-09] Reserva paga da OpenAI para análises pesadas
// (video_analysis, strategy, diagnosis, script_generator, roteiro do Workspace).
// Era gpt-4.1 (US$2/US$8 por 1M tokens); gpt-4.1-mini custa 5x menos.
// Para voltar ao antigo: AI_OPENAI_HEAVY_MODEL=gpt-4.1 na Vercel.
const TUBEX_OPENAI_HEAVY_MODEL = String(process.env.AI_OPENAI_HEAVY_MODEL || "").trim() || "gpt-4.1-mini";

// [custo 2026-12-09] Groq grátis tem limite de 8K tokens por minuto e conta
// prompt + max_completion_tokens: pedido maior volta 413 e caía direto na OpenAI paga.
// Se couber com folga (resposta + ~400 de raciocínio), reduz o teto para caber.
// Se não couber, manda como antes (no plano pago da Groq passa normalmente).
// No plano pago, defina GROQ_TPM_LIMIT com o limite da conta (ex.: 250000).
function tubexGroqFitTokens(messages, wanted, base) {
  try {
    const tpm = Number(process.env.GROQ_TPM_LIMIT) || 8000;
    const chars = (messages || []).reduce((n, m) => n + String(m?.content || "").length, 0);
    const promptTokens = Math.ceil(chars / 3) + 50 * (messages || []).length;
    const budget = tpm - promptTokens - 150;
    const want = Number(wanted) || 1200;
    if (want <= budget) return want;
    if (budget >= (Number(base) || 0) + 400) return Math.floor(budget);
    return want;
  } catch {
    return wanted;
  }
}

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
  const groqMaxTokens = tubexGroqFitTokens(messages, baseTokens + extra, baseTokens);
  if (env("GROQ_API_KEY")) {
    // 120b primeiro: o 20b dava títulos e descrições genéricos (03/12/2026).
    // cw_* (Creator Workspace): o 20b entendia mal pedidos longos e gerava títulos/roteiros
    // fracos; nessas tarefas quem falha no 120b vai direto ao próximo provedor (10/12/2026).
    for (const model of (opts.skipSmallGroq ? ["openai/gpt-oss-120b"] : ["openai/gpt-oss-120b", "openai/gpt-oss-20b"])) {
      attempts.push({
        provider: "groq", model, timeout: 30000,
        url: "https://api.groq.com/openai/v1/chat/completions", key: env("GROQ_API_KEY"),
        body: { model, messages, temperature: opts.temperature, max_completion_tokens: groqMaxTokens,
          reasoning_effort: opts.reasoningEffort || "medium", include_reasoning: false,
          ...(useJson ? { response_format: { type: "json_object" } } : {}) },
        lean: { model, messages, temperature: opts.temperature, max_completion_tokens: groqMaxTokens }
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

// [títulos v2 2026-12-20] Bloco com os títulos que estão ganhando views na busca
// do YouTube para o assunto do vídeo (lidos pela extensão, sem custo de API) e
// títulos do próprio canal. Vazio quando a extensão antiga não manda nada.
// TUBEX_TITLE_NICHE=0 desliga (volta ao prompt de antes).
function tubexTitleNicheBlock(ec) {
  try {
    if (String(process.env.TUBEX_TITLE_NICHE || "").trim() === "0") return "";
    const fmt = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(".0", "") + " mi" : n >= 1e3 ? Math.round(n / 1e3) + " mil" : String(n);
    const parts = [];
    const vids = Array.isArray(ec?.nicheVideos) ? ec.nicheVideos.filter(v => v && v.t) : [];
    if (vids.length) {
      parts.push(`TÍTULOS QUE ESTÃO GANHANDO VIEWS NA BUSCA DO YOUTUBE PARA "${String(ec.searchTerm || "").slice(0, 100)}" (dados reais, do mais forte para o mais fraco em views por dia; servem para entender o que este público clica, nunca para copiar):\n` +
        vids.slice(0, 12).map(v => `- ${v.t} (${fmt(v.v)} views${v.d ? `, ${v.d} dias, ~${fmt(v.p)}/dia` : ""})`).join("\n"));
    }
    const own = Array.isArray(ec?.channelTitles) ? ec.channelTitles.filter(Boolean) : [];
    if (own.length) parts.push("TÍTULOS DO PRÓPRIO CANAL (voz e estilo do criador; não repita nenhum):\n" + own.slice(0, 10).map(x => `- ${x}`).join("\n"));
    return parts.length ? "\n" + parts.join("\n\n") + "\n" : "";
  } catch { return ""; }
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

FOCO: ${focus}${opts.niche ? "\n" + opts.niche : ""}`;

  const step1 = await tubexAiCascade({
    ...common,
    tag: "titles_step1",
    messages: [
      { role: "system", content: "Você é o melhor criador de títulos do YouTube e domina o que gera clique em qualquer nicho. Seus títulos têm CTR muito acima da média porque criam emoção e curiosidade sem mentir, no tom certo para o público de cada vídeo. Responda só JSON válido." },
      { role: "user", content: `${data}

${TUBEX_TITLE_PATTERNS}

TAREFA
1. Identifique em silêncio: o nicho e o público deste vídeo, que tipo de título performa nesse nicho no YouTube (se houver TÍTULOS QUE ESTÃO GANHANDO VIEWS, estude os 3 a 5 com mais views por dia: palavras que esse público usa, tamanho, tipo de promessa e emoção que se repetem), a transformação ou experiência que o vídeo entrega, o fato mais surpreendente da descrição, o desejo ou a dor do público e o gancho do título atual.
2. Escreva 12 títulos candidatos usando pelo menos 6 padrões diferentes da lista. Cada um deve conter um fato concreto do vídeo. Use o que funciona nos vencedores do nicho, mas NUNCA copie nem troque só palavras de um título que já está na busca: o seu precisa se destacar ao lado deles. Se houver TÍTULOS DO PRÓPRIO CANAL, mantenha a voz do canal.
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
- Usa as palavras que este público realmente digita e clica (veja os títulos que estão ganhando views, se houver)?
- Se destaca ao lado dos títulos que já estão na busca, sem parecer cópia de nenhum deles?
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
// 🌐 v4.4.62 — RADAR DE CONCORRENTES: IDIOMA TRAVADO
// ======================================================
// Funções declaradas (hoisting): podem ser usadas dentro do handler acima.
function tubexRadarLanguage(body, context) {
  const raw = String(body?.language || context?.language || "pt-BR").trim().toLowerCase();
  if (raw === "en" || raw.startsWith("en-")) return { code: "en", name: "inglês" };
  if (raw === "es" || raw.startsWith("es-")) return { code: "es", name: "espanhol" };
  if (raw === "pt-pt") return { code: "pt-PT", name: "português de Portugal" };
  return { code: "pt-BR", name: "português do Brasil" };
}

function tubexRadarCollectText(result) {
  const out = [];
  const walk = (v) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => { if (k !== "name" && k !== "standoutName" && k !== "threat") walk(x); });
  };
  walk(result);
  return out.join(" ");
}

function tubexRadarLooksEnglish(result) {
  const words = tubexRadarCollectText(result).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").match(/[a-z]+/g) || [];
  if (words.length < 25) return false;
  const en = new Set(["the","and","with","your","their","this","that","these","those","is","are","was","were","be","have","has","for","from","into","which","while","more","most","than","they","them","it","its","to","of","on","in","by","an","as","should","could","will","can","videos","channel","content","audience","growth","focus","create","use","using","leverage","consider","strong","weak","without","also","such","each","about"]);
  const pt = new Set(["de","da","do","das","dos","que","com","para","por","seu","sua","seus","suas","os","as","um","uma","em","no","na","nos","nas","mais","como","nao","sao","ao","aos","pelo","pela","voce","canal","conteudo","videos","publico","crescimento","use","crie","enquanto","tambem","isso","esse","essa","cada","sobre","sem"]);
  let e = 0, p = 0;
  for (const w of words) { if (en.has(w) && !pt.has(w)) e++; else if (pt.has(w) && !en.has(w)) p++; }
  return e >= 8 && e > p * 1.2;
}

async function tubexRadarTranslate(result, lang) {
  const payload = JSON.stringify(result);
  const messages = [
    { role: "system", content: `Você é um tradutor profissional. Traduza para ${lang.name} todos os VALORES de texto do JSON recebido. Mantenha as chaves, a estrutura, os nomes de canais e os títulos de vídeos citados entre aspas exatamente como estão. Responda exclusivamente com o JSON traduzido, sem markdown.` },
    { role: "user", content: payload }
  ];
  const env = (k) => String(process.env[k] || "").trim();
  const tries = [];
  if (env("GROQ_API_KEY")) tries.push({ url: "https://api.groq.com/openai/v1/chat/completions", key: env("GROQ_API_KEY"),
    body: { model: "openai/gpt-oss-120b", messages, temperature: 0.2, max_completion_tokens: 6000, reasoning_effort: "low", include_reasoning: false, response_format: { type: "json_object" } } });
  if (env("OPENAI_API_KEY")) tries.push({ url: "https://api.openai.com/v1/chat/completions", key: env("OPENAI_API_KEY"),
    body: { model: "gpt-4.1-mini", messages, temperature: 0.2, max_tokens: 4000, response_format: { type: "json_object" } } });
  for (const t of tries) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      const r = await fetch(t.url, { method: "POST", signal: ctrl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.key}` }, body: JSON.stringify(t.body) });
      clearTimeout(timer);
      if (!r.ok) continue;
      const d = await r.json();
      let txt = String(d?.choices?.[0]?.message?.content || "").trim();
      const a = txt.indexOf("{"), b = txt.lastIndexOf("}");
      if (a < 0 || b <= a) continue;
      const parsed = JSON.parse(txt.slice(a, b + 1));
      if (parsed && typeof parsed === "object") return parsed;
    } catch (e) {
      console.warn("TubeX Radar: tradução falhou", String(e?.message || e).slice(0, 120));
    }
  }
  return null;
}


// ======================================================
// ✦ v4.4.65 — CREATOR WORKSPACE (tipos cw_*)
// ======================================================
// Rota própria do Creator Workspace da extensão. Cada tipo tem prompt e formato
// JSON próprios e passa pela cascata (Groq → Cerebras → OpenRouter → OpenAI).
// Os tokens são dimensionados para o limite grátis do Groq (8K/min) não cortar
// a resposta no meio. Resposta sempre { success, cw:2, tipo, data }.
// Funções declaradas (hoisting): usadas no começo do handler.
const CW_TIPOS = new Set(["cw_ideas", "cw_titles", "cw_script", "cw_description", "cw_seo_review", "cw_clips"]);

function cwLine(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function cwBlock(value, max) {
  return String(value ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
}

function cwList(value, maxItems, maxLen) {
  return (Array.isArray(value) ? value : [])
    .map((v) => cwLine(v, maxLen)).filter(Boolean).slice(0, maxItems);
}

function cwParseJson(content) {
  const clean = tubexAiCleanJson(content);
  if (!clean) return null;
  try { return JSON.parse(clean); } catch { return null; }
}

function cwChannelBlock(p) {
  const ch = p.channel && typeof p.channel === "object" ? p.channel : {};
  const titles = cwList(ch.recentTitles, 12, 120);
  if (!ch.title && !titles.length) return "";
  return `CANAL DO CRIADOR (só para calibrar tom, idioma e nível do público; nunca troque o tema por causa disto)
Nome: ${cwLine(ch.title, 80) || "não informado"}
${ch.subscribers ? `Inscritos: ${Number(ch.subscribers) || 0}\n` : ""}${titles.length ? `Títulos recentes:\n${titles.map((t) => `- ${t}`).join("\n")}` : ""}`;
}

function cwStyleRules(lang) {
  const idioma = lang
    ? `- IDIOMA DO CONTEÚDO: ${lang.native}. Todo texto que o público vai ler ou ouvir (títulos, falas, ganchos, descrições, tags, hashtags, capítulos, comentário) sai em ${lang.native} natural, como um criador nativo forte fala, para o público desse idioma. Nada de português nem de tradução literal. As chaves do JSON continuam como estão.`
    : "- Português do Brasil natural, como um criador brasileiro forte fala. Nada de tradução literal do inglês.";
  return `ESCRITA
${idioma}
- Não invente estatísticas, preços, nomes, datas, estudos ou casos reais. Se um número concreto ajudaria, escreva [inserir dado real].
- Nada de markdown, emojis em excesso ou explicações fora do JSON.`;
}

// ---------- idioma do CONTEÚDO do Workspace (10/12/2026) ----------
// Cliente Expert cancelou: escreve em português, mas o canal é em espanhol; pediu
// "em espanhol" várias vezes e os prompts forçavam pt-BR. O idioma do conteúdo
// é decidido assim: pedido explícito > assunto escrito em outro idioma > títulos do
// canal claramente em outro idioma > idioma do usuário (tubexLang) > pt-BR.
// Automático (sem pedido explícito) só troca para es/fr/it/de, nunca para inglês.
// Qualquer erro aqui = pt-BR/tubexLang, igual antes (fail-open).
const CW_LANG_HINTS = {
  pt: { words: ["não","nao","você","voce","vocês","do","da","dos","das","em","na","nas","um","uma","é","com","isso","muito","também","seu","sua","seus","suas","meu","minha","são","até","pra","ninguém","coisas","melhor","fazer","ganhar","dinheiro","quando","agora","hoje","jeito","sem","mais","pelo","pela"], chars: /[ãõç]|ções|ção\b/gi },
  es: { words: ["el","los","las","del","y","es","con","esto","muy","su","sus","mi","mis","hacer","pero","lo","al","hoy","así","nadie","dinero","mejor","cosas","hasta","usted","ganar","cuando","ahora","sin","más","cómo","qué","porqué","nuevo","nueva","año","años","aquí","hay","ya","eso","ese","esa","también","en","la","está","te","tu","tus","cuánto","dónde","nunca","cada","vas","puedes","debes","hacerlo","gratis","fácil","rápido"], chars: /[ñ¿¡]|ción\b|ciones\b/gi },
  fr: { words: ["des","du","et","est","une","pour","avec","pas","qui","dans","ce","je","vous","nous","très","comment","pourquoi","sur","mon","votre","sont","c'est"], chars: /[èëœ]|\bl'\w|\bd'\w/gi },
  it: { words: ["il","gli","della","dei","delle","per","che","questo","questa","perché","molto","anche","nel","nella","alla","come","fare","soldi","migliore","oggi","senza","più"], chars: /zione\b|zioni\b/gi },
  de: { words: ["der","die","und","ist","nicht","ein","eine","mit","für","auf","wie","warum","ich","sie","wir","sehr","auch","mein","dein","ohne","heute","besser","geld"], chars: /[äöüß]/gi }
};

function cwGuessLang(text) {
  const t = String(text || "").toLowerCase();
  if (t.replace(/[^a-zà-ÿ]/g, "").length < 12) return null;
  const tokens = t.split(/[^a-zà-ÿ']+/).filter(Boolean);
  const scores = {};
  for (const [code, h] of Object.entries(CW_LANG_HINTS)) {
    const set = new Set(h.words);
    let sc = 0;
    for (const tok of tokens) if (set.has(tok)) sc += 1;
    sc += 2 * ((t.match(h.chars) || []).length);
    scores[code] = sc;
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, bestSc] = ranked[0];
  const second = ranked[1][1];
  if (bestSc < 3 || bestSc < second * 2) return null;
  return best;
}

const CW_LANG_NAMES = [
  { code: "es", re: "espanhol|espanol|español|castelhano|castellano|spanish|espagnol|spagnolo" },
  { code: "en", re: "ingl[eê]s|english|ingl[eé]s" },
  { code: "fr", re: "franc[eê]s|french|fran[cç]ais" },
  { code: "it", re: "italiano|italian" },
  { code: "de", re: "alem[aã]o|german|deutsch" },
  { code: "pt-PT", re: "portugu[eê]s de portugal|portugu[eê]s europeu|pt-pt" },
  { code: "pt", re: "portugu[eê]s(?: do brasil| brasileiro)?|pt-br" }
];

// Pedido explícito de idioma ("em espanhol", "meu canal é em espanhol", "idioma: español").
// Nos campos de instrução basta "em espanhol"; no assunto precisa de uma forma mais clara,
// para "50 palavras em espanhol" (aula de espanhol para brasileiros) não trocar o idioma.
function cwExplicitLang(p) {
  const instr = [p.notes, p.details, p.audience, p.goal, p.tone, p.cta].map((v) => String(v || "")).join(" \n ").toLowerCase();
  const topic = [p.topic, p.keyword, p.title].map((v) => String(v || "")).join(" \n ").toLowerCase();
  for (const { code, re } of CW_LANG_NAMES) {
    const loose = new RegExp(`(?:\\b(?:em|en|in|no|na|al|ao)\\s+(?:${re})\\b|\\b(?:idioma|l[ií]ngua|language|lengua)\\s*(?:[:=]|é|e|do canal|del canal)?\\s*(?:${re})\\b|\\b(?:p[uú]blico|audi[eê]ncia|audiencia)\\s+(?:que fala|de l[ií]ngua|hablante de|que habla)\\s+(?:${re}))`, "i");
    const strict = new RegExp(`\\b(?:canal|channel|v[ií]deo|roteiro|guion|gui[oó]n|t[ií]tulos?|conte[uú]do|contenido|texto|escreva|escribe|gere|genera|fa[cç]a|responda|responde|quero|quiero)\\b[^.\\n]{0,40}\\b(?:em|en|in)\\s+(?:${re})\\b`, "i");
    if (loose.test(instr) || strict.test(topic)) return code;
  }
  if (/\b(?:p[uú]blico|audi[eê]ncia|canal)\s+(?:hispano|hisp[aâ]nico|hispanohablante|latino-?americano|latam)\b/i.test(instr)) return "es";
  return null;
}

function cwContentLanguage(p, body) {
  const fallback = tubexUserLanguage(body);
  try {
    const pick = (code) => (code === "pt" ? null : (TUBEX_USER_LANGS[code] || null));
    const explicit = cwExplicitLang(p);
    if (explicit) return { lang: pick(explicit), source: "pedido" };
    const auto = new Set(["es", "fr", "it", "de"]);
    const typed = cwGuessLang([p.topic, p.title, p.keyword].filter(Boolean).join(". "));
    if (typed && auto.has(typed)) return { lang: pick(typed), source: "assunto" };
    const titles = cwList(p.channel?.recentTitles, 12, 120);
    if (titles.length >= 3) {
      const counts = {};
      for (const t of titles) { const g = cwGuessLang(t); if (g) counts[g] = (counts[g] || 0) + 1; }
      // Títulos curtos quase não têm palavras de ligação: decide pelo conjunto e
      // confere título a título que não há português no canal.
      const joined = cwGuessLang(titles.join(". "));
      const detected = Object.values(counts).reduce((a, b) => a + b, 0);
      const same = joined ? (counts[joined] || 0) : 0;
      if (joined && auto.has(joined) && same >= 2 && same >= detected * 0.6 && (counts.pt || 0) <= 1) {
        return { lang: pick(joined), source: "canal" };
      }
    }
  } catch { /* fail-open: idioma de antes */ }
  return { lang: fallback, source: fallback ? "usuario" : "padrao" };
}

// Palavras de conteúdo (para ver se dois textos falam do mesmo assunto).
function cwContentWords(text) {
  const stop = new Set(["como","para","pelo","pela","com","sem","que","uma","uns","umas","dos","das","nos","nas","por","mais","muito","seu","sua","isso","esse","essa","este","esta","você","voce","video","vídeo","videos","vídeos","the","and","for","con","los","las","del","por","para","una","este","esta","más"]);
  return new Set(String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !stop.has(w)).map((w) => w.slice(0, 6)));
}
function cwRelated(a, b) {
  const A = cwContentWords(a), B = cwContentWords(b);
  if (!A.size || !B.size) return true; // sem como comparar: mantém (comportamento de antes)
  for (const w of A) if (B.has(w)) return true;
  return false;
}

const CW_TITLE_STRATEGIES = {
  equilibrado: "EQUILIBRADO: metade dos títulos com foco em busca (palavra-chave natural no começo) e metade com foco em recomendação (emoção e curiosidade).",
  seo: "BUSCA / SEO: a pessoa digitou algo no YouTube. A palavra-chave principal aparece de forma natural, de preferência no começo, e o título promete um resultado específico melhor que os concorrentes da busca.",
  curiosidade: "CURIOSIDADE: lacuna específica. Mostre metade da informação (o mecanismo, o detalhe, o erro) sem entregar a resposta. Nunca vago tipo 'você não vai acreditar'.",
  emocao: "EMOÇÃO: dor, desejo, medo, alívio, orgulho ou indignação do público deste tema, sem mentir e sem sensacionalismo barato.",
  lista: "LISTA / NÚMERO: número concreto e promessa clara (ex.: 5 erros, 3 sinais, 7 dias). O número precisa fazer sentido para o vídeo.",
  contraste: "CONTRASTE: erro comum x jeito certo, antes x depois, barato x caro, iniciante x profissional, mito x verdade."
};

const CW_SCRIPT_STYLES = {
  tutorial: "Tutorial prático: passo a passo claro, cada passo com o porquê e o erro mais comum.",
  storytelling: "Storytelling: conduza por uma história ou caso (sem inventar fatos reais), com tensão, virada e lição aplicada ao tema.",
  lista: "Lista: itens numerados, do bom para o melhor, guardando o mais forte para o final.",
  analise: "Análise / opinião: tese clara no começo, argumentos com exemplos, contraponto honesto e conclusão firme.",
  review: "Review / comparação: critérios claros, prós e contras, para quem vale e para quem não vale.",
  noticia: "Notícia / explicação: o que aconteceu, por que importa, o que muda para quem assiste."
};

function cwScriptWords(p) {
  if (p.format === "shorts") return 140;
  const minutes = Math.max(1, Math.min(20, Number(p.minutes) || 8));
  return Math.max(350, Math.min(1700, Math.round(minutes * 140)));
}

function cwBuildRequest(tipo, p, lang = null) {
  const channel = cwChannelBlock(p);
  const isShorts = p.format === "shorts";
  const audience = cwLine(p.audience, 200);
  // 10/12/2026: o assunto era cortado em 200 caracteres; quem descrevia o pedido em
  // detalhe perdia o fim (público, idioma, restrições).
  const topic = cwLine(p.topic || p.keyword || p.title, 600);
  const CW_STYLE_RULES = cwStyleRules(lang);
  const market = lang ? `YouTube para o público que fala ${lang.native}` : "YouTube Brasil";
  const langLine = lang ? `IDIOMA DO VÍDEO: ${lang.native} (todo o conteúdo final sai nesse idioma, mesmo que o pedido esteja em português)\n` : "";
  const examplesNote = lang ? `\nOs exemplos acima estão em português só para mostrar a estrutura. Escreva os títulos em ${lang.native}, com expressões naturais desse público.\n` : "";
  const understand = `COMO LER O PEDIDO
- O criador escreve em linguagem livre e às vezes mistura assunto com instruções ("quero...", "meu canal é...", "não quero..."). Separe o ASSUNTO REAL do vídeo das INSTRUÇÕES e siga todas as instruções.
- Se algo do pedido for ambíguo, escolha a leitura mais provável para um criador desse tema; nunca troque o assunto por um tema vizinho mais fácil.
- Use os detalhes concretos que ele deu (nomes, números, lugar, produto, público). Eles valem mais que ideias genéricas.`;

  if (tipo === "cw_ideas") {
    const avoid = cwList(p.avoid, 12, 120);
    return {
      maxTokens: 1900, temperature: 0.85, reasoningEffort: "medium", extraTokens: 1500, openAiModel: "gpt-4.1-mini",
      system: `Você é diretor de conteúdo de canais grandes do ${market}. Entende exatamente o que o criador pediu e gera pautas que viram vídeos com muitas visualizações: ângulos novos, gancho forte e promessa honesta. Responde só JSON válido.`,
      user: `PEDIDO / TEMA OBRIGATÓRIO (todas as ideias são sobre ele, sem mudar de nicho): ${topic}
${langLine}FORMATO: ${isShorts ? "Shorts (até 60 segundos)" : "vídeo longo"}
${audience ? `PÚBLICO: ${audience}\n` : ""}${cwLine(p.goal, 160) ? `OBJETIVO DO CRIADOR: ${cwLine(p.goal, 160)}\n` : ""}${avoid.length ? `NÃO REPITA estas ideias já geradas:\n${avoid.map((t) => `- ${t}`).join("\n")}\n` : ""}
${channel}

${understand}

TAREFA
Primeiro escreva em "entendimento" (1 frase) qual é o assunto real, para quem é e o que o criador pediu. Depois pense em silêncio em 12 pautas e entregue as 6 mais fortes, cada uma com um ângulo diferente: erro comum, mito x verdade, método com nome, comparação, história/caso, novidade, pergunta que o público já fez, desafio/teste.
Para cada ideia:
- "titulo": título final pronto para publicar, 40 a 65 caracteres (Shorts: até 50), sem dois-pontos, sem "Guia", "Descubra", "Dicas", "Tudo sobre", "Aprenda".
- "angulo": o ângulo em poucas palavras.
- "gancho": a primeira frase falada do vídeo, que prende nos 3 primeiros segundos.
- "porque": por que essa pauta tem potencial (desejo/dor do público, busca, novidade), em 1 frase.
- "busca": termo que alguém digitaria no YouTube para achar esse vídeo.
- "dificuldade": "fácil", "média" ou "difícil" de produzir.

${CW_STYLE_RULES}

Responda só: {"entendimento":"","ideias":[{"titulo":"","angulo":"","gancho":"","porque":"","busca":"","dificuldade":""}]}`
    };
  }

  if (tipo === "cw_titles") {
    const strategy = CW_TITLE_STRATEGIES[p.strategy] || CW_TITLE_STRATEGIES.equilibrado;
    const avoid = cwList(p.avoid, 16, 120);
    const details = cwBlock(p.details, 1500);
    // 10/12/2026: o Workspace manda o título/palavra-chave do vídeo ANTERIOR quando a
    // pessoa troca de assunto; o modelo misturava os dois temas. Só usa se tiver relação.
    const keywordRaw = cwLine(p.keyword, 100);
    const keyword = keywordRaw && cwRelated(keywordRaw, `${topic} ${details}`) ? keywordRaw : "";
    const currentRaw = cwLine(p.currentTitle, 120);
    const current = currentRaw && cwRelated(currentRaw, `${topic} ${keyword} ${details}`) ? currentRaw : "";
    return {
      maxTokens: 1900, temperature: 0.85, reasoningEffort: "medium", extraTokens: 1600,
      openAiModel: String(process.env.AI_TITLE_OPENAI_MODEL || "").trim() || "gpt-4.1-mini",
      openAiOnly: Boolean(String(process.env.AI_TITLE_OPENAI_MODEL || "").trim()),
      system: `Você é o melhor redator de títulos do ${market}. Lê o pedido com atenção, entende o vídeo e escreve títulos com CTR muito acima da média porque criam emoção e curiosidade sem mentir, no tom certo para o público de cada vídeo. Responde só JSON válido.`,
      user: `PEDIDO / ASSUNTO DO VÍDEO (fonte da verdade; não mude de tema): ${topic}
${langLine}${keyword ? `PALAVRA-CHAVE PRINCIPAL: ${keyword}\n` : ""}${current ? `TÍTULO ATUAL (as opções precisam ser mais fortes que ele): ${current}\n` : ""}${details ? `O QUE O VÍDEO MOSTRA (fatos concretos para usar):\n${details}\n` : ""}FORMATO: ${isShorts ? "Shorts: até 50 caracteres, direto, uma ideia só" : "vídeo longo: 40 a 65 caracteres (o celular corta perto de 60)"}
${audience ? `PÚBLICO: ${audience}\n` : ""}ESTRATÉGIA: ${strategy}
${avoid.length ? `NÃO REPITA nem reescreva levemente estes títulos já gerados:\n${avoid.map((t) => `- ${t}`).join("\n")}\n` : ""}
${channel}

${TUBEX_TITLE_PATTERNS}
${examplesNote}
${understand}

TAREFA
1. Escreva em "entendimento" (1 frase) o assunto real, o público, a dor ou desejo dele e o detalhe mais concreto do pedido. Todos os títulos precisam bater com esse entendimento.
2. Escreva 14 títulos usando pelo menos 6 padrões diferentes da lista, todos dentro da estratégia pedida.
3. Dê a cada um uma nota honesta de clique de 0 a 10 ("eu clicaria na hora no meio de 20 vídeos?"). Título que parece resumo, manual ou aula leva no máximo 4.
4. Para cada um, diga em até 12 palavras por que funciona.

Responda só: {"entendimento":"","titulos":[{"titulo":"","padrao":"","porque":"","nota":0}]}`
    };
  }

  if (tipo === "cw_script") {
    const title = cwLine(p.title, 160);
    const words = cwScriptWords(p);
    const style = CW_SCRIPT_STYLES[p.style] || CW_SCRIPT_STYLES.tutorial;
    const tone = cwLine(p.tone, 60) || "próximo e confiante";
    const must = cwBlock(p.notes, 2000);
    const kwRaw = cwLine(p.keyword, 100);
    // Palavra-chave de outro vídeo (estado antigo do Workspace) puxava o roteiro para outro tema.
    const scriptKeyword = kwRaw && cwRelated(kwRaw, `${title} ${must}`) ? kwRaw : "";
    const cta = cwLine(p.cta, 160) || "se inscrever e assistir ao próximo vídeo do canal";
    const blocks = isShorts ? "4 blocos curtos (gancho, desenvolvimento, virada, final com loop)" : words <= 600 ? "5 blocos" : words <= 1100 ? "6 a 7 blocos" : "7 a 9 blocos";
    return {
      // ~1,6 token por palavra em português + campos do JSON. Cabe no limite do Groq.
      maxTokens: Math.min(4800, Math.round(words * 1.9) + 1300), temperature: 0.7,
      // Roteiros curtos cabem com raciocínio médio no limite do Groq; os longos ficam em low.
      reasoningEffort: words <= 700 ? "medium" : "low", extraTokens: words <= 700 ? 1800 : 1200,
      openAiModel: TUBEX_OPENAI_HEAVY_MODEL,
      system: `Você é roteirista-chefe de canais grandes do ${market}. Entende o pedido do criador antes de escrever e entrega roteiros falados que prendem do primeiro ao último segundo, cumprem exatamente a promessa do título e seguem todas as instruções dele. Responde só JSON válido.`,
      user: `TÍTULO EXATO DO VÍDEO: ${title}
${langLine}${scriptKeyword ? `PALAVRA-CHAVE: ${scriptKeyword}\n` : ""}FORMATO: ${isShorts ? "Shorts vertical, até 60 segundos" : `vídeo longo de cerca de ${Math.round(words / 140)} minutos`}
TAMANHO DA FALA: cerca de ${words} palavras no total (somando todos os campos "fala"). Não passe de ${Math.round(words * 1.15)}.
ESTILO: ${style}
TOM: ${tone}
${audience ? `PÚBLICO: ${audience}\n` : ""}CTA DESEJADO: ${cta}
${must ? `PEDIDO E PONTOS DO CRIADOR (obrigatório seguir tudo; se ele pedir algo sobre idioma, tom, público ou estrutura, isso manda):\n${must}\n` : ""}
${channel}

${understand}

REGRAS DO ROTEIRO
- Comece o JSON por "entendimento" (1 frase: assunto real, público e o que o criador pediu) e "promessa". O roteiro inteiro precisa cumprir os dois.
- Conteúdo de verdade: cada bloco entrega algo útil e específico (passo, exemplo, explicação, demonstração). Nada de frases que serviriam para qualquer vídeo, nada de enrolação nem de repetir a mesma ideia com outras palavras.
- Fidelidade total: cada bloco ajuda a cumprir a promessa do título. Se o título tem vários conceitos, todos aparecem de forma equilibrada.
- Abertura: começa direto no gancho (nada de "fala, galera", "neste vídeo", "antes de começar se inscreva"). Nos primeiros 15 segundos diga o assunto com as palavras do título, a promessa e por que ficar até o fim.
- Retenção: termine cada bloco abrindo o próximo (loop aberto), use exemplos concretos, troque o ritmo a cada 40-60 segundos, entregue pequenas recompensas ao longo do vídeo.
- CTA de inscrição só depois de entregar valor (meio ou final), em uma frase natural ligada ao assunto.
- "fala" é exatamente o texto que o criador vai ler: frases curtas, voz falada, sem rubricas e sem colchetes (exceto [inserir dado real]).
- "cena" é a orientação de gravação/edição do bloco (B-roll, tela, texto na tela, corte) em 1 frase.
- "tempo" é a marcação aproximada (ex.: "0:00-0:20"), coerente com o tamanho da fala (cerca de 140 palavras por minuto).
- Monte ${blocks}. O primeiro bloco se chama "Gancho".

${CW_STYLE_RULES}

Também entregue:
- "ganchos": 3 versões diferentes da primeira frase (curiosidade, problema, resultado), cada uma com até 25 palavras.
- "capitulos": capítulos para a descrição (só para vídeo longo), começando em "0:00".
- "thumbnail": ideia de thumbnail coerente com o título (imagem + texto de até 4 palavras).
- "comentarioFixado": comentário fixado que puxa conversa sobre o tema.

Responda só: {"entendimento":"","promessa":"","ganchos":[{"tipo":"","texto":""}],"blocos":[{"nome":"","tempo":"","fala":"","cena":""}],"cta":"","capitulos":[{"tempo":"","titulo":""}],"thumbnail":"","comentarioFixado":""}`
    };
  }

  if (tipo === "cw_description") {
    const title = cwLine(p.title, 160);
    const keyword = cwLine(p.keyword, 100);
    const script = cwBlock(p.script, 3500);
    return {
      maxTokens: 1400, temperature: 0.6, reasoningEffort: "medium", extraTokens: 1400, openAiModel: "gpt-4.1-mini",
      system: `Você é especialista em SEO do ${market} e escreve descrições que ajudam o vídeo a ser encontrado e convencem a pessoa a assistir. Responde só JSON válido.`,
      user: `TÍTULO: ${title}
${langLine}${keyword ? `PALAVRA-CHAVE PRINCIPAL: ${keyword}\n` : ""}${script ? `ROTEIRO / CONTEÚDO DO VÍDEO (fonte dos fatos):\n${script}\n` : `NOTAS DO CRIADOR:\n${cwBlock(p.notes, 1200) || "Não fornecidas."}\n`}
${channel}

TAREFA
- "descricao": 500 a 1100 caracteres, 2 a 4 parágrafos curtos. As 2 primeiras linhas (o que aparece antes do "mostrar mais") dizem o assunto com a palavra-chave de forma natural e dão um motivo para assistir. Depois, o que a pessoa vai aprender/ver, com termos relacionados à busca. Termine com um convite curto ligado ao tema. Não coloque capítulos, links nem hashtags aqui. Não invente nada que não esteja no título ou no conteúdo.
- "hashtags": 3 hashtags específicas do tema (sem genéricas como #youtube #viral).
- "tags": 12 a 18 tags de busca, da mais específica para a mais ampla, sem repetir a mesma ideia.

${CW_STYLE_RULES}

Responda só: {"descricao":"","hashtags":[],"tags":[]}`
    };
  }

  // v4.4.105: Gerador de Shorts. A extensão já calculou até 14 trechos candidatos
  // (legenda + "Mais assistidos"); a IA só escolhe, apara e dá título/gancho.
  if (tipo === "cw_clips") {
    const code = String(p.lang || "").toLowerCase().split("-")[0];
    const fala = code && code !== "pt" ? (TUBEX_USER_LANGS[code]?.native || code) : "português do Brasil";
    const maxClips = Math.max(1, Math.min(15, Number(p.maxClips) || 5));
    const cands = (Array.isArray(p.candidates) ? p.candidates : []).slice(0, 14).map((c) =>
      `[${cwLine(c?.id, 8)}] ${Number(c?.start || 0).toFixed(1)}s → ${Number(c?.end || 0).toFixed(1)}s\n${cwBlock(c?.text, 700)}`).join("\n\n");
    return {
      maxTokens: 1800, temperature: 0.4, reasoningEffort: "medium", extraTokens: 1500, openAiModel: "gpt-4.1-mini",
      sensitive: true,
      system: "Você é editor de Shorts do YouTube, especialista em achar os trechos de vídeos longos que viralizam como Shorts. Responde só JSON válido.",
      user: `ESCOLHA OS MELHORES TRECHOS PARA VIRAR SHORTS.
Vídeo: "${cwLine(p.videoTitle, 160)}"${p.channel ? ` (canal ${cwLine(p.channel, 80)})` : ""}
Idioma da fala: ${fala}. Títulos, ganchos e hashtags saem em ${fala}.

TRECHOS CANDIDATOS (id, início → fim em segundos, fala transcrita):
${cands}

TAREFA
Escolha até ${maxClips} trechos, do melhor para o pior. Um trecho bom para Short:
- começa com uma frase que prende sozinha (pergunta, afirmação forte, número, conflito), sem depender do que veio antes;
- entrega uma ideia completa e termina numa frase fechada;
- tem 15 a 60 segundos.
Descarte trechos que só fazem sentido com o resto do vídeo.
Pode aparar o início/fim DENTRO do intervalo do candidato para cortar enrolação ("start"/"end" em segundos, dentro do intervalo).
Para cada um: "titulo" (até 70 caracteres, forte para Shorts, sem clickbait mentiroso), "gancho" (até 40 caracteres, texto curto que aparece no topo nos 3 primeiros segundos), "hashtags" (3, específicas, a última é #shorts), "porque" (1 frase: por que esse trecho prende) e "nota" (0 a 100, potencial de viralizar como Short).
Não invente nada que não esteja na fala.

Responda só: {"clips":[{"id":"","start":0,"end":0,"titulo":"","gancho":"","hashtags":[],"porque":"","nota":0}]}`
    };
  }

  if (tipo === "cw_seo_review") {
    return {
      maxTokens: 1400, temperature: 0.35, reasoningEffort: "medium", extraTokens: 1400, openAiModel: "gpt-4.1-mini",
      system: "Você é consultor de SEO e embalagem (título, thumbnail, descrição) do YouTube. Faz revisões diretas e acionáveis, sem enrolação. Responde só JSON válido.",
      user: `REVISE A EMBALAGEM DESTE VÍDEO ANTES DA PUBLICAÇÃO.
${lang ? `O vídeo é em ${lang.native}: "tituloSugerido" e "primeiraLinha" saem em ${lang.native}; o resto da revisão também em ${lang.native}.\n` : ""}TÍTULO: ${cwLine(p.title, 160) || "(vazio)"}
PALAVRA-CHAVE: ${cwLine(p.keyword, 100) || "(não definida)"}
DESCRIÇÃO:
${cwBlock(p.description, 2500) || "(vazia)"}
INÍCIO DO ROTEIRO:
${cwBlock(p.script, 1200) || "(sem roteiro)"}

TAREFA
Avalie 5 áreas: "Título", "Palavra-chave", "Descrição", "Gancho do roteiro", "Coerência título x conteúdo".
Para cada uma: "status" ("ok", "atencao" ou "problema"), "diagnostico" (1 frase concreta sobre ESTE vídeo) e "acao" (o que fazer, específico, pronto para aplicar).
Depois sugira "tituloSugerido" (mais forte, 40 a 65 caracteres, mesmo assunto) e "primeiraLinha" (primeira linha ideal da descrição).
Se algo estiver vazio, o status é "problema" e a ação explica o que escrever.

${CW_STYLE_RULES}

Responda só: {"resumo":"","itens":[{"area":"","status":"","diagnostico":"","acao":""}],"tituloSugerido":"","primeiraLinha":""}`
    };
  }
  return null;
}

function cwNormalize(tipo, parsed, p) {
  if (!parsed || typeof parsed !== "object") return null;
  if (tipo === "cw_ideas") {
    const ideas = (Array.isArray(parsed.ideias) ? parsed.ideias : []).map((i) => ({
      title: tubexCleanTitle(cwLine(i?.titulo, 120)),
      angle: cwLine(i?.angulo, 80), hook: cwLine(i?.gancho, 260), why: cwLine(i?.porque, 220),
      search: cwLine(i?.busca, 90), difficulty: cwLine(i?.dificuldade, 20)
    })).filter((i) => i.title.length >= 8).slice(0, 8);
    return ideas.length ? { ideas } : null;
  }
  if (tipo === "cw_titles") {
    const seen = new Set();
    const titles = (Array.isArray(parsed.titulos) ? parsed.titulos : []).map((t) => ({
      title: tubexCleanTitle(cwLine(typeof t === "string" ? t : t?.titulo, 120)),
      pattern: cwLine(t?.padrao, 60), why: cwLine(t?.porque, 160),
      rating: Math.max(0, Math.min(10, Number(t?.nota) || 0))
    })).filter((t) => {
      const key = t.title.toLowerCase();
      if (t.title.length < 12 || t.title.length > 100 || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => b.rating - a.rating).slice(0, 8);
    return titles.length >= 3 ? { titles } : null;
  }
  if (tipo === "cw_script") {
    const blocks = (Array.isArray(parsed.blocos) ? parsed.blocos : []).map((b) => ({
      name: cwLine(b?.nome, 60), time: cwLine(b?.tempo, 24), text: cwBlock(b?.fala, 6000), scene: cwLine(b?.cena, 260)
    })).filter((b) => b.text.length >= 20);
    if (blocks.length < 2) return null;
    return {
      promise: cwLine(parsed.promessa, 240),
      hooks: (Array.isArray(parsed.ganchos) ? parsed.ganchos : []).map((h) => ({
        type: cwLine(h?.tipo, 40), text: cwLine(typeof h === "string" ? h : h?.texto, 300)
      })).filter((h) => h.text).slice(0, 3),
      blocks,
      cta: cwBlock(parsed.cta, 600),
      chapters: p.format === "shorts" ? [] : (Array.isArray(parsed.capitulos) ? parsed.capitulos : []).map((c) => ({
        time: cwLine(c?.tempo, 10), title: cwLine(c?.titulo, 80)
      })).filter((c) => c.time && c.title).slice(0, 15),
      thumbnail: cwLine(parsed.thumbnail, 300),
      pinnedComment: cwLine(parsed.comentarioFixado, 400)
    };
  }
  if (tipo === "cw_description") {
    const description = cwBlock(parsed.descricao, 3000);
    if (description.length < 120) return null;
    return {
      description,
      hashtags: cwList(parsed.hashtags, 5, 40).map((h) => (h.startsWith("#") ? h : `#${h}`).replace(/\s+/g, "")),
      tags: cwList(parsed.tags, 20, 60)
    };
  }
  if (tipo === "cw_clips") {
    const ids = new Set((Array.isArray(p.candidates) ? p.candidates : []).map((c) => String(c?.id || "")));
    const seen = new Set();
    const clips = (Array.isArray(parsed.clips) ? parsed.clips : []).map((c) => ({
      id: cwLine(c?.id, 8).replace(/[\[\]]/g, ""),
      start: Number(c?.start), end: Number(c?.end),
      titulo: cwLine(c?.titulo, 100).replace(/^\s*(?:\d{1,2}[.)]\s+|[-*•]\s*)/, "").replace(/^["“”']+|["“”']+$/g, "").trim(), gancho: cwLine(c?.gancho, 60),
      hashtags: cwList(c?.hashtags, 4, 40).map((h) => (h.startsWith("#") ? h : `#${h}`).replace(/\s+/g, "")),
      porque: cwLine(c?.porque, 240), nota: Math.max(0, Math.min(100, Math.round(Number(c?.nota) || 0)))
    })).filter((c) => {
      if (!ids.has(c.id) || seen.has(c.id) || !c.titulo) return false;
      seen.add(c.id);
      return true;
    }).slice(0, 15);
    return clips.length ? { clips } : null;
  }
  if (tipo === "cw_seo_review") {
    const items = (Array.isArray(parsed.itens) ? parsed.itens : []).map((i) => ({
      area: cwLine(i?.area, 50),
      status: ["ok", "atencao", "problema"].includes(String(i?.status || "").toLowerCase()) ? String(i.status).toLowerCase() : "atencao",
      diagnosis: cwLine(i?.diagnostico, 300), action: cwLine(i?.acao, 400)
    })).filter((i) => i.area && (i.diagnosis || i.action)).slice(0, 8);
    if (!items.length) return null;
    return {
      summary: cwLine(parsed.resumo, 300), items,
      suggestedTitle: tubexCleanTitle(cwLine(parsed.tituloSugerido, 120)),
      firstLine: cwLine(parsed.primeiraLinha, 300)
    };
  }
  return null;
}

async function tubexCreatorWorkspaceRoute(res, body, userKey, auth = null) {
  const tipo = String(body?.tipo || "");
  if (tipo === "cw_transcribe") return tubexCwTranscribe(res, body, userKey);
  if (tipo === "cw_clips" && !(Array.isArray(body?.cw?.candidates) && body.cw.candidates.length)) {
    return res.status(400).json({ success: false, cw: 2, error: "cw_missing_candidates", text: "" });
  }
  if (!CW_TIPOS.has(tipo)) {
    return res.status(400).json({ success: false, cw: 2, error: "cw_unknown_type", text: "" });
  }
  const p = body?.cw && typeof body.cw === "object" ? body.cw : {};
  if (tipo === "cw_script" && !cwLine(p.title, 160)) {
    return res.status(400).json({ success: false, cw: 2, error: "cw_missing_title", text: "" });
  }
  if ((tipo === "cw_ideas" || tipo === "cw_titles") && !cwLine(p.topic || p.keyword, 200)) {
    return res.status(400).json({ success: false, cw: 2, error: "cw_missing_topic", text: "" });
  }
  if (tipo === "cw_description" && !cwLine(p.title, 160)) {
    return res.status(400).json({ success: false, cw: 2, error: "cw_missing_title", text: "" });
  }

  // Limite de rajada por usuário (o limite diário por plano fica na extensão).
  global.__cwRate = global.__cwRate || {};
  const now = Date.now();
  const hits = (global.__cwRate[userKey] || []).filter((t) => now - t < 60000);
  if (hits.length >= 10) {
    return res.status(429).json({ success: false, cw: 2, error: "rate_limit", text: "" });
  }
  hits.push(now);
  global.__cwRate[userKey] = hits;

  // [auth 2026-12-04] Cota diária no servidor (só com login verificado).
  const cwQuota = await consumeQuota(auth, "ai");
  if (!cwQuota.allowed) {
    return res.status(429).json({ success: false, cw: 2, error: "daily_limit", limit: cwQuota.limit, plan: auth?.plan || "free", text: "" });
  }

  let contentLang = { lang: tubexUserLanguage(body), source: "usuario" };
  try { contentLang = cwContentLanguage(p, body); } catch { /* fail-open */ }
  let spec = null;
  try { spec = cwBuildRequest(tipo, p, contentLang.lang); } catch (e) {
    console.warn("TubeX CW build falhou, usando prompt sem idioma", String(e?.message || e).slice(0, 120));
  }
  if (!spec) spec = cwBuildRequest(tipo, p, null);
  if (!spec) return res.status(400).json({ success: false, cw: 2, error: "cw_unknown_type", text: "" });
  const hasChannelData = Boolean(p.channel && (p.channel.title || (Array.isArray(p.channel.recentTitles) && p.channel.recentTitles.length)));

  const run = async () => {
    const result = await tubexAiCascade({
      messages: [{ role: "system", content: spec.system }, { role: "user", content: spec.user }],
      temperature: spec.temperature,
      maxTokens: spec.maxTokens,
      useJson: true,
      sensitive: hasChannelData || Boolean(spec.sensitive),
      reasoningEffort: spec.reasoningEffort,
      extraTokens: spec.extraTokens,
      openAiModel: spec.openAiModel,
      openAiMaxTokens: spec.maxTokens + 600,
      openAiOnly: Boolean(spec.openAiOnly),
      skipSmallGroq: true,
      lang: contentLang.lang,
      tag: tipo
    });
    if (!result) return { failed: true };
    const content = result.data?.choices?.[0]?.message?.content;
    const finish = String(result.data?.choices?.[0]?.finish_reason || "");
    const data = cwNormalize(tipo, cwParseJson(content), p);
    return { data, provider: result.provider, finish };
  };

  try {
    let out = await run();
    if (out.failed) {
      return res.status(503).json({ success: false, cw: 2, error: "ai_temporarily_unavailable", text: "" });
    }
    // Resposta cortada ou fora do formato: uma nova tentativa antes de desistir.
    if (!out.data) {
      console.warn("TubeX CW: resposta inválida, tentando de novo", tipo, out.provider, out.finish);
      const again = await run();
      if (!again.failed && again.data) out = again;
    }
    if (!out.data) {
      return res.status(502).json({ success: false, cw: 2, error: "invalid_ai_response", text: "" });
    }
    console.info("TubeX CW ok", tipo, out.provider, contentLang.lang?.code || "pt-BR", contentLang.source);
    return res.status(200).json({ success: true, cw: 2, tipo, provider: out.provider, lang: contentLang.lang?.code || "pt-BR", data: out.data });
  } catch (error) {
    console.error("TubeX CW error", tipo, String(error?.message || error).slice(0, 200));
    return res.status(500).json({ success: false, cw: 2, error: "cw_internal_error", text: "" });
  }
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

// ======================================================
// 💬 v4.4.108 — COACH TUBEX (chat do painel único, 20/12/2026)
// Pedido do Gabriel: TubeX igual ao vidIQ, com um chat de IA que conhece o canal
// e leva às ferramentas. 1 mensagem = 1 chamada na cascata (Groq primeiro).
// Cota por plano fica na extensão (Free 15/mês, Start 30/dia, Pro 100/dia);
// aqui só a cota diária de IA do servidor (consumeQuota "ai") e limite de rajada.
// Dados do canal são sensíveis: nunca vão para provedores grátis que treinam.
// ======================================================
const TUBEX_COACH_TOOLS = {
  keyword_explorer: "Keyword Explorer: volume de busca, concorrência e nota de um termo (aceita query)",
  outliers: "Outliers do Nicho: vídeos acima da média do canal no nicho (aceita query)",
  trends: "Keyword Trends: assuntos subindo no Google Trends",
  watchlist: "Watchlist de Concorrentes: alertas quando um concorrente dispara",
  compare_channel: "Comparar Canal: seu canal lado a lado com outro",
  keyword_safety: "Keyword polêmica: avisa se um termo pode limitar anúncios ou alcance",
  daily_ideas: "Ideias do Dia: ideias com estimativa de views para o canal",
  creator_workspace: "Creator Workspace: títulos, roteiro, descrição e calendário (aceita query com o tema)",
  shorts_maker: "Gerador de Shorts: encontra os melhores trechos de um vídeo longo e transforma em Shorts",
  thumb_preview: "Prévia de Thumbnail: ver a capa no feed real e comparar versões",
  shorts_score: "Scorecard de Shorts: nota e checklist do Short no editor do Studio",
  bulk: "Ferramentas em massa: tradução e descrições de vários vídeos no Studio",
  abtest: "Teste A/B de capa e título no próprio vídeo",
  audit: "Auditoria do Canal: nota de 0 a 100 e o que fazer para subir",
  coach_plan: "Plano da semana: metas, plano de 7 dias e conquistas",
  achievements: "Conquistas: selo da semana e marcos do canal",
  radar: "Radar de Concorrentes: canais do micro-nicho comparados",
  agency: "Central da Agência: multicanal e relatórios",
  comment_reply: "Responder comentários com IA"
};

function coachLine(v, max) { return String(v ?? "").replace(/[\u0000-\u001F]+/g, " ").trim().slice(0, max); }

async function tubexCoachChatRoute(res, body, userKey, auth = null) {
  try {
    const c = body?.chat && typeof body.chat === "object" ? body.chat : {};
    const message = String(c.message || body?.prompt || "").trim().slice(0, 1200);
    if (!message) return res.status(400).json({ success: false, error: "empty_message", text: "" });

    global.__coachRate = global.__coachRate || {};
    const now = Date.now();
    const hits = (global.__coachRate[userKey] || []).filter((t) => now - t < 60000);
    if (hits.length >= 8) return res.status(429).json({ success: false, error: "rate_limit", text: "" });
    hits.push(now);
    global.__coachRate[userKey] = hits;

    const quota = await consumeQuota(auth, "ai");
    if (!quota.allowed) return res.status(429).json({ success: false, error: "daily_limit", limit: quota.limit, plan: auth?.plan || "free", text: "" });

    const ch = c.channel && typeof c.channel === "object" ? c.channel : null;
    const page = c.page && typeof c.page === "object" ? c.page : null;
    const allowed = (Array.isArray(c.tools) ? c.tools : Object.keys(TUBEX_COACH_TOOLS)).map(String).filter((t) => TUBEX_COACH_TOOLS[t]);
    const toolList = (allowed.length ? allowed : Object.keys(TUBEX_COACH_TOOLS)).map((t) => `- ${t}: ${TUBEX_COACH_TOOLS[t]}`).join("\n");

    let channelBlock = "Canal: não conectado (o criador ainda não conectou o canal do YouTube ao TubeX).";
    if (ch && (ch.title || ch.id)) {
      const vids = (Array.isArray(ch.videos) ? ch.videos : []).slice(0, 12).map((v) => {
        const d = v?.publishedAt ? String(v.publishedAt).slice(0, 10) : "";
        return `- "${coachLine(v?.title, 140)}" · ${Number(v?.views) || 0} views · ${Number(v?.likes) || 0} curtidas · ${Number(v?.comments) || 0} comentários · ${d}${v?.short ? " · Short" : ""}`;
      }).join("\n");
      channelBlock = `Canal: ${coachLine(ch.title, 120)}
Inscritos: ${ch.subscribers == null ? "ocultos" : Number(ch.subscribers) || 0} · Views totais: ${Number(ch.views) || 0} · Vídeos: ${Number(ch.videoCount) || 0}
Mediana de views por vídeo: ${Number(ch.medianViews) || 0} · Vídeos nos últimos 7 dias: ${Number(ch.uploads7) || 0} · nos últimos 28 dias: ${Number(ch.uploads28) || 0}${ch.auditScore != null ? `\nNota da Auditoria TubeX: ${Number(ch.auditScore)}/100` : ""}
Últimos vídeos:
${vids || "- nenhum vídeo público"}`;
    }
    let pageBlock = "";
    if (page) {
      const kind = coachLine(page.kind, 20);
      if (kind === "video" && page.title) pageBlock = `O criador está assistindo agora ao vídeo "${coachLine(page.title, 200)}"${page.channel ? ` do canal ${coachLine(page.channel, 100)}` : ""}.`;
      else if (kind === "search" && page.query) pageBlock = `O criador está na busca do YouTube pelo termo "${coachLine(page.query, 120)}".`;
      else if (kind === "studio_video") pageBlock = `O criador está editando no YouTube Studio o vídeo "${coachLine(page.title, 200)}".`;
      else if (kind === "channel" && page.channel) pageBlock = `O criador está na página do canal ${coachLine(page.channel, 100)}.`;
    }

    const system = `Você é o Coach do TubeX, um estrategista sênior de crescimento no YouTube que conversa com o criador dentro da extensão TubeX.
Regras:
- Use os números do canal recebidos. Seja específico para ESTE canal: cite títulos e números quando ajudar. Nunca invente métricas, resultados ou dados que não recebeu; se faltar dado, diga o que falta e como conseguir.
- Respostas diretas e práticas, como um bom consultor no chat: comece pela resposta, depois os passos. Use listas curtas. Sem enrolação, sem "ótima pergunta".
- Títulos que você sugerir precisam ter potencial real de clique para AQUELE vídeo/tema (nada de "Guia completo", "Descubra", "Tema: subtítulo").
- Respeite as regras do YouTube: Shorts não contam para as 4.000 horas públicas de exibição; não prometa resultado garantido.
- Quando uma ferramenta do TubeX ajudar o criador a executar o que você recomendou, sugira no máximo 2 em "actions". Só use ferramentas desta lista (campo tool = id exato):
${toolList}
- "query" só quando a ferramenta aceita query (um termo de busca curto, sem aspas). Senão, string vazia.
- "suggestions": até 3 perguntas curtas (máx. 60 caracteres) que o criador pode fazer em seguida, escritas como se fosse ele perguntando.
- Fale do TubeX como "o TubeX". Não fale de concorrentes do TubeX.
Responda exclusivamente com JSON válido: {"reply": "texto em Markdown simples", "actions": [{"tool": "id", "label": "texto curto do botão", "query": ""}], "suggestions": ["..."]}`;

    const history = (Array.isArray(c.history) ? c.history : []).slice(-12)
      .map((m) => ({ role: m?.role === "assistant" ? "assistant" : "user", content: String(m?.content || "").slice(0, 1500) }))
      .filter((m) => m.content.trim());
    const messages = [
      { role: "system", content: system },
      { role: "system", content: `DADOS DO CANAL DO CRIADOR (fonte: YouTube Data API, conta do próprio criador):\n${channelBlock}${pageBlock ? `\n\nONDE O CRIADOR ESTÁ AGORA: ${pageBlock}` : ""}\nData de hoje: ${new Date().toISOString().slice(0, 10)}` },
      ...history,
      { role: "user", content: message }
    ];

    const run = () => tubexAiCascade({
      messages, temperature: 0.6, maxTokens: 1400, useJson: true,
      sensitive: true, reasoningEffort: "medium", extraTokens: 1600,
      openAiModel: "gpt-4o-mini", openAiMaxTokens: 1400,
      lang: tubexUserLanguage(body), tag: "coach_chat"
    });
    const parse = (result) => {
      const content = String(result?.data?.choices?.[0]?.message?.content || "").trim();
      if (!content) return null;
      let j = null;
      try { j = JSON.parse(content.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim()); }
      catch { const m = content.match(/\{[\s\S]*\}/); if (m) { try { j = JSON.parse(m[0]); } catch {} } }
      if (!j || typeof j.reply !== "string" || !j.reply.trim()) return null;
      const actions = (Array.isArray(j.actions) ? j.actions : [])
        .filter((a) => a && TUBEX_COACH_TOOLS[String(a.tool)])
        .slice(0, 2)
        .map((a) => ({ tool: String(a.tool), label: coachLine(a.label, 50), query: coachLine(a.query, 100) }));
      const suggestions = (Array.isArray(j.suggestions) ? j.suggestions : []).map((s) => coachLine(s, 80)).filter(Boolean).slice(0, 3);
      return { reply: String(j.reply).trim().slice(0, 6000), actions, suggestions };
    };

    let result = await run();
    if (!result) return res.status(503).json({ success: false, error: "ai_temporarily_unavailable", text: "" });
    let data = parse(result);
    if (!data) { const again = await run(); if (again) { const d2 = parse(again); if (d2) { data = d2; result = again; } } }
    if (!data) return res.status(502).json({ success: false, error: "invalid_ai_response", text: "" });
    console.info("TubeX coach_chat ok", result.provider);
    return res.status(200).json({ success: true, tipo: "coach_chat", provider: result.provider, data, text: data.reply });
  } catch (error) {
    console.error("TubeX coach_chat error", String(error?.message || error).slice(0, 200));
    return res.status(500).json({ success: false, error: "coach_internal_error", text: "" });
  }
}


// ======================================================
// 🎙 v4.4.105 — TRANSCRIÇÃO PARA O GERADOR DE SHORTS (cw_transcribe)
// Só é usada quando o vídeo não tem legenda no YouTube. A extensão manda o
// áudio em pedaços de 90 s (WAV 16 kHz mono, ~2,9 MB) para caber no limite de
// 4,5 MB da Vercel. Groq whisper-large-v3-turbo (~US$0,04/hora); se falhar e
// houver OPENAI_API_KEY, OpenAI whisper-1 (~US$0,36/hora).
// Desligar: TUBEX_TRANSCRIBE_ENABLED=0. Não conta a cota diária de IA:
// o limite de minutos por plano fica na extensão.
// ======================================================
async function tubexCwTranscribe(res, body, userKey) {
  try {
    if (String(process.env.TUBEX_TRANSCRIBE_ENABLED || "1") === "0") {
      return res.status(503).json({ success: false, cw: 2, error: "transcribe_disabled", text: "" });
    }
    global.__cwTrRate = global.__cwTrRate || {};
    const now = Date.now();
    const hits = (global.__cwTrRate[userKey] || []).filter((t) => now - t < 60000);
    if (hits.length >= 30) return res.status(429).json({ success: false, cw: 2, error: "rate_limit", text: "" });
    hits.push(now);
    global.__cwTrRate[userKey] = hits;

    const p = body?.cw && typeof body.cw === "object" ? body.cw : {};
    const b64 = String(p.audio || "");
    if (!b64 || b64.length > 4400000) return res.status(400).json({ success: false, cw: 2, error: "audio_invalid", text: "" });
    const mime = /^audio\/[a-z0-9.+-]+$/i.test(String(p.mime || "")) ? String(p.mime) : "audio/wav";
    const ext = mime.includes("wav") ? "wav" : mime.includes("webm") ? "webm" : mime.includes("ogg") ? "ogg" : "mp3";
    const buf = Buffer.from(b64, "base64");
    const lang = /^[a-z]{2}$/.test(String(p.lang || "")) ? String(p.lang) : "";

    const providers = [];
    if (process.env.GROQ_API_KEY) providers.push({ name: "groq", url: "https://api.groq.com/openai/v1/audio/transcriptions", key: process.env.GROQ_API_KEY, model: process.env.TUBEX_TRANSCRIBE_MODEL || "whisper-large-v3-turbo" });
    if (process.env.OPENAI_API_KEY) providers.push({ name: "openai", url: "https://api.openai.com/v1/audio/transcriptions", key: process.env.OPENAI_API_KEY, model: "whisper-1" });
    if (!providers.length) return res.status(503).json({ success: false, cw: 2, error: "transcribe_unavailable", text: "" });

    let data = null, used = "";
    for (const pv of providers) {
      try {
        const form = new FormData();
        form.append("file", new Blob([buf], { type: mime }), `audio.${ext}`);
        form.append("model", pv.model);
        form.append("response_format", "verbose_json");
        form.append("timestamp_granularities[]", "word");
        form.append("timestamp_granularities[]", "segment");
        if (lang) form.append("language", lang);
        const r = await fetch(pv.url, { method: "POST", headers: { Authorization: `Bearer ${pv.key}` }, body: form, signal: AbortSignal.timeout(55000) });
        if (!r.ok) { console.warn("[transcribe] falhou", pv.name, r.status); continue; }
        data = await r.json(); used = pv.name; break;
      } catch (e) { console.warn("[transcribe] erro", pv.name, String(e?.message || e).slice(0, 120)); }
    }
    if (!data) return res.status(502).json({ success: false, cw: 2, error: "transcribe_failed", text: "" });

    let words = (Array.isArray(data.words) ? data.words : []).map((w) => ({ s: +Number(w.start).toFixed(2), e: +Number(w.end).toFixed(2), w: String(w.word || "").trim() })).filter((w) => w.w && Number.isFinite(w.s));
    if (!words.length && Array.isArray(data.segments)) {
      for (const sg of data.segments) {
        const parts = String(sg.text || "").trim().split(/\s+/).filter(Boolean);
        const d = (Number(sg.end) - Number(sg.start)) / Math.max(1, parts.length);
        parts.forEach((w, i) => words.push({ s: +(Number(sg.start) + i * d).toFixed(2), e: +(Number(sg.start) + (i + 1) * d).toFixed(2), w }));
      }
    }
    console.info("[transcribe-cost]", used, Math.round(Number(p.seconds) || 0), "s");
    return res.status(200).json({ success: true, cw: 2, tipo: "cw_transcribe", provider: used, data: { words, text: String(data.text || "").slice(0, 20000), language: String(data.language || "") } });
  } catch (error) {
    console.error("[transcribe] interno", String(error?.message || error).slice(0, 200));
    return res.status(500).json({ success: false, cw: 2, error: "transcribe_internal", text: "" });
  }
}
