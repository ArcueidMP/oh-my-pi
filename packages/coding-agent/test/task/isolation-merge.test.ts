import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	applyEligibleNestedPatches,
	mergeIsolatedChanges,
	nativeWorkspace,
	runIsolatedSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { parseIsolationBackend } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { removeWithRetries, setWorktreesDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";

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
describe("mergeIsolatedChanges after the task's HEAD leaves the baseline commit", () => {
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
	async function runTask(task: (dir: string) => Promise<unknown>, mergeMode: "patch" | "branch" = "patch") {
		const succeeded = taskResult("Task");
		vi.spyOn(executor, "runSubprocess").mockImplementation(async ({ worktree }) => {
			if (!worktree || worktree === repo) throw new Error("Missing isolated checkout");
			await task(worktree);
			return succeeded;
		});
		const result = await runIsolatedSubprocess({
			baseOptions: executorOptions("Task", { cwd: repo, keepAlive: false }),
			context: { repoRoot: repo },
			openWorkspace: nativeWorkspace(parseIsolationBackend("rcopy")),
			agentId: "Task",
			mergeMode,
			artifactsDir: path.join(base, "artifacts"),
			buildFailureResult: error => ({ ...succeeded, exitCode: 1, error: String(error) }),
		});
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
		const outcome = await mergeIsolatedChanges({ result, repoRoot: repo, mergeMode });
		const nestedSummary = await applyEligibleNestedPatches({ result, repoRoot: repo, mergeMode, ...outcome });
		return { ...outcome, patchPath: result.patchPath, nestedSummary, nestedPatchPaths: result.nestedPatchPaths };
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
		vi.restoreAllMocks();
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

	it.each(["patch", "branch"] as const)(
		"lands only the task's edit after a reset and a partial cherry-pick in %s mode",
		async mode => {
			await write(repo, { "added.txt": "unsaved edits on the picked file\n" });
			const before = await parentFiles();
			const outcome = await runTask(async dir => {
				const picked = (await git(dir, ["rev-parse", "HEAD"])).trim();
				await git(dir, ["reset", "-q", "--hard", OLDER]);
				await git(dir, ["cherry-pick", picked]);
				await commit(dir, { "other.txt": "agent\n" });
			}, mode);

			expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: true });
			expect(await parentFiles()).toEqual({ ...before, "other.txt": "agent\n" });
		},
	);

	it("keeps intermediate task commits even when their paths vanish from the final delta", async () => {
		const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--hard", OLDER]);
			await commit(dir, { "temporary.txt": "in progress\n" });
			await git(dir, ["rm", "-q", "temporary.txt"]);
			await git(dir, ["commit", "-qm", "remove temporary file"]);
			await commit(dir, { "other.txt": "agent\n" });
		}, "branch");
		expect(outcome.changesApplied).toBe(true);
		const history = await git(repo, ["log", "--reverse", "--format=%s", `${head}..HEAD`]);
		expect(history.trim().split("\n")).toEqual(["temporary.txt", "remove temporary file", "other.txt"]);
		expect(await parentFiles()).toEqual({ ...USER_STATE, "other.txt": "agent\n" });
	});

	it.each(["patch", "branch"] as const)(
		"keeps insertions into a file restored by a no-commit pick in %s mode",
		async mode => {
			if (mode === "branch") {
				// A clean checkout would normally fetch and cherry-pick the task's raw commits.
				await git(repo, ["restore", "--", "wip.txt"]);
				await fs.rm(path.join(repo, "untracked.txt"));
			}
			const before = await parentFiles();
			const outcome = await runTask(async dir => {
				const picked = (await git(dir, ["rev-parse", "HEAD"])).trim();
				await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
				await git(dir, ["cherry-pick", "--no-commit", picked]);
				await commit(dir, { "added.txt": "added\nagent\n" });
			}, mode);
			expect(outcome.changesApplied).toBe(true);
			expect(await parentFiles()).toEqual({ ...before, "added.txt": "added\nagent\n" });
		},
	);

	it("refuses an independent creation that replaces text in a file added by the user", async () => {
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
			await commit(dir, { "added.txt": "replacement\n" });
		});
		expect(outcome.changesApplied).toBe(false);
		expect(await parentFiles()).toEqual(USER_STATE);
	});

	it("does not replay a picked insertion twice when the task appends to a tracked file", async () => {
		await git(repo, ["restore", "--", "wip.txt"]);
		await fs.rm(path.join(repo, "untracked.txt"));
		await commit(repo, { "other.txt": "other\nuser\n" });
		const outcome = await runTask(async dir => {
			const picked = (await git(dir, ["rev-parse", "HEAD"])).trim();
			await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
			await git(dir, ["cherry-pick", "--no-commit", picked]);
			await commit(dir, { "other.txt": "other\nuser\nagent\n" });
		}, "branch");
		expect(outcome.changesApplied).toBe(true);
		expect(await Bun.file(path.join(repo, "other.txt")).text()).toBe("other\nuser\nagent\n");
	});

	it("does not replay an uncommitted insertion retained across a soft reset", async () => {
		await write(repo, { "added.txt": "added\nunsaved\n" });
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--soft", "HEAD^"]);
			await commit(dir, { "added.txt": "added\nunsaved\nagent\n" });
		});
		expect(outcome.changesApplied).toBe(true);
		expect(await parentFiles()).toEqual({ ...USER_STATE, "added.txt": "added\nunsaved\nagent\n" });
	});

	it("refuses competing insertions at the same position even when a patch would apply by context", async () => {
		const start = USER_STATE["shared.txt"]!;
		await commit(repo, { "shared.txt": `${start}parent\n` });
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
			await write(dir, { "shared.txt": `${lines({ 2: USER_EDIT, 4: "task" })}agent\n` });
		});
		expect(outcome.changesApplied).toBe(false);
		expect(await Bun.file(path.join(repo, "shared.txt")).text()).toBe(`${start}parent\n`);
		expect(await Bun.file(outcome.patchPath!).text()).toContain("+agent");
	});

	it("merges a new line from an older checkout without restoring a line the user deleted", async () => {
		const start = USER_STATE["shared.txt"]!;
		const shortened = start.replace("line 4\n", "");
		await commit(repo, { "shared.txt": shortened });
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
			await write(dir, { "shared.txt": `${start}agent\n` });
		});
		expect(outcome.changesApplied).toBe(true);
		expect(await Bun.file(path.join(repo, "shared.txt")).text()).toBe(`${shortened}agent\n`);
	});

	it("keeps a direct amendment when an unrelated cherry-pick follows it", async () => {
		await git(repo, ["switch", "-qc", "followup"]);
		await commit(repo, { "other.txt": "followup\n" });
		const picked = (await git(repo, ["rev-parse", "HEAD"])).trim();
		await git(repo, ["switch", "-q", "main"]);
		const outcome = await runTask(async dir => {
			await write(dir, { "added.txt": "amended\n" });
			await git(dir, ["add", "added.txt"]);
			await git(dir, ["commit", "-q", "--amend", "--no-edit"]);
			await git(dir, ["cherry-pick", picked]);
		});
		expect(outcome.changesApplied).toBe(true);
		expect(await parentFiles()).toEqual({ ...USER_STATE, "added.txt": "amended\n", "other.txt": "followup\n" });
	});

	async function editEarlierCommit(dir: string) {
		await git(dir, [
			"-c",
			"sequence.editor=sed -i.bak '1s/^pick /edit /'",
			"rebase",
			"-i",
			"--force-rebase",
			"HEAD~2",
		]);
		await write(dir, { "added.txt": "amended\n" });
		await git(dir, ["commit", "-qa", "--amend", "--no-edit"]);
	}

	it("lands a completed interactive rebase without undoing and restoring later parent commits", async () => {
		await commit(repo, { "wip.txt": "later\n", "untracked.txt": "later\n" });
		const before = await parentFiles();
		const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
		const outcome = await runTask(async dir => {
			await editEarlierCommit(dir);
			await git(dir, ["rebase", "--continue"]);
			await commit(dir, { "other.txt": "draft\n" });
			await write(dir, { "other.txt": "followup\n" });
			await git(dir, ["commit", "-qa", "--amend", "--no-edit"]);
		}, "branch");
		expect(outcome.changesApplied).toBe(true);
		expect(await parentFiles()).toEqual({ ...before, "added.txt": "amended\n", "other.txt": "followup\n" });
		const changes = await git(repo, ["log", "--reverse", "--format=%x00", "--name-only", `${head}..HEAD`]);
		expect(
			changes
				.split("\0")
				.slice(1)
				.map(files => files.trim()),
		).toEqual(["added.txt", "other.txt"]);
	});

	it("preserves later commits while an interactive rebase is paused at an edit", async () => {
		await commit(repo, { "wip.txt": "later\n", "untracked.txt": "later\n" });
		const before = await parentFiles();
		const outcome = await runTask(editEarlierCommit);
		expect(outcome.changesApplied).toBe(false);
		expect(await parentFiles()).toEqual(before);
	});

	it.each(["patch", "branch"] as const)(
		"keeps a conflicting edit after a hard reset as a patch in %s mode",
		async mode => {
			await commit(repo, { "other.txt": "user\n" });
			const before = await parentFiles();
			const head = await git(repo, ["rev-parse", "HEAD"]);
			const outcome = await runTask(async dir => {
				await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
				await write(dir, { "other.txt": "agent\n" });
			}, mode);

			expect(await parentFiles()).toEqual(before);
			expect(await git(repo, ["rev-parse", "HEAD"])).toBe(head);
			expect(outcome.changesApplied).toBe(false);
			const patch = await Bun.file(outcome.patchPath!).text();
			expect(patch).toContain("-other\n+agent");
			expect(patch).not.toContain("wip.txt");
		},
	);

	it("refuses a conflicting edit even when the task picked the user's other changes", async () => {
		const outcome = await runTask(async dir => {
			const picked = (await git(dir, ["rev-parse", "HEAD"])).trim();
			await git(dir, ["switch", "-qc", "work", OLDER]);
			await git(dir, ["cherry-pick", picked]);
			await commit(dir, { "shared.txt": lines({ 2: "agent" }) });
		});

		expect(outcome.changesApplied).toBe(false);
		expect(await parentFiles()).toEqual(USER_STATE);
	});

	it("does not mistake an amend made after a reset for a rewrite of the starting commit", async () => {
		await commit(repo, { "other.txt": "user\n" });
		const before = await parentFiles();
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
			await write(dir, { "other.txt": "agent\n" });
			await git(dir, ["commit", "-qa", "--amend", "--no-edit"]);
		});

		expect(outcome.changesApplied).toBe(false);
		expect(await parentFiles()).toEqual(before);
	});

	it("preserves the parent's changes when the reflog cannot establish how HEAD moved", async () => {
		await commit(repo, { "other.txt": "user\n" });
		const before = await parentFiles();
		const outcome = await runTask(async dir => {
			await git(dir, ["reset", "-q", "--hard", "HEAD^"]);
			await commit(dir, { "other.txt": "agent\n" });
			await git(dir, ["reflog", "expire", "--expire=all", "HEAD"]);
		});
		expect(outcome.changesApplied).toBe(false);
		expect(await parentFiles()).toEqual(before);
	});

	it("leaves a nested conflict as a patch even if stashing the user's changes would let it apply", async () => {
		const sub = path.join(repo, "sub");
		await fs.mkdir(sub);
		await git(sub, ["init", "-q", "-b", "main"]);
		await commit(sub, { file: "base\n" });
		await commit(sub, { keep: "keep\n" });
		await write(sub, { file: "unsaved\n" });
		const head = await git(sub, ["rev-parse", "HEAD"]);
		const outcome = await runTask(async dir => {
			const nested = path.join(dir, "sub");
			await git(nested, ["reset", "-q", "--hard", "HEAD^"]);
			await write(nested, { file: "agent\n" });
		});
		expect(await git(sub, ["rev-parse", "HEAD"])).toBe(head);
		expect(await Bun.file(path.join(sub, "file")).text()).toBe("unsaved\n");
		const patch = outcome.nestedPatchPaths?.[0];
		if (!patch) throw new Error("Missing nested recovery patch");
		expect(outcome.nestedSummary).toContain(patch);
		expect(await Bun.file(patch).text()).toContain("-base\n+agent");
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
