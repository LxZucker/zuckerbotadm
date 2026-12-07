const path = require("path");
const dotenv = require("dotenv");

dotenv.config({ path: "/home/zucker/zuckerbots-api/.env" });
dotenv.config({ path: path.join(__dirname, ".env") });

const express = require("express");
const helmet = require("helmet");
const multer = require("multer");

const app = express();

app.use(helmet());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

app.post("/efi-webhook/pix", async (req, res) => {
  if (req.get("X-SSL-Client-Verify") !== "SUCCESS") {
    return res.status(403).json({ success: false });
  }

  try {
    const pix = require("./backend/pix");
    const result = await pix.processWebhook(req);
    return res.status(200).json(result);
  } catch (error) {
    console.error("[EFI WEBHOOK]", error.message);
    return res.status(error.status || 500).json({
      success: false,
      error: error.status === 403 ? "Acesso negado." : "Falha ao processar webhook."
    });
  }
});


const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
    files: 1,
    fields: 10,
    fieldSize: 64 * 1024
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", async (req, res) => {
  try {
    const db = require("./db");
    const result = await db.query(
      "SELECT current_database() AS database"
    );

    res.json({
      success: true,
      database: result.rows[0].database
    });
  } catch (error) {
    console.error("[ADMIN HEALTH]", error.message);

    res.status(500).json({
      success: false,
      error: "Falha na conexão com o banco."
    });
  }
});

app.all("/api/admin", (req, res, next) => {
  upload.single("file")(req, res, error => {
    if (error) {
      console.error("[ADMIN UPLOAD]", error.message);

      return res.status(
        error instanceof multer.MulterError ? 400 : 500
      ).json({
        success: false,
        error: error.code === "LIMIT_FILE_SIZE"
          ? "Arquivo maior que o limite de 50 MB."
          : "Falha ao receber o arquivo."
      });
    }

    next();
  });
}, async (req, res) => {
  try {
    const adminHandler = require("./backend/admin");
    await adminHandler(req, res);
  } catch (error) {
    console.error("[ADMIN API]", error);

    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: "Erro interno na API administrativa."
      });
    }
  }
});

const PORT = Number(process.env.ADMIN_PORT || 40593);

app.listen(PORT, "127.0.0.1", () => {
  console.log(`[ADMIN] Servidor ativo na porta ${PORT}`);
});
