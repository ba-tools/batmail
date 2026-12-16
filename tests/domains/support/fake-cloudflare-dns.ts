/**
 * Cloudflare's DNS API in memory: one zone, its records, and
 * every write recorded. `failWrites` makes each create, delete or edit
 * answer 503 until cleared.
 */
export const ZONE_ID = "0123456789abcdef0123456789abcdef";
export const ACCOUNT_ID = "abcdef0123456789abcdef0123456789";

export type ZoneRecord = { id: string; type: string; name: string; content: string; priority?: number | null };

export function fakeCloudflareDns(zoneName: string, records: Array<Omit<ZoneRecord, "id">>) {
  let next = 1;
  const id = () => (next++).toString(16).padStart(32, "0");
  const zone: ZoneRecord[] = records.map((record) => ({ ...record, id: id() }));
  const writes: Array<{ method: "DELETE" | "PATCH" | "POST"; name: string; content?: string; priority?: number }> = [];
  const state = { failWrites: false };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const wire = (record: ZoneRecord) => ({
    id: record.id,
    type: record.type,
    name: record.name,
    content: record.content,
    ttl: 1,
    proxied: false,
    priority: record.priority ?? null,
  });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/client/v4", "");
    const method = init?.method ?? "GET";
    if (method === "GET" && path === "/zones") {
      return json({
        success: true,
        result: [{ id: ZONE_ID, name: zoneName, status: "active", account: { id: ACCOUNT_ID } }],
        result_info: { page: 1, total_pages: 1 },
      });
    }
    if (method === "GET" && path === `/zones/${ZONE_ID}/dns_records`) {
      const name = url.searchParams.get("name");
      return json({ success: true, result: zone.filter((record) => record.name === name).map(wire) });
    }
    if (method === "POST" && path === `/zones/${ZONE_ID}/dns_records`) {
      if (state.failWrites) return json({ success: false, errors: [{ code: 10000 }] }, 503);
      const body = JSON.parse(String(init?.body)) as Omit<ZoneRecord, "id">;
      const created: ZoneRecord = {
        id: id(),
        type: body.type,
        name: body.name,
        content: body.content,
        ...(body.type === "MX" ? { priority: body.priority ?? 0 } : {}),
      };
      zone.push(created);
      writes.push({ method, name: created.name, content: created.content });
      return json({ success: true, result: wire(created) });
    }
    const match = path.match(new RegExp(`^/zones/${ZONE_ID}/dns_records/([0-9a-f]{32})$`));
    const record = match ? zone.find((item) => item.id === match[1]) : undefined;
    if (!match) return json({ success: false, errors: [{ code: 7003 }] }, 404);
    if (method === "GET") {
      return record ? json({ success: true, result: wire(record) }) : json({ success: false, errors: [{ code: 81044 }] }, 404);
    }
    if (state.failWrites) return json({ success: false, errors: [{ code: 10000 }] }, 503);
    if (!record) return json({ success: false, errors: [{ code: 81044 }] }, 404);
    if (method === "DELETE") {
      zone.splice(zone.indexOf(record), 1);
      writes.push({ method, name: record.name });
      return json({ success: true, result: { id: record.id } });
    }
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { content?: string; priority?: number };
      if (body.content !== undefined) record.content = body.content;
      if (body.priority !== undefined) record.priority = body.priority;
      writes.push({
        method,
        name: record.name,
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.priority !== undefined ? { priority: body.priority } : {}),
      });
      return json({ success: true, result: wire(record) });
    }
    return json({ success: false, errors: [{ code: 7003 }] }, 405);
  }) as typeof fetch;

  return { zone, writes, state, fetchImpl };
}
