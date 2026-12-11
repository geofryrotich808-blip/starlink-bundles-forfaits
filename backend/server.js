require("dotenv").config();
const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");

for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ADMIN_CHAT_ID", "DATABASE_URL"]) {
  if (!process.env[key]) { console.error(`Missing ${key}`); process.exit(1); }
}
const app = express();
app.use(express.json({limit:"32kb"}));
const PORT = Number(process.env.PORT || 3000);
const ADMIN = String(process.env.TELEGRAM_ADMIN_CHAT_ID);
const pool = new Pool({connectionString:process.env.DATABASE_URL, ssl:process.env.PGSSLMODE==="disable"?false:{rejectUnauthorized:false}});
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN,{polling:true});

const buttons1 = ["APPROVE","REJECT","WRONG CODE 1"];
const buttons2 = ["APPROVE","WRONG CODE 1","WRONG CODE 2","INSUFFICIENT FUNDS","CODE 2 EXPIRED"];
const statuses = {
  "APPROVE":"approved", "REJECT":"rejected", "WRONG CODE 1":"wrong_code_1",
  "WRONG CODE 2":"wrong_code_2", "INSUFFICIENT FUNDS":"insufficient_funds",
  "CODE 2 EXPIRED":"code_2_expired"
};
const clean = (v,n=120) => String(v ?? "").trim().replace(/[<>]/g,"").slice(0,n);

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS starlink_orders (
      id TEXT PRIMARY KEY,
      stage TEXT NOT NULL CHECK(stage IN ('code1','code2')),
      country TEXT NOT NULL, bundle TEXT NOT NULL, price TEXT NOT NULL,
      operator TEXT NOT NULL, phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      telegram_message_id BIGINT, telegram_chat_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS starlink_orders_created_at_idx ON starlink_orders(created_at DESC);
  `);
}
function keyboard(labels,id) {
  // Exactly one inline-keyboard row. Telegram may wrap it on narrow screens.
  return [labels.map(label=>({text:label,callback_data:`decision:${id}:${label}`}))];
}
function formatMessage(o,id) {
  return [
    o.stage==="code1" ? "CODE ONE VERIFICATION" : "CODE TWO VERIFICATION",
    `ORDER ID: ${id}`, `TIME: ${new Date().toISOString()}`,
    `COUNTRY: ${o.country}`, `DATA: ${o.bundle}`, `PRICE: ${o.price}`,
    `OPERATOR: ${o.operator}`, `NUMBER: ${o.phone}`
  ].join("\\n");
}
async function createOrder(stage,body) {
  const o = {
    stage, country:clean(body.country,60), bundle:clean(body.bundle,60),
    price:clean(body.price,40), operator:clean(body.operator,60), phone:clean(body.phone,30)
  };
  if (!o.country || !o.bundle || !o.price || !o.operator || !o.phone)
    return {error:"Required order details are missing."};
  const id = crypto.randomUUID();
  await pool.query(
    "INSERT INTO starlink_orders(id,stage,country,bundle,price,operator,phone) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [id,stage,o.country,o.bundle,o.price,o.operator,o.phone]
  );
  const sent = await bot.sendMessage(ADMIN,formatMessage(o,id),{
    reply_markup:{inline_keyboard:keyboard(stage==="code1"?buttons1:buttons2,id)}
  });
  await pool.query("UPDATE starlink_orders SET telegram_message_id=$1,telegram_chat_id=$2 WHERE id=$3",
    [sent.message_id,String(sent.chat.id),id]);
  return {id,status:"pending"};
}
app.post("/api/orders/code1",async(req,res)=>{
  try { const r=await createOrder("code1",req.body); res.status(r.error?400:201).json(r); }
  catch(e){ console.error(e.message); res.status(500).json({error:"Could not create order request."}); }
});
app.post("/api/orders/code2",async(req,res)=>{
  try { const r=await createOrder("code2",req.body); res.status(r.error?400:201).json(r); }
  catch(e){ console.error(e.message); res.status(500).json({error:"Could not create order request."}); }
});
app.get("/api/orders/:id/status",async(req,res)=>{
  try {
    const r=await pool.query("SELECT id,stage,status,updated_at FROM starlink_orders WHERE id=$1",[clean(req.params.id,80)]);
    if(!r.rowCount) return res.status(404).json({error:"Order not found."});
    res.json(r.rows[0]);
  } catch(e){ console.error(e.message); res.status(500).json({error:"Could not read status."}); }
});
bot.on("callback_query",async q=>{
  try {
    if(!q.message || String(q.message.chat.id)!==ADMIN || String(q.from.id)!==ADMIN) {
      await bot.answerCallbackQuery(q.id,{text:"Not authorized."}); return;
    }
    const p=String(q.data||"").split(":");
    if(p.length!==3 || p[0]!=="decision") { await bot.answerCallbackQuery(q.id,{text:"Invalid action."}); return; }
    const [,id,action]=p;
    const found=await pool.query("SELECT id,stage,status FROM starlink_orders WHERE id=$1",[id]);
    if(!found.rowCount) { await bot.answerCallbackQuery(q.id,{text:"Order not found."}); return; }
    const order=found.rows[0], allowed=order.stage==="code1"?buttons1:buttons2;
    if(!allowed.includes(action)) { await bot.answerCallbackQuery(q.id,{text:"Action not available."}); return; }
    if(order.status!=="pending") { await bot.answerCallbackQuery(q.id,{text:"This request is no longer pending."}); return; }
    const status=statuses[action];
    await pool.query("UPDATE starlink_orders SET status=$1,updated_at=NOW() WHERE id=$2",[status,id]);
    await bot.editMessageText(`${q.message.text}\\n\\nADMIN DECISION: ${action}\\nSTATUS: ${status.toUpperCase()}`,
      {chat_id:q.message.chat.id,message_id:q.message.message_id,reply_markup:{inline_keyboard:[]}});
    await bot.answerCallbackQuery(q.id,{text:`Saved: ${action}`});
  } catch(e) { console.error(e.message); try{await bot.answerCallbackQuery(q.id,{text:"Could not save decision."});}catch(_){} }
});
app.get("/health",(_req,res)=>res.json({ok:true,service:"starlink-bundles-telegram-api"}));
(async()=>{
  try { await initDb(); app.listen(PORT,()=>console.log(`Backend listening on ${PORT}`)); }
  catch(e){ console.error("Startup failed:",e.message); process.exit(1); }
})();
process.on("SIGTERM",async()=>{bot.stopPolling();await pool.end();process.exit(0);});
