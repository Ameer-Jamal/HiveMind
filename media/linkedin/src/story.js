// Times are seconds. Keep labels short enough to read on a phone.
export const story = {
  question: ["Why is my", "pipeline failing?"],
  prompt: ["Fix it. Let me know", "when it’s green."],
  clients: ["Claude Code", "Codex", "Cursor"],
  modules: ["RepoLens", "Memory", "Dispatcher", "Snooze", "SSM Bridge"],
  chapters: ["Build #184", "Shared access", "Example workflow"],
  successAt: 6, // Zero-based index of the first successful result.
  steps: [
    [7.4, "RepoLens", "Failing test found", 0],
    [8.55, "Memory", "Previous fix found", 1],
    [9.7, "Dispatcher", "Task sent to Codex", 2],
    [10.85, "Codex", "Patch ready for review", -1],
    [12, "You", "Patch approved", -2],
    [13, "Snooze", "Waiting for CI", 3],
    [14.15, "RepoLens", "All checks passed", 0],
    [15.3, "Memory", "Fix saved for next time", 1],
  ],
  close: ["One conversation.", "Multiple agents.", "Shared knowledge."],
  url: "github.com/Ameer-Jamal/HiveMind",
};
