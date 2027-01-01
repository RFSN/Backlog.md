import { afterEach, beforeEach, expect, it } from "bun:test";
import { copyFile, mkdir, realpath, rename, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { $ } from "bun";
import { runTaskCreateWizard } from "../commands/task-wizard.ts";
import { Core } from "../core/backlog.ts";
import { applyDuplicateTaskIdRepair, installFileNoReplace } from "../core/duplicate-task-repair.ts";
import { CREATE_LOCK_ERROR_MESSAGE, FileSystem } from "../file-system/operations.ts";
import { McpServer } from "../mcp/server.ts";
import { registerTaskTools } from "../mcp/tools/tasks/index.ts";
import { BacklogServer } from "../server/index.ts";
import { createTaskComposerValues, openTaskComposer, toTaskCreateInput } from "../ui/components/task-composer.ts";
import { createScreen } from "../ui/tui.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, initializeTestProject, safeCleanup } from "./test-utils.ts";

let root: string;
let core: Core;
const create = () => core.createTaskFromInput({ title: "首项", milestone: "m-0", dependencies: [] }, false);
beforeEach(async () => {
	root = await createTestDirOutsideRepository("scope-safety");
	await $`git init -b main`.cwd(root).quiet();
	core = new Core(root);
	await initializeTestProject(core, "分号");
	const config = await core.fs.loadConfig();
	if (!config) throw Error("配置缺失");
	await core.fs.saveConfig({ ...config, remoteOperations: false, checkActiveBranches: false });
	await core.fs.createMilestone("首版");
	await $`git add .`.cwd(root).quiet();
	await $`git commit -m initial`.cwd(root).quiet();
});
afterEach(async () => {
	core.disposeContentStore();
	core.disposeSearchService();
	await safeCleanup(root);
});
it("纯编号保存后仍可编辑、归档、恢复和占号", async () => {
	const { filePath } = await create();
	if (!filePath) throw Error("文件缺失");
	const pure = join(dirname(filePath), "M0-001.md");
	if (filePath !== pure) await rename(filePath, pure);
	expect((await core.fs.listTasks()).map((t) => t.id)).toEqual(["M0-001"]);
	await core.updateTaskFromInput("m0-001", { title: "更新" }, false);
	expect(await Bun.file(pure).exists()).toBe(true);
	expect(await core.archiveTask("M0-001", false)).toBe(true);
	expect((await create()).task.id).toBe("M0-002");
	await core.restoreTask("M0-001", false);
	expect(basename((await core.fs.loadTask("M0-001"))?.filePath ?? "")).toBe("M0-001.md");
});
it("关闭分支展示时保留 HEAD 子串分支及同路径远端跟踪分支的正文号", async () => {
	await $`git switch -c feature/HEAD-fix`.cwd(root).quiet();
	const file = join(core.fs.backlogDir, "completed", "M0-001.md");
	await Bun.write(file, "---\nid: M0-005\nmilestone: m-0\ntitle: A\n---\n");
	await $`git add .`.cwd(root).quiet();
	await $`git commit -m branch`.cwd(root).quiet();
	await $`git update-ref refs/remotes/origin/other HEAD`.cwd(root).quiet();
	await Bun.write(file, "---\nid: M0-009\nmilestone: m-0\ntitle: B\n---\n");
	await $`git commit -am other`.cwd(root).quiet();
	await $`git switch main`.cwd(root).quiet();
	expect((await create()).task.id).toBe("M0-010");
});
it("未提交的兄弟树归档文件与里程碑按文件名、正文同时占号", async () => {
	const sibling = join(root, "other");
	await $`git worktree add -b other ${sibling}`.cwd(root).quiet();
	await Bun.write(
		join(sibling, "backlog/archive/tasks/m-0/m0-001 - A.md"),
		"---\nid: M0-002\nmilestone: m-0\ntitle: A\n---\n",
	);
	await Bun.write(join(sibling, "backlog/archive/milestones/m-2 - B.md"), "---\nid: m-5\ntitle: B\n---\n");
	expect((await create()).task.id).toBe("M0-003");
	expect((await core.fs.createMilestone("新版")).id).toBe("m-6");
});
it("嵌套项目的符号链接与物理路径只计入兄弟树同一项目的占号", async () => {
	const project = join(await realpath(root), "packages/app");
	const alias = join(root, "alias");
	const sibling = join(root, "other");
	await mkdir(project, { recursive: true });
	await symlink(project, alias, "junction");
	const physical = new FileSystem(project);
	await physical.createMilestone("首版");
	await $`git worktree add -b other ${sibling}`.cwd(root).quiet();
	await Bun.write(join(sibling, "backlog/tasks/M0-099.md"), "---\nid: M0-099\n---\n");
	const archive = join(sibling, "packages/app/backlog/archive");
	await Bun.write(join(archive, "tasks/m-0/M0-007.md"), "---\nid: M0-007\n---\n");
	await Bun.write(join(archive, "milestones/m-4.md"), "---\nid: m-4\ntitle: 归档\n---\n");
	const linked = new FileSystem(alias);
	await physical.withCreateLock(async () => {
		await expect(linked.withCreateLock(async () => "unexpected", { timeoutMs: 0 })).rejects.toThrow(
			CREATE_LOCK_ERROR_MESSAGE,
		);
	});
	for (const filesystem of [physical, linked]) {
		expect((await filesystem.allocateTaskIdentity({ milestone: "m-0" })).id).toBe("M0-008");
	}
	expect((await linked.createMilestone("新版")).id).toBe("m-5");
});
it("损坏的重复记录不能被展示列表隐藏", async () => {
	await Bun.write(join(core.fs.milestonesDir, "m-0 - broken.md"), "---\nid: m-0\ntitle: B\ndue_date: xxx\n---\n");
	await expect(create()).rejects.toThrow("里程碑");
	expect(await core.fs.listTasks()).toHaveLength(0);
});
it("草稿编辑与晋升拒绝歧义及非法别名，原文不变", async () => {
	await core.fs.createMilestone("首版");
	await core.fs.archiveMilestone("m-1");
	const draft = await core.createTaskFromInput({ status: "Draft", title: "草稿" }, false);
	const source = Bun.file(draft.filePath ?? "");
	const before = await source.text();
	const cli = getTestCliPath();
	const id = draft.task.id;
	const promotion = await $`bun ${cli} draft promote ${id} --no-deps`.cwd(root).quiet().nothrow();
	expect(promotion.exitCode).not.toBe(0);
	expect(promotion.stderr.toString()).toContain("draft edit");
	expect(await source.text()).toBe(before);
	expect((await $`bun ${cli} draft edit ${id} -m 首版`.cwd(root).quiet().nothrow()).exitCode).not.toBe(0);
	const server = new McpServer(root, "测试");
	const web = new BacklogServer(root);
	try {
		const config = await server.fs.loadConfig();
		if (!config) throw Error("配置缺失");
		registerTaskTools(server, config);
		await web.start(0, false);
		const promote = await fetch(`http://127.0.0.1:${web.getPort()}/api/drafts/${id}/promote`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dependencies: [] }),
		});
		expect(promote.status).toBe(400);
		expect(await promote.text()).toContain("draft edit");
		expect(await source.text()).toBe(before);
		for (const milestone of ["首版", "m-00", "0"]) {
			const args = { id, status: "To Do", milestone, dependencies: [] };
			expect((await server.testInterface.callTool({ params: { name: "task_edit", arguments: args } })).isError).toBe(
				true,
			);
			const result = await fetch(`http://127.0.0.1:${web.getPort()}/api/tasks/${id}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(args),
			});
			expect(result.status).toBe(400);
			expect(await source.text()).toBe(before);
		}
		expect(await core.fs.listTasks()).toHaveLength(0);
	} finally {
		await server.stop();
		await web.stop();
	}
});
it("向导与看板提交所选完整编号", async () => {
	const milestones = await core.fs.listMilestones();
	const input = await runTaskCreateWizard({
		statuses: ["To Do"],
		milestones,
		initialTitle: "测试",
		promptImpl: async (q) => {
			if (q.name === "dependencies") return { dependencies: "--no-deps" };
			return { [q.name]: q.name === "milestone" ? "m-0" : (q.initial ?? "") };
		},
	});
	expect(input?.milestone).toBe("m-0");
	expect(input?.dependencies).toEqual([]);
	const values = { ...createTaskComposerValues(["To Do"]), title: "测试", milestone: "m-0", dependencies: [] };
	expect(toTaskCreateInput(values).dependencies).toEqual([]);
	expect(toTaskCreateInput(values).milestone).toBe("m-0");
});
it("纯号修复校验旧预览并在第二次安装失败时回滚", async () => {
	const { filePath } = await create();
	if (!filePath) throw Error("文件缺失");
	const files = ["a", "z"].map((dir) => join(core.fs.tasksDir, dir, "M0-001.md"));
	for (const path of files) {
		await mkdir(dirname(path), { recursive: true });
		await copyFile(filePath, path);
	}
	const plan = await core.previewDuplicateTaskIdRepair();
	expect(plan.changes.length).toBe(2);
	const change = plan.changes[0];
	if (!change) throw Error("预览缺失");
	const source = join(root, change.sourcePath);
	const before = await Bun.file(source).text();
	await Bun.write(source, `${before}changed`);
	await expect(core.repairDuplicateTaskIds(plan.fingerprint)).rejects.toThrow("changed after");
	const refreshed = await core.previewDuplicateTaskIdRepair();
	await expect(
		applyDuplicateTaskIdRepair(core, refreshed.fingerprint, {
			installFile: async (staged, target, index) => {
				if (index === 1) throw Error("安装失败");
				await installFileNoReplace(staged, target);
			},
		}),
	).rejects.toThrow("安装失败");
	expect(await Bun.file(source).text()).toBe(`${before}changed`);
	expect((await core.fs.listTasks()).map((t) => t.id)).toEqual(["M0-001", "M0-001", "M0-001"]);
	const originals = await Promise.all([filePath, ...files].map((path) => Bun.file(path).text()));
	let external = "";
	await expect(
		applyDuplicateTaskIdRepair(core, refreshed.fingerprint, {
			installFile: async (staged, target, index) => {
				if (index === 1) {
					external = target;
					await Bun.write(target, "外部写入");
				}
				await installFileNoReplace(staged, target);
			},
		}),
	).rejects.toThrow("now exists");
	expect(await Bun.file(external).text()).toBe("外部写入");
	expect(await Bun.file(join(root, change.targetPath)).exists()).toBe(false);
	expect(await Bun.file(source).text()).toBe(`${before}changed`);
	expect(await Promise.all([filePath, ...files].map((path) => Bun.file(path).text()))).toEqual(originals);
});
it("仅远端跟踪分支中的归档任务也保留编号", async () => {
	await $`git switch --detach`.cwd(root).quiet();
	await Bun.write(join(core.fs.backlogDir, "archive/tasks/m0-001.md"), "---\nid: M0-099\ntitle: 归档\n---\n");
	await $`git add .`.cwd(root).quiet();
	await $`git commit -m archived`.cwd(root).quiet();
	await $`git update-ref refs/remotes/origin/archive HEAD`.cwd(root).quiet();
	await $`git switch main`.cwd(root).quiet();
	expect((await create()).task.id).toBe("M0-100");
});
it("仅已知分支跨批读取带中文的任务正文", async () => {
	await $`git switch -c large`.cwd(root).quiet();
	for (let n = 1; n <= 131; n++) {
		const id = `M0-${String(n).padStart(3, "0")}`;
		await Bun.write(
			join(core.fs.tasksDir, "m-0", `${id}.md`),
			`---\nid: ${id}\ntitle: 测试${n}\nmilestone: m-0\n---\n${"内容".repeat(200)}\n`,
		);
	}
	await $`git add .`.cwd(root).quiet();
	await $`git commit -m batch`.cwd(root).quiet();
	await $`git switch main`.cwd(root).quiet();
	expect((await create()).task.id).toBe("M0-132");
});
it("无法枚举引用时不写任务及里程碑", async () => {
	await Bun.write(join(root, ".git/refs/remotes/origin/broken"), "broken\n");
	await expect(create()).rejects.toThrow("refs/remotes/origin/broken");
	await expect(core.fs.createMilestone("无效")).rejects.toThrow("refs/remotes/origin/broken");
	expect(await core.fs.listTasks()).toHaveLength(0);
	expect(await core.fs.listMilestones()).toHaveLength(1);
});
it("纯号子任务与带标题的父任务都保留文件名", async () => {
	const { filePath } = await create();
	if (!filePath) throw Error("文件缺失");
	expect(basename(filePath)).toBe("M0-001.md");
	const named = join(dirname(filePath), "M0-001 - A.md");
	await rename(filePath, named);
	await core.updateTaskFromInput("M0-001", { title: "更新" }, false);
	expect(await Bun.file(named).exists()).toBe(true);
	const child = await core.createTaskFromInput({ title: "子任务", parentTaskId: "M0-001", dependencies: [] }, false);
	expect(basename(child.filePath ?? "")).toBe("M0-001.01.md");
	expect((await core.fs.loadTask("M0-001.01"))?.title).toBe("子任务");
});
it("看板键盘提交时按完整编号区分重名里程碑", async () => {
	await core.fs.createMilestone("首版");
	const screen = createScreen({ smartCSR: false });
	Object.defineProperty(screen, "width", { configurable: true, value: 100 });
	Object.defineProperty(screen, "height", { configurable: true, value: 30 });
	try {
		const result = openTaskComposer({
			screen,
			statuses: ["To Do", "Done"],
			milestones: await core.fs.listMilestones(),
			persist: async (input) => (await core.createTaskFromInput(input, false)).task,
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		await new Promise<void>((resolve) => setImmediate(resolve));
		const focused = () => {
			const widget = screen.focused;
			if (!widget || typeof widget.emit !== "function") throw Error("无焦点控件");
			return { widget, emit: widget.emit.bind(widget) };
		};
		const title = focused().widget;
		if (typeof title.setValue !== "function") throw Error("缺少标题输入框");
		title.setValue("看板标题");
		for (let step = 0; step < 5; step++) {
			const widget = focused();
			const key = { name: "down", full: "down", shift: false };
			widget.emit("keypress", "", key);
			widget.emit("key down", "", key);
		}
		expect(focused().widget.content).toBe("Create task");
		focused().emit("key enter", "\r", { name: "enter", full: "enter" });
		await new Promise<void>((resolve) => setImmediate(resolve));
		const picker = focused();
		const list = picker.widget;
		if (!Array.isArray(list.items) || typeof list.select !== "function") throw Error("缺少里程碑选择器");
		expect(list.items.map((item: { content: string }) => item.content)).toEqual(["m-0 · 首版", "m-1 · 首版"]);
		list.select(1);
		picker.emit("key enter", "\r", { name: "enter", full: "enter" });
		await new Promise<void>((resolve) => setImmediate(resolve));
		await new Promise<void>((resolve) => setImmediate(resolve));
		const dependencies = focused();
		dependencies.emit("key space", " ", { name: "space", full: "space" });
		dependencies.emit("key enter", "\r", { name: "enter", full: "enter" });
		expect(await result).toMatchObject({ id: "M1-001", milestone: "m-1", title: "看板标题", dependencies: [] });
	} finally {
		screen.destroy();
	}
});
it("完整记录创建时保留历史状态、日期和负责人，忽略传入的全局号", async () => {
	const record = {
		id: "TASK-99",
		milestone: "m-0",
		title: "记录",
		status: "Not Done",
		assignee: ["甲"],
		labels: [],
		dependencies: [],
		createdDate: "2025-06-08",
	};
	Object.assign(record, { assignee: "甲" });
	const file = await core.createTask(record, false);
	expect(basename(file)).toBe("M0-001.md");
	expect(await core.fs.loadTask("M0-001")).toMatchObject({
		id: "M0-001",
		assignee: ["甲"],
		status: "Not Done",
		createdDate: "2025-06-08",
	});
	await expect(core.createTask({ ...record, milestone: undefined }, false)).rejects.toThrow("里程碑");
	expect(await core.fs.listTasks()).toHaveLength(1);
});
it("并发晋升串行分号", async () => {
	const drafts = await Promise.allSettled(
		["甲", "乙"].map((title) => core.createTaskFromInput({ title, status: "Draft", milestone: "m-0" }, false)),
	);
	const ids = drafts.map((draft) => {
		if (draft.status === "rejected") throw draft.reason;
		return draft.value.task.id;
	});
	const promotions = await Promise.allSettled(ids.map((id) => core.promoteDraft(id, false, [])));
	for (const promotion of promotions) {
		if (promotion.status === "rejected") throw promotion.reason;
		expect(promotion.value).toBe(true);
	}
	expect((await core.fs.listTasks()).map((t) => t.id).sort()).toEqual(["M0-001", "M0-002"]);
	expect(await core.fs.listDrafts()).toEqual([]);
});
