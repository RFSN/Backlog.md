import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { sortByOrdinal } from "../utils/task-sorting.ts";
import { createTestDirOutsideRepository, initializeTestProject, safeCleanup } from "./test-utils.ts";

let root: string;
let core: Core;
const targetStatus = "In Progress";
const referencePath = "backlog/tasks/task-9 - reference.md";

beforeEach(async () => {
	root = await createTestDirOutsideRepository("branch-order");
	await $`git init --template= -b main`.cwd(root).quiet();
	core = new Core(root, { enableWatchers: false });
	await initializeTestProject(core, "分支排序");
	const config = await core.fs.loadConfig();
	if (!config) throw Error("缺少项目配置");
	await core.fs.saveConfig({ ...config, remoteOperations: false, checkActiveBranches: true });
});

afterEach(async () => {
	core.disposeContentStore();
	core.disposeSearchService();
	await safeCleanup(root);
});

async function prepareMove(ordinal?: number) {
	const milestone = (await core.fs.createMilestone("交付")).id;
	const create = async (title: string, status: string, ordinal?: number) =>
		(await core.createTaskFromInput({ title, status, ordinal, milestone, dependencies: [] }, false)).task;
	const first = await create("A", "To Do");
	const second = await create("B", "To Do");
	const neighbor = ordinal === undefined ? undefined : await create("L", targetStatus, 5000.0000005);
	await $`git add backlog`.cwd(root).quiet();
	await $`git commit -m "本地任务"`.cwd(root).quiet();
	await $`git switch -c review`.cwd(root).quiet();
	const position = ordinal === undefined ? "" : `ordinal: ${ordinal}\n`;
	const original = `---\nid: TASK-9\ntitle: R\nstatus: ${targetStatus}\n${position}dependencies: []\n---\n`;
	await Bun.write(join(root, referencePath), original);
	await $`git add -- ${referencePath}`.cwd(root).quiet();
	await $`git commit -m "分支任务"`.cwd(root).quiet();
	await $`git switch main`.cwd(root).quiet();
	const store = await core.getContentStore();
	await store.refreshTasks();
	const reference = store.getTasks().find((task) => task.id === "TASK-9");
	if (!reference) throw Error("缺少分支任务");
	expect(reference.branch).toBe("review");
	expect(reference.ordinal).toBe(ordinal);
	const taskIds = [first.id, second.id];
	const move = { taskIds, targetStatus, autoCommit: false };
	const verifyBranch = async () => {
		expect(await $`git show review:${referencePath}`.cwd(root).text()).toBe(original);
		expect(await Bun.file(join(root, referencePath)).exists()).toBe(false);
		expect(await core.fs.loadTask(reference.id)).toBeNull();
	};
	return { move, reference, neighbor, verifyBranch };
}

test("显式插入只读任务与紧邻本地任务之间，重载后保持整列顺序", async () => {
	const { move, reference, neighbor, verifyBranch } = await prepareMove(5000);
	if (!neighbor) throw Error("缺少本地相邻任务");
	expect((await core.fs.loadTask(neighbor.id))?.ordinal).toBe(5000.0000005);
	const orderedTaskIds = [reference.id, ...move.taskIds, neighbor.id];
	const result = await core.moveTasksToStatus({ ...move, orderedTaskIds });
	expect(result.failures).toEqual([]);
	expect(result.changedTasks.map((task) => task.id)).not.toContain(reference.id);
	await verifyBranch();
	const local = await core.fs.listTasks();
	expect(local.every((task) => task.status === targetStatus)).toBe(true);
	expect(sortByOrdinal([reference, ...local]).map((task) => task.id)).toEqual(orderedTaskIds);
});

test("只读任务缺少序号时拒绝隐式追加，所有任务文件保持原样", async () => {
	const { move, verifyBranch } = await prepareMove();
	const snapshot = async () => {
		const tasks = await core.fs.listTasks();
		return Promise.all(
			tasks.map(async (task) => {
				const path = await core.fs.getTaskWritePath(task);
				return { path, bytes: await readFile(path) };
			}),
		);
	};
	const before = await snapshot();
	expect(before).toHaveLength(2);
	await expect(core.moveTasksToStatus(move)).rejects.toThrow(/只读.*TASK-9.*序号/);
	expect(await snapshot()).toEqual(before);
	await verifyBranch();
});
