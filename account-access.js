
const db = require("./db");

const CONTROL_FIELDS = [
  "zucker_valid_until",
  "zucker_validity_type",
  "zucker_validity_trial_granted_at",
  "zucker_validity_renewal_count",
  "zucker_validity_updated_at",
  "zucker_validity_last_renewed_at",
  "zucker_suspended_until",
  "zucker_suspended_at",
  "zucker_suspension_reason"
];

function parseTime(value) {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function accountMetadata(user = {}) {
  const legacy = {
    ...(user.user_metadata || {}),
    ...(user.app_metadata || {}),
    ...(user.metadata || {})
  };

  for (const field of CONTROL_FIELDS) {
    if (user[field] !== undefined) {
      legacy[field] = user[field];
    }
  }

  legacy.username = user.username || legacy.username || null;
  return legacy;
}

async function fetchUserById(userId) {
  if (!userId) throw new Error("ID da conta não informado.");

  const result = await db.query(
    "SELECT * FROM accounts WHERE id = $1 LIMIT 1",
    [userId]
  );

  if (!result.rows.length) {
    const error = new Error("Conta não encontrada.");
    error.status = 404;
    throw error;
  }

  return result.rows[0];
}

async function writeAppMetadata(userId, appMetadata = {}) {
  const fields = CONTROL_FIELDS.filter(field =>
    Object.prototype.hasOwnProperty.call(appMetadata, field)
  );

  if (!fields.length) return fetchUserById(userId);

  const values = [userId];
  const sets = fields.map((field, index) => {
    values.push(appMetadata[field]);
    return `${field} = $${index + 2}`;
  });

  sets.push("zucker_access_control_version = 1");
  sets.push("updated_at = NOW()");

  const result = await db.query(
    `UPDATE accounts
     SET ${sets.join(", ")}
     WHERE id = $1
     RETURNING *`,
    values
  );

  if (!result.rows.length) {
    const error = new Error("Conta não encontrada.");
    error.status = 404;
    throw error;
  }

  return result.rows[0];
}

async function resolveControlMetadata(user) {
  return accountMetadata(user);
}

function evaluateAccess(metadata = {}, now = Date.now()) {
  const suspendedUntil = metadata.zucker_suspended_until || null;
  const suspensionTime = parseTime(suspendedUntil);

  const validUntil = metadata.zucker_valid_until || null;
  const validityTime = parseTime(validUntil);

  const suspended = suspensionTime > now;
  const validityExpired = validityTime > 0 && validityTime <= now;

  const validityType =
    metadata.zucker_validity_type === "trial"
      ? "trial"
      : validUntil
        ? "paid"
        : "none";

  return {
    suspended,
    suspendedUntil,
    suspensionReason: String(
      metadata.zucker_suspension_reason || "Motivo não informado."
    ),
    suspensionRemainingMs: suspended ? suspensionTime - now : 0,
    validityExpired,
    validityUntil: validUntil,
    validityType,
    validityRemainingMs: validityTime > now ? validityTime - now : 0,
    validityRenewalCount: Math.max(
      0,
      Number(metadata.zucker_validity_renewal_count) || 0
    ),
    trialGrantedAt: metadata.zucker_validity_trial_granted_at || null,
    allowed: !suspended && !validityExpired
  };
}

async function getAccountAccessForUser(user) {
  const metadata = await resolveControlMetadata(user);
  return {
    user,
    metadata,
    ...evaluateAccess(metadata)
  };
}

async function getAccountAccessById(userId) {
  const user = await fetchUserById(userId);
  return getAccountAccessForUser(user);
}

async function getAccountAccessFromToken() {
  const error = new Error(
    "Autenticação por token externo não é utilizada nesta versão PostgreSQL."
  );
  error.status = 501;
  throw error;
}

async function updateAccountControl(userId, updates = {}) {
  const allowedUpdates = {};

  for (const field of CONTROL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(updates, field)) {
      allowedUpdates[field] = updates[field];
    }
  }

  const user = await writeAppMetadata(userId, allowedUpdates);
  const metadata = await resolveControlMetadata(user);

  return {
    user,
    metadata,
    ...evaluateAccess(metadata)
  };
}

function accessBlockPayload(access) {
  if (access.suspended) {
    return {
      accessBlocked: true,
      suspended: true,
      reason: access.suspensionReason,
      suspendedUntil: access.suspendedUntil,
      remainingMs: access.suspensionRemainingMs
    };
  }

  if (access.validityExpired) {
    return {
      accessBlocked: true,
      validityExpired: true,
      validityType: access.validityType,
      validityUntil: access.validityUntil,
      remainingMs: 0
    };
  }

  return {
    accessBlocked: false,
    suspended: false,
    validityExpired: false,
    validityType: access.validityType,
    validityUntil: access.validityUntil,
    remainingMs: access.validityRemainingMs
  };
}

module.exports = {
  CONTROL_FIELDS,
  fetchUserById,
  writeAppMetadata,
  getAccountAccessById,
  getAccountAccessForUser,
  resolveControlMetadata,
  getAccountAccessFromToken,
  updateAccountControl,
  evaluateAccess,
  accessBlockPayload
};
