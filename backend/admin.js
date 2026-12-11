
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const db = require("../db");
const {
  getAccountAccessById,
  updateAccountControl
} = require("../account-access");

const STORAGE_ROOT = "/home/zucker/zuckerbotadm-storage";
const RELEASES_DIR = path.join(STORAGE_ROOT, "releases");
const CORE_DIR = path.join(STORAGE_ROOT, "core");
const MAX_RELEASE_SIZE = 50 * 1024 * 1024;
const MAX_CORE_SIZE = 2 * 1024 * 1024;

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function sign(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function getCookie(req, name) {
  for (const item of String(req.headers.cookie || "").split(";")) {
    const i = item.indexOf("=");
    if (i < 0) continue;
    if (item.slice(0, i).trim() === name) {
      return item.slice(i + 1).trim();
    }
  }
  return null;
}

function verifySession(req, secret) {
  const session = getCookie(req, "zucker_admin");
  if (!session) return null;

  const parts = session.split(".");
  if (parts.length !== 2) return null;

  const [payload, signature] = parts;
  if (!safeEqual(signature, sign(payload, secret))) return null;

  try {
    const data = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );

    if (
      !data.user ||
      !data.exp ||
      data.exp < Date.now() ||
      data.user !== process.env.ADMIN_USERNAME
    ) return null;

    return data;
  } catch {
    return null;
  }
}

function safeCorePath(value) {
  if (typeof value !== "string") return null;

  const filePath = value.trim();

  if (
    !filePath ||
    filePath.length > 180 ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    !/^[a-zA-Z0-9._/-]+$/.test(filePath)
  ) return null;

  const parts = filePath.split("/");
  if (parts.some(p => !p || p === "." || p === "..")) return null;

  const allowed = [
    ".js", ".cjs", ".mjs", ".json",
    ".html", ".css", ".md", ".txt"
  ];

  const ext = path.extname(filePath).toLowerCase();
  return allowed.includes(ext) ? filePath : null;
}

function safeReleasePath(version, storagePath) {
  return (
    typeof version === "string" &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    typeof storagePath === "string" &&
    new RegExp(
      `^releases/${version}/[a-f0-9-]{36}\\.zip$`,
      "i"
    ).test(storagePath)
  );
}

function releaseDiskPath(storagePath) {
  if (!/^releases\/\d+\.\d+\.\d+\/[a-f0-9-]{36}\.zip$/i.test(storagePath)) {
    throw new Error("Caminho do pacote inválido.");
  }

  return path.join(STORAGE_ROOT, storagePath);
}

function coreDiskPath(filePath) {
  const safe = safeCorePath(filePath);
  if (!safe) throw new Error("Caminho do núcleo inválido.");
  return path.join(CORE_DIR, safe);
}

async function ensureStorage() {
  await fs.promises.mkdir(RELEASES_DIR, { recursive: true });
  await fs.promises.mkdir(CORE_DIR, { recursive: true });
}

function getUploadedBuffer(req, maxSize) {
  const file = req.file;

  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw new Error("Nenhum arquivo foi enviado.");
  }

  if (!file.buffer.length || file.buffer.length > maxSize) {
    throw new Error("Tamanho do arquivo inválido.");
  }

  return file.buffer;
}

function verifyZip(buffer) {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b
  );
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function saveReleaseFile(version, buffer) {
  if (!verifyZip(buffer)) {
    throw new Error("O arquivo enviado não possui uma assinatura ZIP válida.");
  }

  const storagePath =
    `releases/${version}/${crypto.randomUUID()}.zip`;

  const destination = releaseDiskPath(storagePath);

  await fs.promises.mkdir(path.dirname(destination), {
    recursive: true
  });

  await fs.promises.writeFile(destination, buffer, { flag: "wx" });

  return {
    storagePath,
    packageSize: buffer.length,
    sha256: sha256(buffer)
  };
}

async function getReleaseFile(release) {
  if (!safeReleasePath(release.version, release.storage_path)) {
    throw new Error("Caminho do pacote inválido.");
  }

  const filePath = releaseDiskPath(release.storage_path);
  const buffer = await fs.promises.readFile(filePath);

  if (
    buffer.length !== Number(release.package_size) ||
    sha256(buffer) !== String(release.sha256 || "").toLowerCase() ||
    !verifyZip(buffer)
  ) {
    throw new Error("O pacote armazenado não passou na verificação de integridade.");
  }

  return buffer;
}

async function getAccountName(userId) {
  const result = await db.query(
    "SELECT username FROM accounts WHERE id = $1 LIMIT 1",
    [userId]
  );

  return result.rows[0]?.username || "Conta não identificada";
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  const secret = process.env.ADMIN_SESSION_SECRET;

  if (!secret || secret.length < 32) {
    return res.status(500).json({
      error: "Chave de sessão não configurada."
    });
  }

  const action = req.query?.action || req.body?.action;

  // LOGIN
  if (action === "login" && req.method === "POST") {
    const username = req.body?.username;
    const password = req.body?.password;

    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      username.length > 100 ||
      password.length > 200
    ) {
      return res.status(400).json({
        error: "Preencha usuário e senha corretamente."
      });
    }

    if (
      !safeEqual(username, process.env.ADMIN_USERNAME || "") ||
      !safeEqual(password, process.env.ADMIN_PASSWORD || "")
    ) {
      return res.status(401).json({
        error: "Usuário ou senha incorretos."
      });
    }

    const payload = Buffer.from(JSON.stringify({
      user: username,
      exp: Date.now() + 8 * 60 * 60 * 1000
    })).toString("base64url");

    res.setHeader(
      "Set-Cookie",
      `zucker_admin=${payload}.${sign(payload, secret)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`
    );

    return res.status(200).json({ success: true });
  }

  // DOWNLOAD TEMPORÁRIO ASSINADO
  if (action === "download_release" && req.method === "GET") {
    try {
      const parts = String(req.query?.token || "").split(".");
      if (parts.length !== 2) return res.status(401).json({error:"Link inválido."});
      const [payload, signature] = parts;
      if (!safeEqual(signature, sign(payload, secret)))
        return res.status(401).json({error:"Assinatura inválida."});
      const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!data.exp || data.exp < Date.now() ||
          !safeReleasePath(data.version, data.storagePath) ||
          !/^[a-f0-9]{64}$/i.test(String(data.sha256 || "")) ||
          !Number.isSafeInteger(data.packageSize) ||
          data.packageSize < 1 || data.packageSize > MAX_RELEASE_SIZE)
        return res.status(401).json({error:"Link expirado ou inválido."});
      const buffer = await getReleaseFile({
        version:data.version, storage_path:data.storagePath,
        sha256:data.sha256, package_size:data.packageSize
      });
      res.setHeader("Content-Type","application/zip");
      res.setHeader("Content-Length",String(buffer.length));
      res.setHeader("Content-Disposition",`attachment; filename="zuckerbots-${data.version}.zip"`);
      res.setHeader("Cache-Control","no-store");
      return res.status(200).end(buffer);
    } catch (error) {
      console.error("[RELEASE DOWNLOAD]",error.message);
      return res.status(400).json({error:"Não foi possível validar o pacote."});
    }
  }

  // AUTENTICAÇÃO
  if (action === "auth" && req.method === "GET") {
    const session = verifySession(req, secret);

    if (!session) {
      return res.status(401).json({ authenticated: false });
    }

    return res.status(200).json({
      authenticated: true,
      user: session.user
    });
  }

  // LOGOUT
  if (action === "logout" && req.method === "POST") {
    res.setHeader(
      "Set-Cookie",
      "zucker_admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"
    );

    return res.status(200).json({ success: true });
  }

  // PROTEGER DEMAIS OPERAÇÕES
  const session = verifySession(req, secret);

  if (!session) {
    return res.status(401).json({
      error: "Acesso não autorizado."
    });
  }

  try {
    await ensureStorage();

    // TESTE DE CONEXÃO
    if (
      (action === "supabase_test" || action === "server_test") &&
      req.method === "GET"
    ) {
      const result = await db.query(
        "SELECT current_database() AS database"
      );

      return res.status(200).json({
        success: true,
        message: "Conexão com PostgreSQL estabelecida!",
        database: result.rows[0].database
      });
    }

    // HISTÓRICO DE VALIDADE
    if (action === "list_validity_history" && req.method === "GET") {
      const result = await db.query(`
        SELECT
          h.id,
          h.user_id,
          COALESCE(h.details->>'account_name', a.username, 'Conta não identificada') AS account_name,
          COALESCE(h.details->>'event_type', h.action) AS event_type,
          h.days_added,
          h.previous_valid_until,
          h.new_valid_until,
          h.created_at
        FROM account_validity_history h
        LEFT JOIN accounts a ON a.id = h.user_id
        ORDER BY h.created_at DESC
        LIMIT 2000
      `);

      return res.status(200).json({
        success: true,
        history: result.rows
      });
    }

    // LISTAR VERSÕES
    if (action === "list_releases" && req.method === "GET") {
      const result = await db.query(`
        SELECT
          id, version, status, created_at,
          release_notes, changelog, package_size,
          sha256, storage_path, published_at
        FROM bot_releases
        ORDER BY created_at DESC
      `);

      return res.status(200).json({
        success: true,
        releases: result.rows
      });
      }
                  
    // UPLOAD DE PACOTE ZIP
    if (action === "create_upload" && req.method === "POST") {
      const version = String(req.body?.version || "");

      if (!/^\d+\.\d+\.\d+$/.test(version)) {
        return res.status(400).json({
          error: "Versão inválida. Use X.Y.Z."
        });
      }

      const buffer = getUploadedBuffer(req, MAX_RELEASE_SIZE);

      if (!verifyZip(buffer)) {
        return res.status(400).json({
          error: "O arquivo enviado não é um ZIP válido."
        });
      }

      const uploaded = await saveReleaseFile(version, buffer);

      return res.status(200).json({
        success: true,
        storagePath: uploaded.storagePath,
        packageSize: uploaded.packageSize,
        sha256: uploaded.sha256
      });
    }

    // SALVAR RASCUNHO
    if (action === "save_release" && req.method === "POST") {
      const version = String(req.body?.version || "");
      const storagePath = String(req.body?.storagePath || "");
      const packageSize = Number(req.body?.packageSize);
      const changelog = String(req.body?.changelog || "");

      if (!/^\d+\.\d+\.\d+$/.test(version)) {
        return res.status(400).json({ error: "Versão inválida." });
      }

      if (!safeReleasePath(version, storagePath)) {
        return res.status(400).json({ error: "Arquivo inválido." });
      }

      if (
        !Number.isSafeInteger(packageSize) ||
        packageSize < 1 ||
        packageSize > MAX_RELEASE_SIZE
      ) {
        return res.status(400).json({
          error: "Tamanho do arquivo inválido."
        });
      }

      const filePath = releaseDiskPath(storagePath);
      const buffer = await fs.promises.readFile(filePath);

      if (
        buffer.length !== packageSize ||
        !verifyZip(buffer)
      ) {
        return res.status(400).json({
          error: "O pacote enviado não passou na verificação."
        });
      }

      const digest = sha256(buffer);

      const result = await db.query(`
        INSERT INTO bot_releases
          (version, status, storage_path, sha256, package_size,
           release_notes, changelog, created_at)
        VALUES ($1, 'draft', $2, $3, $4, $5, $5, NOW())
        RETURNING *
      `, [
        version,
        storagePath,
        digest,
        packageSize,
        changelog
      ]);

      return res.status(200).json({
        success: true,
        release: result.rows[0]
      });
    }

    // PUBLICAR VERSÃO
    if (action === "publish_release" && req.method === "POST") {
      const id = String(req.body?.id || "");

      const lookup = await db.query(
        "SELECT * FROM bot_releases WHERE id = $1 LIMIT 1",
        [id]
      );

      const release = lookup.rows[0];

      if (!release) {
        return res.status(404).json({
          error: "Versão não encontrada."
        });
      }

      if (!/^\d+\.\d+\.\d+$/.test(String(release.version))) {
        return res.status(400).json({
          error: "Número de versão inválido."
        });
      }

      await getReleaseFile(release);

      const result = await db.query(`
        UPDATE bot_releases
        SET status = 'published',
            published_at = NOW()
        WHERE id = $1
        RETURNING *
      `, [id]);

      return res.status(200).json({
        success: true,
        message: `Versão ${release.version} validada e publicada para os agentes.`,
        release: result.rows[0]
      });
    }

    // APAGAR RASCUNHO
    if (action === "delete_release" && req.method === "POST") {
      const id = String(req.body?.id || "");

      const lookup = await db.query(
        "SELECT * FROM bot_releases WHERE id = $1 LIMIT 1",
        [id]
      );

      const release = lookup.rows[0];

      if (!release) {
        return res.status(404).json({
          error: "Versão não encontrada."
        });
      }

      if (release.status !== "draft") {
        return res.status(400).json({
          error: "Somente rascunhos podem ser apagados."
        });
      }

      if (safeReleasePath(release.version, release.storage_path)) {
        await fs.promises.unlink(
          releaseDiskPath(release.storage_path)
        ).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
      }

      await db.query(
        "DELETE FROM bot_releases WHERE id = $1 AND status = 'draft'",
        [id]
      );

      return res.status(200).json({
        success: true,
        message: "Rascunho apagado com sucesso."
      });
    }

    // LISTAR ARQUIVOS DO NÚCLEO
    if (action === "list_core_files" && req.method === "GET") {
      const result = await db.query(`
        SELECT id, name, storage_path, sha256, file_size, created_at
        FROM bot_core_files
        ORDER BY storage_path ASC
      `);

      return res.status(200).json({
        success: true,
        files: result.rows
      });
    }

    // UPLOAD DE ARQUIVO DO NÚCLEO
    if (action === "create_core_upload" && req.method === "POST") {
      const safePath = safeCorePath(req.body?.filePath);

      if (!safePath) {
        return res.status(400).json({
          error: "Caminho inválido."
        });
      }

      const buffer = getUploadedBuffer(req, MAX_CORE_SIZE);
      const destination = coreDiskPath(safePath);

      await fs.promises.mkdir(path.dirname(destination), {
        recursive: true
      });

      await fs.promises.writeFile(destination, buffer);

      const storagePath = `core/${safePath}`;
      const digest = sha256(buffer);

      await db.query(`
        INSERT INTO bot_core_files
          (name, storage_path, sha256, file_size, created_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (storage_path)
        DO UPDATE SET
          name = EXCLUDED.name,
          sha256 = EXCLUDED.sha256,
          file_size = EXCLUDED.file_size,
          created_at = NOW()
      `, [
        path.basename(safePath),
        storagePath,
        digest,
        buffer.length
      ]);

      return res.status(200).json({
        success: true,
        storagePath
      });
    }

    // APAGAR ARQUIVO DO NÚCLEO
    if (action === "delete_core_file" && req.method === "POST") {
      const storagePath = String(req.body?.storagePath || "");

      if (!storagePath.startsWith("core/")) {
        return res.status(400).json({
          error: "Caminho inválido."
        });
      }

      const safePath = safeCorePath(
        storagePath.slice("core/".length)
      );

      if (!safePath) {
        return res.status(400).json({
          error: "Caminho inválido."
        });
      }

      const destination = coreDiskPath(safePath);

      await fs.promises.unlink(destination).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });

      await db.query(
        "DELETE FROM bot_core_files WHERE storage_path = $1",
        [storagePath]
      );

      return res.status(200).json({ success: true });
    }
      
    // ADICIONAR OU RENOVAR VALIDADE
    if (action === "set_validity" && req.method === "POST") {
      const userId = String(req.body?.userId || "");
      const days = Number(req.body?.days);

      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        return res.status(400).json({ error: "Conta inválida." });
      }

      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        return res.status(400).json({
          error: "Informe uma quantidade entre 1 e 3650 dias."
        });
      }

      const access = await getAccountAccessById(userId);
      const now = Date.now();
      const previous = access.validityUntil || null;
      const previousTime = previous ? new Date(previous).getTime() : 0;
      const baseTime = previousTime > now ? previousTime : now;
      const validUntil = new Date(
        baseTime + days * 86400000
      ).toISOString();

      const renewalCount = access.validityRenewalCount + 1;

      const updated = await updateAccountControl(userId, {
        zucker_valid_until: validUntil,
        zucker_validity_type: "paid",
        zucker_validity_updated_at: new Date(now).toISOString(),
        zucker_validity_last_renewed_at: new Date(now).toISOString(),
        zucker_validity_renewal_count: renewalCount
      });

      const accountName = access.metadata.username || "Conta não identificada";

      let historySaved = false;

      try {
        await db.query(`
          INSERT INTO account_validity_history
            (user_id, action, validity_type, previous_valid_until,
             new_valid_until, days_added, details, created_at)
          VALUES ($1, 'validity_added', 'paid', $2, $3, $4, $5, NOW())
        `, [
          userId,
          previous,
          updated.validityUntil,
          days,
          JSON.stringify({
            account_name: accountName,
            event_type: "validity_added"
          })
        ]);

        historySaved = true;
      } catch (error) {
        console.error("[VALIDITY HISTORY]", error.message);
      }

      return res.status(200).json({
        success: true,
        valid_until: updated.validityUntil,
        days_added: days,
        validity_type: "paid",
        renewal_count: updated.validityRenewalCount,
        history_saved: historySaved
      });
    }

    // SUSPENDER OU LIBERAR CONTA
    if (
      (action === "suspend_user" || action === "unsuspend_user") &&
      req.method === "POST"
    ) {
      const userId = String(req.body?.userId || "");
      const minutes = Number(req.body?.minutes);
      const reason = String(req.body?.reason || "").trim();

      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        return res.status(400).json({ error: "Conta inválida." });
      }

      if (
        action === "suspend_user" &&
        (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200)
      ) {
        return res.status(400).json({
          error: "Duração da suspensão inválida."
    });
      }

      if (action === "suspend_user" && !reason) {
        return res.status(400).json({
          error: "Informe o motivo da suspensão."
        });
      }

      if (reason.length > 500) {
        return res.status(400).json({
          error: "Motivo muito longo."
        });
      }

      const now = new Date();

      const updates = action === "suspend_user"
        ? {
            zucker_suspended_until: new Date(
              now.getTime() + minutes * 60000
            ).toISOString(),
            zucker_suspended_at: now.toISOString(),
            zucker_suspension_reason: reason
          }
        : {
            zucker_suspended_until: null,
            zucker_suspended_at: null,
            zucker_suspension_reason: null
          };

      const access = await updateAccountControl(userId, updates);

      return res.status(200).json({
        success: true,
        suspended: access.suspended,
        suspended_until: access.suspendedUntil,
        reason: access.suspensionReason
      });
    }

    // EXCLUIR CONTA
    if (action === "delete_account" && req.method === "POST") {
      const userId = String(req.body?.userId || "");

      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        return res.status(400).json({
          error: "ID da conta inválido."
        });
      }

      const result = await db.query(
        "DELETE FROM accounts WHERE id = $1 RETURNING id",
        [userId]
      );

      if (!result.rowCount) {
        return res.status(404).json({
          error: "Conta não encontrada."
        });
      }

      return res.status(200).json({
        success: true,
        message: "Conta e dados vinculados excluídos com sucesso."
      });
    }

    // LISTAR CONTAS
    if (action === "list_accounts" && req.method === "GET") {
      const result = await db.query(`
        SELECT
          a.id,
          a.username,
          a.role,
          a.status,
          a.created_at,
          a.zucker_valid_until,
          a.zucker_validity_type,
          a.zucker_validity_renewal_count,
          a.zucker_validity_trial_granted_at,
          a.zucker_suspended_until,
          a.zucker_suspension_reason,
          s.owner_number
        FROM accounts a
        LEFT JOIN bot_settings s ON s.user_id = a.id
        ORDER BY a.created_at DESC
      `);

      const accounts = result.rows.map(user => {
        const access = require("../account-access").evaluateAccess({
          zucker_valid_until: user.zucker_valid_until,
          zucker_validity_type: user.zucker_validity_type,
          zucker_validity_renewal_count: user.zucker_validity_renewal_count,
          zucker_validity_trial_granted_at: user.zucker_validity_trial_granted_at,
          zucker_suspended_until: user.zucker_suspended_until,
          zucker_suspension_reason: user.zucker_suspension_reason
        });

        return {
          user_id: user.id,
          account_name: user.username || "Não identificado",
          email: null,
          owner_number: user.owner_number
            ? String(user.owner_number).replace(/\D/g, "")
            : null,
          created_at: user.created_at,
          valid_until: access.validityUntil,
          validity_type: access.validityType,
          validity_remaining_ms: access.validityRemainingMs,
          validity_expired: access.validityExpired,
          renewal_count: access.validityRenewalCount,
          trial_granted_at: access.trialGrantedAt,
          suspended: access.suspended,
          suspended_until: access.suspendedUntil,
          suspension_reason: access.suspensionReason
        };
      });

      return res.status(200).json({
        success: true,
        accounts
      });
    }

    // RELATÓRIOS DE ATUALIZAÇÃO
    if (action === "list_update_reports" && req.method === "GET") {
      const result = await db.query(`
        SELECT
          id, user_id, device_id, version,
          status, message, created_at
        FROM bot_update_events
        ORDER BY created_at DESC
        LIMIT 100
      `);

      return res.status(200).json({
        success: true,
        reports: result.rows
      });
    }

    // FORÇAR DESVINCULAÇÃO
    if (action === "force_unlink_device" && req.method === "POST") {
      const deviceId = String(req.body?.deviceId || "");
      const userId = String(req.body?.userId || "");

      if (
        !/^[0-9a-f-]{36}$/i.test(deviceId) ||
        !/^[0-9a-f-]{36}$/i.test(userId)
      ) {
        return res.status(400).json({
          error: "Conta ou dispositivo inválido."
        });
      }

      const result = await db.query(`
        UPDATE devices
        SET agent_token_hash = NULL,
            whatsapp_connected = FALSE,
            updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        RETURNING id
      `, [deviceId, userId]);

      if (!result.rowCount) {
        return res.status(404).json({
          error: "Dispositivo não encontrado nesta conta."
        });
      }

      return res.status(200).json({
        success: true,
        message: "Dispositivo desvinculado e autorização revogada."
      });
    }

    // LISTAR DISPOSITIVOS
    if (action === "list_devices" && req.method === "GET") {
      const result = await db.query(`
        SELECT
          d.id,
          d.user_id,
          d.device_name,
          d.status,
          d.last_seen,
          d.whatsapp_connected,
          a.username AS account_name,
          a.zucker_valid_until,
          a.zucker_validity_type,
          a.zucker_validity_renewal_count,
          a.zucker_validity_trial_granted_at,
          a.zucker_suspended_until,
          a.zucker_suspension_reason,
          (
            SELECT p.phone_number
            FROM whatsapp_pairing p
            WHERE p.device_id = d.id
            ORDER BY p.created_at DESC
            LIMIT 1
          ) AS whatsapp_number
        FROM devices d
        LEFT JOIN accounts a ON a.id = d.user_id
        ORDER BY d.last_seen DESC NULLS LAST
      `);

      const evaluateAccess =
        require("../account-access").evaluateAccess;

      const devices = result.rows.map(device => {
        const access = evaluateAccess({
          zucker_valid_until: device.zucker_valid_until,
          zucker_validity_type: device.zucker_validity_type,
          zucker_validity_renewal_count: device.zucker_validity_renewal_count,
          zucker_validity_trial_granted_at: device.zucker_validity_trial_granted_at,
          zucker_suspended_until: device.zucker_suspended_until,
          zucker_suspension_reason: device.zucker_suspension_reason
        });

        return {
          id: device.id,
          user_id: device.user_id,
          device_name: device.device_name,
          status: device.status,
          last_seen: device.last_seen,
          whatsapp_connected: device.whatsapp_connected,
          whatsapp_number: device.whatsapp_number,
          account_name: device.account_name || "Não identificado",
          suspended: access.suspended,
          suspended_until: access.suspendedUntil,
          suspension_remaining_ms: access.suspensionRemainingMs,
          suspension_reason: access.suspensionReason,
          valid_until: access.validityUntil,
          validity_type: access.validityType,
          validity_remaining_ms: access.validityRemainingMs,
          validity_expired: access.validityExpired,
          renewal_count: access.validityRenewalCount,
          trial_granted_at: access.trialGrantedAt
        };
      });

      return res.status(200).json({
        success: true,
        devices
      });
    }


    // CRIAR COBRANÇA PIX EFÍ
    if (action === "create_pix_charge" && req.method === "POST") {
      const { phone, customer_name, plan, accounts } = req.body || {};
      const plans = {
        weekly: { days: 7, amount: 13 },
        monthly: { days: 30, amount: 30 },
        hosted: { days: 30, amount: 35 },
        test: { days: 1, amount: 1 }
      };
      const selected = plans[String(plan || "")];
      if (!selected) {
        return res.status(400).json({ error: "Plano inválido." });
      }
      const digits = String(phone || "").replace(/\D/g, "");
      if (digits.length < 10 || digits.length > 15) {
        return res.status(400).json({ error: "Telefone inválido." });
      }
      if (!Array.isArray(accounts) || !accounts.length || accounts.length > 20) {
        return res.status(400).json({ error: "Contas inválidas." });
      }
      const requestedIds = accounts.map(account =>
        String(account.user_id || account.id || "").toLowerCase()
      );

      if (requestedIds.some(uid => !/^[0-9a-f-]{36}$/i.test(uid))) {
        return res.status(400).json({ error: "ID de conta inválido." });
      }

      if (new Set(requestedIds).size !== requestedIds.length) {
        return res.status(400).json({ error: "Contas duplicadas." });
      }

      // Confere se todas as contas existem.
      const existingAccounts = await db.query(
        "SELECT id FROM accounts WHERE id = ANY($1::uuid[])",
        [requestedIds]
      );
      const existingIds = new Set(existingAccounts.rows.map(row => String(row.id).toLowerCase()));

      if (requestedIds.some(uid => !existingIds.has(uid))) {
        return res.status(404).json({ error: "Uma ou mais contas nao foram encontradas." });
      }

      // Somente a contratacao nova pode pagar por uma conta nao vinculada.
      const allowUnlinkedAccount = req.body?.allow_unlinked_account === true;

      if (!allowUnlinkedAccount) {
        function phoneVariants(value) {
          let d = String(value || "").replace(/\D/g, "");
          if (d.startsWith("55") && d.length > 13) d = d.slice(0, 13);
          if (!d.startsWith("55") && d.length > 11) d = d.slice(-11);
          const variants = new Set([d]);

          if (d.startsWith("55") && d.length >= 12) variants.add(d.slice(2));
          else if (d.length === 10 || d.length === 11) variants.add("55" + d);

          for (const v of [...variants]) {
            if (v.length === 11 && v[2] === "9") variants.add(v.slice(0, 2) + v.slice(3));
            if (v.length === 13 && v.startsWith("55") && v[4] === "9") variants.add(v.slice(0, 4) + v.slice(5));
            if (v.length === 10) variants.add(v.slice(0, 2) + "9" + v.slice(2));
            if (v.length === 12 && v.startsWith("55")) variants.add(v.slice(0, 4) + "9" + v.slice(4));
          }

          return [...variants].filter(v => v.length >= 10);
        }

        const variants = phoneVariants(digits);
        const ownership = await db.query(`
          SELECT DISTINCT a.id
          FROM accounts a
          WHERE
            EXISTS (
              SELECT 1 FROM bot_settings s
              WHERE s.user_id = a.id
                AND regexp_replace(COALESCE(s.owner_number, ''), '[^0-9]', '', 'g') = ANY($1::text[])
            )
            OR EXISTS (
              SELECT 1
              FROM devices d
              JOIN LATERAL (
                SELECT p.phone_number
                FROM whatsapp_pairing p
                WHERE p.device_id = d.id
                ORDER BY p.created_at DESC
                LIMIT 1
              ) p ON TRUE
              WHERE d.user_id = a.id
                AND regexp_replace(COALESCE(p.phone_number, ''), '[^0-9]', '', 'g') = ANY($1::text[])
            )
        `, [variants]);

        const allowedIds = new Set(ownership.rows.map(row => String(row.id).toLowerCase()));

        if (requestedIds.some(uid => !allowedIds.has(uid))) {
          return res.status(403).json({
            error: "Uma ou mais contas nao pertencem a este telefone."
          });
        }
      }

      const pix = require("./pix");
      const result = await pix.createCharge({
        phone: digits,
        customerName: customer_name,
        plan,
        days: selected.days,
        amount: selected.amount,
        accounts
      });
      return res.status(200).json({ success: true, payment: result });
    }

    // NOTIFICAÇÕES DE PAGAMENTO PENDENTES
    if (action === "pix_pending_notifications" && req.method === "GET") {
      const rows = await require("./pix").pendingNotifications();
      return res.status(200).json({ success: true, notifications: rows });
    }

    // MARCAR NOTIFICAÇÃO COMO ENVIADA
    if (action === "pix_mark_notification_sent" && req.method === "POST") {
      const id = String(req.body?.id || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return res.status(400).json({ error: "ID de notificação inválido." });
      }
      const recipient = String(req.body?.recipient || "");
      if (!["owner", "customer"].includes(recipient)) {
        return res.status(400).json({ error: "Destinat�rio inv�lido." });
      }
      const claimed = await require("./pix").markNotificationRecipientSent(id, recipient);
      return res.status(200).json({ success: true, claimed });
    }

    if (action === "wallet_withdrawals_list" && req.method === "GET") {
      const result = await db.query(`
        SELECT w.id, w.user_id, w.amount, w.pix_holder, w.status,
               w.requested_at, w.pix_key_ciphertext, w.pix_key_iv,
               w.pix_key_tag, a.username
        FROM wallet_withdrawals w
        LEFT JOIN accounts a ON a.id = w.user_id
        WHERE w.status = 'pending'
        ORDER BY w.requested_at ASC
      `);

      const key = String(process.env.WALLET_PIX_ENCRYPTION_KEY || "");
      if (!/^[a-fA-F0-9]{64}$/.test(key)) {
        throw new Error("Wallet encryption key is not configured.");
      }

      const withdrawals = result.rows.map(row => {
        if (!row.pix_key_ciphertext || !row.pix_key_iv || !row.pix_key_tag) {
          throw new Error("Incomplete Pix data for withdrawal " + row.id);
        }
        const decipher = crypto.createDecipheriv(
          "aes-256-gcm", Buffer.from(key, "hex"),
          Buffer.from(row.pix_key_iv, "base64")
        );
        decipher.setAuthTag(Buffer.from(row.pix_key_tag, "base64"));
        const pixKey = Buffer.concat([
          decipher.update(Buffer.from(row.pix_key_ciphertext, "base64")),
          decipher.final()
        ]).toString("utf8");

        const grossCents = Math.round(Number(row.amount) * 100);
        const platformFeeCents = Math.round(grossCents * 0.002);
        const efiFeeCents = Math.round(grossCents * 0.0119);
        const netCents = Math.max(0, grossCents - platformFeeCents - efiFeeCents);

        return {
          id: row.id, user_id: row.user_id,
          username: row.username || "Unknown account",
          amount: grossCents / 100,
          platform_fee: platformFeeCents / 100,
          efi_fee: efiFeeCents / 100,
          net_payout: netCents / 100,
          pix_holder: row.pix_holder,
          pix_key: pixKey, requested_at: row.requested_at
        };
      });

      return res.status(200).json({ success: true, withdrawals });
    }

    if (action === "wallet_withdrawal_mark_paid" && req.method === "POST") {
      const id = String(req.body?.id || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return res.status(400).json({ error: "Invalid withdrawal ID." });
      }

      const result = await db.query(`
        UPDATE wallet_withdrawals
        SET status = 'paid', paid_at = NOW(),
            paid_by = $2, updated_at = NOW()
        WHERE id = $1 AND status = 'pending'
        RETURNING id
      `, [id, session.user]);

      if (!result.rowCount) {
        return res.status(409).json({
          error: "Withdrawal is no longer pending or was already validated."
        });
      }

      return res.status(200).json({ success: true, id });
    }

    return res.status(404).json({
      error: "Operação não encontrada.",
      receivedAction: action || null,
      receivedMethod: req.method
    });

  } catch (error) {
    console.error("[ADMIN API]", action, error);

    return res.status(error.status || 500).json({
      error: error.message || "Erro interno na API administrativa."
    });
  }
};
      
