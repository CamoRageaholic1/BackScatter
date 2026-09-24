# Test fixtures: public sample .sor files

These are public sample traces from open-source OTDR parser projects, used only to validate the parser against real vendor output. None of them is from Northline Fiber or any operator's plant.

| Files | Source project | Notes |
|---|---|---|
| demo_ab.sor, sample1310_lowDR.sor, M200_Sample_005_S13.sor and the matching *-dump.json | [sid5432/pyOTDR](https://github.com/sid5432/pyOTDR) `data/` | The dumps are pyOTDR's own parse output. Check that project's license before redistributing. |
| example1..example5 *.sor | [JamesHarrison/otdrs](https://github.com/JamesHarrison/otdrs) `data/` | Noyes, EXFO and Anritsu units. Check that project's license before redistributing. |

Golden JSON in `../golden/` is generated from these files with pyotdr by `scripts/make-goldens.py`.
Do not add traces from a real plant here. Put real traces in a directory outside the repo.
