"use strict";

const SPACES_TABLE = "wangquan_spaces";
const EVENTS_TABLE = "wangquan_events";

function isUniqueViolation(error) {
  if (!error || typeof error !== "object") return false;
  return (
    String(error.code || "") === "23505" ||
    /duplicate key|already exists|unique constraint|23505/i.test(
      `${error.message || ""} ${error.details || ""}`,
    )
  );
}

function requireData(result, operation) {
  if (result?.error) throw result.error;
  return result?.data;
}

function createCloudBaseAdapter(rdb) {
  if (!rdb || typeof rdb.from !== "function") {
    throw new TypeError("A CloudBase PostgreSQL client is required");
  }
  return {
    async createSpace(spaceKey, createdAt) {
      const result = await rdb
        .from(SPACES_TABLE)
        .insert({ space_key: spaceKey, created_at: createdAt });
      if (!result?.error) return true;
      if (isUniqueViolation(result.error)) return false;
      throw result.error;
    },

    async hasSpace(spaceKey) {
      const data = requireData(
        await rdb
          .from(SPACES_TABLE)
          .select("space_key")
          .eq("space_key", spaceKey)
          .limit(1),
        "check space",
      );
      return Array.isArray(data) && data.length > 0;
    },

    async listEvents(spaceKey, after, limit) {
      const data = requireData(
        await rdb
          .from(EVENTS_TABLE)
          .select("seq, event_id, kind, data_json, client_ts")
          .eq("space_key", spaceKey)
          .gt("seq", after)
          .order("seq", { ascending: true })
          .limit(limit),
        "list events",
      );
      return Array.isArray(data)
        ? data.map((row) => ({
            seq: row.seq,
            eventId: row.event_id,
            kind: row.kind,
            dataJson: row.data_json,
            clientTs: row.client_ts,
          }))
        : [];
    },

    async addEvents(spaceKey, events, receivedAt) {
      const rows = events.map((event) => ({
        space_key: spaceKey,
        event_id: event.id,
        kind: event.kind,
        data_json: event.data,
        client_ts: event.clientTs,
        received_at: receivedAt,
      }));
      const result = await rdb
        .from(EVENTS_TABLE)
        .upsert(rows, { ignoreDuplicates: true, onConflict: "space_key,event_id" })
        .select("event_id");
      const data = requireData(result, "add events");
      if (!Array.isArray(data)) {
        throw new Error("CloudBase upsert returned no inserted-row data");
      }
      return { accepted: data.length };
    },
  };
}

module.exports = { createCloudBaseAdapter, isUniqueViolation };
