# SPDX-License-Identifier: GPL-2.0-or-later
"""Fixture test for ProjectsCollector (Memory index source + Projects fallback). Run: python3 -I -B test_projects_collector.py"""
import importlib.util, sys, tempfile, unittest
from pathlib import Path

SCRIPT = sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).with_name("generate_morning_report.py"))
spec = importlib.util.spec_from_file_location("mr", SCRIPT)
mr = importlib.util.module_from_spec(spec); spec.loader.exec_module(mr)

INDEX = """- [Some rule](sulla/rule-x.md) — not a project
- [Heartbeat goals](sulla/goals.md) — not a project

- [Alpha build](sulla/alpha/PROGRESS.md) — CM `agent-job-1` building epic A
- [Beta install](sulla/beta/PROJECT.md) — merged; awaiting the owner's install card
- [Gamma shipped](sulla/gamma/PROGRESS.md) — **DONE (10/10 live-accepted)**
- [Delta tasks](sulla/delta/BUG.md) — triaged
- [Epsilon frozen](sulla/eps/PROJECT.md) — still listed
- [Report](../Projects/shared/report.md) — note only
"""

def write(root: Path, rel: str, text: str) -> None:
    p = root / rel; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(text)

class T(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); r = Path(self.tmp.name)
        write(r, "Memory/MEMORY.md", INDEX)
        write(r, "Memory/sulla/alpha/PROGRESS.md", "# Progress\n")
        write(r, "Memory/sulla/beta/PROJECT.md", "# Beta\nStatus: FROZEN Dec 22\n")
        write(r, "Memory/sulla/gamma/PROGRESS.md", "# g\n")
        write(r, "Memory/sulla/delta/BUG.md", "# d\n")
        write(r, "Memory/sulla/delta/TASKS.md", "- [x] one — done\n- [ ] two — blocked · high · @cm\n- [ ] three — doing\n")
        write(r, "Memory/sulla/eps/PROJECT.md", "# Eps\nStatus: archived\n")
        write(r, "Projects/alpha/TASKS.md", "- [ ] dup — todo\n")           # shadowed by Memory alpha
        write(r, "Projects/shared/TASKS.md", "- [ ] real fallback — todo\n") # not shadowed (report link)
        write(r, "Projects/zeta/TASKS.md", "- [x] all done — done\n")       # no open tasks -> skipped
        self.c = mr.ProjectsCollector(projects_root=r / "Projects", memory_index=r / "Memory/MEMORY.md",
                                      max_projects=8, max_tasks_per_project=5, markdown_stripper=mr.MarkdownStripper())
    def tearDown(self): self.tmp.cleanup()

    def test_sources(self):
        items, summary = self.c.collect_with_summary()
        by = {i["name"]: i for i in items}
        self.assertEqual(set(by), {"Alpha build", "Beta install", "Delta tasks", "Report", "Shared"})
        self.assertEqual(by["Alpha build"]["openTasks"][0]["status"], "doing")
        self.assertEqual(by["Beta install"]["openTasks"][0]["status"], "blocked")
        self.assertEqual(by["Beta install"]["status"], "warning")
        d = by["Delta tasks"]
        self.assertEqual((d["done"], d["total"], d["openCount"], d["blockedCount"]), (1, 3, 2, 1))
        self.assertEqual(d["openTasks"][0]["owner"], "@cm")
        self.assertEqual(summary["totalActiveCount"], 5)
        # schema check on the projects part
        v = mr.MorningReportSchemaValidator(timestamp_formatter=mr.TimestampFormatter())
        v._validate_projects(items); v._validate_projects_summary(summary)

    def test_fallback_only_when_no_index(self):
        self.c._memory_index = None
        names = {i["name"] for i in self.c.collect()}
        self.assertEqual(names, {"Alpha", "Shared"})

    def test_missing_everything(self):
        self.c._memory_index = Path("/nonexistent/MEMORY.md"); self.c._projects_root = Path("/nonexistent")
        self.assertEqual(self.c.collect_with_summary()[0], [])

unittest.main(verbosity=2)
