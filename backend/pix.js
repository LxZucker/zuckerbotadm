const https = require("https");
const fs = require("fs");
const crypto = require("crypto");
const db = require("../db");

const API = "https://pix.api.efipay.com.br";
const CERT = process.env.EFI_CERT_PATH;
const KEY = process.env.EFI_PIX_KEY;
const HMAC = process.env.EFI_WEBHOOK_HMAC;

let cachedToken = null;
let tokenExpires = 0;

function agent() {
  if (!CERT || !fs.existsSync(CERT)) {
    throw new Error("Certificado da Efí não encontrado.");
  }

  return new https.Agent({
    pfx: fs.readFileSync(CERT),
    passphrase: process.env.EFI_CERT_PASSWORD || undefined,
    rejectUnauthorized: true
  });
}

function request(method, url, data, token) {
  return new Promise((resolve, reject) => {
    const body = data ? JSON.stringify(data) : "";
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json"
    };

    if (body) headers["Content-Length"] = Buffer.byteLength(body);
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = https.request(url, {
      method,
      headers,
      agent: agent(),
      timeout: 30000
    }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", chunk => raw += chunk);
      res.on("end", () => {
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch {}
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const details = {
            nome: parsed.nome,
            codigo: parsed.codigo,
            mensagem: parsed.mensagem,
            message: parsed.message,
            error: parsed.error,
            error_description: parsed.error_description,
            detail: parsed.detail,
            title: parsed.title
          };
          const safeDetails = Object.fromEntries(
            Object.entries(details).filter(([, value]) => value != null)
          );
          const error = new Error(
            `Ef� HTTP ${res.statusCode} em ${new URL(url).pathname}: ` +
            (Object.keys(safeDetails).length
              ? JSON.stringify(safeDetails)
              : "sem detalhes na resposta")
          );
          error.status = res.statusCode;
          return reject(error);
        }
        resolve(parsed);
      });
    });

    req.on("timeout", () => req.destroy(new Error("Timeout na Efí.")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getToken() {
  if (cachedToken && Date.now() < tokenExpires) return cachedToken;

  const id = process.env.EFI_CLIENT_ID;
  const secret = process.env.EFI_CLIENT_SECRET;
  if (!id || !secret) throw new Error("Credenciais Efí ausentes.");

  const auth = Buffer.from(`${id}:${secret}`).toString("base64");

  const result = await new Promise((resolve, reject) => {
    const req = https.request(`${API}/oauth/token`, {
      method: "POST",
      agent: agent(),
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json"
      },
      timeout: 30000
    }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", chunk => raw += chunk);
      res.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(raw); } catch {
          return reject(new Error("Resposta OAuth inválida da Efí."));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(parsed.error_description || "Falha OAuth Efí."));
        }
        resolve(parsed);
      });
    });
    req.on("timeout", () => req.destroy(new Error("Timeout OAuth Efí.")));
    req.on("error", reject);
    req.write(JSON.stringify({ grant_type: "client_credentials" }));
    req.end();
  });

  cachedToken = result.access_token;
  tokenExpires = Date.now() + Math.max(60, result.expires_in - 120) * 1000;
  return cachedToken;
}

async function createCharge({ phone, customerName, plan, days, amount, accounts }) {
  if (!KEY) throw new Error("EFI_PIX_KEY nao configurada.");

  const normalizedPhone = String(phone || "").replace(/\D/g, "");
  const client = await db.connect();
  let inTransaction = false;

  try {
    await client.query("BEGIN");
    inTransaction = true;

    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [normalizedPhone]
    );

    const recent = await client.query(`
      SELECT GREATEST(
        1,
        CEIL(EXTRACT(EPOCH FROM (created_at + INTERVAL '30 minutes' - NOW())) / 60)
      )::int AS minutes_remaining
      FROM pix_payment_intents
      WHERE customer_phone = $1
        AND created_at > NOW() - INTERVAL '30 minutes'
      ORDER BY created_at DESC
      LIMIT 1
    `, [normalizedPhone]);

    if (recent.rows.length) {
      const minutes = recent.rows[0].minutes_remaining;
      const error = new Error(
        `Voce ja gerou um Pix. Aguarde ${minutes} minuto(s) antes de gerar outro.`
      );
      error.status = 429;
      throw error;
    }

    const txid = crypto.randomBytes(16).toString("hex");
    const token = await getToken();

    const charge = await request("PUT", `${API}/v2/cob/${txid}`, {
      calendario: { expiracao: 3600 },
      valor: { original: Number(amount).toFixed(2) },
      chave: KEY,
      solicitacaoPagador: `ZuckerBots - ${days} dias`
    }, token);

    if (!charge.loc?.id) {
      throw new Error("Efi nao retornou a localizacao do QR Code.");
    }

    const qr = await request(
      "GET",
      `${API}/v2/loc/${charge.loc.id}/qrcode`,
      null,
      token
    );

    const saved = await client.query(`
      INSERT INTO pix_payment_intents
        (txid, customer_phone, customer_name, plan, days, amount, accounts,
         loc_id, pix_copy_paste, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'pending')
      RETURNING id, txid, amount, days
    `, [
      txid,
      normalizedPhone,
      String(customerName || "Nao identificado"),
      String(plan),
      Number(days),
      Number(amount).toFixed(2),
      JSON.stringify(accounts || []),
      String(charge.loc.id),
      qr.qrcode || null
    ]);

    await client.query("COMMIT");
    inTransaction = false;

    return {
      ...saved.rows[0],
      pix: qr.qrcode || null,
      image: qr.imagemQrcode || null,
      expiresIn: 3600
    };
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    throw error;
  } finally {
    client.release();
  }
}

function validHmac(value) {
  if (!HMAC || !value) return false;
  const a = Buffer.from(String(HMAC));
  const b = Buffer.from(String(value));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function confirmPayment(txid, endToEndId) {
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const found = await client.query(`
      SELECT * FROM pix_payment_intents
      WHERE txid = $1 FOR UPDATE
    `, [txid]);

    if (!found.rowCount) {
      await client.query("ROLLBACK");
      return { ignored: true, reason: "Cobrança não cadastrada." };
    }

    const payment = found.rows[0];

    if (payment.status === "paid") {
      await client.query("COMMIT");
      return { alreadyPaid: true };
    }

    const token = await getToken();
    const charge = await request(
      "GET",
      `${API}/v2/cob/${encodeURIComponent(txid)}`,
      null,
      token
    );

    if (charge.status !== "CONCLUIDA") {
      await client.query("ROLLBACK");
      return { ignored: true, reason: "Pagamento ainda não concluído." };
    }

    if (Number(charge.valor?.original) !== Number(payment.amount)) {
      await client.query("ROLLBACK");
      throw new Error("Valor confirmado diferente do valor da cobrança.");
    }

    const accounts = Array.isArray(payment.accounts) ? payment.accounts : [];
    if (!accounts.length) throw new Error("Cobrança sem contas vinculadas.");

    for (const account of accounts) {
      const userId = String(account.user_id || account.id || "");

      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        throw new Error("ID de conta inválido na cobrança.");
      }

      const locked = await client.query(`
        SELECT id, username, zucker_valid_until,
               zucker_validity_renewal_count
        FROM accounts WHERE id = $1 FOR UPDATE
      `, [userId]);

      if (!locked.rowCount) throw new Error(`Conta ${userId} não encontrada.`);

      const acc = locked.rows[0];
      const now = Date.now();
      const previous = acc.zucker_valid_until
        ? new Date(acc.zucker_valid_until).getTime()
        : 0;
      const base = previous > now ? previous : now;
      const next = new Date(base + Number(payment.days) * 86400000);
      const previousUntil = acc.zucker_valid_until || null;
      const renewalCount = Number(acc.zucker_validity_renewal_count || 0) + 1;

      await client.query(`
        UPDATE accounts SET
          zucker_valid_until = $2,
          zucker_validity_type = 'paid',
          zucker_validity_updated_at = NOW(),
          zucker_validity_last_renewed_at = NOW(),
          zucker_validity_renewal_count = $3
        WHERE id = $1
      `, [userId, next.toISOString(), renewalCount]);

      await client.query(`
        INSERT INTO account_validity_history
          (user_id, action, validity_type, previous_valid_until,
           new_valid_until, days_added, reason, performed_by, details)
        VALUES ($1,'renewal','paid',$2,$3,$4,'Pagamento Pix Efí',
                NULL,$5::jsonb)
      `, [
        userId,
        previousUntil,
        next.toISOString(),
        payment.days,
        JSON.stringify({ txid, endToEndId: endToEndId || null })
      ]);
    }

    await client.query(`
      UPDATE pix_payment_intents
      SET status = 'paid', end_to_end_id = $2,
          paid_at = NOW(), updated_at = NOW()
      WHERE id = $1
    `, [payment.id, endToEndId || null]);

    const accountNames = accounts.map(a => a.name || a.username || a.account_name || a.user_id).filter(Boolean).join(", ");
    const message =
      `PAGAMENTO PIX CONFIRMADO\n` +
      `Cliente: ${payment.customer_name || "Nao identificado"}\n` +
      `Numero: ${payment.customer_phone || "Nao informado"}\n` +
      `Valor: R$ ${Number(payment.amount).toFixed(2)}\n` +
      `Plano: ${payment.plan}\n` +
      `Dias creditados: ${payment.days}\n` +
      `Contas: ${accountNames || accounts.length}\n` +
      `Contas atualizadas: ${accounts.length}\n` +
      `TXID: ${txid}`;

    await client.query(`
      INSERT INTO pix_payment_notifications
        (payment_id, destination, message)
      VALUES ($1,$2,$3)
      ON CONFLICT (payment_id) DO NOTHING
    `, [payment.id, "5513998018154", message]);

    await client.query("COMMIT");
    return { success: true, accounts: accounts.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}


async function confirmWalletPayment(txid, endToEndId) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const found = await client.query(`
      SELECT c.*, p.product_id AS product_code
      FROM wallet_pix_charges c
      JOIN wallet_products p ON p.id = c.product_id
      WHERE c.txid = $1
      FOR UPDATE OF c
    `, [txid]);

    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }

    const payment = found.rows[0];
    if (payment.status === 'paid') {
      await client.query('COMMIT');
      return { wallet: true, alreadyPaid: true };
    }

    const remote = await request(
      'GET', `${API}/v2/cob/${encodeURIComponent(txid)}`,
      null, await getToken()
    );

    if (remote.status !== 'CONCLUIDA') {
      await client.query('ROLLBACK');
      return { wallet: true, ignored: true };
    }

    if (Number(remote.valor?.original) !== Number(payment.amount)) {
      throw new Error('Valor Ef� diferente da cobran�a Wallet.');
    }

    const gross = Number(payment.amount);
    const platformFee = Math.round(gross * 0.002 * 100) / 100;
    const net = Math.round((gross - platformFee) * 100) / 100;
    const e2e = remote.pix?.[0]?.endToEndId || endToEndId || null;

    await client.query(`
      UPDATE wallet_pix_charges
      SET status='paid', end_to_end_id=COALESCE($2,end_to_end_id),
          paid_at=COALESCE(paid_at,NOW()), updated_at=NOW()
      WHERE id=$1
    `, [payment.id, e2e]);

    await client.query(`
      INSERT INTO wallet_sales
        (reseller_id, product_id, buyer_phone, product_code,
         gross_amount, efi_fee, platform_fee, net_amount,
         pix_charge_id, efi_fee_confirmed)
      VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,FALSE)
      ON CONFLICT (pix_charge_id) WHERE pix_charge_id IS NOT NULL
      DO NOTHING
    `, [
      payment.reseller_id, payment.product_id,
      payment.customer_phone, payment.product_code,
      gross, platformFee, net, payment.id
    ]);

    await client.query('COMMIT');
    return { wallet: true, success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function processWebhook(req) {
  if (!validHmac(req.query?.hmac)) {
    const error = new Error("HMAC invãálido.");
    error.status = 403;
    throw error;
  }

  const pix = Array.isArray(req.body?.pix) ? req.body.pix : [];
  const results = [];

  for (const item of pix) {
    if (!item?.txid) continue;
    const walletResult = await confirmWalletPayment(item.txid, item.endToEndId);
    results.push(walletResult || await confirmPayment(item.txid, item.endToEndId));
  }

  return { success: true, processed: results.length, results };
}

async function pendingNotifications() {
  const result = await db.query(`
    SELECT n.id, n.destination, n.message,
           n.owner_sent_at, n.customer_sent_at,
           p.customer_phone, p.customer_name, p.plan, p.days, p.amount
    FROM pix_payment_notifications n
    JOIN pix_payment_intents p ON p.id = n.payment_id
    WHERE n.status = 'pending'
    ORDER BY n.created_at ASC
    LIMIT 20
  `);
  return result.rows;
}

async function markNotificationRecipientSent(id, recipient) {
  if (!["owner", "customer"].includes(recipient)) {
    throw new Error("Destinatario invalido.");
  }
  const result = await db.query(`
    UPDATE pix_payment_notifications
    SET owner_sent_at = CASE WHEN $2 = 'owner'
          THEN COALESCE(owner_sent_at, NOW()) ELSE owner_sent_at END,
        customer_sent_at = CASE WHEN $2 = 'customer'
          THEN COALESCE(customer_sent_at, NOW()) ELSE customer_sent_at END,
        status = CASE
          WHEN (owner_sent_at IS NOT NULL OR $2 = 'owner')
           AND (customer_sent_at IS NOT NULL OR $2 = 'customer')
          THEN 'sent' ELSE 'pending' END,
        sent_at = CASE
          WHEN (owner_sent_at IS NOT NULL OR $2 = 'owner')
           AND (customer_sent_at IS NOT NULL OR $2 = 'customer')
          THEN NOW() ELSE sent_at END,
        attempts = attempts + 1
    WHERE id = $1 AND status = 'pending'
      AND (($2 = 'owner' AND owner_sent_at IS NULL)
        OR ($2 = 'customer' AND customer_sent_at IS NULL))
  `, [id, recipient]);
  return result.rowCount > 0;
}

async function getWebhookInfo() {
  if (!KEY) throw new Error("EFI_PIX_KEY ausente.");
  const token = await getToken();
  return request(
    "GET",
    `${API}/v2/webhook/${encodeURIComponent(KEY)}`,
    null,
    token
  );
}


async function setWebhook() {
  if (!KEY) throw new Error("EFI_PIX_KEY ausente.");
  if (!process.env.EFI_WEBHOOK_HMAC) throw new Error("EFI_WEBHOOK_HMAC ausente.");
  const token = await getToken();
  const hmac = encodeURIComponent(process.env.EFI_WEBHOOK_HMAC);
  const webhookUrl = "https://zuckerbots-api.duckdns.org:28443/efi-webhook/pix?hmac=" + hmac + "&ignorar=";
  return request("PUT", `${API}/v2/webhook/${encodeURIComponent(KEY)}`, { webhookUrl }, token);
}

module.exports = {
  createCharge,
  getWebhookInfo,
  setWebhook,
  processWebhook,
  pendingNotifications,
  markNotificationRecipientSent
};
