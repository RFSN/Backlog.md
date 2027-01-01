import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Core, createRuntimeCore } from "../core/backlog.ts";
import type { Task } from "../types/index.ts";
import { AmbiguousIdError } from "./entity-id.ts";
import { escapeRegex, extractAnyPrefix, extractIdFromFilename, parseMilestoneTaskId } from "./prefix-config.ts";
import { canonicalTaskId, normalizeTaskId, taskIdsEqual } from "./task-id.ts";

export { canonicalTaskId, normalizeTaskId, taskIdsEqual } from "./task-id.ts";

// Interface for task path resolution context
interface TaskPathContext {
	filesystem: {
		tasksDir: string;
		/** Directories archived tasks are read from; omit to resolve against active tasks only. */
		archivedTaskDirs?: string[];
	};
}

const TASK_FILENAME_ID_PATTERN = /^([a-zA-Z]+)-([a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*) -/;

export function normalizeTaskIdentity(task: Task): Task {
	const normalizedId = normalizeTaskId(task.id);
	const normalizedParent = task.parentTaskId ? normalizeTaskId(task.parentTaskId) : undefined;

	if (normalizedId === task.id && normalizedParent === task.parentTaskId) {
		return task;
	}

	return {
		...task,
		id: normalizedId,
		parentTaskId: normalizedParent,
	};
}

/**
 * The sentence every interface uses when no record claims a task ID. The CLI, which reads the
 * working copy only, appends {@link LOCAL_TASK_LOOKUP_HINT}.
 */
export function taskNotFoundMessage(taskId: string): string {
	return `Task ${taskId} not found.`;
}

/**
 * Appended to a task not-found message produced by a working-copy lookup.
 *
 * Task lookups deliberately stay local, so a miss is not proof the ID is unused. The hint is a
 * fixed sentence rather than a branch scan, because scanning branches is the cost local lookups
 * exist to avoid.
 */
export const LOCAL_TASK_LOOKUP_HINT =
	"Task lookups read only the local working copy; use 'backlog browser' to see tasks from other branches.";

export class AmbiguousTaskIdError extends AmbiguousIdError {
	readonly taskId: string;

	constructor(taskId: string, candidates: string[]) {
		super("Task", canonicalTaskId(taskId), candidates, "Run 'backlog doctor' to preview a safe repair.");
		this.name = "AmbiguousTaskIdError";
		this.taskId = taskId;
	}
}

export function isAmbiguousTaskIdError(error: unknown): error is AmbiguousTaskIdError {
	return error instanceof AmbiguousTaskIdError;
}

/**
 * Extracts the task ID from a filename.
 *
 * @param filename - The filename to extract from (e.g., "task-123 - Some Title.md")
 * @returns The normalized task ID, or null if not found
 *
 * @example
 * extractTaskIdFromFilename("task-123 - Title.md") // => "task-123"
 * extractTaskIdFromFilename("JIRA-456 - Title.md") // => "JIRA-456"
 */
export function extractTaskIdFromFilename(filename: string): string | null {
	const separator = filename.indexOf(" -");
	const bare = separator < 0 && filename.endsWith(".md");
	const candidate = bare ? filename.slice(0, -3) : filename.slice(0, separator);
	if (candidate !== candidate.trim()) return null;
	const scoped = (bare || separator > 0) && parseMilestoneTaskId(candidate);
	if (scoped) return scoped.id;
	const match = (bare ? `${candidate} -` : filename).match(TASK_FILENAME_ID_PATTERN);
	const prefix = match?.[1];
	const body = match?.[2];
	if (!prefix || !body) return null;
	return normalizeTaskId(`${prefix}-${body}`, prefix);
}

/**
 * Get the file path for a task by ID.
 * For numeric-only IDs, automatically detects the prefix from existing files.
 */
export async function getTaskPath(taskId: string, core?: Core | TaskPathContext): Promise<string | null> {
	const filesystem = (core ?? (await createRuntimeCore())).filesystem;
	const archivedTaskDirs =
		"getArchivedTaskDirs" in filesystem ? await filesystem.getArchivedTaskDirs() : (filesystem.archivedTaskDirs ?? []);
	const activeMatches = await findMatchingTaskPaths(filesystem.tasksDir, taskId);
	const archivedMatches = (
		await Promise.all(archivedTaskDirs.map((directory) => findMatchingTaskPaths(directory, taskId)))
	).flat();
	const allMatches = [...activeMatches, ...archivedMatches];
	if (allMatches.length > 1) {
		throw new AmbiguousTaskIdError(taskId, allMatches);
	}
	return activeMatches[0] ?? null;
}

/**
 * 列出任务目录下匹配 `pattern` 的文件（相对路径）。任务可存放在按里程碑划分的子目录里，所以递归扫描并跟随链接。
 * 目录下直接存放的文件全部保留；子目录里的文件若与已列出的文件是同一真实文件（如链回上级的目录）则跳过。
 */
export async function scanTaskFiles(directory: string, pattern: string): Promise<string[]> {
	const files = await Array.fromAsync(new Bun.Glob(`**/${pattern}`).scan({ cwd: directory, followSymlinks: true }));
	const depth = (file: string) => file.split(/[\\/]/).length;
	files.sort((left, right) => depth(left) - depth(right) || left.localeCompare(right));
	const realPaths = new Set<string>();
	const unique: string[] = [];
	for (const file of files) {
		const path = join(directory, file);
		const realPath = await realpath(path).catch(() => path);
		if (depth(file) > 1 && realPaths.has(realPath)) continue;
		realPaths.add(realPath);
		unique.push(file);
	}
	return unique;
}

export async function scanConfiguredTaskFiles(directory: string, prefix: string): Promise<string[]> {
	const legacy = `${prefix.toLowerCase()}-`;
	const files = await scanTaskFiles(directory, "*.md");
	return files.filter((file) => {
		const name = basename(file);
		if (name.toLowerCase().startsWith(legacy)) return true;
		const id = extractTaskIdFromFilename(name);
		return id !== null && parseMilestoneTaskId(id) !== null;
	});
}

async function findMatchingTaskPaths(directory: string, taskId: string): Promise<string[]> {
	const detectedPrefix = extractAnyPrefix(taskId);
	try {
		const files = await scanTaskFiles(directory, "*.md");
		return files
			.filter((file) => {
				const fileTaskId = extractTaskIdFromFilename(basename(file));
				if (!fileTaskId) return false;
				const filePrefix = extractAnyPrefix(fileTaskId);
				if (detectedPrefix && filePrefix?.toLowerCase() !== detectedPrefix.toLowerCase()) return false;
				return taskIdsEqual(taskId, fileTaskId);
			})
			.map((file) => join(directory, file))
			.sort((left, right) => left.localeCompare(right));
	} catch {
		return [];
	}
}
/** Default prefix for drafts */
const DEFAULT_DRAFT_PREFIX = "draft";

/**
 * Checks if an input ID matches a filename loosely for drafts.
 * Loose means case-insensitive with leading zeros ignored, the same rule
 * used to collect filename-derived draft identity candidates.
 */
export function draftIdsMatchLoosely(inputId: string, filename: string): boolean {
	const candidate = extractDraftIdFromFilename(filename);
	if (!candidate) return false;
	return draftIdsEqual(inputId, candidate);
}

/**
 * Extracts the draft ID from a filename.
 */
export function extractDraftIdFromFilename(filename: string): string | null {
	return extractIdFromFilename(filename, DEFAULT_DRAFT_PREFIX);
}

/**
 * The one canonicalization authority for draft identity keys: lowercases the prefix and strips
 * leading zeros within every numeric segment, including dotted subtask segments. "draft-1",
 * "DRAFT-01", and "draft-1" collapse together; "draft-1.1" and "draft-1.01" collapse together.
 * Every consumer that groups, matches, or compares draft identities must go through this.
 */
export function draftIdentityKey(id: string): string {
	const trimmed = id.trim().toLowerCase();
	const match = trimmed.match(new RegExp(`^(?:${escapeRegex(DEFAULT_DRAFT_PREFIX)}-)?(\\d+(?:\\.\\d+)*)$`));
	if (!match?.[1]) return trimmed;
	const body = match[1]
		.split(".")
		.map((segment) => segment.replace(/^0+(?=\d)/, "") || "0")
		.join(".");
	return `${DEFAULT_DRAFT_PREFIX}-${body}`;
}

/**
 * Groups draft filenames by their canonical numeric identity (see {@link draftIdentityKey}) and
 * returns every group that claims more than one file (e.g. "draft-1 - A.md" alongside
 * "draft-01 - B.md", or "draft-1.1 - A.md" alongside "draft-1.01 - B.md"). Such sets must never
 * be offered as separate selectable choices.
 */
export function findDuplicateDraftFilenameGroups(filenames: readonly string[]): string[][] {
	const groups = new Map<string, string[]>();
	for (const filename of filenames) {
		const declared = extractDraftIdFromFilename(filename);
		if (!declared) continue;
		const key = draftIdentityKey(declared);
		const group = groups.get(key) ?? [];
		group.push(filename);
		groups.set(key, group);
	}
	return [...groups.values()].filter((group) => group.length > 1).map((group) => group.sort());
}

/**
 * Compares two draft IDs for equality through {@link draftIdentityKey}.
 */
function draftIdsEqual(left: string, right: string): boolean {
	return draftIdentityKey(left) === draftIdentityKey(right);
}

/**
 * Get the filename (without directory) for a task by ID.
 * For numeric-only IDs, automatically detects the prefix from existing files.
 */
export async function getTaskFilename(taskId: string, core?: Core | TaskPathContext): Promise<string | null> {
	const path = await getTaskPath(taskId, core);
	return path ? basename(path) : null;
}

/**
 * Check if a task file exists
 */
export async function taskFileExists(taskId: string, core?: Core | TaskPathContext): Promise<boolean> {
	const path = await getTaskPath(taskId, core);
	return path !== null;
}
