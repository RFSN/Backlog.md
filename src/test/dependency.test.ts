import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import type { Task } from "../types/index.ts";
import { taskIdsEqual } from "../utils/task-path.ts";

describe("Task Dependencies", () => {
	let tempDir: string;
	let core: Core;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "backlog-dependency-test-"));

		await $`git init -b main`.cwd(tempDir).quiet();

		core = new Core(tempDir);
		await initializeTestProject(core, "test-project");
		await core.filesystem.createMilestone("依赖测试");
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("should create task with dependencies", async () => {
		const task1: Task = {
			id: "M0-001",
			milestone: "m-0",
			title: "Base Task 1",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Base task",
		};

		const task2: Task = {
			id: "M0-002",
			milestone: "m-0",
			title: "Base Task 2",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Another base task",
		};

		await core.createTask(task1, false);
		await core.createTask(task2, false);

		const dependentTask: Task = {
			id: "M0-003",
			milestone: "m-0",
			title: "Dependent Task",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["m0-001", "m0-002"],
			description: "Task that depends on others",
		};

		await core.createTask(dependentTask, false);

		const savedTask = await core.filesystem.loadTask("M0-003");
		expect(savedTask).not.toBeNull();
		expect(savedTask?.dependencies).toEqual(["M0-001", "M0-002"]);
	});

	test("should update task dependencies", async () => {
		const task1: Task = {
			id: "task-1",
			title: "Base Task 1",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Base task",
		};

		const task2: Task = {
			id: "task-2",
			title: "Base Task 2",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Another base task",
		};

		const task3: Task = {
			id: "task-3",
			title: "Task without dependencies",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Task without dependencies initially",
		};

		await core.filesystem.saveTask(task1);
		await core.filesystem.saveTask(task2);
		await core.filesystem.saveTask(task3);

		await core.updateTaskFromInput(task3.id, { dependencies: ["task-1", "task-2"] }, false);

		const savedTask = await core.filesystem.loadTask("task-3");
		expect(savedTask).not.toBeNull();
		expect(savedTask?.dependencies).toEqual(["TASK-1", "TASK-2"]);
	});

	test("正式创建拒绝草稿前置，晋升后可依赖正式编号", async () => {
		const { task: draft } = await core.createTaskFromInput(
			{ title: "Draft Task", status: "Draft", dependencies: [] },
			false,
		);
		const dependent: Task = {
			id: "M0-001",
			milestone: "m-0",
			title: "Task depending on draft",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [draft.id],
		};
		await expect(core.createTask(dependent, false)).rejects.toThrow(
			`前置任务 ${draft.id} 未完成、不存在或编号不唯一，请核对完整编号。`,
		);
		expect(await core.filesystem.listTasks()).toHaveLength(0);
		expect(await core.filesystem.loadDraft(draft.id)).not.toBeNull();
		await core.editTaskOrDraft(draft.id, { status: "To Do", milestone: "m-0", dependencies: [] });
		await core.createTask({ ...dependent, id: "M0-002", dependencies: ["M0-001"] }, false);
		const savedTask = await core.filesystem.loadTask("M0-002");
		expect(savedTask).not.toBeNull();
		expect(savedTask?.dependencies).toEqual(["M0-001"]);
	});

	test("should serialize and deserialize dependencies correctly", async () => {
		const task: Task = {
			id: "M0-004",
			milestone: "m-0",
			title: "Task with multiple dependencies",
			status: "In Progress",
			assignee: ["@developer"],
			createdDate: "2024-01-01",
			labels: ["feature", "backend"],
			dependencies: ["M0-001", "M0-002", "M0-003"],
			description: "Task with various metadata and dependencies",
		};

		for (let i = 1; i <= 3; i++) {
			const depTask: Task = {
				id: `M0-00${i}`,
				milestone: "m-0",
				title: `Dependency Task ${i}`,
				status: "To Do",
				assignee: [],
				createdDate: "2024-01-01",
				labels: [],
				dependencies: [],
				description: `Dependency task ${i}`,
			};
			await core.createTask(depTask, false);
		}

		await expect(core.createTask(task, false)).rejects.toThrow("M0-004 Blocked by M0-001, M0-002, M0-003");
		expect(await core.filesystem.loadTask("M0-004")).toBeNull();
		for (const id of task.dependencies) await core.updateTaskFromInput(id, { status: "Done" }, false);
		await core.createTask(task, false);

		const loadedTask = await core.filesystem.loadTask("M0-004");
		expect(loadedTask).not.toBeNull();
		expect(loadedTask?.id).toBe("M0-004");
		expect(loadedTask?.title).toBe("Task with multiple dependencies");
		expect(loadedTask?.status).toBe("In Progress");
		expect(loadedTask?.assignee).toEqual(["@developer"]);
		expect(loadedTask?.labels).toEqual(["feature", "backend"]);
		expect(loadedTask?.dependencies).toEqual(["M0-001", "M0-002", "M0-003"]);
	});

	test("should handle empty dependencies array", async () => {
		const task: Task = {
			id: "M0-001",
			milestone: "m-0",
			title: "Task without dependencies",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Task without dependencies",
		};

		await core.createTask(task, false);

		const loadedTask = await core.filesystem.loadTask("M0-001");
		expect(loadedTask).not.toBeNull();
		expect(loadedTask?.dependencies).toEqual([]);
	});

	test("keeps every dependency on an archived task, in the working copy and in the archive", async () => {
		const archivedTarget: Task = {
			id: "task-1",
			title: "Archive target",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Task that will be archived",
		};

		const activeDependent: Task = {
			id: "task-2",
			title: "Active dependent task",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["TASK-1", "task-1"],
			description: "Depends on archive target",
		};

		const archivedDependent: Task = {
			id: "task-3",
			title: "Archived dependent task",
			status: "Done",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["task-1"],
			description: "An archived record keeps resolving the ID too",
		};

		const childTask: Task = {
			id: "task-4",
			title: "Child task",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["task-1"],
			parentTaskId: "task-1",
			description: "The parent relationship is kept as well",
		};

		await core.filesystem.saveTask(archivedTarget);
		await core.filesystem.saveTask(activeDependent);
		await core.filesystem.saveTask(archivedDependent);
		await core.filesystem.saveTask(childTask);
		await core.archiveTask("task-3", false);

		expect(await core.archiveTask("task-1", false)).toBe(true);

		const activeAfter = await core.filesystem.loadTask("task-2");
		const childAfter = await core.filesystem.loadTask("task-4");
		const archivedTasks = await core.filesystem.listArchivedTasks();
		const archivedAfter = archivedTasks.find((task) => task.id === "TASK-3");

		expect(activeAfter?.dependencies).toEqual(["TASK-1", "task-1"]);
		expect(childAfter?.dependencies).toEqual(["task-1"]);
		expect(childAfter?.parentTaskId).toBe("TASK-1");
		expect(archivedAfter?.dependencies).toEqual(["task-1"]);
	});

	test("archives by numeric id with a custom task prefix and keeps the dependency on it", async () => {
		const config = await core.filesystem.loadConfig();
		expect(config).not.toBeNull();
		if (!config) {
			return;
		}
		config.prefixes = { task: "back" };
		await core.filesystem.saveConfig(config);

		const archiveTarget: Task = {
			id: "BACK-1",
			title: "Custom prefix target",
			status: "To Do",
			createdDate: "2024-01-01",
			labels: [],
			assignee: [],
			dependencies: [],
		};
		const dependentTask = {
			...archiveTarget,
			id: "BACK-2",
			title: "Custom prefix dependent",
			dependencies: [archiveTarget.id],
		};
		await core.filesystem.saveTask(archiveTarget);
		await core.filesystem.saveTask(dependentTask);

		expect(await core.archiveTask("1", false)).toBe(true);

		const dependentAfter = await core.filesystem.loadTask(dependentTask.id);
		expect(dependentAfter?.dependencies).toEqual([archiveTarget.id]);
	});

	test("accepts an archived task as a dependency at create and edit time", async () => {
		const { task: predecessor } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Archived predecessor",
			status: "Done",
		});
		const { task: edited } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Edited after archive",
		});
		expect(await core.archiveTask(predecessor.id, false)).toBe(true);

		const { task: created } = await core.createTaskFromInput({
			milestone: "m-0",
			title: "Created after archive",
			dependencies: [predecessor.id],
		});
		expect(created.dependencies).toEqual([predecessor.id]);

		await core.updateTaskFromInput(edited.id, { dependencies: [predecessor.id] }, false);
		expect((await core.filesystem.loadTask(edited.id))?.dependencies).toEqual([predecessor.id]);
	});

	test("re-editing the dependency list of a task whose predecessor completed keeps working", async () => {
		const { task: predecessor } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Predecessor",
			status: "Done",
		});
		const { task: other } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Other target",
		});
		const { task: dependent } = await core.createTaskFromInput({
			milestone: "m-0",
			title: "Dependent",
			dependencies: [predecessor.id],
		});

		expect(await core.archiveTask(predecessor.id, false)).toBe(true);

		await core.updateTaskFromInput(dependent.id, { dependencies: [predecessor.id, other.id] }, false);
		expect((await core.filesystem.loadTask(dependent.id))?.dependencies).toEqual([predecessor.id, other.id]);
	});

	test("正式编辑拒绝草稿和未知编号，保留原依赖", async () => {
		const { task: draft } = await core.createTaskFromInput(
			{ title: "Draft target", status: "Draft", dependencies: [] },
			false,
		);
		const { task } = await core.createTaskFromInput({ title: "Dependent task", milestone: "m-0", dependencies: [] });
		const before = await core.filesystem.loadTask(task.id);
		for (const id of [draft.id, "task-999"]) {
			await expect(core.updateTaskFromInput(task.id, { dependencies: [id] }, false)).rejects.toThrow(
				`前置任务 ${id.toUpperCase()} 未完成、不存在或编号不唯一，请核对完整编号。`,
			);
			expect(await core.filesystem.loadTask(task.id)).toEqual(before);
		}
		await core.editTaskOrDraft(draft.id, { status: "To Do", milestone: "m-0", dependencies: [] });
		await core.updateTaskFromInput(task.id, { dependencies: ["M0-002"] }, false);
		expect((await core.filesystem.loadTask(task.id))?.dependencies).toEqual(["M0-002"]);
	});

	test("fails closed when a completed task and an active file claim the same identity", async () => {
		const { task: predecessor } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Predecessor",
			status: "Done",
		});
		const { task: dependent } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Dependent",
		});
		expect(await core.archiveTask(predecessor.id, false)).toBe(true);

		const completed = (await core.filesystem.listArchivedTasks()).find((task) => task.id === predecessor.id);
		expect(completed?.filePath).toBeDefined();
		if (!completed?.filePath) return;
		const duplicatePath = join(core.filesystem.tasksDir, `${predecessor.id} - Duplicate.md`);
		await Bun.write(duplicatePath, await Bun.file(completed.filePath).text());

		await expect(core.updateTaskFromInput(dependent.id, { dependencies: [predecessor.id] }, false)).rejects.toThrow(
			`前置任务 ${predecessor.id} 未完成、不存在或编号不唯一，请核对完整编号。`,
		);
		expect((await core.filesystem.loadTask(dependent.id))?.dependencies).toEqual([]);
	});

	test("should not sanitize draft dependencies when archiving", async () => {
		const archiveTarget: Task = {
			id: "task-1",
			title: "Archive target",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: [],
			description: "Task that will be archived",
		};

		const draftTask: Task = {
			id: "draft-1",
			title: "Draft dependent task",
			status: "Draft",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["task-1"],
			description: "Draft should not be sanitized by archive cleanup",
		};

		await core.filesystem.saveTask(archiveTarget);
		await core.createTaskFromInput(
			{
				title: draftTask.title,
				status: "Draft",
				description: draftTask.description,
				dependencies: draftTask.dependencies,
			},
			false,
		);
		await core.archiveTask("task-1", false);

		const draft = await core.filesystem.loadDraft("draft-1");
		expect(draft?.dependencies).toEqual(["TASK-1"]);
	});
});

import { initializeTestProject } from "./test-utils.ts";

describe("Self-referential and cyclic dependencies", () => {
	let tempDir: string;
	let core: Core;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "backlog-dependency-cycle-test-"));
		await $`git init -b main`.cwd(tempDir).quiet();
		core = new Core(tempDir);
		await initializeTestProject(core, "test-project");
		await core.filesystem.createMilestone("依赖测试");
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("rejects a task depending on itself, in its own spelling and in alias forms", async () => {
		const task: Task = {
			id: "TASK-1",
			title: "Self",
			status: "To Do",
			createdDate: "2024-01-01",
			labels: [],
			assignee: [],
			dependencies: [],
		};
		await core.filesystem.saveTask(task);
		const match = task.id.match(/^(.+)-0*(\d+)$/);
		expect(match).not.toBeNull();
		if (!match) return;
		const [, prefix, digits] = match;
		const aliases = [task.id, task.id.toLowerCase(), task.id.toUpperCase(), `${prefix}-00${digits}`];
		for (const alias of aliases) {
			await expect(core.updateTaskFromInput(task.id, { dependencies: [alias] }, false)).rejects.toThrow(
				"cannot depend on itself",
			);
			await expect(core.updateTaskFromInput(task.id, { addDependencies: [alias] }, false)).rejects.toThrow(
				"cannot depend on itself",
			);
		}
		expect((await core.filesystem.loadTask(task.id))?.dependencies).toEqual([]);
	});

	test("rejects a dependency that closes a two-task cycle, naming the path", async () => {
		const { task: first } = await core.createTaskFromInput({ milestone: "m-0", dependencies: [], title: "First" });
		const { task: second } = await core.createTaskFromInput({
			milestone: "m-0",
			title: "Second",
			dependencies: [first.id],
		});

		await expect(core.updateTaskFromInput(first.id, { addDependencies: [second.id] }, false)).rejects.toThrow(
			`These dependencies would create a cycle: ${first.id} -> ${second.id} -> ${first.id}`,
		);
		expect((await core.filesystem.loadTask(first.id))?.dependencies).toEqual([]);
	});

	test("rejects a dependency that closes a multi-hop cycle, naming the full path", async () => {
		const { task: first } = await core.createTaskFromInput({ milestone: "m-0", dependencies: [], title: "First" });
		const { task: second } = await core.createTaskFromInput({
			milestone: "m-0",
			title: "Second",
			dependencies: [first.id],
		});
		const { task: third } = await core.createTaskFromInput({
			milestone: "m-0",
			title: "Third",
			dependencies: [second.id],
		});

		await expect(core.updateTaskFromInput(first.id, { dependencies: [third.id] }, false)).rejects.toThrow(
			`These dependencies would create a cycle: ${first.id} -> ${third.id} -> ${second.id} -> ${first.id}`,
		);
		expect((await core.filesystem.loadTask(first.id))?.dependencies).toEqual([]);
	});

	test("rejects a create whose allocated ID would close a cycle through a dangling reference", async () => {
		await core.filesystem.saveTask({
			id: "task-1",
			title: "Dangling forward reference",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["M0-001"],
		});

		await expect(
			core.createTaskFromInput({ milestone: "m-0", title: "Closes the loop", dependencies: ["task-1"] }),
		).rejects.toThrow("would create a cycle: M0-001 -> TASK-1 -> M0-001");
		expect(await core.filesystem.loadTask("M0-001")).toBeNull();
	});

	test("repairing a stored cycle by replacing the dependency list succeeds", async () => {
		const legacy = (id: string, dependencies: string[]): Task => ({
			id,
			title: `Legacy ${id}`,
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies,
		});
		await core.filesystem.saveTask(legacy("task-1", ["task-2"]));
		await core.filesystem.saveTask(legacy("task-2", ["task-1"]));
		const { task: other } = await core.createTaskFromInput({
			milestone: "m-0",
			dependencies: [],
			title: "Clean target",
		});

		await core.updateTaskFromInput("task-1", { dependencies: [other.id] }, false);
		expect((await core.filesystem.loadTask("task-1"))?.dependencies).toEqual([other.id]);

		await expect(core.updateTaskFromInput("task-1", { dependencies: ["task-2"] }, false)).rejects.toThrow(
			"would create a cycle",
		);
		expect((await core.filesystem.loadTask("task-1"))?.dependencies).toEqual([other.id]);
	});

	test("fails closed when a forward path crosses an ambiguous identity", async () => {
		const record = (id: string, title: string, dependencies: string[]): Task => ({
			id,
			title,
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies,
		});
		await core.filesystem.saveTask(record("task-1", "Root", []));
		await core.filesystem.saveTask(record("task-2", "Middle", ["task-3"]));

		await core.filesystem.saveTask({ ...record("task-3", "Contested", ["task-1"]), status: "Done" });
		expect(await core.archiveTask("task-3", false)).toBe(true);
		const completed = (await core.filesystem.listArchivedTasks()).find((task) => taskIdsEqual(task.id, "task-3"));
		expect(completed?.filePath).toBeDefined();
		if (!completed?.filePath) return;
		await Bun.write(
			join(tempDir, "backlog", "tasks", "task-3 - Contested twin.md"),
			await Bun.file(completed.filePath).text(),
		);

		await expect(core.updateTaskFromInput("task-1", { dependencies: ["task-2"] }, false)).rejects.toThrow(
			"前置任务编号不唯一 TASK-3",
		);
		expect((await core.filesystem.loadTask("task-1"))?.dependencies).toEqual([]);
	});

	test("rejects a promotion whose allocated ID would close a cycle through a dangling reference", async () => {
		await core.filesystem.saveTask({
			id: "task-1",
			title: "Dangling forward reference",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["M0-001"],
		});
		const { task: draft } = await core.createTaskFromInput(
			{ title: "Promotes into the loop", status: "Draft", dependencies: ["task-1"] },
			false,
		);

		await expect(
			core.editTaskOrDraft(draft.id, { status: "To Do", milestone: "m-0", dependencies: ["TASK-1"] }),
		).rejects.toThrow("would create a cycle: M0-001 -> TASK-1 -> M0-001");
		expect(await core.filesystem.loadDraft(draft.id)).not.toBeNull();
		expect(await core.filesystem.loadTask("M0-001")).toBeNull();
	});

	test("rejects a demotion whose allocated draft ID would close a cycle through a dangling reference", async () => {
		await core.createTaskFromInput({ title: "Existing draft", status: "Draft" }, false);
		await core.filesystem.saveTask({
			id: "task-1",
			title: "Dangling draft reference",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["draft-2"],
		});
		const { task: demotee } = await core.createTaskFromInput({
			milestone: "m-0",
			title: "Demotes into the loop",
			dependencies: ["task-1"],
		});

		await expect(core.updateTaskFromInput(demotee.id, { status: "Draft" }, false)).rejects.toThrow(
			"would create a cycle",
		);
		expect(await core.filesystem.loadTask(demotee.id)).not.toBeNull();
		expect(await core.filesystem.loadDraft("draft-2")).toBeNull();
	});

	test("裸号不能解析为同序号草稿，正式任务须使用完整编号", async () => {
		const { task: draft } = await core.createTaskFromInput(
			{ title: "Existing draft", status: "Draft", dependencies: [] },
			false,
		);
		await expect(
			core.createTaskFromInput({ title: "Depends on the draft", milestone: "m-0", dependencies: ["1"] }, false),
		).rejects.toThrow("前置任务编号无效「1」，请使用完整编号。");
		expect(await core.filesystem.listTasks()).toHaveLength(0);
		expect(await core.filesystem.loadDraft(draft.id)).not.toBeNull();
		const { task } = await core.createTaskFromInput(
			{ title: "Draft dependent", status: "Draft", dependencies: [draft.id] },
			false,
		);
		expect(task.dependencies).toEqual([draft.id]);
	});

	test("rejects a promotion whose dangling reference equals the allocated task ID", async () => {
		await core.filesystem.saveDraft({
			id: "draft-1",
			title: "Dangling reference to the next task ID",
			status: "Draft",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["M0-001"],
		});

		await expect(
			core.editTaskOrDraft("draft-1", { status: "To Do", milestone: "m-0", dependencies: ["M0-001"] }),
		).rejects.toThrow("cannot depend on itself");
		expect(await core.filesystem.loadDraft("draft-1")).not.toBeNull();
		expect(await core.filesystem.loadTask("M0-001")).toBeNull();
	});

	test("rejects a demotion whose dangling reference equals the allocated draft ID", async () => {
		await core.filesystem.saveTask({
			id: "task-1",
			title: "Dangling reference to the next draft ID",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["draft-1"],
		});

		await expect(core.updateTaskFromInput("task-1", { status: "Draft" }, false)).rejects.toThrow(
			"cannot depend on itself",
		);
		expect(await core.filesystem.loadTask("task-1")).not.toBeNull();
		expect(await core.filesystem.loadDraft("draft-1")).toBeNull();
	});

	test("历史自环阻止追加依赖，替换完整列表可修复", async () => {
		const { task: other } = await core.createTaskFromInput({ milestone: "m-0", dependencies: [], title: "Other" });
		const legacy: Task = {
			id: "task-9",
			title: "Legacy self-dependent",
			status: "To Do",
			assignee: [],
			createdDate: "2024-01-01",
			labels: [],
			dependencies: ["task-9"],
		};
		await core.filesystem.saveTask(legacy);
		const before = await core.filesystem.loadTask(legacy.id);
		await expect(core.updateTaskFromInput(legacy.id, { addDependencies: [other.id] }, false)).rejects.toThrow(
			"Task TASK-9 cannot depend on itself.",
		);
		expect(await core.filesystem.loadTask(legacy.id)).toEqual(before);
		await core.updateTaskFromInput(legacy.id, { dependencies: [other.id] }, false);
		expect((await core.filesystem.loadTask(legacy.id))?.dependencies).toEqual([other.id]);
	});
});
