import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { isTaskLockError, taskLockErrorMessage } from "../file-system/operations.ts";
import { McpServer } from "../mcp/server.ts";
import { TaskHandlers } from "../mcp/tools/tasks/handlers.ts";
import { BacklogServer } from "../server/index.ts";
import type { Task } from "../types/index.ts";
import { getTestCliPath } from "./test-cli.ts";
import {
	createTestDirOutsideRepository,
	initializeFilesystemTestProject,
	retry,
	safeCleanup,
	withTimeout,
} from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
const CONTENDED_ID = "TASK-1";
const CONTENTION_MESSAGE = taskLockErrorMessage(CONTENDED_ID);

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("atomic task editing", () => {
	let testDir: string;
	let setup: Core;
	let originalGlobalLockEnv: string | undefined;

	beforeEach(async () => {
		originalGlobalLockEnv = process.env.USE_GLOBAL_TASK_ID_LOCK;
		delete process.env.USE_GLOBAL_TASK_ID_LOCK;

		testDir = await createTestDirOutsideRepository("atomic-task-edit");
		setup = new Core(testDir);
		await initializeFilesystemTestProject(setup, "Atomic Edit Test");
	});

	afterEach(async () => {
		setup.disposeContentStore();
		if (originalGlobalLockEnv === undefined) {
			delete process.env.USE_GLOBAL_TASK_ID_LOCK;
		} else {
			process.env.USE_GLOBAL_TASK_ID_LOCK = originalGlobalLockEnv;
		}
		await safeCleanup(testDir);
	});

	async function saveLegacyTask(id: string, title: string) {
		await setup.fs.saveTask({
			id,
			title,
			status: "To Do",
			createdDate: "2025-06-08",
			assignee: [],
			labels: [],
			dependencies: [],
		});
	}

	async function createContendedTask(): Promise<Task> {
		await saveLegacyTask(CONTENDED_ID, "Shared Task");
		const task = await setup.fs.loadTask(CONTENDED_ID);
		if (!task) throw new Error(`${CONTENDED_ID} missing during test setup`);
		return task;
	}

	async function finalLabels(): Promise<string[]> {
		const task = await setup.fs.loadTask(CONTENDED_ID);
		return [...(task?.labels ?? [])].sort();
	}

	it("never silently loses a concurrent edit: winners land, losers fail loudly", async () => {
		await createContendedTask();

		const writerCount = 6;
		const labels = Array.from({ length: writerCount }, (_, index) => `label-${index + 1}`);
		const writers = labels.map((label) => ({ label, core: new Core(testDir) }));
		let outcomes: PromiseSettledResult<Task>[];
		try {
			outcomes = await Promise.allSettled(
				writers.map(({ label, core }) => core.updateTaskFromInput(CONTENDED_ID, { addLabels: [label] }, false)),
			);
		} finally {
			for (const { core } of writers) core.disposeContentStore();
		}

		const succeeded = labels.filter((_, index) => outcomes[index]?.status === "fulfilled");
		expect(succeeded.length).toBeGreaterThanOrEqual(1);

		for (const outcome of outcomes) {
			if (outcome.status === "fulfilled") continue;
			expect(isTaskLockError(outcome.reason)).toBe(true);
			expect((outcome.reason as Error).message).toBe(CONTENTION_MESSAGE);
		}

		expect(await finalLabels()).toEqual([...succeeded].sort());
	});

	it("never silently loses an edit that races a demotion to Draft", async () => {
		await createContendedTask();

		const createLockEntered = createDeferred<void>();
		const releaseCreateLock = createDeferred<void>();
		const heldCreateLock = setup.fs.withCreateLock(async () => {
			createLockEntered.resolve();
			await releaseCreateLock.promise;
		});

		const demoter = new Core(testDir);
		const editor = new Core(testDir);
		const demoteReachedCreateLock = createDeferred<void>();
		const originalWithCreateLock = demoter.withCreateLock.bind(demoter);
		demoter.withCreateLock = (async <T>(fn: () => Promise<T>): Promise<T> => {
			demoteReachedCreateLock.resolve();
			return await originalWithCreateLock(fn);
		}) as typeof demoter.withCreateLock;

		let demotion: Promise<Task> | undefined;
		try {
			await withTimeout(Promise.race([createLockEntered.promise, heldCreateLock]), "the create lock to be held", 5_000);
			demotion = demoter.updateTaskFromInput(CONTENDED_ID, { status: "Draft" }, false);
			await withTimeout(
				Promise.race([demoteReachedCreateLock.promise, demotion]),
				"the demote to reach the create lock",
				5_000,
			);

			const editOutcome = await editor.updateTaskFromInput(CONTENDED_ID, { addLabels: ["racer"] }, false).then(
				() => null,
				(error: unknown) => error,
			);
			releaseCreateLock.resolve();
			await heldCreateLock;
			await demotion;

			const draft = await setup.fs.loadDraft("DRAFT-1");
			expect(draft?.status).toBe("Draft");
			if (editOutcome === null) {
				expect(draft?.labels ?? []).toContain("racer");
			} else {
				expect(isTaskLockError(editOutcome)).toBe(true);
				expect((editOutcome as Error).message).toBe(CONTENTION_MESSAGE);
				expect(draft?.labels ?? []).not.toContain("racer");
			}
		} finally {
			releaseCreateLock.resolve();
			await Promise.allSettled([heldCreateLock, demotion]);
			demoter.disposeContentStore();
			editor.disposeContentStore();
		}
	});

	it("blocks a demotion to Draft that reaches the funnel through editTaskOrDraft", async () => {
		const task = await createContendedTask();
		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();
		const heldLock = setup.fs.withTaskLock(task, async () => {
			lockEntered.resolve();
			await releaseLock.promise;
		});
		await withTimeout(lockEntered.promise, "the lock to be held", 5_000);

		const other = new Core(testDir);
		try {
			await expect(other.editTaskOrDraft(CONTENDED_ID, { status: "Draft" }, false)).rejects.toThrow(CONTENTION_MESSAGE);
			expect(await setup.fs.loadTask(CONTENDED_ID)).not.toBeNull();
			expect(await setup.fs.listDrafts()).toEqual([]);
		} finally {
			releaseLock.resolve();
			await heldLock;
			other.disposeContentStore();
		}
	});

	it("blocks direct demotion while another task mutation holds the lock", async () => {
		const task = await createContendedTask();
		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();
		const heldLock = setup.fs.withTaskLock(task, async () => {
			lockEntered.resolve();
			await releaseLock.promise;
		});
		await withTimeout(lockEntered.promise, "the lock to be held", 5_000);

		const other = new Core(testDir);
		try {
			await expect(other.demoteTask(CONTENDED_ID, false)).rejects.toThrow(CONTENTION_MESSAGE);
			expect(await setup.fs.loadTask(CONTENDED_ID)).not.toBeNull();
			expect(await setup.fs.listDrafts()).toEqual([]);
		} finally {
			releaseLock.resolve();
			await heldLock;
			other.disposeContentStore();
		}
	});

	it("keeps concurrent edits of different tasks independent", async () => {
		await saveLegacyTask("TASK-1", "Task A");
		await saveLegacyTask("TASK-2", "Task B");

		const first = new Core(testDir);
		const second = new Core(testDir);
		try {
			const edits = [
				first.updateTaskFromInput("TASK-1", { addLabels: ["alpha"] }, false),
				second.updateTaskFromInput("TASK-2", { addLabels: ["beta"] }, false),
			];
			await Promise.allSettled(edits);
			await Promise.all(edits);
		} finally {
			first.disposeContentStore();
			second.disposeContentStore();
		}

		expect((await setup.fs.loadTask("TASK-1"))?.labels ?? []).toEqual(["alpha"]);
		expect((await setup.fs.loadTask("TASK-2"))?.labels ?? []).toEqual(["beta"]);
	});

	it("blocks a second process while the first holds the lock", async () => {
		const task = await createContendedTask();
		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();

		const heldLock = setup.fs.withTaskLock(task, async () => {
			lockEntered.resolve();
			await releaseLock.promise;
		});
		await withTimeout(lockEntered.promise, "the lock to be held", 5_000);

		const blocked = await $`bun ${CLI_PATH} task edit ${CONTENDED_ID} --add-label blocked`
			.cwd(testDir)
			.quiet()
			.nothrow();
		releaseLock.resolve();
		await heldLock;

		expect(blocked.exitCode).not.toBe(0);
		expect(`${blocked.stderr.toString()}${blocked.stdout.toString()}`).toContain(CONTENTION_MESSAGE);
		expect(await finalLabels()).toEqual([]);

		const retried = await $`bun ${CLI_PATH} task edit ${CONTENDED_ID} --add-label retried`
			.cwd(testDir)
			.quiet()
			.nothrow();
		expect(retried.exitCode).toBe(0);
		expect(await finalLabels()).toEqual(["retried"]);
	});

	it("survives parallel CLI processes editing the same task", async () => {
		for (let index = 0; index < 40; index += 1) {
			await saveLegacyTask(`TASK-${index + 1}`, `Filler ${index + 1}`);
		}
		const sharedId = "TASK-41";
		await saveLegacyTask(sharedId, "Shared Task");

		const jobCount = 6;
		const labels = Array.from({ length: jobCount }, (_, index) => `cli-${index + 1}`);
		const results = await Promise.all(
			labels.map((label) =>
				$`bun ${CLI_PATH} task edit ${sharedId} --add-label ${label}`.cwd(testDir).quiet().nothrow(),
			),
		);

		const succeeded = labels.filter((_, index) => results[index]?.exitCode === 0);
		expect(succeeded.length).toBeGreaterThanOrEqual(1);

		for (const result of results) {
			if (result.exitCode === 0) continue;
			expect(`${result.stderr.toString()}${result.stdout.toString()}`).toContain(taskLockErrorMessage(sharedId));
		}

		const shared = await setup.fs.loadTask(sharedId);
		expect([...(shared?.labels ?? [])].sort()).toEqual([...succeeded].sort());
	}, 60_000);

	it("returns HTTP 409 from the web update endpoint on contention", async () => {
		const task = await createContendedTask();
		const server = new BacklogServer(testDir);
		await server.start(0, false);
		const port = server.getPort() ?? 0;
		expect(port).toBeGreaterThan(0);

		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();
		const heldLock = setup.fs.withTaskLock(task, async () => {
			lockEntered.resolve();
			await releaseLock.promise;
		});

		try {
			await retry(async () => {
				const ping = await fetch(`http://127.0.0.1:${port}/api/tasks`);
				if (!ping.ok) throw new Error(`server not ready: ${ping.status}`);
			});
			await withTimeout(lockEntered.promise, "the lock to be held", 5_000);

			const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${CONTENDED_ID}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ...task, labels: ["from-web"] }),
			});

			expect(response.status).toBe(409);
			expect((await response.json()).error).toBe(CONTENTION_MESSAGE);
		} finally {
			releaseLock.resolve();
			await heldLock;
			await server.stop();
		}
	});

	it("returns HTTP 409 from the web demotion endpoint on contention", async () => {
		const task = await createContendedTask();
		const server = new BacklogServer(testDir);
		await server.start(0, false);
		const port = server.getPort() ?? 0;
		expect(port).toBeGreaterThan(0);

		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();
		const heldLock = setup.fs.withTaskLock(task, async () => {
			lockEntered.resolve();
			await releaseLock.promise;
		});

		try {
			await retry(async () => {
				const ping = await fetch(`http://127.0.0.1:${port}/api/tasks`);
				if (!ping.ok) throw new Error(`server not ready: ${ping.status}`);
			});
			await withTimeout(lockEntered.promise, "the lock to be held", 5_000);

			const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${CONTENDED_ID}/demote`, {
				method: "POST",
			});

			expect(response.status).toBe(409);
			expect((await response.json()).error).toBe(CONTENTION_MESSAGE);
		} finally {
			releaseLock.resolve();
			await heldLock;
			await server.stop();
		}
	});

	it("reports an MCP operation error on contention", async () => {
		const task = await createContendedTask();
		const mcpServer = new McpServer(testDir, "Test instructions");
		const handlers = new TaskHandlers(mcpServer);

		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();
		const heldLock = setup.fs.withTaskLock(task, async () => {
			lockEntered.resolve();
			await releaseLock.promise;
		});
		await withTimeout(lockEntered.promise, "the lock to be held", 5_000);

		try {
			await handlers.editTask({ id: CONTENDED_ID, addLabels: ["from-mcp"] });
			throw new Error("editTask should have failed while the task lock was held");
		} catch (error) {
			expect((error as Error).message).toBe(CONTENTION_MESSAGE);
			expect((error as { code?: string }).code).toBe("OPERATION_FAILED");
		} finally {
			releaseLock.resolve();
			await heldLock;
			await mcpServer.stop();
		}
	});

	it("旧配置关闭全局锁时仍拒绝并发编辑，释放后允许重试", async () => {
		const task = await createContendedTask();
		process.env.USE_GLOBAL_TASK_ID_LOCK = "false";
		const entered = createDeferred<void>();
		const release = createDeferred<void>();
		const writes: string[] = [];
		const first = setup.fs.withTaskLock(task, async () => {
			writes.push("first");
			entered.resolve();
			await release.promise;
			return "first";
		});
		const second = () =>
			setup.fs.withTaskLock(task, async () => {
				writes.push("second");
				return "second";
			});
		try {
			await withTimeout(Promise.race([entered.promise, first]), "首次编辑持锁", 250);
			await expect(second()).rejects.toThrow(CONTENTION_MESSAGE);
			expect(writes).toEqual(["first"]);
		} finally {
			release.resolve();
			await first;
		}
		expect([await first, await second()]).toEqual(["first", "second"]);
		expect(writes).toEqual(["first", "second"]);
	});
});
