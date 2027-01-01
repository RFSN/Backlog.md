import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdir, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { createUniqueTestDir, initializeTestProject, safeCleanup } from "./test-utils.ts";

let root: string;
let core: Core;

beforeEach(async () => {
	root = createUniqueTestDir("backlog-main");
	await mkdir(root, { recursive: true });
	await $`git init -b main`.cwd(root).quiet();
	core = new Core(root);
	await initializeTestProject(core, "任务契约");
	const config = await core.fs.loadConfig();
	if (!config) throw Error("缺少配置");
	await core.fs.saveConfig({ ...config, remoteOperations: false, checkActiveBranches: true });
	await core.fs.createMilestone("release");
});

afterEach(async () => {
	core.disposeContentStore();
	core.disposeSearchService();
	await safeCleanup(root);
});

const create = async (status: string) =>
	(await core.createTaskFromInput({ title: "发布", milestone: "m-0", dependencies: [], status }, false)).task;

for (const method of ["直接", "编辑"]) {
	it(`${method}晋升保护仅存于索引的目标原文和草稿`, async () => {
		const draft = await create("Draft");
		const draftPath = String(draft.filePath);
		const original = await readFile(draftPath);
		await $`git add backlog`.cwd(root).quiet();
		await $`git commit -m "保存草稿"`.cwd(root).quiet();
		const head = await $`git rev-parse HEAD`.cwd(root).text();
		const target = "backlog/tasks/m-0 - release/M0-001.md";
		const file = join(root, target);
		await Bun.write(file, "外部暂存原文\n");
		await $`git add -- ${target}`.cwd(root).quiet();
		await unlink(file);
		const promotion =
			method === "直接"
				? core.promoteDraft(draft.id, true, [])
				: core.editTaskOrDraft(draft.id, { status: "To Do", title: "新标题", dependencies: [] }, true);
		await expect(promotion).rejects.toThrow("暂存");
		expect(await readFile(draftPath)).toEqual(original);
		expect(await Bun.file(file).exists()).toBe(false);
		expect(await $`git show :${target}`.cwd(root).text()).toBe("外部暂存原文\n");
		expect(await $`git rev-parse HEAD`.cwd(root).text()).toBe(head);
	});
}

it("关闭自动提交时晋升不检查索引", async () => {
	const draft = await create("Draft");
	core.gitOps.getIndexEntries = async () => {
		throw Error("不应读取索引");
	};
	expect(await core.promoteDraft(draft.id, false, [])).toBe(true);
	expect((await core.fs.loadTask("M0-001"))?.status).toBe("To Do");
});

const noop = () => undefined;
const screen = {
	width: 80,
	height: 24,
	leave: noop,
	enter: noop,
	render: noop,
	clearRegion: noop,
	emit: noop,
	program: { disableMouse: noop, enableMouse: noop, hideCursor: noop, showCursor: noop, input: process.stdin },
};

async function editLegacy(assignee: string, invalid = false) {
	const file = join(root, "backlog/tasks/task-7 - legacy.md");
	const original = `---\nid: TASK-7\ntitle: legacy\nstatus: To Do\nassignee: ${assignee}\ndependencies: []\n---\n原正文\n`;
	await Bun.write(file, original);
	const body = original.replace("原正文", "修改正文");
	const edited = invalid ? body.replace("dependencies: []", "dependencies: TASK-8") : body;
	let recovery: string | undefined;
	core.openEditor = async (path) => {
		recovery = path;
		expect(await Bun.file(path).text()).toBe(original);
		await Bun.write(path, edited);
		return true;
	};
	try {
		const save = core.editTaskInTui("TASK-7", screen);
		if (invalid) {
			await expect(save).rejects.toThrow("硬前置任务须为数组");
			expect(await Bun.file(file).text()).toBe(original);
			expect(await Bun.file(String(recovery)).text()).toBe(edited);
		} else {
			expect((await save).changed).toBe(true);
			const saved = await Bun.file(file).text();
			expect(saved.replace(/^updated_date: .*\n/m, "")).toBe(edited);
		}
	} finally {
		if (recovery && recovery !== file) await rm(recovery, { force: true });
	}
}

for (const assignee of ["@MrLesk", "[@alice, @bob]"]) {
	it(`外部编辑仅改正文时保留历史负责人 ${assignee} 和原编号`, () => editLegacy(assignee));
}
it("历史负责人不影响外部编辑拒绝标量依赖", () => editLegacy("@MrLesk", true));

it("批量移动以其他分支的只读任务为排序参照且不写入该任务", async () => {
	const first = await create("To Do");
	const second = await create("To Do");
	await $`git add backlog`.cwd(root).quiet();
	await $`git commit -m "保存本地任务"`.cwd(root).quiet();
	await $`git switch -c feature`.cwd(root).quiet();
	const path = "backlog/tasks/task-9 - feature.md";
	const original = "---\nid: TASK-9\ntitle: feature\nstatus: In Progress\nordinal: 5000\ndependencies: []\n---\n";
	await Bun.write(join(root, path), original);
	await $`git add -- ${path}`.cwd(root).quiet();
	await $`git commit -m "保存分支任务"`.cwd(root).quiet();
	await $`git switch main`.cwd(root).quiet();
	const taskIds = [first.id, second.id];
	const result = await core.moveTasksToStatus({ taskIds, targetStatus: "In Progress", autoCommit: false });
	expect(result.failures).toEqual([]);
	expect(result.changedTasks.map((task) => task.id)).toEqual(taskIds);
	const moved = await Promise.all(taskIds.map((id) => core.fs.loadTask(id)));
	expect(moved.map((task) => task?.status)).toEqual(["In Progress", "In Progress"]);
	expect(moved[0]?.ordinal).toBeGreaterThan(5000);
	expect(moved[1]?.ordinal).toBeGreaterThan(moved[0]?.ordinal ?? 0);
	expect(await core.fs.loadTask("TASK-9")).toBeNull();
	expect(await $`git show feature:${path}`.cwd(root).text()).toBe(original);
});
