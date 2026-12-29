import { Hono } from "hono";
import { cors } from "hono/cors";
import tarotData from "./data/tarot-images.json";

type Bindings = {
  ORACLE_KV: KVNamespace;
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string;
  FINTAR_API_KEY?: string;
  FINTAR_API_KEY_TEST?: string;
  FINTAR_WEBHOOK_SECRET?: string;
  FINTAR_WEBHOOK_SECRET_TEST?: string;
  PAYPAL_CLIENT_ID?: string;
  PAYPAL_CLIENT_SECRET?: string;
  PAYPAL_MODE?: string; // "sandbox" | "live"
  OWNER_PIN: string;
};

interface RawCard {
  name: string;
  number: string;
  arcana: string;
  suit: string;
  img: string;
  fortune_telling?: string[];
  keywords?: string[];
  meanings?: { light?: string[]; shadow?: string[] };
}

interface DrawnCard {
  name: string;
  number: string;
  arcana: string;
  suit: string;
  img: string;
  imgWebp: string;
  isReversed: boolean;
  keywords: string[];
  meaningHint: string[];
  fortuneTelling: string[];
}

const app = new Hono<{ Bindings: Bindings }>();

// Helper cek akses Owner (via header atau query param)
function isOwner(c: {
  req: {
    header: (k: string) => string | undefined;
    query: (k: string) => string | undefined;
  };
  env: Bindings;
}): boolean {
  const provided =
    c.req.header("x-owner-pin") ||
    c.req.header("x-owner-key") ||
    c.req.query("owner_pin") ||
    c.req.query("pin");
  return Boolean(provided && c.env.OWNER_PIN && provided === c.env.OWNER_PIN);
}

app.onError((err, c) => {
  return c.json(
    { error: "Server error", detail: err?.message || String(err) },
    500
  );
});

// Helper fallback: pakai key live dulu, kalau kosong otomatis pakai key test (sandbox)
const getFintarApiKey = (env: Bindings) =>
  env.FINTAR_API_KEY || env.FINTAR_API_KEY_TEST || "";

const getFintarWebhookSecret = (env: Bindings) =>
  env.FINTAR_WEBHOOK_SECRET || env.FINTAR_WEBHOOK_SECRET_TEST || "";

// Helper PayPal REST API v2
const getPayPalBaseUrl = (env: Bindings) =>
  env.PAYPAL_MODE === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

async function getPayPalAccessToken(env: Bindings): Promise<string> {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) {
    throw new Error("PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET belum diset");
  }
  const auth = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`);
  const res = await fetch(`${getPayPalBaseUrl(env)}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`PayPal auth gagal (${res.status}): ${errText}`);
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

app.use(
  "*",
  cors({
    origin: [
      "https://oracle.sorelabs.com",
      "https://wanbe.sorelabs.com",
      "http://localhost:4321",
    ],
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "x-owner-key", "x-owner-pin"],
  })
);

function drawRandomCards(count = 3): DrawnCard[] {
  const deck = (tarotData as { cards: RawCard[] }).cards;
  const pool = [...deck];

  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  return pool.slice(0, count).map((card) => {
    const isReversed = Math.random() < 0.3;
    return {
      name: card.name,
      number: card.number,
      arcana: card.arcana,
      suit: card.suit,
      img: card.img,
      imgWebp: card.img.replace(/\.(jpg|jpeg|png)$/i, ".webp"),
      isReversed,
      keywords: card.keywords ?? [],
      meaningHint: isReversed
        ? (card.meanings?.shadow ?? [])
        : (card.meanings?.light ?? []),
      fortuneTelling: card.fortune_telling ?? [],
    };
  });
}

// Helper: panggil Gemini (tetap pakai gemini-3.1-flash-lite)
async function generateTarotReading(
  env: Bindings,
  cards: DrawnCard[],
  question: string,
  lang: "id" | "en" = "id"
): Promise<
  | { ok: true; html: string; teaser: string; modelUsed: string }
  | { ok: false; error: string }
> {
  if (!env.GEMINI_API_KEY) {
    return { ok: false, error: "GEMINI_API_KEY belum diset di environment" };
  }

  const labels =
    lang === "en"
      ? ["Past", "Present", "Future"]
      : ["Masa Lalu", "Masa Kini", "Masa Depan"];

  const cardContext = cards
    .map((card, i) => {
      const pos = card.isReversed
        ? lang === "en"
          ? "Reversed (Shadow)"
          : "Terbalik (Shadow)"
        : lang === "en"
          ? "Upright (Light)"
          : "Tegak (Light)";
      return `- ${labels[i]}: ${card.name} [${pos}] | Keywords: ${card.keywords.join(", ")} | Makna: ${card.meaningHint.slice(0, 3).join("; ")}`;
    })
    .join("\n");

  const prompt =
    lang === "en"
      ? `You are a mystical yet sharp and grounded tarot reader from "Tiny Oracle".
User's question/intention: "${question}"

3 cards drawn:
${cardContext}

Write the reading in warm, mystical, honest, and actionable English.
Output CLEAN HTML ONLY (no markdown backticks), using only: <h3>, <p>, <strong>, <em>, <hr>.
Structure:
1. <h3>✦ Past — [Card Name]</h3> followed by 1 paragraph.
2. <h3>✦ Present — [Card Name]</h3> followed by 1 paragraph.
3. <h3>✦ Future — [Card Name]</h3> followed by 1 paragraph.
<hr>
4. <h3>✦ Core Message & Next Step</h3> followed by 1 sharp, practical paragraph.`
      : `Kamu adalah pembaca tarot mistis namun tajam dan jujur dari "Tiny Oracle".
Pertanyaan/niat user: "${question}"

3 kartu yang terbuka:
${cardContext}

Tulis hasil pembacaan dalam Bahasa Indonesia yang hangat, mistis, membumi, dan langsung kena ke situasi nyata.
Gunakan format HTML bersih TANPA markdown backtick, hanya memakai tag: <h3>, <p>, <strong>, <em>, <hr>.
Struktur:
1. <h3>✦ Masa Lalu — [Nama Kartu]</h3> lalu 1 paragraf.
2. <h3>✦ Masa Kini — [Nama Kartu]</h3> lalu 1 paragraf.
3. <h3>✦ Masa Depan — [Nama Kartu]</h3> lalu 1 paragraf.
<hr>
4. <h3>✦ Pesan & Langkah Nyata</h3> lalu 1 paragraf kesimpulan tajam dan praktis.`;

  const model = env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  const geminiUrl =
    "https://" +
    "generativelanguage.googleapis.com/v1beta/models/" +
    model +
    ":generateContent";

  try {
    const geminiRes = await fetch(geminiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.8, maxOutputTokens: 900 },
      }),
    });

    if (!geminiRes.ok) {
      const errText = await geminiRes.text();
      return {
        ok: false,
        error: `[${model}] HTTP ${geminiRes.status}: ${errText.slice(0, 300)}`,
      };
    }

    const geminiJson = (await geminiRes.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };

    let html =
      geminiJson.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";

    if (!html) {
      return {
        ok: false,
        error: `[${model}] Response kosong atau kena filter keamanan`,
      };
    }

    html = html.replace(/^```html\s*/i, "").replace(/```$/i, "").trim();

    // Ambil teaser 140 karakter pertama (aman dikirim sebelum bayar)
    const plainText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const teaser =
      plainText.length > 140
        ? plainText.slice(0, 140).trim() + "..."
        : plainText;

    return { ok: true, html, teaser, modelUsed: model };
  } catch (err) {
    return {
      ok: false,
      error: `[${model}] ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// Verifikasi Fintar-Signature-V1 pakai Web Crypto API (native Cloudflare Workers)
async function verifyFintarSignatureV1(
  rawBody: string,
  header: string | undefined,
  secret: string,
  toleranceSeconds = 300
): Promise<boolean> {
  if (!header || !secret) return false;

  const parts = header.split(",");
  const tPart = parts.find((p) => p.startsWith("t="));
  const v1Parts = parts
    .filter((p) => p.startsWith("v1="))
    .map((p) => p.slice(3));
  if (!tPart || v1Parts.length === 0) return false;

  const t = Number(tPart.slice(2));
  if (!Number.isFinite(t)) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${t}.${rawBody}`)
  );
  const expectedHex = [...new Uint8Array(sigBuf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return v1Parts.some((sig) => sig.toLowerCase() === expectedHex);
}

// 1. Health check + deteksi negara
app.get("/", (c) => {
  const country = c.req.header("cf-ipcountry") || "ID";
  return c.json({
    status: "ok",
    service: "ora-serv",
    country,
    lang: country === "ID" ? "id" : "en",
    totalCards: (tarotData as { cards: RawCard[] }).cards.length,
    geminiModel: c.env.GEMINI_MODEL || "gemini-3.1-flash-lite",
    fintarMode: c.env.FINTAR_API_KEY
      ? "live"
      : c.env.FINTAR_API_KEY_TEST
        ? "test"
        : "unconfigured",
    paypalMode: c.env.PAYPAL_CLIENT_ID
      ? c.env.PAYPAL_MODE === "live"
        ? "live"
        : "sandbox"
      : "unconfigured",
  });
});

// 1.5 Endpoint deteksi region & payment method untuk frontend
app.get("/api/region", (c) => {
  const country = c.req.header("cf-ipcountry") || "ID";
  const isID = country === "ID";
  return c.json({
    country,
    lang: isID ? "id" : "en",
    currency: isID ? "IDR" : "USD",
    price: isID ? 10000 : 1,
    paymentMethod: isID ? "qris" : "paypal",
    paypalClientId: c.env.PAYPAL_CLIENT_ID || null,
    paypalMode: c.env.PAYPAL_MODE === "live" ? "live" : "sandbox",
  });
});

// 2. Acak 3 kartu
app.get("/reading/cards", (c) => c.json(drawRandomCards(3)));

// 3. Acak 1 kartu gratis (/daily)
app.get("/reading/daily", (c) => {
  const [card] = drawRandomCards(1);
  return c.json(card);
});

// 3.5 Generate-First, Pay-to-Unlock (dipanggil saat animasi afirmasi)
app.post("/api/reading/prepare", async (c) => {
  const body = await c.req.json<{
    question?: string;
    cards?: DrawnCard[];
    lang?: "id" | "en";
  }>();

  const country = c.req.header("cf-ipcountry") || "ID";
  const lang: "id" | "en" = body.lang || (country === "ID" ? "id" : "en");
  const cards =
    body.cards && body.cards.length === 3 ? body.cards : drawRandomCards(3);
  const question = (
    body.question ||
    (lang === "en"
      ? "General universe message for me right now"
      : "Pesan semesta umum untukku saat ini")
  ).trim();

  const gen = await generateTarotReading(c.env, cards, question, lang);
  if (!gen.ok) {
    return c.json({ error: "Gagal menghubungi Gemini AI", detail: gen.error }, 502);
  }

  const orderId = `TO-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const orderRecord = {
    orderId,
    status: "LOCKED",
    amount: lang === "en" ? 1 : 10000,
    currency: lang === "en" ? "USD" : "IDR",
    lang,
    question,
    cards,
    teaser: gen.teaser,
    readingHtml: gen.html,
    modelUsed: gen.modelUsed,
    createdAt: Date.now(),
  };

  await c.env.ORACLE_KV.put(`order:${orderId}`, JSON.stringify(orderRecord), {
    expirationTtl: 60 * 60,
  });

  return c.json({
    ok: true,
    historyId: orderId,
    orderId,
    cards,
    teaser: gen.teaser,
    lang,
  });
});

// 4. Generate QRIS lewat Direct API Fintar.id (Indonesia)
app.post("/api/payment/generate-qris", async (c) => {
  const apiKey = getFintarApiKey(c.env);
  if (!apiKey) {
    return c.json(
      { error: "FINTAR_API_KEY atau FINTAR_API_KEY_TEST belum diset" },
      500
    );
  }

  const body = await c.req.json<{
    orderId?: string;
    historyId?: string;
    amount?: number;
    question?: string;
    cards?: DrawnCard[];
  }>();

  const existingId = body.orderId || body.historyId;
  const orderId =
    existingId ||
    `TO-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const amount = body.amount ?? 10000;

  let existingOrder: Record<string, unknown> | null = null;
  if (existingId) {
    const raw = await c.env.ORACLE_KV.get(`order:${existingId}`);
    if (raw) existingOrder = JSON.parse(raw);
  }

  const question = (
    body.question ||
    (existingOrder?.question as string) ||
    ""
  ).trim();
  const cards =
    body.cards && body.cards.length === 3
      ? body.cards
      : (existingOrder?.cards as DrawnCard[]) || drawRandomCards(3);

  const fintarRes = await fetch("https://api.fintar.id/v1/transactions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Idempotency-Key": orderId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      order_items: [
        {
          name: "Tiny Oracle — Ramalan Tarot 3 Kartu",
          price: amount,
          quantity: 1,
        },
      ],
      external_id: orderId,
      payment_methods: ["qris"],
      customer: {
        name: "Tamu Tiny Oracle",
        email: "oracle@sorelabs.com",
      },
    }),
  });

  if (!fintarRes.ok) {
    const errText = await fintarRes.text();
    return c.json({ error: "Gagal membuat QRIS Fintar", detail: errText }, 502);
  }

  const fintarData = (await fintarRes.json()) as {
    id: string;
    status: string;
    payment?: { type: string; qr_string: string };
    instructions?: { title: string; steps: string[] };
    expires_at?: string;
  };

  const orderRecord = {
    ...(existingOrder || {}),
    orderId,
    paymentRequestId: fintarData.id,
    paymentMethod: "qris",
    status: "PENDING",
    amount,
    currency: "IDR",
    question,
    cards,
    expiresAt: fintarData.expires_at,
    createdAt: (existingOrder?.createdAt as number) || Date.now(),
  };

  await c.env.ORACLE_KV.put(`order:${orderId}`, JSON.stringify(orderRecord), {
    expirationTtl: 60 * 60,
  });

  return c.json({
    historyId: orderId,
    paymentRequestId: fintarData.id,
    qrString: fintarData.payment?.qr_string ?? "",
    instructions: fintarData.instructions ?? null,
    expiresAt: fintarData.expires_at ?? null,
    amountWithUniqueCode: amount,
  });
});

// 4.5 Create PayPal Order ($1.00 USD — Internasional)
app.post("/api/payment/paypal/create", async (c) => {
  const body = await c.req.json<{
    orderId?: string;
    historyId?: string;
    amount?: number;
    question?: string;
    cards?: DrawnCard[];
    lang?: "id" | "en";
  }>();

  const existingId = body.orderId || body.historyId;
  const orderId =
    existingId ||
    `TO-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const amountUsd = Number(body.amount ?? 1).toFixed(2);

  let existingOrder: Record<string, unknown> | null = null;
  if (existingId) {
    const raw = await c.env.ORACLE_KV.get(`order:${existingId}`);
    if (raw) existingOrder = JSON.parse(raw);
  }

  const question = (
    body.question ||
    (existingOrder?.question as string) ||
    "General universe message for me right now"
  ).trim();
  const cards =
    body.cards && body.cards.length === 3
      ? body.cards
      : (existingOrder?.cards as DrawnCard[]) || drawRandomCards(3);
  const lang: "id" | "en" =
    body.lang || (existingOrder?.lang as "id" | "en") || "en";

  const accessToken = await getPayPalAccessToken(c.env);
  const ppRes = await fetch(`${getPayPalBaseUrl(c.env)}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: orderId,
          description: "Tiny Oracle — 3-Card Tarot Reading",
          amount: {
            currency_code: "USD",
            value: amountUsd,
          },
        },
      ],
    }),
  });

  if (!ppRes.ok) {
    const errText = await ppRes.text();
    return c.json({ error: "Gagal membuat order PayPal", detail: errText }, 502);
  }

  const ppData = (await ppRes.json()) as { id: string; status: string };

  const orderRecord = {
    ...(existingOrder || {}),
    orderId,
    paypalOrderId: ppData.id,
    paymentMethod: "paypal",
    status: "PENDING",
    amount: Number(amountUsd),
    currency: "USD",
    lang,
    question,
    cards,
    createdAt: (existingOrder?.createdAt as number) || Date.now(),
  };

  await c.env.ORACLE_KV.put(`order:${orderId}`, JSON.stringify(orderRecord), {
    expirationTtl: 60 * 60,
  });

  return c.json({
    ok: true,
    historyId: orderId,
    orderId,
    paypalOrderId: ppData.id,
    amount: Number(amountUsd),
    currency: "USD",
  });
});

// 4.6 Capture PayPal Order -> Ubah status KV jadi PAID
app.post("/api/payment/paypal/capture", async (c) => {
  const { historyId, orderId, paypalOrderId } = await c.req.json<{
    historyId?: string;
    orderId?: string;
    paypalOrderId?: string;
  }>();

  const id = historyId || orderId;
  if (!id || !paypalOrderId) {
    return c.json({ error: "orderId dan paypalOrderId wajib diisi" }, 400);
  }

  const key = `order:${id}`;
  const raw = await c.env.ORACLE_KV.get(key);
  if (!raw) return c.json({ error: "Order tidak ditemukan" }, 404);

  const order = JSON.parse(raw);
  if (order.status === "PAID") {
    return c.json({ ok: true, status: "PAID", alreadyPaid: true });
  }

  const accessToken = await getPayPalAccessToken(c.env);
  const captureRes = await fetch(
    `${getPayPalBaseUrl(c.env)}/v2/checkout/orders/${paypalOrderId}/capture`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    }
  );

  if (!captureRes.ok) {
    const errText = await captureRes.text();
    return c.json(
      { error: "Gagal capture pembayaran PayPal", detail: errText },
      502
    );
  }

  const captureData = (await captureRes.json()) as { status?: string };
  if (captureData.status !== "COMPLETED") {
    return c.json(
      { error: "Pembayaran PayPal belum selesai", status: captureData.status },
      400
    );
  }

  order.status = "PAID";
  order.paidAt = Date.now();
  await c.env.ORACLE_KV.put(key, JSON.stringify(order), {
    expirationTtl: 60 * 60 * 24,
  });

  return c.json({ ok: true, status: "PAID" });
});

// 5. Webhook Fintar.id (wajib pakai rawBody!)
app.post("/api/payment/webhook", async (c) => {
  const rawBody = await c.req.text();
  const sigHeader = c.req.header("Fintar-Signature-V1");

  const valid = await verifyFintarSignatureV1(
    rawBody,
    sigHeader,
    getFintarWebhookSecret(c.env)
  );
  if (!valid) {
    return c.json({ error: "Invalid signature" }, 401);
  }

  const event = JSON.parse(rawBody) as {
    id: string;
    type: string;
    data?: {
      external_id?: string;
      status?: string;
      payment_request_id?: string;
    };
  };

  const eventKey = `evt:${event.id}`;
  if (await c.env.ORACLE_KV.get(eventKey)) {
    return c.json({ ok: true, deduplicated: true });
  }
  await c.env.ORACLE_KV.put(eventKey, "1", { expirationTtl: 60 * 60 * 24 });

  if (event.type === "payment.paid" && event.data?.external_id) {
    const key = `order:${event.data.external_id}`;
    const raw = await c.env.ORACLE_KV.get(key);
    if (raw) {
      const order = JSON.parse(raw);
      order.status = "PAID";
      order.paidAt = Date.now();
      await c.env.ORACLE_KV.put(key, JSON.stringify(order), {
        expirationTtl: 60 * 60 * 24,
      });
    }
  }

  return c.json({ ok: true });
});

// 6. Cek Status Pembayaran (polling dari frontend)
app.get("/api/payment/status/:id", async (c) => {
  const id = c.req.param("id");
  const key = `order:${id}`;
  const raw = await c.env.ORACLE_KV.get(key);
  if (!raw) return c.json({ error: "Transaksi tidak ditemukan" }, 404);

  const order = JSON.parse(raw);
  if (order.status === "PAID") {
    return c.json({ status: "PAID" });
  }

  const apiKey = getFintarApiKey(c.env);
  if (order.paymentRequestId && apiKey) {
    const checkRes = await fetch(
      `https://api.fintar.id/v1/transactions/${order.paymentRequestId}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
      }
    );
    if (checkRes.ok) {
      const trx = (await checkRes.json()) as { status?: string };
      if (trx.status === "succeeded") {
        order.status = "PAID";
        order.paidAt = Date.now();
        await c.env.ORACLE_KV.put(key, JSON.stringify(order), {
          expirationTtl: 60 * 60 * 24,
        });
        return c.json({ status: "PAID" });
      }
    }
  }

  return c.json({ status: order.status });
});

// 7. Unlock / Generate Reading via Gemini API
app.post("/api/reading/generate", async (c) => {
  const { cards, question, historyId, orderId, lang } = await c.req.json<{
    cards?: DrawnCard[];
    question?: string;
    historyId?: string;
    orderId?: string;
    lang?: "id" | "en";
  }>();

  const id = historyId || orderId;
  if (!id) return c.json({ error: "ID transaksi wajib diisi" }, 400);

  const key = `order:${id}`;
  const raw = await c.env.ORACLE_KV.get(key);
  if (!raw) return c.json({ error: "Order tidak ditemukan" }, 404);

  const order = JSON.parse(raw);
  if (order.status !== "PAID" && !isOwner(c)) {
    return c.json({ error: "Pembayaran belum lunas" }, 402);
  }

  // Jika sudah disiapkan lewat /prepare -> unlock instan 0 detik!
  if (order.readingHtml) {
    return c.json({ html: order.readingHtml, instant: true });
  }

  // Fallback jika dipanggil dari frontend lama
  const finalCards: DrawnCard[] =
    cards && cards.length === 3 ? cards : order.cards;
  const finalQuestion = (
    question ||
    order.question ||
    "Pesan semesta umum untukku saat ini"
  ).trim();
  const finalLang: "id" | "en" = lang || order.lang || "id";

  const gen = await generateTarotReading(
    c.env,
    finalCards,
    finalQuestion,
    finalLang
  );
  if (!gen.ok) {
    return c.json({ error: "Gagal menghubungi Gemini AI", detail: gen.error }, 500);
  }

  order.readingHtml = gen.html;
  order.modelUsed = gen.modelUsed;
  await c.env.ORACLE_KV.put(key, JSON.stringify(order), {
    expirationTtl: 60 * 60 * 24,
  });

  return c.json({ html: gen.html, instant: false });
});

// 8. Owner Bypass (Testing tanpa bayar)
app.post("/api/payment/admin-verify", async (c) => {
  const { historyId, pin } = await c.req.json<{
    historyId?: string;
    pin?: string;
  }>();
  if (!pin || pin !== c.env.OWNER_PIN) {
    return c.json({ error: "PIN Pemilik salah!" }, 403);
  }
  if (!historyId) return c.json({ error: "historyId wajib diisi" }, 400);

  const key = `order:${historyId}`;
  const raw = await c.env.ORACLE_KV.get(key);
  if (!raw) return c.json({ error: "Order tidak ditemukan" }, 404);

  const order = JSON.parse(raw);
  order.status = "PAID";
  order.paidAt = Date.now();
  await c.env.ORACLE_KV.put(key, JSON.stringify(order), {
    expirationTtl: 60 * 60 * 24,
  });

  return c.json({ ok: true });
});

// 9. Cek kesehatan server + env + KV langsung dari browser HP
app.get("/owner/health", async (c) => {
  if (!isOwner(c)) {
    return c.json({ error: "PIN salah!" }, 403);
  }

  let kvOk = false;
  try {
    await c.env.ORACLE_KV.put("health:ping", String(Date.now()), {
      expirationTtl: 60,
    });
    kvOk = Boolean(await c.env.ORACLE_KV.get("health:ping"));
  } catch (_) {}

  return c.json({
    ok: true,
    kvOk,
    hasGeminiKey: Boolean(c.env.GEMINI_API_KEY),
    geminiModel: c.env.GEMINI_MODEL || "gemini-3.1-flash-lite",
    hasFintarKey: Boolean(getFintarApiKey(c.env)),
    fintarMode: c.env.FINTAR_API_KEY
      ? "live"
      : c.env.FINTAR_API_KEY_TEST
        ? "test"
        : "unconfigured",
    hasPayPalKey: Boolean(c.env.PAYPAL_CLIENT_ID && c.env.PAYPAL_CLIENT_SECRET),
    paypalMode: c.env.PAYPAL_MODE === "live" ? "live" : "sandbox",
  });
});

// 10. Bypass bayar + langsung tes Gemini + tampil HTML rapi di browser HP
app.get("/owner/test", async (c) => {
  if (!isOwner(c)) {
    return c.json({ error: "PIN salah!" }, 403);
  }

  const question = (
    c.req.query("q") || "Tes bacaan pemilik Tiny Oracle"
  ).trim();
  const langParam = c.req.query("lang");
  const country = c.req.header("cf-ipcountry") || "ID";
  const lang: "id" | "en" =
    langParam === "en" || langParam === "id"
      ? langParam
      : country === "ID"
        ? "id"
        : "en";

  const cards = drawRandomCards(3);
  const gen = await generateTarotReading(c.env, cards, question, lang);

  if (!gen.ok) {
    return c.html(
      `<!doctype html><html><body style="font-family:sans-serif;background:#090417;color:#fca5a5;padding:24px;">
        <h2>❌ Gagal menghubungi Gemini AI</h2>
        <pre style="white-space:pre-wrap;background:#1e1042;padding:12px;border-radius:8px;">${gen.error}</pre>
      </body></html>`,
      502
    );
  }

  const orderId = `OWNER-${Date.now()}`;
  await c.env.ORACLE_KV.put(
    `order:${orderId}`,
    JSON.stringify({
      orderId,
      status: "PAID",
      amount: 0,
      lang,
      question,
      cards,
      teaser: gen.teaser,
      readingHtml: gen.html,
      modelUsed: gen.modelUsed,
      createdAt: Date.now(),
      paidAt: Date.now(),
    }),
    { expirationTtl: 60 * 60 * 24 }
  );

  if (c.req.query("format") === "json") {
    return c.json({
      ok: true,
      orderId,
      modelUsed: gen.modelUsed,
      cards,
      teaser: gen.teaser,
      html: gen.html,
    });
  }

  const cardNames = cards
    .map((x) => `${x.name}${x.isReversed ? " (Terbalik)" : ""}`)
    .join(" · ");

  return c.html(`<!doctype html>
  <html lang="${lang}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Owner Test — Tiny Oracle</title>
    <style>
      body{font-family:system-ui,sans-serif;background:#090417;color:#e9d5ff;padding:20px;max-width:680px;margin:auto;line-height:1.6}
      .badge{display:inline-block;padding:4px 10px;border-radius:999px;background:#14532d;color:#86efac;font-size:12px;font-weight:700}
      .meta{font-size:12px;color:#c4b5fd;margin:8px 0 16px}
      .box{background:#0d0722;border:1px solid #4c1d95;border-radius:16px;padding:18px}
      h3{color:#fde68a;margin-top:16px}
      hr{border:0;border-top:1px solid #3b0764;margin:16px 0}
    </style>
  </head>
  <body>
    <span class="badge">✓ OK · ${gen.modelUsed} · ${lang.toUpperCase()}</span>
    <div class="meta"><b>Order:</b> ${orderId}<br><b>Pertanyaan:</b> ${question}<br><b>Kartu:</b> ${cardNames}</div>
    <div class="box">${gen.html}</div>
  </body>
  </html>`);
});

export default app;
