import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mergeIsolatedChanges } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import {
	captureDeltaPatch,
	captureIsolationBaseline,
	cleanupIsolation,
	ensureIsolation,
	parseIsolationBackend,
} from "@oh-my-pi/pi-coding-agent/task/worktree";
import { removeWithRetries, setWorktreesDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { taskResult } from "../helpers/Ucodingagen10";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

/** A repo with `filename` committed as `content`; `patch(edited, name)` writes the diff of an edit and reverts it. */
async function repoWith(filename: string, content: string) {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-merge-"));
	tempDirs.push(repo);
	const file = path.join(repo, filename);
	await Bun.write(file, content);
	await $`git init -q -b main && git config core.autocrlf false && git add -- ${filename} && git -c user.email=t@t -c user.name=t commit -qm base`
		.cwd(repo)
		.quiet();
	const patch = async (edited: string, index: number): Promise<SingleResult> => {
		await Bun.write(file, edited);
		const patchPath = path.join(repo, `.git/p${index}.patch`);
		await Bun.write(patchPath, await $`git diff --no-ext-diff --no-textconv`.cwd(repo).quiet().text());
		await $`git checkout -q -- ${filename}`.cwd(repo).quiet();
		return {
			index,
			id: `t${index}`,
			agent: "task",
			agentSource: "bundled",
			task: "edit one line",
			exitCode: 0,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 1,
			requests: 1,
			patchPath,
		};
	};
	return { repo, file, patch };
}

describe("mergeIsolatedChanges patch mode", () => {
	// #18483: concurrent merge-backs touching one file each rewrote it from the same preimage, so the
	// last writer dropped the others' hunks while every caller still reported "Applied patches: yes".
	it("lands every same-file patch when parallel tasks merge back concurrently", async () => {
		const workers = 16;
		const lines = Array.from({ length: workers * 10 }, (_, i) => `line ${i}`);
		const { repo, file, patch } = await repoWith("shared.txt", `${lines.join("\n")}\n`);
		const results: SingleResult[] = [];
		for (let i = 0; i < workers; i++)
			results.push(await patch(`${lines.with(i * 10 + 5, `edited by worker ${i}`).join("\n")}\n`, i));

		const outcomes = await Promise.all(
			results.map(result => mergeIsolatedChanges({ result, repoRoot: repo, mergeMode: "patch" })),
		);

		const landed = (await Bun.file(file).text()).split("\n").filter(line => line.startsWith("edited by worker"));
		expect(landed).toHaveLength(workers);
		expect(outcomes.every(o => o.changesApplied && o.hadAnyChanges)).toBe(true);
	});

	it.skipIf(process.platform === "win32")("records task edits for quoted diff paths", async () => {
		const { repo, file, patch } = await repoWith('has"quote.txt', "before\n");
		const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
		const outcome = await mergeIsolatedChanges({
			result: await patch("after\n", 1),
			repoRoot: repo,
			mergeMode: "patch",
			recordFileChange: ({ path, before, after }) => changes.push({ path, before, after }),
		});

		expect(outcome.changesApplied).toBe(true);
		expect(outcome.hadAnyChanges).toBe(true);
		expect(changes).toEqual([{ path: file, before: "before\n", after: "after\n" }]);
	});
});

// The delta was the diff from the baseline to whatever tree the task ended on, so a task that
// moved to a commit without the baseline handed back a patch undoing the user's commits.
describe("mergeIsolatedChanges patch mode after the task's HEAD leaves the baseline commit", () => {
	/** File contents by path; `undefined` for a file that must not exist. */
	type Files = Record<string, string | undefined>;
	const OLDER = "older";
	/** Two commits past `older` that add no file. */
	const EDITED = "edited";
	const lines = (edits: Record<number, string> = {}) =>
		`${Array.from({ length: 12 }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join("\n")}\n`;
	const binary = (byte: number) => `\0${String.fromCharCode(byte).repeat(8)}\0`;
	// The user's edit also shifts every line below it.
	const USER_EDIT = "user\nuser";
	/** The parent: three commits past `older`, plus uncommitted edits. */
	const USER_STATE: Files = {
		"added.txt": "added\n",
		"logo.bin": binary(2),
		"other.txt": "other\n",
		"shared.txt": lines({ 2: USER_EDIT }),
		"untracked.txt": "uncommitted\n",
		"wip.txt": "uncommitted\n",
	};
	let fixture: string;
	let base: string;
	let repo: string;
	let savedEnv: string | undefined;

	/** `date` keeps the user's commits apart from the task's: a pick made in the same second is the same commit. */
	async function git(dir: string, args: string[], date?: string): Promise<string> {
		const env = date ? { ...process.env, GIT_COMMITTER_DATE: date } : process.env;
		return $`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false ${args}`.env(env).cwd(dir).quiet().text();
	}

	async function write(dir: string, files: Record<string, string>): Promise<void> {
		await Promise.all(Object.entries(files).map(([file, content]) => Bun.write(path.join(dir, file), content)));
	}

	async function commit(dir: string, files: Record<string, string>, date?: string): Promise<void> {
		await write(dir, files);
		await git(dir, ["add", "--", ...Object.keys(files)]);
		await git(dir, ["commit", "-qm", Object.keys(files).join(" ")], date);
	}

	async function parentFiles(): Promise<Files> {
		const listed = (await git(repo, ["ls-files", "-co", "--exclude-standard"])).trim().split("\n");
		const files: Files = {};
		for (const file of listed) {
			const content = Bun.file(path.join(repo, file));
			if (await content.exists()) files[file] = await content.text();
		}
		return files;
	}

	/** Runs `task` in a real isolation of the parent and merges what it leaves behind back. */
	async function runTask(task: (dir: string) => Promise<unknown>) {
		const isolation = await ensureIsolation(repo, "Task", parseIsolationBackend("rcopy"));
		try {
			const baseline = await captureIsolationBaseline(isolation.mergedDir, repo);
			await task(isolation.mergedDir);
			const patchPath = path.join(base, "task.patch");
			await Bun.write(patchPath, (await captureDeltaPatch(isolation.mergedDir, baseline)).rootPatch);
			const result = taskResult("Task", "task", { patchPath });
			return await mergeIsolatedChanges({ result, repoRoot: repo, mergeMode: "patch" });
		} finally {
			await cleanupIsolation(isolation);
		}
	}

	beforeAll(async () => {
		fixture = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-fork-"));
		await git(fixture, ["init", "-q", "-b", "main"]);
		await git(fixture, ["config", "core.autocrlf", "false"]);
		const date = "2024-01-01T00:00:00Z";
		await commit(
			fixture,
			{ "logo.bin": binary(1), "other.txt": "other\n", "shared.txt": lines(), "wip.txt": "wip\n" },
			date,
		);
		await git(fixture, ["tag", OLDER]);
		await commit(fixture, { "shared.txt": lines({ 2: "user" }) }, date);
		await commit(fixture, { "shared.txt": lines({ 2: USER_EDIT }) }, date);
		await git(fixture, ["tag", EDITED]);
		await commit(fixture, { "added.txt": "added\n", "logo.bin": binary(2) }, date);
	});

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-fork-run-"));
		tempDirs.push(base);
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(base, "worktrees"));
		repo = path.join(base, "repo");
		await fs.cp(fixture, repo, { recursive: true });
		await write(repo, { "untracked.txt": "uncommitted\n", "wip.txt": "uncommitted\n" });
	});

	afterEach(() => {
		setWorktreesDir(undefined);
		if (savedEnv !== undefined) process.env.OMP_WORKTREE_DIR = savedEnv;
	});

	afterAll(() => removeWithRetries(fixture));

	it.each<{ name: string; task: (dir: string) => Promise<unknown>; lands: Files }>([
		{
			name: "works on a branch from an older commit",
			task: async dir => {
				await git(dir, ["switch", "-qc", "work", OLDER]);
				await commit(dir, { "other.txt": "agent\n" });
				await write(dir, { "new.txt": "agent\n" });
			},
			lands: { "other.txt": "agent\n", "new.txt": "agent\n" },
		},
		{
			name: "edits a file from an older commit that the user changed since",
			task: async dir => {
				await git(dir, ["switch", "-qc", "work", OLDER]);
				await commit(dir, { "shared.txt": lines({ 9: "agent" }) });
			},
			lands: { "shared.txt": lines({ 2: USER_EDIT, 9: "agent" }) },
		},
		{
			name: "hard-resets to an older commit",
			task: async dir => {
				await git(dir, ["reset", "-q", "--hard", OLDER]);
				await commit(dir, { "other.txt": "agent\n" });
			},
			lands: { "other.txt": "agent\n" },
		},
		{
			name: "works on an older commit with one of the user's picked onto it",
			task: async dir => {
				const picked = (await git(dir, ["rev-parse", "HEAD"])).trim();
				await git(dir, ["checkout", "-q", OLDER]);
				await git(dir, ["cherry-pick", picked]);
				await commit(dir, { "other.txt": "agent\n" });
			},
			lands: { "other.txt": "agent\n" },
		},
		{
			name: "starts an orphan branch",
			task: async dir => {
				await git(dir, ["stash", "-qu"]);
				await git(dir, ["switch", "-q", "--orphan", "pages"]);
				await commit(dir, { "index.html": "agent\n" });
			},
			lands: { "index.html": "agent\n" },
		},
	])("keeps the user's work and lands the task's when it $name", async ({ task, lands }) => {
		const outcome = await runTask(task);

		expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: true });
		expect(await parentFiles()).toEqual({ ...USER_STATE, ...lands });
	});

	it("has nothing to land when the task only checks out an older commit", async () => {
		const outcome = await runTask(dir => git(dir, ["checkout", "-q", OLDER]));

		expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: false });
		expect(await parentFiles()).toEqual(USER_STATE);
	});

	it.each<{ kind: string; files: Record<string, string> }>([
		{ kind: "line", files: { "shared.txt": lines({ 2: "agent" }) } },
		{ kind: "binary file", files: { "logo.bin": binary(3) } },
	])("refuses a $kind changed both by the user and from an older commit", async ({ files }) => {
		const outcome = await runTask(async dir => {
			await git(dir, ["switch", "-qc", "work", OLDER]);
			await commit(dir, files);
		});

		expect(outcome.changesApplied).toBe(false);
		expect(await parentFiles()).toEqual(USER_STATE);
	});

	it.each<{ name: string; task: (dir: string) => Promise<unknown>; lands: Files }>([
		{
			name: "drops a file from it",
			task: dir => git(dir, ["rm", "-q", "added.txt"]),
			lands: { "added.txt": undefined },
		},
		{
			name: "changes everything in it again",
			task: async dir => {
				await write(dir, { "added.txt": "agent\n", "logo.bin": binary(3) });
				await git(dir, ["add", "added.txt", "logo.bin"]);
			},
			lands: { "added.txt": "agent\n", "logo.bin": binary(3) },
		},
	])("lands an amend of the user's last commit that $name", async ({ task, lands }) => {
		const outcome = await runTask(async dir => {
			await task(dir);
			await git(dir, ["commit", "-q", "--amend", "--no-edit"]);
		});

		expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: true });
		expect(await parentFiles()).toEqual({ ...USER_STATE, ...lands });
	});

	describe("in a shallow clone", () => {
		async function cloneShallow(ref: string): Promise<void> {
			await fs.rm(repo, { recursive: true });
			const options = ["-q", "-c", "core.autocrlf=false", "--depth", "1", "--branch", ref];
			await git(fixture, ["clone", ...options, `file://${fixture}`, repo]);
		}

		const workOn = (fetch: string[], commitish: string) => async (dir: string) => {
			await git(dir, ["fetch", "-q", ...fetch]);
			await git(dir, ["checkout", "-q", commitish]);
			await commit(dir, { "other.txt": "agent\n" });
		};

		it("lands work on a fetched commit the clone lacks", async () => {
			await cloneShallow("main");
			const before = await parentFiles();

			const outcome = await runTask(workOn(["--deepen", "1", `file://${fixture}`, "main"], "FETCH_HEAD~1"));

			expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: true });
			expect(await parentFiles()).toEqual({ ...before, "other.txt": "agent\n" });
		});

		it("refuses work on a fetched commit that shares no history with the clone", async () => {
			await cloneShallow(EDITED);
			const before = await parentFiles();

			const outcome = await runTask(workOn(["--depth", "1", `file://${fixture}`, "tag", OLDER], OLDER));

			expect(outcome.changesApplied).toBe(false);
			expect(await parentFiles()).toEqual(before);
		});
	});
});
