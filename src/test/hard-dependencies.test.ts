import { afterEach, beforeEach, expect, it } from "bun:test";
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { McpServer } from "../mcp/server.ts";
import { registerTaskTools } from "../mcp/tools/tasks/index.ts";
import { BacklogServer } from "../server/index.ts";
import { renderBoardTui } from "../ui/board.ts";
import { createScreen } from "../ui/tui.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createUniqueTestDir, initializeTestProject, retry, safeCleanup, withTimeout } from "./test-utils.ts";

let root: string;
let core: Core;
beforeEach(async () => {
	root = createUniqueTestDir("hard-deps");
	await mkdir(root, { recursive: true });
	await $`git init -b main`.cwd(root).quiet();
	core = new Core(root);
	await initializeTestProject(core, "硬前置");
	const config = await core.fs.loadConfig();
	if (!config) throw Error("缺少配置");
	await core.fs.saveConfig({
		...config,
		prefixes: { task: "BACK" },
		remoteOperations: false,
		checkActiveBranches: false,
	});
	await core.fs.createMilestone("一期");
	await core.fs.createMilestone("二期");
});
afterEach(async () => {
	core.disposeContentStore();
	core.disposeSearchService();
	await safeCleanup(root);
});
const create = async (dependencies: string[] = [], status = "To Do", milestone = "m-0") =>
	(await core.createTaskFromInput({ title: "任务", milestone, dependencies, status }, false)).task;
const edit = (id: string, status: string, writer = core) => writer.updateTaskFromInput(id, { status }, false);
const cli = (...args: string[]) => $`bun ${getTestCliPath()} ${args}`.cwd(root).quiet().nothrow();
it("正式任务必须确认依赖", async () => {
	await expect(core.createTaskFromInput({ title: "缺省", milestone: "m-0" }, false)).rejects.toThrow("--no-deps");
});
it("旧快照不能绕过开工和直接完成检查", async () => {
	const a = await create([], "Done");
	const b = await create([a.id], "To Do", "m-1");
	await edit(a.id, "To Do", new Core(root));
	const before = await readFile(String(b.filePath), "utf8");
	for (const status of ["In Progress", "Done"]) {
		await expect(edit(b.id, status)).rejects.toThrow(a.id);
		await expect(create([a.id], status)).rejects.toThrow(a.id);
	}
	expect(await readFile(String(b.filePath), "utf8")).toBe(before);
	expect(await core.fs.listTasks()).toHaveLength(2);
});
it("并发完成仅最后一次报告就绪，重开不回退下游", async () => {
	const a = await create();
	const b = await create();
	const c = await create([a.id, b.id, a.id]);
	const results = await Promise.all([edit(a.id, "Done"), edit(b.id, "Done", new Core(root))]);
	expect(results.flatMap((t) => t.newlyReadyTaskIds ?? [])).toEqual([c.id]);
	await edit(c.id, "In Progress");
	await edit(a.id, "To Do");
	await core.updateTaskFromInput(c.id, { implementationNotes: "保留" }, false);
	await expect(edit(c.id, "Done")).rejects.toThrow(a.id);
	expect((await core.fs.loadTask(c.id))?.status).toBe("In Progress");
	expect((await edit(a.id, "Done")).newlyReadyTaskIds).toEqual([]);
});
it("命令行拒绝空项、冲突、缺省，支持晋升和就绪查询", async () => {
	const args = ["task", "create", "甲", "-m", "m-0", "--plain"];
	for (const flags of [[], ["--dep", ""], ["--dep", "M0-001,"], ["--dep", "M0-001", "--no-deps"]])
		expect((await cli(...args, ...flags)).exitCode).not.toBe(0);
	expect((await cli(...args, "--no-deps")).exitCode).toBe(0);
	const draft = await create([], "Draft");
	expect((await cli("draft", "promote", draft.id)).exitCode).not.toBe(0);
	expect((await cli("draft", "promote", draft.id, "--dep", "M0-001")).exitCode).toBe(0);
	expect((await cli("task", "edit", "M0-001", "-s", "Done")).text()).toContain("M0-002");
	expect((await cli("task", "list", "--ready", "-s", "To Do", "--plain")).text()).toContain("M0-002");
});
it("归档完成满足，未完成阻塞，歧义拒绝", async () => {
	const a = await create([], "Done");
	const b = await create();
	await core.archiveTask(a.id, false);
	await core.archiveTask(b.id, false);
	await create([a.id], "In Progress");
	await expect(create([b.id], "Done")).rejects.toThrow(b.id);
	const c = await create();
	await copyFile(String(c.filePath), String(c.filePath).replace(/\.md$/, " - duplicate.md"));
	await expect(create([c.id])).rejects.toThrow();
});
it("配置状态、批量预检、跨实例过期写入", async () => {
	const config = await core.fs.loadConfig();
	if (!config) throw Error("缺少配置");
	await core.fs.saveConfig({ ...config, statuses: ["待办", "执行", "交付"], defaultStatus: "待办" });
	const a = await create([], "待办");
	const b = await create([a.id], "待办");
	const c = await create([], "待办");
	await expect(
		core.moveTasksToStatus({ taskIds: [c.id, b.id], targetStatus: "交付", autoCommit: false }),
	).rejects.toThrow(a.id);
	expect((await core.fs.loadTask(c.id))?.status).toBe("待办");
	await expect(
		core.reorderTask({ taskId: b.id, orderedTaskIds: [b.id], targetStatus: "执行", autoCommit: false }),
	).rejects.toThrow(a.id);
	const result = await core.moveTasksToStatus({ taskIds: [a.id, c.id], targetStatus: "交付", autoCommit: false });
	expect(result.changedTasks.flatMap((t) => t.newlyReadyTaskIds ?? [])).toEqual([b.id]);
	await new Core(root).updateTaskFromInput(b.id, { dependencies: [] }, false);
	await expect(core.updateTasksBulk([{ ...b, status: "执行" }], undefined, false)).rejects.toThrow();
	expect((await core.fs.loadTask(b.id))?.dependencies).toEqual([]);
});
it("晋升必须重新声明，拒绝后草稿字节不变", async () => {
	const a = await create();
	const draft = await create([a.id], "Draft");
	const before = await Bun.file(String(draft.filePath)).text();
	for (const dependencies of [undefined, [a.id], [""], ["M0-999"]]) {
		await expect(core.editTaskOrDraft(draft.id, { status: "Done", dependencies }, false)).rejects.toThrow();
		expect(await Bun.file(String(draft.filePath)).text()).toBe(before);
	}
	expect((await core.editTaskOrDraft(draft.id, { status: "Done", dependencies: [] }, false)).task.dependencies).toEqual(
		[],
	);
});
it("历史任务仅改备注不检查前置，不重写无关记录", async () => {
	const a = await create();
	const path = String(a.filePath);
	const before = await Bun.file(path).text();
	await core.fs.saveTask({
		...a,
		id: "BACK-7",
		milestone: undefined,
		filePath: undefined,
		status: "In Progress",
		dependencies: [a.id, "BACK-9"],
	});
	await core.updateTaskFromInput("BACK-7", { implementationNotes: "保留" }, false);
	await expect(edit("BACK-7", "Done")).rejects.toThrow(/M0-001.*BACK-9/);
	expect(await Bun.file(path).text()).toBe(before);
});
it("MCP 明确空数组，网页拒绝缺省并返回新增就绪", async () => {
	const server = new McpServer(root, "依赖");
	const web = new BacklogServer(root);
	try {
		const config = await core.fs.loadConfig();
		if (!config) throw Error("缺少配置");
		registerTaskTools(server, config);
		const call = (dependencies?: string[]) =>
			server.testInterface.callTool({
				params: { name: "task_create", arguments: { title: "任务", milestone: "m-0", dependencies } },
			});
		expect((await call()).isError).toBe(true);
		expect(JSON.stringify((await call([])).content)).toContain("M0-001");
		await web.start(0, false);
		const request = (path: string, method: string, body: object) =>
			fetch(`http://127.0.0.1:${web.getPort()}/api/${path}`, {
				method,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const payload = { title: "网页", milestone: "m-1" };
		expect((await request("tasks", "POST", payload)).status).toBe(400);
		expect((await request("tasks", "POST", { ...payload, dependencies: ["M0-001"] })).status).toBe(201);
		expect((await request("tasks/M1-001", "PUT", { status: "Done" })).status).toBe(400);
		expect(await (await request("tasks/M0-001", "PUT", { status: "Done" })).json()).toMatchObject({
			newlyReadyTaskIds: ["M1-001"],
		});
		const draft = await create([], "Draft");
		expect((await request(`drafts/${draft.id}/promote`, "POST", {})).status).toBe(400);
		expect((await request(`drafts/${draft.id}/promote`, "POST", { dependencies: [] })).status).toBe(200);
	} finally {
		await server.stop();
		await web.stop();
	}
});
it("终端外部编辑拒绝违规完成，并保留原文件", async () => {
	const first = await create();
	const second = await create([first.id]);
	const before = await Bun.file(String(second.filePath)).text();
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
	core.openEditor = async (path) => {
		await Bun.write(path, (await Bun.file(path).text()).replace("To Do", "Done"));
		return true;
	};
	await expect(core.editTaskInTui(second.id, screen, second)).rejects.toThrow(first.id);
	expect(await Bun.file(String(second.filePath)).text()).toBe(before);
	expect((await core.editTaskInTui(first.id, screen, first)).task?.newlyReadyTaskIds).toEqual([second.id]);
});
it("并行建立反向依赖只允许一项写入", async () => {
	const a = await create();
	const b = await create();
	const other = new Core(root);
	try {
		const results = await Promise.allSettled([
			core.updateTaskFromInput(a.id, { dependencies: [b.id] }, false),
			other.updateTaskFromInput(b.id, { dependencies: [a.id] }, false),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect((await core.fs.listTasks()).flatMap((task) => task.dependencies)).toHaveLength(1);
	} finally {
		other.disposeContentStore();
		other.disposeSearchService();
	}
});
it("命令行并发、重复编号和重开就绪差集", async () => {
	const base = ["task", "create", "并行", "-m", "m-0", "--plain"];
	for (const id of ["M0-001", "M0-002"]) {
		const result = await cli(...base, "--no-deps", "--ac", "发布授权");
		expect(result.text()).toContain(id);
	}
	const child = await cli(...base, "--dep", "M0-001,M0-002", "--dep", "M0-001");
	expect(child.text()).toContain("M0-003");
	expect((await core.fs.loadTask("M0-003"))?.dependencies).toEqual(["M0-001", "M0-002"]);
	const list = async () => (await cli("task", "list", "--ready", "-s", "To Do", "--plain")).text();
	const rejected = await cli("task", "edit", "M0-003", "-s", "Done");
	expect(rejected.exitCode).not.toBe(0);
	expect(rejected.stderr.toString()).toMatch(/M0-001.*M0-002/);
	const results = await Promise.all(["M0-001", "M0-002"].map((id) => cli("task", "edit", id, "-s", "Done")));
	expect(results.map((result) => result.exitCode)).toEqual([0, 0]);
	expect(
		results
			.map((result) => result.text())
			.join("")
			.match(/M0-003/g),
	).toHaveLength(1);
	expect(await list()).toContain("M0-003");
	expect((await cli("task", "edit", "M0-001", "-s", "To Do")).exitCode).toBe(0);
	expect(await list()).not.toContain("M0-003");
	expect((await cli("task", "edit", "M0-001", "-s", "Done", "--plain")).text()).toContain("新增就绪待办：M0-003");
});
it("固定种子 73129 的完整编号、重复、非法与循环", async () => {
	const a = await create();
	let seed = 73129;
	for (let i = 0; i < 32; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const invalid = ["", "001", "M0-1", "M0-999", "M0-001,", " M0-001x", "M0-001\nX", "M0-002"][seed % 8] ?? "";
		await expect(create([invalid])).rejects.toThrow();
	}
	const b = await create([a.id, a.id]);
	expect(b.dependencies).toEqual([a.id]);
	await expect(core.updateTaskFromInput(a.id, { dependencies: [b.id] }, false)).rejects.toThrow(/cycle/);
});
it("同分钟并发重开或改标题时整批拒绝且不覆盖序号", async () => {
	const first = await create([], "Done");
	const moving = await create();
	const waiting = await create([first.id]);
	await core.fs.saveTask({
		...first,
		ordinal: undefined,
		updatedDate: new Date().toISOString().slice(0, 16).replace("T", " "),
	});
	const bytes = async () => Promise.all([first, moving, waiting].map((t) => readFile(String(t.filePath), "utf8")));
	const lock = core.fs.withTaskLocks.bind(core.fs);
	let original: string[] = [];
	core.fs.withTaskLocks = async (tasks, run) => {
		const updated = await cli("task", "edit", first.id, "-s", "To Do", "-t", "并发标题");
		expect(updated.exitCode).toBe(0);
		original = await bytes();
		return lock(tasks, run);
	};
	await expect(
		core.moveTasksToStatus({ taskIds: [moving.id], targetStatus: "Done", autoCommit: false }),
	).rejects.toThrow(first.id);
	expect(original).toHaveLength(3);
	expect(await bytes()).toEqual(original);
	expect((await core.fs.loadTask(first.id))?.title).toBe("并发标题");
});
it("排序依赖的相邻任务已被修改时整批拒绝", async () => {
	const first = await create([], "Done");
	const moving = await create();
	const lock = core.fs.withTaskLocks.bind(core.fs);
	const original = await readFile(String(moving.filePath), "utf8");
	core.fs.withTaskLocks = async (tasks, run) => {
		await new Core(root).updateTaskFromInput(first.id, { title: "并发修改" }, false);
		return lock(tasks, run);
	};
	await expect(
		core.reorderTask({
			taskId: moving.id,
			targetStatus: "Done",
			orderedTaskIds: [first.id, moving.id],
			autoCommit: false,
		}),
	).rejects.toThrow(first.id);
	expect(await readFile(String(moving.filePath), "utf8")).toBe(original);
	expect((await core.fs.loadTask(first.id))?.title).toBe("并发修改");
});
it("历史自环允许备注，拒绝从完成重开为进行中", async () => {
	const task = await create([], "Done");
	await core.fs.saveTask({ ...task, dependencies: [task.id.toLowerCase()] });
	await core.updateTaskFromInput(task.id, { implementationNotes: "保留" }, false);
	const path = String(task.filePath);
	const before = await readFile(path, "utf8");
	await expect(edit(task.id, "In Progress")).rejects.toThrow(task.id);
	expect(await readFile(path, "utf8")).toBe(before);
});
it("同批补序号的待办也计入就绪差集", async () => {
	const first = await create();
	const waiting = await create([first.id]);
	await core.fs.saveTask({ ...waiting, ordinal: undefined });
	const result = await core.reorderTask({
		taskId: first.id,
		targetStatus: "Done",
		orderedTaskIds: [first.id, waiting.id],
		autoCommit: false,
	});
	expect(result.changedTasks.map((t) => t.id)).toContain(waiting.id);
	expect(result.updatedTask.newlyReadyTaskIds).toEqual([waiting.id]);
	expect((await core.fs.loadTask(waiting.id))?.status).toBe("To Do");
});
it("网页回传原小写悬空依赖时可保存历史备注", async () => {
	const task = await create([], "In Progress");
	const dependencies = ["task-24.1", "task-208"];
	await core.fs.saveTask({ ...task, id: "BACK-200", filePath: undefined, milestone: undefined, dependencies });
	const web = new BacklogServer(root);
	try {
		await web.start(0, false);
		const result = await fetch(`http://127.0.0.1:${web.getPort()}/api/tasks/BACK-200`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ status: task.status, dependencies, implementationNotes: "新备注" }),
		});
		expect(result.status).toBe(200);
		expect(await core.fs.loadTask("BACK-200")).toMatchObject({ dependencies, implementationNotes: "新备注" });
	} finally {
		await web.stop();
	}
});
it("进行中允许补录和重排未完成前置，仍拒绝非法图和完成", async () => {
	const a = await create([], "Done");
	const b = await create([a.id], "In Progress");
	const c = await create();
	await edit(a.id, "To Do");
	for (const dependencies of [
		[a.id, c.id],
		[c.id, a.id],
	]) {
		expect(await core.updateTaskFromInput(b.id, { status: "In Progress", dependencies }, false)).toMatchObject({
			status: "In Progress",
			dependencies,
		});
	}
	await expect(core.updateTaskFromInput(b.id, { dependencies: ["BACK-999"] }, false)).rejects.toThrow("BACK-999");
	await expect(core.updateTaskFromInput(c.id, { dependencies: [b.id] }, false)).rejects.toThrow(/cycle/);
	await expect(edit(b.id, "Done")).rejects.toThrow(/M0-003.*M0-001/);
});
for (const action of ["引用", "引用后删除", "编辑", "清理"]) {
	it(`真实提交钩子失败后安全处理${action}`, async () => {
		await $`git add backlog`.cwd(root).quiet();
		await $`git commit -m initial`.cwd(root).quiet();
		const hooks = join(root, ".git", "hooks");
		await mkdir(hooks, { recursive: true });
		await writeFile(
			join(hooks, "pre-commit"),
			`#!/bin/sh
set -e
echo start > hook-started
for i in $(seq 1 150); do test -f hook-release && break; sleep 0.03; done
if test -f hook-delete; then
	for file in backlog/tasks/*/M0-001.md; do rm "\${file:?}"; done
fi
exit 1
`,
			{ mode: 0o700 },
		);
		const creation = core
			.createTaskFromInput({ title: "前置", status: "Done", milestone: "m-0", dependencies: [] }, true)
			.then(
				() => "",
				(error) => String(error),
			);
		try {
			await retry(
				async () => {
					if (!(await Bun.file(join(root, "hook-started")).exists())) throw Error("钩子未启动");
				},
				14,
				30,
			);
			if (action === "引用" || action === "引用后删除") {
				const r = await cli("task", "create", "下游", "-m", "m-0", "--dep", "M0-001", "-s", "In Progress");
				expect(r.exitCode).toBe(0);
				if (action === "引用后删除") {
					const path = (await core.fs.loadTask("M0-001"))?.filePath;
					if (!path) throw Error("前置任务文件缺失");
					await writeFile(join(root, "hook-delete"), await readFile(path));
				}
			} else if (action === "编辑") {
				await new Core(root).updateTaskFromInput("M0-001", { title: "后续编辑" }, false);
			}
		} finally {
			await Bun.write(join(root, "hook-release"), "release");
			await creation;
		}
		const failure = await creation;
		expect(failure).not.toBe("");
		const task = await core.fs.loadTask("M0-001");
		if (action === "引用后删除") {
			expect(task).toBeNull();
			expect(await core.fs.loadTask("M0-002")).toMatchObject({ dependencies: ["M0-001"], status: "In Progress" });
			const path = (await $`git -c core.quotePath=false diff --cached --name-only`.cwd(root).text()).trim();
			expect(path).toMatch(/\/M0-001\.md$/);
			const original = await readFile(join(root, "hook-delete"), "utf8");
			expect(await $`git show :${path}`.cwd(root).text()).toBe(original);
			const blob = (await $`git rev-parse :${path}`.cwd(root).text()).trim();
			expect(failure).toContain(`git cat-file blob ${blob}`);
			expect(await $`git cat-file blob ${blob}`.cwd(root).text()).toBe(original);
			expect(failure).toContain("M0-001");
			expect(failure).toContain("M0-002");
			expect(failure).toContain("工作区文件缺失");
			expect(failure).toContain("恢复");
			return;
		}
		if (action === "引用") {
			expect(task?.status).toBe("Done");
			expect(failure).toContain("M0-002");
			expect(await core.fs.loadTask("M0-002")).toMatchObject({ dependencies: ["M0-001"], status: "In Progress" });
		} else if (action === "编辑") expect(task?.title).toBe("后续编辑");
		else expect(task).toBeNull();
		expect((await $`git diff --cached --name-only`.cwd(root).text()).trim()).toBe("");
	});
}
it("批量部分失败和新增就绪同时出现在终端页脚", async () => {
	const first = await create();
	const removed = await create();
	const waiting = await create([first.id]);
	const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
	const screen = createScreen({ smartCSR: false }) as ReturnType<typeof createScreen> & {
		emit(event: string, ch: string, key: { name: string; full: string; shift: boolean }): void;
	};
	const press = (full: string) => {
		const key = { name: full.replace(/^S-/, ""), full, shift: full.startsWith("S-") };
		screen.emit("keypress", "", key);
		screen.emit(`key ${full}`, "", key);
	};
	const board = renderBoardTui([first, removed, waiting], ["To Do", "Done"], "horizontal", 20, { screen, core });
	try {
		await Bun.sleep(40);
		press("m");
		press("S-down");
		press("S-m");
		await unlink(String(removed.filePath));
		press("right");
		press("right");
		press("enter");
		await retry(
			async () => {
				if ((await core.fs.loadTask(first.id))?.status !== "Done") throw Error("尚未完成移动");
			},
			10,
			40,
		);
		await Bun.sleep(80);
		type Node = { children?: Node[]; content?: string; position?: { bottom?: number } };
		const footer = (node: Node): string =>
			node.position?.bottom === 0 && node.content ? node.content : (node.children ?? []).map(footer).join("");
		const text = footer(screen as unknown as Node);
		expect(text).toContain("Could not move 1 of the selected tasks");
		expect(text).toContain(removed.id);
		expect(text).toContain(`新增就绪待办：${waiting.id}`);
	} finally {
		press("q");
		screen.destroy();
		if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		await withTimeout(board, "看板退出", 3000);
	}
});
for (const reason of ["阻塞", "语法", "并发"]) {
	it(`外部编辑因${reason}被拒后保留私有恢复副本`, async () => {
		const first = await create();
		const task = await create([first.id]);
		const original = await readFile(String(task.filePath), "utf8");
		const document = reason === "语法" ? "---\ndependencies: broken\n---\n" : original.replace("To Do", "Done");
		const edited = `${document}\n保留的长备注\n`;
		core.openEditor = async (path) => {
			await Bun.write(path, edited);
			if (reason === "并发") await new Core(root).updateTaskFromInput(task.id, { title: "其他编辑" }, false);
			return true;
		};
		const screen = createScreen({ smartCSR: false });
		try {
			const message = await core.editTaskInTui(task.id, screen, task).then(
				() => "",
				(error) => String(error),
			);
			const path = message.match(/恢复副本：([^\n]+)/)?.[1];
			if (!path) throw Error(`缺少恢复路径 ${message}`);
			try {
				expect(path.startsWith(core.fs.tasksDir)).toBe(false);
				expect((await stat(path)).mode & 0o777).toBe(0o600);
				expect(await readFile(path, "utf8")).toBe(edited);
				if (reason === "并发") expect((await core.fs.loadTask(task.id))?.title).toBe("其他编辑");
				else expect(await readFile(String(task.filePath), "utf8")).toBe(original);
			} finally {
				await unlink(path);
			}
		} finally {
			screen.destroy();
		}
	});
}
