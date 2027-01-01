import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { serializeTask } from "../markdown/serializer.ts";
import type { Task } from "../types/index.ts";
import { createTestDirOutsideRepository, initializeTestProject, safeCleanup } from "./test-utils.ts";

let root: string;
let core: Core;
let milestone: string;

beforeEach(async () => {
	root = await createTestDirOutsideRepository("backlog-main-boundaries");
	await $`git init --template= -b main`.cwd(root).quiet();
	core = new Core(root, { enableWatchers: false });
	await initializeTestProject(core, "任务边界");
	milestone = (await core.filesystem.createMilestone("交付")).id;
});

afterEach(async () => {
	core.disposeContentStore();
	await safeCleanup(root);
});

async function createLocal(title: string) {
	const { task } = await core.createTaskFromInput({ title, milestone, dependencies: [], description: "待复核" }, false);
	const path = await core.filesystem.getTaskWritePath(task);
	return { task, path };
}

describe("草稿晋升", () => {
	async function stagedDestination() {
		const draft: Task = {
			id: "DRAFT-1",
			title: "Index boundary",
			milestone,
			status: "Draft",
			createdDate: "2026-01-01",
			assignee: [],
			labels: [],
			dependencies: [],
			description: "保留草稿原文",
		};
		const path = await core.filesystem.saveDraft(draft);
		const id = `${milestone.replace("-", "").toUpperCase()}-001`;
		const destination = await core.filesystem.getTaskWritePath({ ...draft, id, status: "To Do" });
		const staged = "仅存在于暂存区的独立原文\n";
		const objectId = (await $`git hash-object -w --stdin < ${Buffer.from(staged)}`.cwd(root).quiet()).text().trim();
		const index = mock(async (file: string) =>
			basename(file) === basename(destination) ? [{ mode: "100644", objectId, stage: 0 }] : [],
		);
		core.gitOps.getIndexEntries = index;
		expect(await Bun.file(destination).exists()).toBe(false);
		return { path, draft, destination, index, id, objectId, staged };
	}

	test("开启自动提交时拒绝仅在索引中存在的目标，原文和草稿均保留", async () => {
		const { path, draft, destination, index, objectId, staged } = await stagedDestination();
		const original = await readFile(path);
		const head = await core.gitOps.resolveCommit("HEAD");
		const promoted = mock();
		const result = await core.promoteDraft(draft.id, true, [], promoted).catch((error: unknown) => {
			expect(error).toBeInstanceOf(Error);
			return false;
		});
		expect(result).toBe(false);
		expect(index.mock.calls.map(([file]) => basename(file))).toContain(basename(destination));
		expect(promoted).not.toHaveBeenCalled();
		expect(await readFile(path)).toEqual(original);
		expect(await Bun.file(destination).exists()).toBe(false);
		expect((await $`git cat-file blob ${objectId}`.cwd(root).quiet()).text()).toBe(staged);
		expect(await core.gitOps.resolveCommit("HEAD")).toBe(head);
	});

	test("关闭自动提交时跳过索引并晋升至同一目标", async () => {
		const { path, draft, destination, index, id } = await stagedDestination();
		expect(await core.promoteDraft(draft.id, false, [])).toBe(true);
		expect(index).not.toHaveBeenCalled();
		expect(await Bun.file(path).exists()).toBe(false);
		expect(await Bun.file(destination).text()).toContain("保留草稿原文");
		expect(await core.filesystem.loadTask(id)).toMatchObject({ id, dependencies: [], milestone });
	});
});

describe("外部编辑历史任务", () => {
	async function legacyTask(assignee: string, dependencies = "[]") {
		const { task, path } = await createLocal("Legacy");
		const original = Buffer.from(
			`---\nid: ${task.id}\ntitle: Legacy\nstatus: To Do\nassignee:${assignee}\ncreated_date: '2026-01-01'\nmilestone: ${milestone}\ndependencies: []\n---\n\n## Description\n\n<!-- SECTION:DESCRIPTION:BEGIN -->\n待复核\n\n---\n\n负责人 @ops\n<!-- SECTION:DESCRIPTION:END -->\n`,
		);
		await writeFile(path, original);
		const editor = mock(async (file: string) => {
			const content = await readFile(file, "utf8");
			await writeFile(
				file,
				content.replace("待复核", "复核完成").replace("dependencies: []", `dependencies: ${dependencies}`),
			);
			return true;
		});
		core.openEditor = editor;
		const screen = {
			program: {
				input: new EventEmitter(),
				disableMouse: mock(),
				enableMouse: mock(),
				hideCursor: mock(),
				showCursor: mock(),
			},
			leave: mock(),
			enter: mock(),
			render: mock(),
			clearRegion: mock(),
			emit: mock(),
			width: 80,
			height: 24,
		};
		const edit = () => core.editTaskInTui(task.id, screen);
		return { id: task.id, path, original, edit, editor };
	}

	for (const [kind, field, expected] of [
		["标量", " @ops", ["@ops"]],
		["列表", " \n  - @ops\n  - @qa", ["@ops", "@qa"]],
		["冒号后直接换行的列表", "\n  - @ops\n  - @qa", ["@ops", "@qa"]],
	] as const) {
		test(`${kind}负责人保留编号、顺序与正文分隔符`, async () => {
			const { id, path, edit, editor } = await legacyTask(field);
			const result = await edit();
			expect(result).toMatchObject({ changed: true });
			expect(editor).toHaveBeenCalled();
			const saved = await core.filesystem.loadTask(id);
			expect(saved).toMatchObject({ id, assignee: [...expected] });
			const content = await readFile(path, "utf8");
			expect(content.match(/^---$/gm)).toHaveLength(3);
			expect(content).toContain("复核完成\n\n---\n\n负责人 @ops");
			expect(content).not.toContain("待复核");
		});
	}

	for (const invalid of ["false", "{ id: M0-001 }", "[42]"]) {
		test(`依赖类型 ${invalid} 非法时保留原文件字节`, async () => {
			const { original, path, edit, editor } = await legacyTask(" @ops", invalid);
			try {
				await expect(edit()).rejects.toThrow(/前置任务/);
				expect(editor).toHaveBeenCalled();
				expect(await readFile(path)).toEqual(original);
			} finally {
				const recovery = editor.mock.calls[0]?.[0];
				if (recovery && dirname(recovery) === tmpdir() && basename(recovery).startsWith("backlog-")) {
					await safeCleanup(recovery);
				}
			}
		});
	}
});

describe("批量移动", () => {
	async function prepareMove() {
		const first = await createLocal("First");
		const last = await createLocal("Last");
		const reference = {
			...first.task,
			id: "M9-023",
			title: "Reference",
			status: "In Progress",
			milestone: "m-9",
			source: "local-branch",
			branch: "review",
			filePath: join(core.filesystem.tasksDir, "M9-023.md"),
			ordinal: 5000,
		} satisfies Task;
		const branchPath = relative(root, reference.filePath);
		const git = core.gitOps;
		const commit = "a".repeat(40);
		git.listRecentBranchTips = async () => [{ name: "review", commit, current: false }];
		git.listRecentBranches = async () => ["review"];
		git.listLocalBranches = async () => ["review"];
		git.listFilesInTree = async (_, directory) => (branchPath.startsWith(directory) ? [branchPath] : []);
		git.getBranchLastModifiedMap = async (_, directory) =>
			branchPath.startsWith(directory) ? new Map([[branchPath, new Date()]]) : new Map();
		git.showFile = async (_, file) => {
			if (file !== branchPath) throw Error(`分支中不存在文件 ${file}`);
			return serializeTask(reference);
		};
		const store = await core.getContentStore();
		await store.refreshTasks();
		expect(store.getTasks()).toContainEqual(
			expect.objectContaining({ id: reference.id, source: "local-branch", status: "In Progress", ordinal: 5000 }),
		);
		const move = {
			taskIds: [first.task.id, last.task.id],
			targetStatus: reference.status,
			orderedTaskIds: [reference.id, first.task.id, last.task.id],
			autoCommit: false,
		};
		return { first, last, reference, move };
	}

	test("两项本地任务按序移到其他分支的只读参照之后", async () => {
		const { first, last, reference, move } = await prepareMove();
		const result = await core.moveTasksToStatus(move);
		expect(result.failures).toEqual([]);
		expect(result.movedTasks.map(({ id }) => id).sort()).toEqual([...move.taskIds].sort());
		expect(result.changedTasks.map(({ id }) => id)).not.toContain(reference.id);
		expect(await Bun.file(reference.filePath).exists()).toBe(false);
		const tasks = await core.filesystem.listTasks();
		expect(tasks.map(({ id }) => id).sort()).toEqual([...move.taskIds].sort());
		const leading = tasks.find(({ id }) => id === first.task.id);
		const trailing = tasks.find(({ id }) => id === last.task.id);
		expect(leading?.status).toBe("In Progress");
		expect(trailing?.status).toBe("In Progress");
		expect(leading?.ordinal).toBeGreaterThan(5000);
		expect(trailing?.ordinal).toBeGreaterThan(leading?.ordinal ?? Number.POSITIVE_INFINITY);
	});

	test("等待批量写锁时另一写入者已更新末项，拒绝覆盖新正文", async () => {
		const { last, move } = await prepareMove();
		const filesystem = core.filesystem;
		const acquire = filesystem.withTaskLocks.bind(filesystem);
		const latest = (await readFile(last.path, "utf8")).replace("待复核", "并发更新");
		expect(latest).toContain("并发更新");
		let edited = false;
		filesystem.withTaskLocks = async (tasks, run) => {
			if (!edited && tasks.some(({ id }) => id === last.task.id)) {
				edited = true;
				await writeFile(last.path, latest);
			}
			return acquire(tasks, run);
		};
		const refusal = await core.moveTasksToStatus(move).then(
			({ failures }) => failures.some(({ taskId }) => taskId === last.task.id),
			(error: unknown) => error instanceof Error,
		);
		expect(edited).toBe(true);
		expect(refusal).toBe(true);
		expect(await readFile(last.path, "utf8")).toBe(latest);
	});
});
