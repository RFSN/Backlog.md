import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core/backlog.ts";
import { CREATE_LOCK_ERROR_MESSAGE } from "../file-system/operations.ts";
import type { Task } from "../types";
import { initializeTestProject, withTimeout } from "./test-utils.ts";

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

async function waitForSignal(signal: Promise<void>, operation: Promise<unknown>, label: string, timeoutMs = 5000) {
	const earlyCompletion = operation.then(() => {
		throw new Error(`操作在${label}前已完成`);
	});
	await withTimeout(Promise.race([signal, earlyCompletion]), label, timeoutMs);
}

function observeCreateLock(core: Core) {
	const requested = createDeferred<void>();
	const acquire = core.fs.withCreateLock.bind(core.fs);
	core.fs.withCreateLock = (fn, options) => {
		const result = acquire(fn, options);
		requested.resolve();
		return result;
	};
	return requested.promise;
}

describe("atomic task creation", () => {
	let testDir: string;
	let originalGlobalLockEnv: string | undefined;

	beforeEach(async () => {
		originalGlobalLockEnv = process.env.USE_GLOBAL_TASK_ID_LOCK;
		delete process.env.USE_GLOBAL_TASK_ID_LOCK;

		testDir = await mkdtemp(join(tmpdir(), "backlog-atomic-create-"));
		const core = new Core(testDir);
		await initializeTestProject(core, "Atomic Create Test", false);

		const config = await core.fs.loadConfig();
		if (config) {
			config.checkActiveBranches = false;
			await core.fs.saveConfig(config);
		}
	});

	afterEach(async () => {
		if (originalGlobalLockEnv === undefined) {
			delete process.env.USE_GLOBAL_TASK_ID_LOCK;
		} else {
			process.env.USE_GLOBAL_TASK_ID_LOCK = originalGlobalLockEnv;
		}
		await rm(testDir, { recursive: true, force: true });
	});

	async function raceWrites<T>(
		store: "saveTask" | "saveDraft",
		startFirst: (core: Core) => Promise<T>,
		startSecond: (core: Core) => Promise<T>,
	) {
		const first = new Core(testDir);
		const second = new Core(testDir);
		const firstSaving = createDeferred<void>();
		const release = createDeferred<void>();
		const secondWaiting = observeCreateLock(second);
		const writes: string[] = [];
		const saveFirst = first.fs[store].bind(first.fs);
		const saveSecond = second.fs[store].bind(second.fs);
		first.fs[store] = async (task: Task) => {
			writes.push("first");
			firstSaving.resolve();
			await release.promise;
			return saveFirst(task);
		};
		second.fs[store] = async (task: Task) => {
			writes.push("second");
			return saveSecond(task);
		};

		const initial = startFirst(first);
		const pending = [initial];
		try {
			await waitForSignal(firstSaving.promise, initial, "首次保存");
			expect(writes).toEqual(["first"]);
			const next = startSecond(second);
			pending.push(next);
			await waitForSignal(secondWaiting, next, "第二次申请创建锁");
			await expect(second.fs.withCreateLock(async () => "unexpected", { timeoutMs: 0 })).rejects.toThrow(
				CREATE_LOCK_ERROR_MESSAGE,
			);
			expect(writes).toEqual(["first"]);
			release.resolve();
			const results = await Promise.all(pending);
			expect(writes).toEqual(["first", "second"]);
			return results;
		} finally {
			release.resolve();
			await Promise.allSettled(pending);
			first.disposeContentStore();
			second.disposeContentStore();
		}
	}

	async function verifySerializedCreation() {
		await new Core(testDir).fs.createMilestone("首版");
		const results = await raceWrites(
			"saveTask",
			(core) => core.createTaskFromInput({ title: "Alpha", milestone: "m-0", dependencies: [] }, false),
			(core) => core.createTaskFromInput({ title: "Beta", milestone: "m-0", dependencies: [] }, false),
		);
		const ids = results.map(({ task }) => task.id);
		expect(new Set(ids).size).toBe(2);
		expect(ids).toEqual(["M0-001", "M0-002"]);
		expect((await new Core(testDir).fs.listTasks()).map(({ id, title }) => [id, title])).toEqual([
			["M0-001", "Alpha"],
			["M0-002", "Beta"],
		]);
	}

	it("serializes create-time writes and assigns unique ids by default", verifySerializedCreation);

	it("旧配置关闭全局锁时创建仍串行且编号唯一", async () => {
		process.env.USE_GLOBAL_TASK_ID_LOCK = "false";
		await verifySerializedCreation();
	});

	it("assigns unique ids when two draft promotions race", async () => {
		const setup = new Core(testDir);
		await setup.fs.createMilestone("首版");
		await setup.createTaskFromInput({ title: "Draft A", status: "Draft", milestone: "m-0" }, false);
		await setup.createTaskFromInput({ title: "Draft B", status: "Draft", milestone: "m-0" }, false);
		const promoted = await raceWrites(
			"saveTask",
			(core) => core.promoteDraft("draft-1", false, []),
			(core) => core.promoteDraft("draft-2", false, []),
		);
		expect(promoted).toEqual([true, true]);
		const tasks = await setup.fs.listTasks();
		expect(tasks.map((task) => task.id)).toEqual(["M0-001", "M0-002"]);
		expect(tasks.map((task) => task.title)).toEqual(["Draft A", "Draft B"]);
	});

	it("assigns unique ids when two task demotions race", async () => {
		const setup = new Core(testDir);
		await setup.fs.createMilestone("首版");
		await setup.createTaskFromInput({ title: "Task A", milestone: "m-0", dependencies: [] }, false);
		await setup.createTaskFromInput({ title: "Task B", milestone: "m-0", dependencies: [] }, false);
		await raceWrites(
			"saveDraft",
			(core) => core.demoteTask("M0-001", false),
			(core) => core.demoteTask("M0-002", false),
		);
		const drafts = await setup.fs.listDrafts();
		expect(drafts.map((draft) => draft.id)).toEqual(["DRAFT-1", "DRAFT-2"]);
		expect(drafts.map((draft) => draft.title)).toEqual(["Task A", "Task B"]);
	});

	it("assigns unique ids when two milestone creations race", async () => {
		const first = new Core(testDir);
		const second = new Core(testDir);
		const firstEnteredWrite = createDeferred<void>();
		const releaseFirstWrite = createDeferred<void>();
		let writeEntries = 0;
		const originalWrite = Bun.write;
		const milestonePathPrefix = `${testDir}/backlog/milestones/`.replace(/\\/g, "/");

		Bun.write = (async (...args: Parameters<typeof Bun.write>) => {
			const targetPath = String(args[0]).replace(/\\/g, "/");
			if (targetPath.includes(milestonePathPrefix)) {
				writeEntries += 1;
				if (targetPath.includes("alpha-milestone")) {
					firstEnteredWrite.resolve();
					await releaseFirstWrite.promise;
				}
			}
			return await originalWrite(...args);
		}) as typeof Bun.write;

		const firstCreate = first.fs.createMilestone("Alpha Milestone");
		const pending = [firstCreate];
		try {
			await waitForSignal(firstEnteredWrite.promise, firstCreate, "首次里程碑写入", 250);
			expect(writeEntries).toBe(1);
			const secondWaiting = observeCreateLock(second);
			const secondCreate = second.fs.createMilestone("Beta Milestone");
			pending.push(secondCreate);
			await waitForSignal(secondWaiting, secondCreate, "第二次申请创建锁");
			await expect(second.fs.withCreateLock(async () => "unexpected", { timeoutMs: 0 })).rejects.toThrow(
				CREATE_LOCK_ERROR_MESSAGE,
			);
			expect(writeEntries).toBe(1);
			releaseFirstWrite.resolve();
			const [createdA, createdB] = await Promise.all([firstCreate, secondCreate]);
			expect(new Set([createdA.id, createdB.id]).size).toBe(2);
			expect([createdA.id, createdB.id].sort()).toEqual(["m-0", "m-1"]);
		} finally {
			releaseFirstWrite.resolve();
			await Promise.allSettled(pending);
			Bun.write = originalWrite;
		}
	});

	it("returns a user-facing error when the create lock times out", async () => {
		const core = new Core(testDir);
		const lockEntered = createDeferred<void>();
		const releaseLock = createDeferred<void>();

		const heldLock = core.fs.withCreateLock(
			async () => {
				lockEntered.resolve();
				await releaseLock.promise;
			},
			{ timeoutMs: 5_000, retryDelayMs: 25, staleMs: 5_000 },
		);
		try {
			await Promise.race([lockEntered.promise, heldLock]);
			await expect(
				core.fs.withCreateLock(async () => undefined, {
					timeoutMs: 100,
					retryDelayMs: 25,
					staleMs: 5_000,
				}),
			).rejects.toThrow(CREATE_LOCK_ERROR_MESSAGE);
		} finally {
			releaseLock.resolve();
			await heldLock;
		}
	});
});
