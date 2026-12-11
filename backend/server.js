
require("dotenv").config();

const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "20kb" }));

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.TELEGRAM_ADMIN_CHAT_ID || "");
const DATABASE_URL = process.env.DATABASE_URL;

if (!BOT_TOKEN || !ADMIN_CHAT_ID || !DATABASE_URL) {
  console.error("Missing required Render environment variables.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSLMODE === "disable"
    ? false
    : { rejectUnauthorized: false }
});

const bot = new TelegramBot(BOT_TOKEN, {
  polling: false
});

// Code 1 buttons
const CODE1_BUTTONS = [
  { text: "APPROVE", action: "approve" },
  { text: "REJECT", action: "reject" },
  { text: "WRONG CODE 1", action: "wrong_code_1" }
];

// Code 2 buttons
const CODE2_BUTTONS = [
  { text: "APPROVE", action: "approve" },
  { text: "WRONG CODE 1", action: "wrong_code_1" },
  { text: "WRONG CODE 2", action: "wrong_code_2" },
  { text: "INSUFFICIENT FUNDS", action: "insufficient_funds" },
  { text: "CODE 2 EXPIRED", action: "code_2_expired" }
];

const DECISION_LABELS = {
  approve: "APPROVED",
  reject: "REJECTED",
  wrong_code_1: "WRONG CODE 1",
  wrong_code_2: "WRONG CODE 2",
  insufficient_funds: "INSUFFICIENT FUNDS",
  code_2_expired: "CODE 2 EXPIRED"
};

function clean(value, maxLength = 120) {
  return String(value ?? "")
    .trim()
    .replace(/[<>]/g, "")
    .slice(0, maxLength);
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

function notificationText(order) {
  const heading = order.stage === "code1"
    ? "NEW CODE 1 REQUEST"
    : "NEW CODE 2 REQUEST";

  const lines = [
    `<b>${heading}</b>`,
    "",
    `🌍 <b>COUNTRY: ${escapeHTML(order.country)}</b>`,
    `📦 <b>DATA BUNDLE: ${escapeHTML(order.bundle)}</b>`,
    `💵 <b>PRICE: ${escapeHTML(order.price)}</b>`,
    `📡 <b>OPERATOR: ${escapeHTML(order.operator)}</b>`,
    `📞 <b>PHONE NUMBER: ${escapeHTML(order.phone)}</b>`
  ];

  if (order.stage === "code1" && order.code1) {
    lines.push(
      `🔢 <b>CODE 1: ${escapeHTML(order.code1)}</b>`
    );
  }

  return lines.join("\n");
}

function makeKeyboard(buttons, orderId) {
  return [
    buttons.map(button => ({
      text: button.text,
      callback_data: `d:${orderId}:${button.action}`
    }))
  ];
}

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
      ADD COLUMN IF NOT EXISTS decision TEXT;

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS telegram_message_id BIGINT;

    ALTER TABLE starlink_orders
      ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT;
  `);

  console.log("STARLINK BUNDLES database is ready.");
}

async function createOrder(stage, body) {
  const order = {
    stage,
    country: clean(body.country, 60),
    bundle: clean(body.bundle, 60),
    price: clean(body.price, 40),
    operator: clean(body.operator, 60),
    phone: clean(body.phone, 30),
    code1: stage === "code1"
      ? clean(body.code1, 40)
      : null
  };

  if (
    !order.country ||
    !order.bundle ||
    !order.price ||
    !order.operator ||
    !order.phone ||
    (stage === "code1" && !order.code1)
  ) {
    return {
      error: "Please provide all required order details."
    };
  }

  const orderId = crypto.randomUUID();

  await pool.query(
    `INSERT INTO starlink_orders
      (id, stage, country, bundle, price, operator, phone, code1)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      orderId,
      order.stage,
      order.country,
      order.bundle,
      order.price,
      order.operator,
      order.phone,
      order.code1
    ]
  );

  const buttons = stage === "code1"
    ? CODE1_BUTTONS
    : CODE2_BUTTONS;

  try {
    const message = await bot.sendMessage(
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
        message.message_id,
        String(message.chat.id),
        orderId
      ]
    );

    return {
      success: true,
      orderId,
      status: "pending"
    };

  } catch (error) {
    console.error("Telegram notification failed:", error.message);

    await pool.query(
      `UPDATE starlink_orders
       SET status = 'notification_failed'
       WHERE id = $1`,
      [orderId]
    );

    throw error;
  }
}

// Health check
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "starlink-bundles-telegram-api"
  });
});

// Code 1 request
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

// Code 2 request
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

// Check order status using its internal ID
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

// Telegram commands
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

// Telegram admin buttons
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
        text: "Unknown decision."
      });
      return;
    }

    const result = await pool.query(
      `SELECT *
       FROM starlink_orders
       WHERE id = $1`,
      [orderId]
    );

    if (!result.rowCount) {
      await bot.answerCallbackQuery(query.id, {
        text: "Order not found."
      });
      return;
    }

    const order = result.rows[0];

    const allowedButtons = order.stage === "code1"
      ? CODE1_BUTTONS
      : CODE2_BUTTONS;

    if (!allowedButtons.some(button => button.action === action)) {
      await bot.answerCallbackQuery(query.id, {
        text: "This action is not available for this request."
      });
      return;
    }

    if (order.status !== "pending") {
      await bot.answerCallbackQuery(query.id, {
        text: "This request has already been handled."
      });
      return;
    }

    const decision = DECISION_LABELS[action];

    // Save the decision for this exact order.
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

    // Rebuild the original notification with all customer details.
    const updatedText =
      notificationText(order) +
      "\n\n" +
      `<b>ADMIN DECISION: ${escapeHTML(decision)}</b>`;

    // Edit the same Telegram message.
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

    console.log(`Order ${orderId} decision: ${decision}`);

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

// Start server
async function startServer() {
  try {
    await initializeDatabase();

    const botInfo = await bot.getMe();

    console.log(`Telegram bot connected: @${botInfo.username}`);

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

process.on("SIGTERM", async () => {
  console.log("Shutting down server.");

  try {
    await bot.stopPolling();
  } catch (_) {}

  await pool.end();
  process.exit(0);
});

startServer();
