
require("dotenv").config();

const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");

const app = express();

// Allow the STARLINK BUNDLES website to communicate with this backend.
app.use((req, res, next) => {
  const allowedOrigin = "https://starlink-bundles-forfaits.onrender.com";
  const requestOrigin = req.headers.origin;

  if (requestOrigin === allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Vary", "Origin");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: "20kb" }));

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.TELEGRAM_ADMIN_CHAT_ID || "");
const DATABASE_URL = process.env.DATABASE_URL;

if (!BOT_TOKEN || !ADMIN_CHAT_ID || !DATABASE_URL) {
  console.error("Missing required environment variables.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSLMODE === "disable"
    ? false
    : { rejectUnauthorized: false }
});

const bot = new TelegramBot(BOT_TOKEN, { polling: false });

// CODE 1 BUTTONS
const CODE1_BUTTONS = [
  { text: "✅ APPROVE", action: "approve" },
  { text: "❌ REJECT", action: "reject" },
  { text: "⚠️ WRONG CODE 1", action: "wrong_code_1" }
];

// CODE 2 BUTTONS
const CODE2_BUTTONS = [
  { text: "✅ APPROVE", action: "approve" },
  { text: "⚠️ WRONG CODE 1", action: "wrong_code_1" },
  { text: "⚠️ WRONG CODE 2", action: "wrong_code_2" },
  { text: "💰 INSUFFICIENT FUNDS", action: "insufficient_funds" },
  { text: "⌛ CODE 2 EXPIRED", action: "code_2_expired" }
];

const DECISION_LABELS = {
  approve: "✅ APPROVED",
  reject: "❌ REJECTED",
  wrong_code_1: "⚠️ WRONG CODE 1",
  wrong_code_2: "⚠️ WRONG CODE 2",
  insufficient_funds: "💰 INSUFFICIENT FUNDS",
  code_2_expired: "⌛ CODE 2 EXPIRED"
};

function clean(value, max = 120) {
  return String(value ?? "")
    .trim()
    .replace(/[<>]/g, "")
    .slice(0, max);
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

// COUNTRY TIME ZONES
const COUNTRY_TIMEZONES = {
  "DR Congo": "Africa/Kinshasa",
  "DRC": "Africa/Kinshasa",
  "Democratic Republic of the Congo": "Africa/Kinshasa",
  "Congo": "Africa/Kinshasa",
  "Kenya": "Africa/Nairobi",
  "Malawi": "Africa/Blantyre",
  "Tanzania": "Africa/Dar_es_Salaam",
  "Rwanda": "Africa/Kigali",
  "Zambia": "Africa/Lusaka",
  "Madagascar": "Indian/Antananarivo",
  "Chad": "Africa/Ndjamena",
  "Gabon": "Africa/Libreville",
  "Seychelles": "Indian/Mahe"
};

// FORMAT TIME USING THE CUSTOMER'S SELECTED COUNTRY
function formatTime(date, country) {
  const selectedCountry = String(country || "").trim().toLowerCase();

  const countryAliases = {
    "dr congo": "Africa/Kinshasa",
    "drc": "Africa/Kinshasa",
    "democratic republic of the congo": "Africa/Kinshasa",
    "congo": "Africa/Kinshasa",
    "kenya": "Africa/Nairobi",
    "malawi": "Africa/Blantyre",
    "tanzania": "Africa/Dar_es_Salaam",
    "rwanda": "Africa/Kigali",
    "zambia": "Africa/Lusaka",
    "madagascar": "Indian/Antananarivo",
    "chad": "Africa/Ndjamena",
    "gabon": "Africa/Libreville",
    "seychelles": "Indian/Mahe"
  };

  const timezone = countryAliases[selectedCountry] || "Africa/Kinshasa";

  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  }).format(date);
}

// COMPACT TELEGRAM NOTIFICATION
function notificationText(order) {
  const heading = order.stage === "code1"
    ? "🔔 CODE ONE VERIFICATION REQUEST"
    : "🔔 CODE TWO VERIFICATION REQUEST";

  const lines = [
    `<b>${heading}</b>`,
    "",
    `🕒 <b>TIME:</b> ${escapeHTML(order.time)}`,
    "",
    `🌍 <b>COUNTRY:</b> ${escapeHTML(order.country)}`,
    "",
    `📦 <b>DATA:</b> ${escapeHTML(order.bundle)}`,
    "",
    `💰 <b>PRICE:</b> ${escapeHTML(order.price)}`,
    "",
    `📱 <b>OPERATOR:</b> ${escapeHTML(order.operator)}`,
    "",
    `☎️ <b>NUMBER:</b> ${escapeHTML(order.phone)}`,
    ""
  ];

  if (order.stage === "code1") {
    lines.push(
      `🔑 <b>CODE 1:</b> ${escapeHTML(order.code1)}`
    );
  } else {
    lines.push(
      `🔑 <b>CODE 1:</b> ${escapeHTML(order.code1)}`,
      "",
      `🔑 <b>CODE 2:</b> ${escapeHTML(order.code2)}`
    );
  }

  return lines.join("\n");
}

// BUTTON KEYBOARD
function makeKeyboard(buttons, orderId) {
  return [
    buttons.map(button => ({
      text: button.text,
      callback_data: `d:${orderId}:${button.action}`
    }))
  ];
}

// DATABASE INITIALIZATION
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS starlink_orders (
      id TEXT PRIMARY KEY,
      stage TEXT NOT NULL,
      country TEXT NOT NULL,
      bundle TEXT NOT NULL,
      price TEXT NOT NULL,
      operator TEXT NOT NULL,
      phone TEXT NOT NULL,
      code1 TEXT,
      code2 TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision TEXT,
      telegram_message_id BIGINT,
      telegram_chat_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS code1 TEXT;

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS code2 TEXT;

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS decision TEXT;

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS telegram_message_id BIGINT;

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT;
  `);

  console.log("STARLINK BUNDLES database ready.");
}

// CREATE ORDER AND SEND NOTIFICATION
async function createOrder(stage, body) {
  const createdAt = new Date();
  const selectedCountry = clean(body.country, 60);

  const order = {
    stage,
    time: formatTime(createdAt, selectedCountry),
    country: selectedCountry,
    bundle: clean(body.bundle, 60),
    price: clean(body.price, 40),
    operator: clean(body.operator, 60),
    phone: clean(body.phone, 30),

    // CODE 1 IS INCLUDED IN BOTH REQUESTS
    code1: clean(body.code1, 40),

    // CODE 2 IS INCLUDED ONLY IN CODE 2 REQUESTS
    code2: stage === "code2"
      ? clean(body.code2, 40)
      : null
  };

  if (
    !order.country ||
    !order.bundle ||
    !order.price ||
    !order.operator ||
    !order.phone ||
    !order.code1 ||
    (stage === "code2" && !order.code2)
  ) {
    return {
      error: "Required order details are missing."
    };
  }

  const orderId = crypto.randomUUID();

  await pool.query(
    `INSERT INTO starlink_orders
      (id, stage, country, bundle, price, operator,
       phone, code1, code2)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      orderId,
      order.stage,
      order.country,
      order.bundle,
      order.price,
      order.operator,
      order.phone,
      order.code1,
      order.code2
    ]
  );

  const buttons = stage === "code1"
    ? CODE1_BUTTONS
    : CODE2_BUTTONS;

  try {
    const sent = await bot.sendMessage(
      ADMIN_CHAT_ID,
      notificationText(order),
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: makeKeyboard(buttons, orderId)
        }
      }
    );

    await pool.query(
      `UPDATE starlink_orders
       SET telegram_message_id = $1,
           telegram_chat_id = $2
       WHERE id = $3`,
      [
        sent.message_id,
        String(sent.chat.id),
        orderId
      ]
    );

    return {
      success: true,
      orderId,
      status: "pending"
    };

  } catch (error) {
    console.error("Telegram notification error:", error.message);

    await pool.query(
      `UPDATE starlink_orders
       SET status = 'notification_failed'
       WHERE id = $1`,
      [orderId]
    );

    throw error;
  }
}

// HEALTH CHECK
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "starlink-bundles-telegram-api"
  });
});

// CODE 1 REQUEST
app.post("/api/orders/code1", async (req, res) => {
  try {
    const result = await createOrder("code1", req.body || {});

    if (result.error) {
      return res.status(400).json(result);
    }

    return res.status(201).json(result);

  } catch (error) {
    console.error("Code 1 error:", error.message);

    return res.status(500).json({
      error: "Could not send Code 1 notification."
    });
  }
});

// CODE 2 REQUEST
app.post("/api/orders/code2", async (req, res) => {
  try {
    const result = await createOrder("code2", req.body || {});

    if (result.error) {
      return res.status(400).json(result);
    }

    return res.status(201).json(result);

  } catch (error) {
    console.error("Code 2 error:", error.message);

    return res.status(500).json({
      error: "Could not send Code 2 notification."
    });
  }
});

// CHECK ORDER STATUS
app.get("/api/orders/:id/status", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, stage, status, decision, updated_at
       FROM starlink_orders
       WHERE id = $1`,
      [clean(req.params.id, 80)]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: "Order not found."
      });
    }

    return res.json(result.rows[0]);

  } catch (error) {
    console.error("Status error:", error.message);

    return res.status(500).json({
      error: "Could not retrieve order status."
    });
  }
});

// TELEGRAM COMMANDS
bot.on("message", async message => {
  try {
    const chatId = String(message.chat.id);
    const senderId = String(message.from?.id || "");
    const command = (message.text || "").trim();

    if (command === "/myid") {
      await bot.sendMessage(
        chatId,
        `Your Telegram Chat ID is: ${chatId}`
      );
      return;
    }

    if (command === "/start" || command.startsWith("/start ")) {
      if (
        chatId !== ADMIN_CHAT_ID ||
        senderId !== ADMIN_CHAT_ID
      ) {
        await bot.sendMessage(chatId, "Not authorized.");
        return;
      }

      await bot.sendMessage(
        chatId,
        "STARLINK BUNDLES ADMIN BOT IS ONLINE.\n\n" +
        "You will receive order notifications here.\n" +
        "Code 1 and Code 2 admin actions are configured."
      );
    }

  } catch (error) {
    console.error("Telegram message error:", error.message);
  }
});

// ADMIN BUTTON ACTIONS
bot.on("callback_query", async query => {
  try {
    const chatId = String(query.message?.chat?.id || "");
    const senderId = String(query.from?.id || "");

    if (
      chatId !== ADMIN_CHAT_ID ||
      senderId !== ADMIN_CHAT_ID
    ) {
      await bot.answerCallbackQuery(query.id, {
        text: "Not authorized."
      });
      return;
    }

    const parts = String(query.data || "").split(":");

    if (parts.length !== 3 || parts[0] !== "d") {
      await bot.answerCallbackQuery(query.id, {
        text: "Invalid action."
      });
      return;
    }

    const orderId = parts[1];
    const action = parts[2];

    if (!DECISION_LABELS[action]) {
      await bot.answerCallbackQuery(query.id, {
        text: "Unknown action."
      });
      return;
    }

    const found = await pool.query(
      `SELECT *
       FROM starlink_orders
       WHERE id = $1`,
      [orderId]
    );

    if (!found.rowCount) {
      await bot.answerCallbackQuery(query.id, {
        text: "Request not found."
      });
      return;
    }

    const order = found.rows[0];

    const buttons = order.stage === "code1"
      ? CODE1_BUTTONS
      : CODE2_BUTTONS;

    if (!buttons.some(button => button.action === action)) {
      await bot.answerCallbackQuery(query.id, {
        text: "Action not available."
      });
      return;
    }

    const decision = DECISION_LABELS[action];

    // Save only the first admin decision.
    const updated = await pool.query(
      `UPDATE starlink_orders
       SET status = $1,
           decision = $2,
           updated_at = NOW()
       WHERE id = $3
         AND status = 'pending'
       RETURNING id`,
      [action, decision, orderId]
    );

    if (!updated.rowCount) {
      await bot.answerCallbackQuery(query.id, {
        text: "This request has already been handled."
      });
      return;
    }

    // CODE 1 APPROVAL ARROW - PRESERVED
    const decisionLine = order.stage === "code1" && action === "approve"
      ? "✅ APPROVED ➡️ NEXT: CODE 2"
      : decision;

    // UPDATE THE SAME ORIGINAL TELEGRAM NOTIFICATION
    const updatedText =
      notificationText(order) +
      "\n\n" +
      `<b>ADMIN DECISION: ${escapeHTML(decisionLine)}</b>`;

    await bot.editMessageText(
      updatedText,
      {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: []
        }
      }
    );

    await bot.answerCallbackQuery(query.id, {
      text: `Decision saved: ${decision}`
    });

    console.log(`Order ${orderId}: ${decision}`);

  } catch (error) {
    console.error("Admin button error:", error.message);

    try {
      await bot.answerCallbackQuery(query.id, {
        text: "Could not process this decision."
      });
    } catch (_) {}
  }
});

bot.on("polling_error", error => {
  console.error("Telegram polling error:", error.message);
});

// START SERVER
async function startServer() {
  try {
    await initializeDatabase();

    const botInfo = await bot.getMe();

    console.log(
      `Telegram bot connected: @${botInfo.username}`
    );

    await bot.deleteWebHook({
      drop_pending_updates: false
    });

    await bot.startPolling();

    console.log("Telegram polling started.");

    app.listen(PORT, () => {
      console.log(`Server listening on port ${PORT}`);
    });

  } catch (error) {
    console.error("Server startup failed:", error.message);
    process.exit(1);
  }
}

// SHUTDOWN
process.on("SIGTERM", async () => {
  console.log("Shutting down server.");

  try {
    await bot.stopPolling();
  } catch (_) {}

  await pool.end();
  process.exit(0);
});

startServer();
