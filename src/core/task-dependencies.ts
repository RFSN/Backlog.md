import { isDeepStrictEqual } from "node:util";
import type { FileSystem } from "../file-system/operations.ts";
import type { Task } from "../types/index.ts";
import { buildDependencyGraph, findCycleThroughRoot } from "../utils/dependency-graph.ts";
import { hasAnyPrefix } from "../utils/prefix-config.ts";
import {
	createReadinessGraph,
	formatReadinessBlockers,
	getDependencyReadiness,
	getTaskReadiness,
} from "../utils/readiness.ts";
import { stringArraysEqual } from "../utils/task-builders.ts";
import { canonicalTaskId, isValidTaskId, taskIdsEqual } from "../utils/task-id.ts";
import { createTaskRecordIndex } from "../utils/task-record-index.ts";
import { isTerminalStatus } from "../utils/terminal-status.ts";
export class DependencyError extends Error {}

export function dependencyIds(input: unknown): string[] {
	if (!Array.isArray(input))
		throw new DependencyError("正式任务须指定 --dep 完整任务编号或 --no-deps，结构化请求须提供 dependencies 数组。");
	const ids = new Set<string>();
	for (const value of input) {
		if (typeof value !== "string") throw new DependencyError("前置任务须使用完整编号。");
		const id = value.trim();
		if (!hasAnyPrefix(id) || !isValidTaskId(id))
			throw new DependencyError(`前置任务编号无效「${id}」，请使用完整编号。`);
		ids.add(id.toUpperCase());
	}
	return [...ids];
}

function boardRecord({ source: _source, lastModified: _lastModified, newlyReadyTaskIds: _ready, ...record }: Task) {
	return record;
}

export async function checkTaskWrites(
	fs: FileSystem,
	writes: Task[],
	mode: "create" | "edit" | "ordinal" | ReadonlyMap<string, Task>,
) {
	fs.invalidateConfigCache();
	const [active, archivedTasks, config] = await Promise.all([fs.listTasks(), fs.listArchivedTasks(), fs.loadConfig()]);
	const corpus = { tasks: active, archivedTasks, statuses: config?.statuses };
	const creating = mode === "create";
	const verifyGraph: Task[] = [];
	const originals = new Map<string, Task>();
	const index = createTaskRecordIndex(corpus);
	if (typeof mode !== "string") {
		for (const original of mode.values()) {
			const current = index.lookup(original.id);
			if (
				!current ||
				current === "ambiguous" ||
				current.archived ||
				!isDeepStrictEqual(boardRecord(current.task), boardRecord(original))
			)
				throw new DependencyError(`任务 ${original.id} 已变更，请刷新后重试。`);
		}
	}
	const before = createReadinessGraph(corpus);
	const todo = before.statuses[0]?.toLowerCase();
	const pending = (t: Task) => t.status.trim().toLowerCase() === todo && !isTerminalStatus(t.status, before.statuses);
	const changes = new Set<string>();
	const blocked: string[] = [];
	let completed: Task | undefined;
	for (const task of writes) {
		const key = canonicalTaskId(task.id);
		const record = index.lookup(key);
		if (
			record === "ambiguous" ||
			record?.archived ||
			(!record && !creating) ||
			(record && creating) ||
			changes.has(key)
		)
			throw new DependencyError(`无法唯一确定活动任务 ${task.id}，请刷新后重试。`);
		const previous = record?.task;
		if (previous) originals.set(task.id, previous);
		changes.add(key);
		const transition = previous?.status !== task.status;
		const changed = !previous || !stringArraysEqual(previous.dependencies, task.dependencies);
		if (typeof mode !== "string" && !mode.has(task.id))
			throw new DependencyError(`任务 ${task.id} 缺少原始记录，请刷新后重试。`);
		if (
			previous &&
			mode === "ordinal" &&
			!isDeepStrictEqual(
				boardRecord({ ...previous, ordinal: task.ordinal }),
				boardRecord({ ...task, ordinal: task.ordinal }),
			)
		)
			throw new DependencyError(`任务 ${task.id} 已变更，请刷新后重试。`);
		if (!transition && !changed) continue;
		if (
			!creating &&
			transition &&
			!before.statuses.some((status) => status.toLowerCase() === task.status.toLowerCase())
		)
			throw new DependencyError(`无效的任务状态 ${task.status}`);
		const entering = transition && !pending(task);
		if ((changed || entering) && task.dependencies.some((id) => taskIdsEqual(id, task.id)))
			throw new DependencyError(`Task ${task.id} cannot depend on itself.`);
		const terminal = isTerminalStatus(task.status, before.statuses);
		if (transition && terminal) completed ??= task;
		if (changed) {
			const resolved = new Set<string>();
			const unresolved: string[] = [];
			for (const id of dependencyIds(task.dependencies)) {
				const dep = index.lookup(id);
				if (!dep || dep === "ambiguous" || dep.task.id.toUpperCase() !== id) {
					unresolved.push(id);
					continue;
				}
				resolved.add(dep.task.id);
			}
			if (unresolved.length) {
				const outstanding = entering ? getDependencyReadiness(task, before).blockingDependencies : [];
				throw new DependencyError(
					`前置任务 ${[...new Set([...unresolved, ...outstanding])].join(", ")} 未完成、不存在或编号不唯一，请核对完整编号。`,
				);
			}
			task.dependencies = [...resolved];
		}
		if (task.dependencies.length && (changed || entering)) verifyGraph.push(task);
		if (entering) {
			const verdict = getDependencyReadiness(task, before);
			if (verdict.isBlocked) blocked.push(`${task.id} ${formatReadinessBlockers(verdict)}`);
		}
	}
	if (blocked.length) throw new DependencyError(blocked.join("\n"));
	if (!completed && !verifyGraph.length) return { originals };
	const tasks = [...corpus.tasks.filter((t) => !changes.has(canonicalTaskId(t.id))), ...writes];
	for (const task of verifyGraph) {
		const graph = buildDependencyGraph(task, {
			tasks: tasks.filter((t) => t !== task),
			archivedTasks: corpus.archivedTasks,
		});
		const cycle = findCycleThroughRoot(graph);
		if (cycle) throw new DependencyError(`These dependencies would create a cycle: ${cycle.join(" -> ")}`);
		const ambiguous = graph.nodes.find((node) => node.state === "ambiguous" && node.dependencyDepth !== null);
		if (ambiguous) throw new DependencyError(`前置任务编号不唯一 ${ambiguous.id}`);
	}
	if (!completed) return { originals };
	const after = createReadinessGraph({ ...corpus, tasks });
	const readyIds = (records: Task[], graph: typeof before) => {
		const ready = new Set<string>();
		for (const task of records) {
			if (pending(task) && index.lookup(task.id) !== "ambiguous" && getTaskReadiness(task, graph).isReady)
				ready.add(task.id);
		}
		return ready;
	};
	const previousReady = readyIds(active, before);
	return { originals, completed, ids: [...readyIds(tasks, after)].filter((id) => !previousReady.has(id)) };
}
