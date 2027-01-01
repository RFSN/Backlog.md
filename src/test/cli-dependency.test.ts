import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createUniqueTestDir, initializeFilesystemTestProject, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();

async function runCliWithInteractiveTty(cwd: string, args: string[]) {
	const entryPath = join(cwd, "interactive-cli-entry.ts");
	await writeFile(
		entryPath,
		`Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
await import(${JSON.stringify(pathToFileURL(CLI_PATH).href)});
`,
	);
	return await $`bun ${entryPath} ${args}`.cwd(cwd).quiet().nothrow();
}

describe("CLI dependency options", () => {
	let testDir: string;
	let core: Core;

	beforeEach(async () => {
		testDir = createUniqueTestDir("test-cli-dependency");
		await mkdir(testDir, { recursive: true });
		core = new Core(testDir);
		await initializeFilesystemTestProject(core, "CLI dependency options");
		await core.filesystem.createMilestone("依赖测试");
	});

	afterEach(async () => {
		await safeCleanup(testDir);
	});

	it("creates and edits dependencies through both public flags", async () => {
		await $`bun ${CLI_PATH} task create "Base task one" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Base task two" -m m-0 --no-deps`.cwd(testDir).quiet();

		const created = await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --dep M0-001 --plain`
			.cwd(testDir)
			.quiet();
		expect(created.stdout.toString()).toContain("Task M0-003 - Dependent task");
		expect((await core.filesystem.loadTask("M0-003"))?.dependencies).toEqual(["M0-001"]);

		const edited = await $`bun ${CLI_PATH} task edit M0-003 --depends-on M0-001,M0-002 --plain`.cwd(testDir).quiet();
		expect(edited.stdout.toString()).toContain("Task M0-003 - Dependent task");
		expect((await core.filesystem.loadTask("M0-003"))?.dependencies).toEqual(["M0-001", "M0-002"]);

		const viewed = await $`bun ${CLI_PATH} task view M0-003 --plain`.cwd(testDir).quiet();
		expect(viewed.stdout.toString()).toContain("Dependency Graph:");
		expect(viewed.stdout.toString()).toContain("M0-001");
		expect(viewed.stdout.toString()).toContain("M0-002");
		await $`bun ${CLI_PATH} task edit M0-003 --dep M0-002`.cwd(testDir).quiet();
		expect((await core.filesystem.loadTask("M0-003"))?.dependencies).toEqual(["M0-002"]);
	});

	it("accumulates repeated dependency flags", async () => {
		await $`bun ${CLI_PATH} task create "Base task one" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Base task two" -m m-0 --no-deps`.cwd(testDir).quiet();

		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001 --depends-on M0-002`
			.cwd(testDir)
			.quiet();

		expect((await core.filesystem.loadTask("M0-003"))?.dependencies).toEqual(["M0-001", "M0-002"]);
	});

	it("merges --depends-on and --dep on task create", async () => {
		await $`bun ${CLI_PATH} task create "Base task one" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Base task two" -m m-0 --no-deps`.cwd(testDir).quiet();

		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001 --dep M0-002`.cwd(testDir).quiet();

		expect((await core.filesystem.loadTask("M0-003"))?.dependencies).toEqual(["M0-001", "M0-002"]);
	});

	it("拒绝创建时的空依赖项、缺省和冲突声明，保留任务与草稿列表", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		const emptyMessage = "前置任务编号不能为空。请填写完整编号或使用 --no-deps。";
		for (const [flags, message] of [
			[["--depends-on", ""], emptyMessage],
			[["--dep", ""], emptyMessage],
			[["--depends-on", "", "--dep", "M0-001"], emptyMessage],
			[["--draft", "--dep", ""], emptyMessage],
			[["--dep", "M0-001,"], emptyMessage],
			[[], "正式任务须指定 --dep 完整任务编号或 --no-deps，结构化请求须提供 dependencies 数组。"],
			[["--dep", "M0-001", "--no-deps"], "--no-deps 与 --dep 或 --depends-on 不能同时使用。"],
			[["--dep", "1"], "前置任务编号无效「1」，请使用完整编号。"],
		] as const) {
			const result = await $`bun ${CLI_PATH} task create "Invalid" -m m-0 ${[...flags]}`.cwd(testDir).quiet().nothrow();
			expect(result.exitCode).toBe(1);
			expect(result.stderr.toString()).toContain(message);
			expect(await core.filesystem.loadTask("M0-002")).toBeNull();
			expect(await core.filesystem.listTasks()).toHaveLength(1);
			expect(await core.filesystem.listDrafts()).toHaveLength(0);
		}
	});

	it("clears dependencies with --clear-deps", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001`.cwd(testDir).quiet();

		const result = await $`bun ${CLI_PATH} task edit M0-002 --clear-deps --plain`.cwd(testDir).quiet();

		expect(result.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual([]);
	});

	it("clears dependencies with --clear-deps in an interactive terminal", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001`.cwd(testDir).quiet();

		const result = await runCliWithInteractiveTty(testDir, ["task", "edit", "M0-002", "--clear-deps"]);

		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toContain("Updated task M0-002");
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual([]);
	});

	it("clears dependencies with an explicit empty value", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001`.cwd(testDir).quiet();

		const emptyDependsOn = await $`bun ${CLI_PATH} task edit M0-002 --depends-on ${""} --plain`.cwd(testDir).quiet();
		expect(emptyDependsOn.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual([]);

		await $`bun ${CLI_PATH} task edit M0-002 --depends-on M0-001`.cwd(testDir).quiet();
		const emptyDep = await $`bun ${CLI_PATH} task edit M0-002 --dep ${""} --plain`.cwd(testDir).quiet();
		expect(emptyDep.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual([]);
	});

	it("accepts an explicit empty value together with --clear-deps", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001`.cwd(testDir).quiet();

		const result = await $`bun ${CLI_PATH} task edit M0-002 --clear-deps --dep ${""} --plain`
			.cwd(testDir)
			.quiet()
			.nothrow();

		expect(result.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual([]);
	});

	it("拒绝空项与有效编号混填，单独指定编号可成功编辑", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --no-deps`.cwd(testDir).quiet();

		const before = await core.filesystem.loadTask("M0-002");
		const rejected = await $`bun ${CLI_PATH} task edit M0-002 --depends-on ${""} --dep M0-001 --plain`
			.cwd(testDir)
			.quiet()
			.nothrow();
		expect(rejected.exitCode).toBe(1);
		expect(rejected.stderr.toString()).toContain("前置任务编号不能为空。请填写完整编号或使用 --clear-deps。");
		expect(await core.filesystem.loadTask("M0-002")).toEqual(before);
		const result = await $`bun ${CLI_PATH} task edit M0-002 --dep M0-001 --plain`.cwd(testDir).quiet();

		expect(result.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual(["M0-001"]);
	});

	it("rejects conflicting dependency edits without changing dependencies", async () => {
		await $`bun ${CLI_PATH} task create "Base task" -m m-0 --no-deps`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --depends-on M0-001`.cwd(testDir).quiet();

		const conflicting = await $`bun ${CLI_PATH} task edit M0-002 --clear-deps --depends-on M0-001`
			.cwd(testDir)
			.quiet()
			.nothrow();
		expect(conflicting.exitCode).toBe(1);
		expect(conflicting.stderr.toString()).toContain("Cannot combine --clear-deps with --depends-on or --dep");

		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual(["M0-001"]);
	});

	it("documents --clear-deps in task edit help", async () => {
		const result = await $`bun ${CLI_PATH} task edit --help`.cwd(testDir).quiet();

		expect(result.stdout.toString()).toContain("--clear-deps");
	});

	it("accepts an archived task as a dependency at create and edit time", async () => {
		await $`bun ${CLI_PATH} task create "Done predecessor" -m m-0 --no-deps -s Done`.cwd(testDir).quiet();
		await $`bun ${CLI_PATH} task archive M0-001`.cwd(testDir).quiet();

		const created = await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --dep M0-001`
			.cwd(testDir)
			.quiet()
			.nothrow();
		expect(created.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual(["M0-001"]);

		await $`bun ${CLI_PATH} task create "Other target" -m m-0 --no-deps`.cwd(testDir).quiet();
		const edited = await $`bun ${CLI_PATH} task edit M0-002 --depends-on M0-001,M0-003`.cwd(testDir).quiet().nothrow();
		expect(edited.exitCode).toBe(0);
		expect((await core.filesystem.loadTask("M0-002"))?.dependencies).toEqual(["M0-001", "M0-003"]);
	});

	it("rejects a dependency that does not exist", async () => {
		const result = await $`bun ${CLI_PATH} task create "Dependent task" -m m-0 --dep TASK-999`
			.cwd(testDir)
			.quiet()
			.nothrow();

		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("前置任务 TASK-999 未完成、不存在或编号不唯一，请核对完整编号。");
		expect(await core.filesystem.listTasks()).toHaveLength(0);
	});
});
