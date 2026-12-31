import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { BranchTaskLoader } from "../core/task-loader.ts";
import { McpServer } from "../mcp/server.ts";
import { registerTaskTools } from "../mcp/tools/tasks/index.ts";
import { BacklogServer } from "../server/index.ts";
import type { Task } from "../types/index.ts";
import { canonicalTaskId, isValidTaskId, normalizeTaskId, resolveTaskById, taskIdsEqual } from "../utils/task-id.ts";
import { extractTaskIdFromFilename, getTaskPath } from "../utils/task-path.ts";
import { applyTaskFilters } from "../utils/task-search.ts";
import { compareTaskIdsDescending } from "../utils/task-sorting.ts";
import { buildTaskIdIndex, resolveTaskReference } from "../web/utils/task-id-links.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createUniqueTestDir, initializeFilesystemTestProject, safeCleanup } from "./test-utils.ts";

it("固定种子 73129 的完整编号保留作用域、层级和精度", () => {
	let seed = 73129;
	for (let step = 0; step < 256; step++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const scope = seed % 17;
		const body = String((seed % 2000) + 1).padStart(3, "0") + (step % 2 ? ".01.2" : "");
		const id = `M${scope}-${body}`;
		expect(isValidTaskId(id)).toBe(true);
		expect(normalizeTaskId(id.toLowerCase(), "BACK")).toBe(id);
		expect(canonicalTaskId(id.toLowerCase())).toBe(id);
		expect(extractTaskIdFromFilename(`${id} - Test.md`)).toBe(id);
		for (const other of [body, `BACK-${body}`, `M${scope + 1}-${body}`, `${id}x`, `x${id}`]) {
			expect(taskIdsEqual(id, other)).toBe(false);
			expect(taskIdsEqual(other, id)).toBe(false);
		}
		expect(taskIdsEqual(`BACK-000${body}`, `back-${body}`)).toBe(true);
	}
	const long = `M0-${"9".repeat(50000)}`;
	expect(taskIdsEqual(long, long.toLowerCase())).toBe(true);
	expect(taskIdsEqual(long, `${long}0`)).toBe(false);
	expect(taskIdsEqual("M0-001.1", "M0-001.01")).toBe(false);
	expect(isValidTaskId("M0-0001")).toBe(false);
	expect(isValidTaskId("M0-1000")).toBe(true);
	for (const invalid of ["M01-001", "M0-1", "M0-000", "M0-001.", "M0-001x", "XM0-001", "M0-001.0", `${long}!`])
		expect(isValidTaskId(invalid)).toBe(false);
});

describe("已有里程碑任务", () => {
	let root: string;
	let core: Core;
	let first: Task & { filePath: string };
	let second: Task & { filePath: string };
	const write = async (id: string, milestone?: string, parentTaskId?: string) => {
		const task: Task = {
			id,
			title: "记录",
			status: "To Do",
			createdDate: "2026-08-10",
			labels: ["原值"],
			dependencies: [],
			assignee: [],
			milestone,
			parentTaskId,
		};
		return { ...task, filePath: await core.fs.saveTask(task) };
	};
	beforeEach(async () => {
		root = createUniqueTestDir("milestone-identity");
		await mkdir(root, { recursive: true });
		core = new Core(root);
		await initializeFilesystemTestProject(core, "编号");
		first = await write("M0-001", "m-0");
		second = await write("M1-001", "m-1");
	});
	afterEach(async () => {
		core.disposeSearchService();
		core.disposeContentStore();
		await safeCleanup(root);
	});
	it("命令行按完整编号查询、编辑和筛选", async () => {
		const cli = getTestCliPath();
		const detail = await $`bun ${cli} task view m0-001 --plain`.cwd(root).quiet();
		expect(detail.text()).toContain(first.id);
		await $`bun ${cli} task edit m0-001 -t Updated`.cwd(root).quiet();
		const list = await $`bun ${cli} task list --search M0-001 --plain`.cwd(root).quiet();
		expect(list.text()).toContain("Updated");
		expect(list.text()).not.toContain(second.id);
	});
	it("MCP 查询与列表过滤", async () => {
		const server = new McpServer(root, "测试");
		try {
			const config = await server.fs.loadConfig();
			if (!config) throw new Error("配置缺失");
			registerTaskTools(server, config);
			const call = async (name: string, args: Record<string, string>) =>
				JSON.stringify((await server.testInterface.callTool({ params: { name, arguments: args } })).content);
			expect(await call("task_view", { id: "m1-001" })).toContain(second.id);
			const list = await call("task_list", { search: "m0-001" });
			expect(list).toContain(first.id);
			expect(list).not.toContain(second.id);
		} finally {
			await server.stop();
		}
	});
	it("网页接口读取、列表筛选、拒绝跨里程碑编辑", async () => {
		const server = new BacklogServer(root);
		try {
			await server.start(0, false);
			const endpoint = `http://127.0.0.1:${server.getPort()}/api/tasks`;
			expect(await (await fetch(`${endpoint}/m0-001`)).json()).toMatchObject({ id: first.id });
			expect((await fetch(`${endpoint}/001`)).status).toBe(404);
			const list = await (await fetch(`${endpoint}?milestone=m-1`)).json();
			expect(list).toMatchObject([{ id: second.id }]);
			expect(
				(
					await fetch(`${endpoint}/m0-001`, {
						method: "PUT",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ milestone: "m-1" }),
					})
				).status,
			).toBe(400);
		} finally {
			await server.stop();
		}
	});
	it("同尾号、历史号和网页引用相互隔离", async () => {
		const legacy = await write("TASK-001");
		const child = await write("M0-001.01", "m-0", first.id);
		const tasks = await core.fs.listTasks();
		expect(tasks.map((t) => t.id).sort()).toEqual([first.id, child.id, second.id, legacy.id]);
		expect(await getTaskPath("m0-001", core)).toBe(first.filePath);
		expect(resolveTaskById(tasks, "001")).toMatchObject({ status: "found", task: { id: legacy.id } });
		expect(resolveTaskReference(buildTaskIdIndex(tasks), "m1-001")?.id).toBe(second.id);
		expect(applyTaskFilters(tasks, { query: "m0-001" }).map((t) => t.id)).toEqual([first.id]);
		expect(applyTaskFilters(tasks, { query: "001" }).map((t) => t.id)).toEqual([legacy.id]);
		expect(applyTaskFilters(tasks, { query: "X0-001" }).some((task) => task.id === first.id)).toBe(false);
		expect(await core.getTask("M0-1")).toBeNull();
		expect(await core.getTask("BACK-001")).toBeNull();
		expect(applyTaskFilters(tasks, { parentTaskId: "m0-001" }).map((t) => t.id)).toEqual([child.id]);
		expect(compareTaskIdsDescending(first.id, child.id)).toBeLessThan(0);
		expect(compareTaskIdsDescending("M0-001", "M1-001.01")).toBeGreaterThan(0);
	});
	it("跨里程碑依赖、归档恢复和历史原文", async () => {
		const legacy = await write("TASK-001");
		const previous = await Bun.file(legacy.filePath).text();
		const edited = await core.updateTaskFromInput("m0-001", { dependencies: ["m1-001"] }, false);
		expect(edited.dependencies).toEqual([second.id]);
		expect(await core.archiveTask("m1-001", false)).toBe(true);
		expect((await core.getTask(second.id))?.source).toBe("archived");
		expect(await core.restoreTask("m1-001", false)).toBe(true);
		expect((await core.getTask(first.id))?.dependencies).toEqual([second.id]);
		expect(await Bun.file(legacy.filePath).text()).toBe(previous);
		expect(await core.archiveTask("task-001", false)).toBe(true);
		expect(await core.restoreTask("TASK-001", false)).toBe(true);
		expect((await core.updateTaskFromInput("task-001", { title: "历史" }, false)).id).toBe(legacy.id);
	});
	it("清除、跨里程碑移动和混合批量移动均不写入", async () => {
		const legacy = await write("TASK-001");
		const previous = await Bun.file(first.filePath).text();
		for (const milestone of [null, "", "m-1"])
			await expect(core.updateTaskFromInput(first.id, { milestone, title: "禁止" }, false)).rejects.toThrow("里程碑");
		await expect(
			core.moveTasksToStatus({
				taskIds: [legacy.id, first.id],
				targetStatus: "Done",
				targetMilestone: "m-1",
				autoCommit: false,
			}),
		).rejects.toThrow("里程碑");
		expect((await core.getTask(legacy.id))?.status).toBe("To Do");
		expect(await Bun.file(first.filePath).text()).toBe(previous);
	});
	it("重复编号拒绝读取和编辑", async () => {
		await core.fs.saveTask({ ...first, filePath: undefined, title: "重复" });
		await expect(core.getTask("m0-001")).rejects.toThrow(/ambiguous/i);
		await expect(core.updateTaskFromInput("m0-001", { title: "禁止" }, false)).rejects.toThrow(/ambiguous/i);
	});
	it("已知分支读取嵌套的活动和归档编号", async () => {
		const paths = ["backlog/tasks/m-0/M0-001 - A.md", "backlog/archive/tasks/m-1/m1-001 - B.md"];
		core.git.getCurrentBranch = async () => "main";
		core.git.showFile = async (_ref, path) => Bun.file((path === paths[0] ? first : second).filePath).text();
		core.git.listFilesInTree = async () => paths;
		core.git.getBranchLastModifiedMap = async () => new Map(paths.map((path) => [path, new Date()]));
		const { entries } = await new BranchTaskLoader(core.git).load(
			[{ name: "branch", commit: "a".repeat(40), current: false }],
			await core.fs.loadConfig(),
			[],
			true,
		);
		expect(entries.map((e) => e.id).sort()).toEqual([first.id, second.id]);
	});
});
