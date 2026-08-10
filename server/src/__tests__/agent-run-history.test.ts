import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { agentService } from "../services/agents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres agent run history tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;

function boardActor(companyId: string): Express.Request["actor"] {
  return {
    type: "board",
    userId: "board-user",
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "operator", status: "active" }],
    isInstanceAdmin: true,
    source: "local_implicit",
  };
}

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("agent run history", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-run-history-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, overrides: Partial<typeof agents.$inferInsert> = {}) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      ...overrides,
    });
    return agentId;
  }

  describe("GET /api/agents/:id/runs", () => {
    it("returns run history for an agent that has run", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const issueId = randomUUID();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date("2026-08-01T00:00:00.000Z"),
        finishedAt: new Date("2026-08-01T00:05:00.000Z"),
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      });

      const app = createApp(db, boardActor(companyId));
      const res = await request(app).get(`/api/agents/${agentId}/runs`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({
        id: runId,
        agentId,
        status: "succeeded",
        invocationSource: "assignment",
        startedAt: "2026-08-01T00:00:00.000Z",
        finishedAt: "2026-08-01T00:05:00.000Z",
      });
      expect(res.body[0].contextSnapshot).toMatchObject({
        issueId,
        wakeReason: "issue_assigned",
      });
    });

    it("returns an empty array for an agent that has not run", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);

      const app = createApp(db, boardActor(companyId));
      const res = await request(app).get(`/api/agents/${agentId}/runs`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual([]);
    });

    it("404s for a non-existent agent", async () => {
      const companyId = await seedCompany();
      const app = createApp(db, boardActor(companyId));
      const res = await request(app).get(`/api/agents/${randomUUID()}/runs`);
      expect(res.status).toBe(404);
    });

    it("clamps an oversized limit to 1000 and honours a small explicit limit", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const base = new Date("2026-08-01T00:00:00.000Z");
      await db.insert(heartbeatRuns).values(
        Array.from({ length: 3 }, (_, index) => ({
          companyId,
          agentId,
          invocationSource: "on_demand" as const,
          status: "succeeded" as const,
          startedAt: new Date(base.getTime() + index * 1000),
          finishedAt: new Date(base.getTime() + index * 1000 + 500),
          createdAt: new Date(base.getTime() + index * 1000),
        })),
      );

      const app = createApp(db, boardActor(companyId));

      const limited = await request(app).get(`/api/agents/${agentId}/runs?limit=1`);
      expect(limited.status, JSON.stringify(limited.body)).toBe(200);
      expect(limited.body).toHaveLength(1);

      const oversized = await request(app).get(`/api/agents/${agentId}/runs?limit=5000`);
      expect(oversized.status, JSON.stringify(oversized.body)).toBe(200);
      expect(oversized.body).toHaveLength(3);

      const unbounded = await request(app).get(`/api/agents/${agentId}/runs`);
      expect(unbounded.status, JSON.stringify(unbounded.body)).toBe(200);
      expect(unbounded.body).toHaveLength(3);
    });
  });

  describe("derived run fields on the agent payload", () => {
    it("reports lastRunAt/lastRunStatus from the most recent terminal run and null currentRunId when idle", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      await db.insert(heartbeatRuns).values([
        {
          companyId,
          agentId,
          invocationSource: "on_demand",
          status: "failed",
          startedAt: new Date("2026-08-01T00:00:00.000Z"),
          finishedAt: new Date("2026-08-01T00:01:00.000Z"),
        },
        {
          companyId,
          agentId,
          invocationSource: "on_demand",
          status: "succeeded",
          startedAt: new Date("2026-08-02T00:00:00.000Z"),
          finishedAt: new Date("2026-08-02T00:05:00.000Z"),
        },
      ]);

      const detail = await agentService(db).getById(agentId);
      expect(detail).toMatchObject({
        lastRunAt: new Date("2026-08-02T00:00:00.000Z"),
        lastRunStatus: "succeeded",
        currentRunId: null,
      });

      const roster = await agentService(db).list(companyId);
      expect(roster.find((row) => row.id === agentId)).toMatchObject({
        lastRunAt: new Date("2026-08-02T00:00:00.000Z"),
        lastRunStatus: "succeeded",
        currentRunId: null,
      });
    });

    it("reports currentRunId for a queued/running run without disturbing lastRunAt", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const completedRunId = randomUUID();
      const activeRunId = randomUUID();
      await db.insert(heartbeatRuns).values([
        {
          id: completedRunId,
          companyId,
          agentId,
          invocationSource: "on_demand",
          status: "succeeded",
          startedAt: new Date("2026-08-01T00:00:00.000Z"),
          finishedAt: new Date("2026-08-01T00:05:00.000Z"),
        },
        {
          id: activeRunId,
          companyId,
          agentId,
          invocationSource: "assignment",
          status: "running",
          startedAt: new Date("2026-08-03T00:00:00.000Z"),
        },
      ]);

      const detail = await agentService(db).getById(agentId);
      expect(detail).toMatchObject({
        lastRunAt: new Date("2026-08-01T00:00:00.000Z"),
        lastRunStatus: "succeeded",
        currentRunId: activeRunId,
      });
    });

    it("returns null lastRunAt/lastRunStatus/currentRunId for an agent that has never run", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);

      const detail = await agentService(db).getById(agentId);
      expect(detail).toMatchObject({
        lastRunAt: null,
        lastRunStatus: null,
        currentRunId: null,
      });
    });

    it("ignores a run that was cancelled before it ever started when computing lastRunAt", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      await db.insert(heartbeatRuns).values({
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "cancelled",
        startedAt: null,
        finishedAt: new Date("2026-08-01T00:00:00.000Z"),
      });

      const detail = await agentService(db).getById(agentId);
      expect(detail).toMatchObject({
        lastRunAt: null,
        lastRunStatus: null,
        currentRunId: null,
      });
    });

    it("does not scale roster run-summary queries with the number of agents", async () => {
      async function seedCompanyWithAgents(agentCount: number) {
        const companyId = await seedCompany();
        for (let index = 0; index < agentCount; index += 1) {
          const agentId = await seedAgent(companyId);
          await db.insert(heartbeatRuns).values({
            companyId,
            agentId,
            invocationSource: "on_demand",
            status: "succeeded",
            startedAt: new Date(Date.UTC(2026, 7, 1, 0, index)),
            finishedAt: new Date(Date.UTC(2026, 7, 1, 0, index, 30)),
          });
        }
        return companyId;
      }

      const smallCompanyId = await seedCompanyWithAgents(1);
      const smallSpy = vi.spyOn(db, "select");
      const smallResult = await agentService(db).list(smallCompanyId);
      const smallSelectCount = smallSpy.mock.calls.length;
      smallSpy.mockRestore();

      const largeCompanyId = await seedCompanyWithAgents(5);
      const largeSpy = vi.spyOn(db, "select");
      const largeResult = await agentService(db).list(largeCompanyId);
      const largeSelectCount = largeSpy.mock.calls.length;
      largeSpy.mockRestore();

      expect(smallResult).toHaveLength(1);
      expect(largeResult).toHaveLength(5);
      // Query count must stay constant as the roster grows — proves the
      // run-summary lookup is a fixed pair of grouped queries, not N+1.
      expect(largeSelectCount).toBe(smallSelectCount);
    });
  });
});
