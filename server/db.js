/* =========================================================
   ІМПОРТИ
   ========================================================= */
// Цей файл відповідає за підключення до MongoDB,
// надання колекцій та GridFS bucket для зберігання GLB/GLTF.
import { MongoClient, GridFSBucket } from "mongodb";

/* =========================================================
   1. НАЛАШТУВАННЯ ПІДКЛЮЧЕННЯ
   ========================================================= */

// URI локальної MongoDB
const uri = process.env.MONGO_URI || "mongodb://localhost:27017";

// ПЕРЕВІРКА ВХОДУ
// Створюємо клієнт
const client = new MongoClient(uri);

// Тут зберігатиметься активна база після підключення
let db;

// GridFS bucket для моделей
let modelsBucket;

/* =========================================================
   2. ПІДКЛЮЧЕННЯ ДО БАЗИ
   ========================================================= */

/**
 * connectDB()
 * ------------------------------------------
 * Підключається до MongoDB і відкриває базу "collab3d".
 * Також ініціалізує GridFS bucket "models".
 */
export async function connectDB() {
  try {
    await client.connect();

    db = client.db("collab3d");
    modelsBucket = new GridFSBucket(db, { bucketName: "models" });

    console.log("MongoDB connected");
  } catch (err) {
    console.error("MongoDB connection error:", err);
    throw err;
  }
}

/* =========================================================
   3. ОТРИМАННЯ КОЛЕКЦІЙ / DB / BUCKET
   ========================================================= */

export function getCollection(name) {
  if (!db) {
    throw new Error("DB not connected");
  }

  return db.collection(name);
}

export function getDB() {
  if (!db) {
    throw new Error("DB not connected");
  }

  return db;
}

export function getModelsBucket() {
  if (!modelsBucket) {
    throw new Error("GridFS bucket not initialized");
  }

  return modelsBucket;
}

/* =========================================================
   4. КОРЕКТНЕ ЗАКРИТТЯ ПІДКЛЮЧЕННЯ
   ========================================================= */

export async function closeDB() {
  try {
    await client.close();
    console.log("MongoDB connection closed");
  } catch (err) {
    console.error("MongoDB close error:", err);
  }
}
