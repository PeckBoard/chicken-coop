// The real `handle` over fake host functions (`setHostFunctionsForTesting`),
// and a guard that `manifest.json` requests the capability of every host
// function `src/` calls (the component only imports the functions of the
// requested capabilities; a missing one fails at run time with "not
// available", which the state builder would swallow as a silent degrade —
// the failure mode the Extism-era `ffi.test.ts` guarded against).

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";
import { handle } from "../src/index";
import { resetStateCache } from "../src/state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(
  readFileSync(path.join(ROOT, "manifest.json"), "utf8"),
);

// Host function → capability (plan "Capability → imports").
const CAPABILITY: Record<string, string> = {
  list_cards: "cards",
  list_projects: "projects",
  session_events: "sessions-read",
  list_sessions_brief: "sessions-read",
  session_questions: "questions",
  answer_question: "questions",
};

describe("manifest", () => {
  it("requests the capability of every host function the plugin calls", () => {
    const called = new Set<string>();
    for (const file of readdirSync(path.join(ROOT, "src"))) {
      if (!file.endsWith(".ts")) continue;
      const src = readFileSync(path.join(ROOT, "src", file), "utf8");
      for (const m of src.matchAll(/hostCall\(\s*"(?:peckboard_)?([a-z_]+)"/g)) {
        called.add(m[1]);
      }
    }
    expect(called.size).toBeGreaterThan(0);
    for (const fn of called) {
      expect(CAPABILITY[fn], `no capability mapping for ${fn}`).toBeDefined();
      expect(manifest.capabilities).toContain(CAPABILITY[fn]);
    }
    expect(manifest.capabilities).toContain("user-authority");
    expect(manifest.ui.connect ?? []).toEqual([]);
    expect(manifest.ui.popups ?? false).toBe(false);
  });
});

type Fakes = Record<string, (input: any) => any>;
let calls: { name: string; input: any }[];

function install(fakes: Fakes): void {
  const table: Record<string, (input: string) => string> = {};
  for (const [name, f] of Object.entries(fakes)) {
    table[name] = (input: string) => {
      const parsed = JSON.parse(input);
      calls.push({ name, input: parsed });
      return JSON.stringify(f(parsed));
    };
  }
  setHostFunctionsForTesting(table);
}

const now = new Date().toISOString();
const roster: Fakes = {
  list_cards: () => ({
    cards: [
      {
        id: "c1",
        project_id: "p1",
        title: "Guard the henhouse",
        step: "in_progress",
        blocked: false,
        worker_session_id: "w1",
        last_worker_session_id: "w1",
        completed_at: null,
        updated_at: now,
      },
    ],
  }),
  list_projects: () => ({ projects: [{ id: "p1", name: "Farm" }] }),
  list_sessions_brief: () => ({
    sessions: [
      {
        session_id: "w1",
        name: "worker",
        is_worker: true,
        is_expert: false,
        expert_kind: null,
        card_id: "c1",
        project_id: "p1",
        parent_session_id: null,
        is_temp: false,
        repeating_task_id: null,
        last_activity: now,
        subagent_completed_at: null,
      },
    ],
  }),
  session_events: () => ({
    events: [{ seq: 1, kind: "tool_use", name: "read_file" }],
    latest_seq: 1,
  }),
  session_questions: () => ({ questions: [] }),
  answer_question: () => ({ ok: true }),
};

function reply(out: string): any {
  const v = JSON.parse(out);
  expect(v.verdict).toBe("allow");
  const ct = v.payload.headers["content-type"] as string;
  return {
    status: v.payload.status,
    headers: v.payload.headers,
    body: ct.startsWith("application/json")
      ? JSON.parse(v.payload.body)
      : v.payload.body,
  };
}

const authed = (method: string, p: string, body = "") =>
  reply(
    handle(
      "http.request.authed",
      JSON.stringify({ method, path: p, query: "", body, headers: {} }),
    ),
  );

beforeEach(() => {
  calls = [];
  resetStateCache();
  install(roster);
});

describe("page", () => {
  it("serves the bundled page with no outside script", () => {
    const r = reply(
      handle(
        "http.request.before",
        JSON.stringify({ method: "GET", path: "/plugin-api/v1/chicken-coop" }),
      ),
    );
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.body).toContain("<script>");
    expect(r.body).not.toMatch(/<script[^>]+src=/);
    expect(r.body).not.toMatch(/<link[^>]+href=["']https?:/);
    expect(calls).toEqual([]);
  });

  it("skips hooks it does not serve", () => {
    expect(JSON.parse(handle("timer.tick", "{}"))).toEqual({ verdict: "skip" });
  });
});

describe("state", () => {
  it("builds the roster from cards, projects, sessions and events", () => {
    const r = authed("GET", "/api/plugin-ui/chicken-coop/state");
    expect(r.status).toBe(200);
    const birds = r.body.birds as any[];
    expect(birds.some((b) => b.card_id === "c1")).toBe(true);
    const names = new Set(calls.map((c) => c.name));
    for (const n of ["list_cards", "list_projects", "list_sessions_brief", "session_events"]) {
      expect(names.has(n), n).toBe(true);
    }
  });

  it("reports a denied card list as a 400", () => {
    install({
      ...roster,
      list_cards: () => {
        throw "denied: capability 'cards' not granted";
      },
    });
    const r = authed("GET", "/api/plugin-ui/chicken-coop/state");
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("denied");
  });
});

describe("answer", () => {
  const post = (body: unknown) =>
    authed("POST", "/api/plugin-ui/chicken-coop/answer", JSON.stringify(body));

  it("answers a question through answer_question", () => {
    const r = post({ session_id: "w1", question_id: "q1", answers: { "0": "Yes" } });
    expect(r).toMatchObject({ status: 200, body: { ok: true } });
    expect(calls.find((c) => c.name === "answer_question")?.input).toEqual({
      session_id: "w1",
      question_id: "q1",
      answers: { "0": "Yes" },
      rejected: false,
    });
  });

  it("validates before calling the host", () => {
    expect(post({ session_id: "", question_id: "q1" }).status).toBe(400);
    expect(post({ session_id: "w1", question_id: "q1" }).status).toBe(400);
    expect(calls.some((c) => c.name === "answer_question")).toBe(false);
  });

  it("surfaces a denied answer as a 400", () => {
    install({
      ...roster,
      answer_question: () => {
        throw "denied: capability 'questions' not granted";
      },
    });
    const r = post({ session_id: "w1", question_id: "q1", rejected: true });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("denied");
  });

  it("answers 404 for an unknown endpoint", () => {
    expect(authed("GET", "/api/plugin-ui/chicken-coop/nope").status).toBe(404);
  });
});
