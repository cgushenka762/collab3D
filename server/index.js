/* =========================================================
   Collab3D — SERVER (HTTP + WebSocket)
   =========================================================

   Цей файл робить 3 ключові речі:

   1) HTTP (http://localhost:8080)
      - POST /upload-model  -> приймає GLB/GLTF як файл і зберігає в MongoDB GridFS
      - GET /models/:id     -> роздає модель з GridFS по fileId
      - GET /health         -> простий health-check

   2) WebSocket (ws://localhost:8080)
      - отримує операції від клієнтів (create/delete/transform/color/import_model/undo/redo)
      - розсилає їх іншим клієнтам
      - підтримує live preview трансформацій (transform_preview) без запису в Undo/Redo

   3) MongoDB
      - objects      : поточний стан сцени (snapshot, джерело правди)
      - operations   : журнал усіх операцій (лог)
      - meta         : history + pointer для Undo/Redo (щоб Redo працював стабільно і після рестарту)
*/

import path from "path";  // для __dirname
import { fileURLToPath } from "url";// для __dirname
import http from "http";// для створення HTTP сервера, до якого “підвішуємо” WebSocket

import express from "express"; // HTTP-сервер
import multer from "multer";
import { ObjectId } from "mongodb";
import { finished } from "stream/promises";

import { WebSocketServer, WebSocket } from "ws";
import { connectDB, getCollection, getDB, getModelsBucket } from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

process.on("uncaughtException", (err) => {
  console.error("uncaughtException:", err?.stack || err);
});

process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection:", reason);
});

/* =========================================================
   1) ПІДКЛЮЧЕННЯ ДО БД
   ========================================================= */

await connectDB();

const db = getDB();
const modelsBucket = getModelsBucket();

const objectsCollection = getCollection("objects");        // поточний стан сцени
const operationsCollection = getCollection("operations");  // журнал операцій
const metaCollection = getCollection("meta");              // Undo/Redo meta

/* =========================================================
   2) HTTP-СЕРВЕР (Express)
   ========================================================= */

const app = express();

// Віддаємо статичні файли клієнта
app.use(express.static(path.join(__dirname, "../client")));


// Головна сторінка редактора
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../client/index.html"));
});

/**
 * CORS для локальної розробки:
 * - Якщо клієнт відкритий з іншого порту/домена (Live Server),
 *   upload через fetch буде блокований без CORS.
 * - Тут ми дозволяємо все для dev-сценарію.
 */
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/**
 * GET /health
 * Просто перевірка, що HTTP працює.
 */
app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

/* =========================================================
   2.1) UPLOAD У GRIDFS (multer memoryStorage)
   =========================================================
   Протокол:
   - клієнт надсилає FormData з полем "model"
   - сервер зберігає файл у MongoDB GridFS (bucket: models)
   - повертає JSON: { ok:true, fileId:"...", url:"/models/:id" }
 */

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 } // 200MB
});

/**
 * POST /upload-model
 * Поле форми: model
 *
 * Для .glb працює добре.
 * .gltf теж приймаємо, але якщо він залежить від зовнішніх .bin / текстур,
 * ці ресурси треба окремо зберігати та віддавати.
 */
app.post("/upload-model", upload.single("model"), async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ ok: false, error: "No file uploaded. Field name must be 'model'." });
    }

    const ext = path.extname(req.file.originalname).toLowerCase();
    if (![".glb", ".gltf"].includes(ext)) {
      return res.status(400).json({
        ok: false,
        error: "Only .glb or .gltf files are allowed."
      });
    }

    const filename = `model_${Date.now()}_${Math.random().toString(16).slice(2)}${ext}`;

    const uploadStream = modelsBucket.openUploadStream(filename, {
      contentType: req.file.mimetype || "application/octet-stream",
      metadata: {
        originalName: req.file.originalname,
        size: req.file.size,
        uploadedAt: new Date()
      }
    });

    uploadStream.end(req.file.buffer);
    await finished(uploadStream);

    const fileId = String(uploadStream.id);
    const url = `/models/${fileId}`;

    res.json({
      ok: true,
      fileId,
      url,
      filename,
      originalName: req.file.originalname,
      size: req.file.size
    });
  } catch (err) {
    console.error("upload-model error:", err);
    res.status(500).json({ ok: false, error: "Upload failed" });
  }
});

/**
 * GET /models/:id
 * Віддає модель із GridFS по fileId.
 */
app.get("/models/:id", async (req, res) => {
  try {
    let fileId;

    try {
      fileId = new ObjectId(req.params.id);
    } catch {
      return res.status(400).send("Invalid model id");
    }

    const fileDoc = await db.collection("models.files").findOne({ _id: fileId });
    if (!fileDoc) {
      return res.status(404).send("Model not found");
    }

    res.setHeader("Content-Type", fileDoc.contentType || "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    const downloadStream = modelsBucket.openDownloadStream(fileId);

    downloadStream.on("error", (err) => {
      console.error("GridFS download error:", err);
      if (!res.headersSent) {
        res.status(500).send("Download failed");
      }
    });

    downloadStream.pipe(res);
  } catch (err) {
    console.error("GET /models/:id error:", err);
    res.status(500).send("Server error");
  }
});

/* =========================================================
   3) HTTP server + WebSocket на одному порту
   ========================================================= */

const PORT = process.env.PORT || 8080;
const httpServer = http.createServer(app);

// WS “підвішуємо” до HTTP сервера (upgrade)
const wss = new WebSocketServer({ server: httpServer });

const WS_HEARTBEAT_MS = 30000;
const WS_MAX_MISSED_PONGS = 2;
let wsClientSeq = 0;

function parseClientIp(req) {
  const forwarded = req?.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req?.socket?.remoteAddress || "unknown";
}

function parseClientUserAgent(req) {
  return req?.headers?.["user-agent"] || "unknown";
}

function formatWsClientLabel(ws) {
  const id = ws.clientId || "?";
  const ip = ws.clientIp || "unknown";
  return `clientId=${id} ip=${ip}`;
}

function wsHeartbeat() {
  this.isAlive = true;
  this.missedPongs = 0;
}

const wsHeartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;

    if (ws.isAlive === false) {
      ws.missedPongs = (ws.missedPongs || 0) + 1;
      if (ws.missedPongs >= WS_MAX_MISSED_PONGS) {
        console.warn(`WS heartbeat timeout -> terminate ${formatWsClientLabel(ws)} missedPongs=${ws.missedPongs}`);
        try {
          ws.terminate();
        } catch (err) {
          console.error("WS terminate error:", err?.stack || err);
        }
        continue;
      }
    }

    ws.isAlive = false;

    try {
      ws.ping();
    } catch (err) {
      console.error(`WS ping error ${formatWsClientLabel(ws)}:`, err?.stack || err);
      try {
        ws.terminate();
      } catch (terminateErr) {
        console.error("WS terminate error:", terminateErr?.stack || terminateErr);
      }
    }
  }
}, WS_HEARTBEAT_MS);

wss.on("close", () => {
  clearInterval(wsHeartbeatInterval);
});

httpServer.listen(PORT, () => {
  console.log(`HTTP+WS server running on port ${PORT}`);
});

/* =========================================================
   4) Undo/Redo: history + pointer
   ========================================================= */

// Версії операцій: після рестарту не починаємо з 0
let version = await operationsCollection.countDocuments();

// Історія: [{ op, inv }], pointer — індекс останньої застосованої op
let history = [];
let pointer = -1;
const HISTORY_LIMIT = 100;  /* обмежуємо довжину історії, щоб не рости вічно
/**
 * nextVersion()
 * Дає наступний номер версії.
 */
function nextVersion() {
  return ++version;
}

/**
 * deepClone(obj)
 * Глибока копія (для history).
 * applyOperation мутує op (додає op.version), тому в history кладемо копії.
 */
function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * normalizeCustomName(name)
 * Прибирає зайві пробіли для ручної назви об'єкта.
 */
function normalizeCustomName(name) {
  return typeof name === "string" ? name.trim() : "";
}

/**
 * broadcast(msgObj)
 * Розсилає повідомлення всім клієнтам.
 */
function broadcast(msgObj) {
  const payload = JSON.stringify(msgObj);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      try {
        client.send(payload);
      } catch (err) {
        console.error("broadcast send error:", err);
      }
    }
  }
}

/**
 * normalizeTransformState(state)
 * Гарантує position/rotation/scale.
 */
function normalizeTransformState(state = {}) {
  return {
    position: state.position || { x: 0, y: 0, z: 0 },
    rotation: state.rotation || { x: 0, y: 0, z: 0 },
    scale: state.scale || { x: 1, y: 1, z: 1 }
  };
}

/**
 * normalizeCreateData(data)
 * Нормалізує дані для create (cube/sphere).
 */
function normalizeCreateData(data = {}) {
  const t = normalizeTransformState(data);
  return {
    type: data.type || "cube",
    position: t.position,
    rotation: t.rotation,
    scale: t.scale,
    color: data.color || "#ffffff",
    customName: normalizeCustomName(data.customName)
  };
}

/**
 * normalizeModelData(data)
 * Нормалізує дані для import_model.
 */
function normalizeModelData(data = {}) {
  const t = normalizeTransformState(data);
  return {
    type: "model",
    fileId: data.fileId || "",
    url: data.url || (data.fileId ? `/models/${data.fileId}` : ""),
    position: t.position,
    rotation: t.rotation,
    scale: t.scale,
    color: data.color || "#ffffff",
    customName: normalizeCustomName(data.customName)
  };
}

/**
 * inverseOf(op)
 * Будує інверсну операцію для Undo.
 */
function inverseOf(op) {
  if (op.type === "create") {
    return { type: "delete", objId: op.objId, data: deepClone(normalizeCreateData(op.data)) };
  }

  if (op.type === "delete") {
    // delete має мати data (щоб undo могло відновити)
    if (op.data?.type === "model") {
      return { type: "import_model", objId: op.objId, data: deepClone(normalizeModelData(op.data)) };
    }

    return { type: "create", objId: op.objId, data: deepClone(op.data) };
  }

  if (op.type === "transform") {
    return {
      type: "transform",
      objId: op.objId,
      data: {
        before: deepClone(op.data.after),
        after: deepClone(op.data.before)
      }
    };
  }

  if (op.type === "color") {
    return {
      type: "color",
      objId: op.objId,
      data: {
        before: op.data.after,
        after: op.data.before
      }
    };
  }

  if (op.type === "rename") {
    return {
      type: "rename",
      objId: op.objId,
      data: {
        before: normalizeCustomName(op.data.after),
        after: normalizeCustomName(op.data.before)
      }
    };
  }

  if (op.type === "import_model") {
    // імпорт моделі undo = delete з повними даними (щоб redo відновило)
    return { type: "delete", objId: op.objId, data: deepClone(normalizeModelData(op.data)) };
  }

  return null;
}

/**
 * loadUndoRedoMeta()
 * Витягує history/pointer з MongoDB (meta).
 */
async function loadUndoRedoMeta() {
  try {
    const doc = await metaCollection.findOne({ _id: "undoRedo" });

    if (doc && Array.isArray(doc.history) && typeof doc.pointer === "number") {
      history = doc.history;
      pointer = doc.pointer;
    } else {
      history = [];
      pointer = -1;
    }

    // Жорстко обрізаємо історію до HISTORY_LIMIT, якщо вона вже розрослася.
    let historyWasTrimmed = false;
    if (history.length > HISTORY_LIMIT) {
      const overflow = history.length - HISTORY_LIMIT;
      history = history.slice(-HISTORY_LIMIT);
      pointer = Math.max(0, pointer - overflow);
      historyWasTrimmed = true;
    }

    // якщо історія порожня — стартовий snapshot поточної сцени
    if (!history.length) {
      const snapshot = await buildSnapshot();
      history = [deepClone(snapshot)];
      pointer = 0;
      await saveUndoRedoMeta();
      console.log("Undo/Redo meta initialized with initial snapshot");
      return;
    }

    // захист від виходу pointer за межі
    if (pointer < 0) pointer = 0;
    if (pointer >= history.length) pointer = history.length - 1;

    if (historyWasTrimmed) {
      await saveUndoRedoMeta();
      console.log(`Undo/Redo history trimmed to ${history.length}`);
    }

    console.log("Undo/Redo snapshot meta loaded:", { history: history.length, pointer });
  } catch (err) {
    console.error("loadUndoRedoMeta error:", err);
    const snapshot = await buildSnapshot();
    history = [deepClone(snapshot)];
    pointer = 0;
  }
}

/**
 * saveUndoRedoMeta()
 * Зберігає history/pointer у MongoDB (meta).
 */
async function saveUndoRedoMeta() {
  try {
    const trimmedHistory = history.length > HISTORY_LIMIT
      ? history.slice(-HISTORY_LIMIT)
      : history;

    if (trimmedHistory !== history) {
      const overflow = history.length - trimmedHistory.length;
      history = trimmedHistory;
      pointer = Math.max(0, pointer - overflow);
      if (pointer >= history.length) pointer = history.length - 1;
    }

    await metaCollection.updateOne(
      { _id: "undoRedo" },
      { $set: { history, pointer, updatedAt: new Date() } },
      { upsert: true }
    );
  } catch (err) {
    console.error("saveUndoRedoMeta error:", err);
  }
}


function normalizeSnapshotEntry(data = {}) {
  if (data.type === "model") return normalizeModelData(data);
  return normalizeCreateData(data);
}

async function restoreSnapshot(snapshot = {}) {
  try {
    const currentDocs = await objectsCollection.find({}, { projection: { _id: 0, id: 1 } }).toArray();
    const currentIds = new Set(currentDocs.map(d => d.id));
    const nextIds = new Set(Object.keys(snapshot));

    const ops = [];

    // upsert усіх об'єктів зі snapshot
    for (const [id, data] of Object.entries(snapshot)) {
      ops.push({
        replaceOne: {
          filter: { id },
          replacement: { id, ...normalizeSnapshotEntry(data) },
          upsert: true
        }
      });
    }

    // видалити все, чого немає у snapshot
    for (const id of currentIds) {
      if (!nextIds.has(id)) {
        ops.push({
          deleteOne: { filter: { id } }
        });
      }
    }

    if (ops.length) {
      await objectsCollection.bulkWrite(ops);
    }
  } catch (err) {
    console.error("restoreSnapshot error:", err);
    throw err;
  }
}

async function pushCurrentSnapshotToHistory() {
  const snapshot = await buildSnapshot();

  // якщо перед цим був undo і тепер зробили нову дію — redo-гілка обрізається
  if (pointer < history.length - 1) {
    history = history.slice(0, pointer + 1);
  }

  history.push(deepClone(snapshot));

  if (history.length > HISTORY_LIMIT) {
    history = history.slice(-HISTORY_LIMIT);
  }

  pointer = history.length - 1;
  await saveUndoRedoMeta();
}

/**
 * applyOperation(op)
 * Застосовує операцію:
 * - пише/оновлює objects (snapshot)
 * - пише в operations (журнал)
 * - розсилає по WS
 */
async function applyOperation(op) {
  // додаємо версію (це мутація op)
  op.version = nextVersion();

  if (op.type === "create") {
    const data = normalizeCreateData(op.data);

    await objectsCollection.updateOne(
      { id: op.objId },
      { $set: { id: op.objId, ...data } },
      { upsert: true }
    );
  }

  if (op.type === "import_model") {
    const data = normalizeModelData(op.data);

    await objectsCollection.updateOne(
      { id: op.objId },
      { $set: { id: op.objId, ...data } },
      { upsert: true }
    );
  }

  if (op.type === "delete") {
    await objectsCollection.deleteOne({ id: op.objId });
  }

  if (op.type === "transform") {
    const after = normalizeTransformState(op.data?.after || op.data);
    await objectsCollection.updateOne(
      { id: op.objId },
      { $set: { position: after.position, rotation: after.rotation, scale: after.scale } }
    );
  }

  if (op.type === "color") {
    const after = op.data?.after || op.data || "#ffffff";
    await objectsCollection.updateOne({ id: op.objId }, { $set: { color: after } });
  }

  if (op.type === "rename") {
    const after = normalizeCustomName(op.data?.after);
    await objectsCollection.updateOne({ id: op.objId }, { $set: { customName: after } });
  }

  await operationsCollection.insertOne(op);

  // Розсилаємо всім (включно автору — це нормально для синхронізації)
  broadcast(op);
}

/**
 * buildSnapshot()
 * Збирає поточний стан сцени з objects.
 */
async function buildSnapshot() {
  const docs = await objectsCollection.find({}).toArray();
  const snapshot = {};

  for (const obj of docs) {
    snapshot[obj.id] = {
      type: obj.type,
      fileId: obj.fileId || "",
      position: obj.position || { x: 0, y: 0, z: 0 },
      rotation: obj.rotation || { x: 0, y: 0, z: 0 },
      scale: obj.scale || { x: 1, y: 1, z: 1 },
      color: obj.color || "#ffffff",
      customName: normalizeCustomName(obj.customName),
      url: obj.url || (obj.fileId ? `/models/${obj.fileId}` : "")
    };
  }

  return snapshot;
}

/**
 * sendSnapshot(ws)
 * Відправляє snapshot одному клієнту.
 */
async function sendSnapshot(ws) {
  const snapshot = await buildSnapshot();
  ws.send(JSON.stringify({ type: "snapshot", data: snapshot }));
}

/**
 * broadcastSnapshot()
 * Розсилає snapshot всім клієнтам.
 * Використовується після Undo/Redo, щоб вирівняти стан у всіх.
 */
async function broadcastSnapshot() {
  const snapshot = await buildSnapshot();
  broadcast({ type: "snapshot", data: snapshot });
}

/* =========================================================
   5) WebSocket: підключення/обробка повідомлень
   ========================================================= */

await loadUndoRedoMeta();

wss.on("connection", async (ws, req) => {
  ws.clientId = `ws_${++wsClientSeq}`;
  ws.clientIp = parseClientIp(req);
  ws.clientUserAgent = parseClientUserAgent(req);
  ws.isAlive = true;
  ws.missedPongs = 0;

  console.log(`New WS client connected ${formatWsClientLabel(ws)} ua=${ws.clientUserAgent}`);

  ws.on("pong", wsHeartbeat);

  // 1) даємо повний стан
  await sendSnapshot(ws);

  ws.on("message", async (raw) => {
    let op;
    try {
      op = JSON.parse(String(raw));
    } catch {
      return;
    }

    try {
      if (op.type === "client_ping") {
        ws.isAlive = true;
        ws.missedPongs = 0;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "client_pong", ts: op.ts || Date.now(), serverTs: Date.now() }));
        }
        return;
      }

      /* -------- LIVE PREVIEW (НЕ в історію) -------- */
      if (op.type === "transform_preview") {
        broadcast(op);
        return;
      }

      /* ---------------- UNDO ---------------- */
      if (op.type === "undo_request") {
        if (pointer <= 0) return;

        pointer -= 1;
        await restoreSnapshot(history[pointer]);
        await saveUndoRedoMeta();
        await broadcastSnapshot();
        return;
      }

      /* ---------------- REDO ---------------- */
      if (op.type === "redo_request") {
        if (pointer >= history.length - 1) return;

        pointer += 1;
        await restoreSnapshot(history[pointer]);
        await saveUndoRedoMeta();
        await broadcastSnapshot();
        return;
      }

      /* ------ Операції, що пишуться в history ------ */
      const isHistoryOp = ["create", "delete", "transform", "color", "rename", "import_model"].includes(op.type);
      if (!isHistoryOp) return;

      await applyOperation(op);
      await pushCurrentSnapshotToHistory();

    } catch (err) {
      console.error("WS message handling error:", err);
    }
  });

  ws.on("close", (code, reasonBuffer) => {
    const reason = reasonBuffer?.toString?.() || "";
    console.log(`WS client disconnected code=${code} reason=${reason}`);
  });
  ws.on("error", (err) => console.error("WS client error:", err?.stack || err));
});