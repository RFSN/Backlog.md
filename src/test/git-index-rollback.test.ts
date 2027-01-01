import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { GitOperations } from "../git/operations.ts";

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "backlog-index-rollback-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function stageTask(directory: string, content: string) {
	await writeFile(join(directory, "task.md"), content);
	await $`git add -- task.md`.cwd(directory).quiet();
	return new GitOperations(directory).getIndexEntries("task.md");
}

it("关联工作树的索引回滚阻止读取后插入的同路径暂存，保留无关暂存", async () => {
	await $`git init -q`.cwd(root).quiet();
	await $`git commit --allow-empty -m initial`.cwd(root).quiet();
	const linked = join(root, "linked");
	await $`git worktree add --detach ${linked}`.cwd(root).quiet();
	await stageTask(root, "主工作树");
	const previous = await stageTask(linked, "原暂存");
	const expected = await stageTask(linked, "待撤销");
	await writeFile(join(linked, "other.md"), "无关暂存");
	await $`git add -- other.md`.cwd(linked).quiet();
	await rm(join(linked, "task.md"));

	const git = new GitOperations(linked);
	const readEntries = git.getIndexEntries.bind(git);
	const attempts: string[] = [];
	git.getIndexEntries = async (path) => {
		const snapshot = await readEntries(path);
		await writeFile(join(linked, path), "外部暂存");
		const result = await $`git add -- task.md`.cwd(linked).nothrow().quiet();
		attempts.push(result.exitCode === 0 ? "成功" : result.stderr.toString());
		return snapshot;
	};

	const restored = await git.restoreIndexEntriesIfMatches("task.md", expected, previous);
	const staged = await $`git show :task.md`.cwd(linked).text();
	expect({ restored, attempts, staged }).toEqual({
		restored: true,
		attempts: [expect.stringContaining("index.lock")],
		staged: "原暂存",
	});
	expect(await $`git show :other.md`.cwd(linked).text()).toBe("无关暂存");
	expect(await $`git show :task.md`.cwd(root).text()).toBe("主工作树");
	expect(await readFile(join(linked, "task.md"), "utf8")).toBe("外部暂存");
	await $`git add -- task.md`.cwd(linked).quiet();
	expect(await $`git show :task.md`.cwd(linked).text()).toBe("外部暂存");
});

it("索引已锁定时保留原锁和暂存内容", async () => {
	await $`git init -q`.cwd(root).quiet();
	const expected = await stageTask(root, "待撤销");
	const lock = join(root, ".git", "index.lock");
	await writeFile(lock, "其他进程");
	const git = new GitOperations(root);
	await expect(git.restoreIndexEntriesIfMatches("task.md", expected, [])).rejects.toThrow("index.lock");
	expect(await readFile(lock, "utf8")).toBe("其他进程");
	expect(await $`git show :task.md`.cwd(root).text()).toBe("待撤销");
});

it("锁在读取期间被替换时拒绝回滚且不删除新锁", async () => {
	await $`git init -q`.cwd(root).quiet();
	const expected = await stageTask(root, "待撤销");
	const lock = join(root, ".git", "index.lock");
	const git = new GitOperations(root);
	const readEntries = git.getIndexEntries.bind(git);
	git.getIndexEntries = async (path) => {
		const snapshot = await readEntries(path);
		await rename(lock, join(root, "displaced"));
		await writeFile(lock, "新锁", { flag: "wx" });
		return snapshot;
	};
	expect(await git.restoreIndexEntriesIfMatches("task.md", expected, [])).toBe(false);
	expect(await readFile(lock, "utf8")).toBe("新锁");
	expect(await $`git show :task.md`.cwd(root).text()).toBe("待撤销");
});

it("无仓库时返回失败，快照不匹配和无须恢复时不改写索引", async () => {
	const git = new GitOperations(root);
	expect(await git.restoreIndexEntriesIfMatches("task.md", [], [])).toBe(false);
	await $`git init -q`.cwd(root).quiet();
	const expected = await stageTask(root, "待撤销");
	const external = await stageTask(root, "外部暂存");
	const index = join(root, ".git", "index");
	const before = await readFile(index);
	expect(await git.restoreIndexEntriesIfMatches("task.md", expected, [])).toBe(false);
	expect(await git.restoreIndexEntriesIfMatches("task.md", external, external)).toBe(true);
	expect(await readFile(index)).toEqual(before);
	expect(await Bun.file(`${index}.lock`).exists()).toBe(false);
});

it("恢复命令失败后原索引字节不变，释放索引锁后可重试删除暂存", async () => {
	await $`git init -q`.cwd(root).quiet();
	const expected = await stageTask(root, "待撤销");
	const index = join(root, ".git", "index");
	const before = await readFile(index);
	const git = new GitOperations(root);
	const invalid = [{ mode: "100644", objectId: "invalid", stage: 0 }];
	await expect(git.restoreIndexEntriesIfMatches("task.md", expected, invalid)).rejects.toThrow("update-index");
	expect(await readFile(index)).toEqual(before);
	expect(await git.restoreIndexEntriesIfMatches("task.md", expected, [])).toBe(true);
	expect(await $`git ls-files --stage`.cwd(root).text()).toBe("");
	expect(await readFile(join(root, "task.md"), "utf8")).toBe("待撤销");
});

it("仅文件模式不恢复索引，启用 Git 后可恢复尚不存在的索引", async () => {
	await $`git init -q`.cwd(root).quiet();
	const previous = await stageTask(root, "原暂存");
	const index = join(root, ".git", "index");
	await rm(index);
	const git = new GitOperations(root, {
		projectName: "索引回滚",
		dateFormat: "YYYY-MM-DD",
		statuses: [],
		labels: [],
		filesystemOnly: true,
	});
	expect(await git.restoreIndexEntriesIfMatches("task.md", [], previous)).toBe(false);
	expect(await Bun.file(index).exists()).toBe(false);
	git.setConfig(null);
	expect(await git.restoreIndexEntriesIfMatches("task.md", [], previous)).toBe(true);
	expect(await $`git show :task.md`.cwd(root).text()).toBe("原暂存");
});
