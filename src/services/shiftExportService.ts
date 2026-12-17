import { first, run } from "@/db/client";

export type ShiftExportPayload = {
  timezone: string;
  startDate: string;
  days: 14;
  shifts: Array<{
    id: number;
    name: string | null;
    startAt: string;
    endAt: string | null;
  }>;
};

type ShiftExportRow = { ownerId: number; payload: string; expiresAt: string };

export async function createShiftExport(ownerId: number, payload: ShiftExportPayload): Promise<string> {
  const now = new Date();
  const nowIso = now.toISOString();
  const exportId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + 30 * 60_000).toISOString();
  await run("DELETE FROM shift_exports WHERE expiresAt <= ?", nowIso);
  await run(
    "INSERT INTO shift_exports (exportId, ownerId, payload, expiresAt, createdAt) VALUES (?, ?, ?, ?, ?)",
    exportId, ownerId, JSON.stringify(payload), expiresAt, nowIso,
  );
  return exportId;
}

export async function getShiftExport(exportId: string): Promise<{ ownerId: number; payload: ShiftExportPayload } | null> {
  const row = await first<ShiftExportRow>(
    "SELECT ownerId, payload, expiresAt FROM shift_exports WHERE exportId = ?",
    exportId,
  );
  if (!row) return null;
  if (row.expiresAt <= new Date().toISOString()) {
    await run("DELETE FROM shift_exports WHERE exportId = ?", exportId);
    return null;
  }
  try {
    return { ownerId: row.ownerId, payload: JSON.parse(row.payload) as ShiftExportPayload };
  } catch {
    await run("DELETE FROM shift_exports WHERE exportId = ?", exportId);
    return null;
  }
}
