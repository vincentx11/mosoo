// workerd's storage.sql.exec accepts ONE statement per call, so the fixture
// takes a list and returns the rows of the last statement.
export class Session {
  #state;
  constructor(state) {
    this.#state = state;
  }
  async fetch(request) {
    const { sqls } = await request.json();
    let rows = [];
    for (const sql of sqls) {
      const collected = [];
      for await (const row of this.#state.storage.sql.exec(sql)) collected.push(row);
      rows = collected;
    }
    return Response.json({ rows });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    const id = env.Session.idFromName("primary");
    const sqls =
      url.pathname === "/count"
        ? ["SELECT 1 AS one"]
        : [
            "CREATE TABLE IF NOT EXISTS probe (marker TEXT)",
            "INSERT INTO probe VALUES ('selfhost-do-disk')",
            "SELECT marker FROM probe LIMIT 5",
          ];
    return env.Session.get(id).fetch("http://session/", {
      method: "POST",
      body: JSON.stringify({ sqls }),
    });
  },
};
