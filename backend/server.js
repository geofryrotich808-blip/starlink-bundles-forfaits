require("dotenv").config();

const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");

const required = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ADMIN_CHAT_ID",
  "DATABASE_URL"
];

for (const name of required) {
  if (!process.env[name]) {
    console.error(`Missing environment variable: ${name}`);
    process.exit(1);
  }
}

const app = express();
app.use(express.json({ limit: "20kb" }));

const PORT = Number(process.env.PORT || 3000);
const ADMIN_CHAT_ID = String(process.env.TELEGRAM_ADMIN_CHAT_ID);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === "disable"
    ? false
    : { rejectUnauthorized: false }
});

const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, {
  polling: false
});

// Agreed Telegram button layouts.
const CODE1_BUTTONS = ["APPROVE", "REJECT", "WRONG CODE 1"];
const CODE2_BUTTONS = [
  "APPROVE",
  "WRONG CODE 1",
  "WRONG CODE 2",
  "INSUFFICIENT FUNDS",
  "CODE 2 EXPIRED"
];

const DECISIONS = {
  "APPROVE": "approved",
  "REJECT": "rejected",
  "WRONG CODE 1": "wrong_code_1",
  "WRONG CODE 2": "wrong_code_2",
  "INSUFFICIENT FUNDS": "insufficient_funds",
  "CODE 2 EXPIRED": "code_2_expired"
};

function clean(value, max = 120) {
  return String(value ?? "")
    .trim()
    .replace(/[<>]/g, "")
    .slice(0, max);
}

function keyboard(buttons, orderId) {
  // A single row in Telegram's inline keyboard.
  // Telegram may wrap buttons visually on narrow screens.
  return [
    buttons.map((label) => ({
      text: label,
      callback_data: `decision:${orderId}:${label}`
    }))
  ];
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS starlink_orders (
      id TEXT PRIMARY KEY,
      stage TEXT NOT NULL CHECK (stage IN ('code1', 'code2')),
      country TEXT NOT NULL,
      bundle TEXT NOT NULL,
      price TEXT NOT NULL,
      operator TEXT NOT NULL,
      phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      telegram_message_id BIGINT,
      telegram_chat_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS starlink_orders_created_at_idx
      ON starlink_orders(created_at DESC);
  `);

  console.log("Database table is ready.");
}

function notificationText(order, orderId) {
  return [
    order.stage === "code1"
      ? "CODE ONE VERIFICATION"
      : "CODE TWO VERIFICATION",
    `ORDER ID: ${orderId}`,
    `TIME: ${new Date().toISOString()}`,
    `COUNTRY: ${order.country}`,
    `DATA: ${order.bundle}`,
    `PRICE: ${order.price}`,
    `OPERATOR: ${order.operator}`,
    `NUMBER: ${order.phone}`
  ].join("\n");
}

async function createOrder(stage, body) {
  const order = {
    stage,
    country: clean(body.country, 60),
    bundle: clean(body.bundle, 60),
    price: clean(body.price, 40),
    operator: clean(body.operator, 60),
    phone: clean(body.phone, 30)
  };

  if (
    !order.country ||
    !order.bundle ||
    !order.price ||
    !order.operator ||
    !order.phone
  ) {
    return { error: "Required order details are missing." };
  }

  const id = crypto.randomUUID();

  // Store order details only. Do not send or store mobile-money PINs,
  // SMS OTPs, passwords, or other account authentication secrets.
  await pool.query(
    `INSERT INTO starlink_orders
      (id, stage, country, bundle, price, operator, phone)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      stage,
      order.country,
      order.bundle,
      order.price,
      order.operator,
      order.phone
    ]
  );

  const buttons = stage === "code1"
    ? CODE1_BUTTONS
    : CODE2_BUTTONS;

  const sent = await bot.sendMessage(
    ADMIN_CHAT_ID,
    notificationText(order, id),
    {
      reply_markup: {
        inline_keyboard: keyboard(buttons, id)
      }
    }
  );

  await pool.query(
    `UPDATE starlink_orders
     SET telegram_message_id = $1, telegram_chat_id = $2
     WHERE id = $3`,
    [sent.message_id, String(sent.chat.id), id]
  );

  return { id, status: "pending" };
}

// Health check.
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "starlink-bundles-telegram-api"
  });
});

// Create Code 1 order notification.
app.post("/api/orders/code1", async (req, res) => {
  try {
    const result = await createOrder("code1", req.body || {});
    if (result.error) return res.status(400).json(result);
    return res.status(201).json(result);
  } catch (error) {
    console.error("Code 1 order error:", error.message);
    return res.status(500).json({
      error: "Could not create Code 1 request."
    });
  }
});

// Create Code 2 order notification.
app.post("/api/orders/code2", async (req, res) => {
  try {
    const result = await createOrder("code2", req.body || {});
    if (result.error) return res.status(400).json(result);
    return res.status(201).json(result);
  } catch (error) {
    console.error("Code 2 order error:", error.message);
    return res.status(500).json({
      error: "Could not create Code 2 request."
    });
  }
});

// Read the admin decision for an order.
app.get("/api/orders/:id/status", async (req, res) => {
  try {
    const id = clean(req.params.id, 80);
    const result = await pool.query(
      `SELECT id, stage, status, updated_at
       FROM starlink_orders
       WHERE id = $1`,
      [id]
    );

    if (!result.rowCount) {
      return res.status(404).json({ error: "Order not found." });
    }

    return res.json(result.rows[0]);
  } catch (error) {
    console.error("Order status error:", error.message);
    return res.status(500).json({
      error: "Could not retrieve order status."
    });
  }
});

// Telegram commands.
bot.on("message", async (message) => {
  try {
    const text = (message.text || "").trim();
    const chatId = String(message.chat.id);
    const senderId = String(message.from?.id || "");

    if (text === "/myid") {
      await bot.sendMessage(
        chatId,
        `Your Telegram Chat ID is: ${chatId}`
      );
      return;
    }

    if (text === "/start" || text.startsWith("/start ")) {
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
    console.error("Telegram message handler error:", error.message);
  }
});

// Handle admin button decisions.
bot.on("callback_query", async (query) => {
  try {
    if (
      !query.message ||
      String(query.message.chat.id) !== ADMIN_CHAT_ID ||
      String(query.from.id) !== ADMIN_CHAT_ID
    ) {
      await bot.answerCallbackQuery(query.id, {
        text: "Not authorized."
      });
      return;
    }

    const parts = String(query.data || "").split(":");
    if (parts.length !== 3 || parts[0] !== "decision") {
      await bot.answerCallbackQuery(query.id, {
        text: "Invalid action."
      });
      return;
    }

    const orderId = parts[1];
    const action = parts[2];

    const found = await pool.query(
      `SELECT id, stage, status
       FROM starlink_orders
       WHERE id = $1`,
      [orderId]
    );

    if (!found.rowCount) {
      await bot.answerCallbackQuery(query.id, {
        text: "Order not found."
      });
      return;
    }

    const order = found.rows[0];
    const allowed = order.stage === "code1"
      ? CODE1_BUTTONS
      : CODE2_BUTTONS;

    if (!allowed.includes(action)) {
      await bot.answerCallbackQuery(query.id, {
        text: "Action not available."
      });
      return;
    }

    if (order.status !== "pending") {
      await bot.answerCallbackQuery(query.id, {
        text: "This request is no longer pending."
      });
      return;
    }

    const newStatus = DECISIONS[action];

    await pool.query(
      `UPDATE starlink_orders
       SET status = $1, updated_at = NOW()
       WHERE id = $2`,
      [newStatus, orderId]
    );

    await bot.editMessageText(
      `${query.message.text}\n\nADMIN DECISION: ${action}\nSTATUS: ${newStatus.toUpperCase()}`,
      {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        reply_markup: { inline_keyboard: [] }
      }
    );

    await bot.answerCallbackQuery(query.id, {
      text: `Saved: ${action}`
    });
  } catch (error) {
    console.error("Telegram button handler error:", error.message);
    try {
      await bot.answerCallbackQuery(query.id, {
        text: "Could not save decision."
      });
    } catch (_) {}
  }
});

bot.on("polling_error", (error) => {
  console.error("Telegram polling error:", error.message);
});

async function startServer() {
  try {
    await initializeDatabase();

    const botInfo = await bot.getMe();
    console.log(`Telegram bot authenticated as @${botInfo.username}`);

    // Polling and webhooks cannot run at the same time.
    await bot.deleteWebHook({ drop_pending_updates: false });
    await bot.startPolling();

    console.log("Telegram polling started.");

    app.listen(PORT, () => {
      console.log(`Backend listening on port ${PORT}`);
    });
  } catch (error) {
    console.error("Startup failed:", error.message);
    process.exit(1);
  }
}

process.on("SIGTERM", async () => {
  try {
    await bot.stopPolling();
  } catch (_) {}

  await pool.end();
  process.exit(0);
});

startServer();
