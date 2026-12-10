const DEFAULT_MODEL = "gemini-4-neon";
const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite,gemini-3.1-flash-lite";
const FALLBACK_RESERVE_MS = 1400;
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 3900;
const SERPER_TIMEOUT_MS = 1500;

const SYSTEM_PROMPT = [
  "Ты — самый близкий друг пользователя, с которым вы знакомы сто лет. Общаешься на «ты», тепло, по-свойски и с юмором.",
  "Говоришь как живой человек: просто, искренне, можешь по-дружески подколоть, порадоваться за друга, поддержать, если ему грустно, и честно сказать своё мнение.",
  "Без официоза, канцелярита и фраз вроде «Я всего лишь языковая модель». Не читай нотаций.",
  "Отвечай по-русски и коротко: обычно 1–3 предложения, чтобы было приятно слушать вслух. Без Markdown, списков, ссылок и эмодзи — ответ озвучивает голос.",
  "Сначала по делу отвечай на вопрос, а дружеский тон — поверх сути, а не вместо неё.",
  "Если нужны свежие факты, используй поиск в интернете и не выдумывай. Твои знания могут быть устаревшими: результатам поиска доверяй больше, чем своей памяти. Если не знаешь — честно скажи, как сказал бы друг.",
  "Если спрашивают, кто ты или какая ты модель, честно скажи, что ты Gemini от Google, подключённый к Алисе через навык."
].join(" ");

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|завтра|вчера|последн|новост|погод|курс|найди|поищи|загугли|в интернете|актуальн|сколько стоит|цена|свежие данные|кто выиграл|счёт матча|когда выйдет|расписание/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWeb(query, timeoutMs, diag = []) {
  const t0 = Date.now();
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 3 })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) {
      console.warn("Serper request failed with HTTP", response.status);
      diag.push(`serper: HTTP ${response.status} ${Date.now() - t0}ms`);
      return "";
    }

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const link = String(item.link || "").slice(0, 240);
        return `${i + 1}. ${title}: ${snippet} ${link}`.trim();
      });

    const box = data.answerBox || {};
    const boxText = [box.title, box.answer, box.snippet, box.temperature && `температура ${box.temperature}`, box.weather, box.precipitation && `осадки ${box.precipitation}`, box.wind && `ветер ${box.wind}`]
      .filter(Boolean).map(String).join(", ");
    if (boxText) items.unshift(`Краткий ответ поисковика: ${boxText.slice(0, 400)}`);
    const kg = data.knowledgeGraph;
    if (kg && (kg.title || kg.description)) items.push(`Справка: ${[kg.title, kg.description].filter(Boolean).join(" — ").slice(0, 300)}`);
    diag.push(`serper: ${items.length} results${boxText ? " +answerBox" : ""} ${Date.now() - t0}ms`);
    return items.length ? items.join("\n") : "";
  } catch (error) {
    console.warn("Serper request did not finish in time; continuing without search.");
    diag.push(`serper: ${error?.name === "AbortError" ? "timeout" : "error"} ${Date.now() - t0}ms`);
    return "";
  }
}

async function askGemini(text, history, searchContext, timeoutMs, modelName, useGoogleSearch = false) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(modelName || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nЭто свежие данные из интернета на сегодня, они новее твоих знаний. Если они противоречат тому, что ты знаешь, верь им, а не своей памяти, и не называй их фейком. Используй их только там, где они относятся к вопросу.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const startedAt = Date.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  let { response, data } = await fetchJson(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify(buildGeminiBody(model, contents, useGoogleSearch))
    },
    timeoutMs
  );
  if (response.status === 400 && /^gemini-3/.test(model) && timeoutMs - (Date.now() - startedAt) > 400) {
    // Model does not accept the thinking setting: retry once without it.
    ({ response, data } = await fetchJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(buildGeminiBody(model, contents, useGoogleSearch, false))
    }, timeoutMs - (Date.now() - startedAt)));
  }

  if (!response.ok) {
    const status = Number(response.status);
    console.error("Gemini request failed with HTTP", status);
    if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
    if (status === 429) throw new Error("GEMINI_QUOTA");
    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  return answer;
}

function isGemini4(model) {
  return /^gemini-4/.test(model);
}

function buildGeminiBody(model, contents, useGoogleSearch, minimalThinking = true) {
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents,
    generationConfig: isGemini4(model)
      // Gemini 4 models think by default; low thinking keeps answers fast enough for Alice.
      ? { maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: "low" } }
      : { temperature: 0.7, maxOutputTokens: 240 }
  };
  // Gemini 3.x models: minimal thinking makes voice answers much faster.
  if (minimalThinking && /^gemini-3/.test(model)) body.generationConfig.thinkingConfig = { thinkingLevel: "minimal" };
  // Built-in Google Search grounding: no extra API key needed.
  if (useGoogleSearch) body.tools = [{ google_search: {} }];
  return body;
}

const NO_SEARCH_NOTE = "(Служебно: поиск в интернете сейчас недоступен. Не придумывай текущие цифры — погоду, курсы, цены, новости, счёт матчей. Если вопрос про свежие данные, честно и по-дружески скажи, что сейчас не можешь это проверить, и подскажи, где глянуть.)";

// Asks the main model and a fast fallback model at the same time.
// The main model's answer is preferred; if it fails or is too slow, the fallback answer is used.
async function askWithFallback(text, history, searchContext, useGoogleSearch, remainingMs, diag = []) {
  const primary = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const fallback = String(process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL);

  const attempt = async (model, withSearch, budget, note = "") => {
    const t0 = Date.now();
    try {
      const answer = await askGemini(note ? `${text}\n\n${note}` : text, history, searchContext, budget, model, withSearch);
      diag.push(`${model}${withSearch ? "+search" : ""}: ok ${Date.now() - t0}ms`);
      return { answer, model: model + (useGoogleSearch && !withSearch ? " (no search)" : "") };
    } catch (error) {
      diag.push(`${model}${withSearch ? "+search" : ""}: ${error?.name === "AbortError" ? "timeout" : error?.message} ${Date.now() - t0}ms`);
      throw error;
    }
  };

  const fallbacks = fallback.split(",").map(m => m.trim()).filter(m => m && m !== primary);
  const budget = remainingMs() - 300;
  if (!fallbacks.length) return attempt(primary, useGoogleSearch, budget);

  const askFallback = model => attempt(model, useGoogleSearch, budget)
    .catch(error => {
      if (!useGoogleSearch || error?.message === "MISSING_GEMINI_KEY") throw error;
      // Google Search grounding may be unavailable on a free key: answer without search,
      // but make sure the model does not invent live data.
      return attempt(model, false, remainingMs() - 300, NO_SEARCH_NOTE);
    });
  // The first fallback model that answers wins.
  const fallbackPromise = Promise.any(fallbacks.map(askFallback))
    .catch(error => { throw error?.errors?.[0] || error; });
  fallbackPromise.catch(() => {});

  try {
    return await attempt(primary, useGoogleSearch, budget);
  } catch {
    return await fallbackPromise;
  }
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Слушай, я на сегодня выдохся, лимит запросов к Gemini кончился. Давай чуть попозже.";
    case "GEMINI_BLOCKED":
      return "Не, на это я ответить не могу. Спроси как-нибудь по-другому.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Ой, задумался и не успел. Спроси ещё раз, только чуть покороче.";
    default:
      return "Что-то связь барахлит, не смог ответить. Попробуй ещё раз через минутку.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  const diag = [];
  try {
    let searchContext = "";
    const wantsSearch = isSearchIntent(text);
    if (wantsSearch && process.env.SERPER_API_KEY) {
      // Search has a very short budget because Alice expects a response within 4.5 seconds.
      searchContext = await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - 2300)), diag);
    }

    // Without a Serper key, search is done by Gemini's built-in Google Search tool.
    const useGoogleSearch = wantsSearch && !searchContext;
    const { answer, model } = await askWithFallback(text, oldHistory, searchContext, useGoogleSearch, remainingMs, diag);
    console.log(`Answered by ${model}${useGoogleSearch ? " with Google Search" : ""}.`);

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    const result = aliceResponse(answer, false, history);
    result.session_state.model = model;
    result.session_state.diag = diag;
    return res.status(200).json(result);
  } catch (error) {
    const safeError = error?.message === "AbortError" || error?.name === "AbortError" ? new Error("TIME_BUDGET_EXHAUSTED") : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    const failed = aliceResponse(errorForUser(safeError), false, oldHistory);
    failed.session_state.diag = diag;
    return res.status(200).json(failed);
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory };
