
require("dotenv").config();

const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");

// ========================================
// 1. ENVIRONMENT CONFIGURATION
// ========================================

const requiredVariables = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ADMIN_CHAT_ID",
  "DATABASE_URL"
];

for (const variable of requiredVariables) {
  if (!process.env[variable]) {
    console.error(`Missing environment variable: ${variable}`);
    process.exit(1);
  }
}

const app = express();

app.use(express.json({ limit: "32kb" }));

const PORT = Number(process.env.PORT || 3000);

const ADMIN_CHAT_ID = String(
  process.env.TELEGRAM_ADMIN_CHAT_ID
);

// ========================================
// 2. POSTGRESQL CONNECTION
// ========================================

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,

  ssl:
    process.env.PGSSLMODE === "disable"
      ? false
      : { rejectUnauthorized: false }
});

// ========================================
// 3. TELEGRAM BOT
// ========================================

const bot = new TelegramBot(
  process.env.TELEGRAM_BOT_TOKEN,
  { polling: false }
);

// ========================================
// 4. EXACT ADMIN BUTTONS
// ========================================

// CODE 1: THREE BUTTONS IN ONE ROW

const code1Buttons = [
  "APPROVE",
  "REJECT",
  "WRONG CODE 1"
];

// CODE 2: FIVE BUTTONS IN ONE ROW

const code2Buttons = [
  "APPROVE",
  "WRONG CODE 1",
  "WRONG CODE 2",
  "INSUFFICIENT FUNDS",
  "CODE 2 EXPIRED"
];

// ========================================
// 5. ADMIN DECISION STATUSES
// ========================================

const decisionStatuses = {
  "APPROVE": "approved",
  "REJECT": "rejected",
  "WRONG CODE 1": "wrong_code_1",
  "WRONG CODE 2": "wrong_code_2",
  "INSUFFICIENT FUNDS": "insufficient_funds",
  "CODE 2 EXPIRED": "code_2_expired"
};

// ========================================
// 6. HELPER FUNCTIONS
// ========================================

function clean(value, maxLength = 120) {
  return String(value ?? "")
    .trim()
    .replace(/[<>]/g, "")
    .slice(0, maxLength);
}

function createKeyboard(buttons, orderId) {

  // All buttons are placed in ONE horizontal row.
  // Telegram may wrap them on narrow screens.

  return [
    buttons.map(button => ({
      text: button,
      callback_data: `decision:${orderId}:${button}`
    }))
  ];
}

// ========================================
// 7. DATABASE TABLE
// ========================================

async function initializeDatabase() {

  await pool.query(`
    CREATE TABLE IF NOT EXISTS starlink_orders (

      id TEXT PRIMARY KEY,

      stage TEXT NOT NULL
        CHECK (stage IN ('code1', 'code2')),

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

    CREATE INDEX IF NOT EXISTS
      starlink_orders_created_at_idx
      ON starlink_orders(created_at DESC);
  `);

  console.log("STARLINK database initialized.");
}

// ========================================
// 8. TELEGRAM NOTIFICATION FORMAT
// ========================================

function formatNotification(order, orderId) {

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

// ========================================
// 9. CREATE CUSTOMER ORDER
// ========================================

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

    return {
      error: "Required order details are missing."
    };

  }

  const orderId = crypto.randomUUID();

  // Save order metadata in PostgreSQL.

  await pool.query(
    `
    INSERT INTO starlink_orders
    (
      id,
      stage,
      country,
      bundle,
      price,
      operator,
      phone
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    `,
    [
      orderId,
      stage,
      order.country,
      order.bundle,
      order.price,
      order.operator,
      order.phone
    ]
  );

  const buttons =
    stage === "code1"
      ? code1Buttons
      : code2Buttons;

  // Send notification to Telegram administrator.

  const message = await bot.sendMessage(
    ADMIN_CHAT_ID,
    formatNotification(order, orderId),
    {
      reply_markup: {
        inline_keyboard: createKeyboard(
          buttons,
          orderId
        )
      }
    }
  );

  // Save Telegram message information.

  await pool.query(
    `
    UPDATE starlink_orders
    SET
      telegram_message_id = $1,
      telegram_chat_id = $2
    WHERE id = $3
    `,
    [
      message.message_id,
      String(message.chat.id),
      orderId
    ]
  );

  return {
    id: orderId,
    status: "pending"
  };
}

// ========================================
// 10. CODE 1 API
// ========================================

app.post("/api/orders/code1", async (req, res) => {

  try {

    const result = await createOrder(
      "code1",
      req.body
    );

    if (result.error) {
      return res.status(400).json(result);
    }

    return res.status(201).json(result);

  } catch (error) {

    console.error("CODE 1 ERROR:", error.message);

    return res.status(500).json({
      error: "Could not create Code 1 request."
    });

  }

});

// ========================================
// 11. CODE 2 API
// ========================================

app.post("/api/orders/code2", async (req, res) => {

  try {

    const result = await createOrder(
      "code2",
      req.body
    );

    if (result.error) {
      return res.status(400).json(result);
    }

    return res.status(201).json(result);

  } catch (error) {

    console.error("CODE 2 ERROR:", error.message);

    return res.status(500).json({
      error: "Could not create Code 2 request."
    });

  }

});

// ========================================
// 12. CHECK ORDER STATUS
// ========================================

app.get("/api/orders/:id/status", async (req, res) => {

  try {

    const orderId = clean(req.params.id, 80);

    const result = await pool.query(
      `
      SELECT
        id,
        stage,
        status,
        updated_at
      FROM starlink_orders
      WHERE id = $1
      `,
      [orderId]
    );

    if (!result.rowCount) {

      return res.status(404).json({
        error: "Order not found."
      });

    }

    return res.json(result.rows[0]);

  } catch (error) {

    console.error("STATUS ERROR:", error.message);

    return res.status(500).json({
      error: "Could not retrieve order status."
    });

  }

});

// ========================================
// 13. TELEGRAM /START AND /MYID
// ========================================

bot.on("message", async (message) => {

  try {

    const text = (message.text || "").trim();

    const chatId = String(message.chat.id);

    const senderId = String(
      message.from?.id || ""
    );

    // DISPLAY CHAT ID

    if (text === "/myid") {

      await bot.sendMessage(
        chatId,
        `Your Telegram Chat ID is: ${chatId}`
      );

      return;
    }

    // ADMIN START COMMAND

    if (
      text === "/start" ||
      text.startsWith("/start ")
    ) {

      if (
        chatId !== ADMIN_CHAT_ID ||
        senderId !== ADMIN_CHAT_ID
      ) {

        await bot.sendMessage(
          chatId,
          "Not authorized."
        );

        return;
      }

      await bot.sendMessage(
        chatId,
        "STARLINK BUNDLES ADMIN BOT IS ONLINE.\n\nYou will receive customer order notifications here.\n\nThe agreed Code 1 and Code 2 admin buttons are enabled."
      );

    }

  } catch (error) {

    console.error(
      "TELEGRAM MESSAGE ERROR:",
      error.message
    );

  }

});

// ========================================
// 14. ADMIN BUTTON CALLBACKS
// ========================================

bot.on("callback_query", async (query) => {

  try {

    // CHECK ADMIN AUTHORIZATION

    if (
      !query.message ||
      String(query.message.chat.id) !== ADMIN_CHAT_ID ||
      String(query.from.id) !== ADMIN_CHAT_ID
    ) {

      await bot.answerCallbackQuery(
        query.id,
        { text: "Not authorized." }
      );

      return;
    }

    const parts = String(
      query.data || ""
    ).split(":");

    if (
      parts.length !== 3 ||
      parts[0] !== "decision"
    ) {

      await bot.answerCallbackQuery(
        query.id,
        { text: "Invalid action." }
      );

      return;
    }

    const orderId = parts[1];

    const action = parts[2];

    const result = await pool.query(
      `
      SELECT id, stage, status
      FROM starlink_orders
      WHERE id = $1
      `,
      [orderId]
    );

    if (!result.rowCount) {

      await bot.answerCallbackQuery(
        query.id,
        { text: "Order not found." }
      );

      return;
    }

    const order = result.rows[0];

    const allowedButtons =
      order.stage === "code1"
        ? code1Buttons
        : code2Buttons;

    if (!allowedButtons.includes(action)) {

      await bot.answerCallbackQuery(
        query.id,
        { text: "Action not available." }
      );

      return;
    }

    if (order.status !== "pending") {

      await bot.answerCallbackQuery(
        query.id,
        { text: "This request is no longer pending." }
      );

      return;
    }

    const newStatus = decisionStatuses[action];

    // SAVE ADMIN DECISION

    await pool.query(
      `
      UPDATE starlink_orders
      SET
        status = $1,
        updated_at = NOW()
      WHERE id = $2
      `,
      [newStatus, orderId]
    );

    // EDIT ORIGINAL TELEGRAM MESSAGE

    await bot.editMessageText(
      `${query.message.text}\n\nADMIN DECISION: ${action}\nSTATUS: ${newStatus.toUpperCase()}`,
      {
        chat_id: query.message.chat.id,

        message_id: query.message.message_id,

        reply_markup: {
          inline_keyboard: []
        }
      }
    );

    await bot.answerCallbackQuery(
      query.id,
      { text: `Saved: ${action}` }
    );

  } catch (error) {

    console.error(
      "CALLBACK ERROR:",
      error.message
    );

    try {

      await bot.answerCallbackQuery(
        query.id,
        { text: "Could not save decision." }
      );

    } catch (_) {}

  }

});

// ========================================
// 15. HEALTH CHECK
// ========================================

app.get("/health", (req, res) => {

  res.json({
    ok: true,
    service: "starlink-bundles-telegram-api"
  });

});

// ========================================
// 16. START SERVER AND TELEGRAM BOT
// ========================================

async function startServer() {

  try {

    await initializeDatabase();

    // Check Telegram bot token.

    const botInformation = await bot.getMe();

    console.log(
      `Telegram bot authenticated: @${botInformation.username}`
    );

    // Remove webhook before polling.

    await bot.deleteWebHook({
      drop_pending_updates: false
    });

    // Start receiving Telegram messages.

    await bot.startPolling();

    console.log("Telegram polling started.");

    app.listen(PORT, () => {

      console.log(
        `STARLINK backend listening on port ${PORT}`
      );

    });

  } catch (error) {

    console.error(
      "STARTUP ERROR:",
      error.message
    );

    process.exit(1);

  }

}

// Log Telegram polling errors.

bot.on("polling_error", (error) => {

  console.error(
    "TELEGRAM POLLING ERROR:",
    error.message
  );

});

// ========================================
// 17. SHUTDOWN
// ========================================

process.on("SIGTERM", async () => {

  try {
    await bot.stopPolling();
  } catch (_) {}

  await pool.end();

  process.exit(0);

});

// START APPLICATION

startServer();
