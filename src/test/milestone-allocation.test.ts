import { afterEach, beforeEach, expect, it } from "bun:test";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { McpServer } from "../mcp/server.ts";
import { registerTaskTools } from "../mcp/tools/tasks/index.ts";
import { BacklogServer } from "../server/index.ts";
import { nextMilestoneTaskId } from "../utils/prefix-config.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, initializeTestProject, safeCleanup } from "./test-utils.ts";

it("固定种子 73129 验证序号进位和非法前后缀隔离", () => {
	let seed = 73129;
	for (let step = 0; step < 256; step++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const body = String(seed + 1).padStart(3, "0");
		expect(nextMilestoneTaskId([`m0-${body}`, "M1-99999999999", "XM0-99999999999", "M0-99999999999x"], "m-0")).toBe(
			`M0-${String(seed + 2).padStart(3, "0")}`,
		);
	}
	expect(nextMilestoneTaskId([`M0-${"9".repeat(50000)}`], "m-0")).toBe(`M0-1${"0".repeat(50000)}`);
});
let root: string;
let core: Core;
beforeEach(async () => {
	root = await createTestDirOutsideRepository("milestone-allocation");
	await $`git init -b main`.cwd(root).quiet();
	core = new Core(root);
	await initializeTestProject(core, "分号");
	const config = await core.fs.loadConfig();
	if (!config) throw Error("缺少配置");
	await core.fs.saveConfig({
		...config,
		remoteOperations: false,
		checkActiveBranches: false,
		prefixes: { task: "BACK" },
		zeroPaddedIds: 6,
	});
	await core.fs.createMilestone("首版");
	await core.fs.createMilestone("次版");
});
afterEach(async () => {
	core.disposeContentStore();
	core.disposeSearchService();
	await safeCleanup(root);
});
const create = (milestone?: string, parentTaskId?: string) =>
	core.createTaskFromInput({ title: "任务", milestone, parentTaskId, dependencies: [] }, false);
it("历史用户名在本地完成目录保留正文编号", async () => {
	const path = join(root, "backlog/completed/back-1 - old.md");
	const content = "---\nid: M0-007\nassignee: @MrLesk\nreporter: @owner\n---\n";
	await Bun.write(path, content);
	expect((await core.fs.allocateTaskIdentity({ milestone: "m-0" })).id).toBe("M0-008");
	expect(await Bun.file(path).text()).toBe(content);
});
it("历史用户名在仅分支归档中保留文件名和正文编号", async () => {
	await $`git add .`.cwd(root).quiet();
	await $`git commit -m initial`.cwd(root).quiet();
	await $`git switch -c legacy`.cwd(root).quiet();
	const path = join(core.fs.archiveTasksDir, "M1-004.md");
	await Bun.write(path, "---\nid: M0-009\nassignee: [@alice, @bob]\n---\n");
	await $`git add -f ${path}`.cwd(root).quiet();
	await $`git commit -m legacy`.cwd(root).quiet();
	await $`git switch main`.cwd(root).quiet();
	expect(await Bun.file(path).exists()).toBe(false);
	expect((await core.fs.allocateTaskIdentity({ milestone: "m-0" })).id).toBe("M0-010");
	expect((await core.fs.allocateTaskIdentity({ milestone: "m-1" })).id).toBe("M1-005");
});
it("历史用户名不能掩盖损坏的文件头或缺失的编号", async () => {
	const path = join(core.fs.archiveTasksDir, "M0-001.md");
	for (const fields of ["id: M0-001\nlabels: [", "title: missing"]) {
		await Bun.write(path, `---\nassignee: @alice\n${fields}\n---\n`);
		await expect(core.fs.allocateTaskIdentity({ milestone: "m-0" })).rejects.toThrow("无法核对编号");
	}
});
it("旧父任务拒绝且保留旧号原文，重复修复按里程碑分号", async () => {
	const { task, filePath } = await create("首版");
	if (!filePath) throw Error("缺少文件");
	const old = await core.fs.saveTask({ ...task, filePath: undefined, id: "BACK-7" });
	const before = await Bun.file(old).text();
	await expect(create("首版", "BACK-7")).rejects.toThrow("里程碑父任务编号");
	await copyFile(filePath, join(core.fs.tasksDir, "m0-001 - extra.md"));
	const plan = await core.previewDuplicateTaskIdRepair();
	expect(plan.blockedReasons).toEqual([]);
	expect(plan.changes.map((item) => item.newId)).toEqual(["M0-002"]);
	await core.repairDuplicateTaskIds(plan.fingerprint);
	expect(await core.fs.loadTask("M0-002")).toMatchObject({ milestone: "m-0" });
	expect(await Bun.file(old).text()).toBe(before);
});
it("独立分号、父子继承与归档占号", async () => {
	expect((await create("首版")).task).toMatchObject({ id: "M0-001", milestone: "m-0" });
	expect((await create("M-1")).task.id).toBe("M1-001");
	expect((await create(undefined, "m0-001")).task.id).toBe("M0-001.01");
	expect((await create("m-0", "M0-001.01")).task.id).toBe("M0-001.01.01");
	await expect(create("次版", "M0-001")).rejects.toThrow("子任务与父任务的里程碑必须一致");
	await core.archiveTask("M1-001", false);
	expect((await create("次版")).task.id).toBe("M1-002");
});
it("无效、缺失、重名、重复编号和归档零写入", async () => {
	await core.fs.archiveMilestone("m-1");
	await core.fs.createMilestone("首版");
	for (const value of [undefined, "", "首版", "m-1", "次版", "m-01", "0", "m-0x", "xm-0", `m-${"9".repeat(50000)}`])
		await expect(create(value)).rejects.toThrow("活动里程碑");
	const path = await core.fs.getMilestoneFilePath("m-0");
	if (!path) throw Error("缺少文件");
	await copyFile(path, join(core.fs.milestonesDir, "m-0 - duplicate.md"));
	await expect(create("m-0")).rejects.toThrow("里程碑不存在、已归档或不唯一");
	expect(await core.fs.listTasks()).toEqual([]);
});
it("草稿晋升失败保留原文，状态转换和直接晋升按里程碑分号", async () => {
	const draft = await core.createTaskFromInput({ title: "草稿", status: "Draft" }, false);
	const file = Bun.file(draft.filePath ?? "");
	const before = await file.text();
	await expect(core.promoteDraft(draft.task.id, false, [])).rejects.toThrow("缺少活动里程碑");
	expect(await file.text()).toBe(before);
	expect(
		(await core.editTaskOrDraft(draft.task.id, { status: "To Do", milestone: "次版", dependencies: [] }, false)).task
			.id,
	).toBe("M1-001");
	const child = await core.createTaskFromInput({ title: "子草稿", status: "Draft", parentTaskId: "M1-001" }, false);
	expect(child.task.milestone).toBe("m-1");
	expect(await core.promoteDraft(child.task.id, false, [])).toBe(true);
	expect(await core.fs.loadTask("M1-001.01")).toMatchObject({ parentTaskId: "M1-001" });
});
it("工作树并发分号、已知分支占号和并发创建里程碑", async () => {
	await $`git add .`.cwd(root).quiet();
	await $`git commit -m initial`.cwd(root).quiet();
	const sibling = join(root, "other");
	await $`git worktree add -b other ${sibling}`.cwd(root).quiet();
	const other = new Core(sibling);
	try {
		const creations = [
			create("m-0"),
			other.createTaskFromInput({ title: "并发", milestone: "m-0", dependencies: [] }, false),
		] as const;
		await Promise.allSettled(creations);
		const results = await Promise.all(creations);
		expect(results.map((r) => r.task.id).sort()).toEqual(["M0-001", "M0-002"]);
		const writes = [core.fs.createMilestone("第三"), other.fs.createMilestone("第四")];
		await Promise.allSettled(writes);
		const milestones = await Promise.all(writes);
		expect(milestones.map((m) => m.id).sort()).toEqual(["m-2", "m-3"]);
		await other.fs.saveTask({ ...results[1].task, filePath: undefined, id: "M0-999" });
		await $`git add .`.cwd(sibling).quiet();
		await $`git commit -m occupied`.cwd(sibling).quiet();
		await $`git switch --detach main`.cwd(sibling).quiet();
		expect((await create("m-0")).task.id).toBe("M0-1000");
	} finally {
		other.disposeContentStore();
		other.disposeSearchService();
	}
});
it("CLI、MCP、网页共用分号和缺失校验", async () => {
	const cli = getTestCliPath();
	const missing = await $`bun ${cli} task create Test --no-deps`.cwd(root).quiet().nothrow();
	expect(missing.exitCode).not.toBe(0);
	expect(missing.stderr.toString()).toContain("里程碑");
	expect((await $`bun ${cli} task create Test -m m-0 --no-deps`.cwd(root).quiet()).text()).toContain("M0-001");
	const server = new McpServer(root, "测试");
	try {
		const config = await server.fs.loadConfig();
		if (!config) throw Error("缺少配置");
		registerTaskTools(server, config);
		const call = (milestone?: string) =>
			server.testInterface.callTool({
				params: { name: "task_create", arguments: { title: "测试", milestone, dependencies: [] } },
			});
		expect((await call()).isError).toBe(true);
		expect(JSON.stringify((await call("首版")).content)).toContain("M0-002");
	} finally {
		await server.stop();
	}
	const web = new BacklogServer(root);
	try {
		await web.start(0, false);
		const post = (milestone?: string) =>
			fetch(`http://127.0.0.1:${web.getPort()}/api/tasks`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "网页", milestone, dependencies: [] }),
			});
		expect((await post()).status).toBe(400);
		expect(await (await post("首版")).json()).toMatchObject({ id: "M0-003" });
	} finally {
		await web.stop();
	}
});
