// Versioned, checksummed backup helpers.  Pure functions + Web Crypto so the
// exact same code is exercised by the browser and by Node tests.

import { APP_VERSION } from "./domain.js";

export const BACKUP_FORMAT = "word-origin-backup";
export const BACKUP_VERSION = 1;

export class BackupError extends Error {
  constructor(message, code = "BACKUP_ERROR") {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  if (!globalThis.crypto?.subtle) {
    throw new BackupError("此环境不支持 SHA-256 校验，请使用 localhost 或 HTTPS 打开应用。");
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function buildBackupPayload({
  data,
  dictionary = {},
  createdAt = new Date().toISOString(),
  dbCreatedAt = null,
  appVersion = APP_VERSION,
}) {
  const base = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt,
    dbCreatedAt,
    appVersion,
    dictionary,
    data,
  };
  return {
    ...base,
    checksum: `sha256:${await sha256Hex(canonicalJson(base))}`,
  };
}

function validateDataShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new BackupError("备份数据缺少 data 对象。", "INVALID_SHAPE");
  }
  for (const key of ["cards", "reviewLogs", "userLexemes", "aiCache", "settings"]) {
    if (!Array.isArray(data[key])) {
      throw new BackupError(`备份数据缺少数组字段：data.${key}`, "INVALID_SHAPE");
    }
  }
  for (const card of data.cards) {
    if (!card || typeof card.lexeme_key !== "string" || typeof card.fsrs_state !== "string") {
      throw new BackupError("备份中的卡片记录格式不正确。", "INVALID_CARD");
    }
    let state;
    try {
      state = JSON.parse(card.fsrs_state);
    } catch {
      throw new BackupError(`卡片 ${card.lexeme_key} 的 FSRS 状态不是合法 JSON。`, "INVALID_CARD");
    }
    if (!state || typeof state !== "object" || Number.isNaN(Date.parse(state.dueAt))) {
      throw new BackupError(`卡片 ${card.lexeme_key} 缺少可用的 dueAt。`, "INVALID_CARD");
    }
  }
  for (const log of data.reviewLogs) {
    if (
      !log ||
      typeof log.lexeme_key !== "string" ||
      !Number.isFinite(Number(log.ts)) ||
      ![1, 2, 3, 4].includes(Number(log.rating)) ||
      typeof log.state_before !== "string" ||
      typeof log.state_after !== "string"
    ) {
      throw new BackupError("备份中的复习记录格式不正确。", "INVALID_LOG");
    }
  }
  for (const setting of data.settings) {
    if (!setting || typeof setting.key !== "string" || typeof setting.value !== "string") {
      throw new BackupError("备份中的设置记录格式不正确。", "INVALID_SETTING");
    }
  }
}

// Future releases add an entry here, e.g. 1: (payload) => ({...payload, version: 2, data: ...}).
const MIGRATIONS = Object.freeze({});

export function migrateBackup(payload) {
  let version = payload.version;
  if (!Number.isInteger(version) || version < 1) {
    throw new BackupError("备份版本号无效。", "UNSUPPORTED_VERSION");
  }
  if (version > BACKUP_VERSION) {
    throw new BackupError(
      `备份版本 v${version} 比当前软件支持的 v${BACKUP_VERSION} 更新，请先升级软件。`,
      "UNSUPPORTED_VERSION",
    );
  }
  let migrated = payload;
  while (version < BACKUP_VERSION) {
    const migrate = MIGRATIONS[version];
    if (!migrate) {
      throw new BackupError(`缺少从 v${version} 到 v${version + 1} 的迁移逻辑。`, "MISSING_MIGRATION");
    }
    migrated = migrate(migrated);
    version += 1;
    migrated = { ...migrated, version };
  }
  return migrated;
}

export async function verifyBackupPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new BackupError("这不是有效的 JSON 备份文件。", "INVALID_SHAPE");
  }
  if (payload.format !== BACKUP_FORMAT) {
    throw new BackupError("文件格式不是 word-origin-backup。", "INVALID_FORMAT");
  }
  if (!Number.isInteger(payload.version) || payload.version < 1) {
    throw new BackupError("备份版本号无效。", "UNSUPPORTED_VERSION");
  }
  if (payload.version > BACKUP_VERSION) {
    throw new BackupError(
      `备份版本 v${payload.version} 比当前软件支持的 v${BACKUP_VERSION} 更新，请先升级软件。`,
      "UNSUPPORTED_VERSION",
    );
  }
  if (typeof payload.checksum !== "string" || !payload.checksum.startsWith("sha256:")) {
    throw new BackupError("备份缺少 SHA-256 校验值。", "MISSING_CHECKSUM");
  }
  const { checksum, ...base } = payload;
  const expected = `sha256:${await sha256Hex(canonicalJson(base))}`;
  if (checksum !== expected) {
    throw new BackupError("备份校验失败：文件可能已损坏或被修改，未导入任何数据。", "CHECKSUM_MISMATCH");
  }
  return true;
}

/** Verify checksum first, then apply version migrations and validate shape. */
export async function prepareBackupImport(payload) {
  await verifyBackupPayload(payload);
  const migrated = migrateBackup(payload);
  validateDataShape(migrated.data);
  return migrated;
}
